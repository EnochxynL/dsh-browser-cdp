/**
 * star-row 副本行为契约（S 档，v4 三动作描边胶囊版式）。
 *
 * 副本本身由 `_tools/star-row/sync.mjs` 生成（漂移由 `sync.mjs --check` 把门），
 * 这里锁的是**行为**：
 *  - 行1 = 版本 · 问句 · [⭐ Star 胶囊] · [我已支持 胶囊]（确认按钮与 star 同行）；
 *  - 行2 = [💬 issue 胶囊]（issue 与 star 分离，独占一行）；
 *  - 三个动作统一 `dsh-star-btn` 描边胶囊：⭐ / 💬 是 <a>，只有「我已支持」是 <button>；视觉统一、语义不混；
 *  - ⭐ / 💬 只跳转不收敛；只有按「我已支持」才写 dsh.star.<ns>.v4.supported=1；
 *  - 收敛态 = 仓库地址 + 💬 issue 胶囊；三个旧键 v3.supported / v2.dismissed / .dismissed 加载即清、不迁值；
 *  - 10 语随 documentElement.lang 前缀切换。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { mountStarRow } from '../src/client/star-row-copy.ts'

/** 事件桩：副本在链接与按钮上挂 click，真 DOM 恒有 addEventListener，桩也要给。 */
interface StubEvent { prevented: boolean; stopped: boolean; preventDefault(): void; stopPropagation(): void }

/** 极简 DOM 桩：只实现副本用到的那几个接口，避免引 jsdom 依赖。 */
class StubEl {
  tagName: string
  children: StubEl[] = []
  attrs: Record<string, string> = {}
  dataset: Record<string, string> = {}
  parentNode: StubEl | null = null
  className = ''
  href = ''
  target = ''
  rel = ''
  type = ''
  onclick: ((event: StubEvent) => void) | null = null
  private _text = ''
  constructor(tag: string) { this.tagName = tag }
  appendChild(node: StubEl) { this.children.push(node); node.parentNode = this; return node }
  replaceChild(next: StubEl, prev: StubEl) {
    const i = this.children.indexOf(prev)
    if (i >= 0) this.children[i] = next
    next.parentNode = this
    prev.parentNode = null
    return prev
  }
  setAttribute(key: string, value: string) { this.attrs[key] = value }
  addEventListener(type: string, fn: (event: StubEvent) => void) { if (type === 'click') this.onclick = fn }
  /** 锚点 click 的桩：真 DOM 里这是打开新标签页的动作，这里只记录去了哪。 */
  click() { if (this.tagName === 'a') opened.push({ href: this.href, target: this.target }) }
  set textContent(value: string) { this._text = value }
  get textContent() { return this._text }
  get firstChild() { return this.children[0] ?? null }
  get id() { return this.attrs.id ?? '' }
  set id(value: string) { this.attrs.id = value }
}

const store = new Map<string, string>()
/** 链接被打开过的 URL（桌面壳里由锚点 click 触发，测试只验"去哪了"）。 */
const opened: Array<{ href: string; target: string }> = []
const head = new StubEl('head')

/** 造一个指定语言的文档，返回可注入的 document。 */
function fakeDocument(lang: string): Document {
  const doc = {
    documentElement: { lang },
    head,
    createElement: (tag: string) => new StubEl(tag),
    createElementNS: (_ns: string, tag: string) => new StubEl(tag),
    getElementById: (id: string) => head.children.find((node) => node.id === id) ?? null,
  }
  ;(globalThis as { document?: unknown }).document = doc
  return doc as unknown as Document
}

/** 摊平成一串可断言的值：链接属性 + 所有文本。 */
function flatten(node: StubEl, out: (string | Record<string, string>)[] = []) {
  if (node.tagName === 'a') out.push({ href: node.href, target: node.target, rel: node.rel })
  if (node.textContent) out.push(node.textContent)
  for (const child of node.children) flatten(child, out)
  return out
}

const REPO = 'https://github.com/drscrewdriver/dsh-browser-cdp'
const ISSUES = REPO + '/issues/new'
const SUPPORT_KEY = 'dsh.star.browser-cdp.v4.supported'
/** v4 加载即清的三个旧键（v3.supported 作废，不迁值）。 */
const LEGACY_KEYS = [
  'dsh.star.browser-cdp.v3.supported',
  'dsh.star.browser-cdp.v2.dismissed',
  'dsh.star.browser-cdp.dismissed',
]

/** 按类名在子树里找一个元素。 */
function byClass(row: StubEl, cls: string): StubEl | undefined {
  // v4 起动作按钮是「dsh-star-btn dsh-star-support」双子类，按空白切词比对。
  if (row.className.split(/\s+/).includes(cls)) return row
  for (const child of row.children) {
    const hit = byClass(child, cls)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** 按类名收集子树里所有匹配元素（胶囊三动作要数个数）。 */
function byClassAll(row: StubEl, cls: string, out: StubEl[] = []): StubEl[] {
  if (row.className.split(/\s+/).includes(cls)) out.push(row)
  for (const child of row.children) byClassAll(child, cls, out)
  return out
}

/** 按文本找元素（按钮 / ⭐ / 💬 靠文案区分）。 */
function byText(row: StubEl, needle: string): StubEl | undefined {
  if (row.textContent.includes(needle) && row.children.length === 0) return row
  for (const child of row.children) {
    const hit = byText(child, needle)
    if (hit !== undefined) return hit
  }
  return undefined
}

beforeEach(() => {
  store.clear()
  opened.length = 0
  head.children.length = 0
  ;(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)) },
    removeItem: (key: string) => { store.delete(key) },
  }
})

describe('star-row 副本（S 档 v4 三动作描边胶囊）', () => {
  it('渲染两行页脚：行1 版本·问句·⭐star·[我已支持]，行2 💬issue', () => {
    fakeDocument('zh-CN')
    const row = mountStarRow() as unknown as StubEl
    expect(row.className).toBe('dsh-star-foot')
    const lines = row.children.filter((c) => c.className === 'dsh-star-foot-line')
    expect(lines.length).toBe(2)
    const line1 = JSON.stringify(flatten(lines[0]!))
    const line2 = JSON.stringify(flatten(lines[1]!))
    expect(line1).toContain('觉得好用？')
    expect(line1).toContain('去 GitHub 点个 Star')
    expect(line1).toContain('我已支持')
    expect(line2).toContain('反馈建议 / 提 issue')
    // 按钮在第一行（与 star 同行），issue 在第二行且第一行没有 issue
    expect(line1).not.toContain('反馈建议')
    expect(line2).not.toContain('我已支持')
    // 版本徽章由 sync 从 package.json 烘入，是版本哨兵
    expect(line1).toMatch(/v\d+\.\d+\.\d+/)
    const flat = flatten(row)
    expect(flat).toContainEqual({ href: REPO, target: '_blank', rel: 'noopener noreferrer' })
    expect(flat).toContainEqual({ href: ISSUES, target: '_blank', rel: 'noopener noreferrer' })
  })

  it('确认按钮是 <button>，不是链接，且没有旧式 cta/hide 胶囊', () => {
    fakeDocument('zh-CN')
    const row = mountStarRow() as unknown as StubEl
    const btn = byClass(row, 'dsh-star-support')!
    expect(btn).toBeDefined()
    expect(btn.tagName).toBe('button')
    expect(btn.type).toBe('button')
    expect(byClass(row, 'dsh-star-cta')).toBeUndefined()
    expect(byClass(row, 'dsh-star-hide')).toBeUndefined()
  })

  it('三个动作都是 dsh-star-btn 描边胶囊：⭐ / 💬 是 <a>，「我已支持」是 <button>', () => {
    fakeDocument('zh-CN')
    const row = mountStarRow() as unknown as StubEl
    const btns = byClassAll(row, 'dsh-star-btn')
    expect(btns.length).toBe(3)
    expect(btns.map((b) => b.tagName).sort()).toEqual(['a', 'a', 'button'])
    // 两个链接胶囊分别去仓库与 issues；按钮无 href（纯本地收敛动作）
    expect(btns.filter((b) => b.tagName === 'a').map((b) => b.href).sort()).toEqual([ISSUES, REPO].sort())
    expect(btns.find((b) => b.tagName === 'button')!.href).toBe('')
  })

  it('文案随 documentElement.lang 切换，未知语言回落英文（含 support 键）', () => {
    const cases: Array<[string, string, string]> = [
      ['ja', 'お役に立っていますか', 'サポートしました'],
      ['ko', '유용한가요', '지원했습니다'],
      ['de', 'Hilfreich', 'Unterstützt, danke'],
      ['pt', 'Achou útil', 'Já apoiei'],
    ]
    for (const [lang, ask, support] of cases) {
      fakeDocument(lang)
      const text = JSON.stringify(flatten(mountStarRow() as unknown as StubEl))
      expect(text).toContain(ask)
      expect(text).toContain(support)
    }
    fakeDocument('xx-YY')
    const en = JSON.stringify(flatten(mountStarRow() as unknown as StubEl))
    expect(en).toContain('Finding it useful')
    expect(en).toContain('Supported, thanks')
  })

  it('点 ⭐ 只跳转，不收敛、不写任何键', () => {
    fakeDocument('zh-CN')
    const host = new StubEl('div')
    const row = mountStarRow() as unknown as StubEl
    host.appendChild(row)
    const star = byText(row, '去 GitHub 点个 Star')!
    star.click()
    expect(opened).toContainEqual({ href: REPO, target: '_blank' })
    expect(host.children[0]!.className).toBe('dsh-star-foot')
    expect(store.get(SUPPORT_KEY)).toBeUndefined()
    expect(JSON.stringify(flatten(host))).toContain('觉得好用')
  })

  it('点 💬 issue 只跳转，不收敛、不写任何键', () => {
    fakeDocument('zh-CN')
    const host = new StubEl('div')
    const row = mountStarRow() as unknown as StubEl
    host.appendChild(row)
    const issue = byText(row, '反馈建议')!
    issue.click()
    expect(opened).toContainEqual({ href: ISSUES, target: '_blank' })
    expect(host.children[0]!.className).toBe('dsh-star-foot')
    expect(store.get(SUPPORT_KEY)).toBeUndefined()
  })

  it('按「我已支持」才写 v4.supported 并收敛为仓库地址 + 💬 issue 胶囊', () => {
    fakeDocument('zh-CN')
    const host = new StubEl('div')
    const row = mountStarRow() as unknown as StubEl
    host.appendChild(row)
    const btn = byClass(row, 'dsh-star-support')!
    btn.onclick!({ prevented: false, stopped: false, preventDefault() {}, stopPropagation() {} })
    expect(store.get(SUPPORT_KEY)).toBe('1')
    const collapsed = host.children[0]!
    expect(collapsed.className).toBe('dsh-star-foot-collapsed')
    const flat = JSON.stringify(flatten(collapsed))
    // 收敛后：保留仓库地址（中性链接）与 issue，去掉 star 话术与按钮
    expect(flat).toContain(REPO)
    expect(flat).toContain('反馈建议')
    expect(flat).not.toContain('觉得好用')
    expect(flat).not.toContain('我已支持')
    expect(flat).not.toContain('去 GitHub 点个 Star')
  })

  it('已支持态（v4.supported=1）：直接给收敛形态，星号话术与按钮都消失', () => {
    store.set(SUPPORT_KEY, '1')
    fakeDocument('zh-CN')
    const row = mountStarRow() as unknown as StubEl
    expect(row.className).toBe('dsh-star-foot-collapsed')
    const flat = flatten(row)
    expect(flat).toContainEqual({ href: REPO, target: '_blank', rel: 'noreferrer' })
    expect(flat.some((v) => typeof v === 'object' && v.href === ISSUES)).toBe(true)
    expect(JSON.stringify(flat)).not.toContain('觉得好用')
    expect(JSON.stringify(flat)).not.toContain('我已支持')
  })

  it('三个旧键（v3.supported / v2.dismissed / .dismissed）加载即清、不迁值，仍显示完整页脚', () => {
    for (const key of LEGACY_KEYS) store.set(key, '1')
    fakeDocument('zh-CN')
    const row = mountStarRow() as unknown as StubEl
    expect(row.className).toBe('dsh-star-foot')
    expect(JSON.stringify(flatten(row))).toContain('觉得好用')
    // 三个旧键都是「加载即清、不迁值」——不迁值意味着 v4 键仍为空
    for (const key of LEGACY_KEYS) expect(store.has(key)).toBe(false)
    expect(store.has(SUPPORT_KEY)).toBe(false)
  })
})
