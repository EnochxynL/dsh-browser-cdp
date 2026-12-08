import { describe, expect, it } from 'vitest'
import { OBSCURA_SUPPORTED as KIND_SUPPORTED } from '../src/toolKinds.ts'
import { OBSCURA_SUPPORTED, OBSCURA_UNSUPPORTED_REASONS, executeObscuraTool, parseKeyCombo } from '../src/obscura/tools.ts'
import { CAPTURE_DEADLINE_MS } from '../src/cdp/page.ts'
import type { ObscuraSession } from '../src/obscura/session.ts'

/**
 * The refusal table is a contract, not a message: an unsupported tool must
 * answer EXPLICITLY and must never hint at another channel's runtime (the whole
 * point of the exec seam is that nothing falls through to the user's browser).
 */
describe('obscura tool surface', () => {
  it('agrees with the toolKinds table (one source of truth, two readers)', () => {
    expect([...OBSCURA_SUPPORTED].sort()).toEqual([...KIND_SUPPORTED].sort())
  })

  it('keeps supported and refused disjoint', () => {
    const refused = Object.keys(OBSCURA_UNSUPPORTED_REASONS)
    for (const name of refused) expect(OBSCURA_SUPPORTED).not.toContain(name)
    expect(refused.length).toBeGreaterThan(0)
  })

  it('states a reason for every refused tool', () => {
    for (const [name, reason] of Object.entries(OBSCURA_UNSUPPORTED_REASONS)) {
      expect(name.startsWith('bcdp_') || name === 'wait_for_human' || name === 'auth_flush' || name === 'login_import').toBe(true)
      expect(reason.length).toBeGreaterThan(20)
    }
  })
})

/** A session stub: the refusal paths must not touch the wire at all. */
const deadSession = {
  endpoint: 'http://127.0.0.1:1',
  call: async () => { throw new Error('the refusal path must not call CDP') },
} as unknown as ObscuraSession

describe('obscura refusals', () => {
  for (const name of Object.keys(OBSCURA_UNSUPPORTED_REASONS)) {
    it(`${name} answers an explicit error`, async () => {
      const out = await executeObscuraTool(deadSession, name, {})
      expect(out.ok).toBe(false)
      expect(out.backend).toBe('obscura')
      const text = String(out.text)
      // No escape-hatch vocabulary: the model must not go looking for another
      // channel when this one declines.
      expect(text).not.toMatch(/falling back|fallback to|switch to the ego|ego runtime/i)
      expect(text).toContain('not available on the obscura backend')
      expect(text).toContain(name)
    })
  }

  it('refuses the review-key family by prefix', async () => {
    const out = await executeObscuraTool(deadSession, 'bcdp_jev_judge', {})
    expect(out).toMatchObject({ ok: false, backend: 'obscura' })
    expect(String(out.text)).toContain('review key')
  })

  it('refuses an unknown bcdp_* tool instead of guessing', async () => {
    const out = await executeObscuraTool(deadSession, 'bcdp_unheard_of', {})
    expect(out.ok).toBe(false)
    expect(String(out.text)).toContain('not available on the obscura backend')
  })
})

/**
 * #31: a capture that never answers must come back as a bounded, retryable
 * failure — not as a 15 s hang. These fixtures never open a socket: the session
 * stub records the deadline the page layer actually sent.
 */
describe('obscura screenshot deadline', () => {
  interface Recorded {
    method: string
    timeoutMs?: number
  }

  function stuckOnCapture(captures: Recorded[]): ObscuraSession {
    return {
      endpoint: 'http://127.0.0.1:1',
      ensureTarget: async () => ({ targetId: 'T-1', sessionId: 'S-1' }),
      call: async (method: string, _params?: unknown, _sessionId?: string, timeoutMs?: number) => {
        if (method === 'Page.captureScreenshot') {
          captures.push({ method, ...(timeoutMs === undefined ? {} : { timeoutMs }) })
          throw new Error(`CDP ${method} timed out after ${timeoutMs}ms`)
        }
        return {}
      },
    } as unknown as ObscuraSession
  }

  it('sends the shared deadline for bcdp_screenshot and answers a retryable failure', async () => {
    const captures: Recorded[] = []
    const out = await executeObscuraTool(stuckOnCapture(captures), 'bcdp_screenshot', {})
    expect(out.ok).toBe(false)
    expect(captures).toHaveLength(1)
    expect(captures[0]!.timeoutMs).toBe(CAPTURE_DEADLINE_MS)
    expect(CAPTURE_DEADLINE_MS).toBe(3500)
    expect(String(out.text)).toContain('retry')
    // The refusal vocabulary contract: never send the model hunting for another channel.
    expect(String(out.text)).not.toMatch(/falling back|fallback to/i)
  })

  it('sends the same deadline through the bcdp_script page.screenshot shim', async () => {
    const captures: Recorded[] = []
    const out = await executeObscuraTool(stuckOnCapture(captures), 'bcdp_script', {
      script: 'await page.screenshot()',
    })
    expect(out.ok).toBe(false)
    expect(captures).toHaveLength(1)
    expect(captures[0]!.timeoutMs).toBe(CAPTURE_DEADLINE_MS)
  })
})

describe('obscura key parsing', () => {
  it('maps combos to the CDP modifier bitmask', () => {
    expect(parseKeyCombo('Enter')).toMatchObject({ key: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13 })
    expect(parseKeyCombo('Control+a')).toMatchObject({ key: 'a', modifiers: 2 })
    expect(parseKeyCombo('Shift+Tab')).toMatchObject({ key: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9 })
    expect(parseKeyCombo('Alt+Control+Delete')).toMatchObject({ key: 'Delete', modifiers: 3 })
  })
})
