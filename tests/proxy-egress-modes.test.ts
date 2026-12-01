import { beforeEach, describe, expect, it } from 'vitest'
import { clearProxyProbeCache, selectEgressProxy, type ProbeDeps } from '../src/proxy-group.ts'

/**
 * F2 mode semantics (plan browser-cookie-proxy rc.16). The three modes differ in
 * exactly one way — what happens when nothing works — so that is what is pinned.
 */

const OK = { code: 302, ms: 4400 }
const REFUSED = { code: 0, ms: 3, error: 'connect ECONNREFUSED' }

function deps(healthy: boolean): ProbeDeps {
  return { now: () => 1_700_000_000_000, probe: async () => (healthy ? OK : REFUSED) }
}

beforeEach(() => clearProxyProbeCache())

describe('selectEgressProxy', () => {
  it('direct mode never probes and never proxies', async () => {
    let probed = false
    const decision = await selectEgressProxy(
      { proxyMode: 'direct', proxyGroup: ['http://127.0.0.1:30987'] },
      'overseas',
      { deps: { probe: async () => { probed = true; return OK } } },
    )

    expect(decision).toMatchObject({ ok: true, proxy: null, degraded: false })
    expect(probed).toBe(false)
  })

  it('auto mode degrades to direct with a reason when the whole group is dead', async () => {
    const decision = await selectEgressProxy(
      { proxyMode: 'auto', proxyGroup: ['http://127.0.0.1:7890'] },
      'overseas',
      { deps: deps(false) },
    )

    expect(decision).toMatchObject({ ok: true, proxy: null, degraded: true })
    expect(decision.reason).toContain('degraded to direct')
    expect(decision.reason).toContain('proxy-unreachable')
  })

  it('proxy mode fails loudly instead of degrading', async () => {
    const decision = await selectEgressProxy(
      { proxyMode: 'proxy', proxyGroup: ['http://127.0.0.1:7890'] },
      'overseas',
      { deps: deps(false) },
    )

    expect(decision).toMatchObject({ ok: false, proxy: null, degraded: true })
    expect(decision.reason).toContain('proxyMode=proxy')
  })

  it('auto mode selects a working candidate without calling it degraded', async () => {
    const decision = await selectEgressProxy(
      { proxyMode: 'auto', proxyGroup: ['http://127.0.0.1:30987'] },
      'overseas',
      { deps: deps(true) },
    )

    expect(decision).toMatchObject({ ok: true, proxy: 'http://127.0.0.1:30987', degraded: false })
    expect(decision.candidate?.verdict).toBe('ok')
  })

  it('an unconfigured project keeps working exactly like 1.20.0 (direct, not degraded)', async () => {
    const decision = await selectEgressProxy({}, 'overseas', {})
    expect(decision).toMatchObject({ ok: true, proxy: null, degraded: false })
  })

  it('proxy mode with an empty group is a misconfiguration, not a degraded direct', async () => {
    const decision = await selectEgressProxy({ proxyMode: 'proxy', proxyGroup: [] }, 'overseas', {})
    expect(decision.ok).toBe(false)
    expect(decision.reason).toContain('empty')
  })
})
