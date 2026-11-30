// 真机验证（vitest，直接 import src）：quickSearch flag 拉起临时 Chrome → 抓百度 SERP
import { describe, it, expect } from 'vitest'
import { createBrowserFetchService } from '../src/browser-fetch.ts'
import { quickSearchChromeStatus, shutdownQuickSearchChrome } from '../src/search-chrome.ts'

const STATE_DIR = 'C:\\Users\\joshua\\AppData\\Local\\Temp\\quicksearch-smoke'

describe.skipIf(process.env.RUN_QUICKSEARCH_SMOKE !== '1')('quickSearch real-machine smoke', () => {
  it(
    'launches its own Chrome and parses a real Baidu SERP',
    async () => {
      const svc = createBrowserFetchService({ stateDir: STATE_DIR })
      const t0 = Date.now()
      const res = await svc.fetchRenderedHtml({
        url: 'https://www.baidu.com/s?ie=utf-8&wd=DeepSeek%20Harness',
        waitUntil: 'load',
        maxBytes: 3_000_000,
        timeoutMs: 40_000,
        quickSearch: true,
        quickSearchOptions: { keepAliveMs: 0 },
      })
      const elapsed = Date.now() - t0
      console.log('elapsed:', elapsed, 'ms')

      if (!res.ok) {
        console.log('FAILED error:', JSON.stringify(res.error))
      } else {
        const html = res.html
        const rows = (html.match(/class="[^"]*c-container/g) || []).length
        console.log('finalUrl:', res.finalUrl)
        console.log('statusCode:', res.statusCode)
        console.log('htmlBytes:', html.length)
        console.log('humanCheck:', JSON.stringify(res.humanCheck))
        console.log('runtime:', JSON.stringify(res.runtime))
        console.log('c-container hits:', rows)
        console.log('title:', (html.match(/<title>([^<]*)<\/title>/) || [])[1])
        expect(rows).toBeGreaterThan(0)
      }
      console.log('quickChrome status:', JSON.stringify(quickSearchChromeStatus(STATE_DIR)))
      await shutdownQuickSearchChrome(STATE_DIR)
      expect(res.ok).toBe(true)
    },
    120_000,
  )
})
