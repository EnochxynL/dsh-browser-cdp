import { describe, expect, it } from 'vitest'
import { defaultFontDirs, describeObscuraFonts, hasUserFontDir, obscuraFontArgv, resolveObscuraFontPlan, type FontProbe } from '../src/fonts.ts'

/**
 * R2 — the font-dir default is the whole CJK fix: obscura ships no fonts and
 * defaults to an EMPTY font-dir list, so same DOM text renders 11,017 B of tofu
 * without `--font-dir` and 34,384 B of correct CJK with it (findings A1).
 * These tests lock the platform table and the four knob branches, because a
 * typo here is invisible until somebody screenshots a Chinese page.
 */
const probe = (platform: string, present: readonly string[], env: NodeJS.ProcessEnv = { HOME: '/home/u' }): FontProbe => ({
  platform,
  env,
  exists: (p) => present.includes(p),
})

describe('defaultFontDirs', () => {
  it('win32 → C:/Windows/Fonts', () => {
    expect(defaultFontDirs(probe('win32', ['C:/Windows/Fonts']))).toEqual(['C:/Windows/Fonts'])
  })

  it('darwin → three dirs (system, local, user)', () => {
    expect(defaultFontDirs(probe('darwin', ['/System/Library/Fonts', '/Library/Fonts', '/home/u/Library/Fonts'])))
      .toEqual(['/System/Library/Fonts', '/Library/Fonts', '/home/u/Library/Fonts'])
  })

  it('linux → four dirs (system, local, XDG user, ~/.fonts)', () => {
    expect(defaultFontDirs(probe('linux', ['/usr/share/fonts', '/usr/local/share/fonts', '/home/u/.local/share/fonts', '/home/u/.fonts'])))
      .toEqual(['/usr/share/fonts', '/usr/local/share/fonts', '/home/u/.local/share/fonts', '/home/u/.fonts'])
  })

  it('keeps only dirs that exist (no phantom --font-dir)', () => {
    expect(defaultFontDirs(probe('linux', ['/usr/share/fonts']))).toEqual(['/usr/share/fonts'])
    expect(defaultFontDirs(probe('darwin', []))).toEqual([])
  })

  it('omits home-relative entries when the environment has no home', () => {
    expect(defaultFontDirs(probe('darwin', ['/System/Library/Fonts', '/Library/Fonts', '/Library/Fonts'], {})))
      .toEqual(['/System/Library/Fonts', '/Library/Fonts'])
  })
})

describe('resolveObscuraFontPlan', () => {
  const winProbe = probe('win32', ['C:/Windows/Fonts'])

  it('auto → every existing system dir', () => {
    const plan = resolveObscuraFontPlan('auto', winProbe)
    expect(plan.state).toBe('auto')
    expect(plan.dirs).toEqual(['C:/Windows/Fonts'])
    expect(plan.fromExtraArgs).toBe(false)
  })

  it('treats undefined as auto (schema default is the same string)', () => {
    expect(resolveObscuraFontPlan(undefined, winProbe).state).toBe('auto')
  })

  it('auto with no system dir → unresolved, not a silent no-op', () => {
    const plan = resolveObscuraFontPlan('auto', probe('linux', []))
    expect(plan).toMatchObject({ state: 'unresolved', dirs: [] })
    expect(describeObscuraFonts(plan)).toContain('unresolved')
  })

  it('off and an explicitly cleared field both pass nothing', () => {
    expect(resolveObscuraFontPlan('off', winProbe)).toMatchObject({ state: 'off', dirs: [] })
    expect(resolveObscuraFontPlan(' OFF ', winProbe)).toMatchObject({ state: 'off', dirs: [] })
    expect(resolveObscuraFontPlan('', winProbe)).toMatchObject({ state: 'off', dirs: [] })
  })

  it('an explicit path is passed verbatim (existence is obscura business)', () => {
    const plan = resolveObscuraFontPlan(' D:\\fonts\\cjk ', winProbe)
    expect(plan.state).toBe('explicit')
    expect(plan.dirs).toEqual(['D:/fonts/cjk'])
  })

  it('a --font-dir in obscuraArgs wins (no second injection, doctor says so)', () => {
    for (const extra of ['--font-dir D:/f', '--font-dir=D:/f', '--stealth  --font-dir   D:/f']) {
      const plan = resolveObscuraFontPlan('auto', winProbe, extra)
      expect(plan).toMatchObject({ state: 'explicit', dirs: [], fromExtraArgs: true })
      expect(describeObscuraFonts(plan)).toContain('(from obscuraArgs)')
    }
  })

  it('does not misread an unrelated flag as --font-dir', () => {
    expect(hasUserFontDir('--user-agent ua --proxy http://x')).toBe(false)
    expect(hasUserFontDir('--font-dirs x')).toBe(false)
  })
})

describe('obscuraFontArgv', () => {
  it('emits one --font-dir per directory, in order', () => {
    const plan = resolveObscuraFontPlan('auto', probe('darwin', ['/System/Library/Fonts', '/Library/Fonts'], { HOME: '/h' }))
    expect(obscuraFontArgv(plan)).toEqual(['--font-dir', '/System/Library/Fonts', '--font-dir', '/Library/Fonts'])
  })

  it('emits nothing for off / unresolved / user-pinned', () => {
    expect(obscuraFontArgv(resolveObscuraFontPlan('off', probe('win32', [])))).toEqual([])
    expect(obscuraFontArgv(resolveObscuraFontPlan('auto', probe('win32', [])))).toEqual([])
    expect(obscuraFontArgv(resolveObscuraFontPlan('auto', probe('win32', ['C:/Windows/Fonts']), '--font-dir X'))).toEqual([])
  })
})

describe('describeObscuraFonts', () => {
  it('names the dirs for auto and the reason for every non-auto state', () => {
    expect(describeObscuraFonts(resolveObscuraFontPlan('auto', probe('win32', ['C:/Windows/Fonts']))))
      .toBe('obscura fonts: C:/Windows/Fonts (auto)')
    expect(describeObscuraFonts(resolveObscuraFontPlan('off', probe('win32', [])))).toContain('off')
    expect(describeObscuraFonts(resolveObscuraFontPlan('D:/f', probe('win32', [])))).toContain('D:/f')
  })
})
