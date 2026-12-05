#!/usr/bin/env node
/**
 * Scaffolds a new project-metropolis repository from templates/.
 *
 *   node tools/scaffold.mjs <directory> [--force]
 *
 * The generated project contains no GitHub account and no logic of its own:
 * it depends on metropolis-sdk (see templates/project-metropolis/package.json),
 * and the account is derived from the repository owner at survey/deploy time.
 */

import { cp, mkdir, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const template = resolve(here, '../templates/project-metropolis')

const args = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
const force = process.argv.includes('--force')
const target = args[0] ? resolve(args[0]) : null

if (!target) {
  process.stderr.write('usage: node tools/scaffold.mjs <directory> [--force]\n')
  process.exit(1)
}

await mkdir(target, { recursive: true })

async function copyTree(source, dest) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(dest, entry.name)
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true })
      await copyTree(from, to)
    } else if (force) {
      await cp(from, to)
    } else {
      try {
        await cp(from, to, { errorOnExist: true })
      } catch (error) {
        if (error.code === 'ERR_FS_CP_EEXIST') {
          process.stdout.write(`skip (exists): ${to}\n`)
          continue
        }
        throw error
      }
    }
  }
}

await copyTree(template, target)

process.stdout.write(`
Created ${target}

Next steps:
  cd ${target}
  npm install
  npm run dev            # local preview (empty until the first survey)
  git init && git add . && git commit -m 'feat: project metropolis'
  git remote add origin <your-account>/<your-repo>.git
  git push -u origin main

Then enable Settings → Pages → "GitHub Actions" in the new repository.
The survey workflow derives the GitHub account from the repository owner,
so no further configuration is needed — push and the city goes live.
`)
