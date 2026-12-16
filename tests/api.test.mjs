import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeSupabase } from './fake-supabase.mjs';

const PIN = 'test-pin-123';
let S;
const call = async (fn, args = {}) => {
  const r = await fetch(`${S.url}/rpc-unused`.replace('/rpc-unused', `/rest/v1/rpc/${fn}`), {
    method: 'POST', headers: { apikey: 'x', 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const text = await r.text();
  let body; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body, ok: r.ok };
};
const ok = async (fn, args) => { const r = await call(fn, args); assert.ok(r.ok, `${fn} falló: ${JSON.stringify(r.body)}`); return r.body; };
const fails = async (fn, args, code) => {
  const r = await call(fn, args);
  assert.equal(r.status, 400, `${fn} debía fallar`);
  if (code) assert.match(r.body.message, new RegExp(code));
};
const join = (name) => ok('join_party', { p_name: name });
const vote = (a, b, cat, score) => call('cast_vote', { p_token: a.token, p_target: b.id, p_category: cat, p_score: score });

before(async () => { S = await startFakeSupabase({ port: 0, host: '127.0.0.1', pin: PIN }); });
after(async () => { await S.close(); });

test('join_party', async () => {
  const a = await join('  Ana ');
  assert.equal(a.name, 'Ana');
  assert.ok(a.id && a.token);
  await fails('join_party', { p_name: 'ANA' }, 'NOMBRE_OCUPADO');
  await fails('join_party', { p_name: ' ana  ' }, 'NOMBRE_OCUPADO');
  await fails('join_party', { p_name: '' }, 'NOMBRE_INVALIDO');
  await fails('join_party', { p_name: '   ' }, 'NOMBRE_INVALIDO');
  await fails('join_party', { p_name: 'x'.repeat(31) }, 'NOMBRE_INVALIDO');
  await fails('join_party', { p_name: null }, 'NOMBRE_INVALIDO');
  await join('x'.repeat(30));
});

test('whoami y list_participants', async () => {
  const b = await join('Beto');
  assert.deepEqual(await ok('whoami', { p_token: b.token }), { id: b.id, name: 'Beto' });
  assert.equal(await ok('whoami', { p_token: '00000000-0000-0000-0000-000000000000' }), null);
  const list = await ok('list_participants');
  assert.ok(list.some((p) => p.id === b.id));
  for (const p of list) assert.deepEqual(Object.keys(p).sort(), ['id', 'name']);
  assert.ok(!JSON.stringify(list).includes(b.token));
});

test('cast_vote y my_votes', async () => {
  const a = await join('Carla'), b = await join('Dani'), c = await join('Eva');
  assert.equal((await vote(a, b, 'postre', 7)).status, 200);
  assert.equal((await vote(a, b, 'postre', 9)).status, 200); // upsert
  await vote(a, c, 'disfraz', 4);
  await vote(b, a, 'disfraz', 10);
  const mine = await ok('my_votes', { p_token: a.token });
  assert.equal(mine.length, 2);
  assert.equal(mine.find((v) => v.target_id === b.id && v.category === 'postre').score, 9);
  for (const v of mine) assert.deepEqual(Object.keys(v).sort(), ['category', 'score', 'target_id']);
  assert.equal((await ok('my_votes', { p_token: b.token })).length, 1);
  assert.deepEqual(await ok('my_votes', { p_token: '00000000-0000-0000-0000-000000000000' }), []);

  assert.equal((await vote(a, a, 'postre', 5)).status, 400);
  assert.equal((await vote(a, b, 'postre', 0)).status, 400);
  assert.equal((await vote(a, b, 'postre', 11)).status, 400);
  assert.equal((await vote(a, b, 'otra', 5)).status, 400);
  const unk = await call('cast_vote', { p_token: '00000000-0000-0000-0000-000000000000', p_target: b.id, p_category: 'postre', p_score: 5 });
  assert.equal(unk.status, 400); assert.match(unk.body.message, /PARTICIPANTE_DESCONOCIDO/);
});

test('party_status y party_results antes de revelar', async () => {
  const st = await ok('party_status');
  const list = await ok('list_participants');
  assert.equal(Number(st.participants), list.length);
  assert.equal(st.revealed, false);
  assert.equal(await ok('party_results'), null);
});

test('anonimato: tablas denegadas y sin fugas', async () => {
  for (const t of ['votes', 'participants', 'settings']) {
    const r = await fetch(`${S.url}/rest/v1/${t}`, { headers: { apikey: 'x' } });
    assert.ok([401, 403].includes(r.status), `${t} -> ${r.status}`);
    assert.ok((await r.json()).message);
  }
  const a = await join('Fede'), b = await join('Gus');
  await vote(a, b, 'postre', 6);
  const dump = JSON.stringify([await ok('party_status'), await ok('list_participants'), await ok('my_votes', { p_token: b.token })]);
  assert.ok(!dump.includes('voter_id'));
  assert.ok(!dump.includes(a.token));
});

test('reveal_party, cierre y reset', async () => {
  await ok('reset_party', { p_pin: PIN });
  const [a, b, c] = [await join('A1'), await join('B2'), await join('C3')];
  await vote(a, c, 'postre', 8); await vote(b, c, 'postre', 5);
  await vote(a, c, 'disfraz', 10); await vote(a, b, 'presentacion', 3);

  await fails('reveal_party', { p_pin: 'malo' }, 'PIN_INCORRECTO');
  assert.equal((await ok('party_status')).revealed, false);
  const res = await ok('reveal_party', { p_pin: PIN });
  const byName = Object.fromEntries(res.map((r) => [r.name, r.scores]));
  assert.equal(Number(byName.C3.postre.avg), 6.5); assert.equal(Number(byName.C3.postre.n), 2);
  assert.equal(Number(byName.C3.disfraz.avg), 10); assert.equal(Number(byName.C3.disfraz.n), 1);
  assert.equal(Number(byName.C3.presentacion.n), 0); assert.equal(byName.C3.presentacion.avg, null);
  assert.equal(Number(byName.B2.presentacion.avg), 3);
  assert.deepEqual(await ok('party_results'), res);
  assert.ok(!JSON.stringify(res).includes('voter_id'));
  assert.equal((await ok('party_status')).revealed, true);

  const v = await vote(a, b, 'postre', 5);
  assert.equal(v.status, 400); assert.match(v.body.message, /VOTACION_CERRADA/);
  await fails('join_party', { p_name: 'Tarde' }, 'VOTACION_CERRADA');

  await fails('reset_party', { p_pin: 'malo' }, 'PIN_INCORRECTO');
  assert.equal((await ok('party_status')).revealed, true);
  await ok('reset_party', { p_pin: PIN });
  assert.deepEqual(await ok('party_status'), { participants: 0, votes: 0, revealed: false });
  assert.deepEqual(await ok('list_participants'), []);
  assert.equal(await ok('party_results'), null);
  assert.equal(await ok('whoami', { p_token: a.token }), null);
  await join('A1'); // se puede volver a usar el nombre
});

test('CORS preflight y web servida', async () => {
  const o = await fetch(`${S.url}/rest/v1/rpc/join_party`, { method: 'OPTIONS', headers: { Origin: 'http://x', 'Access-Control-Request-Headers': 'apikey,content-type' } });
  assert.equal(o.status, 204);
  assert.match(o.headers.get('access-control-allow-headers'), /apikey/);
  const html = await (await fetch(`${S.url}/`)).text();
  assert.ok(html.includes(`const SUPABASE_URL = '${S.url}';`));
  assert.ok(html.includes("'sb_publishable_test'"));
});
