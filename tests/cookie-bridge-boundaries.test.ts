import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bridgeCookies, captureCookiesToVault, type BridgeClient, type BridgeDeps } from '../src/cookie-bridge.ts'
import { listDomains } from '../src/cookie-vault.ts'
import type { CdpCookie } from '../src/login-import.ts'

/**
 * F1 boundaries (plan browser-cookie-proxy rc.12, closes Phase 2): the two ways
 * a bridge can hand over a session it should not have — the wrong site's
 * cookies, and a cookie that already expired. Both are asserted against the real
 * vault file, because that is where a fence bug would survive.
 */

const NOW_MS = 1_700_000_000_000
const NOW_S = Math.floor(NOW_MS / 1000)

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bridge-bound-'))
}

function cookie(over: Partial<CdpCookie> = {}): CdpCookie {
  return { name: 'SID', value: 'v-secret', domain: '.example.com', path: '/', expires: NOW_S + 3600, ...over }
}

function fakeCdp(sourceCookies: CdpCookie[]): { deps: BridgeDeps; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = []
  const deps: BridgeDeps = {
    now: () => NOW_MS,
    connect: async () => ({
      client: {
        call: async (method, params) => {
          if (method === 'Storage.getCookies') return { cookies: sourceCookies }
          if (method === 'Storage.setCookies') sent.push(...((params?.cookies as Array<Record<string, unknown>>) ?? []))
          return {}
        },
      } as BridgeClient,
      close: () => {},
    }),
  }
  return { deps, sent }
}

describe('bridge boundaries', () => {
  it('never carries a domain the caller did not ask for', async () => {
    const dir = tempDir()
    const { deps, sent } = fakeCdp([cookie({ name: 'mine', domain: '.a.com' }), cookie({ name: 'theirs', domain: '.b.com' })])

    await captureCookiesToVault({ wsUrl: 'ws://x/source', domains: ['a.com'] }, dir, deps)
    const injected = await (await import('../src/cookie-bridge.ts')).injectCookiesFromVault(
      { wsUrl: 'ws://x/target', domains: ['a.com', 'b.com'] },
      dir,
      deps,
    )

    expect(injected).toEqual({ ok: true, injected: 1, skippedExpired: 0 })
    expect(sent.map((p) => p.name)).toEqual(['mine'])
  })

  it('writes one bucket per requested domain and nothing else', async () => {
    const dir = tempDir()
    const { deps } = fakeCdp([cookie({ domain: '.a.com' }), cookie({ domain: '.b.com' }), cookie({ domain: '.c.com' })])

    const result = await captureCookiesToVault({ wsUrl: 'ws://x/source', domains: ['a.com', 'b.com'] }, dir, deps)

    expect(result.captured).toBe(2)
    expect((await listDomains(dir)).map((row) => row.domain)).toEqual(['.a.com', '.b.com'])
  })

  it('skips an expired cookie end-to-end and says so', async () => {
    const dir = tempDir()
    const { deps, sent } = fakeCdp([cookie({ name: 'dead', expires: NOW_S - 1 }), cookie({ name: 'live' })])

    const result = await bridgeCookies({ wsUrl: 'ws://x/source', domains: ['example.com'] }, { wsUrl: 'ws://x/target', domains: ['example.com'] }, dir, deps)

    expect(result).toEqual({ ok: true, captured: 2, injected: 1, skippedExpired: 1 })
    expect(sent.map((p) => p.name)).toEqual(['live'])
  })
})
