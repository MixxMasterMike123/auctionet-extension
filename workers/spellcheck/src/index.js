// Spellcheck shared backend — Cloudflare Worker + D1
//
// Replaces the previous Supabase-backed shared spellcheck store.
// Three resources, all keyed by simple lookups (no relational joins):
//   - /cache     : per-item spellcheck results, keyed by item_id + text_hash
//   - /ignored   : per-item "ignore all errors" flags
//   - /whitelist : self-healing word whitelist (Phase 3)
//   - /published-scan : spellcheck of the house's live lots (src/published.js)
//
// Auth model: shared bearer token, opt-in via the SPELLCHECK_API_TOKEN secret.
//   - Secret SET   → every request except OPTIONS and GET / or /health must
//                    carry `Authorization: Bearer <token>`, else 401. The
//                    extension sends it from chrome.storage.local
//                    `spellcheckWorkerToken` (popup field).
//   - Secret UNSET → legacy open mode (public reads, open writes) so the Worker
//                    can be deployed before every install has the token. /health
//                    then returns `X-Spellcheck-Auth: open` to make this visible.
// Either way, writes are rate-limited per IP and strictly shape/size-validated,
// and GET /whitelist only exposes `added_by` (employee names) to authenticated
// callers. Rollout: distribute the token via the popup FIRST, then set the
// secret (see README "Authentication & rollout").

import { discover, crawl, compile, serveDictionary } from './dictionary.js';
import { postEvents, getSummary, getSuppressions, postSuppression, deleteSuppression, getConfig, postConfig, postSeen, getRuleStats } from './pub.js';
import { publishedScan, publishedCron, getPublishedResults, PUBLISHED_CRON } from './published.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
  'Access-Control-Expose-Headers': 'X-Spellcheck-Auth',
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(data === null ? '' : JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extraHeaders },
  });
}

function err(message, status = 400) {
  return json({ error: message }, status);
}

// ─── Per-IP rate limiting (best-effort, in-memory per isolate) ──────────────
// Writes only. Cheap token-bucket keyed by client IP. Not perfectly global
// (one bucket per Worker isolate), but enough to stop accidental spam loops.
const RATE_LIMIT = { windowMs: 60_000, maxWrites: 120 }; // 120 writes/min/IP/isolate
const buckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now - b.start >= RATE_LIMIT.windowMs) {
    b = { start: now, count: 0 };
    buckets.set(ip, b);
  }
  b.count++;
  // Opportunistic cleanup so the Map can't grow unbounded.
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) {
      if (now - v.start >= RATE_LIMIT.windowMs) buckets.delete(k);
    }
  }
  return b.count > RATE_LIMIT.maxWrites;
}

// ─── Validation helpers ─────────────────────────────────────────────────────
const MAX_BODY_BYTES = 262144; // 256 KB — reject larger POST bodies with 413
const MAX_LIST_ROWS = 5000;    // hard cap on GET /ignored and GET /whitelist

function isPosInt(v) {
  return Number.isInteger(v) && v > 0;
}

function isBoundedStr(v, max) {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}

// Validates and normalizes a results array. Each entry must be
// {word: 1..100 chars, correction: 1..100 chars}. Extra keys are STRIPPED
// (not rejected) so a newer client adding fields can't break cache writes,
// but nothing beyond word/correction is ever persisted.
// Returns the sanitized array, or null if invalid.
function sanitizeResults(r) {
  if (!Array.isArray(r) || r.length > 500) return null;
  const out = [];
  for (const e of r) {
    if (!e || typeof e !== 'object') return null;
    if (!isBoundedStr(e.word, 100) || !isBoundedStr(e.correction, 100)) return null;
    out.push({ word: e.word, correction: e.correction });
  }
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

// ─── Route handlers ─────────────────────────────────────────────────────────

async function getCache(db, url) {
  const itemId = Number(url.searchParams.get('item_id'));
  const hash = url.searchParams.get('hash');
  if (!isPosInt(itemId) || !hash) return err('item_id and hash required');
  const row = await db
    .prepare('SELECT text_hash, results FROM spellcheck_cache WHERE item_id = ?')
    .bind(itemId)
    .first();
  if (!row || row.text_hash !== hash) return json(null, 404);
  // Stored as JSON string; return parsed for convenience.
  let results = [];
  try { results = JSON.parse(row.results); } catch { /* keep [] */ }
  return json({ item_id: itemId, text_hash: row.text_hash, results });
}

async function postCache(db, body) {
  const itemId = Number(body.item_id);
  const textHash = body.text_hash;
  const results = sanitizeResults(body.results ?? []);
  if (!isPosInt(itemId)) return err('item_id must be a positive integer');
  if (!isBoundedStr(textHash, 64)) return err('text_hash required (1-64 chars)');
  if (!results) return err('results must be an array of {word, correction} (1-100 chars each)');
  const checkedBy = typeof body.checked_by === 'string' && body.checked_by.trim()
    ? body.checked_by.trim().slice(0, 80)
    : null;
  await db
    .prepare(
      `INSERT INTO spellcheck_cache (item_id, text_hash, results, checked_at, checked_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         text_hash = excluded.text_hash,
         results   = excluded.results,
         checked_at = excluded.checked_at,
         checked_by = excluded.checked_by`
    )
    .bind(itemId, textHash, JSON.stringify(results), nowIso(), checkedBy)
    .run();
  return json({ ok: true });
}

async function getIgnored(db) {
  const { results } = await db
    .prepare(`SELECT item_id FROM spellcheck_ignored LIMIT ${MAX_LIST_ROWS}`)
    .all();
  return json((results || []).map((r) => r.item_id));
}

async function postIgnored(db, body) {
  const itemId = Number(body.item_id);
  if (!isPosInt(itemId)) return err('item_id must be a positive integer');
  await db
    .prepare(
      `INSERT INTO spellcheck_ignored (item_id, ignored_at) VALUES (?, ?)
       ON CONFLICT(item_id) DO NOTHING`
    )
    .bind(itemId, nowIso())
    .run();
  return json({ ok: true });
}

async function deleteIgnored(db, url) {
  const itemId = Number(url.searchParams.get('item_id'));
  if (!isPosInt(itemId)) return err('item_id required');
  await db.prepare('DELETE FROM spellcheck_ignored WHERE item_id = ?').bind(itemId).run();
  return json({ ok: true });
}

// `authed` is true only when the token is configured AND the caller presented
// it; `added_by` (employee names) is omitted otherwise (open mode).
async function getWhitelist(db, url, authed) {
  const status = url.searchParams.get('status') || 'active';
  if (!['active', 'pending', 'rejected', 'all'].includes(status)) {
    return err('invalid status');
  }
  const cols = authed
    ? 'word, ignore_count, status, added_by, added_at, promoted_at'
    : 'word, ignore_count, status, added_at, promoted_at';
  // LIMIT is a hard cap (MAX_LIST_ROWS) so the response can't grow unbounded.
  const stmt =
    status === 'all'
      ? db.prepare(`SELECT ${cols} FROM spellcheck_whitelist ORDER BY added_at DESC LIMIT ${MAX_LIST_ROWS}`)
      : db
          .prepare(`SELECT ${cols} FROM spellcheck_whitelist WHERE status = ? ORDER BY added_at DESC LIMIT ${MAX_LIST_ROWS}`)
          .bind(status);
  const { results } = await stmt.all();
  return json(results || []);
}

// Promotion thresholds: a word flips pending → active once enough independent
// dismissals accumulate. Confidence comes from the flag's suggestion shape:
//   - 'different-word'  (e.g. bemålning→oljemålning): near-certain false
//     positive ⇒ promote on the FIRST dismissal.
//   - 'near-edit'       (e.g. byrä→byrå): could be a real typo someone is
//     skipping ⇒ require several independent dismissals before going global.
const PROMOTE_AT_NEAR_EDIT = 3;
const PROMOTE_AT_DIFFERENT_WORD = 1;

async function postWhitelist(db, body) {
  const raw = typeof body.word === 'string' ? body.word.trim().toLowerCase() : '';
  if (!raw || raw.length > 100) return err('word required (1-100 chars)');
  // Only allow letter-ish tokens (incl. Swedish + common diacritics + hyphen),
  // or up to four of them with single spaces: a särskrivning phrase approved as
  // written ("vit guld", "vit och rödguld", "vit och röd guld") is whitelisted
  // as the phrase, never word by word.
  if (!/^[\p{L}][\p{L}\-'.]*(?: [\p{L}][\p{L}\-'.]*){0,3}$/u.test(raw)) return err('word has invalid characters');
  const promoteAt =
    body.confidence === 'different-word' ? PROMOTE_AT_DIFFERENT_WORD : PROMOTE_AT_NEAR_EDIT;
  // added_by is free-text (employee name from the page) — bound as a parameter
  // (no injection) but capped to keep rows sane.
  const addedBy = typeof body.added_by === 'string' && body.added_by.trim()
    ? body.added_by.trim().slice(0, 80)
    : null;
  // seed:true pre-loads a known-good word straight to 'active' (bulk dictionary
  // seeding). Doesn't clobber a word a human already decided on (active/rejected).
  const seed = body.seed === true;
  await db
    .prepare(
      `INSERT INTO spellcheck_whitelist (word, ignore_count, status, added_by, added_at, promoted_at)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(word) DO UPDATE SET ignore_count = ignore_count + 1`
    )
    .bind(raw, seed ? 'active' : 'pending', addedBy, nowIso(), seed ? nowIso() : null)
    .run();
  // Auto-promote if this confidence's threshold is reached and not already decided.
  await db
    .prepare(
      `UPDATE spellcheck_whitelist
       SET status = 'active', promoted_at = ?
       WHERE word = ? AND status = 'pending' AND ignore_count >= ?`
    )
    .bind(nowIso(), raw, promoteAt)
    .run();
  const row = await db
    .prepare('SELECT word, ignore_count, status FROM spellcheck_whitelist WHERE word = ?')
    .bind(raw)
    .first();
  return json(row);
}

// Manually set a word's status (review view): 'active' (promote), 'rejected'
// (this word IS a real typo — stop whitelisting it), or 'pending' (un-decide).
async function setWhitelistStatus(db, body) {
  const raw = typeof body.word === 'string' ? body.word.trim().toLowerCase() : '';
  const status = body.status;
  if (!raw) return err('word required');
  if (!['active', 'rejected', 'pending'].includes(status)) return err('invalid status');
  const promotedAt = status === 'active' ? nowIso() : null;
  const res = await db
    .prepare('UPDATE spellcheck_whitelist SET status = ?, promoted_at = ? WHERE word = ?')
    .bind(status, promotedAt, raw)
    .run();
  if (!res.meta || res.meta.changes === 0) return err('word not found', 404);
  return json({ ok: true, word: raw, status });
}

// ─── Published lots (src/published.js) ──────────────────────────────────────
// POST /published-scan/run { item_id? }: runs now, synchronously. Kept alive
// with waitUntil if the caller goes away, so the run still finishes and
// records itself.
async function runPublishedScan(env, ctx, body) {
  let itemId = null;
  if (body.item_id !== undefined && body.item_id !== null) {
    itemId = Number(body.item_id);
    if (!isPosInt(itemId)) return err('item_id must be a positive integer');
  }
  const scan = publishedScan(env, (m) => console.log(`[published] ${m}`), { itemId, kind: itemId ? 'item' : 'manual' });
  ctx?.waitUntil?.(scan.catch(() => {}));
  const res = await scan;
  if (res.ok) return json({ ok: true, run: res.run });
  if (res.status === 409) return err('already running', 409);
  if (res.status === 429) return err('too soon', 429);
  if (res.status === 502) return json({ ok: false, error: 'auctionet api unavailable' }, 502);
  return json({ ok: false, error: 'scan failed' }, 500);
}

// GET /published-scan/results?now=ISO — `now` only moves the time windows
// (weekend, last 7 days, weeks) for tests and simulation; it changes no data.
async function getPublishedScanResults(db, url) {
  let now = new Date();
  const param = url.searchParams.get('now');
  if (param) {
    const t = Date.parse(param);
    if (!Number.isFinite(t)) return err('now must be an ISO date');
    now = new Date(t);
  }
  return json(await getPublishedResults(db, { now }));
}

// Bearer token check in constant time: both sides are hashed first, so the
// comparison never short-circuits on the first differing byte (or on length).
async function bearerMatches(request, secret) {
  if (!secret) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(request.headers.get('authorization') || '')),
    crypto.subtle.digest('SHA-256', enc.encode(`Bearer ${secret}`)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// ─── Entry point ────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const db = env.DB;

    if (!db) return err('D1 binding "DB" missing', 500);

    // Health / root — always public. Signals open mode when no token is set.
    const token = env.SPELLCHECK_API_TOKEN || '';
    if ((path === '/' || path === '/health') && request.method === 'GET') {
      return json(
        { ok: true, service: 'spellcheck', time: nowIso() },
        200,
        token ? {} : { 'X-Spellcheck-Auth': 'open' }
      );
    }

    // Consensus dictionary — always public reads (BUILD-SPEC §8).
    if ((path === '/dictionary' || path === '/dictionary/version') && request.method === 'GET') {
      if (!env.DICT) return err('R2 binding "DICT" missing', 500);
      return serveDictionary(env, path, CORS);
    }
    // Manual dictionary jobs — gated by their own secret, never open.
    if (path === '/dictionary/admin' && request.method === 'POST') {
      if (!(await bearerMatches(request, env.DICT_ADMIN_TOKEN))) return err('unauthorized', 401);
      let b = {};
      try { b = await request.json(); } catch { /* empty body */ }
      const lines = [];
      const log = m => lines.push(m);
      try {
        let result;
        if (b.job === 'discover') result = await discover(env, log);
        else if (b.job === 'crawl') result = await crawl(env, log, { pages: Math.min(Number(b.pages) || 20, 200) });
        else if (b.job === 'compile') result = await compile(env, log, { force: b.force === true });
        else return err('job must be discover | crawl | compile');
        return json({ ok: true, result, log: lines });
      } catch (e) {
        console.error(`[dictionary/admin] ${e.message}`);
        return json({ ok: false, error: 'job failed', log: lines }, 500);
      }
    }

    // Raising the Publiceringskontroll rule level is a policy decision: admin token only.
    if (path === '/config' && request.method === 'POST') {
      if (!(await bearerMatches(request, env.DICT_ADMIN_TOKEN))) return err('unauthorized', 401);
      let b = {};
      try { b = await request.json(); } catch { /* empty body */ }
      return await postConfig(db, b, json, err);
    }

    // Auth: enforced only when the secret is configured (safe rollout).
    const authed = await bearerMatches(request, token);
    if (token && !authed) return err('unauthorized', 401);

    // Rate-limit writes only.
    const isWrite = request.method === 'POST' || request.method === 'DELETE';
    if (isWrite) {
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (rateLimited(ip)) return err('rate limited', 429);
    }

    let body = {};
    if (request.method === 'POST') {
      // Size guard before parsing: trust Content-Length when present, and
      // re-check the actual length (covers chunked bodies without the header).
      const declared = Number(request.headers.get('content-length') || 0);
      if (declared > MAX_BODY_BYTES) return err('payload too large', 413);
      let raw;
      try {
        raw = await request.text();
      } catch {
        return err('invalid body');
      }
      if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
        return err('payload too large', 413);
      }
      try {
        body = JSON.parse(raw);
      } catch {
        return err('invalid JSON body');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return err('JSON body must be an object');
      }
    }

    try {
      if (path === '/cache') {
        if (request.method === 'GET') return await getCache(db, url);
        if (request.method === 'POST') return await postCache(db, body);
      } else if (path === '/ignored') {
        if (request.method === 'GET') return await getIgnored(db);
        if (request.method === 'POST') return await postIgnored(db, body);
        if (request.method === 'DELETE') return await deleteIgnored(db, url);
      } else if (path === '/whitelist') {
        if (request.method === 'GET') return await getWhitelist(db, url, authed);
        if (request.method === 'POST') return await postWhitelist(db, body);
      } else if (path === '/whitelist/status') {
        if (request.method === 'POST') return await setWhitelistStatus(db, body);
      } else if (path === '/config') {
        if (request.method === 'GET') return await getConfig(db, json);
      } else if (path === '/pub/seen') {
        if (request.method === 'POST') return await postSeen(db, body, json, err);
      } else if (path === '/pub/rules') {
        if (request.method === 'GET') return await getRuleStats(db, url, json);
      } else if (path === '/pub/events') {
        if (request.method === 'POST') return await postEvents(db, body, json, err);
      } else if (path === '/pub/summary') {
        if (request.method === 'GET') return await getSummary(db, url, json);
      } else if (path === '/pub/suppress') {
        if (request.method === 'GET') return await getSuppressions(db, json);
        if (request.method === 'POST') return await postSuppression(db, body, json, err);
        if (request.method === 'DELETE') return await deleteSuppression(db, url, json, err);
      } else if (path === '/published-scan/run') {
        if (request.method === 'POST') return await runPublishedScan(env, ctx, body);
      } else if (path === '/published-scan/results') {
        if (request.method === 'GET') return await getPublishedScanResults(db, url);
      } else {
        return err('not found', 404);
      }
      return err('method not allowed', 405);
    } catch (e) {
      // Details to the log only: D1 messages name tables and columns.
      console.error(`[spellcheck] ${request.method} ${path}: ${e.message}`);
      return err('server error', 500);
    }
  },

  // Cron jobs (wrangler.toml [triggers]): hourly crawl, nightly compile, weekly
  // discover, and the published-lots scan (06:30 and 12:30 Stockholm time).
  async scheduled(event, env, ctx) {
    const log = m => console.log(`[dictionary] ${m}`);
    // The published-lots trigger fires at both UTC candidates of each Stockholm
    // time; publishedCron runs only the one that is 06:xx/12:xx there (DST-correct).
    const published = (e) => publishedCron(e, m => console.log(`[published] ${m}`), event.scheduledTime);
    // Must match wrangler.toml [triggers]; an unknown schedule is an error, not a crawl.
    const job = { '40 2 * * *': compile, '20 3 * * 1': discover, '7 * * * *': crawl, [PUBLISHED_CRON]: published }[event.cron];
    if (!job) { console.error(`[cron] unknown cron "${event.cron}": update scheduled() in src/index.js`); return; }
    ctx.waitUntil(job(env, log).catch(e => console.error(`[cron] ${event.cron} failed: ${e.message}`)));
  },
};
