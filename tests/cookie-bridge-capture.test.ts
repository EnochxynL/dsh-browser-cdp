import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { captureCookiesToVault, type BridgeClient, type BridgeDeps } from '../src/cookie-bridge.ts'
import { readVault } from '../src/cookie-vault.ts'
import type { CdpCookie } from '../src/login-import.ts'

/**
 * F1 capture (plan browser-cookie-proxy rc.9). Everything here goes through the
 * injected `connect`, so no test opens a socket: the point is the filtering and
 * the bookkeeping, not the transport.
 */

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bridge-capture-'))
}

function cdpCookie(over: Partial<CdpCookie> = {}): CdpCookie {
  return { name: 'SID', value: 'v-secret', domain: '.example.com', path: '/', expires: 1_800_000_000, httpOnly: true, secure: true, ...over }
}

function fakeDeps(cookies: CdpCookie[], seen: { calls: string[] } = { calls: [] }): BridgeDeps {
  const client: BridgeClient = {
    call: async (method) => {
      seen.calls.push(method)
      return { cookies }
    },
  }
  return { connect: async () => ({ client, close: () => { seen.calls.push('close') } }), now: () => 1_700_000_000_000 }
}

describe('captureCookiesToVault', () => {
  it('carries only the requested domains and records label + capture time', async () => {
    const dir = tempDir()
    const seen = { calls: [] as string[] }
    const deps = fakeDeps([
      cdpCookie({ name: 'keep', domain: '.example.com' }),
      cdpCookie({ name: 'sub', domain: 'www.example.com' }),
      cdpCookie({ name: 'drop', domain: '.other.com' }),
    ], seen)

    const result = await captureCookiesToVault({ wsUrl: 'ws://127.0.0.1:9222/devtools/browser/x', domains: ['example.com'], label: 'obscura' }, dir, deps)

    expect(result).toEqual({ ok: true, captured: 2, domains: ['.example.com', 'www.example.com'] })
    expect(seen.calls).toEqual(['Storage.getCookies', 'close'])
    const stored = await readVault(dir)
    // one bucket per host: `.example.com` and `www.example.com` are not the same bucket
    const carried = Object.values(stored.domains).flatMap((bucket) => bucket.cookies)
    expect(carried.map((c) => c.name).sort()).toEqual(['keep', 'sub'])
    expect(carried.every((c) => c.source === 'obscura')).toBe(true)
    expect(carried.every((c) => c.capturedAt === 1_700_000_000)).toBe(true)
  })

  it('an empty domain list carries everything (allowed, but not the recommended path)', async () => {
    const dir = tempDir()
    const deps = fakeDeps([cdpCookie({ domain: '.a.com' }), cdpCookie({ domain: '.b.com' })])
    const result = await captureCookiesToVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: [] }, dir, deps)

    expect(result.ok).toBe(true)
    expect(result.captured).toBe(2)
  })

  it('refuses a missing websocket URL without connecting', async () => {
    let connected = false
    const deps: BridgeDeps = { connect: async () => { connected = true; throw new Error('should not connect') } }
    const result = await captureCookiesToVault({ wsUrl: '   ', domains: ['example.com'] }, tempDir(), deps)

    expect(result).toMatchObject({ ok: false, captured: 0, error: 'missing CDP websocket URL' })
    expect(connected).toBe(false)
  })

  it('reports a dead socket as a failure instead of throwing', async () => {
    const deps: BridgeDeps = { connect: async () => { throw new Error('CDP websocket connect failed') } }
    const result = await captureCookiesToVault({ wsUrl: 'ws://127.0.0.1:1/x', domains: [] }, tempDir(), deps)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('connect failed')
  })

  it('reports a CDP error as a failure and still closes the session', async () => {
    const calls: string[] = []
    const deps: BridgeDeps = {
      connect: async () => ({
        client: { call: async (method) => { calls.push(method); throw new Error('Storage.getCookies: not supported') } },
        close: () => { calls.push('close') },
      }),
    }
    const result = await captureCookiesToVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: [] }, tempDir(), deps)

    expect(result.ok).toBe(false)
    expect(result.error).toContain('not supported')
    expect(calls).toEqual(['Storage.getCookies', 'close'])
  })

  it('drops cookie entries the vault would reject', async () => {
    const dir = tempDir()
    const deps = fakeDeps([cdpCookie({ name: '' }), cdpCookie({ name: 'good' })])
    const result = await captureCookiesToVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(result.captured).toBe(1)
    expect((await readVault(dir)).domains['example.com']!.cookies.map((c) => c.name)).toEqual(['good'])
  })
})
