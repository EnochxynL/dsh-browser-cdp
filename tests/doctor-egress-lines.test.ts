// bcdp_doctor 的两行 egress 体检（egress task_4.3）
//
// 这两行的价值全在「说清来源」：用户以为配了代理却没生效，是这类插件最典型的支持成本。
// 所以断言的是文案里的**事实**（生效值 / 来源 / 覆盖关系 / 槽状态），不是措辞本身。
import { describe, it, expect } from "vitest";
import { describeBrowserProxy, describeQuickSearchPool, egressDoctorLines, quickSearchServiceFrom } from "../src/index.ts";

describe("describeBrowserProxy", () => {
  it("says (direct) when neither settings nor env is set, and names the only writable channel", () => {
    const line = describeBrowserProxy({ browserProxy: '' }, {});
    expect(line).toContain('(direct)');
    expect(line).toContain('browserProxy'); // 指路：chromeArgs 里塞 --proxy-server 是被过滤的
    expect(line).toContain('chromeArgs');
  });

  it("reports the settings value with source=settings and the cold-start timing", () => {
    const line = describeBrowserProxy({ browserProxy: 'http://127.0.0.1:30987' }, {});
    expect(line).toContain('http://127.0.0.1:30987');
    expect(line).toContain('settings');
    expect(line).toContain('cold start');
  });

  it("reports a user-set EGO_LINUX_PROXY as the source when settings are empty", () => {
    const line = describeBrowserProxy({ browserProxy: '' }, { EGO_LINUX_PROXY: 'socks5://127.0.0.1:1080' });
    expect(line).toContain('socks5://127.0.0.1:1080');
    expect(line).toContain('user env');
  });

  it("shouts when the user env OVERRIDES a configured value (else the setting looks eaten)", () => {
    const line = describeBrowserProxy({ browserProxy: 'http://from-settings:1' }, { EGO_LINUX_PROXY: 'http://from-env:2' });
    expect(line).toContain('http://from-env:2');
    expect(line).toContain('OVERRIDES');
    expect(line).toContain('http://from-settings:1');
  });

  it("treats whitespace as unset on both sides (no empty --proxy-server)", () => {
    expect(describeBrowserProxy({ browserProxy: '   ' }, {})).toContain('(direct)');
    expect(describeBrowserProxy({ browserProxy: '' }, { EGO_LINUX_PROXY: '  ' })).toContain('(direct)');
  });
});

// 假服务：只实现 doctor 真正会用到的三个成员。
const fakePool = (slots: any[], revertAfterSuccesses = 3): any => ({
  pool: () => ({ running: slots.length > 0, slots }),
  slot: async (key: string) => slots.find((s) => s.key === key) ?? {
    key, running: false, state: 'stopped', proxy: '', headless: false, successStreak: 0,
  },
  revertAfterSuccesses,
});

describe("describeQuickSearchPool", () => {
  it("always names both fixed slots, even when nothing ever ran", async () => {
    const line = await describeQuickSearchPool(fakePool([]));
    expect(line).toContain('none running');
    expect(line).toContain('direct: stopped');
    expect(line).toContain('proxy: stopped');
  });

  it("reports a running headless slot with pid / port / egress", async () => {
    const line = await describeQuickSearchPool(fakePool([{
      key: 'proxy', running: true, state: 'headless', pid: 4242, port: 9222, proxy: 'http://127.0.0.1:30987', headless: true, successStreak: 0,
    }]));
    expect(line).toContain('1 running');
    expect(line).toContain('proxy: headless pid=4242 port=9222 egress=http://127.0.0.1:30987');
    expect(line).toContain('direct: stopped');
  });

  it("explains why a headed takeover window is still open (streak / threshold)", async () => {
    const line = await describeQuickSearchPool(fakePool([{
      key: 'proxy', running: true, state: 'headed-takeover', pid: 99, port: 9222, proxy: '', headless: false, successStreak: 1,
    }], 3));
    expect(line).toContain('headed-takeover');
    expect(line).toContain('egress=direct');
    expect(line).toContain('1/3 successful calls');
  });

  it("lists engine:<id> slots but does not pad stopped ones", async () => {
    const line = await describeQuickSearchPool(fakePool([{
      key: 'engine:brave', running: true, state: 'headless', pid: 7, port: 9333, proxy: '', headless: true, successStreak: 0,
    }]));
    expect(line).toContain('engine:brave: headless');
    expect(line).not.toContain('engine:unused');
  });
});

describe("quickSearchServiceFrom", () => {
  const good = fakePool([]);

  it("accepts a service that answers the three members doctor uses", () => {
    expect(quickSearchServiceFrom({ get: () => good })).toBe(good);
  });

  it("returns undefined when the host has no provide/get surface or the name is unknown", () => {
    expect(quickSearchServiceFrom(undefined)).toBe(undefined);
    expect(quickSearchServiceFrom({})).toBe(undefined);
    expect(quickSearchServiceFrom({ get: () => undefined })).toBe(undefined);
    expect(quickSearchServiceFrom({ get: () => { throw new Error('unknown service') } })).toBe(undefined);
  });

  it("rejects a shape missing methods rather than crashing later", () => {
    expect(quickSearchServiceFrom({ get: () => ({ pool: () => ({ running: false, slots: [] }) }) })).toBe(undefined);
    // 有 pool/slot 但没有阈值：面板会在「还差几次」处显示 undefined，宁可当没有。
    expect(quickSearchServiceFrom({ get: () => ({ pool: () => ({}), slot: async () => ({}) }) })).toBe(undefined);
  });
});
describe("egressDoctorLines", () => {
  it("returns exactly two lines and reports the pool when the host provides the service", async () => {
    const svc = fakePool([{ key: 'proxy', running: true, state: 'headless', pid: 11, port: 9222, proxy: 'http://127.0.0.1:30987', headless: true, successStreak: 0 }]);
    const lines = await egressDoctorLines({ browserProxy: 'http://127.0.0.1:30987' }, { get: () => svc }, {});
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('browser proxy: http://127.0.0.1:30987');
    expect(lines[1]).toContain('proxy: headless pid=11');
  });

  it("says so instead of inventing slots when the service is missing", async () => {
    const lines = await egressDoctorLines({ browserProxy: '' }, {}, {});
    expect(lines[1]).toContain('service not provided');
    expect(lines[1]).not.toContain('stopped');
  });
});
describe("proxyGroupDoctorLines (cookie-proxy rc.22)", () => {
  it("an unconfigured project says empty group + direct, and never invents a probe", async () => {
    const { proxyGroupDoctorLines } = await import("../src/index.ts");
    const lines = proxyGroupDoctorLines({}, null);
    expect(lines.join("\n")).toContain("(empty → direct)");
    expect(lines.join("\n")).toContain("mode=auto");
    expect(lines.join("\n")).toContain("not probed");
    expect(lines.join("\n")).toContain("direct (no group)");
  });

  it("reports the configured group, the cached verdicts and the active overseas pick", async () => {
    const { proxyGroupDoctorLines } = await import("../src/index.ts");
    const lines = proxyGroupDoctorLines(
      { proxyGroup: ["127.0.0.1:7890", "127.0.0.1:30987"], proxyMode: "auto", proxyProbeTimeoutMs: 2500 },
      [
        { raw: "http://127.0.0.1:7890", verdict: "proxy-unreachable", overseas: { verdict: "proxy-unreachable" } },
        { raw: "http://127.0.0.1:30987", verdict: "ok", overseas: { verdict: "ok" } },
      ],
      { domains: 2, cookies: 9, path: "C:/state/cookie-vault.json" },
    );
    const text = lines.join("\n");
    expect(text).toContain("127.0.0.1:7890, 127.0.0.1:30987");
    expect(text).toContain("timeout=2500ms");
    expect(text).toContain("http://127.0.0.1:7890=proxy-unreachable");
    expect(text).toContain("proxy active(overseas): http://127.0.0.1:30987");
    expect(text).toContain("cookie vault: 2 domain(s) / 9 cookie(s)");
  });

  it("proxyMode=direct explains itself instead of claiming no proxy is available", async () => {
    const { proxyGroupDoctorLines } = await import("../src/index.ts");
    const lines = proxyGroupDoctorLines({ proxyGroup: ["127.0.0.1:30987"], proxyMode: "direct" }, null);
    expect(lines.join("\n")).toContain("direct (proxyMode=direct)");
  });

  it("a dead group warns that offshore engines will fail", async () => {
    const { proxyGroupDoctorLines } = await import("../src/index.ts");
    const lines = proxyGroupDoctorLines({ proxyGroup: ["127.0.0.1:7890"] }, [
      { raw: "http://127.0.0.1:7890", verdict: "proxy-unreachable", overseas: { verdict: "proxy-unreachable" } },
    ]);
    expect(lines.join("\n")).toContain("none usable");
  });

  it("a broken vault is reported, not thrown", async () => {
    const { proxyGroupDoctorLines } = await import("../src/index.ts");
    const lines = proxyGroupDoctorLines({}, null, { error: "EACCES" });
    expect(lines.join("\n")).toContain("cookie vault: unreadable (EACCES)");
  });
});
