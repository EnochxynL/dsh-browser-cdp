// 1.20.0-rc.7 — task_1.9：`FetchRenderedRequest.quickSearchOptions` 的 `slotKey` / `proxy`
// 必须一路透传到 `ensureQuickSearchChrome`（Phase 1 收口的那条缝）。
//
// 断法：把 `spawn` 换掉看真实 argv。这条链路里 argv 是**唯一**能证明
// 「请求带的出口 → 真到了 Chrome 启动参数」的证据；中间任何一环把 proxy 吞掉都会让它消失。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createBrowserFetchService } from '../src/browser-fetch.ts'
import { statePathFor } from '../src/search-chrome.ts'

const captured = vi.hoisted(() => ({ argv: [] as string[][] }))

vi.mock('node:child_process', async () => {
  const { EventEmitter: EE } = await import('node:events')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  class FakeChild extends EE {
    pid = 555_555
    stderr = new EE()
    stdout = new EE()
    stdin = null
    kill(): boolean {
      return true
    }
  }
  return {
    ...real,
    spawn: (_command: string, args: string[]) => {
      captured.argv.push(args)
      const child = new FakeChild()
      queueMicrotask(() => {
        // 端点指向一个不存在的 ws：本用例只关心启动参数，不关心 CDP 握手
        child.stderr.emit('data', Buffer.from('DevTools listening on ws://127.0.0.1:1/devtools/browser/fake\n'))
      })
      return child
    },
  }
})

void EventEmitter // 保持顶部 import 有用（FakeChild 在 mock 工厂里另取一份）

const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  captured.argv.length = 0
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'bf-egress-'))
  dirs.push(dir)
  return dir
}

/** 只走到「拉起 quick-search Chrome」这一步就够：CDP 连接直接抛，不产生真实流量。 */
function serviceFor(dir: string) {
  return createBrowserFetchService({
    stateDir: dir,
    resolveEndpoint: async () => null,
    connect: async () => {
      throw new Error('no cdp in this test')
    },
  })
}

describe('quickSearchOptions 的出口透传（task_1.9）', () => {
  it('请求带 proxy → 启动参数里有 --proxy-server，落在 proxy 槽', async () => {
    const dir = await tempStateDir()
    const svc = serviceFor(dir)

    await svc.fetchRenderedHtml({
      url: 'https://example.com/s',
      quickSearch: true,
      quickSearchOptions: { slotKey: 'proxy', proxy: 'http://127.0.0.1:7890', headless: true, keepAliveMs: 0 },
      maxBytes: 1_000,
      timeoutMs: 3_000,
    })

    expect(captured.argv.length).toBeGreaterThan(0)
    const argv = captured.argv[0]!
    expect(argv).toContain('--proxy-server=http://127.0.0.1:7890')
    expect(argv.some((arg) => arg.startsWith('--proxy-bypass-list='))).toBe(true)
    expect(argv.some((arg) => arg.startsWith('--user-data-dir=') && arg.includes('search-profile-proxy'))).toBe(true)

    const record = JSON.parse(await readFile(statePathFor(dir, 'proxy'), 'utf8')) as { proxy: string }
    expect(record.proxy).toBe('http://127.0.0.1:7890')
  })

  it('请求走 direct（proxy 空）→ 启动参数里没有 --proxy-server，落在 direct 槽', async () => {
    const dir = await tempStateDir()
    const svc = serviceFor(dir)

    await svc.fetchRenderedHtml({
      url: 'https://example.com/s',
      quickSearch: true,
      quickSearchOptions: { slotKey: 'direct', proxy: '', headless: true, keepAliveMs: 0 },
      maxBytes: 1_000,
      timeoutMs: 3_000,
    })

    const argv = captured.argv[0]!
    expect(argv.filter((arg) => arg.startsWith('--proxy-server'))).toEqual([])
    expect(argv.some((arg) => arg.startsWith('--user-data-dir=') && arg.includes('search-profile-direct'))).toBe(true)

    const record = JSON.parse(await readFile(statePathFor(dir, 'direct'), 'utf8')) as { proxy: string }
    expect(record.proxy).toBe('')
  })
})
