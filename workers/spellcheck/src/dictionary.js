// Consensus dictionary — crawl, compile and serve (BUILD-SPEC §8, Phase 2).
//
//   discover (weekly)  houses seen in live listings → dict_houses + crawl rows;
//                      also re-opens each house's "newest lots" row (refresh).
//   crawl    (hourly)  pages of ended lots → dedupe (dict_items) → per-house
//                      word counts (dict_counts), aggregated in memory per run.
//   compile  (nightly) dict_counts → { sv, fx, sas_local } JSON in R2, the same
//                      format as the bundled v1, published only if sane.
//
// The public API caps every query at 10 000 results, so a house with more
// history is crawled per leaf category as well (≈98 % coverage for SaS).
// Tokenizer and "known" predicate are the extension's own module, so the
// Worker and the extension split and judge words identically.
import { tokenize, buildDictionary, checkText, COMPOUNDS } from '../../../modules/consensus-spellcheck.js';

const API = 'https://auctionet.com/api/v2';
export const UA = 'Stadsauktion-Sundsvall-spellcheck/1.0';
const PER_PAGE = 200;
const RESULT_CAP = 10000;       // API: no result beyond offset 10 000 in any query
const PAGES_PER_RUN = 120;      // API pages per hourly crawl run
const PAUSE_MS = 300;           // politeness between API requests
const FLUSH_ENTRIES = 60000;    // commit early if the aggregated map grows this large (one D1 transaction)
const ROWS_PER_RUN = 40;        // open crawl rows read once per run
const LOCAL_COMPANY = 48;       // Stadsauktion Sundsvall
const SV_MIN_HOUSES = 2, FX_MIN_HOUSES = 3, LOCAL_MIN_LOTS = 2;
// The build's sanity check asks what the check would do, not whether a word
// is "known": with enough lots, common typos are used by many houses and are
// caught by the neighbour step instead (diamater: 25 houses, 563× rarer than
// diameter). With the confirmer rejecting the word, a control typo must be
// flagged with its correction, and a control word must not be flagged at all.
// Common words only: a rare control (pendyl, randskrift) sits near the 40× bar and
// could refuse a build just because the counts moved.
const CONTROL_KNOWN = ['slitage', 'diameter', 'komposition', 'remmare', 'passepartout', 'ädelstenar'];
const CONTROL_TYPOS = { slitag: 'slitage', kompostion: 'komposition', diamater: 'diameter', mänster: 'mönster', dimeter: 'diameter' };
const controlFlag = (d, w) => checkText(`Skål med ${w} i mitten.`, d, { ltRejects: { has: x => x === w } }).find(f => f.word === w);
const R2_LATEST = 'dictionary/latest.json';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

export async function api(path) {
  const r = await fetch(`${API}${path}`, { headers: { 'User-Agent': UA, Accept: 'application/json' }, redirect: 'manual' });
  if (r.status >= 300 && r.status < 400) return null; // past the result cap → redirect
  if (!r.ok) throw Object.assign(new Error(`Auctionet API ${r.status} for ${path}`), { status: r.status });
  return r.json();
}

// ─── Text normalisation (same as the fixture builder) ────────────────────────
const ent = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
const norm = h => ent(String(h || '').replace(/<[^>]*>/g, ' '))
  .replace(/Has resale rights\.?/gi, ' ').replace(/No remarks\./g, 'Inga anmärkningar.')
  .replace(/\s+/g, ' ').trim();
const lotText = it => [norm(it.title), norm(it.description), norm(it.condition)].filter(Boolean).join('\n');

// Words of one lot → Map word → occurrences. Tokens need a letter; ≤ 60 chars.
function lotWords(it) {
  const m = new Map();
  for (const t of tokenize(lotText(it))) {
    const w = t.word;
    if (w.length > 60 || !/\p{L}/u.test(w)) continue;
    m.set(w, (m.get(w) || 0) + 1);
  }
  return m;
}

// ─── Discover ───────────────────────────────────────────────────────────────
async function leafCategories() {
  const data = await api('/categories.json');
  const leaves = [];
  const walk = n => (n.children && n.children.length ? n.children.forEach(walk) : leaves.push(n.id));
  (data.categories || []).forEach(walk);
  return leaves;
}

export async function discover(env, log) {
  const seen = new Map(); // company_id → house name
  const collect = d => (d?.items || []).forEach(it => it.company_id && seen.set(it.company_id, it.house || null));
  for (let p = 1; p <= 10; p++) { collect(await api(`/items.json?per_page=${PER_PAGE}&page=${p}`)); await sleep(PAUSE_MS); }
  for (const cat of await leafCategories()) { collect(await api(`/items.json?per_page=${PER_PAGE}&category_id=${cat}`)); await sleep(PAUSE_MS); }
  const now = nowIso();
  const stmts = [];
  for (const [id, name] of seen) {
    stmts.push(env.DB.prepare(
      `INSERT INTO dict_houses (company_id, name, discovered_at) VALUES (?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET name = COALESCE(excluded.name, dict_houses.name)`).bind(id, name, now));
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO dict_crawl (company_id, category_id, next_page, done, mode) VALUES (?, 0, 1, 0, 'backfill')`).bind(id));
  }
  // Forward accumulation: re-open every finished "newest lots" row; refresh mode
  // stops at the first page whose lots are all already counted.
  stmts.push(env.DB.prepare(
    `UPDATE dict_crawl SET done = 0, next_page = 1, mode = 'refresh', refreshed_at = ? WHERE category_id = 0 AND done = 1`).bind(now));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  log(`discover: ${seen.size} houses`);
  return { houses: seen.size };
}

// ─── Crawl ──────────────────────────────────────────────────────────────────
// Word counts, the "counted" mark on each lot (dict_items) and the crawl
// cursors are committed TOGETHER, in one D1 batch (one transaction), at each
// flush. A run that dies midway (limit, eviction, D1 error) therefore leaves
// its pages neither counted nor marked, and the next run simply redoes them.
// Counts are aggregated in memory across pages first: writing per page would
// multiply D1 row writes (the same word recurs on every page of a house).
function crawlState() {
  return {
    agg: new Map(),      // "word\u0001company" → { o: occurrences, l: lots }
    items: new Map(),    // item_id → company_id, counted in this run, not committed yet
    cursors: new Map(),  // "company|cat" → { company, cat, next_page, total_pages, done }
    houses: new Set(),   // companies whose "newest lots" row finished
  };
}

async function commit(env, st) {
  if (!st.agg.size && !st.items.size && !st.cursors.size) return 0;
  const stmts = [];
  const rows = [...st.agg].map(([k, v]) => { const [w, c] = k.split('\u0001'); return { w, c: Number(c), o: v.o, l: v.l }; });
  for (let i = 0; i < rows.length; i += 2000) {
    stmts.push(env.DB.prepare(
      `INSERT INTO dict_counts (word, company_id, occ, lots)
       SELECT json_extract(value, '$.w'), json_extract(value, '$.c'), json_extract(value, '$.o'), json_extract(value, '$.l')
       FROM json_each(?) WHERE true
       ON CONFLICT(word, company_id) DO UPDATE SET occ = occ + excluded.occ, lots = lots + excluded.lots`
    ).bind(JSON.stringify(rows.slice(i, i + 2000))));
  }
  const ids = [...st.items];
  for (let i = 0; i < ids.length; i += 2000) {
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO dict_items (item_id, company_id)
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`
    ).bind(JSON.stringify(ids.slice(i, i + 2000))));
  }
  for (const c of st.cursors.values()) {
    stmts.push(env.DB.prepare(
      `UPDATE dict_crawl SET next_page = ?, total_pages = ?, done = ? WHERE company_id = ? AND category_id = ?`)
      .bind(c.next_page, c.total_pages, c.done, c.company, c.cat));
  }
  const at = nowIso();
  for (const company of st.houses) {
    stmts.push(env.DB.prepare(`UPDATE dict_houses SET last_crawl = ? WHERE company_id = ?`).bind(at, company));
  }
  await env.DB.batch(stmts);
  st.agg.clear(); st.items.clear(); st.cursors.clear(); st.houses.clear();
  return rows.length;
}

export async function crawl(env, log, { pages = PAGES_PER_RUN } = {}) {
  const st = crawlState();
  let budget = pages, lotsNew = 0, pagesDone = 0, written = 0, failures = 0;
  let leaves = null;

  // The work list, read once per run: "newest lots" rows (category 0) first,
  // then deeper per-category history.
  const { results: rows } = await env.DB.prepare(
    `SELECT company_id, category_id, next_page, total_pages, mode FROM dict_crawl
     WHERE done = 0 ORDER BY (category_id != 0), company_id, category_id LIMIT ?`).bind(ROWS_PER_RUN).all();

  for (const row of rows || []) {
    if (budget <= 0) break;
    const { company_id: company, category_id: cat, mode } = row;
    const key = `${company}|${cat}`;
    for (let page = row.next_page; budget > 0; page++) {
      const q = `/items.json?company_id=${company}&is=ended&per_page=${PER_PAGE}&page=${page}${cat ? `&category_id=${cat}` : ''}`;
      let data;
      try { data = await api(q); } catch (e) {
        failures++;
        log(`crawl: ${e.message}`);
        // A permanent refusal (4xx other than 429) would otherwise block this
        // row on every run: close it until discover re-opens it. Anything else
        // is retried next run. Either way the run goes on with the next row.
        if (e.status >= 400 && e.status < 500 && e.status !== 429) {
          st.cursors.set(key, { company, cat, next_page: page, total_pages: row.total_pages ?? null, done: 1 });
          log(`crawl: closed ${key} after HTTP ${e.status}`);
        }
        break;
      }
      budget--; pagesDone++;
      const items = data?.items || [];
      const pag = data?.pagination || {};
      const lastPage = Math.min(pag.total_pages || 0, Math.ceil(RESULT_CAP / PER_PAGE));

      // Dedupe against lots already committed, and lots counted earlier in this run.
      const ids = items.map(it => it.id).filter(Number.isInteger);
      const known = new Set(ids.filter(id => st.items.has(id)));
      if (ids.length) {
        const res = await env.DB.prepare(`SELECT item_id FROM dict_items WHERE item_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
        for (const r of res.results || []) known.add(r.item_id);
      }
      const fresh = items.filter(it => Number.isInteger(it.id) && !known.has(it.id));
      for (const it of fresh) {
        st.items.set(it.id, company);
        for (const [w, n] of lotWords(it)) {
          const k = `${w}\u0001${company}`;
          const v = st.agg.get(k);
          if (v) { v.o += n; v.l += 1; } else st.agg.set(k, { o: n, l: 1 });
        }
      }
      lotsNew += fresh.length;

      // A house with more than the cap gets per-leaf-category rows for deeper
      // history (idempotent; picked up from the next run).
      if (cat === 0 && page === 1 && mode === 'backfill' && (pag.total_entries || 0) > RESULT_CAP) {
        leaves = leaves || await leafCategories();
        const ins = leaves.map(c => env.DB.prepare(
          `INSERT OR IGNORE INTO dict_crawl (company_id, category_id, next_page, done, mode) VALUES (?, ?, 1, 0, 'backfill')`).bind(company, c));
        for (let i = 0; i < ins.length; i += 50) await env.DB.batch(ins.slice(i, i + 50));
      }

      const finished = !items.length || page >= lastPage || (mode === 'refresh' && items.length && !fresh.length);
      st.cursors.set(key, { company, cat, next_page: page + 1, total_pages: pag.total_pages ?? null, done: finished ? 1 : 0 });
      if (finished && cat === 0) st.houses.add(company);
      if (st.agg.size > FLUSH_ENTRIES) written += await commit(env, st);
      await sleep(PAUSE_MS);
      if (finished) break;
    }
  }
  written += await commit(env, st);
  log(`crawl: ${pagesDone} pages, ${lotsNew} new lots, ${written} count rows${failures ? `, ${failures} failed requests` : ''}`);
  return { pages: pagesDone, lots: lotsNew, rows: written, failures };
}

// ─── Compile ────────────────────────────────────────────────────────────────
// House language from its own text: the most frequent of these function words.
const LANG_MARKERS = { och: 'sv', og: 'fx', und: 'fx', and: 'fx', ja: 'fx', y: 'fx', et: 'fx' };

async function houseLanguages(env) {
  const res = await env.DB.prepare(
    `SELECT company_id, word, occ FROM dict_counts WHERE word IN (${Object.keys(LANG_MARKERS).map(() => '?').join(',')})`)
    .bind(...Object.keys(LANG_MARKERS)).all();
  const best = new Map();
  for (const r of res.results || []) {
    const b = best.get(r.company_id);
    if (!b || r.occ > b.occ) best.set(r.company_id, { occ: r.occ, lang: LANG_MARKERS[r.word] });
  }
  const manual = await env.DB.prepare(`SELECT company_id, lang_manual FROM dict_houses WHERE lang_manual IS NOT NULL`).all();
  const lang = new Map([...best].map(([c, b]) => [c, b.lang]));
  for (const r of manual.results || []) lang.set(r.company_id, r.lang_manual);
  return lang;
}

// word → [occ, houses] over a set of houses, keyset-paginated by word.
async function aggregate(env, companies, minHouses) {
  const out = {};
  if (!companies.length) return out;
  const ids = JSON.stringify(companies);
  let after = '';
  for (;;) {
    const res = await env.DB.prepare(
      `SELECT word, SUM(occ) AS occ, COUNT(*) AS houses FROM dict_counts
       WHERE word > ? AND company_id IN (SELECT value FROM json_each(?))
       GROUP BY word HAVING COUNT(*) >= ? ORDER BY word LIMIT 20000`).bind(after, ids, minHouses).all();
    const rows = res.results || [];
    for (const r of rows) out[r.word] = [r.occ, r.houses];
    if (rows.length < 20000) break;
    after = rows[rows.length - 1].word;
  }
  return out;
}

export async function latestPointer(env) {
  const obj = await env.DICT.get(R2_LATEST);
  return obj ? obj.json() : null;
}

export async function compile(env, log, { force = false } = {}) {
  const lang = await houseLanguages(env);
  const sv = [...lang].filter(([, l]) => l === 'sv').map(([c]) => c);
  const fx = [...lang].filter(([, l]) => l === 'fx').map(([c]) => c);
  const lots = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM dict_items`).first())?.n || 0;
  const svWords = await aggregate(env, sv, SV_MIN_HOUSES);
  const fxWords = await aggregate(env, fx, FX_MIN_HOUSES);
  const localRes = await env.DB.prepare(`SELECT word, lots FROM dict_counts WHERE company_id = ? AND lots >= ?`).bind(LOCAL_COMPANY, LOCAL_MIN_LOTS).all();
  const sasLocal = Object.fromEntries((localRes.results || []).map(r => [r.word, r.lots]));

  const prev = await latestPointer(env);
  const version = (prev?.version || 0) + 1;
  const dict = {
    version, built: nowIso(),
    source: 'Auctionet public API v2 (ended lots), crawled by auctionet-spellcheck Worker',
    items: { total: lots }, houses: { sv: sv.length, total: lang.size },
    format: 'word: [occurrences, distinct houses]',
    sv: svWords, fx: fxWords, sas_local: sasLocal,
    compounds: COMPOUNDS, // curated särskrivning pairs ("vit guld" → vitguld), versioned
  };
  const stats = { words_sv: Object.keys(svWords).length, words_fx: Object.keys(fxWords).length, words_local: Object.keys(sasLocal).length, houses_sv: sv.length, houses_fx: fx.length, lots };

  // Sanity: no big drop, and the control words come out right under the
  // extension's own "known" predicate.
  const problems = [];
  for (const k of ['words_sv', 'words_fx', 'words_local', 'lots']) {
    if (prev?.[k] && stats[k] < 0.9 * prev[k]) problems.push(`${k} ${stats[k]} < 90% of v${prev.version} (${prev[k]})`);
  }
  const d = buildDictionary(dict);
  for (const w of CONTROL_KNOWN) if (controlFlag(d, w)) problems.push(`control word flagged: ${w}`);
  for (const [w, fix] of Object.entries(CONTROL_TYPOS)) {
    const f = controlFlag(d, w);
    if (!f) problems.push(`typo not caught: ${w}`);
    else if (f.correction !== fix) problems.push(`typo ${w} → ${f.correction}, not ${fix}`);
  }
  const glued = checkText('Längd18 cm.', d, { ltRejects: { has: () => false } });
  if (!glued.some(f => f.kind === 'formatting')) problems.push('missing space not caught: Längd18');
  const publish = force || problems.length === 0;

  const key = `dictionary/v${version}.json`;
  if (publish) {
    await env.DICT.put(key, JSON.stringify(dict), { httpMetadata: { contentType: 'application/json' } });
    await env.DICT.put(R2_LATEST, JSON.stringify({ version, key, built: dict.built, ...stats }), { httpMetadata: { contentType: 'application/json' } });
  }
  await env.DB.prepare(
    `INSERT INTO dict_versions (version, built_at, words_sv, words_fx, words_local, houses_sv, houses_fx, lots, r2_key, published, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(version) DO UPDATE SET built_at = excluded.built_at, published = excluded.published, note = excluded.note`)
    .bind(publish ? version : -Date.now(), dict.built, stats.words_sv, stats.words_fx, stats.words_local, stats.houses_sv, stats.houses_fx, lots,
      publish ? key : null, publish ? 1 : 0, problems.join('; ') || (force ? 'forced' : null)).run();
  log(`compile: v${version} ${publish ? 'published' : 'NOT published'} ${JSON.stringify(stats)} ${problems.join('; ')}`);
  return { version, published: publish, problems, ...stats };
}

// ─── HTTP ───────────────────────────────────────────────────────────────────
// GET /dictionary/version → latest pointer (+ last failed attempt, if any)
// GET /dictionary         → the latest dictionary JSON (immutable per version)
export async function serveDictionary(env, path, headers) {
  const latest = await latestPointer(env);
  if (!latest) return new Response(JSON.stringify({ error: 'no dictionary published' }), { status: 404, headers: { 'Content-Type': 'application/json', ...headers } });
  if (path === '/dictionary/version') {
    // Public route: only cheap, indexed reads here (no COUNT(*) over every lot;
    // `lots` of the published version is already in the pointer).
    const failed = await env.DB.prepare(
      `SELECT built_at, note FROM dict_versions WHERE published = 0 AND built_at > ? ORDER BY built_at DESC LIMIT 1`).bind(latest.built || '').first();
    const crawl = await env.DB.prepare(`SELECT COUNT(*) AS rows_open FROM dict_crawl WHERE done = 0`).first();
    return new Response(JSON.stringify({ ...latest, last_failed: failed || null, crawl }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ...headers },
    });
  }
  const obj = await env.DICT.get(latest.key);
  if (!obj) return new Response(JSON.stringify({ error: 'dictionary object missing' }), { status: 500, headers: { 'Content-Type': 'application/json', ...headers } });
  return new Response(obj.body, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ETag: `"v${latest.version}"`, 'X-Dictionary-Version': String(latest.version), ...headers },
  });
}
