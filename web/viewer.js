import client from './letter.js';

const get = id => document.getElementById(id);
const controller = new AbortController();
const { signal } = controller;
let proof = location.hash.slice(1);
history.replaceState(null, '', '/');

async function post(path, data = {}) {
  if (!proof) throw new Error();
  const res = await fetch(path, {
    method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Mail-View': proof },
    body: JSON.stringify(data), keepalive: path === '/end',
  });
  if (!res.ok || signal.aborted) throw new Error();
  return res.json();
}

function finish() {
  if (signal.aborted) return;
  void post('/end').catch(() => {});
  proof = '';
  controller.abort();
  document.body.textContent = '专箱已关闭。请重新运行本机工具获取新链接。';
}

async function start() {
  const { session, expires } = await post('/start');
  proof = session;
  setTimeout(finish, Math.max(0, expires - Date.now()));
  window.addEventListener('pagehide', finish, { signal });
  get('end').disabled = false;
  get('end').onclick = finish;
  const key = get('key');
  const role = get('role');
  const notice = get('notice');
  const setup = get('setup');
  setup.hidden = false;
  notice.textContent = '仅本次有效，本页将在 ' + new Date(expires).toLocaleTimeString() + ' 关闭。';
  function conceal() {
    key.type = 'password';
    get('reveal').textContent = '查看密钥';
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && setup.isConnected) conceal(); }, { signal });
  role.onchange = () => {
    key.value = '';
    get('address').hidden = true;
    conceal();
  };
  get('reveal').onclick = () => {
    if (key.type === 'text') return conceal();
    key.type = 'text';
    key.select();
    get('reveal').textContent = '隐藏密钥';
  };
  get('make').onclick = async () => {
    if (key.value) {
      notice.textContent = '已有密钥，请先妥善保存。如需新建，请先清空密钥输入框。';
      return;
    }
    const selected = role.value;
    get('make').disabled = true;
    try {
      const result = await post('/address', { role: selected });
      if (!setup.isConnected || selected !== role.value || key.value) return;
      key.value = result.key;
      get('public').textContent = result.address;
      get('address').hidden = false;
      notice.textContent = '请先查看并保存个人密钥，再登记公开地址。';
    } catch { finish(); }
    finally { if (setup.isConnected) get('make').disabled = false; }
  };
  get('enter').onclick = async () => {
    get('enter').disabled = true;
    const box = get('box').value.trim();
    try {
      await post('/enter', { box, role: role.value, key: key.value.trim() });
    } catch {
      if (setup.isConnected) {
        get('enter').disabled = false;
        notice.textContent = '无法验证，请核对本端、专箱号与密钥，或重新运行工具。';
      }
      return;
    }
    key.value = '';
    setup.remove();
    notice.textContent = '专箱 ' + box + ' · 请核对对端地址。切换页面会收起信件，返回后请点刷新。';
    await client.panels.direct.mount({
      root: get('letter'), signal,
      invoke(method, [data]) {
        if (method !== 'mail') throw new Error();
        return post('/mail', data);
      },
      interval(fn, ms) {
        const id = setInterval(fn, ms);
        signal.addEventListener('abort', () => clearInterval(id), { once: true });
      },
    });
  };
}

start().catch(finish);
