// 1.20.0-rc.1 — quick-search 实例池地基（task_1.1 + 1.2 + 1.3）
//
// 全部用例都不需要真 Chrome：
//  - 路径 / sanitize 是纯函数；
//  - 复用判据用**本地假 CDP 端点**（真 HTTP server 应答 /json/version）+ 一个可控的
//    替身进程 pid 伪造「活着且应答」的落盘记录，所以走的是真的复用分支，不是打桩；
//    ⚠ 替身不能用 `process.pid`：复用走 shutdown 时会 `process.kill(pid)`，
//    拿自己当 pid 会把 vitest worker 打死（表现为 `ERR_IPC_CHANNEL_CLOSED`）。
//  - 重启分支用**不存在的 chromePath**：spawn 立刻 ENOENT 失败，于是 ensure 以
//    「failed to spawn」失败——这正好证明它**没有复用**（复用会直接 resolved）。
//    spawn 失败只发 error 不发 exit，所以 watchDevtoolsUrl 必须接 error，否则会白等 20s。
import { describe, it, expect, afterAll, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureQuickSearchChrome,
  profileDirFor,
  quickSearchChromeStatus,
  sanitize,
  shutdownAllQuickSearchChrome,
  shutdownQuickSearchChrome,
  statePathFor,
  type ChromeSlotKey,
} from '../src/search-chrome.ts'

const dirs: string[] = []
const servers: Server[] = []
const sleepers: ChildProcess[] = []

/** 一个真的活着、可以被随便 kill 的替身进程，充当「落盘记录里的 pid」。 */
async function fakeAlivePid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  sleepers.push(child)
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  return child.pid ?? -1
}

afterEach(async () => {
  // ⚠ 池是**模块级**的：不清干净，上一个用例的槽会带着「还活着的假 CDP 端点」被下一个用例复用，
  // 测试就变成互相喂假数据（本文件 rc.3 阶段真踩过：新 seed 的 pid 从来没被登记进池）。
  // 所以每个用例收尾必须 shutdownAll，不能只 shutdown direct。
  for (const dir of dirs.splice(0)) {
    await shutdownAllQuickSearchChrome(dir).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

afterAll(() => {
  for (const server of servers.splice(0)) server.close()
  for (const child of sleepers.splice(0)) {
    try { child.kill() } catch { /* already gone */ }
  }
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-pool-'))
  dirs.push(dir)
  return dir
}

/** 假 CDP：只应答 /json/version，返回一个可解析的 webSocketDebuggerUrl。 */
async function fakeCdp(): Promise<{ wsUrl: string; port: number }> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/json/version') === true) {
      const port = (server.address() as { port: number }).port
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }))
      return
    }
    res.statusCode = 404
    res.end('nope')
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`, port }
}

/**
 * 落一条「pid 活着 + 端点应答 + 指定代理」的磁盘记录，用来喂复用分支。
 *
 * `headless` 自 rc.9 起也落盘，并且**复用时的状态以记录为准**（不是本次请求的参数），
 * 所以这里要能把「这个实例当初是怎么起的」写清楚。不传则写 `false`（1.18.0 的默认：有头）。
 */
async function seedRecord(
  dir: string,
  slot: ChromeSlotKey,
  proxy: string,
  headless = false,
): Promise<{ wsUrl: string; pid: number }> {
  const { wsUrl, port } = await fakeCdp()
  const pid = await fakeAlivePid()
  const record = {
    pid, // 活着的替身进程：isAlive 必为真，且被误杀也不影响测试进程
    port,
    wsUrl,
    profileDir: profileDirFor(dir, slot),
    startedAt: Date.now(),
    proxy,
    headless,
  }
  await writeFile(statePathFor(dir, slot), JSON.stringify(record, null, 2), 'utf8')
  return { wsUrl, pid }
}

const NO_SUCH_CHROME = path.join(tmpdir(), 'qs-pool-no-such-chrome-binary.exe')

/** 重启分支的确定性失败：spawn ENOENT。 */
const SPAWN_FAILED = /failed to spawn|did not announce|exited before announcing/i

/** pid 是否还活着（EPERM = 存在但无权限，仍算活）。 */
const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

const sleep = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

const waitUntil = async (check: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await sleep(25)
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

/** 等进程真的退出：`process.kill` 只是投递信号，sync 断言会看到还没死的那一拍。 */
const waitForPidGone = async (pid: number, timeoutMs = 3_000): Promise<void> => {
  await waitUntil(() => Promise.resolve(!isPidAlive(pid)), timeoutMs)
}

const fileExists = async (file: string): Promise<boolean> => {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

describe('sanitize — 槽键防路径穿越（task_1.2）', () => {
  it('engine:BRAVE/x 只剩合法字符', () => {
    const out = sanitize('engine:BRAVE/x')
    expect(out).toMatch(/^[a-z0-9_-]+$/)
    expect(out).toBe('engine-brave-x')
  })

  it('穿越片段不会留下分隔符或点', () => {
    const out = sanitize('../../etc/passwd')
    expect(out).toMatch(/^[a-z0-9_-]+$/)
    expect(out).not.toContain('/')
    expect(out).not.toContain('.')
    expect(out).not.toContain('\\')
  })

  it('空键退化为固定值，不产生空文件名', () => {
    expect(sanitize('   ')).toBe('slot')
  })
})

describe('按槽路径隔离（task_1.2）', () => {
  it('direct 与 proxy 的状态文件/profile 目录都不同', () => {
    const dir = 'C:\\state-for-test'
    expect(statePathFor(dir, 'direct')).not.toBe(statePathFor(dir, 'proxy'))
    expect(profileDirFor(dir, 'direct')).not.toBe(profileDirFor(dir, 'proxy'))
    expect(path.basename(statePathFor(dir, 'direct'))).toBe('search-chrome-direct.json')
    expect(path.basename(statePathFor(dir, 'proxy'))).toBe('search-chrome-proxy.json')
    expect(path.basename(profileDirFor(dir, 'proxy'))).toBe('search-profile-proxy')
  })

  it('engine:<id> 键落在带 sanitize 的名字上', () => {
    expect(path.basename(statePathFor(undefined, 'engine:BRAVE/x'))).toBe('search-chrome-engine-brave-x.json')
  })
})

describe('复用校验含出口代理（task_1.3）', () => {
  it('pid 活 + CDP 应答 + 代理一致 → 复用', async () => {
    const dir = await tempStateDir()
    const { wsUrl, pid } = await seedRecord(dir, 'direct', 'http://a.example:1')

    const ep = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: 'http://a.example:1', keepAliveMs: 0 })

    expect(ep.reused).toBe(true)
    expect(ep.pid).toBe(pid)
    expect(ep.wsUrl).toBe(wsUrl)
    const status = quickSearchChromeStatus(dir)
    expect(status.running).toBe(true)
    expect(status.slots).toHaveLength(1)
    expect(status.slots[0]).toMatchObject({ key: 'direct', pid, proxy: 'http://a.example:1', headless: false })
  })

  it('代理变了 → 不复用，杀旧建新（旧状态文件被清）', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', 'http://a.example:1')

    // 先让 'direct' 槽进内存（走复用分支）
    const first = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: 'http://a.example:1', keepAliveMs: 0 })
    expect(first.reused).toBe(true)

    // 同槽换代理：必须重建。chromePath 用 node 冒充，Chrome 参数会让它立刻退出，
    // 于是 ensure 以「未宣布端点」失败 —— 若它错误地复用了旧实例，这里会 resolved。
    await expect(
      ensureQuickSearchChrome({
        stateDir: dir,
        slotKey: 'direct',
        proxy: 'http://b.example:2',
        chromePath: NO_SUCH_CHROME,
        keepAliveMs: 0,
      }),
    ).rejects.toThrow(SPAWN_FAILED)

    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(false)
    expect(quickSearchChromeStatus(dir).running).toBe(false)
  })

  it('磁盘记录代理不一致时也不复用', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', 'http://a.example:1')

    // 不预热内存槽：直接用不同代理取用，走磁盘判据
    await expect(
      ensureQuickSearchChrome({
        stateDir: dir,
        slotKey: 'direct',
        proxy: 'http://c.example:3',
        chromePath: NO_SUCH_CHROME,
        keepAliveMs: 0,
      }),
    ).rejects.toThrow(SPAWN_FAILED)
  })

  it('direct 槽的记录不会被 proxy 槽认领（槽彼此隔离）', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', '')

    await expect(
      ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', chromePath: NO_SUCH_CHROME, keepAliveMs: 0 }),
    ).rejects.toThrow(SPAWN_FAILED)

    // 关不存在的 proxy 槽不应影响 direct 槽的落盘记录
    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(true)
  })
})

describe('shutdownQuickSearchChrome 语义保持（1.18.0 兼容）', () => {
  it('只清 direct 槽，proxy 槽的状态文件留着', async () => {
    const dir = await tempStateDir()
    await seedRecord(dir, 'direct', '')
    await seedRecord(dir, 'proxy', 'http://p.example:9')

    await shutdownQuickSearchChrome(dir)

    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(false)
    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(true)
  })
})

/**
 * 1.20.0-rc.2 — task_1.4：空闲自毁**按槽**计时。
 *
 * 真定时器 + 短 keepAlive（150ms），不搞 fake timer：`shutdownSlot` 是 async（要 rm 状态文件），
 * 假时钟管不到 fsp 的微任务，测出来的「已关闭」会早一拍。
 */
describe('按槽空闲计时（task_1.4）', () => {
  it('两槽不同 keepAlive：先到期的只关自己', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    const proxy = await seedRecord(dir, 'proxy', 'http://p.example:9')

    const a = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 150 })
    const b = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: 'proxy',
      proxy: 'http://p.example:9',
      keepAliveMs: 5_000,
    })
    expect(a.reused).toBe(true)
    expect(b.reused).toBe(true)

    // 直连槽到期自毁；状态文件必须从**这个** stateDir 消失（不是默认目录）
    await waitUntil(async () => !(await fileExists(statePathFor(dir, 'direct'))))

    await waitForPidGone(direct.pid)
    // 代理槽一根汗毛都不能少：文件在、进程在（且过一小会儿也还在，排除「杀得慢」）
    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(true)
    await sleep(150)
    expect(isPidAlive(proxy.pid)).toBe(true)
  })

  it('keepAliveMs<=0 表示不自动关', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')

    const ep = await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    expect(ep.reused).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(isPidAlive(direct.pid)).toBe(true)
    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(true)
  })
})

/**
 * 1.20.0-rc.3 — task_1.5：按槽关闭 + 全关。
 *
 * 关键两条语义：
 *  - 不带 slotKey 只关 `direct`（1.18.0 兼容：老调用方不该顺手杀掉别的出口）；
 *  - 全关要能收**磁盘残留**（上一个宿主进程被强杀留下的孤儿 Chrome），但不能凭 pid 硬杀
 *    —— pid 会被系统回收，先要「端点真的应答」证明那还是我们的 Chrome。
 */
describe('按槽关闭 / 全关（task_1.5）', () => {
  /** 一个确定没人监听的 ws 端点（起个 server 拿端口再关掉）。 */
  async function deadWsUrl(): Promise<string> {
    const server = createServer(() => {})
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    await new Promise<void>((resolve) => server.close(() => resolve()))
    return `ws://127.0.0.1:${port}/devtools/browser/dead`
  }

  it('指定 slotKey 只关该槽，别的槽连进程都不动', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    const proxy = await seedRecord(dir, 'proxy', 'http://p.example:9')
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', keepAliveMs: 0 })

    await shutdownQuickSearchChrome(dir, 'proxy')

    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(false)
    await waitForPidGone(proxy.pid)
    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(true)
    await sleep(150)
    expect(isPidAlive(direct.pid)).toBe(true)
  })

  it('不带 slotKey 只关 direct（1.18.0 兼容）', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    const proxy = await seedRecord(dir, 'proxy', 'http://p.example:9')
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', keepAliveMs: 0 })

    await shutdownQuickSearchChrome(dir)

    expect(await fileExists(statePathFor(dir, 'direct'))).toBe(false)
    await waitForPidGone(direct.pid)
    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(true)
    await sleep(150)
    expect(isPidAlive(proxy.pid)).toBe(true)
  })

  it('全关：内存里的槽 + 磁盘残留一律收干净', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    const proxy = await seedRecord(dir, 'proxy', 'http://p.example:9')
    // engine:<id> 只落磁盘、从没被 ensure 过 —— 模拟「上一个宿主进程被强杀」
    const stale = await seedRecord(dir, 'engine:brave-x', 'http://p.example:9')
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', keepAliveMs: 0 })

    await shutdownAllQuickSearchChrome(dir)

    for (const key of ['direct', 'proxy', 'engine:brave-x'] as const) {
      expect(await fileExists(statePathFor(dir, key))).toBe(false)
    }
    for (const pid of [direct.pid, proxy.pid, stale.pid]) await waitForPidGone(pid)
  })

  it('pid 被回收时的保护：端点不应答 → 只删记录，不杀进程', async () => {
    const dir = await tempStateDir()
    const victimPid = await fakeAlivePid() // 「回收后现在属于别的程序」的 pid
    const record = {
      pid: victimPid,
      port: 1,
      wsUrl: await deadWsUrl(), // 端点不会应答 → 无法证明那还是我们的 Chrome
      profileDir: profileDirFor(dir, 'proxy'),
      startedAt: Date.now(),
      proxy: 'http://p.example:9',
    }
    await writeFile(statePathFor(dir, 'proxy'), JSON.stringify(record, null, 2), 'utf8')

    await shutdownAllQuickSearchChrome(dir)

    expect(await fileExists(statePathFor(dir, 'proxy'))).toBe(false)
    await sleep(200)
    expect(isPidAlive(victimPid)).toBe(true) // 关键：没有误杀
  })
})

/**
 * 1.20.0-rc.4 — task_1.6：`quickSearchChromeStatus` 从单值改池视图。
 *
 * 兼容口径：`running` 保留，语义改为「**任一**槽在跑」（1.18.0 的调用方只拿它判断要不要收拾）；
 * 具体是哪个槽由 `slots[]` 说清。空池 = `{running:false, slots:[]}`。
 */
describe('池状态视图（task_1.6）', () => {
  it('空池返回 slots: []', () => {
    expect(quickSearchChromeStatus()).toEqual({ running: false, slots: [] })
  })

  it('两槽各带 key / proxy / headless', async () => {
    const dir = await tempStateDir()
    // 记录里的 headless 是**事实**：复用时不按本次请求参数改写（rc.9），
    // 所以左槽要真写成 true 才能报出 headless:true。
    await seedRecord(dir, 'direct', '', true)
    await seedRecord(dir, 'proxy', 'http://p.example:9')

    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', headless: true, keepAliveMs: 0 })
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'proxy', proxy: 'http://p.example:9', keepAliveMs: 0 })

    const status = quickSearchChromeStatus(dir)
    expect(status.running).toBe(true)
    expect(status.slots).toHaveLength(2)

    const byKey = new Map(status.slots.map((slot) => [slot.key, slot]))
    expect(byKey.get('direct')).toMatchObject({ key: 'direct', running: true, proxy: '', headless: true })
    expect(byKey.get('proxy')).toMatchObject({ key: 'proxy', running: true, proxy: 'http://p.example:9', headless: false })
    for (const slot of status.slots) {
      expect(typeof slot.pid).toBe('number')
      expect(typeof slot.port).toBe('number')
      expect(typeof slot.profileDir).toBe('string')
    }
  })

  it('死掉的槽不出现在 slots 里', async () => {
    const dir = await tempStateDir()
    const direct = await seedRecord(dir, 'direct', '')
    await ensureQuickSearchChrome({ stateDir: dir, slotKey: 'direct', proxy: '', keepAliveMs: 0 })
    expect(quickSearchChromeStatus(dir).slots).toHaveLength(1)

    try { process.kill(direct.pid) } catch { /* ignore */ }
    await waitForPidGone(direct.pid)

    expect(quickSearchChromeStatus(dir)).toEqual({ running: false, slots: [] })
  })
})
