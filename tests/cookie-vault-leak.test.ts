import { readFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as vault from '../src/cookie-vault.ts'

/**
 * F3 security gate (plan browser-cookie-proxy rc.6): the vault stores cookie
 * values in clear text — that is a deliberate trade-off (see spec 非目标), and it
 * only holds if a value can never reach a log, an error or a summary.
 *
 * Two independent checks, because either one alone is bypassable:
 *   1. static — the module has no console/logger call at all;
 *   2. dynamic — a whole lifecycle runs with console captured and a canary value
 *      planted in the vault; neither the captured output nor any summary-shaped
 *      return may contain it.
 */

const CANARY = 'CANARY-do-not-leak-9f3a7c'
const SOURCE = new URL('../src/cookie-vault.ts', import.meta.url)

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'cookie-leak-'))
}

function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
  const saved = methods.map((name) => [name, console[name]] as const)
  for (const name of methods) {
    console[name] = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    }
  }
  return { lines, restore: () => { for (const [name, fn] of saved) console[name] = fn } }
}

describe('cookie values never leave through a log or a summary', () => {
  it('the module has no console or logger call at all', () => {
    const source = readFileSync(SOURCE, 'utf8')
    expect(source).not.toMatch(/\bconsole\.[a-z]/)
    expect(source).not.toMatch(/\blogger\.[a-z]/)
  })

  it('a full lifecycle never prints the value', async () => {
    const dir = tempDir()
    const capture = captureConsole()
    try {
      await vault.writeVault({ version: 1, domains: {} }, dir)
      await vault.upsertCookies([
        { name: 'sid', value: CANARY, domain: '.example.com', path: '/', capturedAt: 100 },
        { name: 'bad', value: CANARY, domain: '', path: '/', capturedAt: 100 } as never,
      ], dir)
      await vault.getCookiesForDomain('example.com', dir, 1_000)
      await vault.listDomains(dir)
      await vault.purgeExpired(dir, 1_000)
      await vault.removeDomain('example.com', dir)
      await vault.removeDomain('example.com', dir)
      await vault.readVault(dir)
    } finally {
      capture.restore()
    }
    expect(capture.lines.join('\n')).not.toContain(CANARY)
  })

  it('summary-shaped returns carry counts and domains, never values', async () => {
    const dir = tempDir()
    const write = await vault.writeVault({ version: 1, domains: {} }, dir)
    const upsert = await vault.upsertCookies(
      [{ name: 'sid', value: CANARY, domain: '.example.com', path: '/', capturedAt: 100 }],
      dir,
    )
    const purged = await vault.purgeExpired(dir, 1_000)
    const removed = await vault.removeDomain('example.com', dir)
    const listed = await vault.listDomains(dir)
    for (const summary of [write, upsert, purged, removed, listed]) {
      expect(JSON.stringify(summary) ?? 'undefined').not.toContain(CANARY)
    }
  })
})
