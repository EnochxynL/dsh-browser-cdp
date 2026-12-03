/**
 * System font directories for the managed `obscura serve` (R2).
 *
 * Why this file exists: obscura ships NO fonts and its render layer defaults to an
 * EMPTY font-directory list, so every CJK glyph rasterizes as a tofu block (▯)
 * even though the DOM text is byte-identical to Chrome (findings A1). The CLI flag
 * that fixes it — `--font-dir <DIR>` (repeatable) — is a *serve*-level flag: it is
 * not listed by the root `obscura --help`, which is why the early conclusion "there
 * is no font switch" was wrong (findings A2).
 *
 * Measured on the same CJK page (1280×720, obscura 0.2.7 stealth archive):
 *   no flag             → 11,017 B  (all CJK tofu)
 *   C:/Windows/Fonts    → 34,384 B  (CJK correct)
 *   curated 4 dirs      → 32,364 B  (Korean still tofu: malgun missing)
 *   ready time          → 167 ms / 132 ms / 174 ms  ⇒ fonts cost no startup time
 *
 * So the plugin passes the platform's system dirs by DEFAULT instead of making the
 * user discover the flag. The knob is `obscuraFontDir`:
 *   'auto' (default) → the table below, existing dirs only
 *   'off' / ''       → pass nothing (pre-1.24.0 behaviour: screenshots are tofu)
 *   <abs path>       → that directory verbatim (existence is obscura's business)
 * A `--font-dir` already present in `obscuraArgs` always wins: the user pinned it,
 * so we inject nothing and the doctor reports where it came from.
 *
 * Limits that are NOT bugs: `--font-dir` is a RENDER-layer flag, honoured only by
 * render-enabled builds (the official stealth archive is); TTF/TTC/OTF/OTC only
 * (woff2 is ignored); macOS/Linux machines without a CJK font package stay tofu.
 */

export interface FontProbe {
  platform: string
  env: NodeJS.ProcessEnv
  exists: (path: string) => boolean
}

export type ObscuraFontState = 'auto' | 'off' | 'explicit' | 'unresolved'

export interface ObscuraFontPlan {
  /** Config value after trim ('' is kept so the doctor can echo what was set). */
  value: string
  state: ObscuraFontState
  /** Directories to pass, one `--font-dir <dir>` per entry. Deduped, existing-only for 'auto'. */
  dirs: string[]
  /** The user pinned `--font-dir` inside obscuraArgs — we inject nothing. */
  fromExtraArgs: boolean
}

/** Normalize a dir for argv: forward slashes, no trailing slash (obscura accepts both on win32). */
function cleanDir(dir: string): string {
  const slashed = dir.trim().replace(/\\/g, '/')
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

/**
 * Platform default font directories — EXISTING ones only.
 *
 * Deliberately the FULL system font tree (not a curated subset): the curated arm
 * measured above kept Korean tofu because it missed malgun. An empty result means
 * "this platform has no system font dir the engine can read" — the caller reports
 * `unresolved` rather than pretending the flag was applied.
 */
export function defaultFontDirs(input: FontProbe): string[] {
  const home = cleanDir(input.env.HOME ?? input.env.USERPROFILE ?? '')
  const candidates: string[] =
    input.platform === 'win32'
      ? ['C:/Windows/Fonts']
      : input.platform === 'darwin'
        ? [
            '/System/Library/Fonts',
            '/Library/Fonts',
            ...(home === '' ? [] : [`${home}/Library/Fonts`]),
          ]
        : [
            '/usr/share/fonts',
            '/usr/local/share/fonts',
            ...(home === '' ? [] : [`${home}/.local/share/fonts`, `${home}/.fonts`]),
          ]
  const seen = new Set<string>()
  const found: string[] = []
  for (const candidate of candidates.map(cleanDir)) {
    if (candidate === '' || seen.has(candidate)) continue
    seen.add(candidate)
    if (input.exists(candidate)) found.push(candidate)
  }
  return found
}

/** Does the user's extra-args string pin `--font-dir` (both `--font-dir D` and `--font-dir=D`)? */
export function hasUserFontDir(extraArgs: string | undefined): boolean {
  return /(^|\s)--font-dir(=|\s|$)/.test(extraArgs ?? '')
}

/**
 * Resolve the knob into a concrete plan. Pure: the caller supplies platform/env/exists.
 *
 * `''` and `off` both mean "pass nothing" — an explicitly cleared settings field is a
 * deliberate opt-out, not "fall back to auto" (the schema default already covers the
 * never-touched case).
 */
export function resolveObscuraFontPlan(value: string | undefined, input: FontProbe, extraArgs?: string): ObscuraFontPlan {
  const raw = (value ?? 'auto').trim()
  if (hasUserFontDir(extraArgs)) {
    return { value: raw, state: 'explicit', dirs: [], fromExtraArgs: true }
  }
  if (raw === '' || raw.toLowerCase() === 'off') {
    return { value: raw, state: 'off', dirs: [], fromExtraArgs: false }
  }
  if (raw.toLowerCase() === 'auto') {
    const dirs = defaultFontDirs(input)
    return { value: raw, state: dirs.length === 0 ? 'unresolved' : 'auto', dirs, fromExtraArgs: false }
  }
  return { value: raw, state: 'explicit', dirs: [cleanDir(raw)], fromExtraArgs: false }
}

/** Flat argv tail: `['--font-dir', dir, '--font-dir', dir2, ...]` (empty for off/unresolved/user-pinned). */
export function obscuraFontArgv(plan: ObscuraFontPlan): string[] {
  const out: string[] = []
  for (const dir of plan.dirs) out.push('--font-dir', dir)
  return out
}

/**
 * One doctor line. The three side notes exist because "I set it but it did not take"
 * is this plugin's most common support question: `(from obscuraArgs)` says whose
 * value won, `unresolved` says auto found nothing, `off` says it was on purpose.
 */
export function describeObscuraFonts(plan: ObscuraFontPlan): string {
  if (plan.fromExtraArgs) return 'obscura fonts: (from obscuraArgs) — user-pinned --font-dir wins, nothing injected'
  switch (plan.state) {
    case 'off':
      return 'obscura fonts: off — no --font-dir passed (CJK screenshots will be tofu)'
    case 'unresolved':
      return 'obscura fonts: unresolved (auto: no system font directory found on this platform)'
    case 'explicit':
      return `obscura fonts: ${plan.value} (explicit; existence is not checked, obscura reports it)`
    default:
      return `obscura fonts: ${plan.dirs.join(', ')} (auto)`
  }
}
