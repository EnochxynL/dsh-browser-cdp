// 1.20.0-rc.17 — `resolveUrl`：跟着跳转壳走一趟，只回答最终地址。
//
// 为什么需要它：Brave 的结果 href 是 `/go/v1#<密文>`，真链由页面 JS 解密后 location.replace，
// 服务端拿不到（fragment 不发给服务器）。实测 0.5–1.8 s/条，是唯一能拿到真链的路。
//
// 断法：假 CDP 客户端。真起浏览器做不到（要代理 + 有头 + 人工过验证码），
// 而这条链路的判据全在「导航后的 finalUrl 与 humanCheck」上——两者都能在假客户端里精确摆出。
import { describe, it, expect } from 'vitest'
import { createBrowserFetchService } from '../src/browser-fetch.ts'

interface FakeOpts {
  /** 导航后 NETWORK 层报告的最终地址（模拟跳转壳解析结果）。 */
  finalUrl: string
  /** 落地页是否撞人机验证。 */
  wall?: { detected: boolean; kind: string | null }
  /** 让 connect 直接抛（模拟没有可连端点）。 */
  dead?: boolean
}

function fakeConnect(opts: FakeOpts) {
  const handlers = new Map<string, Array<(...args: any[]) => void>>()
  const client = {
    on(event: string, cb: (...args: any[]) => void) {
      const list = handlers.get(event) ?? []
      list.push(cb)
      handlers.set(event, list)
      return () => {
        const l = handlers.get(event) ?? []
        const i = l.indexOf(cb)
        if (i >= 0) l.splice(i, 1)
      }
    },
    async call(method: string, params?: { expression?: string }) {
      // rc.18：resolveUrl 会轮询 location.href 等地址变化（fragment 不在 Network 事件里）。
      // 地址第一次被问就返回「已跳转」，好让用例跑在毫秒级而不是等满 15 s。
      if (method === 'Runtime.evaluate' && String(params?.expression ?? '').includes('location.href')) {
        return { result: { value: opts.finalUrl } }
      }
      switch (method) {
        case 'Target.createTarget': return { targetId: 't1' }
        case 'Target.attachToTarget': return { sessionId: 's1' }
        case 'Page.enable':
        case 'Network.enable':
        case 'Network.setExtraHTTPHeaders':
        case 'Target.closeTarget': return {}
        case 'Page.navigate': {
          // 一跳完成：先报 Document 响应（带最终地址），再报 load。
          queueMicrotask(() => {
            for (const cb of handlers.get('Network.responseReceived') ?? []) {
              cb({ type: 'Document', response: { status: 200, url: opts.finalUrl } }, 's1')
            }
            for (const cb of handlers.get('Page.loadEventFired') ?? []) cb({}, 's1')
          })
          return {}
        }
        case 'Runtime.evaluate':
          return { result: { value: { html: '<html><body>ok</body></html>', hc: opts.wall ?? { detected: false, kind: null } } } }
        default: return {}
      }
    },
  }
  return async () => {
    if (opts.dead) throw new Error('endpoint gone')
    return { client, close: () => {} } as never
  }
}

const SHELL = 'https://search.brave.com/go/v1#AWIicIEi0aBTaw2wBAHzEmS4UVqC76uzFuGaJGi4gETkYxcw'

function svc(opts: FakeOpts, endpoint: string | null = 'ws://127.0.0.1:9222/devtools/browser/x') {
  return createBrowserFetchService({
    resolveEndpoint: async () => endpoint,
    connect: fakeConnect(opts),
  })
}

describe('resolveUrl（跳转壳解析）', () => {
  it('返回最终地址，而不是请求地址', async () => {
    const out = await svc({ finalUrl: 'https://www.deepseek.com/en/' }).resolveUrl({ url: SHELL })
    expect(out).toEqual({ ok: true, url: 'https://www.deepseek.com/en/' })
  })

  it('地址没变 → no-redirect（它是普通页，不是壳）', async () => {
    // 关键：Location 轮询会把「地址没变」如实报回来，不会把壳当成跳转结果。
    const out = await svc({ finalUrl: SHELL }).resolveUrl({ url: SHELL, timeoutMs: 1500 })
    expect(out.ok).toBe(false)
    if (out.ok === false) {
      expect(out.error.code).toBe('no-redirect')
      expect(out.error.message).toContain('did not resolve')
    }
  })

  it('空 url → bad-request，且不建连接', async () => {
    const out = await svc({ finalUrl: 'https://x.test/' }).resolveUrl({ url: '   ' })
    expect(out.ok).toBe(false)
    if (out.ok === false) expect(out.error.code).toBe('bad-request')
  })

  it('落地页撞人机验证 → bot-wall，文案带最终地址与下一步', async () => {
    const out = await svc({ finalUrl: 'https://search.brave.com/challenge', wall: { detected: true, kind: 'captcha' } })
      .resolveUrl({ url: SHELL })
    expect(out.ok).toBe(false)
    if (out.ok === false) {
      expect(out.error.code).toBe('bot-wall')
      expect(out.error.message).toContain('search.brave.com/challenge')
    }
  })

  it('端点死掉 → 如实报错，不抛', async () => {
    const out = await svc({ finalUrl: 'https://x.test/' }, null).resolveUrl({ url: SHELL })
    expect(out.ok).toBe(false)
    if (out.ok === false) expect(out.error.code).toBe('no-browser')
  })

  it('quickSearch 缺省为 false：没有端点时绝不自作主张拉起临时 Chrome', async () => {
    // 这条是「就地拉起浏览器」的闸：一个只要地址的调用不该在用户桌面上弹窗。
    const out = await svc({ finalUrl: 'https://x.test/' }, null).resolveUrl({ url: SHELL })
    expect(out.ok).toBe(false)
    if (out.ok === false) {
      expect(out.error.code).toBe('no-browser')
      expect(out.error.message).toContain('quickSearch')
    }
  })
})
