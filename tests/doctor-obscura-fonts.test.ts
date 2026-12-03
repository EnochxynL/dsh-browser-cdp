import { describe, expect, it } from 'vitest'
import { obscuraFontDoctorLines } from '../src/index.ts'

/**
 * R3 — the doctor must report the RESOLVED font value, not the configured string.
 * "I set it and nothing changed" is answered by: the dirs actually passed, or
 * off/unresolved, or "your obscuraArgs won". Volatile fields make this worse
 * (no cold start = old serve), so the line has to be self-explanatory.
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
