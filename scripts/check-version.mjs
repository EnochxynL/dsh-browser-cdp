#!/usr/bin/env node
/**
 * Fail the release when a version literal drifts from package.json.
 *
 * Repo-local on purpose: prepack runs inside CI, where the sibling
 * `mine-dsh-plugins/_tools` tree does not exist. The central
 * `_tools/star-row/version-guard.mjs` stays the repo-wide audit; this is the
 * per-repo gate that a `npm pack` / `npm publish` cannot skip.
 *
 * Usage: node scripts/check-version.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')
const version = JSON.parse(read('package.json')).version

const checks = [
  {
    label: 'STAR_VERSION',
    file: 'src/client/star-row-copy.ts',
    regex: /(const STAR_VERSION = ")([^"]+)(")/,
  },
  {
    label: 'dsh-plugin.version',
    file: 'dsh-plugin.json',
    regex: /("version"\s*:\s*")([^"]+)(")/,
  },
  {
    label: 'CLIENT_BUILD',
    file: 'src/client/build.ts',
    regex: /(export const CLIENT_BUILD = ')([^']+)(')/,
  },
]

const bad = []
for (const check of checks) {
  const match = read(check.file).match(check.regex)
  if (!match) {
    bad.push(`${check.label}: literal not found in ${check.file}`)
    continue
  }
  if (match[2] !== version) {
    bad.push(`${check.label}: ${match[2]} in ${check.file} != package.json ${version}`)
  }
}

if (bad.length > 0) {
  console.error('version literals disagree with package.json:')
  for (const line of bad) console.error(`  - ${line}`)
  console.error('fix with: node scripts/bump.mjs <version>   then rebuild lib')
  process.exit(1)
}

console.log(`version literals agree with package.json: ${version}`)
