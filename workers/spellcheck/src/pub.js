// Publiceringskontroll: reviewer events, weekly summary and per-item
// suppressions (PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md §5–6).
//
//   POST   /pub/events     { events: [{ item_id, event, rule_id?, word?, suggested?, estimate?, user? }] }
//   GET    /pub/summary    ?weeks=6 → per-week team totals and per-rule counts (no names)
//   GET    /pub/suppress   → [{ item_id, kind }]
//   POST   /pub/suppress   { item_id, kind: 'images' }
//   DELETE /pub/suppress   ?item_id=&kind=images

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

// ─── Shared rule level (one setting for every machine) ──────────────────────
//   GET  /config   → { ruleLevel, updated_at }        (default 1)
//   POST /config   { ruleLevel: 1–5 }  — DICT_ADMIN_TOKEN only (checked in index.js)
export async function getConfig(db, json) {
  const row = await db.prepare(`SELECT value, updated_at FROM pub_config WHERE key = 'ruleLevel'`).first();
  const level = row ? Number(row.value) : 1;
  return json({ ruleLevel: Number.isInteger(level) && level >= 1 && level <= 5 ? level : 1, updated_at: row?.updated_at || null });
}

export async function postConfig(db, body, json, err) {
  const level = body?.ruleLevel;
  if (!Number.isInteger(level) || level < 1 || level > 5) return err('ruleLevel must be an integer 1–5');
  const at = new Date().toISOString();
  await db.prepare(`INSERT INTO pub_config (key, value, updated_at) VALUES ('ruleLevel', ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(String(level), at).run();
  return json({ ruleLevel: level, updated_at: at });
}

// ─── What the not-yet-active rules would have caught ────────────────────────
//   POST /pub/seen   { items: [{ item_id, tags: ['seg_all', 'seg_gold', 'gold_weight', …] }] }
//                    Each (item, tag) counts once, in the week it was first seen.
//   GET  /pub/rules  ?days=30 → { days, since, counts: { tag: n } }
const TAG_RE = /^[a-z0-9_]{1,40}$/;
const MAX_SEEN_ITEMS = 200, MAX_TAGS = 20;

export async function postSeen(db, body, json, err) {
  const list = Array.isArray(body?.items) ? body.items : [];
  if (!list.length || list.length > MAX_SEEN_ITEMS) return err(`items: 1–${MAX_SEEN_ITEMS} required`);
  const now = new Date();
  const at = now.toISOString(), week = isoWeek(now);
  const stmts = [];
  for (const it of list) {
    if (!it || !posInt(it.item_id) || !Array.isArray(it.tags) || it.tags.length > MAX_TAGS) return err('each item needs item_id and up to 20 tags');
    for (const tag of new Set(it.tags)) {
      if (typeof tag !== 'string' || !TAG_RE.test(tag)) return err(`bad tag: ${String(tag).slice(0, 40)}`);
      stmts.push(db.prepare(`INSERT OR IGNORE INTO pub_rule_seen (item_id, tag, week, at) VALUES (?, ?, ?, ?)`).bind(it.item_id, tag, week, at));
    }
  }
  for (let i = 0; i < stmts.length; i += 500) await db.batch(stmts.slice(i, i + 500));
  return json({ ok: true, rows: stmts.length });
}

export async function getRuleStats(db, url, json) {
  const days = Math.min(365, Math.max(7, parseInt(url.searchParams.get('days'), 10) || 30));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const { results } = await db.prepare(`SELECT tag, COUNT(*) AS n FROM pub_rule_seen WHERE at >= ? GROUP BY tag`).bind(since).all();
  return json({ days, since, counts: Object.fromEntries((results || []).map(r => [r.tag, r.n])) });
}
