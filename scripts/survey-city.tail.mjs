async function listContributedRepos() {
  // Repositories the account has written in via merged pull requests, even when
  // they are owned by someone else (organisations, forks of others, ...).
  const found = new Map()
  let page = 1
  while (page <= 10) {
    let json
    try {
      json = await api(
        `/search/issues?q=${encodeURIComponent(`author:${OWNER} type:pr is:merged`)}&per_page=100&page=${page}`,
      )
    } catch (error) {
      process.stderr.write(`  ! merged-pr search failed: ${error.message}\n`)
      break
    }
    const items = Array.isArray(json?.items) ? json.items : []
    for (const item of items) {
      const match = String(item?.repository_url ?? '').match(/\/repos\/([^/]+)\/([^/?#]+)\/?$/)
      if (!match) continue
      const owner = match[1]
      const name = match[2]
      const fullName = `${owner}/${name}`
      if (found.has(fullName)) continue
      try {
        const repo = await api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
        if (repo?.archived || repo?.disabled) continue
        // Only public repositories belong in the city.
        if (repo?.private === true) continue
        const normalised = normalise(repo)
        normalised.owner = owner
        found.set(fullName, normalised)
      } catch (error) {
        process.stderr.write(`  ! ${fullName}: ${error.message}\n`)
      }
    }
    if (items.length < 100) break
    page += 1
  }
  return [...found.values()]
}

function isModelled(entry) {
  const path = entry.path
  if (SKIP_DIRECTORY.test(path) || SKIP_FILE.test(path)) return false
  if (/\.(min\.(js|css)|map|snap)$/i.test(path)) return false
  const size = entry.size ?? 0
  if (size <= 0 || size > MAX_FILE_BYTES) return false
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  return !BINARY_EXT.has(ext)
}

async function cdnTree(repo) {
  try {
    const response = await request(`${CDN_LIST}/${repo.owner ?? OWNER}/${repo.name}@${encodeURIComponent(repo.branch)}`)
    if (!response.ok) return null
    const json = await response.json()
    const entries = []
    const walk = (nodes, prefix) => {
      for (const node of nodes ?? []) {
        const path = prefix ? `${prefix}/${node.name}` : node.name
        if (node.type === 'directory') walk(node.files, path)
        else entries.push({ path, size: node.size ?? 0 })
      }
    }
    walk(json.files, '')
    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

async function listFiles(repo) {
  try {
    const tree = await api(
      `/repos/${encodeURIComponent(repo.owner ?? OWNER)}/${encodeURIComponent(repo.name)}/git/trees/${encodeURIComponent(repo.branch)}?recursive=1`,
    )
    return (tree.tree ?? []).filter((entry) => entry.type === 'blob').map((entry) => ({ path: entry.path, size: entry.size ?? 0 }))
  } catch (error) {
    const fallback = await cdnTree(repo)
    if (!fallback) throw error
    return fallback
  }
}

function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/')
}

async function readText(repo, path) {
  const encoded = encodePath(path)
  const branch = encodeURIComponent(repo.branch)
  const owner = repo.owner ?? OWNER
  const urls = [
    `${RAW}/${owner}/${repo.name}/${branch}/${encoded}`,
    `${CDN}/${owner}/${repo.name}@${branch}/${encoded}`,
  ]
  for (const url of urls) {
    try {
      const response = await request(url)
      if (!response.ok) continue
      return await response.text()
    } catch {
      // Try the next mirror.
    }
  }
  return null
}

/** Only in-repo imports become city edges: packages have no building. */
const RELATIVE_IMPORT = /^(\.{1,2}\/|\/|@\/|~\/)/

const SCRIPT_FILE = /\.[cm]?[jt]sx?$|\.(svelte|vue|astro)$/i
const STYLE_FILE = /\.(css|scss|sass|less|styl)$/i

/**
 * Read the import statements out of a file the survey already downloaded, so the
 * city can draw which buildings depend on which. Nothing extra is fetched.
 */
function extractImports(path, text) {
  if (!text || text.length > MAX_FILE_BYTES) return []
  const found = new Set()
  const take = (specifier) => {
    if (!specifier) return
    const spec = specifier.trim().replace(/[?#].*$/, '')
    if (spec && RELATIVE_IMPORT.test(spec)) found.add(spec)
  }

  if (SCRIPT_FILE.test(path)) {
    for (const match of text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) take(match[1])
    for (const match of text.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) take(match[1])
    for (const match of text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) take(match[1])
  } else if (STYLE_FILE.test(path)) {
    for (const match of text.matchAll(/@(?:import|use|forward)\s+(?:url\()?['"]([^'"]+)['"]/g)) take(match[1])
  } else if (/\.py$/i.test(path)) {
    // Python relative imports: `from .utils import x`, `from ..lib import y`.
    for (const match of text.matchAll(/^\s*from\s+(\.+[\w.]*)\s+import\b/gm)) take(match[1])
  } else if (/\.rs$/i.test(path)) {
    for (const match of text.matchAll(/^\s*use\s+((?:crate|self|super)(?:::\w+)+)/gm)) {
      found.add(match[1])
    }
    for (const match of text.matchAll(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm)) {
      found.add(`self::${match[1]}`)
    }
  }

  return [...found].slice(0, 40)
}

function countLines(text) {
  if (!text) return 0
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  if (text.endsWith('\n')) lines -= 1
  return Math.max(0, lines)
}

async function mapLimit(items, limit, task) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await task(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

async function surveyRepo(repo) {
  process.stderr.write(`\u00b7 ${repo.name}\n`)

  let entries = []
  try {
    entries = await listFiles(repo)
  } catch (error) {
    process.stderr.write(`  ! ${repo.name}: ${error.message}\n`)
    return { repo, files: [] }
  }

  const candidates = entries
    .filter(isModelled)
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_FILES_PER_REPO)

  const files = []
  await mapLimit(candidates, CONCURRENCY, async (entry) => {
    const text = await readText(repo, entry.path)
    if (text === null || text.includes('\u0000')) return null
    files.push({
      path: entry.path,
      lines: countLines(text),
      bytes: entry.size || text.length,
      imports: extractImports(entry.path, text),
    })
    return true
  })

  files.sort((a, b) => a.path.localeCompare(b.path))
  process.stderr.write(`  ${files.length} buildings\n`)
  return { repo, files }
}

function render(surveyed) {
  const buildings = surveyed.reduce((sum, district) => sum + district.files.length, 0)
  const updated = surveyed.reduce((latest, district) => {
    const stamp = district.repo.pushedAt
    return stamp > latest ? stamp : latest
  }, '')

  const lines = [
    '# project-metropolis \u2014 city layout',
    '#',
    '# Generated by .github/workflows/city-layout.yml: it surveys every public',
    '# repository the account owns, collaborates on or shares through one of its',
    '# organisations, so the site never has to call GitHub itself.',
    '# Do not edit by hand \u2014 re-run the "Survey city layout" workflow instead.',
    '#',
    '#   district <name>                one district per repository',
    '#     <key> <value>                repository metadata',
    '#     file <lines> <bytes> <path>  one building per text file',
    '#       import <specifier>          a relative import, drawn as a city line',
    '',
    `owner ${OWNER}`,
    `updated ${updated || new Date().toISOString()}`,
    `districts ${surveyed.length}`,
    `buildings ${buildings}`,
  ]

  // Two repositories can share a name (a personal one and an organisation's, or
  // the same project forked into an org). Districts are labels in the city, so
  // the second one carries its owner to stay distinct.
  const labelled = new Map()

  for (const district of surveyed) {
    const { repo, files } = district
    const totalLines = files.reduce((sum, file) => sum + file.lines, 0)
    const seen = labelled.get(repo.name)
    const label = seen && seen !== repo.owner ? `${repo.name} \u00b7 ${repo.owner}` : repo.name
    if (!seen) labelled.set(repo.name, repo.owner)
    lines.push('')
    lines.push(`district ${label}`)
    lines.push(`  description ${repo.description}`)
    lines.push(`  language ${repo.language ?? 'null'}`)
    lines.push(`  stars ${repo.stars}`)
    lines.push(`  forks ${repo.forks}`)
    lines.push(`  size ${repo.sizeKb}`)
    lines.push(`  branch ${repo.branch}`)
    lines.push(`  pushed ${repo.pushedAt}`)
    lines.push(`  fork ${repo.fork ? 'true' : 'false'}`)
    lines.push(`  url ${repo.url}`)
    lines.push(`  files ${files.length}`)
    lines.push(`  lines ${totalLines}`)
    for (const file of files) {
      lines.push(`  file ${file.lines} ${file.bytes} ${file.path}`)
      for (const specifier of file.imports ?? []) lines.push(`    import ${specifier}`)
    }
  }

  return `${lines.join('\n')}\n`
}

async function main() {
  const owned = await listRepos()
  const organisational = seedPath ? [] : await listOrganisationRepos()
  const contributed = seedPath ? [] : await listContributedRepos()
  const byKey = new Map()
  for (const repo of [...owned, ...organisational, ...contributed]) {
    byKey.set(`${repo.owner}/${repo.name}`, repo)
  }
  const repos = [...byKey.values()]
  if (repos.length === 0) throw new Error(`No public repositories found for ${OWNER}.`)
  repos.sort((a, b) => a.name.localeCompare(b.name) || a.owner.localeCompare(b.owner))

  const surveyed = []
  for (let index = 0; index < repos.length; index += 3) {
    const batch = repos.slice(index, index + 3)
    surveyed.push(...(await Promise.all(batch.map(surveyRepo))))
  }

  const text = render(surveyed)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, text, 'utf8')
  process.stderr.write(`\n${output}: ${surveyed.length} districts, ${text.length.toLocaleString('en-GB')} bytes\n`)
}

main().catch((error) => {
  process.stderr.write(`survey failed: ${error.message}\n`)
  process.exitCode = 1
})
