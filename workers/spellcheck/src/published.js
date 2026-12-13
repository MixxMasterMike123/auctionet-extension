// Published lots: spellcheck of Stadsauktion Sundsvall's LIVE lots on auctionet.com.
//
// The extension's Publiceringskontroll checks the unpublished queue; this job
// catches what slipped through (over a weekend, say). Twice a day (06:30 and
// 12:30 Stockholm time, weekends included) it reads every live lot from the
// public API and runs the same rule chain as the extension's scanner
// (publication-scanner-bg.js → consensusSpellcheck):
//   checkText (consensus dictionary from R2, curated map, shared whitelist and
//   rejected words, LanguageTool as confirmer in `allRejected` mode)
//   → spellIssue → levelIssues with the shared rule switches (GET /config).
// Only spelling is in scope. Red issues (Stavfel, missing space, särskrivning,
// missing hyphen, curated corrections) are shown; grey "Kontrollera" is kept
// with the row (grey_json) and logged, never shown.
//
// Tables (schema-pub.sql):
//   pub_live_issues  one row per lot that has ever had a red issue:
//                    open | fixed | cleared | ended (see nextRow)
//   pub_live_texts   LanguageTool words per lot and text hash: only new or
//                    changed lots are sent
//   pub_live_runs    one row per run: lock, last run, last successful run
//
// Routes (index.js, after the general auth check):
//   POST /published-scan/run      { item_id? } → { ok, run } | 409 | 429 | 502
//   GET  /published-scan/results  ?now=ISO (tests/simulation only) → getPublishedResults

import { buildDictionary, checkText, joinCheckFields, CHECK_VERSION } from '../../../modules/consensus-spellcheck.js';
import { spellIssue, levelIssues } from '../../../modules/pubscan-rules.js';
import { SwedishSpellChecker } from '../../../modules/swedish-spellchecker.js';
import { api, UA, latestPointer } from './dictionary.js';
import { getConfig, isoWeek } from './pub.js';

const COMPANY_ID = 48;                 // Stadsauktion Sundsvall
const PER_PAGE = 200;
const MAX_PAGES = 50;                  // the API returns at most 10 000 results
const PAGE_PAUSE_MS = 300;             // politeness between API pages
const LT_URL = 'https://api.languagetool.org/v2/check';
const LT_BATCH_BYTES = 18000;          // text per request; the free API allows 20 KB
const LT_MAX_PER_MIN = 20;             // free API: 20 requests …
const LT_BYTES_PER_MIN = 75000;        // … and about 75 KB per minute
const LT_GAP_MS = 3000;                // spread requests out (20/min)
const LT_TIMEOUT_MS = 30000;
const LT_CACHE_VERSION = 'lt1';        // bump when the LanguageTool request changes
const LOCK_MS = 10 * 60 * 1000;        // an unfinished run younger than this holds the lock
const MANUAL_GAP_MS = 60 * 1000;       // manual runs: at most one per minute
const ITEM_GAP_MS = 5 * 1000;          // single-lot rechecks: one per 5 s (several lots fixed in a row)
const PUBLISHED_VERSION = 1;           // bump when a change here can make an existing flag disappear
const DAY_MS = 86400000;
const TZ = 'Europe/Stockholm';
const RUN_HOURS = new Set([6, 12]);    // Stockholm-local hours the cron really runs

// UTC 04:30/05:30 and 10:30/11:30: one of each pair is 06:30/12:30 in Stockholm,
// winter or summer. publishedCron() skips the other one.
export const PUBLISHED_CRON = '30 4,5,10,11 * * *';

const realSleep = ms => new Promise(r => setTimeout(r, ms));
const publicError = (message, status = 500) => Object.assign(new Error(message), { public: true, status });
const parseJson = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

// ─── Lot text (pure) ─────────────────────────────────────────────────────────

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '­',
  ndash: '–', mdash: '—', hellip: '…', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', times: '×', deg: '°', frac12: '½', frac14: '¼', frac34: '¾',
  middot: '·', bull: '•', copy: '©', reg: '®', euro: '€', sect: '§', prime: '′', Prime: '″',
  aring: 'å', Aring: 'Å', auml: 'ä', Auml: 'Ä', ouml: 'ö', Ouml: 'Ö', uuml: 'ü', Uuml: 'Ü',
  eacute: 'é', Eacute: 'É', egrave: 'è', Egrave: 'È', ecirc: 'ê', euml: 'ë', aacute: 'á', agrave: 'à',
  acirc: 'â', iacute: 'í', iuml: 'ï', oacute: 'ó', ocirc: 'ô', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç',
  oslash: 'ø', Oslash: 'Ø', aelig: 'æ', AElig: 'Æ', szlig: 'ß',
};

// One pass, so "&amp;lt;" becomes "&lt;" (text), never "<".
export function decodeEntities(s) {
  return String(s).replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
  });
}

// One API field (HTML) → plain text: <br> and </p> become line breaks, other
// tags spaces; entities decoded; "Has resale rights." removed and "No
// remarks." in Swedish; spaces and tabs collapsed, line breaks kept (blank
// lines dropped: checkText reads one line break like several).
export function htmlToText(html) {
  return decodeEntities(String(html ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
    .replace(/Has resale rights\.?/gi, ' ')
    .replace(/No remarks\./g, 'Inga anmärkningar.')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

// The public title is "ARTIST NAME. title"; the admin title the extension
// checks has no artist (it sits in its own field). Split only when everything
// before ". " is upper-case letters, spaces, hyphens, apostrophes, & or dots
// (no digits, no comma). The longest such prefix wins, so initials stay with
// the name ("P.O. HALLMAN. Komposition"). At least two words, like the
// extension's "Konstnärsnamn i titeln" rule: one capitalised word before a
// full stop is usually the object word ("SILVERMYNT. 925/1000, …",
// "JARDINIÈRE. Sterling silver") and must still be checked. Single-word brands
// left in the title (BURBERRY, GUCCI) are known dictionary words anyway.
const ARTIST_TITLE_RE = /^([\p{Lu}\p{M}  '’&.-]+)\.\s+(\S[\s\S]*)$/u;
export function splitArtistTitle(title) {
  const t = String(title ?? '').trim();
  const m = ARTIST_TITLE_RE.exec(t);
  if (!m || m[1].trim().split(/[  ]+/).filter(w => /\p{Lu}/u.test(w)).length < 2) return { artist: '', title: t };
  return { artist: m[1].trim(), title: m[2].trim() };
}

// One API item → what the check needs and what a row shows.
export function normaliseLot(it) {
  const { artist, title } = splitArtistTitle(htmlToText(it.title));
  const description = htmlToText(it.description), condition = htmlToText(it.condition);
  const iso = s => (Number.isFinite(s) ? new Date(s * 1000).toISOString() : null);
  return {
    id: it.id, artist, title, description, condition,
    text: joinCheckFields([title, description, condition]),
    estimate: Number.isFinite(it.estimate) ? Math.round(it.estimate) : null,
    ends_at: iso(it.ends_at), published_at: iso(it.published_at),
    bid_count: Array.isArray(it.bids) ? it.bids.length : 0,
    url: typeof it.url === 'string' ? it.url : null,
  };
}

// The text LanguageTool gets: checkSpellingLanguageTool's own cleaning.
const ltText = text => String(text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const utf8Len = s => new TextEncoder().encode(s).length;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Does `word` (a flagged issue's word, maybe a pair like "vit guld") still occur
// in `text`? Whole word, case-insensitive, any whitespace between pair words.
export function containsWord(text, word) {
  const w = String(word || '').normalize('NFC').trim();
  if (!w) return false;
  const pattern = w.split(/\s+/).map(escapeRe).join('\\s+');
  return new RegExp(`(^|[^\\p{L}\\p{N}\\p{M}])${pattern}(?=$|[^\\p{L}\\p{N}\\p{M}])`, 'iu').test(String(text || '').normalize('NFC'));
}

// ─── Stockholm time (Intl only, DST-correct) ────────────────────────────────

const STHLM = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', weekday: 'short',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});
function localParts(date) {
  const o = {};
  for (const { type, value } of STHLM.formatToParts(date)) o[type] = value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, weekday: o.weekday };
}
// The UTC instant of 00:00 Stockholm time on y-m-d.
function localMidnight(y, m, d) {
  const guess = Date.UTC(y, m - 1, d);
  const offset = t => { const p = localParts(new Date(t)); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000; };
  const first = guess - offset(guess);
  return new Date(guess - offset(first));
}
// ISO week of the Stockholm-local date of `date`.
const localWeek = date => { const p = localParts(date); return isoWeek(new Date(Date.UTC(p.y, p.m - 1, p.d))); };

// The cron fires at both UTC candidates; only the Stockholm 06:xx/12:xx one runs.
export function isPublishedCronHour(date) {
  return RUN_HOURS.has(localParts(date).h);
}

// ─── Inputs: dictionary, lists, rules ───────────────────────────────────────

let dictCache = null; // { key, d } — one build per R2 version per isolate
async function loadDictionary(env) {
  if (!env.DICT) throw publicError('dictionary unavailable');
  const latest = await latestPointer(env);
  if (!latest?.key) throw publicError('no dictionary published');
  if (dictCache?.key === `${latest.version}|${latest.key}`) return dictCache.d;
  const obj = await env.DICT.get(latest.key);
  if (!obj) throw publicError('dictionary object missing');
  const d = buildDictionary(await obj.json());
  dictCache = { key: `${latest.version}|${latest.key}`, d };
  return d;
}

// The curated map is the extension's dictMap (SwedishSpellChecker), the safe
// words part of its whitelist.
let curatedCache = null;
function curatedMap() {
  if (!curatedCache) {
    const map = SwedishSpellChecker.getMisspellingsMap();
    curatedCache = { map: new Map(Object.entries(map)), size: Object.keys(map).length };
  }
  return curatedCache;
}

async function loadLists(db) {
  const { results } = await db.prepare(`SELECT word, status FROM spellcheck_whitelist WHERE status IN ('active', 'rejected')`).all();
  const whitelist = new Set(SwedishSpellChecker.getSafeWordsSet()), rejected = new Set();
  for (const r of results || []) (r.status === 'active' ? whitelist : rejected).add(String(r.word).toLowerCase());
  return { whitelist, rejected };
}

// Everything a verdict depends on besides the text, the lists and
// LanguageTool. A row only counts as fixed when this is unchanged.
function fingerprint(d, curatedSize, rules) {
  return [`d${d.version}`, `c${d.compoundsVersion}`, `k${CHECK_VERSION}`, `m${curatedSize}`,
    `sc${rules.split_compound}`, `p${PUBLISHED_VERSION}`].join('|');
}

// ─── Live lots (all pages or nothing) ───────────────────────────────────────

async function fetchLiveLots(sleep) {
  const items = new Map();
  const totals = new Set();
  for (let page = 1; page <= MAX_PAGES; page++) {
    let data;
    try {
      data = await api(`/items.json?company_id=${COMPANY_ID}&per_page=${PER_PAGE}&page=${page}`);
    } catch (e) {
      throw publicError(`Auctionet API page ${page}: ${e.status ? `HTTP ${e.status}` : e instanceof SyntaxError ? 'bad JSON' : 'network error'}`, 502);
    }
    if (!data || !Array.isArray(data.items)) throw publicError(`Auctionet API page ${page}: ${data ? 'bad JSON' : 'redirect'}`, 502);
    const pag = data.pagination || {};
    totals.add(pag.total_entries);
    for (const it of data.items) {
      if (Number.isInteger(it?.id) && (it.company_id == null || it.company_id === COMPANY_ID)) items.set(it.id, it);
    }
    if (!data.items.length || page >= (pag.total_pages || 0)) break;
    await sleep(PAGE_PAUSE_MS);
  }
  // A lot that ends (or is published) while we page shifts the pages: one may
  // be missed. Then nothing is marked 'ended' this run.
  const stable = totals.size === 1 && items.size === [...totals][0];
  return { lots: [...items.values()], stable };
}

// ─── LanguageTool (confirmer) ───────────────────────────────────────────────

// Free-API limits: ≤ 20 requests and ≤ 75 KB per rolling minute, requests
// spread out. Virtual time advances by what was slept, so a test's no-op
// sleep never spins.
export function ltPacer(sleep, clock = Date.now) {
  const sent = []; // [time, bytes]
  let virt = 0;
  return async bytes => {
    let t = Math.max(clock(), virt);
    for (;;) {
      while (sent.length && sent[0][0] <= t - 60000) sent.shift();
      const used = sent.reduce((s, x) => s + x[1], 0);
      let wait = 0;
      if (sent.length >= LT_MAX_PER_MIN || (sent.length && used + bytes > LT_BYTES_PER_MIN)) wait = sent[0][0] + 60000 - t;
      if (sent.length) wait = Math.max(wait, sent[sent.length - 1][0] + LT_GAP_MS - t);
      if (wait <= 0) break;
      await sleep(wait);
      t = Math.max(clock(), t + wait);
    }
    virt = t;
    sent.push([t, bytes]);
  };
}

// Lots joined with "\n\n" (a paragraph break for LanguageTool) up to
// LT_BATCH_BYTES; a lot larger than that goes alone.
export function packBatches(entries, max = LT_BATCH_BYTES) {
  const batches = [];
  let cur = null;
  for (const e of entries) {
    const add = cur && cur.parts.length ? e.bytes + 2 : e.bytes;
    if (!cur || (cur.parts.length && cur.bytes + add > max)) { cur = { parts: [], bytes: 0 }; batches.push(cur); }
    cur.bytes += cur.parts.length ? e.bytes + 2 : e.bytes;
    cur.parts.push(e);
  }
  return batches;
}

// Same endpoint and parameters as the extension's checkSpellingLanguageTool.
async function ltCheck(text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LT_TIMEOUT_MS);
  try {
    const r = await fetch(LT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': UA },
      body: new URLSearchParams({
        text,
        language: 'sv',
        enabledCategories: 'TYPOS,SPELLING',
        disabledCategories: 'GRAMMAR,STYLE,TYPOGRAPHY,PUNCTUATION,CASING',
      }),
      signal: controller.signal,
    });
    if (!r.ok) return { error: `HTTP ${r.status}`, status: r.status };
    const data = await r.json();
    return { matches: Array.isArray(data?.matches) ? data.matches : [] };
  } catch (e) {
    return { error: e?.name === 'AbortError' ? 'timeout' : 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// item_id → LanguageTool words [{ word, correction }] (every rejected word,
// `allRejected` semantics), or null when its batch failed (unchecked).
async function confirmerWords(db, lots, { sleep, log, at }) {
  const out = new Map();
  const entries = [];
  for (const l of lots) {
    const text = ltText(l.text);
    if (text.length < 5) { out.set(l.id, []); continue; } // the extension sends nothing either
    entries.push({ id: l.id, text, bytes: utf8Len(text), hash: await sha256(`${LT_CACHE_VERSION}|${text}`) });
  }
  const cached = new Map();
  for (let i = 0; i < entries.length; i += 500) {
    const ids = entries.slice(i, i + 500).map(e => e.id);
    const res = await db.prepare(`SELECT item_id, text_hash, lt_json FROM pub_live_texts WHERE item_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(ids)).all();
    for (const r of res.results || []) cached.set(r.item_id, r);
  }
  const todo = [];
  for (const e of entries) {
    const c = cached.get(e.id);
    const words = c && c.text_hash === e.hash ? parseJson(c.lt_json, null) : null;
    if (Array.isArray(words)) out.set(e.id, words);
    else todo.push(e);
  }

  const pace = ltPacer(sleep);
  const stats = { sent: 0, requests: 0, failed: 0 };
  let stop = null;
  for (const b of packBatches(todo)) {
    if (stop) { for (const e of b.parts) out.set(e.id, null); continue; }
    let text = '';
    const segs = [];
    for (const e of b.parts) {
      if (text) text += '\n\n';
      segs.push({ e, start: text.length, end: text.length + e.text.length, words: [] });
      text += e.text;
    }
    await pace(b.bytes);
    stats.requests++;
    const res = await ltCheck(text);
    if (res.error) {
      stats.failed++;
      log(`LanguageTool request (${b.parts.length} lots, ${b.bytes} bytes) failed: ${res.error}`);
      for (const e of b.parts) out.set(e.id, null);
      // Rate-limited or refused: the rest would fail too. Try again next run.
      if (res.status === 429 || res.status === 403) stop = res.error;
      continue;
    }
    for (const m of res.matches) {
      if (!Number.isInteger(m?.offset) || !Number.isInteger(m?.length)) continue;
      const seg = segs.find(s => m.offset >= s.start && m.offset < s.end);
      const word = text.substring(m.offset, m.offset + m.length);
      if (seg && word.trim()) seg.words.push({ word, correction: m.replacements?.[0]?.value || '' });
    }
    const rows = segs.map(s => ({ i: s.e.id, h: s.e.hash, j: JSON.stringify(s.words) }));
    for (const s of segs) out.set(s.e.id, s.words);
    stats.sent += segs.length;
    // Stored right away: a run that dies later still keeps what was checked.
    await db.prepare(
      `INSERT INTO pub_live_texts (item_id, text_hash, lt_json, checked_at)
       SELECT json_extract(value, '$.i'), json_extract(value, '$.h'), json_extract(value, '$.j'), ? FROM json_each(?) WHERE true
       ON CONFLICT(item_id) DO UPDATE SET text_hash = excluded.text_hash, lt_json = excluded.lt_json, checked_at = excluded.checked_at`)
      .bind(at(), JSON.stringify(rows)).run();
  }
  return { words: out, ...stats };
}

// ─── Evaluate one lot ───────────────────────────────────────────────────────

const storedIssue = i => ({ id: i.id, kind: i.kind, level: i.level, word: i.word, suggestion: i.suggestion, context: i.context, text: i.text, curated: !!i.curated });

// `words` null = unchecked: an EMPTY confirmer set, so only what needs no
// confirmer can flag (curated, rejected, pairs, missing spaces). Never null
// to checkText: that would mean "no confirmer, flag every unknown word".
function evaluate(lot, ctx, words) {
  const ltRejects = new Set((words || []).flatMap(w => String(w.word || '').normalize('NFC').toLowerCase().split(/\s+/)));
  const flags = checkText(lot.text, ctx.d, {
    artist: lot.artist, whitelist: ctx.whitelist, rejected: ctx.rejected, curated: ctx.curated, ltRejects,
  });
  const fields = [lot.title, lot.description, lot.condition];
  const issues = levelIssues({ estimate: lot.estimate, imageCount: null, issues: flags.map(f => spellIssue(f, fields)) }, ctx.rules);
  return {
    red: issues.filter(i => i.level === 'block' && i.kind === 'spelling').map(storedIssue),
    grey: issues.filter(i => i.id === 'spell_kontrollera').map(storedIssue),
    checked: words !== null,
  };
}

// The lot's row after this evaluation → { change, row } or null (no row to write).
//   red, no open row          → open (first_seen = now, fixed_at = null)
//   red, open row             → refreshed (unchecked: earlier issues kept, fingerprint kept)
//   no red, open, unchecked   → stays open, unchanged issues
//   no red, open, checked     → fixed when the fingerprint is the same and every
//                               flagged word is gone from the text; else cleared
export function nextRow(prev, lot, ev, fp, at) {
  const meta = {
    item_id: lot.id, title: lot.title, artist: lot.artist || null, estimate: lot.estimate,
    ends_at: lot.ends_at, published_at: lot.published_at, bid_count: lot.bid_count, url: lot.url,
  };
  const open = prev && prev.status === 'open';
  const before = open ? parseJson(prev.issues_json, []) : [];
  if (ev.red.length) {
    if (!open) {
      return { change: 'opened', row: { ...meta, issues_json: JSON.stringify(ev.red), grey_json: JSON.stringify(ev.grey), fp,
        first_seen: at, last_seen: at, status: 'open', fixed_at: null, closed_at: null } };
    }
    if (ev.checked) {
      return { change: 'updated', row: { ...prev, ...meta, issues_json: JSON.stringify(ev.red), grey_json: JSON.stringify(ev.grey), fp, last_seen: at } };
    }
    // Unchecked: what LanguageTool confirmed earlier stays; new flags are added.
    const key = i => `${i.id}|${i.word}`;
    const fresh = new Map(ev.red.map(i => [key(i), i]));
    const merged = [...before.map(i => fresh.get(key(i)) || i), ...ev.red.filter(i => !before.some(b => key(b) === key(i)))];
    return { change: 'kept', row: { ...prev, ...meta, issues_json: JSON.stringify(merged), last_seen: at } };
  }
  if (!open) return null;
  if (!ev.checked) return { change: 'kept', row: { ...prev, ...meta } };
  const fixed = prev.fp === fp && before.every(i => !containsWord(lot.text, i.word));
  return { change: fixed ? 'fixed' : 'cleared', row: { ...prev, ...meta, status: fixed ? 'fixed' : 'cleared', fixed_at: fixed ? at : null, closed_at: at } };
}

const ROW_COLS = ['item_id', 'title', 'artist', 'estimate', 'ends_at', 'published_at', 'bid_count', 'url',
  'issues_json', 'grey_json', 'fp', 'first_seen', 'last_seen', 'status', 'fixed_at', 'closed_at'];
const UPSERT_ROW = `INSERT INTO pub_live_issues (${ROW_COLS.join(', ')}) VALUES (${ROW_COLS.map(() => '?').join(', ')})
  ON CONFLICT(item_id) DO UPDATE SET ${ROW_COLS.slice(1).map(c => `${c} = excluded.${c}`).join(', ')}`;
const rowValues = row => ROW_COLS.map(c => (row[c] === undefined ? null : row[c]));

// ─── Run bookkeeping ────────────────────────────────────────────────────────

// → { id } or { refused: status, error }. The insert is one statement, so two
// runs started at once cannot both get the lock.
async function claimRun(db, kind, now) {
  const nowIso = now.toISOString();
  const lockSince = new Date(now.getTime() - LOCK_MS).toISOString();
  // A run that never finished (Worker evicted, client gone) stops holding the lock.
  await db.prepare(`UPDATE pub_live_runs SET ok = 0, error = 'interrupted' WHERE finished_at IS NULL AND ok IS NULL AND started_at <= ?`)
    .bind(lockSince).run();
  const active = await db.prepare(`SELECT id FROM pub_live_runs WHERE finished_at IS NULL AND ok IS NULL AND started_at > ? AND started_at <= ? LIMIT 1`)
    .bind(lockSince, nowIso).first();
  if (active) return { refused: 409, error: 'already running' };
  if (kind !== 'cron') {
    // A full manual check waits a minute after the last manual or single-lot
    // run; a single-lot recheck only a few seconds, so lots fixed one after
    // another each get theirs.
    const gap = kind === 'item' ? ITEM_GAP_MS : MANUAL_GAP_MS;
    const recent = await db.prepare(`SELECT id FROM pub_live_runs WHERE kind IN ('manual', 'item') AND started_at > ? AND started_at <= ? LIMIT 1`)
      .bind(new Date(now.getTime() - gap).toISOString(), nowIso).first();
    if (recent) return { refused: 429, error: 'too soon' };
  }
  const res = await db.prepare(
    `INSERT INTO pub_live_runs (kind, started_at, lots, flagged, unchecked)
     SELECT ?, ?, 0, 0, 0 WHERE NOT EXISTS (
       SELECT 1 FROM pub_live_runs WHERE finished_at IS NULL AND ok IS NULL AND started_at > ? AND started_at <= ?)`)
    .bind(kind, nowIso, lockSince, nowIso).run();
  if (!res.meta?.changes) return { refused: 409, error: 'already running' };
  return { id: res.meta.last_row_id };
}

const FINISH_RUN = `UPDATE pub_live_runs SET finished_at = ?, ok = ?, error = ?, lots = ?, flagged = ?, unchecked = ? WHERE id = ?`;

// ─── The scan ───────────────────────────────────────────────────────────────

/**
 * Check every live lot (or only `itemId`) and update pub_live_issues.
 * Returns { ok: true, run } or { ok: false, status, error[, run] }:
 *   409 another run holds the lock · 429 a manual/item run started < 60 s ago
 *   (< 5 s ago for a single-lot run)
 *   502 the Auctionet API failed (nothing changed) · 500 anything else.
 * `sleep` is for tests (pacing without waiting).
 */
export async function publishedScan(env, log = () => {}, { now = new Date(), itemId = null, kind = 'cron', sleep = realSleep } = {}) {
  const db = env.DB;
  if (itemId != null) kind = 'item';
  if (!['cron', 'manual', 'item'].includes(kind)) kind = 'manual';
  const t0 = Date.now();
  const at = () => new Date(now.getTime() + (Date.now() - t0)).toISOString();

  const claim = await claimRun(db, kind, now);
  if (claim.refused) {
    log(`${kind} run refused: ${claim.error}`);
    return { ok: false, status: claim.refused, error: claim.error };
  }
  const run = { id: claim.id, kind, started_at: now.toISOString(), finished_at: null, ok: false, error: null,
    lots: 0, flagged: 0, unchecked: 0, opened: 0, fixed: 0, cleared: 0, ended: 0 };

  try {
    const d = await loadDictionary(env);
    const lists = await loadLists(db);
    const { rules } = await getConfig(db, body => body);
    const curated = curatedMap();
    const fp = fingerprint(d, curated.size, rules);
    const ctx = { d, rules, curated: curated.map, ...lists };

    const live = await fetchLiveLots(sleep);
    const lots = live.lots.map(normaliseLot);
    const liveIds = new Set(lots.map(l => l.id));
    const targets = itemId != null ? lots.filter(l => l.id === itemId) : lots;

    const lt = await confirmerWords(db, targets, { sleep, log, at });

    const ids = itemId != null ? [itemId] : targets.map(l => l.id);
    const prevRows = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const res = await db.prepare(`SELECT * FROM pub_live_issues WHERE item_id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(ids.slice(i, i + 500))).all();
      for (const r of res.results || []) prevRows.set(r.item_id, r);
    }

    const stamp = at();
    const stmts = [];
    const grey = [];
    for (const lot of targets) {
      const words = lt.words.get(lot.id);
      const ev = evaluate(lot, ctx, words === undefined ? null : words);
      if (!ev.checked) run.unchecked++;
      for (const g of ev.grey) grey.push(g.word);
      const next = nextRow(prevRows.get(lot.id), lot, ev, fp, stamp);
      if (!next) continue;
      stmts.push(db.prepare(UPSERT_ROW).bind(...rowValues(next.row)));
      if (next.change in run) run[next.change]++;
      if (next.row.status === 'open') run.flagged++;
    }
    run.lots = targets.length;

    // Lots that left the live list while open: ended, not fixed. A single-item
    // run only ever ends its own lot.
    let ended = [];
    if (!live.stable) {
      log('the live list changed while paging: no lot marked ended this run');
    } else if (itemId != null) {
      if (!liveIds.has(itemId) && prevRows.get(itemId)?.status === 'open') ended = [itemId];
    } else {
      const open = await db.prepare(`SELECT item_id FROM pub_live_issues WHERE status = 'open'`).all();
      ended = (open.results || []).map(r => r.item_id).filter(id => !liveIds.has(id));
    }
    if (ended.length) {
      stmts.push(db.prepare(`UPDATE pub_live_issues SET status = 'ended', closed_at = ? WHERE status = 'open' AND item_id IN (SELECT value FROM json_each(?))`)
        .bind(stamp, JSON.stringify(ended)));
      run.ended = ended.length;
    }
    if (itemId == null && live.stable) {
      stmts.push(db.prepare(`DELETE FROM pub_live_texts WHERE item_id NOT IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...liveIds])));
    }

    run.finished_at = at();
    run.ok = true;
    stmts.push(db.prepare(FINISH_RUN).bind(run.finished_at, 1, null, run.lots, run.flagged, run.unchecked, run.id));
    await db.batch(stmts); // one transaction: rows and the run record together

    log(`${kind} run ${run.id}: ${run.lots} lots, ${run.flagged} flagged (${run.opened} new, ${run.fixed} fixed, ${run.cleared} cleared, ${run.ended} ended), `
      + `${run.unchecked} unchecked; LanguageTool ${lt.sent} lots in ${lt.requests} requests${lt.failed ? `, ${lt.failed} failed` : ''}`);
    if (grey.length) log(`grey (not shown): ${[...new Set(grey)].slice(0, 40).join(', ')}`);
    return { ok: true, run };
  } catch (e) {
    console.error(`[published] ${kind} run ${run.id} failed: ${e.message}`);
    run.finished_at = at();
    run.ok = false;
    run.error = e.public ? e.message : 'scan failed';
    try {
      await db.prepare(FINISH_RUN).bind(run.finished_at, 0, run.error, 0, 0, 0, run.id).run();
    } catch (e2) {
      console.error(`[published] could not record failed run ${run.id}: ${e2.message}`);
    }
    run.lots = 0; run.flagged = 0; run.unchecked = 0;
    return { ok: false, status: e.public ? e.status : 500, error: run.error, run };
  }
}

// Cron entry: runs only at 06:xx and 12:xx Stockholm time (see PUBLISHED_CRON).
export async function publishedCron(env, log, scheduledTime) {
  const when = new Date(Number.isFinite(scheduledTime) ? scheduledTime : Date.now());
  if (!isPublishedCronHour(when)) {
    const p = localParts(when);
    log(`skipped: ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')} Stockholm time is not a scan time`);
    return { ok: true, skipped: true };
  }
  let res;
  try {
    res = await publishedScan(env, log, { kind: 'cron' });
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  if (!res.ok) console.error(`[published] cron run failed: ${res.error}`);
  return res;
}

// ─── Results for the extension ──────────────────────────────────────────────

const runJson = r => (r ? {
  at: r.finished_at || r.started_at,
  ok: r.ok === 1,
  error: r.ok === 1 ? null : (r.error || 'interrupted'),
  kind: r.kind,
  lots: r.lots ?? 0,
  flagged: r.flagged ?? 0,
  unchecked: r.unchecked ?? 0,
} : null);

/**
 * GET /published-scan/results. `now` only moves the time windows (tests,
 * simulation); nothing is written.
 *   lastRun  latest finished (or abandoned) FULL run (cron/manual), null before the first
 *   lastOk   latest successful full run, null before the first
 *   rows     open rows, ends_at ascending then estimate descending
 *   weekend  only on a Stockholm Monday: Saturday 00:00 → Monday 00:00 just past
 *   last7    first_seen in the last 7 days, and how many of those are fixed
 *   weeks    last 6 ISO weeks (Stockholm dates), newest first:
 *            found = first_seen in the week, fixed = fixed_at in the week
 */
export async function getPublishedResults(db, { now = new Date() } = {}) {
  const lockSince = new Date(now.getTime() - LOCK_MS).toISOString();
  // Full runs only: a single-lot run ('item') updates its lot's row but is
  // never reported as the last run (it would read "1 lot").
  const last = await db.prepare(
    `SELECT * FROM pub_live_runs WHERE kind IN ('cron', 'manual') AND (finished_at IS NOT NULL OR ok IS NOT NULL OR started_at <= ?)
     ORDER BY started_at DESC, id DESC LIMIT 1`).bind(lockSince).first();
  const lastOk = await db.prepare(
    `SELECT * FROM pub_live_runs WHERE kind IN ('cron', 'manual') AND ok = 1 ORDER BY started_at DESC, id DESC LIMIT 1`).first();
  const open = await db.prepare(
    `SELECT * FROM pub_live_issues WHERE status = 'open'
     ORDER BY ends_at IS NULL, ends_at ASC, estimate IS NULL, estimate DESC, item_id`).all();
  const since = new Date(now.getTime() - 60 * DAY_MS).toISOString();
  const recent = (await db.prepare(`SELECT status, first_seen, fixed_at FROM pub_live_issues WHERE first_seen >= ? OR fixed_at >= ?`)
    .bind(since, since).all()).results || [];

  const t = s => (s ? Date.parse(s) : NaN);
  const count = (from, to) => {
    const found = recent.filter(r => t(r.first_seen) >= from && t(r.first_seen) < to);
    return { found: found.length, fixed: found.filter(r => r.status === 'fixed').length };
  };

  let weekend = null;
  const p = localParts(now);
  if (p.weekday === 'Mon') {
    const sat = new Date(Date.UTC(p.y, p.m - 1, p.d - 2));
    const from = localMidnight(sat.getUTCFullYear(), sat.getUTCMonth() + 1, sat.getUTCDate());
    const to = localMidnight(p.y, p.m, p.d);
    weekend = { from: from.toISOString(), to: to.toISOString(), ...count(from.getTime(), to.getTime()) };
  }

  const weeks = [];
  for (let i = 0; i < 6; i++) weeks.push({ week: isoWeek(new Date(Date.UTC(p.y, p.m - 1, p.d - 7 * i))), found: 0, fixed: 0 });
  const byWeek = new Map(weeks.map(w => [w.week, w]));
  for (const r of recent) {
    if (r.first_seen) { const w = byWeek.get(localWeek(new Date(r.first_seen))); if (w) w.found++; }
    if (r.status === 'fixed' && r.fixed_at) { const w = byWeek.get(localWeek(new Date(r.fixed_at))); if (w) w.fixed++; }
  }

  return {
    lastRun: runJson(last),
    lastOk: lastOk ? { at: lastOk.finished_at || lastOk.started_at, lots: lastOk.lots ?? 0, flagged: lastOk.flagged ?? 0 } : null,
    rows: (open.results || []).map(r => ({
      item_id: r.item_id, title: r.title, artist: r.artist, estimate: r.estimate,
      ends_at: r.ends_at, published_at: r.published_at, bid_count: r.bid_count, url: r.url,
      issues: parseJson(r.issues_json, []), first_seen: r.first_seen, last_seen: r.last_seen,
    })),
    weekend,
    last7: count(now.getTime() - 7 * DAY_MS, now.getTime() + 1),
    weeks,
  };
}
