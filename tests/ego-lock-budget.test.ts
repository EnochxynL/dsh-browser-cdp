/**
 * The ego lock must not be able to starve the frame poller forever.
 *
 * Two silent stall paths freeze the watch panel and both look identical from
 * outside ("running, no frames"). One is the poller's own `inFlight` guard
 * (covered by tests/cli-frame-poller.test.ts); this file covers the other: a
 * `withEgoLock` body that never settles keeps `egoLockBusy()` true for the rest
 * of the process, so every poll tick hits its `busy` gate and returns.
 *
 * Ordering note: the last test deliberately leaves a body hanging, which keeps
 * the shared backend lane occupied for the remainder of this module — so it runs
 * last and every other assertion is made before it.
 */
import { describe, it, expect, beforeEach } from "vitest"
import { withEgoLock, egoLockBusy, setEgoLockBudgetMs } from "../src/index.ts"
import { resetStats, snapshotStats } from "../src/runtime/stats.ts"

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function waitFor(pred: () => boolean, budgetMs = 2000): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < budgetMs) {
    if (pred()) return true
    await sleep(5)
  }
  return pred()
}

describe("withEgoLock budget", () => {
  beforeEach(() => {
    setEgoLockBudgetMs(120_000)
    resetStats()
  })

  it("reports busy while a normal call runs and idle right after it settles", async () => {
    const result = await withEgoLock(async () => {
      expect(egoLockBusy()).toBe(true)
      return 42
    })
    expect(result).toBe(42)
    expect(egoLockBusy()).toBe(false)
    // A call far shorter than the budget must never be force-released.
    expect(String(snapshotStats().lastError ?? "")).not.toContain("force-released")
  })

  it("survives a throwing body: the lane is released, not leaked", async () => {
    await expect(withEgoLock(async () => { throw new Error("boom") })).rejects.toThrow("boom")
    expect(egoLockBusy()).toBe(false)
  })

  it("force-releases a body that never settles, once the budget is spent", async () => {
    setEgoLockBudgetMs(80)
    // Never settles: its `finally` never runs, which is exactly the leak.
    void withEgoLock(() => new Promise<void>(() => {}))
    expect(await waitFor(() => egoLockBusy())).toBe(true)
    // Still busy before the budget: a slow-but-legitimate call is not released.
    await sleep(20)
    expect(egoLockBusy()).toBe(true)
    await sleep(120)
    expect(egoLockBusy()).toBe(false)
    expect(String(snapshotStats().lastError ?? "")).toContain("force-released")
    // The poller's gate is what unblocks here: no frames for 66 minutes becomes
    // frames again as soon as the busy reader stops lying.
    expect(egoLockBusy()).toBe(false)
  })
})
