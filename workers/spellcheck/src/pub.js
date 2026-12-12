// Publiceringskontroll: reviewer events, weekly summary and per-item
// suppressions (PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md §5–6).
//
//   POST   /pub/events     { events: [{ item_id, event, rule_id?, word?, suggested?, estimate?, user? }] }
//   GET    /pub/summary    ?weeks=6 → per-week team totals and per-rule counts (no names)
//   GET    /pub/suppress   → [{ item_id, kind }]
//   POST   /pub/suppress   { item_id, kind: 'images' }
//   DELETE /pub/suppress   ?item_id=&kind=images

import { normalizeRules, presetOf, RULE_PRESETS, RULE_KEYS, LEVEL_KEYS, MEASURE_TAGS } from '../../../modules/pubscan-rules.js';

const EVENTS = new Set(['fix', 'confirm', 'skip', 'ignore_item', 'ignore_images', 'resolved']);
const KINDS = new Set(['images']);
const MAX_EVENTS = 200;

const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const posInt = v => Number.isInteger(v) && v > 0;

export function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - yearStart) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

export async function postEvents(db, body, json, err) {
  const list = Array.isArray(body.events) ? body.events : [body];
  if (!list.length || list.length > MAX_EVENTS) return err(`events: 1–${MAX_EVENTS} required`);
  const now = new Date();
  const at = now.toISOString();
  const week = isoWeek(now);
  const stmts = [];
  for (const e of list) {
    if (!e || !posInt(e.item_id) || !EVENTS.has(e.event)) return err('each event needs item_id and a valid event');
    const sql = e.event === 'resolved'
      ? `INSERT OR IGNORE INTO pub_fix_events (item_id, event, rule_id, word, suggested, estimate, user, at, week) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      : `INSERT INTO pub_fix_events (item_id, event, rule_id, word, suggested, estimate, user, at, week) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    stmts.push(db.prepare(sql).bind(
      e.item_id, e.event, str(e.rule_id, 40) || '', (str(e.word, 100) || '').toLowerCase(), str(e.suggested, 100),
      Number.isFinite(e.estimate) ? Math.round(e.estimate) : null, str(e.user, 80), at, week));
  }
  await db.batch(stmts);
  return json({ ok: true, stored: stmts.length });
}

// Team totals only — never per person (product decision 2026-12-12).
export async function getSummary(db, url, json) {
  const weeks = Math.min(Math.max(parseInt(url.searchParams.get('weeks') || '6', 10) || 6, 1), 26);
  const res = await db.prepare(
    `SELECT week, event, rule_id, COUNT(*) AS n FROM pub_fix_events
     WHERE week IN (SELECT DISTINCT week FROM pub_fix_events ORDER BY week DESC LIMIT ?)
     GROUP BY week, event, rule_id`).bind(weeks).all();
  const out = {};
  for (const r of res.results || []) {
    const w = out[r.week] || (out[r.week] = { week: r.week, resolved: 0, rules: {} });
    if (r.event === 'resolved') w.resolved += r.n;
    const rule = w.rules[r.rule_id || 'item'] || (w.rules[r.rule_id || 'item'] = {});
    rule[r.event] = (rule[r.event] || 0) + r.n;
  }
  return json({ current: isoWeek(), weeks: Object.values(out).sort((a, b) => (a.week < b.week ? 1 : -1)) });
}

export async function getSuppressions(db, json) {
  const res = await db.prepare(`SELECT item_id, kind FROM pub_suppressions ORDER BY created_at DESC LIMIT 5000`).all();
  return json(res.results || []);
}

export async function postSuppression(db, body, json, err) {
  if (!posInt(body.item_id) || !KINDS.has(body.kind)) return err('item_id and kind (images) required');
  await db.prepare(`INSERT OR IGNORE INTO pub_suppressions (item_id, kind, created_at) VALUES (?, ?, ?)`)
    .bind(body.item_id, body.kind, new Date().toISOString()).run();
  return json({ ok: true });
}

export async function deleteSuppression(db, url, json, err) {
  const id = parseInt(url.searchParams.get('item_id') || '', 10);
  const kind = url.searchParams.get('kind') || '';
  if (!posInt(id) || !KINDS.has(kind)) return err('item_id and kind required');
  await db.prepare(`DELETE FROM pub_suppressions WHERE item_id = ? AND kind = ?`).bind(id, kind).run();
  return json({ ok: true });
}

// ─── Shared rule switches (one setting for every machine) ────────────────────
//   GET  /config   → { rules, preset, ruleLevel, updated_at }
//                    rules: { gold_weight, desc_short, photos, split_compound },
//                    each false (off) or a whole number of kr (on from that
//                    estimate; 0 = every item). preset: the level 1–5 the level
//                    switches match, or null for a mix. ruleLevel: for extensions
//                    from before the switches — the highest level the switches
//                    cover, so they never enforce more than is switched on.
//   POST /config   { ruleLevel: 1–5 }      apply a level's preset (other switches kept)
//                  { rules: { photos: 10000, … } }   change single switches
//                  — DICT_ADMIN_TOKEN only (checked in index.js)
// The presets and defaults live in modules/pubscan-rules.js, shared with the extension.
async function currentConfig(db) {
  const { results } = await db.prepare(`SELECT key, value, updated_at FROM pub_config WHERE key IN ('rules', 'ruleLevel')`).all();
  const row = k => (results || []).find(r => r.key === k);
  const stored = row('rules'), legacy = row('ruleLevel');
  let rules = null;
  if (stored) {
    try {
      const v = JSON.parse(stored.value);
      if (v && typeof v === 'object' && !Array.isArray(v)) rules = normalizeRules(v); // anything else: fall back to the legacy row
    } catch { rules = null; }
  }
  if (!rules) rules = normalizeRules(legacy ? Number(legacy.value) : 1);
  return { rules, updated_at: (stored || legacy)?.updated_at || null };
}

const covers = (on, preset) => preset === false || (on !== false && on <= preset);
function configBody(rules, updated_at) {
  const preset = presetOf(rules);
  let floor = 1;
  for (let lvl = 2; lvl <= 5; lvl++) if (LEVEL_KEYS.every(k => covers(rules[k], RULE_PRESETS[lvl].rules[k]))) floor = lvl;
  return { rules, preset, ruleLevel: preset ?? floor, updated_at };
}

export async function getConfig(db, json) {
  const { rules, updated_at } = await currentConfig(db);
  return json(configBody(rules, updated_at));
}

export async function postConfig(db, body, json, err) {
  const level = body?.ruleLevel, changes = body?.rules;
  if (level === undefined && changes === undefined) return err('send { ruleLevel: 1–5 } and/or { rules: { … } }');
  if (level !== undefined && (!Number.isInteger(level) || level < 1 || level > 5)) return err('ruleLevel must be an integer 1–5');
  if (changes !== undefined) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) return err('rules must be an object');
    for (const [k, v] of Object.entries(changes)) {
      if (!RULE_KEYS.includes(k)) return err(`unknown rule: ${k} (known: ${RULE_KEYS.join(', ')})`);
      if (!(v === false || v === true || (Number.isInteger(v) && v >= 0 && v <= 10000000))) return err(`${k}: false, true or a whole number of kr`);
    }
  }
  const { rules: now } = await currentConfig(db);
  const rules = normalizeRules({ ...now, ...(level !== undefined ? RULE_PRESETS[level].rules : {}), ...(changes || {}) });
  const at = new Date().toISOString();
  const out = configBody(rules, at);
  // The legacy 'ruleLevel' row follows along, so rolling the Worker back to a
  // version without switches never resurrects an old level.
  const upsert = `INSERT INTO pub_config (key, value, updated_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`;
  await db.batch([
    db.prepare(upsert).bind('rules', JSON.stringify(rules), at),
    db.prepare(upsert).bind('ruleLevel', String(out.ruleLevel), at),
  ]);
  return json(out);
}

// ─── What the not-yet-active rules would have caught ────────────────────────
//   POST /pub/seen   { items: [{ item_id, tags: ['seg_all', 'seg_gold', 'gold_weight', …],
//                                    pairs?: [{ pair: 'vit guld', candidate: 'vitguld' }] }] }
//                    Each (item, tag) and (item, pair) counts once, when first seen.
//                    pairs: log-only generic särskrivning hits, for review.
//   GET  /pub/rules  ?days=30 → { days, since, counts: { tag: n }, pairs: [{ pair, candidate, items }] }
const PAIR_RE = /^\p{L}{2,30} \p{L}{2,30}$/u, CANDIDATE_RE = /^\p{L}{4,60}$/u;
const MAX_SEEN_ITEMS = 200, MAX_TAGS = 20, MAX_PAIRS = 10;

export async function postSeen(db, body, json, err) {
  const list = Array.isArray(body?.items) ? body.items : [];
  if (!list.length || list.length > MAX_SEEN_ITEMS) return err(`items: 1–${MAX_SEEN_ITEMS} required`);
  const now = new Date();
  const at = now.toISOString(), week = isoWeek(now);
  // Only known tags (MEASURE_TAGS) and well-formed pairs are stored; anything
  // else is skipped, not refused, so a newer or older client never gets stuck
  // retrying a batch the Worker will never accept.
  const stmts = [], pairStmts = [];
  let skipped = 0;
  for (const it of list) {
    if (!it || !posInt(it.item_id) || !Array.isArray(it.tags) || it.tags.length > MAX_TAGS) return err('each item needs item_id and up to 20 tags');
    for (const tag of new Set(it.tags)) {
      if (!MEASURE_TAGS.has(tag)) { skipped++; continue; }
      stmts.push(db.prepare(`INSERT OR IGNORE INTO pub_rule_seen (item_id, tag, week, at) VALUES (?, ?, ?, ?)`).bind(it.item_id, tag, week, at));
    }
    const pairs = Array.isArray(it.pairs) ? it.pairs.slice(0, MAX_PAIRS) : [];
    for (const p of pairs) {
      const pair = typeof p?.pair === 'string' ? p.pair.toLowerCase() : '', cand = typeof p?.candidate === 'string' ? p.candidate.toLowerCase() : '';
      if (!PAIR_RE.test(pair) || !CANDIDATE_RE.test(cand)) { skipped++; continue; }
      pairStmts.push(db.prepare(`INSERT OR IGNORE INTO pub_pair_seen (item_id, pair, candidate, week, at) VALUES (?, ?, ?, ?, ?)`).bind(it.item_id, pair, cand, week, at));
    }
  }
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500));
  // Pairs in their own batches: if pub_pair_seen is missing (Worker deployed
  // before schema-pub.sql), the tag counts above are still stored.
  let pairsStored = true;
  try { for (let i = 0; i < pairStmts.length; i += 500) await db.batch(pairStmts.slice(i, i + 500)); }
  catch (e) { pairsStored = false; console.error(`[pub/seen] pairs not stored: ${e.message}`); }
  return json({ ok: true, rows: stmts.length + (pairsStored ? pairStmts.length : 0), skipped });
}

export async function getRuleStats(db, url, json) {
  const days = Math.min(365, Math.max(7, parseInt(url.searchParams.get('days'), 10) || 30));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const { results } = await db.prepare(`SELECT tag, COUNT(*) AS n FROM pub_rule_seen WHERE at >= ? GROUP BY tag`).bind(since).all();
  let pairs = [];
  try {
    const top = await db.prepare(`SELECT pair, candidate, COUNT(*) AS items FROM pub_pair_seen WHERE at >= ?
                                  GROUP BY pair, candidate ORDER BY items DESC, pair LIMIT 25`).bind(since).all();
    pairs = top.results || [];
  } catch (e) { console.error(`[pub/rules] pairs unavailable: ${e.message}`); } // table not created yet
  return json({ days, since, counts: Object.fromEntries((results || []).map(r => [r.tag, r.n])), pairs });
}
