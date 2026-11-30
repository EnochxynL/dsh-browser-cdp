// 端到端（真机）· 在 dsh-browser-cdp 仓内跑：
// 真实 quickSearch Chrome 抓百度 SERP → 交给 union-search 的抽取逻辑 → 出 sources
//
// 为什么放在 browser-cdp 仓：union-search 的 lib/index.js 可以直接 import（无宿主
// peer 依赖），而 browser-cdp 的 browser-fetch 就在本仓 src 里——两边都能拿到，
// 是唯一不需要跨仓 peer 解析就能跑通真链路的组合。
import { describe, it, expect } from 'vitest'
import { createBrowserFetchService } from '../src/browser-fetch.ts'
import { browserSearch } from '../../dsh-union-search/lib/index.js'

describe.skipIf(process.env.RUN_QUICK_E2E !== '1')('quickSearch 端到端（真机）', () => {
  it(
    '真 Chrome 抓百度 → union-search 抽取 → sources',
    async () => {
      const svc = createBrowserFetchService({ stateDir: 'C:\\Users\\joshua\\AppData\\Local\\Temp\\quicksearch-e2e' })
      const res = await browserSearch(svc, { engine: 'baidu', query: 'DeepSeek Harness', quickSearch: true })

      console.log('ok:', res.ok, '| code:', res.ok ? '-' : res.code)
      if (!res.ok) {
        console.log('message:', String(res.message).slice(0, 300))
        expect(res.ok).toBe(true)
        return
      }
      console.log('allCount:', res.value.allCount, '| visibleCount:', res.value.visibleCount)
      console.log('kindCounts:', JSON.stringify(res.value.kindCounts))
      console.log('htmlBytes:', res.value.htmlBytes)
      console.log('truncated:', res.value.truncated)
      console.log('first url:', res.value.sources[0]?.url)
      console.log('first title:', String(res.value.sources[0]?.title ?? '').slice(0, 70))
      console.log('total sources:', res.value.sources.length)

      expect(res.value.sources.length).toBeGreaterThan(0)
      for (const s of res.value.sources) {
        expect(s.url).not.toMatch(/baidu\.com\/link/)
        expect(s.url).toMatch(/^https?:\/\//)
      }
    },
    120_000,
  )
})
