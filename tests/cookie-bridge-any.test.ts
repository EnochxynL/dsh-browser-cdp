import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bridgeCookies, type BridgeClient, type BridgeDeps } from '../src/cookie-bridge.ts'
import type { CdpCookie } from '../src/login-import.ts'

/**
 * F1 one-step bridge (plan browser-cookie-proxy rc.11). A source fake answers
 * `Storage.getCookies`, a target fake records `Storage.setCookies`; the vault in
 * between is a real file in a temp dir.
 */

const NOW_MS = 1_700_000_000_000

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bridge-any-'))
}

function cookie(over: Partial<CdpCookie> = {}): CdpCookie {
  return { name: 'SID', value: 'v-secret', domain: '.example.com', path: '/', expires: 1_800_000_000, httpOnly: true, ...over }
}

function pair(sourceCookies: CdpCookie[], failInject = false): { deps: BridgeDeps; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = []
  let opened = 0
  const deps: BridgeDeps = {
    now: () => NOW_MS,
    connect: async (wsUrl) => {
      opened += 1
      const isSource = wsUrl.includes('source')
      const client: BridgeClient = {
        call: async (method, params) => {
          if (method === 'Storage.getCookies') return { cookies: sourceCookies }
          if (method === 'Storage.setCookies') {
            if (failInject) throw new Error('target refused the write')
            sent.push(...((params?.cookies as Array<Record<string, unknown>>) ?? []))
            return {}
          }
          return {}
        },
      }
      void isSource
      void opened
      return { client, close: () => {} }
    },
  }
  return { deps, sent }
}

describe('bridgeCookies', () => {
  it('moves a session from source to target through the vault', async () => {
    const dir = tempDir()
    const { deps, sent } = pair([cookie({ name: 'A' }), cookie({ name: 'B' })])

    const result = await bridgeCookies(
      { wsUrl: 'ws://127.0.0.1:1/source', domains: ['example.com'], label: 'obscura' },
      { wsUrl: 'ws://127.0.0.1:2/target', domains: ['example.com'] },
      dir,
      deps,
    )

    expect(result).toEqual({ ok: true, captured: 2, injected: 2, skippedExpired: 0 })
    expect(sent.map((p) => p.name).sort()).toEqual(['A', 'B'])
  })

  it('reports the capture count when the injection half fails', async () => {
    const dir = tempDir()
    const { deps } = pair([cookie()], true)

    const result = await bridgeCookies(
      { wsUrl: 'ws://127.0.0.1:1/source', domains: ['example.com'] },
      { wsUrl: 'ws://127.0.0.1:2/target', domains: ['example.com'] },
      dir,
      deps,
    )

    expect(result).toMatchObject({ ok: false, captured: 1, injected: 0 })
    expect(result.error).toContain('refused the write')
  })

  it('a failed capture stops before touching the target', async () => {
    const dir = tempDir()
    const deps: BridgeDeps = { now: () => NOW_MS, connect: async () => { throw new Error('source is gone') } }

    const result = await bridgeCookies(
      { wsUrl: 'ws://127.0.0.1:1/source', domains: ['example.com'] },
      { wsUrl: 'ws://127.0.0.1:2/target', domains: ['example.com'] },
      dir,
      deps,
    )

    expect(result).toEqual({ ok: false, captured: 0, injected: 0, skippedExpired: 0, error: 'source is gone' })
  })
})
