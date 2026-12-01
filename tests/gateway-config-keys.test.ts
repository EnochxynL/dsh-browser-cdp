// gateway 的写入白名单（regression guard）
//
// 为什么单独钉这条：面板上渲染的字段如果在 ALLOWED_KEYS 里缺失，set 会**静默丢弃**
// 那次写入——界面回显旧值，日志干净得像成功了。egress task_4.1 新增的 browserProxy
// 就是这类字段，钉住它同时钉住「白名单机制本身还在」。
import { describe, it, expect } from "vitest";
import { isWritableConfigKey } from "../src/gateway.ts";

describe("gateway config write allow-list", () => {
  it("accepts the managed-browser proxy (egress task_4.1)", () => {
    expect(isWritableConfigKey("browserProxy")).toBe(true);
  });

  it("still accepts the neighbours the panel renders next to it", () => {
    for (const key of ["chromePath", "chromeArgs", "runtimeArgs", "isolateSpaces", "links", "localHeadless"]) {
      expect(isWritableConfigKey(key), key).toBe(true);
    }
  });

  it("drops unknown keys instead of storing them", () => {
    expect(isWritableConfigKey("notAField")).toBe(false);
    expect(isWritableConfigKey("browserHeaded")).toBe(false); // 有头是运行时接管，不是静态配置
    expect(isWritableConfigKey("")).toBe(false);
  });
});
