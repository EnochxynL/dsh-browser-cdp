import { beforeEach, describe, expect, it } from 'vitest'
import { clearProxyProbeCache } from '../src/proxy-group.ts'
import { resolveSlotProxy } from '../src/search-chrome.ts'

/**
 * F2 slot wiring (plan browser-cookie-proxy rc.17). `resolveSlotProxy` is the
 * seam between the egress decision and the slot: it never spawns anything, so the
 * whole priority chain can be asserted without a browser.
 */

const OK = { code: 302, ms: 4400 }
const REFUSED = { code: 0, ms: 3, error: 'connect ECONNREFUSED' }
const TIMEOUT = { code: 0, ms: 3000, error: 'Operation timed out' }

function probe(table: Record<string, { overseas: typeof OK; domestic: typeof OK }>) {
  return {
    now: () => 1_700_000_000_000,
    probe: async (proxy: string, target: string) => {
      const row = table[proxy]
      if (!row) return REFUSED
      return target.includes('google') ? row.overseas : row.domestic
    },
  }
}

beforeEach(() => clearProxyProbeCache())

describe('resolveSlotProxy', () => {
  it('an explicit proxy from the egress layer always wins (no probing at all)', async () => {
    let probed = false
    const resolved = await resolveSlotProxy({
      proxy: ' http://127.0.0.1:10808 ',
      proxyGroup: ['http://127.0.0.1:30987'],
      proxyProbe: { probe: async () => { probed = true; return OK } },
    })

    expect(resolved).toEqual({ proxy: 'http://127.0.0.1:10808', source: 'explicit', degraded: false, reason: '' })
    expect(probed).toBe(false)
  })

  it('with no group it stays direct, exactly like 1.20.0', async () => {
    const resolved = await resolveSlotProxy({})
    expect(resolved).toMatchObject({ proxy: '', source: 'direct', degraded: false })
  })

  it('auto mode picks the first candidate that can reach the needed endpoint', async () => {
    const resolved = await resolveSlotProxy({
      proxyGroup: ['http://127.0.0.1:19999', 'http://127.0.0.1:30987'],
      proxyMode: 'auto',
      proxyProbe: probe({ 'http://127.0.0.1:30987': { overseas: OK, domestic: OK } }),
    })

    expect(resolved).toMatchObject({ proxy: 'http://127.0.0.1:30987', source: 'group', degraded: false })
  })

  it('auto mode degrades to direct and says so when nothing works', async () => {
    const resolved = await resolveSlotProxy({
      proxyGroup: ['http://127.0.0.1:7890'],
      proxyMode: 'auto',
      proxyProbe: probe({}),
    })

    expect(resolved).toMatchObject({ proxy: '', source: 'direct', degraded: true })
    expect(resolved.reason).toContain('degraded to direct')
  })

  it('proxy mode reports failure instead of pretending direct is fine', async () => {
    const resolved = await resolveSlotProxy({ proxyMode: 'proxy', proxyGroup: [] })
    expect(resolved).toMatchObject({ proxy: '', degraded: true })
    expect(resolved.reason).toContain('proxyMode=proxy')
  })

  it('direct mode never probes even with a configured group', async () => {
    let probed = false
    const resolved = await resolveSlotProxy({
      proxyMode: 'direct',
      proxyGroup: ['http://127.0.0.1:30987'],
      proxyProbe: { probe: async () => { probed = true; return OK } },
    })

    expect(resolved).toMatchObject({ proxy: '', source: 'direct', degraded: false })
    expect(probed).toBe(false)
  })

  it('a domestic engine skips the proxy that only leaves the country', async () => {
    const table = {
      'http://127.0.0.1:10801': { overseas: TIMEOUT, domestic: OK },
      'http://127.0.0.1:30987': { overseas: OK, domestic: OK },
    }
    const resolved = await resolveSlotProxy({
      proxyGroup: ['http://127.0.0.1:10801', 'http://127.0.0.1:30987'],
      purpose: 'domestic',
      proxyProbe: probe(table),
    })

    expect(resolved.proxy).toBe('http://127.0.0.1:10801')
  })
})
