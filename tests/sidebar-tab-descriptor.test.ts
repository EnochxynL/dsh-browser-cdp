import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 侧栏引导卡契约守卫（1.27.4）。
 *
 * 现场：desktop profile 的引导页卡片网格里「CDP 浏览器」只有标题、且画宿主占位方块，
 * 而同屏其它卡都是「图标 + 一行说明」。better-sidebar 会把每个 descriptor 镜像成一条
 * 宿主原生引导卡，卡面直接消费 descriptor 的 `icon` / `description` —— 缺哪个就少哪块，
 * 插件侧没有任何补救面。所以这两项要当契约钉住，不能靠肉眼。
 */
const source = readFileSync(fileURLToPath(new URL('../src/client/index.ts', import.meta.url)), 'utf8')

/** 取 registerTab 的描述符文本（到 component 之前的字段块）。 */
function descriptorBlock(): string {
  const at = source.indexOf("betterSidebar.registerTab({")
  expect(at, '找不到 better-sidebar 页签注册').toBeGreaterThanOrEqual(0)
  const end = source.indexOf('component: EgoBrowserTab', at)
  expect(end, '描述符块必须能定界到 component').toBeGreaterThan(at)
  return source.slice(at, end)
}

describe('sidebar tab descriptor (guide card contract)', () => {
  it('descriptor carries icon and description, both resolved through the locale getter', () => {
    const block = descriptorBlock()
    expect(block).toMatch(/description: function \(\) \{ return wt\('tabDesc'\) \}/)
    expect(block).toMatch(/icon: function \(size: any\) \{/)
    expect(block).toContain('ICON_TAB_BROWSER(s)')
    // 图标必须是尺寸化的：BS 的 descriptorIcon 会把宿主请求的 props.size 传进来
    expect(block).toMatch(/var s = size \|\| 16/)
  })

  it('tabDesc lives in the dictionary file and reaches wt() through the merge', () => {
    const dict = readFileSync(fileURLToPath(new URL('../src/client/locales.ts', import.meta.url)), 'utf8')
    const en = dict.slice(dict.indexOf('SPACE_META_EN'), dict.indexOf('SPACE_META_ZH'))
    const zh = dict.slice(dict.indexOf('SPACE_META_ZH'))
    expect(en).toMatch(/tabDesc: 'Live view of the agent browser driven by bcdp_\* tools',/)
    expect(zh).toMatch(/tabDesc: '实时观察 agent 浏览器画面（bcdp_\* 工具）',/)
    // 词条必须经 Object.assign 并进两个字典，wt() 仍是唯一取词路径
    expect(source).toContain('Object.assign(watchEn, SPACE_META_EN)')
    expect(source).toContain('Object.assign(watchZh, SPACE_META_ZH)')
    // 中文不得回流到 index.ts：那里每一行中文字面量都计入 locale 守卫的 C-ui 棘轮
    expect(source).not.toContain("tabDesc: '")
  })

  it('the tab glyph is a currentColor line icon with its own mask id', () => {
    const at = source.indexOf('function ICON_TAB_BROWSER(size: any)')
    expect(at, '侧栏卡图标工厂必须存在').toBeGreaterThanOrEqual(0)
    const svg = source.slice(at, source.indexOf('\n\t\t}', at))
    expect(svg).toContain('stroke="currentColor"')
    expect(svg).toContain('fill="currentColor"')
    // 不能把包图标（icon.svg）的渐变底板搬进卡位：那是实心底，压在导航行上会反色
    expect(svg).not.toContain('stop-color')
    expect(svg).toContain('id="dsh-cdp-tab-cut"')
    expect(svg).toContain('url(#dsh-cdp-tab-cut)')
    // 设置分节图标另用一份 mask 定义，两处同文档不得共用 id
    expect(source).toContain('id="dsh-cdp-sec-cut"')
    expect(svg).not.toContain('dsh-cdp-sec-cut')
  })
})
