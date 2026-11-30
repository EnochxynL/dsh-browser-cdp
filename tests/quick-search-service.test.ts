// 1.20.0-rc.12 — task_1B.5：quick-search 实例池要有**宿主面**（doctor / 设置面板按钮用）。
//
// 这一层是稳定性契约，不是实现：面板会挨个调这些方法，删一个等于破坏方。所以除了行为，
// 还钉一条「服务面基线」——键集合变了必须是有意的（改这条测试），不能是悄悄漂移。
//
// 本文件**不打桩 spawn**：宿主面必须在「一个 Chrome 都没起」的情况下也能如实回答
// （面板打开时通常就是这种状态），如果它偷偷去起进程，这里的用例会立刻红。
import { describe, it, expect, afterEach } from 'vitest'
import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  QUICK_SEARCH_SERVICE_NAME,
  QUICK_SEARCH_SERVICE_VERSION,
  createQuickSearchService,
} from '../src/quick-search-service.ts'
import { DEFAULT_REVERT_AFTER_SUCCESSES, profileDirFor, statePathFor, type ChromeSlotKey } from '../src/search-chrome.ts'

const dirs: string[] = []
const sleepers: ChildProcess[] = []

afterEach(async () => {
  for (const child of sleepers.splice(0)) {
    try { child.kill() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

async function tempStateDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qs-svc-'))
  dirs.push(dir)
  return dir
}

const isPidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM' }
}

/** 造一个**已经死掉的** pid（真起一个再杀掉，比赌一个号靠谱）。 */
async function deadPid(): Promise<number> {
  const child = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  sleepers.push(child)
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve())
    child.once('error', reject)
  })
  const pid = child.pid ?? -1
  try { child.kill() } catch { /* ignore */ }
  const deadline = Date.now() + 5000
  while (isPidAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
  return pid
}

/** 直接落一条状态记录（模拟「上次宿主被杀，进程已经没了」的残留）。 */
async function seedDeadRecord(dir: string, slot: ChromeSlotKey, pid: number): Promise<string> {
  const profileDir = profileDirFor(dir, slot)
  await writeFile(
    statePathFor(dir, slot),
    JSON.stringify({
      pid,
      port: 49_999,
      wsUrl: 'ws://127.0.0.1:49999/devtools/browser/gone',
      profileDir,
      startedAt: Date.now(),
      proxy: '',
      headless: false,
      successStreak: 2,
    }, null, 2),
    'utf8',
  )
  return profileDir
}

describe('quick-search 宿主面（task_1B.5）', () => {
  it('服务面基线：名字/版本/方法键集合固定（删方法必须先改这条）', () => {
    const svc = createQuickSearchService({ stateDir: 'C:\\nonexistent-qs' })
    expect(svc.name).toBe(QUICK_SEARCH_SERVICE_NAME)
    expect(svc.name).toBe('browser-quick-search')
    expect(svc.version).toBe(QUICK_SEARCH_SERVICE_VERSION)
    expect(svc.revertAfterSuccesses).toBe(DEFAULT_REVERT_AFTER_SUCCESSES)
    expect(Object.keys(svc).sort()).toEqual([
      'escalate',
      'name',
      'noteSuccess',
      'pool',
      'revert',
      'revertAfterSuccesses',
      'shutdown',
      'shutdownAll',
      'slot',
      'version',
    ])
  })

  it('一个 Chrome 都没起时也能如实回答：空池 + stopped（不偷偷起进程）', async () => {
    const dir = await tempStateDir()
    const svc = createQuickSearchService({ stateDir: dir })

    expect(svc.pool()).toEqual({ running: false, slots: [] })
    expect(await svc.slot()).toMatchObject({ key: 'direct', running: false, state: 'stopped', headless: false, successStreak: 0 })
    expect(await svc.slot('proxy')).toMatchObject({ key: 'proxy', running: false, state: 'stopped' })
  })

  it('没有可升级的槽：escalate / revert / noteSuccess 都回 ok:false，绝不抛', async () => {
    const dir = await tempStateDir()
    const svc = createQuickSearchService({ stateDir: dir })

    await expect(svc.escalate()).resolves.toMatchObject({ ok: false, reason: 'slot-not-running' })
    await expect(svc.revert()).resolves.toMatchObject({ ok: false, reason: 'slot-not-running' })
    await expect(svc.noteSuccess()).resolves.toMatchObject({ ok: false, reason: 'slot-not-running' })
  })

  it('磁盘上有残留记录（进程已死）：slot 报 stopped 且带 pid/profile，escalate 不重起', async () => {
    const dir = await tempStateDir()
    const pid = await deadPid()
    const profileDir = await seedDeadRecord(dir, 'direct', pid)
    const svc = createQuickSearchService({ stateDir: dir })

    expect(await svc.slot()).toMatchObject({
      key: 'direct',
      running: false,
      state: 'stopped',
      pid,
      profileDir,
      headless: false,
      successStreak: 2,
    })
    // 池视图契约不变：死掉的槽不进 slots
    expect(svc.pool()).toEqual({ running: false, slots: [] })
    // 进程都没了 → 没有「升级」可言，更不该为它起一个新的
    await expect(svc.escalate()).resolves.toMatchObject({ ok: false, reason: 'slot-not-running' })
    await expect(svc.revert()).resolves.toMatchObject({ ok: false, reason: 'slot-not-running' })
  })

  it('shutdown / shutdownAll 幂等且永不抛（卸载路径）', async () => {
    const dir = await tempStateDir()
    const pid = await deadPid()
    await seedDeadRecord(dir, 'direct', pid)
    const svc = createQuickSearchService({ stateDir: dir })

    await expect(svc.shutdown()).resolves.toBeUndefined()
    // 状态文件被收掉，槽回到「从没起过」
    expect(await svc.slot()).toMatchObject({ running: false, state: 'stopped' })
    await expect(svc.shutdownAll()).resolves.toBeUndefined()
    await expect(svc.shutdownAll()).resolves.toBeUndefined()
  })
})
