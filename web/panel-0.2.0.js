const QQ_GROUP = '284525159';
const FEEDBACK_EMAIL = '623263325@qq.com';

const IDE_TABS = [
  {
    id: 'antigravity',
    label: 'Antigravity',
    whereZh: '贴入项目或全局规则文件（如 .gemini/GEMINI.md 或工作区规则）',
    whereEn: 'Paste into your workspace or global rules (e.g. .gemini/GEMINI.md)',
  },
  {
    id: 'claude',
    label: 'Claude Code',
    whereZh: '贴入项目根目录或用户目录的 CLAUDE.md（如 ~/.claude/CLAUDE.md）',
    whereEn: 'Paste into CLAUDE.md (project root or ~/.claude/CLAUDE.md)',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    whereZh: '贴入 .cursor/rules/coopanion-bridge.mdc 或项目 .cursorrules',
    whereEn: 'Paste into .cursor/rules/coopanion-bridge.mdc or .cursorrules',
  },
  {
    id: 'codex',
    label: 'Codex',
    whereZh: '贴入项目根目录或用户目录的 AGENTS.md（如 ~/.codex/AGENTS.md）',
    whereEn: 'Paste into AGENTS.md (project root or ~/.codex/AGENTS.md)',
  },
  {
    id: 'generic',
    label: '通用',
    whereZh: '适用于 WorkBuddy 或任意支持系统提示词 / 自定义指令的助手',
    whereEn: 'Works for WorkBuddy or any assistant supporting custom instructions',
  },
];

function buildPromptText(bridgeDir, botName, isZh) {
  const dir = bridgeDir || (isZh ? '<请先在上方填写或选择本宠专属目录>' : '<Select or enter a dedicated bridgeDir above first>');
  const who = botName || 'Coopanion';
  if (isZh) {
    return [
      `# 与 Coopanion 桌宠「${who}」的「工坊传书」协作约定`,
      `- 专属交换目录：\`${dir}\``,
      `- **向「${who}」汇报大事**：完成重要任务或达成新共识后，在 \`${dir}/from-agent/inbox/\` 下新建 \`<YYYYMMDD-HHmm>-<简短标题>.md\`（建议 ≤300 字，只写结论与关键变化，不贴过程日志；紧急事项可在 frontmatter 写 \`priority: urgent\`）。`,
      `- **接收「${who}」委托**：需要同步近况或检查委托时，读取 \`${dir}/to-agent/outbox/\` 下的 \`.md\` 文件，读完后将其移入 \`${dir}/to-agent/done/\`。`,
    ].join('\n');
  }
  return [
    `# Coopanion "${who}" Agent Bridge Convention`,
    `- Dedicated exchange folder: \`${dir}\``,
    `- **Send a brief to "${who}"**: After finishing an important task or reaching a key decision, create \`<YYYYMMDD-HHmm>-<short-title>.md\` inside \`${dir}/from-agent/inbox/\` (recommended <=300 chars, conclusions and key changes only; optionally set \`priority: urgent\` in YAML frontmatter).`,
    `- **Pick up notes from "${who}"**: Check \`${dir}/to-agent/outbox/\` for \`.md\` notes and move each processed file into \`${dir}/to-agent/done/\` to send a delivery receipt.`,
  ].join('\n');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyText(text, container, doc) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    if (!container?.isConnected) return false;
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    container.appendChild(ta);
    ta.select();
    const ok = doc.execCommand('copy');
    container.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function buildDiagnostics(snap) {
  return [
    `coopani-world-agent-bridge v${snap.version || '0.2.0'}`,
    `dirState: ${snap.dirState}`,
    `counts: inbox=${snap.counts?.inbox ?? 0} archived=${snap.counts?.archived ?? 0} outbox=${snap.counts?.outbox ?? 0} done=${snap.counts?.done ?? 0}`,
    `dailyQuota: ${snap.dailyCount ?? 0}/${snap.dailyInboundLimit ?? 30}`,
    `maxInlineChars: ${snap.maxInlineChars ?? 1500}`,
    `allowUrgentFlush: ${snap.allowUrgentFlush !== false}`,
    `stateDirtyBlocked: ${Boolean(snap.stateDirtyBlocked)}`,
  ].join('\n');
}

function buildSuggestionTemplate(snap, isZh) {
  const ver = snap?.version || '0.2.0';
  if (isZh) {
    return [
      `【建议/反馈】工坊传书（coopani-world-agent-bridge）v${ver}`,
      '- 使用场景：（例如：我同时用 Cursor 和桌宠配合写代码，希望……）',
      '- 期望效果：（描述你希望新增或改进的功能 / 交互）',
      '- 补充说明：（如是否涉及多只桌宠切换、大文件分段等）',
    ].join('\n');
  }
  return [
    `[Feedback] Agent Bridge (coopani-world-agent-bridge) v${ver}`,
    '- Use case:',
    '- Expected improvement:',
    '- Additional notes:',
  ].join('\n');
}

export default {
  panels: {
    main: {
      mount(ctx) {
        const doc = ctx.root.ownerDocument;
        const isZh = !ctx.language || String(ctx.language).startsWith('zh');
        const canPickDir = typeof ctx.pickPath === 'function';
        let activeTab = 'antigravity';
        const addresses = { desk: '', bot: '' };
        let registration = '', registering = false;
        let snapshot = null;
        let lastSnapJson = '';
        let loadError = '';
        let detailsOpen = false;
        let draftDir = '';
        let dirDirty = false;
        let dirFeedback = null;
        let savingDir = false;
        let pickingDir = false;
        const copyGenByAction = new Map();

        // 绝不覆写 ctx.root.className，保留宿主 .panelslot 布局与宽度约束
        ctx.root.replaceChildren();
        const container = doc.createElement('div');
        container.className = 'ab-root';
        ctx.root.appendChild(container);

        function isAborted() {
          return Boolean(ctx.signal && ctx.signal.aborted);
        }

        function flashButton(btn, key, copiedText, restoreText) {
          const nextGen = (copyGenByAction.get(key) || 0) + 1;
          copyGenByAction.set(key, nextGen);
          btn.textContent = copiedText;
          ctx.timeout(() => {
            if (!isAborted() && copyGenByAction.get(key) === nextGen && btn.isConnected) {
              btn.textContent = restoreText;
            }
          }, 1800);
        }

        function render() {
          if (isAborted()) return;
          if (!snapshot) {
            container.innerHTML = `<div class="ab-card"><div class="ab-muted">${
              loadError
                ? escapeHtml(loadError)
                : isZh ? '正在读取工坊传书状态…' : 'Loading Agent Bridge status…'
            }</div></div>`;
            return;
          }

          const s = snapshot;
          if (!dirDirty) {
            draftDir = s.bridgeDir || '';
          }

          const badgeTone = s.dirState === 'online'
            ? 'ok'
            : (s.dirState === 'error' || s.dirState === 'conflict')
              ? 'err'
              : 'off';
          const badgeText = s.dirState === 'online'
            ? (isZh ? '本宠独占' : 'Dedicated')
            : s.dirState === 'conflict'
              ? (isZh ? '多宠冲突已暂停' : 'Conflict Paused')
              : s.dirState === 'error'
                ? (isZh ? '目录异常' : 'Dir Error')
                : (isZh ? '未配置目录' : 'Unconfigured');

          const tab = IDE_TABS.find((t) => t.id === activeTab) || IDE_TABS[0];
          const promptText = buildPromptText(s.bridgeDir, s.botName, isZh);
          const showSuggestedBtn = Boolean(
            s.dirState !== 'online' && s.suggestedDedicatedDir && s.suggestedDedicatedDir !== s.bridgeDir,
          );
          const busy = savingDir || pickingDir;

          const renderRows = (rows, emptyMsg) => {
            if (!rows || rows.length === 0) {
              return `<div class="ab-empty">${escapeHtml(emptyMsg)}</div>`;
            }
            return `<ul class="ab-list">${rows.map((r) => `
              <li class="ab-list-item">
                <div class="ab-list-main">
                  <span class="ab-note-title" title="${escapeHtml(r.title)}">${escapeHtml(r.title)}</span>
                  <span class="ab-note-meta">${escapeHtml(r.source)} · ${escapeHtml(String(r.chars))} ${isZh ? '字' : 'chars'}</span>
                </div>
                <div class="ab-list-sub">
                  <code class="ab-filename" title="${escapeHtml(r.filename)}">${escapeHtml(r.filename)}</code>
                  <span class="ab-time">${escapeHtml(r.mtimeLabel)}</span>
                </div>
              </li>
            `).join('')}</ul>`;
          };

          const existingDetails = container.querySelector('details.ab-details');
          if (existingDetails) {
            detailsOpen = existingDetails.open;
          }

          container.innerHTML = `
            <div class="ab-header">
              <div class="ab-title-wrap">
                <h2 class="ab-title">${isZh ? '工坊传书' : 'Agent Bridge'}</h2>
                <span class="ab-ver">v${escapeHtml(s.version)}</span>
                <span class="ab-bot-tag">${escapeHtml(s.botName || 'Coopanion')}</span>
              </div>
              <span class="ab-pill ab-pill-${badgeTone}">${escapeHtml(badgeText)}</span>
            </div>

            <div class="ab-intro">
              ${isZh
                ? '<strong>这是干什么的：</strong>通过本地 4 个信箱目录（<code>from-agent/inbox</code> · <code>archived</code> · <code>to-agent/outbox</code> · <code>done</code>），让外部 AI 编程助手（Antigravity / Claude Code / Cursor / Codex / WorkBuddy 等）与当前桌宠互相投递简报与委托。纯本地目录交换，绝不读取代码仓库、终端或工作区记忆文件。'
                : '<strong>What this does:</strong> Connects external AI coding agents with this companion via 4 local mailbox folders without ever touching your repositories or workspace files.'}
            </div>

            ${loadError ? `
              <div class="ab-banner ab-banner-err">
                ${escapeHtml(isZh ? `状态刷新失败：${loadError}` : `Refresh failed: ${loadError}`)}
              </div>
            ` : ''}

            ${s.stateDirtyBlocked ? `
              <div class="ab-banner ab-banner-err">
                ${escapeHtml(isZh
                  ? '状态文件 agent-bridge-state.json 解析失败，已保留原文件未覆写，请检查后恢复。'
                  : 'Failed to parse agent-bridge-state.json; original file was preserved unmodified.')}
              </div>
            ` : ''}

            ${s.dirState === 'conflict' ? `
              <div class="ab-banner ab-banner-err">
                <strong>${isZh ? '检测到多宠共用同一目录：' : 'Shared folder conflict detected: '}</strong>
                ${escapeHtml(s.dirProblem)}
              </div>
            ` : s.dirState !== 'online' ? `
              <div class="ab-banner ab-banner-${s.dirState === 'error' ? 'err' : 'info'}">
                ${escapeHtml(s.dirProblem || (isZh ? '请先在下方为本宠选择或新建独立的 bridgeDir。' : 'Select or create a dedicated bridgeDir below.'))}
              </div>
            ` : ''}

            <section class="ab-card">
              <div class="ab-card-head">
                <div class="ab-card-head-text">
                  <h3 class="ab-card-title">${isZh ? '本宠专属信箱（多宠防撞）' : 'Dedicated Mailbox (Multi-Companion Safe)'}</h3>
                  <p class="ab-muted">${isZh
                    ? '用途：为当前桌宠绑定独占目录（内含 .agent-bridge-owner.json 防多宠抢信）。「选择文件夹切换…」用系统弹窗选目录；「应用输入路径」使文本框路径生效；「复制当前路径」方便填给外部助手；冲突时点「一键新建」生成独立目录。'
                    : 'Bind an exclusive exchange folder for this companion. Buttons pick via native dialog, apply typed path, copy current path, or auto-create an isolated sibling directory on conflict.'}</p>
                </div>
              </div>
              <div class="ab-dir-form">
                <input
                  type="text"
                  class="ab-input"
                  data-role="dir-input"
                  value="${escapeHtml(draftDir)}"
                  placeholder="${isZh ? '填写本宠独立空目录的完整路径' : 'Absolute path of an empty folder'}"
                  ${busy ? 'disabled' : ''}
                />
                <div class="ab-dir-actions">
                  ${canPickDir ? `
                    <button type="button" class="ab-btn" data-action="pick-dir" ${busy ? 'disabled' : ''}>
                      ${pickingDir ? (isZh ? '选择中…' : 'Choosing…') : (isZh ? '选择文件夹切换…' : 'Choose Folder…')}
                    </button>
                  ` : ''}
                  <button type="button" class="ab-btn ${canPickDir ? 'ab-btn-ghost' : ''}" data-action="save-dir" ${busy ? 'disabled' : ''}>
                    ${savingDir ? (isZh ? '应用中…' : 'Applying…') : (isZh ? '应用输入路径' : 'Apply Path')}
                  </button>
                  ${s.bridgeDir ? `
                    <button type="button" class="ab-btn ab-btn-ghost" data-action="copy-dir" ${busy ? 'disabled' : ''}>
                      ${isZh ? '复制当前路径' : 'Copy Path'}
                    </button>
                  ` : ''}
                  ${showSuggestedBtn ? `
                    <button type="button" class="ab-btn ab-btn-ghost" data-action="use-suggested-dir" ${busy ? 'disabled' : ''}>
                      ${isZh ? `一键新建：${escapeHtml(s.suggestedDedicatedDir)}` : `Quick Create: ${escapeHtml(s.suggestedDedicatedDir)}`}
                    </button>
                  ` : ''}
                </div>
              </div>
              ${dirFeedback ? `
                <div class="ab-feedback is-${escapeHtml(dirFeedback.tone)}">${escapeHtml(dirFeedback.msg)}</div>
              ` : ''}
            </section>

            <div class="ab-stats">
              <div class="ab-stat"><div class="ab-stat-v">${s.counts.inbox}</div><div class="ab-stat-k">${isZh ? '待收 / inbox' : 'inbox'}</div></div>
              <div class="ab-stat"><div class="ab-stat-v">${s.counts.archived}</div><div class="ab-stat-k">${isZh ? '已归档 / archived' : 'archived'}</div></div>
              <div class="ab-stat"><div class="ab-stat-v">${s.counts.outbox}</div><div class="ab-stat-k">${isZh ? '待取 / outbox' : 'outbox'}</div></div>
              <div class="ab-stat"><div class="ab-stat-v">${s.counts.done}</div><div class="ab-stat-k">${isZh ? '已取走 / done' : 'done'}</div></div>
              <div class="ab-stat">
                <div class="ab-stat-v">${s.dailyCount}/${s.dailyInboundLimit}</div>
                <div class="ab-stat-k">${isZh ? '今日额度' : 'Daily Quota'}</div>
              </div>
            </div>
            <div class="ab-hint-bar">
              ${isZh
                ? '指标说明：<strong>inbox</strong> 外部刚投递待接收 · <strong>archived</strong> 桌宠已读并归档 · <strong>outbox</strong> 桌宠写给工坊的待取便签 · <strong>done</strong> 外部已取走触发回执 · <strong>今日额度</strong> 单日入站限流防刷屏。'
                : 'Metrics: <strong>inbox</strong> pending incoming · <strong>archived</strong> ingested briefs · <strong>outbox</strong> notes for agent · <strong>done</strong> picked-up receipts · <strong>Daily Quota</strong> daily inbound cap.'}
            </div>

            <section class="ab-card">
              <div class="ab-card-head">
                <div class="ab-card-head-text">
                  <h3 class="ab-card-title">${isZh ? '一键复制接入指令' : 'One-Click Agent Setup'}</h3>
                  <p class="ab-muted">${isZh
                    ? `用途：先选择下方编程助手标签，再点「复制指令」贴入规则文件（${escapeHtml(tab.whereZh)}），助手就知道该往哪传书与收信。`
                    : `Select your coding agent tab and copy the rule snippet (${escapeHtml(tab.whereEn)}).`}</p>
                </div>
                <button type="button" class="ab-btn" data-action="copy-prompt">${isZh ? '复制指令' : 'Copy Prompt'}</button>
              </div>
              <div class="ab-tabs" role="tablist">
                ${IDE_TABS.map((t) => `
                  <button type="button" class="ab-tab${t.id === activeTab ? ' is-active' : ''}" data-tab="${t.id}">
                    ${escapeHtml(t.id === 'generic' && !isZh ? 'Generic' : t.label)}
                  </button>
                `).join('')}
              </div>
              <pre class="ab-pre" id="ab-prompt-pre">${escapeHtml(promptText)}</pre>
            </section>

            <div class="ab-grid">
              <section class="ab-card">
                <div>
                  <h3 class="ab-card-title">${isZh ? '最近已归档简报 (archived/)' : 'Recent Archived Briefs (archived/)'}</h3>
                  <p class="ab-muted">${isZh ? '用途：只读展示最近从外部接收并完成推送的历史简报元数据；正文超过上限时，桌宠可用工具分段补读。' : 'Read-only metadata of recently received and archived agent briefs.'}</p>
                </div>
                ${renderRows(s.recentArchived, isZh ? '暂无已归档简报。' : 'No archived briefs yet.')}
              </section>
              <section class="ab-card">
                <div>
                  <h3 class="ab-card-title">${isZh ? '待外部取走便签 (outbox/)' : 'Pending Outbox Notes (outbox/)'}</h3>
                  <p class="ab-muted">${isZh ? '用途：只读查看桌宠已写出但外部助手尚未移入 done/ 的便签；外部读完移走后桌宠会收到回执。' : 'Notes written by this companion awaiting external pickup into done/.'}</p>
                </div>
                ${renderRows(s.recentOutbox, isZh ? '发件箱目前为空。' : 'Outbox is empty.')}
              </section>
            </div>

            <section class="ab-card ab-register">
              <h3 class="ab-card-title">${isZh ? '本机一对一专箱（自愿开启）' : 'Optional local one-to-one mailbox'}</h3>
              <p class="ab-muted">${isZh ? '目录信箱照常工作。专箱仅供两端本人在本机查看，面板不能读信。请用 Node.js 24+ 在本机分别运行以下命令，每端打开自己的一次性链接。' : 'Folder mail stays separate. This panel cannot read private letters. With Node.js 24+, run the following command once per endpoint and open each private link locally.'}</p>
              <code>npx --package=coopani-world-agent-bridge@0.2.0 coopani-mail</code>
              <p class="ab-muted">${isZh ? '分别选择桌宠端、本地对端。各自生成并保存密钥。这里仅填写两端的公开地址，请勿粘贴密钥或一次性链接。' : 'Choose Desktop and Local peer separately. Save each key in private. Enter public addresses only. Never paste keys or links here.'}</p>
              <label>${isZh ? '桌宠端公开地址' : 'Desktop public address'}<input class="ab-input" autocomplete="off" spellcheck="false" data-role="desk" placeholder="desk:…" maxlength="37" value="${escapeHtml(addresses.desk)}"></label>
              <label>${isZh ? '本地对端公开地址' : 'Local peer public address'}<input class="ab-input" autocomplete="off" spellcheck="false" data-role="bot" placeholder="bot:…" maxlength="36" value="${escapeHtml(addresses.bot)}"></label>
              <button class="ab-btn" type="button" data-action="register-box" ${registering ? 'disabled' : ''}>${isZh ? '登记两个公开地址，生成专箱号' : 'Register addresses and get mailbox ID'}</button>
              <div role="status">${escapeHtml(registration)}</div>
              <p class="ab-muted">${isZh ? '把专箱号分别填回两个本机页面。核对地址后，一端发起配对，另一端刷新并在五分钟内输入短码。收发、临时参考与解绑都在本机页面完成。不会自动连接编程助手。' : 'Enter the ID in both local pages. Check addresses, invite on one side, then refresh and enter the code on the other within five minutes. Send, read and unpair there. No automatic agent connection.'}</p>
            </section>

            <section class="ab-card ab-fb-card">
              <div class="ab-card-head">
                <div class="ab-card-head-text">
                  <h3 class="ab-card-title">${isZh ? '问题反馈、建议与交流群' : 'Feedback, Suggestions & Community'}</h3>
                  <p class="ab-muted">${isZh
                    ? '用途：遇到传书卡住、想要新适配或提改进意见时，先一键复制下方脱敏诊断或建议模板，再粘贴发到交流群或反馈邮箱即可（所有按钮均不泄露本地路径与个人身份）。'
                    : 'Copy sanitized diagnostics (bugs) or structured template (suggestions) and share via QQ group or feedback email.'}</p>
                </div>
              </div>
              <div class="ab-fb-actions">
                <button type="button" class="ab-btn" data-action="copy-diag">${isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics'}</button>
                <button type="button" class="ab-btn ab-btn-ghost" data-action="copy-suggest">${isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template'}</button>
              </div>
              <div class="ab-fb-channels">
                <div class="ab-fb-ch">
                  <span class="ab-muted">${isZh ? 'QQ 交流群：' : 'QQ Group: '}<code class="ab-inline-code">${QQ_GROUP}</code></span>
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-qq">${isZh ? '复制群号' : 'Copy QQ'}</button>
                </div>
                <div class="ab-fb-ch">
                  <span class="ab-muted">${isZh ? '反馈邮箱：' : 'Feedback Email: '}<code class="ab-inline-code">${FEEDBACK_EMAIL}</code></span>
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-email">${isZh ? '复制邮箱' : 'Copy Email'}</button>
                </div>
              </div>
            </section>

            <details class="ab-details"${detailsOpen ? ' open' : ''}>
              <summary>${isZh ? '扩展名旁边那两盏灯怎么看？' : 'Status Lamps Guide'}</summary>
              <div class="ab-details-body">
                <ul class="ab-lamp-guide">
                  <li><strong>${isZh ? '绿灯' : 'Green'}</strong>：${isZh ? '本宠独占交换目录且轮询心跳正常。' : 'Dedicated folder writable and poller running normally.'}</li>
                  <li><strong>${isZh ? '灰灯' : 'Gray'}</strong>：${isZh ? '尚未填写 bridgeDir 或未启用，属于正常待命。' : 'Unconfigured or idle; no action needed unless you want to enable it.'}</li>
                  <li><strong>${isZh ? '红灯' : 'Red'}</strong>：${isZh ? '目录不可写、路径与宿主冲突、或多只桌宠共用同一目录已触发冲突保护。' : 'Directory error, host path overlap, or multi-companion folder conflict.'}</li>
                </ul>
              </div>
            </details>
          `;
        }

        function isEditingDirInput() {
          const activeEl = doc.activeElement;
          return Boolean(activeEl && activeEl.getAttribute && ['dir-input', 'desk', 'bot'].includes(activeEl.getAttribute('data-role')));
        }

        async function refresh() {
          if (isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
          try {
            const next = await ctx.invoke('snapshot', []);
            if (isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
            const nextJson = JSON.stringify(next);
            if (nextJson === lastSnapJson && loadError === '') return;
            snapshot = next;
            lastSnapJson = nextJson;
            loadError = '';
          } catch (err) {
            if (isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === loadError) return;
            loadError = msg;
          }
          render();
        }

        async function applyBridgeDir(nextDir) {
          if (isAborted() || savingDir) return;
          savingDir = true;
          dirFeedback = null;
          render();
          try {
            const res = await ctx.invoke('setBridgeDir', [nextDir]);
            if (isAborted()) return;
            if (res && res.ok) {
              if (res.snapshot) {
                snapshot = res.snapshot;
                lastSnapJson = JSON.stringify(res.snapshot);
              }
              draftDir = res.bridgeDir || nextDir;
              dirDirty = false;
              loadError = '';
              if (res.unchanged) {
                dirFeedback = {
                  tone: 'info',
                  msg: isZh
                    ? `当前已经在用这个目录（${res.bridgeDir}）。`
                    : `Already using this folder (${res.bridgeDir}).`,
                };
              } else {
                const prevSuffix = res.previousDir
                  ? (isZh ? `（原目录 ${res.previousDir} 仍保留在硬盘上，未被删除）` : ` (previous folder ${res.previousDir} remains on disk)`)
                  : '';
                dirFeedback = {
                  tone: 'ok',
                  msg: isZh
                    ? `已切换至新目录：${res.bridgeDir}${prevSuffix}`
                    : `Switched to dedicated folder: ${res.bridgeDir}${prevSuffix}`,
                };
              }
            } else {
              dirFeedback = {
                tone: 'err',
                msg: (res && res.error) || (isZh ? '切换目录失败。' : 'Failed to update folder.'),
              };
            }
          } catch (err) {
            if (isAborted()) return;
            dirFeedback = {
              tone: 'err',
              msg: err instanceof Error ? err.message : String(err),
            };
          } finally {
            savingDir = false;
            if (!isAborted()) render();
          }
        }

        async function pickAndApplyDir() {
          if (isAborted() || !canPickDir || pickingDir || savingDir) return;
          pickingDir = true;
          dirFeedback = null;
          render();
          let picked = null;
          try {
            picked = await ctx.pickPath({
              kind: 'directory',
              title: isZh ? '选择本宠专属信箱目录' : 'Choose Dedicated Mailbox Folder',
              currentPath: (draftDir || snapshot?.bridgeDir || '').trim() || undefined,
            });
          } catch (err) {
            if (!isAborted() && (!err || err.name !== 'AbortError')) {
              dirFeedback = {
                tone: 'err',
                msg: err instanceof Error ? err.message : String(err),
              };
            }
          } finally {
            pickingDir = false;
          }

          if (isAborted()) return;
          if (picked && typeof picked === 'string' && picked.trim()) {
            draftDir = picked.trim();
            dirDirty = false;
            await applyBridgeDir(draftDir);
          } else {
            render();
          }
        }

        container.addEventListener('input', (ev) => {
          const target = ev.target;
          const role = target?.getAttribute?.('data-role');
          if (role === 'desk' || role === 'bot') {
            addresses[role] = target.value.trim();
            registration = '';
            container.querySelector('.ab-register [role=status]').textContent = '';
            return;
          }
          if (target && target.getAttribute && target.getAttribute('data-role') === 'dir-input') {
            draftDir = target.value;
            dirDirty = true;
          }
        }, { signal: ctx.signal });

        container.addEventListener('toggle', (ev) => {
          if (ev.target && ev.target.classList && ev.target.classList.contains('ab-details')) {
            detailsOpen = Boolean(ev.target.open);
          }
        }, { capture: true, signal: ctx.signal });

        container.addEventListener('click', async (ev) => {
          const target = ev.target && ev.target.closest ? ev.target.closest('button') : null;
          if (!target || isAborted()) return;

          const tabId = target.getAttribute('data-tab');
          if (tabId) {
            activeTab = tabId;
            render();
            return;
          }

          const action = target.getAttribute('data-action');
          if (action === 'register-box' && !registering) {
            if (!/^desk:[a-f0-9]{32}$/.test(addresses.desk) || !/^bot:[a-f0-9]{32}$/.test(addresses.bot)) {
              registration = isZh ? '请核对两个公开地址的前缀和长度。' : 'Check both address prefixes and lengths.';
              render();
              return;
            }
            const current = { ...addresses };
            registering = true;
            target.disabled = true;
            let result;
            try {
              const { box } = await ctx.invoke('registerBox', [current]);
              result = (isZh ? '专箱号　' : 'Mailbox ID  ') + box;
            } catch {
              result = isZh ? '登记失败，请检查双方地址、本机权限和扩展是否启用。' : 'Check addresses, local access and whether this extension is enabled.';
            } finally {
              registering = false;
            }
            if (!isAborted()) {
              if (current.desk === addresses.desk && current.bot === addresses.bot) registration = result;
              render();
            }
            return;
          }
          if (action === 'pick-dir') {
            await pickAndApplyDir();
            return;
          }

          if (action === 'save-dir') {
            await applyBridgeDir(draftDir);
            return;
          }

          if (action === 'copy-dir' && snapshot && snapshot.bridgeDir) {
            const ok = await copyText(snapshot.bridgeDir, container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-dir', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制当前路径' : 'Copy Path');
            }
            return;
          }

          if (action === 'use-suggested-dir' && snapshot && snapshot.suggestedDedicatedDir) {
            draftDir = snapshot.suggestedDedicatedDir;
            dirDirty = false;
            await applyBridgeDir(snapshot.suggestedDedicatedDir);
            return;
          }

          if (action === 'copy-prompt' && snapshot) {
            const text = buildPromptText(snapshot.bridgeDir, snapshot.botName, isZh);
            const ok = await copyText(text, container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-prompt', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制指令' : 'Copy Prompt');
            }
            return;
          }

          if (action === 'copy-diag' && snapshot) {
            const ok = await copyText(buildDiagnostics(snapshot), container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-diag', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics');
            }
            return;
          }

          if (action === 'copy-suggest' && snapshot) {
            const ok = await copyText(buildSuggestionTemplate(snapshot, isZh), container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-suggest', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template');
            }
            return;
          }

          if (action === 'copy-qq') {
            const ok = await copyText(QQ_GROUP, container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-qq', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制群号' : 'Copy QQ');
            }
            return;
          }

          if (action === 'copy-email') {
            const ok = await copyText(FEEDBACK_EMAIL, container, doc);
            if (!isAborted() && ok) {
              flashButton(target, 'copy-email', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制邮箱' : 'Copy Email');
            }
          }
        }, { signal: ctx.signal });

        void refresh();
        ctx.interval(() => { void refresh(); }, 5000);
      },
    },
  },
};
