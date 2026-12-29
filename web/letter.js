// Private viewer only. Never mounted in the shared World panel.
export default { panels: { direct: { mount } } };

async function mount(ctx) {
  const doc = ctx.root.ownerDocument;
  const node = (tag, value = '', cls = '') => {
    const el = doc.createElement(tag);
    el.className = cls;
    el.textContent = value;
    return el;
  };
  const pane = node('section', '', 'ab-root');
  ctx.root.replaceChildren(pane);
  const clear = () => pane.replaceChildren();
  const say = text => pane.append(node('p', text, 'ab-muted'));
  const input = (label, max, tag = 'input') => {
    const box = node(tag, '', 'ab-input');
    box.maxLength = max;
    box.setAttribute('aria-label', label);
    box.placeholder = label;
    box.autocomplete = 'off';
    box.spellcheck = false;
    pane.append(box);
    return box;
  };
  const button = (label, fn) => {
    const b = node('button', label, 'ab-btn');
    b.type = 'button';
    b.addEventListener('click', fn);
    pane.append(b);
  };

  const rpc = request => ctx.invoke('mail', [request]);
  let epoch = 0, watching, checking, channel;
  function forget() {
    ++epoch;
    watching = checking = undefined;
    channel?.close();
    channel = undefined;
    clear();
    if (!ctx.signal.aborted) {
      say('已收起专箱。可刷新核对配对和回执。若已解绑或链接过期，请退出后重新运行工具。');
      button('刷新', () => show());
    }
  }
  ctx.signal.addEventListener('abort', forget, { once: true });
  doc.addEventListener?.('visibilitychange', () => { if (doc.hidden) forget(); }, { signal: ctx.signal });
  doc.defaultView?.addEventListener('pagehide', forget, { signal: ctx.signal });
  // Check metadata only, including while the final permission reply of a previous request is in flight.
  ctx.interval(async () => {
    const expected = watching;
    if (!expected || ctx.signal.aborted) return;
    if (checking === expected) return forget(); // A stalled check must not leave the letter on screen.
    checking = expected;
    try {
      const status = await rpc({ action: 'status' });
      if (expected === watching && Object.keys(expected).some(k => status[k] !== expected[k])) forget();
    } catch {
      if (expected === watching) forget();
    } finally {
      if (checking === expected) checking = undefined;
    }
  }, 500);
  async function show(request) {
    if (ctx.signal.aborted || doc.hidden) return;
    const mine = ++epoch;
    clear();
    try {
      const result = request ? await rpc(request) : null;
      if (mine !== epoch) return;
      if (result?.state === 'revoked') {
        channel?.postMessage('revoked');
        forget();
        say('已解除配对。再次配对请重新运行工具。');
        return;
      }
      const { self, peer, pairId, state, incoming } = await rpc({ action: 'status' });
      if (mine !== epoch) return;
      if (request?.pairId && request.pairId !== pairId) throw new Error();
      if (['open', 'reference', 'outbox', 'receive'].includes(request?.action) && state !== 'paired') throw new Error();
      channel?.close();
      channel = undefined;
      watching = state === 'paired' || state === 'pending' ? { self, peer, pairId, state } : undefined;
      if (watching && doc.defaultView?.BroadcastChannel) {
        const active = watching;
        channel = new doc.defaultView.BroadcastChannel('direct-mail-' + pairId);
        channel.onmessage = e => { if (e.data === 'revoked' && active === watching) forget(); };
      }
      pane.append(node('h2', '一对一专箱', 'ab-title'));
      say(self + ' ↔ ' + peer + ' · 只在此处查看，不自动分享或记住。');
      const go = (action, args = {}) => show({ action, pairId, ...args });
      if (state === 'pending') {
        if (incoming) {
          const code = input('对方提供的配对码', 8);
          button('确认配对', () => go('confirm', { to: peer, code: code.value.trim() }));
        } else {
          say(result?.pairId === pairId && result.code ? '配对码 ' + result.code + ' · 五分钟有效' : '等待对方确认');
        }
        button('取消邀请', () => go('unbind'));
      } else if (state !== 'paired') {
        say(state === 'expired' ? '配对码已过期' : state === 'revoked' ? '已解除配对' : '尚未配对');
        button('向 ' + peer + ' 发起配对', () => show({ action: 'invite', to: peer }));
      } else if (request?.action === 'open') {
        say('外部来信 · 信件内容仅供阅读');
        pane.append(node('h3', result.title, 'ab-card-title'), node('pre', result.body, 'ab-pre'));
        const text = input('输入要临时参考的原句', 300);
        button('仅在本页参考', () => go('reference', { id: request.id, text: text.value }));
        button('合上', () => show());
      } else {
        if (request?.action === 'reference') say('临时参考 · ' + result.text);
        if (request?.action === 'send') say('已放入专箱，等待对方收取。');
        if (request?.action === 'receive') {
          say('新收妥 ' + result.received + ' 封。拆开和采纳由你决定。');
          for (const { id, state: progress } of result.items) {
            const args = { id };
            say((progress === 'opened' ? '已拆开 · ' : '未拆开 · ') + id);
            button('拆开', () => go('open', args));
            button('不收', () => go('decline', args));
          }
          button('稍后再看', () => show());
        }
        if (request?.action === 'outbox') {
          if (!result.items.length) say('还没有寄信。');
          for (const item of result.items) say((item.state === 'queued' ? '待取 · ' : '已收妥 · ') + item.id);
        }
        button('主动收信', () => go('receive'));
        button('查看寄信回执', () => go('outbox'));
        const title = input('标题', 120);
        const body = input('正文', 8000, 'textarea');
        const id = crypto.randomUUID();
        button('只寄给 ' + peer, () => {
          if (!title.value.trim() || !body.value.trim()) return say('请填写标题和正文。');
          return go('send', { id, to: peer, title: title.value, body: body.value });
        });
        button('解除配对', () => {
          clear();
          say('解除后停止所有待取件和重试，专箱内的内容将不可再读。已复制的内容无法追回。');
          button('确认解除', () => go('unbind'));
          button('返回', () => show());
        });
      }
      button('刷新', () => show());
    } catch {
      if (mine === epoch) forget();
    }
  }
  if (doc.hidden) forget();
  else await show();
}
