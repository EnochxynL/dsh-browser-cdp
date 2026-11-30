import { describe, it, expect } from 'vitest'
import { apply } from '../src/index.ts'

/**
 * 宿主侧冒烟：用最小 ctx 把插件真跑一遍 apply()，验证
 *   1) `ctx.inject(['commands'])` 门控真的触发命令注册
 *   2) 注册出来的 handler 能在不碰模型/子进程的情况下返回契约文本
 *
 * 这不是替代 dsh-tui 端到端（那需要 token 鉴权），而是把「apply → 注册 → 执行」
 * 这一段在进程内跑实，避免只靠静态 grep 证明产物里有字符串。
 */
function makeHost() {
  const registrations: Array<Record<string, unknown>> = []
  const commands = {
    register: (definition: unknown) => {
      registrations.push(definition as Record<string, unknown>)
      return () => {}
    },
    list: () => registrations,
  }
  const settingsStore = { value: {} as Record<string, unknown>, revision: 1 }
  // ctx.provide 的记账：1.20.0 起插件向宿主提供两个跨插件服务，这里断言它们真的挂上了
  // （grep 产物字符串只能证明「代码在包里」，证明不了「apply 时确实 provide」）。
  const provides = new Map<string, unknown>()
  const ctx: Record<string, unknown> = {
    tools: { register: (tool: unknown) => tool, restrict: () => {} },
    subprocess: {
      spawn: () => {
        throw new Error('host-smoke: 子进程在冒烟里被禁止')
      },
    },
    provide: (name: string, value: unknown) => {
      provides.set(name, value)
      return () => { provides.delete(name) }
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    get: (name: string) => {
      if (name === 'settings') return { describe: () => [{ ns: 'dsh-browser-cdp', value: settingsStore.value, revision: settingsStore.revision }] }
      return undefined
    },
    on: () => () => {},
    effect: (fn: () => unknown) => {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') (disposer as () => void)() }
    },
    inject: (deps: string[], callback: (forked: unknown) => void) => {
      if (!deps.includes('commands')) return
      callback({ ...ctx, commands })
    },
  }
  return { ctx, registrations, provides }
}

describe('browser-cdp host smoke', () => {
  it('apply() 在最小宿主上注册 /bcdp，且 status 子命令可执行', async () => {
    const { ctx, registrations } = makeHost()
    apply(ctx as never, {})
    const bcdp = registrations.find((entry) => entry.name === 'bcdp')
    expect(bcdp, 'apply() 应通过 ctx.inject([commands]) 注册 /bcdp').toBeTruthy()
    expect(String((bcdp!.input as { hint?: string }).hint)).toContain('status')

    const handler = bcdp!.handler as (invocation: { rawInput?: string }) => Promise<{ kind: string; text: string }>
    const result = await handler({ rawInput: 'status' })
    expect(result.kind).toBe('success')
    expect(result.text).toContain('bcdp status')
    expect(result.text.split('\n').length).toBeLessThanOrEqual(40)
    for (const line of result.text.split('\n')) expect(line.length).toBeLessThanOrEqual(80)

    const help = await handler({ rawInput: 'help' })
    expect(help.text).toContain('/bcdp tabs')
  })

  it('apply() 向宿主 provide 两个跨插件服务：browser-fetch + browser-quick-search', () => {
    const { ctx, provides } = makeHost()
    apply(ctx as never, {})

    // 抓一页：消费方（union-search）用
    expect(provides.has('browser-fetch')).toBe(true)
    const fetchSvc = provides.get('browser-fetch') as { fetchRenderedHtml?: unknown }
    expect(typeof fetchSvc.fetchRenderedHtml).toBe('function')

    // 管进程池：doctor / 设置面板用（rc.12 / task_1B.5）
    const qs = provides.get('browser-quick-search') as {
      name?: string
      version?: number
      pool?: unknown
      slot?: unknown
      escalate?: unknown
      revert?: unknown
    }
    expect(qs, 'apply() 应 provide browser-quick-search').toBeTruthy()
    expect(qs.name).toBe('browser-quick-search')
    expect(qs.version).toBe(1)
    for (const method of ['pool', 'slot', 'escalate', 'revert', 'noteSuccess', 'shutdown', 'shutdownAll']) {
      expect(typeof (qs as unknown as Record<string, unknown>)[method], `${method} 必须可调用`).toBe('function')
    }
    // 空池时空池：面板打开时通常就是这种状态，不该因此抛
    expect((qs.pool as () => unknown)()).toEqual({ running: false, slots: [] })
  })
})
