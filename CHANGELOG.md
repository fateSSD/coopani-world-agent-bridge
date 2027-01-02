# Changelog

## 0.2.1 - 2027-01-02

- 面板升级至 `web/panel-0.2.1.{js,css}`，完成双栏清爽排版、进出站方向统计对齐及浅色模式 AA 对比度校准，并保留 `web/panel-0.2.0.{js,css}` 从 `v0.2.0` 纯 LF 复原归档。
- 修复字素安全文件名截断与分页边界、空值防白屏、前导空格与配置处理及面板刷新竞态。
- 新增异常状态保护：当 `agent-bridge-state.json` 损坏或无法核实今日额度时，自动暂停投递与归档并将原件留在待收目录；状态灯与面板明确提示额度无法核实、已暂停自动收信，以及修复校验通过后自动恢复。
- 新增 `.gitattributes` 锁定常用文本与代码文件为纯 LF 行尾，同步更新 `src/viewer.mjs`、`src/world.ts` 兜底版本号、`test/roundtrip.test.mjs` 与 `package.json#files` 白名单。

## 0.2.0 - 2026-12-29

- 增加自愿开启的本机一对一专箱。桌宠面板只登记两个公开地址，两端通过独立的 `coopani-mail` 工具验证各自密钥、核对短码和主动收发。工具需要 Node.js 24+。
- 分开收妥、拆开与本页临时参考。并发取件仅产生一次回执，解绑后旧配对不能继续收发。专箱正文不会进入旧归档、宿主事件、模型工具或手账。
- 面板资源更新为 `web/panel-0.2.0.{js,css}`。保留目录信箱、历史配置和旧面板文件。没有自动迁移、外部助手登录或云端同步。

## 0.1.8 - 2026-12-06

- Adapted panel dark mode (`web/panel-0.1.8.{js,css}`): replaced 9 hardcoded `rgba(...)` status pills, banners, and active tab highlights with `color-mix()` derived from host CSS variables (`--ok`, `--warn`, `--danger`, `--accent`) and bumped versioned asset paths to refresh the immutable browser cache.

## 0.1.7 - 2026-12-06

- Implemented `readFrontmatterSnippet` bounded snippet reader for `>2MB` notes in `listBoxEntries` and `processDone`, fixing `tsc` errors and missing large-file listings.
- Added exponential backoff (`30s -> 300s`) when World receives `contextDelivery: 'archive-only'` (hidden mode), avoiding repeated `events.jsonl` disk write storms.
- Added `withdrawAndClearPending()` invoking `host.withdrawPending(cursor)` on `stop()`, validation loss, and directory changes to stop post-restart duplicate deliveries.
- Tightened `dailyInboundLimit` (accounting for in-flight `pendingSettlement`), deduplicated `daily-limit-warn` (plus hidden non-archival guard), and deferred `pushWarnWithDailyCap` counters until `'delivered'` settlement so `'discarded'` rolls back cleanly.
- Fixed concurrency & FS hardening: kept `pendingInboxFiles` until async archive finishes with `size`/`mtimeMs` verification and `dirKey` tracking; made `handleSetBridgeDir` async with `dirGen` + `tickPromise` drain + lock-before-persist; added `runGen` & `while` archive drain in `stop()`; blocked mixed-slash Windows device/namespace paths (`\\./`, `//./`, `\\?/`, `//?/`) and checked `lstatSync` across all 7 dirs before `mkdirSync`; added `renameSyncWithRetry` and cold `wx` owner locking; preserved `inFlightPushed` across transient errors.
- Upgraded panel assets to `web/panel-0.1.7.{js,css}` (`immutable` cache bust + post-`await` `dir-input` focus guard).

## 0.1.6 - 2026-12-06

- Added plain-language usage explanations across every panel card, mailbox metric (`inbox` / `archived` / `outbox` / `done` / daily quota), and button group (`panel-0.1.6.{js,css}`).
- Added an always-visible "Feedback & Community" card at the bottom of the panel with plain-text QQ group (`284525159`) & email (`623263325@qq.com`), one-click copy buttons (`已复制 ✓` 1.8s feedback), sanitized diagnostic copier, and structured feature-suggestion template copier (no `mailto:`).

## 0.1.5 - 2026-12-06

- Fixed lifecycle and delivery reliability: guarded `start()`/`stop()` race via run generation counter, handled timer promise rejections safely, and stopped archiving inbox briefs or consuming daily quota / marking `done/` receipts when `pushEvent` returns `contextDelivery: 'archive-only'` (hidden World) or when Host is stopped.
- Hardened `bridge-fs.ts` and `frontmatter.ts`: stripped Windows `\\?\` / `\\.\` prefixes, rejected drive-relative paths, resolved junctions/symlinks via `realpathSync`, blocked NTFS ADS (`:`) and Windows reserved device names, collapsed `..` in slugs, wrote owner locks atomically, cleaned up `.moving-*` on `EXDEV` retries, unescaped quoted frontmatter values, and fixed empty frontmatter block parsing (`---\n---\nbody`).
- Improved `world.ts` state, caching, and reading: eliminated the 500-file `knownDone` replay loop by intersecting with active `done/` entries, added size/mtime fingerprints to `inFlightPushed`, sorted `listBoxEntries` by `lstatSync` before reading only the top `limit` files, handled hot `bridgeDir` switches cleanly, guarded tools against `ownerConflict`, and added bounded chunked streaming in `bridge_read_note` aligned with frontmatter-stripped body offsets.
- Regenerated `describe.json` with `prompts` included and upgraded panel to `panel-0.1.5.{js,css}` (`ctx.timeout`, clipboard fallback inside `ctx.root`, `ctx.signal.aborted` checks, persistent `loadError` banner, `var(--on-accent)` button contrast).

## 0.1.4 - 2026-12-05

- Added native OS folder picker button（「选择文件夹切换…」）using Coopanion `ctx.pickPath({ kind: 'directory' })` directly inside the panel, switching and initializing the 4 mailbox subdirectories in one click.

## 0.1.3 - 2026-12-05

- Added `previousDir` and `unchanged` feedback from `setBridgeDir`, explicit panel feedback when clicking with the same path or switching to a new path, and a "Copy Current Path" button.
- Attached `{ signal: ctx.signal }` cleanly to all panel listeners.

## 0.1.2 - 2026-12-05

- Added multi-companion mailbox ownership lease (`.agent-bridge-owner.json` with 30s TTL) and automatic conflict pause: when two Coopanion instances point at the same `bridgeDir`, the second pauses consumption automatically instead of racing over `inbox/`.
- Added in-panel "Dedicated Mailbox (Multi-Companion Guard)" section with `setBridgeDir` RPC, one-click dedicated directory creation, and per-companion prompt rules.

## 0.1.1 - 2026-12-05

- Fixed Windows empty-file snatching: 0-byte files in `from-agent/inbox/` (such as right-click "New Text Document.txt") now wait silently until non-empty content is written and stabilized.
- Fixed WebUI panel horizontal overflow by preserving host `ctx.root` classes, adding full container/grid/flex/code wrapping constraints, preserving `<details>` state, and skipping redundant poll re-renders.

## 0.1.0 - 2026-12-05

- Initial release of `coopani-world-agent-bridge` (工坊传书, `kind: "world"`, `api: 6`).
- Implemented isolated directory exchange protocol (`from-agent/inbox`, `from-agent/archived`, `to-agent/outbox`, `to-agent/done`) with file-stability detection, atomic move + Windows retry backoff, UTF-8/binary/empty/temp filtering, daily inbound rate limiting, and `priority: urgent` flush support.
- Added tools: `bridge_send_note`, `bridge_list_archive`, and `bridge_read_note` (with strict path-traversal and symlink guard).
- Added read-only WebUI panel (`web/panel-0.1.0.js` + `web/panel-0.1.0.css`) with live mailbox counters, 5-IDE one-click copy instructions, status lamp guide, and sanitized diagnostics export.
