import { describe, expect, it } from 'vitest'
import { classifyAttempt, parseProxy, probeProxy, probeProxyGroup, type ProbeAttempt, type ProbeDeps } from '../src/proxy-group.ts'

/**
 * F2 probing (plan browser-cookie-proxy rc.13). The four measured shapes are
 * fixtures here; nothing opens a socket, because the thing under test is the
 * verdict, not the request.
 */

const OK: ProbeAttempt = { code: 302, ms: 4400 }
const REFUSED: ProbeAttempt = { code: 0, ms: 3, error: 'connect ECONNREFUSED 127.0.0.1:7890' }
const TUNNEL: ProbeAttempt = { code: 0, ms: 8, error: 'CONNECT tunnel failed, response 500' }
const TIMEOUT: ProbeAttempt = { code: 0, ms: 3000, error: 'Operation timed out' }

function deps(overseas: ProbeAttempt, domestic: ProbeAttempt): ProbeDeps {
  let call = 0
  return {
    now: () => 1_700_000_000_000,
    probe: async (_proxy, target) => (target.includes('google') ? overseas : domestic),
  }
}

describe('parseProxy', () => {
  it('accepts host:port and http://host:port, and normalises both', () => {
    expect(parseProxy('127.0.0.1:30987')).toEqual({ ok: true, proxy: 'http://127.0.0.1:30987' })
    expect(parseProxy(' http://127.0.0.1:30987 ')).toEqual({ ok: true, proxy: 'http://127.0.0.1:30987' })
  })

  it('refuses https:// with a reason a user can act on', () => {
    const result = parseProxy('https://127.0.0.1:30987')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('HTTP CONNECT')
  })

  it('refuses a proxy without a port', () => {
    expect(parseProxy('127.0.0.1').ok).toBe(false)
  })
})

describe('classifyAttempt', () => {
  it('separates the three ways a 000 can happen', () => {
    expect(classifyAttempt(REFUSED)).toBe('proxy-unreachable')
    expect(classifyAttempt(TUNNEL)).toBe('proxy-tunnel-failed')
    expect(classifyAttempt(TIMEOUT)).toBe('target-timeout')
  })

  it('reads 2xx and 3xx as ok', () => {
    expect(classifyAttempt(OK)).toBe('ok')
    expect(classifyAttempt({ code: 200, ms: 90 })).toBe('ok')
  })
})

describe('probeProxy', () => {
  it('a healthy proxy is ok on both endpoints and reachable', async () => {
    const candidate = await probeProxy('127.0.0.1:30987', { deps: deps(OK, OK) })
    expect(candidate).toMatchObject({ raw: 'http://127.0.0.1:30987', reachable: true, verdict: 'ok', checkedAt: 1_700_000_000_000 })
    expect(candidate.overseas.verdict).toBe('ok')
    expect(candidate.domestic.verdict).toBe('ok')
  })

  it('a dead port is proxy-unreachable and not reachable', async () => {
    const candidate = await probeProxy('127.0.0.1:7890', { deps: deps(REFUSED, REFUSED) })
    expect(candidate.verdict).toBe('proxy-unreachable')
    expect(candidate.reachable).toBe(false)
  })

  it('a proxy that only leaves the country is overseas-only', async () => {
    const candidate = await probeProxy('127.0.0.1:30987', { deps: deps(OK, TIMEOUT) })
    expect(candidate.verdict).toBe('overseas-only')
    expect(candidate.reachable).toBe(true)
  })

  it('a domestic-only proxy is not usable for overseas work', async () => {
    const candidate = await probeProxy('127.0.0.1:30987', { deps: deps(TIMEOUT, OK) })
    expect(candidate.verdict).toBe('domestic-only')
  })

  it('an unparsable address never calls the network', async () => {
    let called = false
    const candidate = await probeProxy('https://127.0.0.1:30987', { deps: { probe: async () => { called = true; return OK } } })
    expect(called).toBe(false)
    expect(candidate.verdict).toBe('none')
    expect(candidate.reachable).toBe(false)
  })
})

describe('probeProxyGroup', () => {
  it('probes every candidate and keeps group order', async () => {
    const seen: string[] = []
    const group = await probeProxyGroup(['http://127.0.0.1:19999', '127.0.0.1:30987'], {
      deps: {
        now: () => 1,
        probe: async (proxy) => {
          seen.push(proxy)
          return proxy.endsWith('19999') ? REFUSED : OK
        },
      },
    })
    expect(group.map((c) => c.verdict)).toEqual(['proxy-unreachable', 'ok'])
    expect(seen).toContain('http://127.0.0.1:19999')
  })
})
