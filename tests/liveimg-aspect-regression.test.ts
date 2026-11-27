import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Regression guard for upstream dsh-ego-browser #101: the observe-window live
 * frame used to be locked to a short strip by max-height:50vh, cropping the
 * lower half of the page in a 402x874 narrow side panel. The fix fills the
 * parent chain (body/liveview/stage) with flex and lets the img resolve
 * height:100% against a definite box, keeping object-fit:contain.
 *
 * Only the img rule changes is NOT enough — without the flex parent chain
 * height:100% has no reference height. Both halves are asserted here.
 */
const source = readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8')

/** Read a CSS rule body, whitespace-normalised so spacing style is irrelevant. */
function rule(selector: string): string {
  const at = source.indexOf(selector)
  expect(at, `missing selector ${selector}`).toBeGreaterThanOrEqual(0)
  const open = source.indexOf('{', at)
  const close = source.indexOf('}', open)
  return source.slice(open, close).replace(/\s+/g, '')
}

describe('live image aspect-ratio regression (dsh-ego-browser #101)', () => {
  it('no max-height:50vh remains anywhere in the client source', () => {
    expect(source).not.toContain('max-height: 50vh')
    expect(source).not.toContain('max-height:50vh')
  })

  it('both live image rules fill their box and keep contain fit', () => {
    for (const selector of ['.dsh-ego-liveimg {', '.dsh-ego-side-liveimg {']) {
      const css = rule(selector)
      expect(css, selector).toContain('height:100%')
      expect(css, selector).toContain('max-width:100%')
      expect(css, selector).toContain('max-height:100%')
      expect(css, selector).toContain('object-fit:contain')
    }
  })

  it('sidebar parent chain is flex-filled so height:100% has a definite reference', () => {
    const body = rule('.dsh-ego-side-body {')
    expect(body).toContain('display:flex')
    expect(body).toContain('flex-direction:column')
    expect(body).toContain('flex:1')
    expect(body).toContain('min-height:0')

    // The original 60px floor is deliberately preserved: no second min-height:0.
    const liveview = rule('.dsh-ego-side-liveview {')
    expect(liveview).toContain('flex:1')
    expect(liveview).toContain('min-height:60px')
    expect(liveview).not.toMatch(/min-height:0[^0-9]/)

    const stage = rule('.dsh-ego-side-stage {')
    expect(stage).toContain('flex:1')
    expect(stage).toContain('min-height:0')
    expect(stage).toContain('overflow:hidden')
  })
})
