import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { publicAddress } from './addresses.mjs';
import { unlock } from './direct.mjs';

const random = () => randomBytes(32).toString('hex');
const assets = new Map([
  ['/', ['text/html', 'viewer.html']],
  ['/viewer.js', ['text/javascript', 'viewer.js']],
  ['/letter.js', ['text/javascript', 'letter.js']],
  ['/style.css', ['text/css', 'panel-0.2.1.css']],
]);

// One process serves one private page for at most 15 minutes. No sessions in cookies or URLs.
export async function startViewer() {
  let launch = random();
  let session, mail;
  let closed = false;
  const expires = Date.now() + 15 * 60_000;
  const active = () => !closed && Date.now() < expires;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
  const timer = setTimeout(close, expires - Date.now()).unref();
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const respond = (code, data, type = 'application/json') => {
      res.writeHead(code, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    const fail = () => respond(403, { error: '无法确认本次身份、配对或操作。' });
    try {
      if (!active() || req.headers.host !== host || req.socket.remoteAddress !== '127.0.0.1') return fail();
      const asset = assets.get(req.url);
      if (req.method === 'GET' && asset) {
        return respond(200, readFileSync(new URL('../web/' + asset[1], import.meta.url)), asset[0]);
      }
      const proof = req.headers['x-mail-view'];
      if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json'
          || !proof || !Number.isInteger(Number(req.headers['content-length'])) || Number(req.headers['content-length']) > 65536) return fail();
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      if (!active()) return fail();
      const data = JSON.parse(body);
      if (req.url === '/start' && proof === launch) {
        launch = undefined;
        session = random();
        return respond(200, { session, expires });
      }
      if (!session || proof !== session) return fail();
      if (req.url === '/end') {
        session = mail = undefined;
        res.once('finish', close);
        return respond(200, {});
      }
      if (req.url === '/address' && !mail && Object.keys(data).join() === 'role') {
        const key = random();
        return respond(200, { key, address: publicAddress(data.role, key) });
      }
      if (req.url === '/enter' && !mail && Object.keys(data).sort().join() === 'box,key,role') {
        mail = unlock(data, active);
        return respond(200, {});
      }
      if (req.url === '/mail' && mail) return respond(200, mail(data));
      return fail();
    } catch {
      return fail();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  return { url: origin + '/#' + launch, close };
}
