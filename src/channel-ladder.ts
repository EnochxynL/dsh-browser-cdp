/**
 * The channel ladder (R1) — as CODE, not only as prose.
 *
 * docs/channel-ladder.md is the single source of truth for humans; this module is the
 * same ladder in the place the doctor can print from, so the two cannot drift into
 * "the doc says X, the tool says Y".
 *
 * The distinction that cost a whole design revision (findings G1): only engines named
 * `*_browser` sit on the ladder. `google` is a simple client (API / direct HTTP) —
 * no tier, no fallback; writing it into the ladder table was wrong. `google_browser`
 * sits on the ladder but SKIPS tier 2 (local headless): 11/11 headless arms hit
 * /sorry/ while 6/6 headed arms passed (findings F), and "inject the headed cookie
 * into headless" was measured 3/3 blocked — a dead end, not a shortcut.
 */

export type LadderEngineClass = 'api' | 'browser'

export interface LadderTier {
  readonly n: 1 | 2 | 3 | 4 | 5
  readonly channel: string
  readonly when: string
}

export const CHANNEL_LADDER: readonly LadderTier[] = [
  { n: 1, channel: 'obscura --stealth (+cookie jar)', when: 'text only: snapshot / fetch --dump text|markdown / scrape' },
  { n: 2, channel: 'local Chrome/Edge --headless=new (temp profile)', when: 'pixels, heavy JS, obscura DOM looks wrong' },
  { n: 3, channel: 'local Chrome/Edge HEADED (temp profile)', when: 'hard walls: /sorry/, reCAPTCHA, Cloudflare' },
  { n: 4, channel: 'ego (the user real browser/profile)', when: 'needs the existing login, extensions, already-open pages' },
  { n: 5, channel: 'tabbit', when: 'nothing above applies' },
]

/** `*_browser` = on the ladder. Everything else (google, keyed APIs) = off it. */
export function engineClass(engine: string): LadderEngineClass {
  return engine.trim().toLowerCase().endsWith('_browser') ? 'browser' : 'api'
}

/**
 * Tier numbers the engine may use, in order. API engines get `[]` (no tiers, no
 * fallback); `google_browser` gets [1,3,4,5] — tier 2 skipped, see findings F.
 */
export function tierPlan(engine: string): number[] {
  if (engineClass(engine) === 'api') return []
  return engine.trim().toLowerCase() === 'google_browser'
    ? [1, 3, 4, 5]
    : CHANNEL_LADDER.map((tier) => tier.n)
}

/** Per-engine one-liner, phrased so "why is there no fallback for google?" is answered on sight. */
export function describeEngineLadder(engine: string): string {
  const id = engine.trim()
  if (engineClass(id) === 'api') {
    return `${id}: API engine — no browser ladder and no fallback (direct API/HTTP client)`
  }
  const tiers = tierPlan(id)
  const skipped = id.toLowerCase() === 'google_browser'
    ? ' (tier 2 headless skipped: 11/11 arms hit /sorry/, 6/6 headed passed)'
    : ''
  return `${id}: browser ladder ${tiers.join('→')}${skipped}`
}

/** The one-line legend the doctor prints. Static on purpose: it is a map, not state. */
export function describeChannelLadderLegend(): string {
  return 'channel ladder: '
    + '1 obscura(text) → 2 headless chrome(pixels) → 3 headed chrome(hard walls) → 4 ego(logged-in) → 5 tabbit(last resort)'
    + ' | only *_browser engines have tiers/fallback; API engines such as google have neither'
    + ' | google_browser skips tier 2'
}
