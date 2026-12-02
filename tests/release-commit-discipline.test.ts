import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Release-commit discipline (1.21.1).
 *
 * History: 1.21.0's release commit (ebaaca5) also carried four source/test fixes
 * that belonged in their own rc. The consequence was not cosmetic: the last rc
 * (rc.22) no longer equalled "release minus one version bump", its repo-wide gate
 * was red, and `@rc` users installed a build that broke the <=13-tools-per-batch rule.
 *
 * Rule from 1.21.1 on: a `release(x.y.z)` commit may only touch the three version
 * lines, the built lib, CHANGELOG and docs. The baseline is the v1.21.1 tag itself,
 * so older commits — which folded code into the version commit by house style —
 * stay out of scope and this guard never rewrites history.
 */

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASELINE = 'v1.21.1'

/** Paths a release commit is allowed to touch. Anything else means a code change hid in it. */
const ALLOWED: RegExp[] = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^dsh-plugin\.json$/,
  /^src\/client\/build\.ts$/,
  // STAR_VERSION lives in a sync.mjs-generated block here; it is the fourth
  // version literal (package.json / dsh-plugin.json / build.ts / this) that a
  // release commit must carry alongside the other three, so — like build.ts — it
  // is a version line, not hidden source logic.
  /^src\/client\/star-row-copy\.ts$/,
  /^CHANGELOG\.md$/,
  /^README\.md$/,
  /^lib\//,
  /^bin\//,
  /^docs\//,
]

function git(root: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
}

const hasGit = existsSync(join(ROOT, '.git'))
const hasBaseline = hasGit && (() => { try { git(ROOT, ['rev-parse', '--verify', BASELINE]); return true } catch { return false } })()

describe('release commits carry only release artifacts', () => {
  it.skipIf(!hasBaseline)('no release commit after v1.21.1 touches source or tests', () => {
    const rows = git(ROOT, ['log', '--format=%H%x09%s', `${BASELINE}..HEAD`])
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => line.split('\t'))
      .filter(([, subject]) => /^release\(\d+\.\d+\.\d+/.test(subject ?? ''))

    const violations: string[] = []
    for (const [sha, subject] of rows) {
      const files = git(ROOT, ['show', '--name-only', '--format=', sha!])
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
      const bad = files.filter((file) => !ALLOWED.some((rule) => rule.test(file)))
      if (bad.length > 0) violations.push(`${subject} → ${bad.join(', ')}`)
    }

    // Readable failure: name the offending commit and the files, not just a count.
    expect(violations, violations.join('\n')).toEqual([])
  })

  it.skipIf(!hasGit)('the working tree carries no stray .tmp- artifacts', () => {
    const tracked = git(ROOT, ['ls-files'])
      .split('\n')
      .filter((file) => /\.tmp|\.tmp-/.test(file))
    expect(tracked).toEqual([])
  })
})
