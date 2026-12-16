// E2E: varios contextos de Playwright = varias personas, contra el Supabase falso.
// Ejecutar: npm run test:e2e   (desde tests/)
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';
import { startFakeSupabase } from './fake-supabase.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(here, 'screenshots');
const PIN = 'pin-e2e-123';
const CATS = [['presentacion', 'Presentación'], ['postre', 'Postre'], ['disfraz', 'Disfraz']];
const POLL = 15_000; // margen sobre el polling de 3-5 s
const WAIT = { timeout: POLL };

let browser;
const errors = []; // errores de consola / pageerror de todas las páginas
const contexts = [];

async function launch() {
  try { return await chromium.launch({ headless: true }); } catch (e) {
    const base = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
    const dirs = fs.existsSync(base) ? fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
    for (const d of dirs) {
      const exe = path.join(base, d, 'chrome-win', 'chrome.exe');
      if (fs.existsSync(exe)) { try { return await chromium.launch({ headless: true, executablePath: exe }); } catch { /* siguiente */ } }
    }
    throw e;
  }
}

function track(page, label) {
  page.on('pageerror', (e) => errors.push(`[${label}] pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location().url || '';
    if (/\/deco\/[^/]+\.png/.test(url) || /\/favicon\.ico$/.test(url)) return; // opcionales
    if (/\/rpc\/(join_party|reveal_party)$/.test(url) && /400/.test(m.text())) return; // errores provocados a propósito (nombre ocupado, PIN malo)
    errors.push(`[${label}] console.error: ${m.text()} (${url})`);
  });
  return page;
}

async function newPage(label, opts = {}) {
  const ctx = await browser.newContext(opts);
  contexts.push(ctx);
  return track(await ctx.newPage(), label);
}

const mobileOpts = { ...devices['iPhone 13'], deviceScaleFactor: 2 };
const screenOpts = { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 };

async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

async function api(base, fn, args = {}) {
  const r = await fetch(`${base}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: 'x' }, body: JSON.stringify(args) });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const status = (base) => api(base, 'party_status');

async function until(fn, msg, timeout = POLL) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 150)); }
  assert.fail(`timeout: ${msg} (${last instanceof Error ? last.message : last})`);
}

async function join(page, base, name) {
  await page.goto(base + '/');
  await page.getByPlaceholder('Tu nombre').fill(name);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.getByRole('heading', { name: `Hola, ${name}` }).waitFor(WAIT);
}

const card = (page, name) => page.locator('.card', { has: page.locator('h2', { hasText: new RegExp(`^${name}$`) }) });
const tab = (page, label) => page.locator('.tab', { hasText: label });
const scoreBtn = (page, name, n) => card(page, name).locator('.score', { hasText: new RegExp(`^${n}$`) });

async function vote(page, name, catLabel, n) {
  await tab(page, catLabel).click();
  await scoreBtn(page, name, n).click();
  await scoreBtn(page, name, n).and(page.locator('[aria-pressed="true"]')).waitFor(WAIT);
}

async function readRows(page) {
  return page.$$eval('.row', (rows) => rows.map((r) => ({
    pos: r.querySelector('.pos').textContent.trim(),
    name: r.children[1].textContent.trim(),
    pts: r.querySelector('.pts').firstChild.textContent.trim(),
    first: r.classList.contains('first'),
  })));
}

// ── Cálculo esperado (misma regla que la app: media a 2 decimales, desc, empate por nombre) ──
const fmt = (n) => Number(n).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function expectedRanking(people, votes, catId) {
  const val = (p) => {
    const get = (cat) => { const s = votes.filter((v) => v.target === p && v.cat === cat).map((v) => v.score); return s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length * 100) / 100 : 0; };
    return catId ? get(catId) : Math.round(CATS.reduce((a, [c]) => a + get(c), 0) * 100) / 100;
  };
  const sorted = people.map((name) => ({ name, value: val(name) })).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name, 'es'));
  return sorted.reduce((acc, r, i) => { const rank = i > 0 && acc[i - 1].value === r.value ? acc[i - 1].rank : i + 1; return [...acc, { ...r, rank }]; }, []);
}

async function closeContexts() { while (contexts.length) await contexts.pop().close().catch(() => {}); }
before(async () => { browser = await launch(); });
after(async () => { await closeContexts(); await browser?.close(); });

describe('flujo completo contra el Supabase falso', { concurrency: false }, () => {
  let srv; let base; let screenPage; let ana; let bea; let carlos; let dani;
  const votes = []; // { voter, target, cat, score } finales
  const setVote = (voter, target, cat, score) => {
    const i = votes.findIndex((v) => v.voter === voter && v.target === target && v.cat === cat);
    if (i >= 0) votes.splice(i, 1);
    votes.push({ voter, target, cat, score });
  };

  before(async () => { srv = await startFakeSupabase({ port: 0, host: '127.0.0.1', pin: PIN }); base = srv.url; });
  after(async () => { await closeContexts(); await srv.close(); });

  test('1. pantalla + 3 móviles entran, votan y persisten', async () => {
    screenPage = await newPage('pantalla', screenOpts);
    await screenPage.goto(base + '/#pantalla');
    await screenPage.locator('.stat', { hasText: 'personas' }).locator('b').waitFor(WAIT);
    await shot(screenPage, '01-pantalla-lobby-vacio');

    ana = await newPage('ana', mobileOpts);
    bea = await newPage('bea', mobileOpts);
    carlos = await newPage('carlos', mobileOpts);

    await join(ana, base, 'Ana');
    // nombre repetido (normalizado) en otro móvil
    await bea.goto(base + '/');
    await bea.getByPlaceholder('Tu nombre').fill('ana ');
    await bea.getByRole('button', { name: 'Entrar' }).click();
    await bea.getByText('Ese nombre ya está cogido').waitFor(WAIT);
    await join(bea, base, 'Bea');
    await join(carlos, base, 'Carlos');

    // pantalla: 3 personas y chips
    await screenPage.locator('.stat', { hasText: 'personas' }).locator('b').and(screenPage.getByText('3', { exact: true })).waitFor(WAIT);
    const chips = await until(async () => { const c = await screenPage.locator('.chip').allTextContents(); return c.length === 3 && c; }, 'chips');
    assert.deepEqual([...chips].sort(), ['Ana', 'Bea', 'Carlos']);

    // cada móvil ve 2 tarjetas, no la suya
    for (const [page, me, otros] of [[ana, 'Ana', ['Bea', 'Carlos']], [bea, 'Bea', ['Ana', 'Carlos']], [carlos, 'Carlos', ['Ana', 'Bea']]]) {
      await until(async () => (await page.locator('.card h2').allTextContents()).length === 2, `2 tarjetas de ${me}`);
      const names = (await page.locator('.card h2').allTextContents()).sort();
      assert.deepEqual(names, otros);
      assert.ok(!names.includes(me));
    }
    await shot(ana, '02-movil-votando-antes');
  });

  test('1b. votos en 3 categorías, cambio de nota, persistencia y contador', async () => {
    const plan = [
      [ana, 'Ana', { Bea: [8, 6, 9], Carlos: [5, 7, 4] }],
      [bea, 'Bea', { Ana: [9, 8, 7], Carlos: [6, 6, 5] }],
      [carlos, 'Carlos', { Ana: [10, 9, 8], Bea: [4, 5, 6] }],
    ];
    for (const [page, me, targets] of plan) {
      for (const [target, scores] of Object.entries(targets)) {
        for (let i = 0; i < CATS.length; i++) { await vote(page, target, CATS[i][1], scores[i]); setVote(me, target, CATS[i][0], scores[i]); }
      }
    }
    // cambio de nota: Bea -> Carlos disfraz 5 -> 3
    await vote(bea, 'Carlos', 'Disfraz', 3);
    setVote('Bea', 'Carlos', 'disfraz', 3);
    assert.equal(await scoreBtn(bea, 'Carlos', 5).getAttribute('aria-pressed'), 'false');
    assert.equal(await scoreBtn(bea, 'Carlos', 3).getAttribute('aria-pressed'), 'true');

    // todo flushed al servidor: 18 votos
    await until(async () => (await status(base)).votes === 18, 'servidor con 18 votos');
    // la pantalla actualiza el contador
    await screenPage.locator('.stat', { hasText: 'votos' }).locator('b').and(screenPage.getByText('18', { exact: true })).waitFor(WAIT);

    // recargar: persiste
    await bea.reload();
    await bea.getByRole('heading', { name: 'Hola, Bea' }).waitFor(WAIT);
    await tab(bea, 'Disfraz').click();
    assert.equal(await scoreBtn(bea, 'Carlos', 3).getAttribute('aria-pressed'), 'true');
    assert.equal(await scoreBtn(bea, 'Carlos', 5).getAttribute('aria-pressed'), 'false');
    await tab(bea, 'Presentación').click();
    assert.equal(await scoreBtn(bea, 'Ana', 9).getAttribute('aria-pressed'), 'true');
    await shot(bea, '03-movil-votando');
    await shot(screenPage, '04-pantalla-lobby');
  });

  test('1c. un 4º móvil que entra tarde aparece en los demás sin recargar', async () => {
    dani = await newPage('dani', mobileOpts);
    await join(dani, base, 'Dani');
    for (const page of [ana, bea, carlos]) await card(page, 'Dani').waitFor(WAIT);
    await screenPage.locator('.chip', { hasText: 'Dani' }).waitFor(WAIT);
  });

  test('2. revelar: PIN malo, PIN bueno, ranking correcto, cierre en móviles', async () => {
    await screenPage.getByPlaceholder('PIN').fill('mal-pin');
    await screenPage.getByRole('button', { name: 'Revelar resultados' }).click();
    await screenPage.getByText('PIN incorrecto.').waitFor(WAIT);
    assert.equal(await screenPage.locator('.reveal').count(), 0);

    await screenPage.getByPlaceholder('PIN').fill(PIN);
    await screenPage.getByRole('button', { name: 'Revelar resultados' }).click();
    await screenPage.locator('.reveal').waitFor(WAIT);

    const people = ['Ana', 'Bea', 'Carlos', 'Dani'];
    const steps = [...CATS.map(([id, label]) => ({ id, title: label })), { id: null, title: 'Clasificación general' }];
    for (let i = 0; i < steps.length; i++) {
      await screenPage.locator('.reveal h2', { hasText: steps[i].title }).waitFor(WAIT);
      await screenPage.waitForFunction((n) => document.querySelectorAll('.row.show').length === n, people.length, WAIT);
      const exp = expectedRanking(people, votes.map((v) => ({ target: v.target, cat: v.cat, score: v.score })), steps[i].id);
      const got = await readRows(screenPage);
      assert.deepEqual(got.map((r) => [r.pos, r.name, r.pts]), exp.map((r) => [`${r.rank}.`, r.name, fmt(r.value)]), `paso ${steps[i].title}`);
      const topNames = exp.filter((r) => r.rank === 1 && r.value > 0).map((r) => r.name).sort();
      assert.deepEqual(got.filter((r) => r.first).map((r) => r.name).sort(), topNames, `ganador en ${steps[i].title}`);
      assert.ok(topNames.length >= 1);
      if (i === 0) await shot(screenPage, '05-pantalla-revelado');
      if (i < steps.length - 1) await screenPage.getByRole('button', { name: 'Siguiente' }).click();
    }
    await shot(screenPage, '06-pantalla-clasificacion-general');
    assert.equal(await screenPage.getByRole('button', { name: 'Siguiente' }).count(), 0);

    for (const page of [ana, bea, carlos, dani]) await page.getByRole('heading', { name: 'Votación cerrada' }).waitFor(WAIT);
  });

  test('3. reiniciar desde la pantalla: móviles vuelven a entrar, contadores a 0', async () => {
    screenPage.on('dialog', (d) => (d.type() === 'prompt' ? d.accept(PIN) : d.accept()));
    await screenPage.getByRole('button', { name: 'Reiniciar' }).click();
    await screenPage.locator('.stat', { hasText: 'personas' }).waitFor(WAIT);
    await screenPage.waitForFunction(() => [...document.querySelectorAll('.stat b')].every((b) => b.textContent === '0'), null, WAIT);
    assert.equal(await screenPage.locator('.chip').count(), 0);
    for (const page of [ana, bea, carlos, dani]) await page.getByPlaceholder('Tu nombre').waitFor(WAIT);
    const s = await status(base);
    assert.deepEqual([s.participants, s.votes, s.revealed], [0, 0, false]);
  });
});

describe('contexto no seguro (IP LAN)', { concurrency: false }, () => {
  function lanIp() {
    const all = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    return all.includes('192.168.1.177') ? '192.168.1.177' : all[0];
  }
  let srv; let ip;
  before(async () => { ip = lanIp(); assert.ok(ip, 'sin IPv4 no-loopback'); srv = await startFakeSupabase({ port: 0, host: '0.0.0.0', pin: PIN }); });
  after(async () => { await closeContexts(); await srv.close(); });

  test('4. entrar y votar por http://IP-LAN (real y ?demo)', async () => {
    const base = `http://${ip}:${srv.port}`;
    const a = await newPage('lan-a', mobileOpts);
    const b = await newPage('lan-b', mobileOpts);
    await join(a, base, 'Lan1');
    assert.equal(await a.evaluate(() => window.isSecureContext), false, 'debería ser contexto no seguro');
    await join(b, base, 'Lan2');
    await card(a, 'Lan2').waitFor(WAIT);
    await vote(a, 'Lan2', 'Postre', 7);
    await until(async () => (await status(base)).votes === 1, 'voto guardado en LAN');
    await a.reload();
    await a.getByRole('heading', { name: 'Hola, Lan1' }).waitFor(WAIT);
    await tab(a, 'Postre').click();
    assert.equal(await scoreBtn(a, 'Lan2', 7).getAttribute('aria-pressed'), 'true');

    const d = await newPage('lan-demo', mobileOpts);
    await d.goto(`${base}/?demo`);
    await d.getByPlaceholder('Tu nombre').fill('Yo');
    await d.getByRole('button', { name: 'Entrar' }).click();
    await d.getByRole('heading', { name: 'Hola, Yo' }).waitFor(WAIT);
    await vote(d, 'Paco', 'Disfraz', 6);
  });
});

describe('modo demo', { concurrency: false }, () => {
  let srv;
  before(async () => { srv = await startFakeSupabase({ port: 0, host: '127.0.0.1', pin: PIN }); });
  after(async () => { await closeContexts(); await srv.close(); });

  test('5. ?demo#pantalla: 7 personas, revelar con PIN demo; ?demo permite entrar y votar', async () => {
    const p = await newPage('demo-pantalla', screenOpts);
    await p.goto(`${srv.url}/?demo#pantalla`);
    await p.locator('.stat', { hasText: 'personas' }).locator('b').and(p.getByText('7', { exact: true })).waitFor(WAIT);
    assert.equal(await p.locator('.chip').count(), 7);
    await p.getByPlaceholder('PIN').fill('demo');
    await p.getByRole('button', { name: 'Revelar resultados' }).click();
    await p.locator('.reveal h2', { hasText: 'Presentación' }).waitFor(WAIT);
    assert.equal(await p.locator('.row').count(), 7);
    for (let i = 0; i < 3; i++) await p.getByRole('button', { name: 'Siguiente' }).click();
    await p.locator('.reveal h2', { hasText: 'Clasificación general' }).waitFor(WAIT);

    const m = await newPage('demo-movil', mobileOpts);
    await m.goto(`${srv.url}/?demo`);
    await m.getByPlaceholder('Tu nombre').fill('Tester');
    await m.getByRole('button', { name: 'Entrar' }).click();
    await m.getByRole('heading', { name: 'Hola, Tester' }).waitFor(WAIT);
    assert.equal(await m.locator('.card h2').count(), 7);
    await vote(m, 'Lucía', 'Presentación', 9);
  });
});

test('6. sin errores de consola ni pageerror en ninguna página', () => {
  assert.deepEqual(errors, []);
});
