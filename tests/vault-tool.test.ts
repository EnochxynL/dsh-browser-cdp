import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { upsertCookies } from '../src/cookie-vault.ts'
import { runVaultOp, VAULT_OPS } from '../src/vault-tool.ts'
import type { BridgeDeps } from '../src/cookie-bridge.ts'

/**
 * `bcdp_vault` (plan browser-cookie-proxy rc.18). The tool answer is what the
 * model reads, so the leak assertion is on the answer, not on the vault.
 */

const CANARY = 'CANARY-tool-must-not-echo-4b21'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'vault-tool-'))
}

async function seeded(): Promise<string> {
  const dir = tempDir()
  await upsertCookies([
    { name: 'sid', value: CANARY, domain: '.example.com', path: '/', capturedAt: 1_700_000_000, expires: 2_000_000_000 },
    { name: 'old', value: CANARY, domain: '.other.com', path: '/', capturedAt: 1_600_000_000, expires: 1_600_000_100 },
  ], dir)
  return dir
}

describe('runVaultOp', () => {
  it('list answers counts and snapshot ages, never a value', async () => {
    const dir = await seeded()
    const answer = await runVaultOp('list', {}, { stateDir: dir })

    expect(answer.ok).toBe(true)
    expect(answer.total).toBe(2)
    expect(JSON.stringify(answer)).not.toContain(CANARY)
    expect((answer.domains as Array<{ domain: string }>).map((row) => row.domain).sort()).toEqual(['.example.com', '.other.com'])
  })

  it('purge reports how many expired cookies went away', async () => {
    const dir = await seeded()
    const answer = await runVaultOp('purge', {}, { stateDir: dir })
    expect(answer).toEqual({ ok: true, removed: 1 })
  })

  it('remove needs a domain and says whether anything was there', async () => {
    const dir = await seeded()
    expect(await runVaultOp('remove', {}, { stateDir: dir })).toEqual({ ok: false, error: 'remove needs domain' })
    expect(await runVaultOp('remove', { domain: '.example.com' }, { stateDir: dir })).toEqual({ ok: true, domain: '.example.com', removed: true })
    expect(await runVaultOp('remove', { domain: '.example.com' }, { stateDir: dir })).toMatchObject({ ok: true, removed: false })
  })

  it('capture and inject refuse to run without an explicit websocket URL', async () => {
    const dir = tempDir()
    expect(await runVaultOp('capture', {}, { stateDir: dir })).toMatchObject({ ok: false })
    expect(await runVaultOp('inject', {}, { stateDir: dir })).toMatchObject({ ok: false })
    expect(await runVaultOp('bridge', { sourceWsUrl: 'ws://x/s' }, { stateDir: dir })).toMatchObject({ ok: false })
  })

  it('bridge goes through the injected transport and still hides values', async () => {
    const dir = tempDir()
    const sent: Array<Record<string, unknown>> = []
    const deps: BridgeDeps = {
      now: () => 1_700_000_000_000,
      connect: async () => ({
        client: {
          call: async (method, params) => {
            if (method === 'Storage.getCookies') return { cookies: [{ name: 'sid', value: CANARY, domain: '.example.com', path: '/', expires: 1_800_000_000 }] }
            sent.push(...((params?.cookies as Array<Record<string, unknown>>) ?? []))
            return {}
          },
        },
        close: () => {},
      }),
    }

    const answer = await runVaultOp('bridge', { sourceWsUrl: 'ws://x/s', targetWsUrl: 'ws://x/t', domains: 'example.com' }, { stateDir: dir, bridge: deps })

    expect(answer).toEqual({ ok: true, captured: 1, injected: 1, skippedExpired: 0 })
    expect(JSON.stringify(answer)).not.toContain(CANARY)
    expect(sent.map((p) => p.name)).toEqual(['sid'])
  })

  it('an unsupported op lists the valid ones', async () => {
    const answer = await runVaultOp('destroy', {}, { stateDir: tempDir() })
    expect(answer.ok).toBe(false)
    for (const op of VAULT_OPS) expect(String(answer.error)).toContain(op)
  })
})
