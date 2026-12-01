import { beforeEach, describe, expect, it } from 'vitest'
import { clearProxyProbeCache, selectProxyFor, type ProbeAttempt, type ProbeDeps } from '../src/proxy-group.ts'

/**
 * F2 selection (plan browser-cookie-proxy rc.14): choose by capability, cache the
 * probe, and never pretend a dead group is fine.
 */

const NOW = 1_700_000_000_000
const OK: ProbeAttempt = { code: 302, ms: 4400 }
const REFUSED: ProbeAttempt = { code: 0, ms: 3, error: 'connect ECONNREFUSED' }
const TIMEOUT: ProbeAttempt = { code: 0, ms: 3000, error: 'Operation timed out' }

interface Spy { calls: number; sectors: string[] }

function spyDeps(table: Record<string, { overseas: ProbeAttempt; domestic: ProbeAttempt }>): { deps: ProbeDeps; spy: Spy } {
  const spy: Spy = { calls: 0, sectors: [] }
  const deps: ProbeDeps = {
    now: () => NOW,
    probe: async (proxy, target) => {
      spy.calls += 1
      spy.sectors.push(proxy)
      const row = table[proxy]
      if (!row) return REFUSED
      return target.includes('google') ? row.overseas : row.domestic
    },
  }
  return { deps, spy }
}

beforeEach(() => clearProxyProbeCache())

describe('selectProxyFor', () => {
  it('skips a dead first candidate and takes the next usable one', async () => {
    const { deps } = spyDeps({
      'http://127.0.0.1:19999': { overseas: REFUSED, domestic: REFUSED },
      'http://127.0.0.1:30987': { overseas: OK, domestic: OK },
    })

    const selection = await selectProxyFor('overseas', ['http://127.0.0.1:19999', 'http://127.0.0.1:30987'], { deps })

    expect(selection).toMatchObject({ proxy: 'http://127.0.0.1:30987', degraded: false })
    expect(selection.candidate?.verdict).toBe('ok')
  })

  it('an all-dead group degrades with a readable reason instead of throwing', async () => {
    const { deps } = spyDeps({ 'http://127.0.0.1:7890': { overseas: REFUSED, domestic: REFUSED } })

    const selection = await selectProxyFor('overseas', ['http://127.0.0.1:7890'], { deps })

    expect(selection.proxy).toBeNull()
    expect(selection.degraded).toBe(true)
    expect(selection.degradedReason).toContain('proxy-unreachable')
  })

  it('the overseas selector skips a proxy that only reaches the domestic endpoint', async () => {
    const { deps } = spyDeps({
      'http://127.0.0.1:10801': { overseas: TIMEOUT, domestic: OK },
      'http://127.0.0.1:30987': { overseas: OK, domestic: OK },
    })

    const overseas = await selectProxyFor('overseas', ['http://127.0.0.1:10801', 'http://127.0.0.1:30987'], { deps })
    expect(overseas.proxy).toBe('http://127.0.0.1:30987')

    clearProxyProbeCache()
    const domestic = await selectProxyFor('domestic', ['http://127.0.0.1:10801', 'http://127.0.0.1:30987'], { deps })
    expect(domestic.proxy).toBe('http://127.0.0.1:10801')
  })

  it('caches the probe: two selections inside the window probe once', async () => {
    const { deps, spy } = spyDeps({ 'http://127.0.0.1:30987': { overseas: OK, domestic: OK } })

    await selectProxyFor('overseas', ['http://127.0.0.1:30987'], { deps })
    const afterFirst = spy.calls
    await selectProxyFor('overseas', ['http://127.0.0.1:30987'], { deps })

    expect(afterFirst).toBe(2) // one CONNECT per endpoint
    expect(spy.calls).toBe(afterFirst)
  })

  it('re-probes once the cache window has passed', async () => {
    const { deps, spy } = spyDeps({ 'http://127.0.0.1:30987': { overseas: OK, domestic: OK } })

    await selectProxyFor('overseas', ['http://127.0.0.1:30987'], { deps, nowMs: NOW })
    await selectProxyFor('overseas', ['http://127.0.0.1:30987'], { deps, nowMs: NOW + 31_000 })

    expect(spy.calls).toBe(4)
  })

  it('an empty group is direct, not degraded', async () => {
    const selection = await selectProxyFor('overseas', [], {})
    expect(selection).toEqual({ proxy: null, candidate: null, degraded: false, degradedReason: 'proxy group is empty' })
  })
})
