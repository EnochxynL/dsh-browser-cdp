/**
 * Contract test for issue #28 (JS dialogs are handled by the call that
 * triggers them). The behaviour itself is covered by tests/dialog-settle.test.ts
 * (harness) and tests/dialog-policy.test.ts (pure decision). This file pins the
 * HOST half: the env bridge, the per-tool policy, the tool surfaces, and the
 * recovery wording — the parts a revert would silently drop.
 */
import { describe, it, expect } from "vitest";

import {
  TAB_STUCK_RE,
  applyDialogPolicy,
  dialogPolicyFor,
  isTabStuckFailure,
  resolveEgoEnv,
  DIALOG_OWNERSHIP_HINT,
  DIALOG_WEDGED_HINT,
} from "../src/index.ts";
import { FAILURE_HINTS } from "../src/errors.ts";

const { apply } = await import("../src/index.ts");
const { makeHarness } = await import("./_mount-harness.ts");

const mount = () => {
  const h = makeHarness();
  apply(h.ctx, { toolInjection: "lazy" } as never);
  return h;
};

const warn = (text: string) => ({ ok: false, error: text, stdout: "", stderr: "" });

describe("dialog policy -> harness env", () => {
  it("injects BCDP_DIALOG_POLICY / BCDP_DIALOG_TEXT for the call", () => {
    const env = applyDialogPolicy({ PATH: "/bin" }, { policy: "accept", text: "ok" });
    expect(env.BCDP_DIALOG_POLICY).toBe("accept");
    expect(env.BCDP_DIALOG_TEXT).toBe("ok");
    expect(env.PATH).toBe("/bin");
  });

  it("omits the prompt text when none was given", () => {
    const env = applyDialogPolicy({}, { policy: "dismiss" });
    expect(env.BCDP_DIALOG_POLICY).toBe("dismiss");
    expect("BCDP_DIALOG_TEXT" in env).toBe(false);
  });

  it("returns the SAME object for ignore/absent policy (pre-#28 env is untouched)", () => {
    const base = { PATH: "/bin" };
    expect(applyDialogPolicy(base, undefined)).toBe(base);
    expect(applyDialogPolicy(base, { policy: "ignore" })).toBe(base);
  });

  it("resolveEgoEnv stays byte-identical when no policy is passed", () => {
    const env = resolveEgoEnv({}, { platform: "linux", baseEnv: { HOME: "/root" } });
    expect("BCDP_DIALOG_POLICY" in env).toBe(false);
    expect("BCDP_DIALOG_TEXT" in env).toBe(false);
    const withPolicy = resolveEgoEnv({}, { platform: "linux", baseEnv: { HOME: "/root" } }, { policy: "dismiss" });
    expect(withPolicy.BCDP_DIALOG_POLICY).toBe("dismiss");
    expect(withPolicy.HOME).toBe("/root");
  });
});

describe("dialogPolicyFor", () => {
  it("defaults the two input tools to dismiss", () => {
    expect(dialogPolicyFor("bcdp_click", {})).toEqual({ policy: "dismiss" });
    expect(dialogPolicyFor("bcdp_key", { key: "Enter" })).toEqual({ policy: "dismiss" });
  });

  it("honours dialog:'accept' and dialogText (case/space tolerant)", () => {
    expect(dialogPolicyFor("bcdp_click", { dialog: " ACCEPT ", dialogText: "ok" })).toEqual({
      policy: "accept",
      text: "ok",
    });
  });

  it("leaves every other tool on ignore (bcdp_js / bcdp_navigate are out of scope)", () => {
    for (const name of ["bcdp_js", "bcdp_navigate", "bcdp_page_info", "bcdp_dialog"]) {
      expect(dialogPolicyFor(name, { dialog: "accept" })).toEqual({ policy: "ignore" });
    }
  });
});

describe("tool surface", () => {
  const h = mount();
  const params = (name: string): Record<string, unknown> =>
    (((h.handles.get(name)?.parameters ?? {}) as { properties?: Record<string, unknown> })
      .properties ?? {}) as Record<string, unknown>;
  const description = (name: string): string => String(h.handles.get(name)?.description ?? "");

  it("bcdp_click and bcdp_key expose dialog + dialogText", () => {
    for (const name of ["bcdp_click", "bcdp_key"]) {
      expect(Object.keys(params(name))).toContain("dialog");
      expect(Object.keys(params(name))).toContain("dialogText");
    }
  });

  it("bcdp_page_info no longer promises a cross-call dialog", () => {
    const text = description("bcdp_page_info");
    expect(text).not.toMatch(/whether a native dialog is open/i);
    expect(text).toMatch(/lastDialog/);
  });

  it("bcdp_click/bcdp_key descriptions say the SAME call settles the dialog", () => {
    for (const name of ["bcdp_click", "bcdp_key"]) {
      expect(description(name)).toMatch(/lastDialog/);
    }
  });
});

describe("bcdp_dialog recovery wording", () => {
  it("DIALOG_BLOCKING stops pointing the model back at bcdp_dialog", () => {
    const hint = FAILURE_HINTS.DIALOG_BLOCKING;
    expect(hint.startsWith("先 bcdp_dialog")).toBe(false);
    expect(hint).toContain("bcdp_tab op=close");
    // The hint is an instruction-position string: keep it short.
    expect(hint.length).toBeLessThanOrEqual(60);
  });

  it("the ownership hint names the tools that CAN settle it", () => {
    expect(DIALOG_OWNERSHIP_HINT).toContain("bcdp_click");
    expect(DIALOG_OWNERSHIP_HINT).toContain("dialog");
  });

  it("the wedged hint carries the executable recovery (close + reopen)", () => {
    expect(DIALOG_WEDGED_HINT).toContain("bcdp_tab op=close");
    expect(DIALOG_WEDGED_HINT).toMatch(/open the page again/i);
  });
});

describe("tab-stuck signature for a dialog-wedged tab", () => {
  it("matches handle failure + Page.enable timeout (issue #28 probe 4)", () => {
    expect(isTabStuckFailure(warn("No dialog is showing\nCDP request timed out: Page.enable"))).toBe(true);
  });

  it("does NOT match a lone Runtime.evaluate timeout (ordinary slow page)", () => {
    expect(isTabStuckFailure(warn("CDP request timed out: Runtime.evaluate"))).toBe(false);
  });

  it("keeps matching the pre-existing wedged-renderer samples", () => {
    for (const sample of [
      "page.waitForSelector timed out after 5000ms",
      "navigation timeout",
      "net::ERR_CONNECTION_REFUSED",
      "target closed",
    ]) {
      expect(TAB_STUCK_RE.test(sample)).toBe(true);
    }
  });
});
