import { describe, expect, it } from 'vitest'
import { runtimeOf } from '../src/runtime/backend-runtime.ts'
import type { BrowserLinkKind } from '../src/types.ts'

const ALL_KINDS: readonly BrowserLinkKind[] = ['cdp', 'ego-cli', 'lightpanda', 'tabbit-cli', 'obscura']

/**
 * F1 entry gate (plan browser-cookie-proxy rc.8): the cookie bridge asks the
 * channel whether it can be driven over CDP, so the capability must be declared
 * per channel and pinned here — a silent `false` on obscura would disable the
 * bridge; a silent `true` on tabbit would make the panel promise a bridge that
 * cannot exist.
 */

describe('supportsCookieBridge is declared per channel', () => {
  it('matches the measured capability table', () => {
    const expected: Record<string, boolean> = {
      cdp: true,
      'ego-cli': true,
      lightpanda: false, // Phase 0 (task_0.1) not measured yet
      'tabbit-cli': false,
      obscura: true,
    }
    for (const [kind, supported] of Object.entries(expected)) {
      const runtime = runtimeOf(kind)
      expect(runtime, kind).not.toBeNull()
      expect(runtime!.supportsCookieBridge, kind).toBe(supported)
    }
  })

  it('covers every registered runtime', () => {
    for (const kind of ALL_KINDS) {
      expect(typeof runtimeOf(kind)!.supportsCookieBridge, kind).toBe('boolean')
    }
  })
})
