#!/usr/bin/env node
/**
 * Surveys every public repository under the account and writes the city layout
 * the site renders.
 *
 * This is the only place that talks to GitHub. `.github/workflows/city-layout.yml`
 * runs it on a schedule with a token, commits `public/city-layout.txt`, and the
 * site just reads that file: visitors never trigger a live survey and never hit
 * GitHub's anonymous rate limit.
 *
 *   node node_modules/metropolis-sdk/scripts/survey-city.mjs
 *   node node_modules/metropolis-sdk/scripts/survey-city.mjs --output out.txt
 *   node node_modules/metropolis-sdk/scripts/survey-city.mjs --seed repos.json   # skip the repo listing
 *
 * The GitHub account is resolved in this order, so a fresh fork just works:
 *   CITY_OWNER, GITHUB_REPOSITORY_OWNER (set by GitHub Actions),
 *   the `owner` field of ./metropolis.config.json, then the git remote.
 * No account is baked into the SDK.
 *
 * The city covers public repositories the account owns, repositories it
 * collaborates on, and every public repository of the organisations it belongs
 * to. Organisations are listed on their own (`/users/<owner>/orgs`), so the
 * survey also finds them from GitHub Actions, where the repository token is
 * scoped to one repository and cannot read /user/repos. Memberships GitHub keeps
 * private are named with CITY_ORGANISATIONS (comma separated) or an
 * `organisations` array in metropolis.config.json.
 *
 * The repository list and file trees come from the REST API when a token is
 * available; if the API refuses (anonymous rate limit) the trees fall back to
 * jsDelivr's package listing. File contents always come from raw.githubusercontent.
 */

import { execSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const API = 'https://api.github.com'
const RAW = 'https://raw.githubusercontent.com'
const CDN = 'https://cdn.jsdelivr.net/gh'
const CDN_LIST = 'https://data.jsdelivr.com/v1/packages/gh'

/** Every text file becomes a building; only multi-megabyte data dumps are skipped. */
const MAX_FILE_BYTES = 1_500_000
/** A single huge repository cannot flood the city. */
const MAX_FILES_PER_REPO = 900
const CONCURRENCY = 8

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'icns', 'bmp', 'tiff', 'tif', 'psd',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'wav', 'flac', 'ogg', 'm4a', 'mp4', 'mov',
  'webm', 'avi', 'mkv', 'pdf', 'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'exe',
  'dll', 'so', 'dylib', 'a', 'o', 'obj', 'wasm', 'jar', 'class', 'pyc', 'bin', 'dat', 'db',
  'sqlite', 'sqlite3', 'riv', 'blend', 'fbx', 'glb', 'gltf', 'stl', 'step', 'stp', 'npy',
  'npz', 'pkl', 'onnx', 'parquet', 'ds_store', 'lock', 'snap', 'map', 'min',
])

const SKIP_DIRECTORY = /(^|\/)(node_modules|dist|build|out|vendor|third[_-]?party|\.git|\.next|\.nuxt|\.output|target|coverage|__pycache__|\.venv|venv|\.cache|\.turbo|pods|deriveddata|assets\/fonts)(\/|$)/i
const SKIP_FILE = /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|gemfile\.lock|composer\.lock|poetry\.lock|go\.sum|flake\.lock|\.ds_store)(\/|$)/i

const args = process.argv.slice(2)
let output = 'public/city-layout.txt'
let seedPath = null
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--output' || arg === '-o') output = args[index + 1]
  else if (arg === '--seed') seedPath = args[index + 1]
  else if (!arg.startsWith('-')) output = arg
}

async function configFile() {
  try {
    const parsed = JSON.parse(await readFile('metropolis.config.json', 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const CONFIG = await configFile()

function configFileOwner() {
  return typeof CONFIG.owner === 'string' ? CONFIG.owner : ''
}

/**
 * Organisations to survey even when GitHub will not tell us about the
 * membership: private memberships are invisible without a `read:org` token and
 * the repository token in GitHub Actions can never see them.
 *
 *   CITY_ORGANISATIONS=jason1015-coder-web-tools,another-org
 *   { "organisations": ["jason1015-coder-web-tools"] }   # metropolis.config.json
 */
function configuredOrganisations() {
  const fromConfig = Array.isArray(CONFIG.organisations)
    ? CONFIG.organisations.join(',')
    : typeof CONFIG.organisations === 'string'
      ? CONFIG.organisations
      : ''
  return `${process.env.CITY_ORGANISATIONS ?? ''},${process.env.CITY_ORGS ?? ''},${fromConfig}`
    .split(/[\s,]+/)
    .map((login) => login.replace(/^@/, '').trim())
    .filter(Boolean)
}

function gitRemoteOwner() {
  try {
    const url = execSync('git remote get-url origin', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const match = url.match(/github\.com[:/]([^/]+)\/[^/]+?(?:\.git)?$/i)
    return match ? match[1] : ''
  } catch {
    return ''
  }
}

const OWNER = (
  process.env.CITY_OWNER ||
  process.env.GITHUB_REPOSITORY_OWNER ||
  (await configFileOwner()) ||
  gitRemoteOwner()
)
  .replace(/^@/, '')
  .trim()

if (!OWNER) {
  throw new Error(
    'No GitHub account found. Set CITY_OWNER, run inside a git checkout with a GitHub remote, or add "owner" to metropolis.config.json.',
  )
}
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function headers() {
  const value = { Accept: 'application/vnd.github+json', 'User-Agent': 'project-metropolis-survey' }
  if (TOKEN) value.Authorization = `Bearer ${TOKEN}`
  return value
}

async function request(url, init = {}, attempt = 0) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })
    if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`)
    return response
  } catch (error) {
    if (attempt >= 2) throw error
    await sleep(500 * (attempt + 1))
    return request(url, init, attempt + 1)
  }
}

async function api(pathname) {
  const response = await request(`${API}${pathname}`, { headers: headers() })
  if (!response.ok) {
    const limited = response.headers.get('x-ratelimit-remaining') === '0'
    throw new Error(`GitHub answered ${response.status}${limited ? ' (rate limit)' : ''}`)
  }
  return response.json()
}

/**
 * GitHub's REST API describes a repository with `url` set to its api.github.com
 * endpoint. Linking to that from the city only shows an API error, so always
 * write the human-facing page instead.
 */
function webUrl(repo) {
  if (repo.html_url) return String(repo.html_url)
  const api = String(repo.url ?? '')
  const match = api.match(/^https?:\/\/api\.github\.com\/repos\/([^/]+)\/([^/?#]+)\/?$/i)
  if (match) return `https://github.com/${match[1]}/${match[2]}`
  return api || `https://github.com/${repo.owner ?? OWNER}/${repo.name}`
}

function normalise(repo) {
  const owner =
    (typeof repo.owner === 'string' ? repo.owner : repo.owner?.login) ||
    (repo.full_name ? String(repo.full_name).split('/')[0] : '') ||
    OWNER
  return {
    owner,
    name: repo.name,
    description: String(repo.description ?? '').replace(/\s+/g, ' ').trim(),
    language: repo.language ?? null,
    stars: repo.stars ?? repo.stargazers_count ?? 0,
    forks: repo.forks ?? repo.forks_count ?? 0,
    sizeKb: repo.sizeKb ?? repo.size ?? 0,
    branch: repo.branch ?? repo.default_branch ?? 'main',
    pushedAt: repo.pushedAt ?? repo.pushed_at ?? '',
    fork: Boolean(repo.fork),
    url: webUrl(repo),
  }
}

async function listRepos() {
  if (seedPath) {
    const seeded = JSON.parse(await readFile(seedPath, 'utf8'))
    return seeded.map(normalise)
  }

  const rows = []
  // Public repositories owned by the account (works anonymously or with a token).
  for (let page = 1; page <= 10; page += 1) {
    const batch = await api(`/users/${encodeURIComponent(OWNER)}/repos?per_page=100&sort=updated&page=${page}`)
    if (!Array.isArray(batch) || batch.length === 0) break
    rows.push(...batch)
    if (batch.length < 100) break
  }

  // When authenticated, also discover public repositories the account can write
  // to that are not listed under the personal account: repositories in the
  // account's own organisations (and collaborated repos). Private repositories
  // are excluded per scope.
  if (TOKEN) {
    for (let page = 1; page <= 10; page += 1) {
      let batch
      try {
        batch = await api(
          `/user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=updated&page=${page}`,
        )
      } catch (error) {
        process.stderr.write(`  ! /user/repos failed: ${error.message}\n`)
        break
      }
      if (!Array.isArray(batch) || batch.length === 0) break
      for (const repo of batch) {
        if (repo?.private === true) continue
        if (repo?.archived || repo?.disabled) continue
        const permissions = repo?.permissions ?? null
        if (permissions && permissions.push !== true && permissions.admin !== true) continue
        rows.push(repo)
      }
      if (batch.length < 100) break
    }
  }

  return rows.filter((repo) => !repo.archived && !repo.disabled).map(normalise)
}

/**
 * Organisation logins the account belongs to. Public memberships need no token,
 * so this works from an anonymous checkout as well as from CI.
 */
async function listOrganisations() {
  const logins = new Set(configuredOrganisations())

  for (let page = 1; page <= 10; page += 1) {
    let batch
    try {
      batch = await api(`/users/${encodeURIComponent(OWNER)}/orgs?per_page=100&page=${page}`)
    } catch (error) {
      process.stderr.write(`  ! organisation list failed: ${error.message}\n`)
      break
    }
    if (!Array.isArray(batch) || batch.length === 0) break
    for (const org of batch) if (org?.login) logins.add(String(org.login))
    if (batch.length < 100) break
  }

  // A token may know memberships the public profile keeps private.
  if (TOKEN) {
    for (let page = 1; page <= 10; page += 1) {
      let batch
      try {
        batch = await api(`/user/orgs?per_page=100&page=${page}`)
      } catch {
        break
      }
      if (!Array.isArray(batch) || batch.length === 0) break
      for (const org of batch) if (org?.login) logins.add(String(org.login))
      if (batch.length < 100) break
    }
  }

  return [...logins].sort((a, b) => a.localeCompare(b))
}

/** Every public repository of every organisation the account belongs to. */
async function listOrganisationRepos() {
  const orgs = await listOrganisations()
  if (orgs.length === 0) return []
  process.stderr.write(`  organisations: ${orgs.join(', ')}\n`)

  const rows = []
  for (const org of orgs) {
    for (let page = 1; page <= 10; page += 1) {
      let batch
      try {
        batch = await api(`/orgs/${encodeURIComponent(org)}/repos?type=public&per_page=100&sort=updated&page=${page}`)
      } catch (error) {
        process.stderr.write(`  ! ${org} repositories failed: ${error.message}\n`)
        break
      }
      if (!Array.isArray(batch) || batch.length === 0) break
      for (const repo of batch) {
        if (repo?.private === true || repo?.archived || repo?.disabled) continue
        rows.push(repo)
      }
      if (batch.length < 100) break
    }
  }
  return rows.map(normalise)
}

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
  process.stderr.write(`· ${repo.name}\n`)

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
    '# project-metropolis — city layout',
    '#',
    '# Generated by .github/workflows/city-layout.yml: it surveys every public',
    '# repository the account owns, collaborates on or shares through one of its',
    '# organisations, so the site never has to call GitHub itself.',
    '# Do not edit by hand — re-run the "Survey city layout" workflow instead.',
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
    const label = seen && seen !== repo.owner ? `${repo.name} · ${repo.owner}` : repo.name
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
