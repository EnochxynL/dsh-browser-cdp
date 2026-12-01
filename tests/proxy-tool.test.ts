import { describe, expect, it } from 'vitest'
import { runProxyOp } from '../src/proxy-tool.ts'
import { clearProxyProbeCache, type ProbeAttempt, type ProbeDeps } from '../src/proxy-group.ts'

/**
 * `bcdp_proxy` (plan browser-cookie-proxy rc.19). `status` is network-free by
 * contract — the panel polls it — so that is the property pinned hardest here.
 */

const OK: ProbeAttempt = { code: 302, ms: 4400 }
const REFUSED: ProbeAttempt = { code: 0, ms: 3, error: 'connect ECONNREFUSED' }

function probeDeps(table: Record<string, ProbeAttempt>, spy = { calls: 0 }): { deps: ProxyDeps; spy: { calls: number } } {
  const deps: ProxyDeps = {
    probe: {
      now: () => 1_700_000_000_000,
      probe: async (proxy: string) => {
        spy.calls += 1
        return table[proxy] ?? REFUSED
      },
    },
  }
  return { deps, spy }
}
type ProxyDeps = { probe?: ProbeDeps }

const CFG = { group: ['http://127.0.0.1:19999', 'http://127.0.0.1:30987'], mode: 'auto' as const, timeoutMs: 3000 }

describe('runProxyOp', () => {
  it('status never probes, and says when there is no cached matrix', async () => {
    clearProxyProbeCache()
    const { deps, spy } = probeDeps({})
    const answer = await runProxyOp('status', CFG, deps)

    expect(spy.calls).toBe(0)
    expect(answer).toMatchObject({ ok: true, cached: false, candidates: [] })
    expect(String(answer.note)).toContain('op=probe')
  })

  it('probe returns the per-endpoint matrix and the active pick', async () => {
    const { deps } = probeDeps({ 'http://127.0.0.1:30987': OK })
    const answer = await runProxyOp('probe', CFG, deps)

    expect(answer.ok).toBe(true)
    const rows = answer.candidates as Array<{ proxy: string; verdict: string; overseas: { ok: boolean; ms: number }; domestic: { ok: boolean } }>
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ proxy: 'http://127.0.0.1:19999', verdict: 'proxy-unreachable' })
    expect(rows[1]).toMatchObject({ proxy: 'http://127.0.0.1:30987', verdict: 'ok' })
    expect(rows[1]!.overseas).toMatchObject({ ok: true, ms: 4400 })
    expect(answer.active).toBe('http://127.0.0.1:30987')
    expect(answer.degraded).toBe(false)
  })

  it('a manual probe refreshes the cache that status then reads', async () => {
    await runProxyOp('probe', CFG, probeDeps({ 'http://127.0.0.1:30987': OK }).deps)
    const { deps, spy } = probeDeps({ 'http://127.0.0.1:30987': OK })
    const status = await runProxyOp('status', CFG, deps)

    expect(spy.calls).toBe(0)
    expect(status.cached).toBe(true)
    expect((status.candidates as unknown[]).length).toBe(2)
  })

  it('an empty group is reported as "direct", not as an error', async () => {
    clearProxyProbeCache()
    const answer = await runProxyOp('probe', { group: [], mode: 'auto', timeoutMs: 3000 }, {})
    expect(answer).toMatchObject({ ok: true, candidates: [] })
    expect(String(answer.note)).toContain('direct')
  })

  it('an unsupported op lists the valid ones', async () => {
    const answer = await runProxyOp('flush', CFG, {})
    expect(answer.ok).toBe(false)
    expect(String(answer.error)).toContain('probe')
    expect(String(answer.error)).toContain('status')
  })
})
