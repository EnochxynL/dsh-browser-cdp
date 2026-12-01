import { describe, expect, it } from 'vitest'
import { PROXY_COPY, proxyGroupFromText, proxyGroupToText } from '../src/client/proxy-locale.ts'

/**
 * Panel copy + the one conversion the proxy-group input needs (plan
 * browser-cookie-proxy rc.20). Key parity matters: a missing en key renders
 * `undefined` in the UI, and a missing zh key silently falls back to English in
 * a Chinese panel.
 */
describe('proxy panel copy', () => {
  it('has the same keys in both languages', () => {
    expect(Object.keys(PROXY_COPY.zh).sort()).toEqual(Object.keys(PROXY_COPY.en).sort())
  })

  it('has no empty string', () => {
    for (const [key, text] of Object.entries(PROXY_COPY.zh)) expect(text.trim(), key).not.toBe('')
    for (const [key, text] of Object.entries(PROXY_COPY.en)) expect(text.trim(), key).not.toBe('')
  })

  it('warns that the vault is plain text', () => {
    expect(PROXY_COPY.zh.plaintext).toContain('明文')
    expect(PROXY_COPY.en.plaintext.toLowerCase()).toContain('plain-text')
  })

  it('names the tool that shows the probe matrix', () => {
    expect(PROXY_COPY.zh.probeHint).toContain('bcdp_proxy')
    expect(PROXY_COPY.en.probeHint).toContain('bcdp_proxy')
  })
})

describe('proxy group text conversion', () => {
  it('round-trips a group', () => {
    const text = proxyGroupToText(['127.0.0.1:30987', 'http://127.0.0.1:7890'])
    expect(text).toBe('127.0.0.1:30987, http://127.0.0.1:7890')
    expect(proxyGroupFromText(text)).toEqual(['127.0.0.1:30987', 'http://127.0.0.1:7890'])
  })

  it('drops blanks and trims', () => {
    expect(proxyGroupFromText('  a:1 , ,b:2,  ')).toEqual(['a:1', 'b:2'])
    expect(proxyGroupFromText('')).toEqual([])
    expect(proxyGroupFromText(undefined as never)).toEqual([])
    expect(proxyGroupToText(undefined)).toBe('')
  })
})
