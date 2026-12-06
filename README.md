# coopani-world-agent-bridge（工坊传书）

**工坊传书**（需 Coopanion 0.2.22+）是一个纯本地、跨平台的 Cortico World 扩展（`kind: "world"`, `api: 6`），通过标准本地文件夹信箱协议，打通外部 AI 编程助手（Antigravity、Claude Code、Cursor、Codex、WorkBuddy 等）与桌宠之间的双向简报与便签传递。

## 快速上手

1. **安装并启用**：在 Coopanion 扩展市场安装 `coopani-world-agent-bridge` 并开启开关。
2. **选定本宠专属目录**：
   - 打开「工坊传书」扩展面板，在 **「本宠专属信箱（多宠防撞）」** 卡片点击 **「选择文件夹切换…」** 选中一个独立文件夹（或手动填写路径后点击 **「应用输入路径」**，也可在扩展设置中填写 `交换目录路径`）。
   - 切换后会自动建好 4 个子目录并立即生效（禁止指向宿主安装目录、`dataDir` 或 `workspace/`）。
3. **接入外部编程助手**：
   - 在面板 **「一键复制接入指令」** 切换你使用的助手页签（`Antigravity`、`Claude Code`、`Cursor`、`Codex`、`通用`），点击 **「复制指令」**，按提示贴入对应的规则文件即可：
     - **Antigravity**：`.gemini/GEMINI.md` 或工作区规则
     - **Claude Code**：项目根目录 `CLAUDE.md` 或 `~/.claude/CLAUDE.md`
     - **Cursor**：`.cursor/rules/coopanion-bridge.mdc` 或 `.cursorrules`
     - **Codex**：项目根目录 `AGENTS.md` 或 `~/.codex/AGENTS.md`
     - **通用**：WorkBuddy 或其他支持自定义指令的助手
4. **开始双向传书**：外部助手把 `.md`/`.txt` 简报写入 `from-agent/inbox/`，桌宠收到后自动归档；桌宠留给外部的便签会落在 `to-agent/outbox/`，外部处理完移入 `to-agent/done/` 即自动回传「已被取走」回执。

## 目录结构

配置独立目录 `bridgeDir` 后，扩展会自动维护以下四个子目录：

```text
<bridgeDir>/
├── from-agent/
│   ├── inbox/        # 外部 AI 助手写入的新简报（仅处理 .md / .txt）
│   └── archived/     # 扩展成功推送事件后原子移入，防止重启重放
└── to-agent/
    ├── outbox/       # 桌宠调用写外发便签工具后生成的文件
    └── done/         # 外部 AI 助手读取处理后移入，触发回执事件
```

## 简报格式（可选 YAML Frontmatter）

外部助手向 `from-agent/inbox/` 写 `.md` / `.txt` 时，可在开头加一段可选的 YAML frontmatter：

```markdown
---
source: Antigravity
title: coopani-world-agent-bridge 0.1.4 就绪
priority: normal
---

已完成接口校验与本地联调。
```

- `source`：可选，来源助手名称，默认 `外部工坊`。
- `title`：可选，简报标题，默认取文件名。
- `priority`：`normal`（默认合批投递）或 `urgent`（需设置中开启「允许紧急简报即时投递」时立即唤醒）。

## 桌宠侧能力与设置项

- **写入外发便签**（`bridge_send_note`）：将便签或委托写入 `to-agent/outbox/<YYYYMMDD-HHmm>-<safeTitle>.md`。
- **查看信箱清单**（`bridge_list_archive`）：按时间倒序列出 `archived` / `outbox` / `done` 的元数据（不含正文，最多 30 条）。
- **分段阅读正文**（`bridge_read_note`）：按文件名分段读取长简报或便签（带路径穿越校验）。
- **可调设置项**：`交换目录路径`（`bridgeDir`）、`单篇直出字符上限`（200–8000，默认 1500）、`单日入站限流上限`（1–500，默认 30）、`允许紧急简报即时投递`（默认开启）。

## 多桌宠 / 多人格使用建议

- **一只桌宠一个目录**：如果同时运行多只桌宠（或隔离的多套 Coopanion 实例），请为每只桌宠指定不同的信箱目录（例如 `D:\yinyu-bridge` 与 `D:\chloe-bridge`）。
- **防撞锁保护**：目录内会自动维护 `.agent-bridge-owner.json`（30 秒租约），两只桌宠误指同一目录时，后启动的一方会自动暂停消费并亮红灯提示，避免互相抢收 `inbox/`。

## 安全边界与已知限制

- **纯本地、零侵入**：不读取你的代码仓库、终端画面、报错日志或 IDE 登录态，不拉起外部子进程，也不直接改写桌宠 `workspace/` 记忆文件。
- **格式与空白保护**：仅处理 `.md` 与 `.txt`；遇到二进制/图片文件会跳过并提示；Windows 下新建空文件等 `0` 字节文件会静默等待写入非空内容后再收件。
- **状态灯说明**：扩展名旁两盏灯（信箱目录 / 轮询心跳）——绿灯表示本宠独占读写与轮询正常，灰灯表示尚未配置目录（正常待命），红灯表示目录异常或触发多宠冲突保护。
