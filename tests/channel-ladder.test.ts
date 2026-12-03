import { describe, expect, it } from 'vitest'
import { CHANNEL_LADDER, describeChannelLadderLegend, describeEngineLadder, engineClass, tierPlan } from '../src/channel-ladder.ts'

/**
 * R1 — the ladder as code. The distinction these tests pin down was a real
 * correction (findings G1): `google` is a simple API client and never had a
 * "tier 2" to skip; only `*_browser` engines sit on the ladder, and
 * `google_browser` skips tier 2 (11/11 headless arms hit /sorry/, 6/6 headed
 * passed — findings F). If somebody later drops the skip, this goes red.
 */
describe('channel ladder', () => {
  it('has five tiers, in order, text → last resort', () => {
    expect(CHANNEL_LADDER.map((t) => t.n)).toEqual([1, 2, 3, 4, 5])
    expect(CHANNEL_LADDER[0]!.channel).toContain('obscura')
    expect(CHANNEL_LADDER[4]!.channel).toBe('tabbit')
  })

  it('classifies only *_browser engines as ladder members', () => {
    expect(engineClass('google_browser')).toBe('browser')
    expect(engineClass('yandex_browser')).toBe('browser')
    expect(engineClass('google')).toBe('api')
    expect(engineClass('bing')).toBe('api')
  })

  it('gives API engines no tiers at all (no fallback exists for them)', () => {
    expect(tierPlan('google')).toEqual([])
    expect(describeEngineLadder('google')).toContain('no browser ladder')
  })

  it('makes google_browser skip tier 2, and says why', () => {
    expect(tierPlan('google_browser')).toEqual([1, 3, 4, 5])
    const line = describeEngineLadder('google_browser')
    expect(line).toContain('1→3→4→5')
    expect(line).toContain('/sorry/')
  })

  it('lets other browser engines use headless (tier 2 is the normal path there)', () => {
    expect(tierPlan('bing_browser')).toEqual([1, 2, 3, 4, 5])
    expect(describeEngineLadder('bing_browser')).not.toContain('skipped')
  })

  it('the doctor legend states both rules in one line', () => {
    const legend = describeChannelLadderLegend()
    expect(legend).toContain('1 obscura')
    expect(legend).toContain('API engines such as google have neither')
    expect(legend).toContain('google_browser skips tier 2')
  })
})
