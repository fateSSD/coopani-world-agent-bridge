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

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : '—';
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
    `dailyQuota: ${snap.stateDirtyBlocked ? 'unverifiable' : count(snap.dailyCount)}/${count(snap.dailyInboundLimit)}`,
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
        let refreshSeq = 0;
        let refreshing = false;
        let lastSnapJson = '';
        let loadError = '';
        let detailsOpen = false;
        let dirDrawerOpen = false;
        let promptDrawerOpen = false;
        let localBoxOpen = false;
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

          const validRows = (rows) => Array.isArray(rows) ? rows.filter(isRecord).slice(0, 8) : [];
          const archived = validRows(s.recentArchived);
          const outbox = validRows(s.recentOutbox);
          const listHint = isZh ? '仅展示最近 8 条可读的 .md / .txt 文件' : 'Up to 8 most recent readable .md / .txt files';
          const renderRows = (rows, emptyMsg) => {
            if (rows.length === 0) {
              return `<div class="ab-empty">${escapeHtml(emptyMsg)}</div>`;
            }
            return `<ul class="ab-list">${rows.map((r) => `
              <li class="ab-list-item">
                <div class="ab-list-main">
                  <span class="ab-note-title" title="${escapeHtml(r.title)}">${escapeHtml(r.title)}</span>
                  <span class="ab-note-meta">${escapeHtml(!isZh && r.source === '外部工坊' ? 'External agent' : r.source)} · ${r.bytes != null
                    ? `${escapeHtml(count(r.bytes))} ${isZh ? '字节' : 'bytes'}`
                    : `${escapeHtml(count(r.chars))} ${isZh ? '字' : 'chars'}`}</span>
                </div>
                <div class="ab-list-sub">
                  <code class="ab-filename" title="${escapeHtml(r.filename)}">${escapeHtml(r.filename)}</code>
                  <span class="ab-time">${escapeHtml(r.mtimeLabel)}</span>
                </div>
              </li>
            `).join('')}</ul>`;
          };

          const existingDetails = container.querySelector('details.ab-details');
          if (existingDetails) detailsOpen = existingDetails.open;
          const existingDirD = container.querySelector('details[data-drawer="dir"]');
          if (existingDirD) dirDrawerOpen = existingDirD.open;
          const existingPromptD = container.querySelector('details[data-drawer="prompt"]');
          if (existingPromptD) promptDrawerOpen = existingPromptD.open;
          const existingLocalD = container.querySelector('details[data-drawer="local"]');
          if (existingLocalD) localBoxOpen = existingLocalD.open;

          // Save focus, selection & scroll so refresh never loses user state
          const activeEl = doc.activeElement;
          const savedRole = activeEl && container.contains(activeEl) ? activeEl.getAttribute?.('data-role') : null;
          const savedAction = activeEl && container.contains(activeEl) && !savedRole ? activeEl.getAttribute?.('data-action') : null;
          const savedTab = activeEl && container.contains(activeEl) ? activeEl.getAttribute?.('data-tab') : null;
          const savedSelStart = savedRole && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
          const savedSelEnd = savedRole && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
          const savedScrollY = doc.defaultView ? doc.defaultView.scrollY : 0;

          const isConfigured = s.dirState === 'online';
          const shortDir = s.bridgeDir ? String(s.bridgeDir) : (isZh ? '未配置' : 'Not set');
          const dirCardInner = `
            <p class="ab-muted">${isZh
              ? '绑定本宠独占交换目录（含多宠防撞锁）。先应用路径生效，再复制路径给外部助手。'
              : 'Bind an exclusive exchange folder (multi-companion safe). Apply path first, then copy it to external agents.'}</p>
            <div class="ab-dir-form">
              <input
                type="text"
                class="ab-input"
                data-role="dir-input"
                value="${escapeHtml(draftDir)}"
                placeholder="${isZh ? '如 C:\\Demo\\pet-bridge（独立空目录）' : 'e.g. C:\\Demo\\pet-bridge (empty dedicated folder)'}"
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
                <button type="button" class="ab-btn ab-btn-ghost" data-action="copy-prompt" ${busy ? 'disabled' : ''}>
                  ${isZh ? '复制指令' : 'Copy Prompt'}
                </button>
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
          `;

          const promptBlockInner = `
            <div class="ab-card-head">
              <div class="ab-card-head-text">
                <p class="ab-muted">${isZh
                  ? `选助手标签后点「复制指令」贴入规则文件（${escapeHtml(tab.whereZh)}）。`
                  : `Select a tab and copy the rule snippet (${escapeHtml(tab.whereEn)}).`}</p>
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
          `;

          const inboxCount = count(s.counts?.inbox);
          const enInboxCount = (isWaiting) => inboxCount === 1
            ? (isWaiting ? '1 letter is waiting' : '1 letter remains')
            : (isWaiting ? `${inboxCount} letters are waiting` : `${inboxCount} letters remain`);
          const quotaFull = !s.stateDirtyBlocked && count(s.dailyInboundLimit) > 0 && count(s.dailyCount) >= s.dailyInboundLimit;
          let inboxNoteText = '';
          let inboxNotePaused = false;
          if (inboxCount > 0) {
            if (loadError) {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信留在收件箱。当前状态刷新失败，暂无法确认是否正在收信，恢复连接后再看。`
                : `${enInboxCount(false)} in the inbox. Status refresh failed, so collection cannot be confirmed until connection recovers.`;
            } else if (s.dirState === 'conflict') {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信留在收件箱。当前多宠共用目录已暂停收信，切换独立目录后才会恢复处理。`
                : `${enInboxCount(false)} in the inbox. Collection is paused due to a shared-folder conflict until a dedicated folder is set.`;
            } else if (s.dirState === 'error') {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信留在收件箱。当前目录出错，已暂停收信，修复或切换目录后才会继续处理。`
                : `${enInboxCount(false)} in the inbox. Collection is paused due to a folder error until fixed or switched.`;
            } else if (s.stateDirtyBlocked) {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信留在收件箱。自动投递与归档已暂停。`
                : `${enInboxCount(false)} in the inbox. Automatic delivery and archiving are paused.`;
            } else if (s.dirState !== 'online') {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信留在收件箱。尚未绑定可用目录，配置好后才会开始收信。`
                : `${enInboxCount(false)} in the inbox. Bind an available folder before collection can begin.`;
            } else if (quotaFull) {
              inboxNotePaused = true;
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信等着处理。今日入站额度已满，文件写完后会直接归档。`
                : `${enInboxCount(true)} to be processed. Today\u2019s inline quota is full, so finished files will be archived directly.`;
            } else {
              inboxNoteText = isZh
                ? `还有 ${inboxCount} 封信等着收。文件写完后，桌宠会自动收信并归档。`
                : `${enInboxCount(true)} to be picked up. Once finished writing, the companion collects and archives ${inboxCount === 1 ? 'it' : 'them'} automatically.`;
            }
          } else if (quotaFull && !loadError && s.dirState === 'online') {
            inboxNotePaused = true;
            inboxNoteText = isZh ? '今日入站额度已满。新简报将直接归档。' : 'Today’s inline quota is full. New briefs will be archived directly.';
          }
          const inboxNoteHtml = inboxNoteText
            ? `<p class="ab-inbox-note${inboxNotePaused ? ' is-paused' : ''}" role="status">${escapeHtml(inboxNoteText)}</p>`
            : '';

          const statsHtml = `
            <div class="ab-stats-wrap">
              <div class="ab-stats">
                <div class="ab-stat"><div class="ab-stat-v">${escapeHtml(count(s.counts?.inbox))}</div><div class="ab-stat-k">${isZh ? '外部待收' : 'Inbound pending'}</div></div>
                <div class="ab-stat"><div class="ab-stat-v">${escapeHtml(count(s.counts?.archived))}</div><div class="ab-stat-k">${isZh ? '桌宠已归档' : 'Pet archived'}</div></div>
                <div class="ab-stat"><div class="ab-stat-v">${escapeHtml(count(s.counts?.outbox))}</div><div class="ab-stat-k">${isZh ? '待外部取' : 'Outbound waiting'}</div></div>
                <div class="ab-stat"><div class="ab-stat-v">${escapeHtml(count(s.counts?.done))}</div><div class="ab-stat-k">${isZh ? '外部已取走' : 'External picked up'}</div></div>
                <div class="ab-stat">
                  <div class="ab-stat-v">${s.stateDirtyBlocked
                    ? `<small>${isZh ? '无法核实' : 'unverifiable'}</small>`
                    : `${escapeHtml(count(s.dailyCount))}/${escapeHtml(count(s.dailyInboundLimit))}`}</div>
                  <div class="ab-stat-k">${isZh ? '今日额度' : 'Daily quota'}</div>
                </div>
              </div>
              ${inboxNoteHtml}
            </div>
          `;

          const gridHtml = `
            <div class="ab-grid">
              <section class="ab-col ab-col-archived">
                <div class="ab-col-head">
                  <h3 class="ab-card-title">${isZh ? '最近已归档简报' : 'Recent Archived Briefs'}</h3>
                  <span class="ab-col-meta">${escapeHtml(archived.length)} ${isZh ? '条' : ''}</span>
                </div>
                <span class="ab-muted">${listHint}</span>
                ${renderRows(archived, isZh ? '暂无可显示的已归档简报。' : 'No archived briefs to display.')}
              </section>
              <section class="ab-col ab-col-pending">
                <div class="ab-col-head">
                  <h3 class="ab-card-title">${isZh ? '待外部取走便签' : 'Pending Outbox Notes'}</h3>
                  <span class="ab-col-meta">${escapeHtml(outbox.length)} ${isZh ? '条' : ''}</span>
                </div>
                <span class="ab-muted">${listHint}</span>
                ${renderRows(outbox, isZh ? '暂无可显示的待取便签。' : 'No pending notes to display.')}
              </section>
            </div>
          `;

          const setupHeroHtml = `
            <section class="ab-card ab-setup-hero">
              <div class="ab-card-head">
                <div class="ab-card-head-text">
                  <h3 class="ab-card-title">${isZh ? '本宠专属信箱（多宠防撞）' : 'Dedicated Mailbox (Multi-Companion Safe)'}</h3>
                </div>
              </div>
              ${dirCardInner}
            </section>
          `;

          const dirDrawerHtml = `
            <details class="ab-drawer" data-drawer="dir"${dirDrawerOpen ? ' open' : ''}>
              <summary class="ab-drawer-sum">
                <span class="ab-drawer-title">${isZh ? '专属信箱目录' : 'Dedicated Mailbox Folder'}</span>
                <span class="ab-drawer-meta">
                  <span class="ab-drawer-dirty" data-dirty-badge${dirDirty ? '' : ' hidden'}>${isZh ? '未保存草稿' : 'Unsaved draft'}</span>
                  <code class="ab-drawer-path" title="${escapeHtml(shortDir)}">${escapeHtml(shortDir)}</code>
                </span>
              </summary>
              <div class="ab-drawer-body">${dirCardInner}</div>
            </details>
          `;

          const promptDrawerHtml = `
            <details class="ab-drawer" data-drawer="prompt"${promptDrawerOpen ? ' open' : ''}>
              <summary class="ab-drawer-sum">
                <span class="ab-drawer-title">${isZh ? '一键复制接入指令' : 'Agent Setup Instructions'}</span>
                <span class="ab-drawer-meta">
                  <span class="ab-drawer-val">${escapeHtml(tab.id === 'generic' && !isZh ? 'Generic' : tab.label)}</span>
                </span>
              </summary>
              <div class="ab-drawer-body">${promptBlockInner}</div>
            </details>
          `;

          container.innerHTML = `
            <div class="ab-header">
              <div class="ab-title-wrap">
                <h2 class="ab-title">${isZh ? '工坊传书' : 'Agent Bridge'}</h2>
                <span class="ab-ver">v${escapeHtml(s.version)}</span>
                <span class="ab-bot-tag">${escapeHtml(s.botName || 'Coopanion')}</span>
              </div>
              <span class="ab-pill ab-pill-${badgeTone}">${escapeHtml(badgeText)}</span>
            </div>

            ${loadError ? `
              <div class="ab-banner ab-banner-err">
                ${escapeHtml(isZh ? `状态刷新失败：${loadError}` : `Refresh failed: ${loadError}`)}
              </div>
            ` : ''}

            ${s.stateDirtyBlocked ? `
              <div class="ab-banner ab-banner-err">
                ${escapeHtml(isZh
                  ? '今日额度无法核实。已暂停自动投递与归档，原件留在待收目录。请修复 agent-bridge-state.json，校验通过后将自动恢复。'
                  : 'Daily quota unverifiable. Automatic delivery and archiving are paused. Originals stay in the inbox. Repair agent-bridge-state.json to resume after validation.')}
                ${Number.isSafeInteger(s.lastKnownDailyCount) ? escapeHtml(isZh
                  ? `今日已确认投递 ${s.lastKnownDailyCount} 篇。`
                  : `Confirmed deliveries today: ${s.lastKnownDailyCount}.`) : ''}
              </div>
            ` : ''}

            ${s.dirState === 'conflict' ? `
              <div class="ab-banner ab-banner-err">
                <strong>${isZh ? '检测到多宠共用同一目录：' : 'Shared folder conflict detected: '}</strong>
                ${escapeHtml(isZh ? s.dirProblem : `Collection paused. ${s.conflictBot || 'Another companion'} is using this folder. Choose a dedicated folder.`)}
              </div>
            ` : s.dirState === 'error' ? `
              <div class="ab-banner ab-banner-err">
                ${escapeHtml(s.dirProblem || (isZh ? '目录不可用，请重新选择独立的 bridgeDir。' : 'Folder unavailable; choose a dedicated bridgeDir.'))}
              </div>
            ` : s.dirState !== 'online' ? `
              <div class="ab-banner ab-banner-info">
                ${escapeHtml((isZh && s.dirProblem) || (isZh ? '尚未绑定专属目录：先在下方选择或填写独立空目录（如 C:\\Demo\\pet-bridge），再复制接入指令。' : 'No folder bound yet: select or enter an empty dedicated folder below, then copy the agent instructions.'))}
              </div>
            ` : ''}

            ${isConfigured ? `
              ${statsHtml}
              ${gridHtml}
              <div class="ab-tools">
                ${dirDrawerHtml}
                ${promptDrawerHtml}
              </div>
            ` : `
              ${setupHeroHtml}
              <div class="ab-tools">
                ${promptDrawerHtml}
              </div>
              ${statsHtml}
              ${gridHtml}
            `}

            <div class="ab-tools ab-tools-secondary">
              <details class="ab-drawer" data-drawer="local"${localBoxOpen ? ' open' : ''}>
                <summary class="ab-drawer-sum">
                  <span class="ab-drawer-title">${isZh ? '本机一对一专箱（自愿开启）' : 'Optional local one-to-one mailbox'}</span>
                  <span class="ab-drawer-meta"><span class="ab-drawer-val">${isZh ? '与目录信箱独立' : 'Separate from folder mail'}</span></span>
                </summary>
                <div class="ab-drawer-body ab-register">
                  <p class="ab-muted">${isZh ? '目录信箱照常工作。专箱仅供两端本人在本机查看，面板不能读信。请用 Node.js 24+ 在本机分别运行以下命令，每端打开自己的一次性链接。' : 'Folder mail stays separate. This panel cannot read private letters. With Node.js 24+, run the following command once per endpoint and open each private link locally.'}</p>
                  <code class="ab-inline-code">npx --package=coopani-world-agent-bridge@0.2.0 coopani-mail</code>
                  <p class="ab-muted">${isZh ? '分别选择桌宠端、本地对端。各自生成并保存密钥。这里仅填写两端的公开地址，请勿粘贴密钥或一次性链接。' : 'Choose Desktop and Local peer separately. Save each key in private. Enter public addresses only. Never paste keys or links here.'}</p>
                  <label class="ab-reg-lbl">${isZh ? '桌宠端公开地址' : 'Desktop public address'}<input class="ab-input" autocomplete="off" spellcheck="false" data-role="desk" placeholder="desk:…" maxlength="37" value="${escapeHtml(addresses.desk)}"></label>
                  <label class="ab-reg-lbl">${isZh ? '本地对端公开地址' : 'Local peer public address'}<input class="ab-input" autocomplete="off" spellcheck="false" data-role="bot" placeholder="bot:…" maxlength="36" value="${escapeHtml(addresses.bot)}"></label>
                  <button class="ab-btn" type="button" data-action="register-box" ${registering ? 'disabled' : ''}>${isZh ? '登记两个公开地址，生成专箱号' : 'Register addresses and get mailbox ID'}</button>
                  <div role="status" class="ab-muted">${escapeHtml(registration)}</div>
                  <p class="ab-muted">${isZh ? '把专箱号分别填回两个本机页面。核对地址后，一端发起配对，另一端刷新并在五分钟内输入短码。收发、临时参考与解绑都在本机页面完成。不会自动连接编程助手。' : 'Enter the ID in both local pages. Check addresses, invite on one side, then refresh and enter the code on the other within five minutes. Send, read and unpair there. No automatic agent connection.'}</p>
                </div>
              </details>

              <details class="ab-details"${detailsOpen ? ' open' : ''}>
                <summary>${isZh ? '扩展名旁边那两盏灯怎么看？' : 'Status Lamps Guide'}</summary>
                <div class="ab-details-body">
                  <ul class="ab-lamp-guide">
                    <li><strong>${isZh ? '绿灯' : 'Green'}</strong>：${isZh ? '第一盏表示信箱目录可用，第二盏表示轮询正常。' : 'The first lamp shows folder availability. The second shows poller status.'}</li>
                    <li><strong>${isZh ? '灰灯' : 'Gray'}</strong>：${isZh ? '尚未填写 bridgeDir 或未启用，属于正常待命。' : 'Unconfigured or idle; no action needed unless you want to enable it.'}</li>
                    <li><strong>${isZh ? '红灯' : 'Red'}</strong>：${isZh ? '第一盏提示目录异常或占用冲突。第二盏提示轮询异常或收信暂停。' : 'The first lamp flags folder errors or conflicts. The second flags a stalled poller or paused collection.'}</li>
                  </ul>
                  <p class="ab-muted">${isZh
                    ? '收信节奏：目录可用且状态校验通过时，扩展每 2 秒轮询一次 from-agent/inbox/，文件写入稳定约 1.2 秒后自动投递给桌宠并在送达后移入「已归档」（面板仅计数量，不展开待收正文）。'
                    : 'Inbox timing: when the folder and state are ready, the extension polls from-agent/inbox/ every 2s and delivers files after ~1.2s of write stability before moving them to Archived (count only; pending letters are not listed).'}</p>
                  <p class="ab-muted">${isZh
                    ? '状态文件异常时，暂停自动投递与归档，原件留在待收目录。恢复正常后，若今日额度已满，新简报将直接归档。'
                    : 'Invalid state pauses delivery and archiving. Originals stay in the inbox. After recovery, new briefs go directly to the archive if the daily quota is full.'}</p>
                </div>
              </details>
            </div>

            <footer class="ab-fb-band">
              <div class="ab-fb-top">
                <span class="ab-muted">${isZh ? '问题反馈与交流：纯本地传书，不读仓库、终端或工作区记忆。' : 'Feedback & community: local folder exchange only; never reads repos or workspace memory.'}</span>
                <div class="ab-fb-actions">
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-diag">${isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics'}</button>
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-suggest">${isZh ? '复制建议模板' : 'Copy Suggestion'}</button>
                </div>
              </div>
              <div class="ab-fb-channels">
                <div class="ab-fb-ch">
                  <span class="ab-muted">${isZh ? 'QQ 群：' : 'QQ Group: '}<code class="ab-inline-code">${QQ_GROUP}</code></span>
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-qq">${isZh ? '复制群号' : 'Copy QQ'}</button>
                </div>
                <div class="ab-fb-ch">
                  <span class="ab-muted">${isZh ? '反馈邮箱：' : 'Feedback Email: '}<code class="ab-inline-code">${FEEDBACK_EMAIL}</code></span>
                  <button type="button" class="ab-btn ab-btn-ghost ab-btn-xs" data-action="copy-email">${isZh ? '复制邮箱' : 'Copy Email'}</button>
                </div>
              </div>
            </footer>
          `;

          // Restore focus, selection and scroll after re-render
          if (savedRole) {
            const el2 = container.querySelector(`[data-role="${savedRole}"]`);
            if (el2 && !el2.disabled) {
              el2.focus?.({ preventScroll: true });
              if (savedSelStart !== null && savedSelEnd !== null && typeof el2.setSelectionRange === 'function') {
                try { el2.setSelectionRange(savedSelStart, savedSelEnd); } catch {}
              }
            }
          } else if (savedTab) {
            container.querySelector(`[data-tab="${savedTab}"]`)?.focus?.({ preventScroll: true });
          } else if (savedAction) {
            container.querySelector(`[data-action="${savedAction}"]`)?.focus?.({ preventScroll: true });
          }
          if (doc.defaultView && Math.abs((doc.defaultView.scrollY || 0) - savedScrollY) > 2) {
            doc.defaultView.scrollTo(0, savedScrollY);
          }
        }

        function isEditingDirInput() {
          const activeEl = doc.activeElement;
          return Boolean(activeEl && activeEl.getAttribute && ['dir-input', 'desk', 'bot'].includes(activeEl.getAttribute('data-role')));
        }

        function checkedSnapshot(value) {
          if (!isRecord(value)) throw new Error(isZh ? '状态数据无效，稍后将重试。' : 'Invalid status data. Retrying shortly.');
          return value;
        }

        async function refresh() {
          if (refreshing || isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
          const seq = ++refreshSeq;
          refreshing = true;
          try {
            const next = await ctx.invoke('snapshot', []);
            if (seq !== refreshSeq || isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
            checkedSnapshot(next);
            const nextJson = JSON.stringify(next);
            if (nextJson === lastSnapJson && loadError === '') return;
            snapshot = next;
            lastSnapJson = nextJson;
            loadError = '';
          } catch (err) {
            if (seq !== refreshSeq || isAborted() || pickingDir || savingDir || isEditingDirInput()) return;
            const msg = err instanceof Error ? err.message : String(err);
            if (msg === loadError) return;
            loadError = msg;
          } finally {
            if (seq === refreshSeq) refreshing = false;
          }
          render();
        }

        async function applyBridgeDir(nextDir) {
          if (isAborted() || savingDir) return;
          ++refreshSeq;
          refreshing = false;
          savingDir = true;
          dirFeedback = null;
          render();
          try {
            const res = await ctx.invoke('setBridgeDir', [nextDir]);
            if (isAborted()) return;
            if (res && res.ok) {
              snapshot = checkedSnapshot(res.snapshot);
              lastSnapJson = JSON.stringify(snapshot);
              draftDir = res.bridgeDir || snapshot.bridgeDir || nextDir;
              dirDirty = false;
              loadError = '';
              if (res.unchanged) {
                dirFeedback = {
                  tone: 'info',
                  msg: isZh
                    ? `当前已经在用这个目录（${draftDir}）。`
                    : `Already using this folder (${draftDir}).`,
                };
              } else {
                const prevSuffix = res.previousDir
                  ? (isZh ? `（原目录 ${res.previousDir} 仍保留在硬盘上，未被删除）` : ` (previous folder ${res.previousDir} remains on disk)`)
                  : '';
                dirFeedback = {
                  tone: 'ok',
                  msg: isZh
                    ? `已切换至新目录：${draftDir}${prevSuffix}`
                    : `Switched to dedicated folder: ${draftDir}${prevSuffix}`,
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
            const badge = container.querySelector('[data-dirty-badge]');
            if (badge) badge.hidden = false;
          }
        }, { signal: ctx.signal });

        container.addEventListener('toggle', (ev) => {
          const elT = ev.target;
          if (!elT || !elT.classList) return;
          if (elT.classList.contains('ab-details')) detailsOpen = Boolean(elT.open);
          const dk = elT.getAttribute?.('data-drawer');
          if (dk === 'dir') dirDrawerOpen = Boolean(elT.open);
          if (dk === 'prompt') promptDrawerOpen = Boolean(elT.open);
          if (dk === 'local') localBoxOpen = Boolean(elT.open);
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
              flashButton(target, 'copy-suggest', isZh ? '已复制 ✓' : 'Copied ✓', isZh ? '复制建议模板' : 'Copy Suggestion');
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
