import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { injectCookiesFromVault, type BridgeClient, type BridgeDeps } from '../src/cookie-bridge.ts'
import { upsertCookies, type VaultCookie } from '../src/cookie-vault.ts'

/**
 * F1 injection (plan browser-cookie-proxy rc.10). The target is always a fake
 * client that records what `Storage.setCookies` received — the assertions are
 * about the payload shape, the domain fence and the batching.
 */

const NOW_MS = 1_700_000_000_000
const NOW_S = Math.floor(NOW_MS / 1000)

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bridge-inject-'))
}

function vaultCookie(over: Partial<VaultCookie> = {}): VaultCookie {
  return { name: 'sid', value: 'v-secret', domain: '.example.com', path: '/', capturedAt: NOW_S - 10, ...over }
}

interface Recorder {
  calls: Array<{ method: string; params?: Record<string, unknown> }>
  closed: boolean
}

function recorder(): { deps: BridgeDeps; seen: Recorder } {
  const seen: Recorder = { calls: [], closed: false }
  const client: BridgeClient = {
    call: async (method, params) => {
      seen.calls.push({ method, params })
      return {}
    },
  }
  return { deps: { connect: async () => ({ client, close: () => { seen.closed = true } }), now: () => NOW_MS }, seen }
}

function sent(seen: Recorder): Array<Record<string, unknown>> {
  const calls = seen.calls.filter((call) => call.method === 'Storage.setCookies')
  return calls.flatMap((call) => (call.params?.cookies as Array<Record<string, unknown>>) ?? [])
}

describe('injectCookiesFromVault', () => {
  it('sends CDP cookie params, not vault records', async () => {
    const dir = tempDir()
    await upsertCookies([vaultCookie({ expires: NOW_S + 3600, httpOnly: true, secure: true, sameSite: 'Lax' })], dir)
    const { deps, seen } = recorder()

    const result = await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(result).toEqual({ ok: true, injected: 1, skippedExpired: 0 })
    expect(seen.closed).toBe(true)
    const [payload] = sent(seen)
    expect(payload).toMatchObject({ name: 'sid', value: 'v-secret', domain: '.example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax', expires: NOW_S + 3600 })
    // vault-only fields must not leak into the CDP payload
    expect(payload).not.toHaveProperty('capturedAt')
  })

  it('never hands a session cookie an expires field', async () => {
    const dir = tempDir()
    await upsertCookies([vaultCookie()], dir)
    const { deps, seen } = recorder()

    await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(sent(seen)[0]).not.toHaveProperty('expires')
  })

  it('counts expired cookies as skipped instead of reviving them', async () => {
    const dir = tempDir()
    await upsertCookies([vaultCookie({ name: 'dead', expires: NOW_S - 1 }), vaultCookie({ name: 'live', expires: NOW_S + 60 })], dir)
    const { deps, seen } = recorder()

    const result = await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(result).toEqual({ ok: true, injected: 1, skippedExpired: 1 })
    expect(sent(seen).map((p) => p.name)).toEqual(['live'])
  })

  it('fences by domain: a cookie from another site never crosses over', async () => {
    const dir = tempDir()
    await upsertCookies([
      vaultCookie({ name: 'wanted', domain: '.example.com' }),
      vaultCookie({ name: 'foreign', domain: '.other.com' }),
    ], dir)
    const { deps, seen } = recorder()

    await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(sent(seen).map((p) => p.name)).toEqual(['wanted'])
  })

  it('batches large vaults in COOKIE_BATCH-sized calls', async () => {
    const dir = tempDir()
    const many = Array.from({ length: 201 }, (_, index) => vaultCookie({ name: `c${index}` }))
    await upsertCookies(many, dir)
    const { deps, seen } = recorder()

    const result = await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(result.injected).toBe(201)
    const sizes = seen.calls.filter((call) => call.method === 'Storage.setCookies').map((call) => (call.params!.cookies as unknown[]).length)
    expect(sizes).toEqual([200, 1])
  })

  it('does not open a connection when the vault has nothing to send', async () => {
    let opened = false
    const deps: BridgeDeps = { connect: async () => { opened = true; throw new Error('should not connect') }, now: () => NOW_MS }
    const result = await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, tempDir(), deps)

    expect(result).toEqual({ ok: true, injected: 0, skippedExpired: 0 })
    expect(opened).toBe(false)
  })

  it('reports a dead socket as a failure', async () => {
    const dir = tempDir()
    await upsertCookies([vaultCookie()], dir)
    const deps: BridgeDeps = { connect: async () => { throw new Error('CDP websocket connect failed') }, now: () => NOW_MS }

    const result = await injectCookiesFromVault({ wsUrl: 'ws://127.0.0.1:9222/x', domains: ['example.com'] }, dir, deps)

    expect(result).toMatchObject({ ok: false, injected: 0 })
    expect(result.error).toContain('connect failed')
  })
})
