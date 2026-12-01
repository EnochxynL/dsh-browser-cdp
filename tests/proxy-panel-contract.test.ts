import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Shape contract for the 「Cookie 与代理」 settings block (plan
 * cookie-proxy-panel-polish, release 1.21.3). The block is not covered by any
 * DOM test — the client bundle only runs inside the host — so the guarantees the
 * plan asks for (foldable drawer, list rows, one write channel, no inline copy)
 * are asserted against the source instead.
 */
const source = readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8')

/** The FamProxyBlock function body, so assertions cannot match other blocks. */
function proxyBlock(): string {
  const start = source.indexOf('function FamProxyBlock(props: any) {')
  expect(start, 'FamProxyBlock is gone or renamed').toBeGreaterThan(-1)
  const end = source.indexOf('function FamilySettingsCard(props: any) {', start)
  expect(end, 'FamilySettingsCard no longer follows FamProxyBlock').toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('proxy block: render fixes', () => {
  it('never wraps the label and never lets the control take the whole row', () => {
    const block = proxyBlock()
    // 折行根因：select 复用 inputStyle 的 width:100% 当 flex 子项。三条都要在：
    // 标签 nowrap + 控件列 flex:1 1 auto / minWidth:0 + select 宽度 auto。
    expect(block).toContain("whiteSpace: 'nowrap'")
    expect(block).toMatch(/labelStyle = \{[^}]*flex: '0 0 auto'/)
    expect(block).toMatch(/controlWrap = \{[^}]*flex: '1 1 auto'[^}]*minWidth: 0/)
    expect(block).toMatch(/selectStyle = Object\.assign\(\{\}, inputStyle, \{ width: 'auto', maxWidth: '100%' \}\)/)
    // The old single 100%-wide select must be gone.
    expect(block).not.toMatch(/h\('select', \{[^}]*style: inputStyle/)
  })

  it('wraps the probe-timeout input in the same control column, label outside', () => {
    const block = proxyBlock()
    const timeoutRow = block.slice(Math.max(0, block.indexOf("t('timeoutLabel')") - 400))
    expect(timeoutRow).toContain('controlWrap')
    expect(timeoutRow).toContain('proxyProbeTimeoutMs')
  })
})

describe('proxy block: foldable drawer', () => {
  it('reuses the FamGroup fold primitives under the gProxy key', () => {
    const block = proxyBlock()
    expect(block).toContain("readFold('gProxy')")
    expect(block).toContain("writeFold('gProxy', next)")
    // localStorage only — the fold state must never reach the host config.
    expect(block).not.toContain("commitField(props.scope, 'gProxy'")
  })

  it('renders nothing but the header when collapsed (not CSS-hidden)', () => {
    const block = proxyBlock()
    // open ? h('div' ... ) : null — the subtree is not rendered, so no input
    // can be Tab-focused while the drawer is closed.
    expect(block).toMatch(/\n\s*open\s*\n\s*\? h\('div'[\s\S]*?: null\)/)
    expect(block).not.toContain('display: open ?')
  })

  it('shows the item count while collapsed', () => {
    expect(proxyBlock()).toContain("t('itemCount').replace('{n}', String(rows.length))")
  })
})

describe('proxy block: list editor', () => {
  it('renders one row per entry with a remove button', () => {
    const block = proxyBlock()
    expect(block).toContain('proxyRowsOf(value.proxyGroup)')
    expect(block).toMatch(/rows\.map\(function \(row: any, idx: number\)/)
    expect(block).toContain("t('removeLabel')")
  })

  it('shares one add entry point between Enter and the Add button', () => {
    const block = proxyBlock()
    expect(block).toContain('function tryAdd()')
    // Definition plus the Enter handler, and the button reuses the same fn.
    const calls = block.match(/tryAdd\(\)/g)?.length ?? 0
    expect(calls, 'expected the definition plus the Enter handler').toBe(2)
    expect(block).toContain('onClick: tryAdd');
    expect(block).toContain("e.key === 'Enter'")
  })

  it('validates through the shared pure functions, never inline', () => {
    const block = proxyBlock()
    expect(block).toContain('normalizeProxyEntry(raw)')
    expect(block).toContain('proxyEntryErrorKey(res.error)')
    expect(block).toContain('sameProxyEntry(row, proxy)')
    expect(block).toContain('PROXY_GROUP_MAX')
  })

  it('writes the whole group through exactly one commitField site', () => {
    const block = proxyBlock()
    const writes = block.match(/commitField\(props\.scope, 'proxyGroup'/g)?.length ?? 0
    expect(writes, 'one write channel only — no per-row patch').toBe(1)
  })

  it('no longer uses the comma text conversion', () => {
    const block = proxyBlock()
    expect(block).not.toContain('proxyGroupFromText')
    expect(block).not.toContain('proxyGroupToText')
  })

  it('disables the input and every remove button in a read-only scope', () => {
    const block = proxyBlock()
    expect(block.match(/disabled: !writable/g)?.length ?? 0).toBeGreaterThanOrEqual(3)
    expect(block).toContain('if (!writable) return')
  })

  it('keeps the user draft while committing (draft is not back-filled)', () => {
    const block = proxyBlock()
    expect(block).toContain("var draftState = React.useState('')")
    expect(block).not.toMatch(/useEffect\(function \(\) \{ setEntry/)
    expect(block).toContain("setEntry('')")
  })
})
