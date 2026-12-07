import { describe, it, expect } from "vitest";
import {
  normalizePolicy,
  decideDialogAction,
  shapeDialogResult,
} from "../runtime/ego-browser/dialog-policy.mjs";

describe("normalizePolicy", () => {
  it("accepts the three known policies", () => {
    expect(normalizePolicy("accept")).toBe("accept");
    expect(normalizePolicy("dismiss")).toBe("dismiss");
    expect(normalizePolicy("ignore")).toBe("ignore");
  });

  it("is case/space insensitive", () => {
    expect(normalizePolicy("  ACCEPT ")).toBe("accept");
  });

  it("normalises unknown/absent values to dismiss (no policy != leave it open)", () => {
    // Revert guard: deleting the fallback in normalizePolicy makes this fail.
    for (const raw of [undefined, null, "", "yes", "ok", 42, {}]) {
      expect(normalizePolicy(raw)).toBe("dismiss");
    }
  });
});

describe("decideDialogAction", () => {
  it("dismiss never accepts and never carries prompt text", () => {
    expect(
      decideDialogAction({ policy: "dismiss", text: "hello", dialog: { type: "prompt" } }),
    ).toEqual({ accept: false, promptText: undefined });
  });

  it("accept + promptText is passed through verbatim for a prompt", () => {
    expect(
      decideDialogAction({ policy: "accept", text: "蓝鲸", dialog: { type: "prompt" } }),
    ).toEqual({ accept: true, promptText: "蓝鲸" });
  });

  it("accept on alert/confirm drops the prompt text (CDP ignores it there)", () => {
    expect(
      decideDialogAction({ policy: "accept", text: "x", dialog: { type: "confirm" } }),
    ).toEqual({ accept: true, promptText: undefined });
  });

  it("accept with empty text sends no promptText", () => {
    expect(
      decideDialogAction({ policy: "accept", text: "", dialog: { type: "prompt" } }),
    ).toEqual({ accept: true, promptText: undefined });
  });

  it("ignore is never accepted", () => {
    expect(decideDialogAction({ policy: "ignore", dialog: { type: "confirm" } }).accept).toBe(false);
  });
});

describe("shapeDialogResult", () => {
  it("returns null when no dialog was observed", () => {
    expect(shapeDialogResult(null, { accept: false }, { handled: true })).toBe(null);
    expect(shapeDialogResult(undefined, null)).toBe(null);
  });

  it("shapes a dismissed confirm exactly as the checklist expects", () => {
    expect(
      shapeDialogResult({ type: "confirm", message: "确认？" }, { accept: false }, { handled: true }),
    ).toEqual({ type: "confirm", message: "确认？", accept: false, handled: true });
  });

  it("carries promptText only when the decision has one", () => {
    expect(
      shapeDialogResult({ type: "prompt", message: "name?" }, { accept: true, promptText: "bot" }, { handled: true }),
    ).toEqual({ type: "prompt", message: "name?", accept: true, handled: true, promptText: "bot" });
  });

  it("marks handled=false when the handle command failed", () => {
    expect(
      shapeDialogResult({ type: "alert", message: "hi" }, { accept: false }, { handled: false }),
    ).toEqual({ type: "alert", message: "hi", accept: false, handled: false });
  });
});
