import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.ts'

/**
 * F2 config surface (plan browser-cookie-proxy rc.15): three fields, each with a
 * default that means "behave exactly like 1.20.0". A vault/bridge release must
 * not change egress behaviour for an untouched profile.
 */
describe('proxy group config', () => {
  it('defaults to an empty group, auto mode, 3 s probe timeout', () => {
    const config = resolveConfig({})
    expect(config.proxyGroup).toEqual([])
    expect(config.proxyMode).toBe('auto')
    expect(config.proxyProbeTimeoutMs).toBe(3000)
  })

  it('trims candidates and drops blanks — a stray space breaks --proxy-server', () => {
    const config = resolveConfig({ proxyGroup: [' 127.0.0.1:30987 ', '', '  ', 'http://127.0.0.1:7890'] })
    expect(config.proxyGroup).toEqual(['127.0.0.1:30987', 'http://127.0.0.1:7890'])
  })

  it('keeps the two explicit modes and folds anything else to auto', () => {
    expect(resolveConfig({ proxyMode: 'proxy' }).proxyMode).toBe('proxy')
    expect(resolveConfig({ proxyMode: 'direct' }).proxyMode).toBe('direct')
    expect(resolveConfig({ proxyMode: 'nonsense' as never }).proxyMode).toBe('auto')
    expect(resolveConfig({ proxyMode: '' as never }).proxyMode).toBe('auto')
  })

  it('rejects a nonsense probe timeout instead of passing it through', () => {
    expect(resolveConfig({ proxyProbeTimeoutMs: 0 }).proxyProbeTimeoutMs).toBe(3000)
    expect(resolveConfig({ proxyProbeTimeoutMs: -5 }).proxyProbeTimeoutMs).toBe(3000)
    expect(resolveConfig({ proxyProbeTimeoutMs: Number.NaN }).proxyProbeTimeoutMs).toBe(3000)
    expect(resolveConfig({ proxyProbeTimeoutMs: 500 }).proxyProbeTimeoutMs).toBe(500)
  })

  it('a hand-written string group is not silently accepted as one candidate', () => {
    const config = resolveConfig({ proxyGroup: '127.0.0.1:30987' as never })
    expect(config.proxyGroup).toEqual([])
  })
})
