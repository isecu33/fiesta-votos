// Emulador mínimo de Supabase (PostgREST rpc) sobre PGlite. Uso: node fake-supabase.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const IDENT = /^[a-z_]+$/;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'apikey, content-type, authorization, prefer, x-client-info',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '600',
};
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html; charset=utf-8' };

function send(res, status, body, headers = {}) {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(status, { ...CORS, ...(isStr ? {} : { 'Content-Type': 'application/json' }), ...headers });
  res.end(body === undefined ? undefined : isStr ? body : JSON.stringify(body));
}

export async function startFakeSupabase({ port = 0, host = '0.0.0.0', pin = 'test-pin-123' } = {}) {
  const db = new PGlite();
  await db.exec('create role anon nologin; create role authenticated nologin;');
  const schema = fs.readFileSync(path.join(root, 'schema.sql'), 'utf8').replaceAll("'CAMBIA-ESTE-PIN'", `'${pin.replaceAll("'", "''")}'`);
  await db.exec(schema);
  // PostgREST: el rol de la API necesita USAGE en el esquema public
  await db.exec('grant usage on schema public to anon, authenticated;');

  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const asAnon = (fn) => serial(() => db.transaction(async (tx) => { await tx.exec('set local role anon'); return fn(tx); }));

  async function rpc(fn, args) {
    if (!IDENT.test(fn)) throw Object.assign(new Error('bad function name'), { status: 404 });
    const keys = Object.keys(args);
    if (!keys.every((k) => IDENT.test(k))) throw Object.assign(new Error('bad arg name'), { status: 400 });
    const vals = keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
    const sql = `select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
    const r = await asAnon((tx) => tx.query(sql, vals));
    const v = r.rows[0]?.r;
    return v === '' || v === undefined ? null : v;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'OPTIONS') return send(res, 204, undefined);
      const m = url.pathname.match(/^\/rest\/v1\/rpc\/([^/]+)$/);
      if (req.method === 'POST' && m) {
        const chunks = []; for await (const c of req) chunks.push(c);
        let args = {};
        try { args = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return send(res, 400, { message: 'JSON inválido' }); }
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return send(res, 400, { message: 'JSON inválido' });
        try {
          const v = await rpc(m[1], args);
          return v === null ? send(res, 200, 'null', { 'Content-Type': 'application/json' }) : send(res, 200, v);
        } catch (e) {
          if (e.status) return send(res, e.status, { message: e.message });
          return send(res, 400, { message: e.message, code: e.code });
        }
      }
      const t = url.pathname.match(/^\/rest\/v1\/([^/]+)$/);
      if (req.method === 'GET' && t) {
        if (!IDENT.test(t[1])) return send(res, 404, { message: 'not found' });
        try {
          const r = await asAnon((tx) => tx.query(`select * from public.${t[1]}`));
          return send(res, 200, r.rows);
        } catch (e) {
          const denied = e.code === '42501';
          return send(res, denied ? 401 : 404, { message: e.message, code: e.code });
        }
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const origin = `http://${req.headers.host}`;
        const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8')
          .replace(/const SUPABASE_URL = '[^']*';/, `const SUPABASE_URL = '${origin}';`)
          .replace(/const SUPABASE_KEY = '[^']*';/, "const SUPABASE_KEY = 'sb_publishable_test';");
        return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/deco/')) {
        const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
        if (!file.startsWith(path.join(root, 'deco') + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { message: 'not found' });
        return send(res, 200, fs.readFileSync(file), { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      }
      send(res, 404, { message: 'not found' });
    } catch (e) {
      send(res, 500, { message: String(e.message || e) });
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    db,
    close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await queue.catch(() => {}); await db.close(); },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pin = process.env.PIN || 'test-pin-123';
  const s = await startFakeSupabase({ port: Number(process.env.PORT) || 54321, pin });
  console.log(`Fake Supabase en ${s.url}  (web: ${s.url}/)  PIN: ${pin}`);
}
