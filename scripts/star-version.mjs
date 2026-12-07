#!/usr/bin/env node
/**
 * star-version.mjs —— 版本单源化（自包含，零依赖）。
 *
 * 唯一真源：本仓 package.json 的 version。三处"必须一致"的位置全部由本脚本派生：
 *   1) 星标页脚 `STAR_VERSION = "x.y.z"`（生成副本与任何手写副本）
 *   2) `src/client/build.ts` 的 `export const CLIENT_BUILD = 'x.y.z'`（客户端 build id / 握手）
 *   3) 插件清单 `dsh-plugin.json` / `dsh.plugin.json` 的 `version`
 * 由 package.json 的 prebuild 钩子写入、prepack 钩子断言（`--check`），因此任何
 * build / npm pack / npm publish 之前都会重新派生，不再依赖人工跑 bump 脚本。
 * 这也正是 issue #26 建议的"prepack 断言三处一致"。
 *
 *   node scripts/star-version.mjs            写入（幂等：已一致时不产生 diff）
 *   node scripts/star-version.mjs --check    只比对；有不一致退码 1
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const rootArg = process.argv.indexOf("--root");
const ROOT = rootArg >= 0 ? resolve(process.argv[rootArg + 1]) : join(HERE, "..");
const CHECK = process.argv.includes("--check");

// 只扫会影响产物/源码的目录；scripts 自己不扫，测试目录不扫（断言不得被自愈掩盖）。
const SKIP = new Set(["node_modules", ".git", "scripts", "coverage", ".tmp", ".tempscript", "test", "tests", "__tests__", "test-dist", "runtime", "docs"]);
const EXT = /\.(ts|tsx|js|mjs|cjs|jsx)$/;
const LIT = /(STAR_VERSION\s*=\s*)(["'])([^"']*)\2/g;

const pkgPath = join(ROOT, "package.json");
if (!existsSync(pkgPath)) {
  console.error("star-version: no package.json at " + ROOT);
  process.exit(2);
}
const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;
if (typeof version !== "string" || version === "") {
  console.error("star-version: package.json has no version");
  process.exit(2);
}

const rel = (p) => p.slice(ROOT.length + 1).split("\\").join("/");
const stale = [];
const stamp = (file, re, label) => {
  const text = readFileSync(file, "utf8");
  const m = re.exec(text);
  if (!m) {
    console.error("star-version: " + label + " literal not found in " + rel(file));
    process.exit(2);
  }
  if (m[2] === version) return;
  stale.push([file, label, m[2]]);
  if (!CHECK) writeFileSync(file, text.slice(0, m.index) + m[1] + version + m[3] + text.slice(m.index + m[0].length), "utf8");
};

// ① 星标页脚：递归扫描全树（生成副本位置各仓不同，不手抄路径）。
const files = [];
(function walk(dir, depth) {
  if (depth > 6) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, depth + 1);
    else if (EXT.test(e.name)) files.push(p);
  }
})(ROOT, 0);

for (const p of files) {
  const text = readFileSync(p, "utf8");
  if (!text.includes("STAR_VERSION")) continue;
  let changed = false;
  const next = text.replace(LIT, (m, head, q, old) => {
    if (old === version) return m;
    changed = true;
    stale.push([p, "STAR_VERSION", old]);
    return head + q + version + q;
  });
  if (changed && !CHECK) writeFileSync(p, next, "utf8");
}

// ② 客户端 build id：握手/自动重载的依据，MUST 与 package.json 同源。
stamp(join(ROOT, "src", "client", "build.ts"), /(export const CLIENT_BUILD = ["'])([^"']*)(["'])/, "CLIENT_BUILD");

// ③ 插件清单版本（两种命名，存在才检）。
for (const manifest of ["dsh-plugin.json", "dsh.plugin.json"]) {
  const file = join(ROOT, manifest);
  if (existsSync(file)) stamp(file, /("version"\s*:\s*")([^"]*)(")/, manifest);
}

if (CHECK) {
  if (stale.length) {
    for (const [p, label, old] of stale) console.error("star-version: " + label + " in " + rel(p) + " is " + old + ", package.json is " + version);
    console.error("star-version: " + stale.length + " stale value(s) under " + ROOT);
    process.exit(1);
  }
  console.log("star-version: ok " + version + " (package.json + CLIENT_BUILD + manifest + STAR_VERSION)");
} else {
  for (const [p, label, old] of stale) console.log("star-version: " + label + " " + rel(p) + " " + old + " -> " + version);
  console.log("star-version: " + (stale.length ? stale.length + " value(s) updated" : "already in sync") + " (" + version + ")");
}
