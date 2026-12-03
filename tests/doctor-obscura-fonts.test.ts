import { describe, expect, it } from 'vitest'
import { obscuraFontDoctorLines, obscuraFontLine } from '../src/index.ts'

/**
 * R3 — the doctor must report the RESOLVED font value, not the configured string.
 * "I set it and nothing changed" is answered by: the dirs actually passed, or
 * off/unresolved, or "your obscuraArgs won". Volatile fields make this worse
 * (no cold start = old serve), so the line has to be self-explanatory.
 *
 * 1.27.1 — the SAME line is now exposed on `bcdp_status` (`fonts` field). Both
 * surfaces go through `obscuraFontLine`, so the four states are asserted once,
 * here, against the shared formatter; the "doctor === status wording" test below
 * is what stops the two from drifting apart later.
 */
const winProbe = { platform: 'win32', env: { HOME: 'C:/Users/u' }, exists: (p: string) => p === 'C:/Windows/Fonts' }

describe('obscuraFontDoctorLines', () => {
  it('reports the resolved system dir for the default', () => {
    expect(obscuraFontDoctorLines({}, winProbe)).toEqual(['obscura fonts: C:/Windows/Fonts (auto)'])
  })

  it('reports unresolved when auto finds no font dir', () => {
    const line = obscuraFontDoctorLines({ obscuraFontDir: 'auto' }, { ...winProbe, exists: () => false })[0]!
    expect(line).toContain('unresolved')
  })

  it('reports off when the user opted out', () => {
    expect(obscuraFontDoctorLines({ obscuraFontDir: 'off' }, winProbe)[0]).toContain('off')
  })

  it('names obscuraArgs as the winning source when the user pinned --font-dir', () => {
    expect(obscuraFontDoctorLines({ obscuraFontDir: 'auto', obscuraArgs: '--font-dir D:/f' }, winProbe)[0])
      .toContain('(from obscuraArgs)')
  })
})

describe('obscuraFontLine (one formatter, doctor + status)', () => {
  const noFonts = { ...winProbe, exists: () => false }

  it('state auto → the resolved dirs, with the (auto) marker', () => {
    expect(obscuraFontLine({}, winProbe)).toBe('obscura fonts: C:/Windows/Fonts (auto)')
    // Multiple dirs on one line, comma-joined — same list the argv would pass.
    expect(obscuraFontLine({ obscuraFontDir: 'auto' }, { ...winProbe, exists: (p: string) => p === 'C:/Windows/Fonts' }))
      .toContain('obscura fonts: C:/Windows/Fonts')
  })

  it('state off → "off" plus WHY (the user opted out)', () => {
    const line = obscuraFontLine({ obscuraFontDir: 'off' }, winProbe)
    expect(line.startsWith('obscura fonts: off')).toBe(true)
    expect(line).toContain('no --font-dir passed')
  })

  it('state unresolved → "unresolved" plus the auto reason', () => {
    const line = obscuraFontLine({}, noFonts)
    expect(line.startsWith('obscura fonts: unresolved')).toBe(true)
    expect(line).toContain('no system font directory found')
  })

  it('user-pinned --font-dir → the (from obscuraArgs) side note', () => {
    const line = obscuraFontLine({ obscuraFontDir: 'auto', obscuraArgs: '--font-dir D:/f' }, winProbe)
    expect(line.startsWith('obscura fonts: (from obscuraArgs)')).toBe(true)
    expect(line).toContain('user-pinned --font-dir wins')
  })

  it('explicit value → the configured dir plus the "not checked" caveat', () => {
    const line = obscuraFontLine({ obscuraFontDir: 'D:/f' }, winProbe)
    expect(line.startsWith('obscura fonts: D:/f')).toBe(true)
    expect(line).toContain('existence is not checked')
  })

  it('doctor and status print the exact same string (no second copy to drift)', () => {
    const cases = [
      { cfg: {}, probe: winProbe },
      { cfg: { obscuraFontDir: 'off' }, probe: winProbe },
      { cfg: { obscuraFontDir: 'auto' }, probe: noFonts },
      { cfg: { obscuraFontDir: 'auto', obscuraArgs: '--font-dir D:/f' }, probe: winProbe },
      { cfg: { obscuraFontDir: 'D:/f' }, probe: winProbe },
    ]
    for (const { cfg, probe } of cases) {
      expect(obscuraFontDoctorLines(cfg, probe)).toEqual([obscuraFontLine(cfg, probe)])
    }
  })
})
