import { describe, it, expect } from "vitest";
import {
  ALLOW_ENTRY,
  allowListed,
  anyUnlocked,
  createGateState,
  depthOf,
  depthOfSession,
  describeGate,
  gateAllows,
  hostSupportsWhen,
  pruneSessions,
  pulseSession,
  sessionKeyOf,
  type GateAgent,
  type GatePolicy,
} from "../src/toolGate.ts";
import { TIER_MEMBERS, TIER_OF_TOOL } from "../src/toolTiers.ts";

const P = (over: Partial<GatePolicy> = {}): GatePolicy => ({
  injection: "lazy",
  subagentAllow: [],
  tierOpen: () => true,
  kindSupports: () => true,
  judgeConfigured: true,
  ...over,
});

const root = (id = "A"): GateAgent => ({ id: `agent-${id}`, session: { id } });
const child = (id = "C", depth = 1): GateAgent => ({
  id: `agent-${id}`,
  session: { id, header: { delegationDepth: depth } },
});

const SUBSET = [
  ...TIER_MEMBERS.core, ...TIER_MEMBERS.act, ...TIER_MEMBERS.observe, ...TIER_MEMBERS.wait,
  ...TIER_MEMBERS.power, ...TIER_MEMBERS.session, ...TIER_MEMBERS.escape,
];

describe("agent shape helpers", () => {
  it("sessionKeyOf prefers the session id and falls back to the agent id", () => {
    expect(sessionKeyOf(root("A"))).toBe("A");
    expect(sessionKeyOf({ id: "only" })).toBe("only");
    expect(sessionKeyOf(undefined)).toBe("");
  });

  it("depthOf reads the session header and floors garbage to 0", () => {
    expect(depthOf(child("C", 2))).toBe(2);
    expect(depthOf(root())).toBe(0);
    expect(depthOf(undefined)).toBe(0);
    expect(depthOf({ session: { header: { delegationDepth: Number.NaN } } })).toBe(0);
    expect(depthOf({ session: { header: { delegationDepth: -3 } } })).toBe(0);
  });

  it("allowListed matches full name, bare name and the surface name", () => {
    expect(allowListed(["browser"], "bcdp_click")).toBe(true);
    expect(allowListed(["bcdp_click"], "bcdp_click")).toBe(true);
    expect(allowListed(["click"], "bcdp_click")).toBe(true);
    expect(allowListed(["ego_click"], "bcdp_click")).toBe(true);
    expect(allowListed(["bcdp_fill"], "bcdp_click")).toBe(false);
    expect(allowListed([], "bcdp_click")).toBe(false);
    expect(allowListed(undefined, "bcdp_click")).toBe(false);
    expect(allowListed(["" as string], "bcdp_click")).toBe(false);
  });
});

describe("gateAllows — subagents get nothing by default (R1)", () => {
  it("a depth>0 agent is denied every tool, INCLUDING the entry", () => {
    const st = createGateState();
    pulseSession(st, "C"); // 子代理自己解锁也不该有面（白名单优先于深度）
    for (const tool of [...SUBSET, ...TIER_MEMBERS.judge]) {
      expect(gateAllows(child("C"), tool, st, P()), tool).toBe(false);
    }
    expect(gateAllows(child("C"), ALLOW_ENTRY, st, P())).toBe(false);
  });

  it("subagentAllow ['browser'] opens the whole (tier-allowed) face", () => {
    const st = createGateState();
    pulseSession(st, "A");
    const p = P({ subagentAllow: ["browser"] });
    for (const tool of SUBSET) expect(gateAllows(child("C"), tool, st, p), tool).toBe(true);
  });

  it("subagentAllow ['bcdp_page_info'] opens exactly that one tool", () => {
    const st = createGateState();
    const p = P({ subagentAllow: ["bcdp_page_info"] });
    expect(gateAllows(child("C"), "bcdp_page_info", st, p)).toBe(true);
    expect(gateAllows(child("C"), "bcdp_snapshot", st, p)).toBe(false);
    expect(gateAllows(child("C"), ALLOW_ENTRY, st, p)).toBe(false);
  });
});

describe("gateAllows — root sessions and lazy depth (R2)", () => {
  it("a root session at depth 0 sees only the entry", () => {
    const st = createGateState();
    expect(gateAllows(root("A"), ALLOW_ENTRY, st, P())).toBe(true);
    expect(gateAllows(root("A"), "bcdp_click", st, P())).toBe(false);
    expect(gateAllows(root("A"), "bcdp_script", st, P())).toBe(false);
  });

  it("A's unlock does not leak to B", () => {
    const st = createGateState();
    pulseSession(st, "A");
    expect(gateAllows(root("A"), "bcdp_click", st, P())).toBe(true);
    expect(gateAllows(root("B"), "bcdp_click", st, P())).toBe(false);
    expect(gateAllows(root("B"), ALLOW_ENTRY, st, P())).toBe(true);
  });

  it("depth gates the browsing trio in order and caps at 3", () => {
    const st = createGateState();
    expect(gateAllows(root("A"), "bcdp_screenshot", st, P())).toBe(false);
    pulseSession(st, "A");
    expect(gateAllows(root("A"), "bcdp_click", st, P())).toBe(true);
    expect(gateAllows(root("A"), "bcdp_screenshot", st, P())).toBe(false);
    pulseSession(st, "A");
    expect(gateAllows(root("A"), "bcdp_screenshot", st, P())).toBe(true);
    expect(gateAllows(root("A"), "bcdp_wait", st, P())).toBe(false);
    pulseSession(st, "A");
    expect(gateAllows(root("A"), "bcdp_wait", st, P())).toBe(true);
    pulseSession(st, "A");
    expect(depthOfSession(st, "A")).toBe(3);
  });

  it("a pulse without a session id unlocks nobody", () => {
    const st = createGateState();
    expect(pulseSession(st, undefined)).toBe(0);
    expect(pulseSession(st, "")).toBe(0);
    expect(st.sessions.size).toBe(0);
    expect(anyUnlocked(st)).toBe(false);
  });

  it("idle pruning is per session", () => {
    const st = createGateState();
    pulseSession(st, "A", 1_000);
    pulseSession(st, "B", 70_000);
    const removed = pruneSessions(st, 30_000, 90_000);
    expect(removed).toEqual(["A"]);
    expect(depthOfSession(st, "B")).toBe(1);
    expect(gateAllows(root("A"), "bcdp_click", st, P())).toBe(false);
    expect(gateAllows(root("B"), "bcdp_click", st, P())).toBe(true);
  });
});

describe("gateAllows — always mode, switches and fail-open", () => {
  it("always mode opens every tier-allowed tool for a root session", () => {
    const st = createGateState();
    for (const tool of SUBSET) expect(gateAllows(root("A"), tool, st, P({ injection: "always" })), tool).toBe(true);
  });

  it("always mode still respects the tier switch and the judge key", () => {
    const st = createGateState();
    const p = P({ injection: "always", tierOpen: (t) => !t.startsWith("bcdp_jev_"), judgeConfigured: false });
    expect(gateAllows(root("A"), "bcdp_click", st, p)).toBe(true);
    expect(gateAllows(root("A"), "bcdp_jev_run", st, p)).toBe(false);
  });

  it("the kind gate removes tools a channel cannot translate", () => {
    const st = createGateState();
    const p = P({ injection: "always", kindSupports: (t) => t !== "bcdp_cdp" });
    expect(gateAllows(root("A"), "bcdp_cdp", st, p)).toBe(false);
    expect(gateAllows(root("A"), "bcdp_js", st, p)).toBe(true);
  });

  it("a missing agent fails open (assembly / global views must never break)", () => {
    const st = createGateState();
    for (const tool of SUBSET) expect(gateAllows(undefined, tool, st, P())).toBe(true);
  });

  it("an exception inside the judgement fails open", () => {
    const st = createGateState();
    const p = P({
      tierOpen: () => { throw new Error("boom"); },
    });
    expect(gateAllows(root("A"), "bcdp_click", st, p)).toBe(true);
  });

  it("the table is fully covered by the deny-by-default root face", () => {
    const st = createGateState();
    for (const tool of TIER_OF_TOOL.keys()) {
      expect(gateAllows(root("A"), tool, st, P())).toBe(tool === ALLOW_ENTRY);
    }
  });
});

describe("hostSupportsWhen", () => {
  it("is true when the step-time resolver exists", () => {
    expect(hostSupportsWhen({ register: () => () => {}, resolve: () => ({}) })).toBe(true);
  });
  it("falls back to the register arity", () => {
    expect(hostSupportsWhen({ register: (a: unknown, b: unknown) => [a, b] })).toBe(true);
    // 默认参数不计入 Function.length —— 这就是为什么 resolve 才是主判据。
    expect(hostSupportsWhen({ register: (_a: unknown, _b: unknown = {}) => [_a, _b] })).toBe(false);
  });
  it("is false without a tools service", () => {
    expect(hostSupportsWhen(undefined)).toBe(false);
    expect(hostSupportsWhen({})).toBe(false);
  });
});

describe("describeGate", () => {
  it("names the mode, the session count and each unlocked depth", () => {
    const st = createGateState();
    pulseSession(st, "aaaaaaaabbbb", 5_000);
    pulseSession(st, "ccccccccdddd", 4_000);
    pulseSession(st, "ccccccccdddd", 4_500);
    const line = describeGate(st, "when");
    expect(line).toContain("mode=when");
    expect(line).toContain("sessions=2");
    expect(line).toContain("cccccccc=2");
    expect(line).toContain("aaaaaaaabbbb".slice(0, 8) + "=1");
  });

  it("reports legacy mode and none when nothing is unlocked", () => {
    expect(describeGate(createGateState(), "legacy")).toBe("tool gate: mode=legacy sessions=0 depth=none");
  });
});
