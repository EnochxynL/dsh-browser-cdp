# 上游 PR 素材包：obscura 默认字体回退（**挂起，不投递**）

> 状态：**暂不投递**（2026-12-03 用户裁决，spec R4）。本地注入已解决用户侧问题，
> PR 是锦上添花；先观察上游 issue 走势，避免与社区在飞工作撞车。
> 本文件只落盘素材，不代表已提交。

## 目标

仓库：[`h4ckf0r0day/obscura`](https://github.com/h4ckf0r0day/obscura)（Apache-2.0）

代码锚点（2026-12-03 快照）：

- `crates/obscura-render/src/inline.rs:243` — `FONT_DIRECTORIES: OnceLock<Vec<PathBuf>>`
- `inline.rs:254` — `configure_font_directories()`，只吃 CLI `--font-dir`
- `inline.rs:367` — `FONT_DIRECTORIES.get_or_init(Vec::new)`：**没有 `--font-dir` 时字体目录为空**
- `vendor/cosmic-text/src/font/fallback/{windows,unix,macos}.rs`：系统字体目录枚举实现**已在树里**，只是渲染层默认不调用

## 建议改动（最小）

`--font-dir` 未提供时，回退到 vendored cosmic-text 已实现的系统目录枚举；显式
`--font-dir` 仍最高优先。不新增 flag、不改 CLI 面、不引入新依赖。

## 依据

- open **#606**「In the screenshot, Chinese text cannot be displayed properly」
- open **#1606**「Screenshot does not render fonts」（macOS，render+stealth 构建）
- 社区贡献者已在 fork 验证 font fallback 可消除豆腐（#1606 评论），但尚未合入
- 本机实测（同一 data: URL 页，1280×720，0.2.7 stealth 归档）：
  - 无 `--font-dir` → 11,017 B，中/日/韩全豆腐
  - `--font-dir C:/Windows/Fonts` → 34,384 B，中/日/韩正常
  - 精选 4 目录 → 32,364 B，韩文仍豆腐（缺 malgun）⇒ 回退必须走**系统全量目录**
  - 就绪耗时 167 ms → 132/135 ms ⇒ 字体目录不拖慢启动
- 历史：#992（closed）说明 `--font-dir` 是后加能力（PR #880），尚未默认化

## 复现（贴进 PR 正文）

```bash
# 1) 无参：截图是豆腐
obscura serve --port 9421 --storage-dir /tmp/o1 &
# 浏览器侧：Page.navigate 一个含中日韩的 data: URL，Page.captureScreenshot
#   → PNG ≈ 11 KB，CJK 全部 ▯

# 2) 带系统字体目录：正常
obscura serve --port 9422 --storage-dir /tmp/o2 --font-dir C:/Windows/Fonts
#   → PNG ≈ 34 KB，CJK 正常
```

本仓的可复现脚本（同一个断言）：`scripts/cjk-font-acceptance.mjs`
（`node scripts/cjk-font-acceptance.mjs` → `OK: 34384 B >= 25000 B`）。

## 草案标题/正文

**Title:** `render: fall back to the vendored cosmic-text system font dirs when --font-dir is absent`

**Body（要点）**

1. `obscura serve` 不带 `--font-dir` 时 `FONT_DIRECTORIES` 为空，CJK/emoji 全部豆腐；
   `crates/obscura-render/src/inline.rs:367` 的 `get_or_init(Vec::new)` 是根因。
2. vendored cosmic-text 已有 `font/fallback/{windows,unix,macos}.rs` 的系统目录枚举，
   只是渲染层没用它。
3. 有 `--font-dir` 时行为不变（显式优先），无参时按平台枚举；实测启动无代价。
4. 修复 #606 / #1606 的根因，而不是让每个集成方各自发现这个 flag。
5. 复现与数据见上；TTF/TTC/OTF/OTC 限制不变（woff2 无效）。

## 投递门槛（spec R4，两条同时满足才动）

1. 上游 30 天内仍无默认字体回退（#606/#1606 均未关闭且无相关 PR 合入）；
2. 插件侧默认注入在某平台被证明不可行（如目标平台只有 render-disabled 构建）。

**不分叉**：Apache-2.0、star/fork 量级大且当日仍在推送，维护最小 patch 的成本高于等上游。

## 若将来投递：检查清单

- [ ] 先查 #606/#1606 与 `--font-dir` 相关 PR，避免重复（尤其 #1606 里已有人 fork 实现）
- [ ] PR 只动 `inline.rs` + 测试，不碰 CLI 解析
- [ ] 附上本机 11 KB → 34 KB 的对照与 `--font-dir` 仍优先的证明
- [ ] 与本仓 `docs/channel-ladder.md` 第 5 节的口径保持一致
