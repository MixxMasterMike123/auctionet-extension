// Published-lots spellcheck (src/published.js) — run with:
//   node workers/spellcheck/test/published.test.mjs
// D1 is node:sqlite with the real schema files; fetch (Auctionet API and
// LanguageTool) and R2 are mocked. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual } from 'node:crypto';
import {
  publishedScan, publishedCron, getPublishedResults, isPublishedCronHour, ltPacer, packBatches,
  htmlToText, splitArtistTitle, normaliseLot, containsWord, PUBLISHED_CRON,
} from '../src/published.js';
import worker from '../src/index.js';

// Workers-only extension used by index.js bearerMatches().
if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const read = f => fs.readFileSync(path.join(HERE, '..', f), 'utf8');
const DICT_V1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/consensus-dictionary-v1.json'), 'utf8'));

// ─── D1 over node:sqlite ─────────────────────────────────────────────────────
function makeD1() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(read('schema.sql'));
  sql.exec(read('schema-pub.sql'));
  const plain = r => (r ? { ...r } : r);
  class Stmt {
    constructor(q, params = []) { this.q = q; this.params = params; }
    bind(...p) {
      for (const v of p) if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined cannot be bound');
      return new Stmt(this.q, p.map(v => (typeof v === 'boolean' ? Number(v) : v)));
    }
    async all() { return { results: sql.prepare(this.q).all(...this.params).map(plain), success: true, meta: {} }; }
    async first(col) { const r = sql.prepare(this.q).get(...this.params); return r ? (col ? r[col] : plain(r)) : null; }
    async run() { return this.runSync(); }
    runSync() {
      const r = sql.prepare(this.q).run(...this.params);
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  }
  return {
    sql,
    prepare: q => new Stmt(q),
    async batch(stmts) {
      sql.exec('BEGIN');
      try { const out = stmts.map(s => s.runSync()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
  };
}

function makeEnv(extra = {}) {
  const store = {
    'dictionary/latest.json': { version: 1, key: 'dictionary/v1.json' },
    'dictionary/v1.json': DICT_V1,
  };
  return { DB: makeD1(), DICT: { store, get: async k => (k in store ? { json: async () => store[k] } : null) }, ...extra };
}

// ─── fetch mock: Auctionet API pages and LanguageTool ────────────────────────
let world;
function resetWorld() {
  world = { lots: [], pageSize: 200, failPage: null, badJsonPage: null, apiPages: [], ltReject: new Set(), ltDown: false, ltRequests: [] };
}
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith('https://auctionet.com/api/v2/items.json')) {
    const u = new URL(url);
    assert.equal(u.searchParams.get('company_id'), '48');
    assert.equal(u.searchParams.get('per_page'), '200');
    assert.match(init.headers['User-Agent'], /^Stadsauktion-Sundsvall-spellcheck\//);
    const page = Number(u.searchParams.get('page'));
    world.apiPages.push(page);
    if (world.failPage === page) return new Response('oops', { status: 500 });
    if (world.badJsonPage === page) return new Response('<html>', { status: 200 });
    const pages = Math.max(1, Math.ceil(world.lots.length / world.pageSize));
    const items = world.lots.slice((page - 1) * world.pageSize, page * world.pageSize).map(l => structuredClone(l));
    return Response.json({ items, pagination: { current_page: page, total_pages: pages, total_entries: world.lots.length } });
  }
  if (url === 'https://api.languagetool.org/v2/check') {
    const body = new URLSearchParams(init.body);
    assert.equal(init.method, 'POST');
    assert.equal(body.get('language'), 'sv');
    assert.equal(body.get('enabledCategories'), 'TYPOS,SPELLING');
    assert.equal(body.get('disabledCategories'), 'GRAMMAR,STYLE,TYPOGRAPHY,PUNCTUATION,CASING');
    const text = body.get('text');
    assert.ok(new TextEncoder().encode(text).length <= 20000, 'LanguageTool request over 20 KB');
    world.ltRequests.push(text);
    if (world.ltDown) return new Response('busy', { status: 503 });
    const matches = [];
    for (const m of text.matchAll(/\p{L}+/gu)) {
      if (world.ltReject.has(m[0].toLowerCase())) matches.push({ offset: m.index, length: m[0].length, replacements: [] });
    }
    return Response.json({ matches });
  }
  throw new Error(`unexpected fetch ${url}`);
};

// ─── helpers ─────────────────────────────────────────────────────────────────
const lot = (id, title, { description = '<p>Höjd 12 cm.</p>', condition = '<p>No remarks.</p>', estimate = 1000, endsAt = '2026-12-20T18:00:00Z' } = {}) => ({
  id, title, description, condition, estimate, upper_estimate: null, company_id: 48, state: 'published',
  ends_at: Date.parse(endsAt) / 1000, published_at: Date.parse('2026-12-01T09:00:00Z') / 1000,
  url: `https://auctionet.com/sv/${id}-lot`, bids: [],
});
const quiet = () => {};
const noSleep = async () => {};
const scan = (env, now, opts = {}) => publishedScan(env, quiet, { now: new Date(now), kind: 'cron', sleep: noSleep, ...opts });
const results = (env, now) => getPublishedResults(env.DB, { now: new Date(now) });
const row = (env, id) => { const r = env.DB.sql.prepare('SELECT * FROM pub_live_issues WHERE item_id = ?').get(id); return r ? { ...r } : null; };
const setRules = (env, rules) => env.DB.sql.prepare(`INSERT INTO pub_config (key, value, updated_at) VALUES ('rules', ?, '2026-12-01T00:00:00Z')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(rules));
async function withConsoleError(fn) {
  const orig = console.error, calls = [];
  console.error = (...a) => calls.push(a.join(' '));
  try { await fn(); } finally { console.error = orig; }
  return calls;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ─── Normalisation ───────────────────────────────────────────────────────────
test('normalisation: entities, <br>/</p>, resale rights, No remarks, whitespace', () => {
  assert.equal(htmlToText('<p>Skaft med utter.  Bladet\ti &quot;rostfritt&quot; st&aring;l.\n<br />L&auml;ngd 25&nbsp;cm &amp; 30 cm.</p>\n\n<p>Has resale rights.</p>'),
    'Skaft med utter. Bladet i "rostfritt" stål.\nLängd 25 cm & 30 cm.');
  assert.equal(htmlToText('<p>No remarks.</p>'), 'Inga anmärkningar.');
  assert.equal(htmlToText('A&#246;B &#xE5; &amp;lt;b&amp;gt; &bogus;'), 'AöB å &lt;b&gt; &bogus;');
  assert.equal(htmlToText(null), '');

  assert.deepEqual(splitArtistTitle('JOHN CHRISTOFORO. Kompostion, färglitografi'), { artist: 'JOHN CHRISTOFORO', title: 'Kompostion, färglitografi' });
  assert.deepEqual(splitArtistTitle('P.O. HALLMAN. Komposition, akvarell'), { artist: 'P.O. HALLMAN', title: 'Komposition, akvarell' });
  assert.deepEqual(splitArtistTitle('CARL-ARNE BREGER. Vattenkanna, Gustavsberg.'), { artist: 'CARL-ARNE BREGER', title: 'Vattenkanna, Gustavsberg.' });
  assert.deepEqual(splitArtistTitle("OIDENTIFIERAD KONSTNÄR. Kopia efter A. Morlons \"Wrecked & Saved\"").artist, 'OIDENTIFIERAD KONSTNÄR');
  for (const t of ['ARMBAND, 18k vit guld.', 'RING 18K. Guld', 'SMITH, JOHN. Olja', 'PÄLSKAPPA med HUVA, Saga Mink.', 'A. Morlon. Tryck',
    'SILVERMYNT. 925/1000, 10 st', 'JARDINIÈRE. Sterling silver, 385 gram.', 'BURBERRY. Trenchcoat. England.']) {
    assert.deepEqual(splitArtistTitle(t), { artist: '', title: t }, t);
  }

  const n = normaliseLot({ ...lot(9, 'JOHN CHRISTOFORO. Kompostion, färglitografi', { description: '<p>Bladstorlek 56 x 76 cm</p>\n\n<p>Has resale rights.</p>' }), bids: [{}, {}] });
  assert.equal(n.text, 'Kompostion, färglitografi\nBladstorlek 56 x 76 cm\nInga anmärkningar.');
  assert.equal(n.artist, 'JOHN CHRISTOFORO');
  assert.equal(n.bid_count, 2);
  assert.equal(n.ends_at, '2026-12-20T18:00:00.000Z');
  assert.equal(n.published_at, '2026-12-01T09:00:00.000Z');

  assert.ok(containsWord('Vit  guld, 18k', 'vit guld'));
  assert.ok(!containsWord('vitguld', 'vit guld'));
  assert.ok(containsWord('SKÅL, MEED fot', 'meed'));
  assert.ok(!containsWord('meeds', 'meed'));
});

// ─── 1. Found, then fixed ────────────────────────────────────────────────────
test('1. LanguageTool-confirmed "meed" is shown; corrected to "med" it counts as fixed', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  const a = lot(101, 'SKÅL, glas, meed fot.');
  world.lots = [a, lot(102, 'VAS, glas, Orrefors.')];

  const r1 = await scan(env, '2026-12-08T05:30:00Z');
  assert.equal(r1.ok, true);
  assert.deepEqual([r1.run.lots, r1.run.flagged, r1.run.opened, r1.run.unchecked], [2, 1, 1, 0]);
  let res = await results(env, '2026-12-08T06:00:00Z');
  assert.deepEqual(Object.keys(res), ['lastRun', 'lastOk', 'rows', 'weekend', 'last7', 'weeks']);
  assert.equal(res.rows.length, 1);
  const r = res.rows[0];
  assert.deepEqual(Object.keys(r), ['item_id', 'title', 'artist', 'estimate', 'ends_at', 'published_at', 'bid_count', 'url', 'issues', 'first_seen', 'last_seen']);
  assert.equal(r.item_id, 101);
  assert.equal(r.title, 'SKÅL, glas, meed fot.');
  assert.equal(r.artist, null);
  assert.equal(r.ends_at, '2026-12-20T18:00:00.000Z');
  assert.equal(r.issues.length, 1);
  assert.deepEqual(Object.keys(r.issues[0]), ['id', 'kind', 'level', 'word', 'suggestion', 'context', 'text', 'curated']);
  assert.deepEqual([r.issues[0].id, r.issues[0].level, r.issues[0].word, r.issues[0].suggestion], ['spell_stavfel', 'block', 'meed', 'med']);
  assert.equal(r.issues[0].context.field, 'title');
  assert.deepEqual(res.lastRun, { at: res.lastRun.at, ok: true, error: null, kind: 'cron', lots: 2, flagged: 1, unchecked: 0 });
  assert.deepEqual(res.lastOk, { at: res.lastRun.at, lots: 2, flagged: 1 });
  assert.equal(world.ltRequests.length, 1);

  // Unchanged text → LanguageTool is not asked again.
  await scan(env, '2026-12-08T06:30:00Z');
  assert.equal(world.ltRequests.length, 1);
  assert.equal(row(env, 101).status, 'open');

  a.title = 'SKÅL, glas, med fot.';
  const r2 = await scan(env, '2026-12-08T11:30:00Z');
  assert.equal(r2.run.fixed, 1);
  assert.equal(world.ltRequests.length, 2, 'only the changed lot is sent');
  assert.ok(world.ltRequests[1].includes('med fot') && !world.ltRequests[1].includes('Orrefors'));
  assert.equal(row(env, 101).status, 'fixed');
  assert.ok(row(env, 101).fixed_at.startsWith('2026-12-08T11:30:0'));
  res = await results(env, '2026-12-08T12:00:00Z');
  assert.equal(res.rows.length, 0);
  assert.deepEqual(res.last7, { found: 1, fixed: 1 });
  assert.deepEqual(res.weeks[0], { week: '2026-W50', found: 1, fixed: 1 });
  assert.equal(res.weeks.length, 6);
  assert.deepEqual(res.weeks.map(w => w.week), ['2026-W50', '2026-W49', '2026-W48', '2026-W47', '2026-W46', '2026-W45']);
  assert.equal(res.weekend, null, 'Tuesday');
});

test('grey "Kontrollera" is stored with the row but never shown or opens a row', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed', 'xqzvbnk']);
  world.lots = [lot(111, 'SKÅL, glas, meed fot, xqzvbnk.'), lot(112, 'VAS, glas, xqzvbnk.')];
  await scan(env, '2026-12-08T05:30:00Z');
  const res = await results(env, '2026-12-08T06:00:00Z');
  assert.deepEqual(res.rows.map(r => r.item_id), [111]);
  assert.deepEqual(res.rows[0].issues.map(i => i.word), ['meed']);
  assert.deepEqual(JSON.parse(row(env, 111).grey_json).map(i => [i.id, i.word]), [['spell_kontrollera', 'xqzvbnk']]);
  assert.equal(row(env, 112), null);
});

// ─── 2. API failure ──────────────────────────────────────────────────────────
test('2. API page 2 fails: failed run recorded, rows and lastOk unchanged', async () => {
  const env = makeEnv();
  world.pageSize = 2;
  world.ltReject = new Set(['meed']);
  world.lots = [lot(201, 'SKÅL, glas, meed fot.'), lot(202, 'VAS, glas.'), lot(203, 'LAMPA, mässing.'), lot(204, 'BORD, ek.')];
  assert.equal((await scan(env, '2026-12-08T05:30:00Z')).ok, true);
  assert.deepEqual(world.apiPages, [1, 2]);
  const before = await results(env, '2026-12-08T06:00:00Z');
  const rowBefore = row(env, 201);

  world.failPage = 2;
  world.lots[0].title = 'SKÅL, glas, med fot.';
  world.lots.pop();
  let bad;
  const errors = await withConsoleError(async () => { bad = await scan(env, '2026-12-08T11:30:00Z'); });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 502);
  assert.match(bad.error, /page 2: HTTP 500/);
  assert.equal(errors.length, 1);
  const after = await results(env, '2026-12-08T12:00:00Z');
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(row(env, 201), rowBefore);
  assert.deepEqual(after.lastOk, before.lastOk);
  assert.equal(after.lastRun.ok, false);
  assert.match(after.lastRun.error, /page 2: HTTP 500/);
  assert.deepEqual([after.lastRun.lots, after.lastRun.flagged], [0, 0]);
  assert.equal(world.ltRequests.length, 1, 'no LanguageTool call after a failed fetch');

  world.failPage = null;
  world.badJsonPage = 1;
  await withConsoleError(async () => { bad = await scan(env, '2026-12-08T12:30:00Z'); });
  assert.match(bad.error, /page 1: bad JSON/);
  assert.equal(row(env, 201).status, 'open');
});

// ─── 3. Weekend, Stockholm time ──────────────────────────────────────────────
test('3. weekend summary on Monday (Stockholm Saturday 00:00 → Monday 00:00), null on Tuesday', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed', 'slitag', 'kompostion', 'diamater']);
  const s0 = lot(301, 'LAMPA, mässing.', { condition: '<p>Visst slitag.</p>' });
  world.lots = [lot(300, 'SKÅL, glas, meed fot.')];
  await scan(env, '2026-12-04T19:00:00Z');            // Friday 20:00 → before the weekend
  world.lots.push(s0);
  await scan(env, '2026-12-04T23:30:00Z');            // Saturday 00:30 Stockholm (Friday in UTC) → inside
  world.lots.push(lot(302, 'Kompostion, olja på duk.'));
  await scan(env, '2026-12-05T05:30:00Z');            // Saturday 06:30
  s0.condition = '<p>Visst slitage.</p>';
  const sun = await scan(env, '2026-12-06T11:30:00Z'); // Sunday 12:30: s0 fixed
  assert.equal(sun.run.fixed, 1);
  world.lots.push(lot(303, 'TALLRIK, porslin.', { description: '<p>Diamater 24 cm.</p>' }));
  await scan(env, '2026-12-06T23:30:00Z');            // Monday 00:30 Stockholm (Sunday in UTC) → after

  const mon = await results(env, '2026-12-07T07:00:00Z'); // Monday 08:00
  assert.deepEqual(mon.weekend, { from: '2026-12-04T23:00:00.000Z', to: '2026-12-06T23:00:00.000Z', found: 2, fixed: 1 });
  assert.deepEqual(mon.weeks.slice(0, 2), [{ week: '2026-W50', found: 1, fixed: 0 }, { week: '2026-W49', found: 3, fixed: 1 }]);
  assert.deepEqual(mon.last7, { found: 4, fixed: 1 });
  assert.deepEqual(mon.rows.map(r => r.item_id).sort(), [300, 302, 303]);

  assert.equal((await results(env, '2026-12-08T07:00:00Z')).weekend, null);      // Tuesday
  assert.notEqual((await results(env, '2026-12-06T23:30:00Z')).weekend, null);   // Monday 00:30 Stockholm, Sunday UTC
  assert.equal((await results(env, '2026-12-07T23:30:00Z')).weekend, null);      // Tuesday 00:30 Stockholm, Monday UTC
  // DST: spring forward on Sunday 29 March, fall back on Sunday 25 October.
  const spring = (await results(env, '2026-03-30T07:00:00Z')).weekend;
  assert.deepEqual([spring.from, spring.to], ['2026-03-27T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
  const autumn = (await results(env, '2026-10-26T07:00:00Z')).weekend;
  assert.deepEqual([autumn.from, autumn.to], ['2026-10-23T22:00:00.000Z', '2026-10-25T23:00:00.000Z']);
  const july = (await results(env, '2026-07-06T07:00:00Z')).weekend;
  assert.deepEqual([july.from, july.to, july.found], ['2026-07-03T22:00:00.000Z', '2026-07-05T22:00:00.000Z', 0]);
});

// ─── 4. Dictionary change ────────────────────────────────────────────────────
test('4. a dictionary change that removes the flag is "cleared", never "fixed"', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  const a = lot(401, 'SKÅL, glas, meed fot.');
  const b = lot(402, 'TALLRIK, porslin, meed kant.');
  world.lots = [a, b];
  await scan(env, '2026-12-08T05:30:00Z');
  assert.equal(row(env, 401).status, 'open');
  assert.equal(row(env, 402).status, 'open');

  env.DICT.store['dictionary/v2.json'] = { ...DICT_V1, version: 2, sv: { ...DICT_V1.sv, meed: [5000, 40] } };
  env.DICT.store['dictionary/latest.json'] = { version: 2, key: 'dictionary/v2.json' };
  b.title = 'TALLRIK, porslin, med kant.'; // even with the word gone: a different fingerprint is not a fix
  const r = await scan(env, '2026-12-08T11:30:00Z');
  assert.deepEqual([r.run.cleared, r.run.fixed], [2, 0]);
  for (const id of [401, 402]) {
    assert.equal(row(env, id).status, 'cleared');
    assert.equal(row(env, id).fixed_at, null);
  }
  const res = await results(env, '2026-12-08T12:00:00Z');
  assert.deepEqual(res.last7, { found: 2, fixed: 0 });
  assert.equal(res.weeks[0].fixed, 0);
});

// ─── 5. Whitelist ────────────────────────────────────────────────────────────
test('5. a whitelisted word (text unchanged) is "cleared", not fixed', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  world.lots = [lot(501, 'SKÅL, glas, meed fot.')];
  await scan(env, '2026-12-08T05:30:00Z');
  env.DB.sql.prepare(`INSERT INTO spellcheck_whitelist (word, ignore_count, status, added_at) VALUES ('meed', 1, 'active', '2026-12-08T06:00:00Z')`).run();
  const r = await scan(env, '2026-12-08T11:30:00Z');
  assert.deepEqual([r.run.cleared, r.run.fixed], [1, 0]);
  assert.equal(row(env, 501).status, 'cleared');
  assert.deepEqual((await results(env, '2026-12-08T12:00:00Z')).last7, { found: 1, fixed: 0 });

  // A word confirmed WRONG (rejected) is flagged without LanguageTool.
  env.DB.sql.prepare(`INSERT INTO spellcheck_whitelist (word, ignore_count, status, added_at) VALUES ('orrefors', 1, 'rejected', '2026-12-08T06:00:00Z')`).run();
  world.lots.push(lot(502, 'VAS, glas, Orrefors.'));
  await scan(env, '2026-12-08T12:30:00Z');
  assert.equal(row(env, 502).status, 'open');
});

// ─── 6. Ended ────────────────────────────────────────────────────────────────
test('6. a lot no longer live is "ended"; a single-item run never ends other lots', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  world.lots = [lot(601, 'SKÅL, glas, meed fot.'), lot(602, 'SKÅL, glas, meed kant.'), lot(603, 'VAS, glas.')];
  await scan(env, '2026-12-08T05:30:00Z');

  world.lots = world.lots.filter(l => l.id !== 601);
  const item = await scan(env, '2026-12-08T06:00:00Z', { kind: 'manual', itemId: 603 });
  assert.equal(item.run.kind, 'item');
  assert.equal(item.run.lots, 1);
  assert.equal(row(env, 601).status, 'open', 'item run must not end other rows');

  const full = await scan(env, '2026-12-08T11:30:00Z');
  assert.equal(full.run.ended, 1);
  assert.equal(row(env, 601).status, 'ended');
  assert.equal(row(env, 601).fixed_at, null);
  assert.equal(row(env, 602).status, 'open');
  assert.deepEqual((await results(env, '2026-12-08T12:00:00Z')).last7, { found: 2, fixed: 0 });

  // A single-item run for a lot that has left the list ends only that lot.
  world.lots = world.lots.filter(l => l.id !== 602);
  const gone = await scan(env, '2026-12-08T12:00:00Z', { itemId: 602 });
  assert.deepEqual([gone.run.lots, gone.run.ended], [0, 1]);
  assert.equal(row(env, 602).status, 'ended');
});

// ─── 7. Artist split ─────────────────────────────────────────────────────────
test('7. "JOHN CHRISTOFORO. Kompostion, färglitografi": artist split off, Kompostion flagged', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['kompostion', 'christoforo']);
  world.lots = [lot(701, 'JOHN CHRISTOFORO. Kompostion, färglitografi', { description: '<p>Bladstorlek ca 56 x 76 cm</p>\n\n<p>Has resale rights.</p>', condition: '<p>Oramad.</p>', estimate: 3000 })];
  await scan(env, '2026-12-08T05:30:00Z');
  const [r] = (await results(env, '2026-12-08T06:00:00Z')).rows;
  assert.equal(r.artist, 'JOHN CHRISTOFORO');
  assert.equal(r.title, 'Kompostion, färglitografi');
  assert.equal(r.estimate, 3000);
  assert.deepEqual(r.issues.map(i => [i.id, i.word, i.suggestion]), [['spell_stavfel', 'kompostion', 'komposition']]);
  assert.equal(r.issues[0].context.field, 'title');
  assert.equal(r.issues[0].context.word, 'Kompostion');
  assert.ok(!world.ltRequests[0].includes('CHRISTOFORO'), 'the artist is not part of the checked text');
  assert.ok(!world.ltRequests[0].includes('resale'));
});

// ─── 8. Särskrivning and its switch ─────────────────────────────────────────
test('8. "ARMBAND, 18k vit guld" opens a split_compound row; rules.split_compound false → none', async () => {
  let env = makeEnv();
  world.lots = [lot(801, 'ARMBAND, 18k vit guld, längd 18 cm.', { condition: '<p>Inga anmärkningar.</p>' })];
  await scan(env, '2026-12-08T05:30:00Z');
  const [r] = (await results(env, '2026-12-08T06:00:00Z')).rows;
  assert.deepEqual(r.issues.map(i => [i.id, i.word, i.suggestion, i.text]), [['split_compound', 'vit guld', 'vitguld', 'Särskrivning: "vit guld"']]);

  // Switched off centrally afterwards: the open row is cleared (config change, not a fix).
  setRules(env, { gold_weight: false, desc_short: false, photos: false, split_compound: false });
  const off = await scan(env, '2026-12-08T11:30:00Z');
  assert.deepEqual([off.run.cleared, off.run.fixed], [1, 0]);

  env = makeEnv();
  setRules(env, { gold_weight: false, desc_short: false, photos: false, split_compound: false });
  await scan(env, '2026-12-08T05:30:00Z');
  assert.equal((await results(env, '2026-12-08T06:00:00Z')).rows.length, 0);
  assert.equal(row(env, 801), null);

  // On from 5 000 kr only: a 1 000 kr lot is not flagged.
  env = makeEnv();
  setRules(env, { split_compound: 5000 });
  await scan(env, '2026-12-08T05:30:00Z');
  assert.equal(row(env, 801), null);
});

// ─── 9. LanguageTool down ────────────────────────────────────────────────────
test('9. LanguageTool batch failure: open row kept open, confirmer-free flags still found, unchecked counted', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  const a = lot(901, 'SKÅL, glas, meed fot.');
  world.lots = [a];
  await scan(env, '2026-12-08T05:30:00Z');
  assert.equal(row(env, 901).status, 'open');

  world.ltDown = true;
  a.title = 'SKÅL, glas, med fot.'; // fixed, but LanguageTool cannot confirm the new text
  world.lots.push(lot(902, 'HALSTBAND, silver, vit guld.'));
  const down = await scan(env, '2026-12-08T11:30:00Z');
  assert.equal(down.ok, true);
  assert.deepEqual([down.run.unchecked, down.run.fixed, down.run.cleared], [2, 0, 0]);
  assert.equal(row(env, 901).status, 'open');
  assert.deepEqual(JSON.parse(row(env, 901).issues_json).map(i => i.word), ['meed']);
  assert.deepEqual(JSON.parse(row(env, 902).issues_json).map(i => [i.id, i.word, i.curated]).sort(),
    [['split_compound', 'vit guld', false], ['spell_stavfel', 'halstband', true]].sort());
  let res = await results(env, '2026-12-08T12:00:00Z');
  assert.equal(res.lastRun.unchecked, 2);
  assert.equal(res.lastRun.ok, true);
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM pub_live_texts WHERE item_id IN (901, 902)').get().n, 1, 'failed batch not cached (901 keeps its old entry)');

  world.ltDown = false;
  const up = await scan(env, '2026-12-08T12:30:00Z');
  assert.deepEqual([up.run.unchecked, up.run.fixed], [0, 1]);
  assert.equal(row(env, 901).status, 'fixed');
  assert.equal(row(env, 902).status, 'open');
  res = await results(env, '2026-12-08T13:00:00Z');
  assert.deepEqual(res.rows.map(r => r.item_id), [902]);
});

test('LanguageTool batching: ≤ 18 KB per request, words mapped back to the right lot', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  const filler = '<p>' + 'Höjd 12 cm, bredd 30 cm. '.repeat(120) + '</p>'; // ≈ 3 KB per lot
  world.lots = Array.from({ length: 12 }, (_, i) => lot(1000 + i, i === 7 ? 'SKÅL, glas, meed fot.' : 'SKÅL, glas.', { description: filler }));
  world.lots[11].condition = '<p>Meed kant.</p>';
  await scan(env, '2026-12-08T05:30:00Z');
  assert.ok(world.ltRequests.length >= 2);
  for (const t of world.ltRequests) assert.ok(new TextEncoder().encode(t).length <= 18000);
  const res = await results(env, '2026-12-08T06:00:00Z');
  assert.deepEqual(res.rows.map(r => r.item_id).sort(), [1007, 1011]);
  assert.equal(res.rows.find(r => r.item_id === 1011).issues[0].context.field, 'condition');

  assert.deepEqual(packBatches([{ bytes: 10000 }, { bytes: 7000 }, { bytes: 2000 }, { bytes: 25000 }, { bytes: 1 }]).map(b => b.parts.length), [2, 1, 1, 1]);
});

test('LanguageTool pacing: ≤ 20 requests and ≤ 75 KB per rolling minute', async () => {
  let clock = 1e6;
  const pace = ltPacer(async ms => { clock += ms; }, () => clock);
  const sent = [];
  for (let i = 0; i < 30; i++) { await pace(17000); sent.push(clock); }
  for (const t of sent) {
    const win = sent.filter(s => s > t - 60000 && s <= t);
    assert.ok(win.length <= 20 && win.length * 17000 <= 75000, `window at ${t}: ${win.length}`);
  }
  clock = 1e6;
  const small = ltPacer(async ms => { clock += ms; }, () => clock);
  const times = [];
  for (let i = 0; i < 25; i++) { await small(100); times.push(clock); }
  for (const t of times) assert.ok(times.filter(s => s > t - 60000 && s <= t).length <= 20);
});

// ─── 10. Cron gate (DST) ─────────────────────────────────────────────────────
test('10. cron gate: 06:30/12:30 Stockholm in January and July, the other UTC hour skipped', async () => {
  assert.equal(PUBLISHED_CRON, '30 4,5,10,11 * * *');
  // January (CET, UTC+1): 05:30Z and 11:30Z run.
  assert.equal(isPublishedCronHour(new Date('2026-01-15T05:30:00Z')), true);
  assert.equal(isPublishedCronHour(new Date('2026-01-15T11:30:00Z')), true);
  assert.equal(isPublishedCronHour(new Date('2026-01-15T04:30:00Z')), false);
  assert.equal(isPublishedCronHour(new Date('2026-01-15T10:30:00Z')), false);
  // July (CEST, UTC+2): 04:30Z and 10:30Z run.
  assert.equal(isPublishedCronHour(new Date('2026-07-15T04:30:00Z')), true);
  assert.equal(isPublishedCronHour(new Date('2026-07-15T10:30:00Z')), true);
  assert.equal(isPublishedCronHour(new Date('2026-07-15T05:30:00Z')), false);
  assert.equal(isPublishedCronHour(new Date('2026-07-15T11:30:00Z')), false);

  // Through the Worker's scheduled() handler.
  const env = makeEnv();
  world.lots = [lot(1101, 'VAS, glas.')];
  const runs = () => env.DB.sql.prepare('SELECT kind, ok FROM pub_live_runs').all().map(r => ({ ...r }));
  const fire = async scheduledTime => {
    const pending = [];
    await worker.scheduled({ cron: PUBLISHED_CRON, scheduledTime }, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
  };
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await fire(Date.parse('2026-07-15T05:30:00Z'));
    assert.deepEqual(runs(), []);
    assert.ok(logs.some(l => /skipped: 07:30 Stockholm/.test(l)));
    await fire(Date.parse('2026-07-15T04:30:00Z'));
    assert.deepEqual(runs(), [{ kind: 'cron', ok: 1 }]);
  } finally { console.log = origLog; }

  // A failing cron run is console.error'd and recorded as failed.
  world.failPage = 1;
  const errors = await withConsoleError(() => publishedCron(env, quiet, Date.parse('2026-01-15T11:30:00Z')));
  assert.ok(errors.some(e => /cron run failed/.test(e)));
  assert.deepEqual(runs().at(-1), { kind: 'cron', ok: 0 });
});

// ─── Runs: lock and manual limit ─────────────────────────────────────────────
test('runs: 10-minute lock, 60-second manual limit, 5-second single-lot limit', async () => {
  const env = makeEnv();
  world.lots = [lot(1201, 'VAS, glas.')];
  env.DB.sql.prepare(`INSERT INTO pub_live_runs (kind, started_at) VALUES ('cron', '2026-12-08T05:25:00.000Z')`).run();
  assert.deepEqual(await scan(env, '2026-12-08T05:30:00Z'), { ok: false, status: 409, error: 'already running' });
  // After 10 minutes the unfinished run no longer holds the lock (and shows as interrupted).
  assert.equal((await scan(env, '2026-12-08T05:36:00Z')).ok, true);
  assert.deepEqual({ ...env.DB.sql.prepare('SELECT ok, error FROM pub_live_runs WHERE id = 1').get() }, { ok: 0, error: 'interrupted' });

  assert.equal((await scan(env, '2026-12-08T06:00:00Z', { kind: 'manual' })).ok, true);
  assert.deepEqual(await scan(env, '2026-12-08T06:00:03Z', { itemId: 1201 }), { ok: false, status: 429, error: 'too soon' });
  assert.equal((await scan(env, '2026-12-08T06:00:06Z', { itemId: 1201 })).ok, true, 'a single-lot recheck waits only 5 s');
  assert.equal((await scan(env, '2026-12-08T06:00:12Z', { itemId: 1201 })).ok, true, 'lots fixed one after another');
  assert.deepEqual(await scan(env, '2026-12-08T06:00:30Z', { kind: 'manual' }), { ok: false, status: 429, error: 'too soon' });
  assert.equal((await scan(env, '2026-12-08T06:00:40Z')).ok, true, 'cron is not limited by manual runs');
  assert.equal((await scan(env, '2026-12-08T06:01:13Z', { kind: 'manual' })).ok, true, 'a minute after the last single-lot run');
});

// ─── Routes ──────────────────────────────────────────────────────────────────
test('routes: POST /published-scan/run and GET /published-scan/results', async () => {
  const call = (env, method, p, body, headers = {}) => worker.fetch(new Request(`https://w.test${p}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { waitUntil() {} });

  let env = makeEnv();
  world.ltReject = new Set(['meed']);
  world.lots = [lot(1301, 'SKÅL, glas, meed fot.')];
  let r = await call(env, 'POST', '/published-scan/run', {});
  assert.equal(r.status, 200);
  let b = await r.json();
  assert.equal(b.ok, true);
  assert.deepEqual([b.run.kind, b.run.lots, b.run.flagged], ['manual', 1, 1]);

  r = await call(env, 'POST', '/published-scan/run', { item_id: 1301 });
  assert.equal(r.status, 429);
  assert.deepEqual(await r.json(), { error: 'too soon' });

  env.DB.sql.prepare(`INSERT INTO pub_live_runs (kind, started_at) VALUES ('cron', ?)`).run(new Date().toISOString());
  r = await call(env, 'POST', '/published-scan/run', {});
  assert.equal(r.status, 409);
  assert.deepEqual(await r.json(), { error: 'already running' });

  r = await call(env, 'POST', '/published-scan/run', { item_id: 'x' });
  assert.equal(r.status, 400);

  r = await call(env, 'GET', '/published-scan/results');
  assert.equal(r.status, 200);
  b = await r.json();
  assert.deepEqual(b.rows.map(x => x.item_id), [1301]);
  assert.equal(b.lastRun.kind, 'manual');
  r = await call(env, 'GET', '/published-scan/results?now=2026-12-07T07:00:00Z');
  b = await r.json();
  assert.equal(b.weekend.from, '2026-12-04T23:00:00.000Z');
  r = await call(env, 'GET', '/published-scan/results?now=yesterday');
  assert.equal(r.status, 400);

  env = makeEnv();
  world.failPage = 1;
  await withConsoleError(async () => { r = await call(env, 'POST', '/published-scan/run', { item_id: 1301 }); });
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { ok: false, error: 'auctionet api unavailable' });
  b = await (await call(env, 'GET', '/published-scan/results')).json();
  assert.deepEqual([b.lastRun, b.lastOk, b.rows.length], [null, null, 0], 'an item run is never lastRun');

  // A second click while a long manual run is still going gets a real 409.
  env = makeEnv();
  world.failPage = null;
  let release;
  const gate = new Promise(res => { release = res; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { if (String(url).includes('auctionet.com')) await gate; return realFetch(url, init); };
  const waited = [];
  const first = worker.fetch(new Request('https://w.test/published-scan/run', { method: 'POST', body: '{}' }), env, { waitUntil: p => waited.push(p) });
  await new Promise(res => setTimeout(res, 20));
  assert.equal(waited.length, 1, 'the run is registered with ctx.waitUntil');
  r = await call(env, 'POST', '/published-scan/run', {});
  assert.equal(r.status, 409);
  release();
  globalThis.fetch = realFetch;
  assert.equal((await first).status, 200);

  // Behind the general auth check once the token is set.
  env = makeEnv({ SPELLCHECK_API_TOKEN: 'secret' });
  assert.equal((await call(env, 'GET', '/published-scan/results')).status, 401);
  assert.equal((await call(env, 'POST', '/published-scan/run', {})).status, 401);
  r = await call(env, 'GET', '/published-scan/results?now=2026-12-08T12:00:00Z', undefined, { Authorization: 'Bearer secret' });
  assert.equal(r.status, 200);
  b = await r.json();
  assert.deepEqual({ ...b, weeks: undefined }, { lastRun: null, lastOk: null, rows: [], weekend: null, last7: { found: 0, fixed: 0 }, weeks: undefined });
  assert.deepEqual(b.weeks[0], { week: '2026-W50', found: 0, fixed: 0 });
});

test('item runs: update their lot (last_seen, fixed) but never become lastRun/lastOk', async () => {
  const env = makeEnv();
  world.ltReject = new Set(['meed']);
  const a = lot(1401, 'SKÅL, glas, meed fot.');
  world.lots = [a, lot(1402, 'VAS, glas.')];
  await scan(env, '2026-12-08T05:30:00Z');
  const full = await results(env, '2026-12-08T05:31:00Z');

  const still = await scan(env, '2026-12-08T09:00:00Z', { itemId: 1401 });
  assert.deepEqual([still.run.kind, still.run.lots, still.run.flagged], ['item', 1, 1]);
  assert.ok(row(env, 1401).last_seen.startsWith('2026-12-08T09:00:0'));
  let res = await results(env, '2026-12-08T09:01:00Z');
  assert.deepEqual(res.lastRun, full.lastRun);
  assert.deepEqual(res.lastOk, full.lastOk);

  a.title = 'SKÅL, glas, med fot.';
  const fixed = await scan(env, '2026-12-08T09:05:00Z', { itemId: 1401 });
  assert.equal(fixed.run.fixed, 1);
  assert.equal(row(env, 1401).status, 'fixed');
  res = await results(env, '2026-12-08T09:06:00Z');
  assert.deepEqual([res.rows.length, res.lastRun.at, res.lastRun.lots], [0, full.lastRun.at, 2]);
});

// ─── run ─────────────────────────────────────────────────────────────────────
let failed = 0;
for (const [name, fn] of tests) {
  resetWorld();
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n${e.stack}\n`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
