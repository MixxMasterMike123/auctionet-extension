/**
 * Publication Scanner — Background Service Worker Module
 * Runs publication queue quality scans independently of any open tab.
 * Results are cached in chrome.storage.local for the dashboard to render.
 *
 * DOMParser is not available in service workers, so HTML parsing is
 * delegated to an offscreen document (offscreen.html / offscreen.js).
 */

import { classifyFlag } from './modules/spellcheck-confidence.js';
import { buildDictionary, checkText, CHECK_VERSION } from './modules/consensus-spellcheck.js';
import { evaluateItem, spellIssue, resolvedIssues, isPhotoIssue, measureTags } from './modules/pubscan-rules.js';
// Static import — dynamic import() is disallowed in ServiceWorkerGlobalScope,
// and this module-type service worker supports static imports fine.
import { SwedishSpellChecker } from './modules/swedish-spellchecker.js';
import {
  SPELLCHECK_MODEL,
  SPELLCHECK_MAX_TOKENS,
  SPELLCHECK_SYSTEM_PROMPT,
  buildSpellcheckPrompt,
  parseSpellcheckResponse
} from './modules/spellcheck-ai-prompt.js';

// ─── Constants ──────────────────────────────────────────────────────
const PUB_SCAN_CACHE_KEY = 'publicationScanResults';
const PUB_SCAN_PROGRESS_KEY = 'publicationScanProgress';
const PUB_SCAN_SPELL_CACHE_KEY = 'pubScanSpellCache_v2';
const PUB_SCAN_SPELL_VERSION_KEY = 'pubScanSpellVersion';
const PUB_SCAN_SPELL_VERSION = 10; // Bumped: item records + block/fix/info levels (clears v7-shaped sticky entries too)
const PUB_SCAN_RESULT_VERSION = 8; // item-centric model (UI redesign spec §5.1)
const CONSENSUS_DICT_PATH = 'data/consensus-dictionary-v1.json';
const PUB_SCAN_STICKY_KEY = 'publicationScanStickyErrors';
const STICKY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const PUB_SCAN_MIN_DESC_LENGTH = 40;
const PUB_SCAN_MIN_TITLE_LENGTH = 15;
const PUB_SCAN_MIN_CONDITION_LENGTH = 15;
const PUB_SCAN_BATCH_SIZE = 5;
const PUB_SCAN_HIGH_VALUE_THRESHOLD = 3000;
const AUCTIONET_BASE = 'https://auctionet.com';

const PUB_SCAN_VAGUE_CONDITION_TERMS = [
  'bruksskick', 'bruksslitage',
  'normalt slitage', 'vanligt slitage', 'åldersslitage', 'slitage förekommer'
];

// ─── Dictionary spellcheck (loaded lazily) ──────────────────────────
let misspellingsMap = null;
let safeWordsSet = null;

async function loadMisspellingsMap() {
  if (misspellingsMap) return misspellingsMap;
  try {
    misspellingsMap = SwedishSpellChecker.getMisspellingsMap();
    safeWordsSet = SwedishSpellChecker.getSafeWordsSet();
  } catch (e) {
    console.warn('[PubScanBG] Failed to load SwedishSpellChecker:', e.message);
    misspellingsMap = {};
    safeWordsSet = new Set();
  }
  // One-time migration: clear all spell caches when spell version changes
  try {
    const stored = await chrome.storage.local.get([PUB_SCAN_SPELL_VERSION_KEY]);
    if ((stored[PUB_SCAN_SPELL_VERSION_KEY] || 0) < PUB_SCAN_SPELL_VERSION) {
      console.log('[PubScanBG] Spell version upgraded — clearing old spell caches');
      await chrome.storage.local.remove([PUB_SCAN_CACHE_KEY, PUB_SCAN_STICKY_KEY, 'pubScanSpellCache']);
      spellCache = null;
      await chrome.storage.local.set({ [PUB_SCAN_SPELL_VERSION_KEY]: PUB_SCAN_SPELL_VERSION });
    }
  } catch (e) {
    console.warn('[PubScanBG] Spell cache migration failed:', e.message);
  }
  return misspellingsMap;
}

// ─── Consensus dictionary (bundled, loaded once per service-worker wake) ──
// See docs/consensus-dictionary/BUILD-SPEC.md. If it fails to load, the
// scanner falls back to the legacy LanguageTool + filter pipeline.
let consensusDict = null;
let consensusDictFailed = false;

// Newer dictionaries are compiled nightly by the spellcheck Worker
// (GET /dictionary). A downloaded one is kept in chrome.storage.local and
// preferred over the bundled file when its version is higher.
const CONSENSUS_REMOTE_KEY = 'consensusDictRemote';     // { version, data }
const CONSENSUS_CHECKED_KEY = 'consensusDictCheckedAt'; // ms timestamp
const CONSENSUS_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const CONSENSUS_MIN_SV_WORDS = 10000; // refuse a suspiciously small download
// The särskrivning pair list in use ({ version, pairs }), for the edit page's
// inline checker, which cannot load the whole dictionary.
const PUB_SCAN_COMPOUNDS_KEY = 'pubScanCompounds';

const looksValid = d => d && typeof d.version === 'number' && d.sv && typeof d.sv === 'object' &&
  Object.keys(d.sv).length >= CONSENSUS_MIN_SV_WORDS;

async function loadConsensusDict() {
  if (consensusDict || consensusDictFailed) return consensusDict;
  try {
    const resp = await fetch(chrome.runtime.getURL(CONSENSUS_DICT_PATH));
    const bundled = await resp.json();
    let remote = null;
    try {
      remote = (await chrome.storage.local.get(CONSENSUS_REMOTE_KEY))[CONSENSUS_REMOTE_KEY];
    } catch (e) { /* no stored download — bundled file */ }
    if (looksValid(remote?.data) && remote.data.version > (bundled.version || 0)) {
      // A download that passed looksValid can still be malformed inside. It must
      // not turn the consensus chain off for good: drop it, use the bundled file.
      try {
        consensusDict = buildDictionary(remote.data);
      } catch (e) {
        console.warn(`[PubScanBG] Stored dictionary v${remote.data.version} is malformed — removed, using the bundled one:`, e.message);
        await chrome.storage.local.remove(CONSENSUS_REMOTE_KEY).catch(() => {});
      }
    }
    if (!consensusDict) consensusDict = buildDictionary(bundled);
    await storeCompounds(consensusDict);
  } catch (e) {
    consensusDictFailed = true;
    console.warn('[PubScanBG] Consensus dictionary failed to load — using legacy spellcheck:', e.message);
  }
  return consensusDict;
}

// Hand the pair list in use to the edit page (written only when it changes).
async function storeCompounds(d) {
  try {
    const cur = (await chrome.storage.local.get(PUB_SCAN_COMPOUNDS_KEY))[PUB_SCAN_COMPOUNDS_KEY];
    if (cur && cur.version === d.compoundsVersion) return;
    await chrome.storage.local.set({ [PUB_SCAN_COMPOUNDS_KEY]: { version: d.compoundsVersion, pairs: Object.fromEntries(d.compounds) } });
  } catch (e) { /* the edit page falls back to the bundled list */ }
}

// At most every 12 h: ask the Worker for its latest version and download it if
// newer. Any failure keeps the current dictionary (never "no dictionary").
// The check time is written only once the check has done its job (nothing
// newer, or the new version stored); a timeout or network error retries on the
// next scan instead of waiting 12 h. A download that cannot be used also waits
// 12 h: fetching the same broken file every scan would not fix it.
async function refreshConsensusDict() {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) return;
  const markChecked = () => chrome.storage.local.set({ [CONSENSUS_CHECKED_KEY]: Date.now() });
  try {
    const stored = await chrome.storage.local.get(CONSENSUS_CHECKED_KEY);
    if (Date.now() - (stored[CONSENSUS_CHECKED_KEY] || 0) < CONSENSUS_CHECK_INTERVAL_MS) return;
    const current = (await loadConsensusDict())?.version || 0;
    const latest = await scFetch('GET', '/dictionary/version');
    if (!latest) return; // no answer: try again next scan
    if (!(latest.version > current)) { await markChecked(); return; }
    const data = await scFetch('GET', '/dictionary');
    if (!data) return;
    let built = null;
    if (looksValid(data) && data.version === latest.version) {
      try { built = buildDictionary(data); } catch (e) { console.warn('[PubScanBG] Downloaded dictionary is malformed:', e.message); }
    }
    if (!built) {
      console.warn('[PubScanBG] Downloaded dictionary rejected (invalid or version mismatch)');
      await markChecked();
      return;
    }
    await chrome.storage.local.set({ [CONSENSUS_REMOTE_KEY]: { version: data.version, data } });
    await markChecked();
    consensusDict = built;
    consensusDictFailed = false;
    await storeCompounds(built);
    console.info(`[PubScanBG] Consensus dictionary updated v${current} → v${data.version}`);
  } catch (e) {
    console.warn('[PubScanBG] Dictionary update check failed:', e.message);
  }
}

// ─── Offscreen document management ──────────────────────────────────
// Only one offscreen document can exist at a time per extension.

let offscreenReady = false;

async function ensureOffscreen() {
  if (offscreenReady) return;
  // Check if already exists (e.g. from a previous scan)
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen.html')]
  });
  if (existingContexts.length > 0) {
    offscreenReady = true;
    return;
  }
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_PARSER'],
    justification: 'Parse Auctionet HTML pages using DOMParser for publication scan'
  });
  offscreenReady = true;
}

async function closeOffscreen() {
  try {
    await chrome.offscreen.closeDocument();
  } catch (e) { /* already closed or never opened */ }
  offscreenReady = false;
}

// Send a parse request to the offscreen document and return the result.
// Retries on "message port closed" — that error means the offscreen document
// wasn't listening: either createDocument() resolved before offscreen.js
// registered its onMessage listener (cold-start race), or Chrome tore the
// document down mid-scan while our offscreenReady flag still said ready.
// Between attempts the flag is dropped so ensureOffscreen() re-checks reality
// via getContexts() and recreates the document if it is actually gone.
function sendParseRequestOnce(type, html) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: 'offscreen', type, html }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response);
      }
    });
  });
}

async function sendParseRequest(type, html) {
  const MAX_ATTEMPTS = 3;
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await sendParseRequestOnce(type, html);
    } catch (error) {
      lastError = error;
      if (attempt === MAX_ATTEMPTS) break;
      console.warn(`[PubScanBG] Parse request "${type}" failed (attempt ${attempt}/${MAX_ATTEMPTS}), recreating offscreen doc:`, error.message);
      offscreenReady = false;
      await new Promise(r => setTimeout(r, 150 * attempt));
      try {
        await ensureOffscreen();
      } catch (e) {
        console.warn('[PubScanBG] ensureOffscreen retry failed:', e.message);
      }
    }
  }
  throw lastError;
}

// ─── HTML fetching ──────────────────────────────────────────────────

// One admin page. A page that times out, fails on the network or answers 5xx
// is tried once more after a second (a slow moment at Auctionet, a laptop
// waking up); a 4xx is final. The 15 s limit covers the body too.
const PAGE_TIMEOUT_MS = 15000;
async function fetchPageHtml(path) {
  const url = path.startsWith('http') ? path : AUCTIONET_BASE + path;
  try {
    return await fetchPageOnce(url);
  } catch (e) {
    if (e.httpStatus && e.httpStatus < 500) throw e;
    await new Promise(r => setTimeout(r, 1000));
    return fetchPageOnce(url);
  }
}

async function fetchPageOnce(url) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PAGE_TIMEOUT_MS);
  try {
    const response = await fetch(url, { credentials: 'include', signal: controller.signal });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status} for ${url}`);
      err.httpStatus = response.status;
      throw err;
    }
    return await response.text();
  } catch (e) {
    // The abort is a DOMException that logs as "[object DOMException]".
    if (e?.name === 'AbortError') throw new Error(`No answer within ${PAGE_TIMEOUT_MS / 1000} s: ${url}`);
    throw e;
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── HTML parsing (delegated to offscreen document) ──────────────────

async function parsePublishablesPage(html) {
  return sendParseRequest('parse-publishables', html);
}

async function detectPublishablePages(html) {
  return sendParseRequest('detect-pages', html);
}

async function parseShowPageForScan(html) {
  return sendParseRequest('parse-show-page', html);
}

async function parseEditPageFields(html) {
  return sendParseRequest('parse-edit-page', html);
}

// ─── Item scan (rules live in modules/pubscan-rules.js) ─────────────

// Fetch one item's show + edit page and evaluate every rule. Returns the
// item-centric record the dashboard renders (UI redesign spec §5.1).
async function scanItemDeep(listItem, dictMap) {
  const record = {
    itemId: listItem.itemId,
    title: listItem.title,
    editUrl: listItem.editUrl || null,
    showUrl: listItem.editUrl ? listItem.editUrl.replace(/\/edit$/, '') : null,
    estimate: 0, imageCount: null, category: '', hasKeywords: null,
    issues: [], scanned: false, error: null,
  };
  if (!listItem.editUrl) {
    record.error = 'Saknar redigera-länk';
    return record;
  }
  try {
    const [showHtml, editHtml] = await Promise.all([fetchPageHtml(record.showUrl), fetchPageHtml(listItem.editUrl)]);
    const showData = await parseShowPageForScan(showHtml);
    const editFields = await parseEditPageFields(editHtml);
    const d = {
      title: listItem.title, editTitle: editFields.editTitle, artist: editFields.artist,
      imageCount: showData.imageCount, description: showData.description, condition: showData.condition,
      estimate: editFields.estimate || 0, category: editFields.category || '',
    };
    const fields = [d.editTitle || d.title, d.description, d.condition];
    const spell = await spellcheckItem(fields, d, dictMap, listItem.itemId);
    Object.assign(record, {
      title: d.editTitle || listItem.title,
      estimate: d.estimate, imageCount: d.imageCount, category: d.category,
      hasKeywords: editFields.keywords !== undefined ? editFields.keywords !== '' : null,
      issues: evaluateItem(d, spell.issues),
      // Log-only särskrivning candidates (generic rule): measured, never shown.
      splitPairs: spell.pairs || [],
      // What the spelling verdict was made with (see spellFingerprint).
      spellFp: spell.fp,
      scanned: true,
    });
    // A failed confirmer is never shown as "no spelling errors" (spec §4.4).
    if (!spell.ok) {
      record.issues.push({ id: 'spell_unchecked', kind: 'spelling', level: 'fix', text: 'Stavningen kunde inte kontrolleras – försöker igen' });
    }
  } catch (e) {
    // Shown on the card as "Kunde inte kontrolleras"; the next scan tries again.
    console.warn(`[PubScanBG] Could not scan item ${listItem.itemId}: ${e?.message || e}`);
    record.error = 'Kunde inte kontrolleras';
    if (!listItem.hasImage) record.issues.push({ id: 'img_none', kind: 'images', level: 'block', text: 'Inga bilder' });
  }
  return record;
}

// Spelling for one item → { issues, ok, pairs, fp }. Consensus chain first,
// legacy pipeline if the dictionary is unavailable.
async function spellcheckItem(fields, d, dictMap, itemId) {
  const consensus = await consensusSpellcheck(fields, d.artist, itemId, dictMap);
  if (consensus) return { issues: consensus.flags.map(f => spellIssue(f, fields)), ok: consensus.ok, pairs: consensus.pairs, fp: consensus.fp };
  const combined = fields.filter(Boolean).join(' ');
  const legacy = await legacySpellIssues(combined, { artist: d.artist }, dictMap, itemId);
  return { issues: legacy.flags.map(f => spellIssue(f, fields)), ok: legacy.ok, fp: spellFingerprint(null, dictMap) };
}

// Everything a spelling verdict depends on besides the text: the dictionary
// and its pair list, the curated list and the code. When it differs between
// two scans, a spelling issue that went away was not fixed by the cataloguer
// (logResolved does not count it).
function spellFingerprint(dict, dictMap) {
  return [dict ? `d${dict.version}` : 'legacy', `c${dict ? dict.compoundsVersion : 0}`,
    `s${PUB_SCAN_SPELL_VERSION}`, `k${CHECK_VERSION}`, `m${Object.keys(dictMap || {}).length}`].join('|');
}

// ─── Consensus spellcheck ───────────────────────────────────────────

// Runs the chain on an item's fields (title, description, condition), joined
// by newlines so each field starts a sentence. Returns { flags, ok } or null
// when the dictionary is unavailable. The confirmer (LanguageTool/Haiku) result is
// cached per item+text; the chain verdict is never cached, so whitelist and
// dictionary changes apply on the next scan.
// Each word's verdict depends only on whether the confirmer rejects that one
// word. So when the chain gives the same flags with "the confirmer rejects
// every word" as with "it rejects none", its answer cannot change anything and
// it is not asked: no request, and nothing to fail.
// An HTML tag starts with a letter or "/": "Mått <20 cm … >5 cm" is text.
const TAG_RE = /<\/?[a-z][^>]*>/gi;
const CONFIRMER_ALL = { has: () => true };
const CONFIRMER_NONE = { has: () => false };
async function consensusSpellcheck(fields, artist, itemId, dictMap) {
  const d = await loadConsensusDict();
  if (!d) return null;
  const clean = fields
    .filter(Boolean)
    .map(f => String(f).replace(TAG_RE, ' ').replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').trim())
    .filter(Boolean)
    .join('\n');
  const opts = {
    artist: artist || '',
    whitelist: new Set([...(learnedWhitelist || []), ...(safeWordsSet || [])]),
    rejected: learnedRejected || new Set(),
    curated: new Map(Object.entries(dictMap || {})),
  };
  const run = (ltRejects, pairLog = null) => checkText(clean, d, { ...opts, ltRejects, pairLog });
  let ltRejects = CONFIRMER_NONE, ok = true;
  if (JSON.stringify(run(CONFIRMER_ALL)) !== JSON.stringify(run(CONFIRMER_NONE))) {
    const conf = await getConfirmerWords(itemId, clean);
    // NFC like the chain's token words (a decomposed "é" must still match).
    ltRejects = new Set(conf.words.flatMap(w => String(w.word || '').normalize('NFC').toLowerCase().split(/\s+/)));
    ok = conf.ok;
  }
  const pairLog = [];
  const flags = run(ltRejects, pairLog);
  const pairs = [...new Map(pairLog.map(p => [p.pair, { pair: p.pair, candidate: p.candidate }])).values()].slice(0, 10);
  return { flags, ok, pairs, fp: spellFingerprint(d, dictMap) };
}

// The same check for the item edit and add pages and Stavningsaudit: fields →
// { ok, issues } with the queue scan's verdict (spellIssue objects plus `found`,
// the words as written), or null when the dictionary is unavailable. `ok`
// false: the confirmer failed, so only the flags that need no confirmer are in.
let dictRefresh = null;
export async function spellcheckFields({ fields, artist = '' }) {
  // Not awaited: this check uses the dictionary it has; a newer one is ready
  // for the next (refreshConsensusDict looks at most every 12 h).
  dictRefresh ??= refreshConsensusDict().catch(() => {}).finally(() => { dictRefresh = null; });
  const dictMap = await loadMisspellingsMap();
  await loadLearnedWhitelist();
  const res = await consensusSpellcheck(fields, artist, null, dictMap);
  if (!res) return null;
  return { ok: res.ok, issues: res.flags.map(f => ({ ...spellIssue(f, fields), found: f.raw || f.word })) };
}

// Confirmer words for a text: cached raw LanguageTool/Haiku findings.
// A failed confirmer is never cached (next scan retries).
// v2 (2026-12-12): LanguageTool words without a suggestion are kept too (they
// were dropped before reaching the chain), so v1 entries are not reused.
const CONFIRMER_CACHE_MODE = 'consensus-v2';
// Texts without an item (the edit and add pages, Stavningsaudit): kept in
// memory for the worker's lifetime, the oldest dropped first.
const textConfirmCache = new Map();
const TEXT_CONFIRM_MAX = 300;
async function getConfirmerWords(itemId, text) {
  const engine = await getSpellEngine();
  const textKey = `${engine}\n${text}`;
  if (itemId) {
    const cached = await getCachedSpellcheck(itemId, text, CONFIRMER_CACHE_MODE);
    if (cached) return { words: cached, ok: true };
  } else if (textConfirmCache.has(textKey)) {
    return { words: textConfirmCache.get(textKey), ok: true };
  }
  let result;
  if (engine === 'haiku') {
    try {
      result = { words: await checkSpellingAI(text), ok: true };
    } catch (err) {
      if (err?.code !== 'NO_API_KEY') result = { words: [], ok: false };
    }
  }
  if (!result) {
    // Every word LanguageTool rejects, with or without a suggestion: the chain
    // only asks "does the confirmer agree this word is wrong?".
    await languageToolTurn();
    const lt = await checkSpellingLanguageTool(text, { allRejected: true });
    result = { words: lt || [], ok: lt !== null };
  }
  if (result.ok && itemId) await setCachedSpellcheck(itemId, text, result.words, CONFIRMER_CACHE_MODE);
  if (result.ok && !itemId) {
    textConfirmCache.set(textKey, result.words);
    if (textConfirmCache.size > TEXT_CONFIRM_MAX) textConfirmCache.delete(textConfirmCache.keys().next().value);
  }
  return result;
}

// LanguageTool's free API takes about 20 requests a minute from one address,
// so the confirmer's requests go out at least 3 s apart (queue scan, rechecks
// and the edit pages share the turn).
const LT_GAP_MS = 3000;
const LT_BACKOFF_MS = 30000;
let ltNextAt = 0, ltBackoffUntil = 0;
async function languageToolTurn() {
  for (;;) {
    const now = Date.now();
    const at = Math.max(now, ltNextAt);
    ltNextAt = at + LT_GAP_MS;
    if (at > now) await new Promise(res => setTimeout(res, at - now));
    // A 429 while this request waited: queue again, behind the back-off and
    // still 3 s apart, rather than all firing the moment it ends.
    if (Date.now() >= ltBackoffUntil) return;
  }
}

// ─── Legacy spellcheck (fallback when the consensus dictionary is missing) ──

// → { flags, ok }. `ok` is false when the checker failed: the result is then
// not cached and the item shows "Stavningen kunde inte kontrolleras".
async function legacySpellIssues(combinedText, editData, dictMap, itemId) {
  let spellingErrors;
  let ok = true;
  if (itemId) {
    const cached = await getCachedSpellcheck(itemId, combinedText);
    if (cached) {
      spellingErrors = cached;
    } else {
      const { errors, cacheable } = await runSpellcheck(combinedText);
      ok = cacheable;
      spellingErrors = errors;
      // Merge with dictionary results for auction-specific terms the checker might miss
      const dictErrors = checkSpellingDict(combinedText, dictMap);
      const ltWords = new Set(spellingErrors.map(e => e.word.toLowerCase()));
      for (const de of dictErrors) {
        if (!ltWords.has(de.word.toLowerCase())) spellingErrors.push(de);
      }
      // A transient AI failure must never be cached as "no errors".
      if (cacheable) await setCachedSpellcheck(itemId, combinedText, spellingErrors);
    }
  } else {
    const { errors, cacheable } = await runSpellcheck(combinedText);
    ok = cacheable;
    spellingErrors = errors;
    const dictErrors = checkSpellingDict(combinedText, dictMap);
    const ltWords = new Set(spellingErrors.map(e => e.word.toLowerCase()));
    for (const de of dictErrors) {
      if (!ltWords.has(de.word.toLowerCase())) spellingErrors.push(de);
    }
  }
  // Always apply the learned whitelist as a final pass — the cache stores the
  // raw AI/dictionary findings, but a word whitelisted AFTER it was
  // cached must still be suppressed. So filter here on every path, cache or not.
  spellingErrors = dropArtistWords(filterWhitelistedWords(spellingErrors), editData.artist);
  // Shape matches consensus flags so spellIssue() renders both alike.
  return { flags: spellingErrors.map(e => ({ word: e.word, correction: e.correction, kind: 'spelling', curated: isCuratedFlag(e.word, dictMap) })), ok };
}

// ─── Spellcheck cache ───────────────────────────────────────────────

function simpleHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash.toString(36);
}

let spellCache = null;

async function loadSpellCache() {
  if (spellCache) return spellCache;
  try {
    const stored = await chrome.storage.local.get([PUB_SCAN_SPELL_CACHE_KEY]);
    spellCache = stored[PUB_SCAN_SPELL_CACHE_KEY] || {};
  } catch (e) {
    spellCache = {};
  }
  return spellCache;
}

// Entries carry `at` (last written or read); only the most recent are kept,
// so items long gone from the queue do not pile up in storage.
const SPELL_CACHE_KEEP = 3000;
async function saveSpellCache() {
  if (!spellCache) return;
  const ids = Object.keys(spellCache);
  if (ids.length > SPELL_CACHE_KEEP) {
    ids.sort((a, b) => (spellCache[a].at || 0) - (spellCache[b].at || 0))
      .slice(0, ids.length - SPELL_CACHE_KEEP)
      .forEach(id => delete spellCache[id]);
  }
  await chrome.storage.local.set({ [PUB_SCAN_SPELL_CACHE_KEY]: spellCache });
}

// The hash is scoped to the active engine so LanguageTool and Haiku results
// never collide in either the local or the shared (Worker) cache.
// `mode` keeps legacy verdict caches and consensus confirmer caches apart.
async function spellHash(text, mode = 'legacy') {
  return simpleHash(`${mode}|${await getSpellEngine()}|${text}`);
}

async function getCachedSpellcheck(itemId, text, mode = 'legacy') {
  const hash = await spellHash(text, mode);

  // L1: Local chrome.storage cache (instant, per-browser)
  const cache = await loadSpellCache();
  const entry = cache[itemId];
  if (entry && entry.hash === hash) { entry.at = Date.now(); return entry.results; }

  // L2: Cloudflare Worker shared cache (shared across all users)
  const sharedResults = await getSharedCachedSpellcheck(itemId, hash);
  if (sharedResults !== null) {
    // Populate L1 with the shared result for next time
    cache[itemId] = { hash, results: sharedResults, at: Date.now() };
    return sharedResults;
  }

  return null; // True cache miss — need to run the spellchecker
}

async function setCachedSpellcheck(itemId, text, results, mode = 'legacy') {
  const hash = await spellHash(text, mode);

  // L1: Local cache
  const cache = await loadSpellCache();
  cache[itemId] = { hash, results, at: Date.now() };

  // L2: Shared cache (fire-and-forget)
  setSharedCachedSpellcheck(itemId, hash, results);
}

// ─── Cloudflare Worker shared spellcheck cache (L2) ─────────────────
// Backend status is tracked so it can be surfaced instead of silently failing.
let sharedBackendStatus = 'unknown'; // unknown | ok | unconfigured | error
function getSharedBackendStatus() { return sharedBackendStatus; }

async function getSharedCachedSpellcheck(itemId, textHash) {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) { sharedBackendStatus = 'unconfigured'; return null; }

  try {
    // Worker returns {item_id, text_hash, results} on hit, null (404) on miss/stale.
    const data = await scFetch('GET', `/cache?item_id=${itemId}&hash=${encodeURIComponent(textHash)}`);
    sharedBackendStatus = 'ok';
    if (data && data.text_hash === textHash && Array.isArray(data.results)) {
      return data.results;
    }
  } catch (e) {
    sharedBackendStatus = e.message.includes('ej konfigurerad') ? 'unconfigured' : `error: ${e.message}`;
  }
  return null;
}

async function setSharedCachedSpellcheck(itemId, textHash, results) {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) { sharedBackendStatus = 'unconfigured'; return; }

  try {
    await scFetch('POST', '/cache', { item_id: itemId, text_hash: textHash, results });
    sharedBackendStatus = 'ok';
  } catch (e) {
    sharedBackendStatus = e.message.includes('ej konfigurerad') ? 'unconfigured' : `error: ${e.message}`;
  }
}

// ─── Spellcheck engine A: Claude Haiku 5.5 (opt-in, same prompt as the edit page) ──

let loggedLanguageToolFallback = false;

async function checkSpellingAI(text) {
  if (!text || text.length < 5) return [];

  // Strip HTML tags and collapse whitespace
  const cleanText = text.replace(TAG_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleanText.length < 5) return [];

  let data;
  try {
    data = await globalThis.__callAnthropicAPI({
      model: SPELLCHECK_MODEL,
      max_tokens: SPELLCHECK_MAX_TOKENS,
      system: SPELLCHECK_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: buildSpellcheckPrompt(cleanText, 'text') }]
    });
  } catch (err) {
    if (err?.message?.includes('API key is required')) {
      const noKey = new Error(err.message);
      noKey.code = 'NO_API_KEY';
      throw noKey;
    }
    throw err;
  }

  const responseText = data?.content?.find?.(b => b?.type === 'text')?.text || '';
  // A cut-off or malformed reply must not be cached as "no errors".
  if (!/"issues"\s*:\s*\[[\s\S]*\]/.test(responseText)) throw new Error('Haiku reply has no issues list');
  return parseSpellcheckResponse(responseText).map(issue => ({
    word: issue.original,
    correction: issue.corrected
  }));
}

// Which checker the scanner uses: 'languagetool' (default) or 'haiku'.
// Popup setting `pubScanSpellEngine`. Haiku 5.5 was trialled 2026-10-07..12 and
// reported nothing on several days of publications, so LanguageTool is the
// default again until that is understood. Haiku stays selectable.
const SPELL_ENGINE_KEY = 'pubScanSpellEngine';
async function getSpellEngine() {
  try {
    const r = await chrome.storage.local.get([SPELL_ENGINE_KEY]);
    return r[SPELL_ENGINE_KEY] === 'haiku' ? 'haiku' : 'languagetool';
  } catch {
    return 'languagetool';
  }
}

// Picks the checker and reports whether the result may be cached.
// Returns { errors, cacheable }. A failed check (LanguageTool down, AI error)
// is { errors: [], cacheable: false }: callers must not read it as "no errors".
async function runSpellcheck(text) {
  if ((await getSpellEngine()) !== 'haiku') return legacyLanguageTool(text);
  try {
    return { errors: validateSpellingResults(await checkSpellingAI(text), { properNounGuard: false }), cacheable: true };
  } catch (err) {
    if (err?.code === 'NO_API_KEY') {
      if (!loggedLanguageToolFallback) {
        loggedLanguageToolFallback = true;
        console.info('[PubScanBG] No Anthropic API key set — spellcheck falling back to LanguageTool');
      }
      return legacyLanguageTool(text);
    }
    console.warn('[PubScanBG] AI spellcheck failed — skipping (not cached):', err?.message || err);
    return { errors: [], cacheable: false };
  }
}

async function legacyLanguageTool(text) {
  const lt = await checkSpellingLanguageTool(text);
  return lt === null ? { errors: [], cacheable: false } : { errors: validateSpellingResults(lt), cacheable: true };
}

// ─── Spellcheck engine B: LanguageTool API (default; also the no-API-key fallback for Haiku) ──

// Returns [{ word, correction }], or null when the request failed.
// Legacy pipeline (default): only matches with a suggestion that differs from
// the word itself, 3+ characters — it shows the suggestion as the fix.
// `allRejected` (consensus confirmer): every word LanguageTool rejects, with
// or without a suggestion (correction '' when it has none).
async function checkSpellingLanguageTool(text, { allRejected = false } = {}) {
  if (!text || text.length < 5) return [];

  // Strip HTML tags and collapse whitespace
  const cleanText = text.replace(TAG_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleanText.length < 5) return [];

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const response = await fetch('https://api.languagetool.org/v2/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        text: cleanText,
        language: 'sv',
        // Only spelling errors — skip grammar, style, typography
        enabledCategories: 'TYPOS,SPELLING',
        disabledCategories: 'GRAMMAR,STYLE,TYPOGRAPHY,PUNCTUATION,CASING'
        // NB: Swedish spellchecking is HUNSPELL_RULE — it can't be split into
        // "known word" vs "unknown word"; the SAME rule flags real typos
        // (byrä→byrå) and false positives (bemålning→oljemålning). So the
        // firehose can't be tamed at the LT level. We filter on our side via
        // the curated dictionary + the learned whitelist (see validateSpellingResults).
      }),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      console.warn(`[PubScanBG] LanguageTool HTTP ${response.status}`);
      // Rate-limited: every request, also those already waiting, holds back half a minute.
      if (response.status === 429) {
        ltBackoffUntil = Date.now() + LT_BACKOFF_MS;
        ltNextAt = Math.max(ltNextAt, ltBackoffUntil);
      }
      return null; // failure — callers must not cache this as "no errors"
    }

    const data = await response.json();
    if (!data.matches || !Array.isArray(data.matches)) return [];

    if (allRejected) {
      return data.matches
        .map(m => ({ word: cleanText.substring(m.offset, m.offset + m.length), correction: m.replacements?.[0]?.value || '' }))
        .filter(e => e.word.trim());
    }
    return data.matches
      .filter(m => m.replacements && m.replacements.length > 0)
      .map(m => ({
        word: cleanText.substring(m.offset, m.offset + m.length),
        correction: m.replacements[0].value
      }))
      // Skip single-character words and very short matches
      .filter(e => e.word.length >= 3 && e.word.toLowerCase() !== e.correction.toLowerCase());
  } catch (e) {
    if (e.name === 'AbortError') {
      console.warn('[PubScanBG] LanguageTool request timed out');
    }
    // Failure (timeout/network) — null so callers never cache it as "no errors"
  }
  return null;
}

// `properNounGuard` exists for LanguageTool, which flags every unknown proper
// noun. The AI prompt already excludes names/brands, so the AI path turns it
// off — otherwise a real typo in a capitalised first word ("Jardinjär ...")
// would be silently dropped.
function validateSpellingResults(results, { properNounGuard = true } = {}) {
  const safe = safeWordsSet || new Set();
  return results.filter(result => {
    const original = result.word.toLowerCase();
    const correction = result.correction.toLowerCase();
    // Reject if the original word is a known safe word (static dictionary)
    if (safe.has(original)) return false;
    // Reject corrections with triple consecutive identical letters (e.g., "glassservis")
    if (/(.)\1\1/.test(correction)) return false;
    // Reject if original looks like a proper noun / brand (starts uppercase, not ALL CAPS)
    if (properNounGuard && /^[A-ZÅÄÖÜ][a-zåäöü]/.test(result.word) && !/^[A-ZÅÄÖÜ]+$/.test(result.word)) return false;
    return true;
  });
}

// Drop any flagged word that's in the learned whitelist (employees confirmed it).
// Applied on EVERY scan path — including cache hits — so a word whitelisted after
// it was cached still disappears. Static safe words are also re-checked here so a
// stale cache from before a dictionary update gets cleaned up too.
function filterWhitelistedWords(results) {
  if (!Array.isArray(results) || results.length === 0) return results || [];
  const learned = learnedWhitelist; // Set<string>, dynamic (shared + local)
  const safe = safeWordsSet || new Set();
  return results.filter(r => {
    const w = (r.word || '').toLowerCase();
    if (learned && learned.has(w)) return false;
    if (safe.has(w)) return false;
    return true;
  });
}

// Same rule as the edit page: a flagged word that is part of the artist field
// is a name, not a typo.
function dropArtistWords(results, artist) {
  const artistLower = (artist || '').toLowerCase();
  if (!artistLower) return results;
  return results.filter(r => !artistLower.includes((r.word || '').toLowerCase()));
}

// A curated-dictionary hit is a real typo by construction, so the dashboard
// must not offer to whitelist it (same rule as the edit page's "Ignorera").
function isCuratedFlag(word, dictMap) {
  return !!(dictMap && dictMap[(word || '').toLowerCase()]);
}

// ─── Learned whitelist (shared via Cloudflare Worker) ───────────────
// Words employees have confirmed are correct (by dismissing the flag).
// Loaded once per scan run, cached ~30 min. Applied in validateSpellingResults
// so a confirmed word never flags again, on any item, for anyone.
let learnedWhitelist = null;        // Set<string> of lowercase words
let learnedRejected = null;         // Set<string> of lowercase words confirmed as misspellings
let learnedWhitelistFetchedAt = 0;
const WHITELIST_TTL_MS = 30 * 60 * 1000;
const WHITELIST_RETRY_MS = 2 * 60 * 1000;

const PUB_SCAN_LOCAL_WHITELIST_KEY = 'pubScanLocalWhitelist'; // { word: true }

async function loadLearnedWhitelist(force = false) {
  const fresh = Date.now() - learnedWhitelistFetchedAt < WHITELIST_TTL_MS;
  if (learnedWhitelist && fresh && !force) return learnedWhitelist;
  let shared = null; // null = the shared list could not be read this time
  const scFetch = globalThis.__spellcheckFetch;
  if (scFetch) {
    try {
      const rows = await scFetch('GET', '/whitelist?status=active');
      if (Array.isArray(rows)) shared = rows.map(r => String(r.word).toLowerCase());
      // Words confirmed WRONG in the review view — the consensus chain always flags them.
      const rej = await scFetch('GET', '/whitelist?status=rejected');
      if (Array.isArray(rej)) learnedRejected = new Set(rej.map(r => String(r.word).toLowerCase()));
    } catch (e) {
      // Keep whatever we had; don't break scanning if the backend is unreachable.
    }
  }
  // Merge the instant local mirror (words just confirmed via ✓ in this browser,
  // before the shared list has propagated) so they stop flagging immediately.
  let localWords = [];
  try {
    const stored = await chrome.storage.local.get(PUB_SCAN_LOCAL_WHITELIST_KEY);
    localWords = Object.keys(stored[PUB_SCAN_LOCAL_WHITELIST_KEY] || {});
  } catch (e) { /* optional */ }
  if (shared) {
    learnedWhitelist = new Set([...shared, ...localWords]);
    learnedWhitelistFetchedAt = Date.now();
  } else {
    // Backend unreachable: keep the shared words we had (if any), add the local
    // ones, and ask again in 2 minutes rather than on every check.
    if (learnedWhitelist) for (const w of localWords) learnedWhitelist.add(w);
    else learnedWhitelist = new Set(localWords);
    learnedWhitelistFetchedAt = Date.now() - WHITELIST_TTL_MS + WHITELIST_RETRY_MS;
  }
  return learnedWhitelist;
}

// classifyFlag ('different-word' | 'near-edit') is imported from
// modules/spellcheck-confidence.js — shared with the edit-page inline
// validator so both surfaces classify dismissals identically.

function checkSpellingDict(text, dictMap) {
  if (!text || !dictMap) return [];
  const words = text.match(/\b[a-zåäöüA-ZÅÄÖÜ]{4,}\b/g) || [];
  const found = [];
  const seen = new Set();
  for (const word of words) {
    const lower = word.toLowerCase();
    const correction = dictMap[lower];
    if (correction && !seen.has(lower)) {
      seen.add(lower);
      found.push({ word: lower, correction });
    }
  }
  return found;
}

// ─── Progress reporting ─────────────────────────────────────────────

function reportProgress(msg) {
  chrome.storage.local.set({ [PUB_SCAN_PROGRESS_KEY]: msg });
}

function clearProgress() {
  chrome.storage.local.remove(PUB_SCAN_PROGRESS_KEY);
}

// ─── Main scan orchestrator ─────────────────────────────────────────

let scanRunning = false;
export const isPublicationScanRunning = () => scanRunning;

export async function runBackgroundPublicationScan() {
  if (scanRunning) return null;
  scanRunning = true;

  try {
    // Create offscreen document for HTML parsing
    await ensureOffscreen();

    // Reset spell cache to load fresh from storage
    spellCache = null;

    // Load dictionary + learned shared whitelist. Force-refresh so a word
    // confirmed seconds ago (✓) is honored on this very scan, not 30 min later.
    const dictMap = await loadMisspellingsMap();
    await loadLearnedWhitelist(true);
    await refreshConsensusDict();

    reportProgress('Hämtar publiceringslista...');

    // Fetch publishables list
    const baseUrl = '/admin/sas/publishables';
    let firstPageHtml;
    try {
      firstPageHtml = await fetchPageHtml(baseUrl);
    } catch (e) {
      console.warn('[PubScanBG] Could not fetch publishables (user may not be logged in):', e.message);
      clearProgress();
      return null;
    }

    // Check if we got a login redirect instead of actual content
    if (firstPageHtml.includes('/admin/login') && !firstPageHtml.includes('Publicerbara')) {
      clearProgress();
      return null;
    }

    const totalPages = await detectPublishablePages(firstPageHtml);
    let allItems = await parsePublishablesPage(firstPageHtml);

    if (totalPages > 1) {
      for (let p = 2; p <= totalPages; p++) {
        reportProgress(`Hämtar sida ${p}/${totalPages}...`);
        const html = await fetchPageHtml(`${baseUrl}?page=${p}`);
        const pageItems = await parsePublishablesPage(html);
        allItems.push(...pageItems);
      }
    }

    const totalItems = allItems.length;
    if (totalItems === 0) {
      const result = { _version: PUB_SCAN_RESULT_VERSION, scannedAt: new Date().toISOString(), dictVersion: consensusDict?.version || null, sharedBackend: getSharedBackendStatus(), totalItems: 0, items: {}, order: [] };
      await chrome.storage.local.set({ [PUB_SCAN_CACHE_KEY]: result });
      clearProgress();
      return result;
    }

    const previous = (await chrome.storage.local.get(PUB_SCAN_CACHE_KEY))[PUB_SCAN_CACHE_KEY];

    // Deep scan: show + edit page, rules and spelling, a few items at a time.
    const records = [];
    let scanned = 0;
    for (let i = 0; i < allItems.length; i += PUB_SCAN_BATCH_SIZE) {
      const batch = allItems.slice(i, i + PUB_SCAN_BATCH_SIZE);
      records.push(...await Promise.all(batch.map(item => scanItemDeep(item, dictMap))));
      scanned += batch.length;
      reportProgress(`Kontrollerar ${Math.min(scanned, totalItems)} av ${totalItems}…`);
    }

    const items = {};
    for (const r of records) items[r.itemId] = r;
    const result = {
      _version: PUB_SCAN_RESULT_VERSION,
      scannedAt: new Date().toISOString(),
      dictVersion: consensusDict?.version || null,
      sharedBackend: getSharedBackendStatus(), // ok | unconfigured | error: <msg> | unknown
      totalItems,
      items,
      order: records.map(r => r.itemId), // queue order as Auctionet lists it
      ruleCounts: countRules(records),    // spec §2.2: log hits per rule
    };
    console.info('[PubScanBG] Rule hits this scan:', result.ruleCounts);

    await chrome.storage.local.set({ [PUB_SCAN_CACHE_KEY]: result });
    await saveSpellCache();
    await promoteStickyErrors(result);
    await logResolved(previous, result);
    await logSeen(result);
    clearProgress();
    return result;

  } catch (error) {
    console.error('[PubScanBG] Scan failed:', error);
    clearProgress();
    return null;
  } finally {
    scanRunning = false;
    // Close offscreen document to free resources (awaited, so a sticky recheck
    // started right after the scan opens a fresh one instead of racing the close).
    if (!stickyRecheckRunning) await closeOffscreen();
  }
}

// ─── Fix detection → shared event log (UI redesign spec §5) ──────────

function countRules(records) {
  const counts = {};
  for (const r of records) for (const i of r.issues) {
    const k = `${i.id}:${i.level}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  return counts;
}

// Photo warnings hidden for an item by a reviewer (shared, Worker).
async function loadSuppressions() {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) return new Set();
  try {
    const rows = await scFetch('GET', '/pub/suppress');
    return new Set((Array.isArray(rows) ? rows : []).map(r => `${r.item_id}|${r.kind}`));
  } catch (e) {
    return new Set();
  }
}

// An issue that disappeared while the item stayed in the queue was fixed by
// the cataloguer → one 'resolved' event (the Worker counts it once even when
// several machines scan). Whitelisted words and suppressed photo warnings were
// handled, not fixed, so they are excluded. Only compares like with like: the
// first scan after a model change has no baseline. Spelling is compared only
// when both scans read it the same way: the confirmer answered this time (a
// failed LanguageTool drops all of its flags), and the dictionary, lists and
// code were the same (spellFp).
async function logResolved(previous, result, onlyItemId = null) {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch || !previous || previous._version !== PUB_SCAN_RESULT_VERSION || !previous.items) return 0;
  const suppressed = await loadSuppressions();
  const whitelist = learnedWhitelist || new Set();
  const wasHandled = (itemId) => (issue) =>
    (issue.kind === 'spelling' && issue.word && whitelist.has(issue.word.toLowerCase())) ||
    (isPhotoIssue(issue) && suppressed.has(`${itemId}|images`));
  const events = [];
  for (const [id, now] of Object.entries(result.items)) {
    if (onlyItemId && Number(id) !== Number(onlyItemId)) continue;
    const before = previous.items[id];
    if (!before || !before.scanned || !now.scanned) continue;
    const spellComparable = !spellUnchecked(now) && (before.spellFp || null) === (now.spellFp || null);
    for (const issue of resolvedIssues(before.issues, now.issues, wasHandled(id))) {
      if (issue.kind === 'spelling' && !spellComparable) continue;
      events.push({ item_id: Number(id), event: 'resolved', rule_id: issue.id, word: issue.word || '', estimate: now.estimate || null });
    }
  }
  for (let i = 0; i < events.length; i += 200) {
    try { await scFetch('POST', '/pub/events', { events: events.slice(i, i + 200) }); }
    catch (e) { console.warn('[PubScanBG] Could not log fixes:', e.message); }
  }
  return events.length;
}

// ─── Measure the rules that are not active yet ───────────────────────
// Each item is reported once, the first time a scan reads it, with every rule
// it would trigger at the full standard (measureTags). The reviewer panel turns
// that into "14 of 61 gold lots had no weight" before a level is raised.
// v2 (2026-12-12): särskrivning tags and generic pairs were added, so every
// queue item is reported once more (the Worker ignores tags it already has).
const PUB_SCAN_SEEN_KEY = 'pubScanSeenReported2'; // { itemId: reportedAt }
const SEEN_KEEP = 3000;

async function logSeen(result) {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) return;
  try {
    const reported = (await chrome.storage.local.get(PUB_SCAN_SEEN_KEY))[PUB_SCAN_SEEN_KEY] || {};
    const fresh = Object.values(result.items || {}).filter(it => it.scanned && !reported[it.itemId]);
    for (let i = 0; i < fresh.length; i += 200) {
      const batch = fresh.slice(i, i + 200);
      const resp = await scFetch('POST', '/pub/seen', { items: batch.map(it => ({ item_id: Number(it.itemId), tags: measureTags(it), pairs: it.splitPairs || [] })) });
      if (!resp?.ok) break; // route missing or refused: try again next scan
      for (const it of batch) reported[it.itemId] = Date.now();
    }
    const ids = Object.keys(reported);
    if (ids.length > SEEN_KEEP) ids.sort((a, b) => reported[a] - reported[b]).slice(0, ids.length - SEEN_KEEP).forEach(id => delete reported[id]);
    await chrome.storage.local.set({ [PUB_SCAN_SEEN_KEY]: reported });
    chrome.storage.local.remove('pubScanSeenReported'); // the v1 list
  } catch (e) {
    console.warn('[PubScanBG] Could not log rule measurements:', e.message);
  }
}

// ─── Recheck one item (dashboard "Öppna och rätta" → back) ───────────

const spellUnchecked = r => (r.issues || []).some(i => i.id === 'spell_unchecked');

// The card's contract (message 'recheck-publication-item'):
//   item in the latest scan            → { item, fixed }
//   only in the published-with-errors  → { sticky: <updated entry> | null }
//   (sticky) list                         null = fixed, removed from storage
// Returns null when the item is in neither, or the recheck failed.
export async function recheckPublicationItem(itemId) {
  const stored = (await chrome.storage.local.get(PUB_SCAN_CACHE_KEY))[PUB_SCAN_CACHE_KEY];
  if (!stored || stored._version !== PUB_SCAN_RESULT_VERSION || !stored.items?.[itemId]) {
    return recheckStickyItem(itemId);
  }
  const previous = JSON.parse(JSON.stringify(stored));
  const old = stored.items[itemId];
  try {
    await ensureOffscreen();
    const dictMap = await loadMisspellingsMap();
    await loadLearnedWhitelist(true);
    // Fresh from storage, unless a full scan is using the in-memory cache now.
    if (!scanRunning) spellCache = null;
    const fresh = await scanItemDeep({ itemId: old.itemId, title: old.title, editUrl: old.editUrl, hasImage: old.imageCount !== 0 }, dictMap);
    // Keep the old record if the page could not be read this time.
    if (!fresh.scanned) return { item: old, fixed: 0 };
    // Re-read storage: a full scan may have finished meanwhile.
    const latest = (await chrome.storage.local.get(PUB_SCAN_CACHE_KEY))[PUB_SCAN_CACHE_KEY] || stored;
    if (latest.items?.[itemId]) {
      latest.items[itemId] = fresh;
      await chrome.storage.local.set({ [PUB_SCAN_CACHE_KEY]: latest });
    }
    await saveSpellCache();
    const fixed = await logResolved(previous, { items: { [itemId]: fresh } }, itemId);
    return { item: fresh, fixed };
  } catch (e) {
    console.warn(`[PubScanBG] Recheck of ${itemId} failed:`, e.message);
    return null;
  } finally {
    if (!scanRunning && !stickyRecheckRunning) closeOffscreen();
  }
}

// ─── Sticky errors: persist spelling errors beyond publishable queue ─────

async function loadStickyErrors() {
  try {
    const stored = await chrome.storage.local.get([PUB_SCAN_STICKY_KEY]);
    return stored[PUB_SCAN_STICKY_KEY] || {};
  } catch (e) {
    return {};
  }
}

async function saveStickyErrors(sticky) {
  await chrome.storage.local.set({ [PUB_SCAN_STICKY_KEY]: sticky });
}

/**
 * After a normal scan completes, save spelling errors as sticky entries.
 * Called from runBackgroundPublicationScan with the scan results.
 * An item whose page could not be read, or whose spelling could not be
 * confirmed (spell_unchecked), says nothing about its errors: its sticky
 * entry is left as it was (a new one is still started from what was found).
 */
async function promoteStickyErrors(scanResult) {
  if (!scanResult?.items) return;
  const sticky = await loadStickyErrors();
  const now = Date.now();
  const inQueue = new Set(Object.keys(scanResult.items).map(Number));
  const redSpelling = r => (r.issues || []).filter(i => i.kind === 'spelling' && i.level === 'block' && i.word);

  for (const r of Object.values(scanResult.items)) {
    if (!r.scanned) continue;
    const unchecked = spellUnchecked(r);
    if (unchecked && sticky[r.itemId]) continue;
    const spell = redSpelling(r);
    if (spell.length) {
      sticky[r.itemId] = {
        itemId: r.itemId, title: r.title, editUrl: r.editUrl, showUrl: r.showUrl,
        estimate: r.estimate || 0, imageCount: r.imageCount, hasKeywords: r.hasKeywords,
        issues: spell,
        firstDetectedAt: sticky[r.itemId]?.firstDetectedAt || now,
        lastCheckedAt: now,
        isPublished: false,
      };
    } else if (!unchecked && sticky[r.itemId] && !sticky[r.itemId].isPublished) {
      delete sticky[r.itemId]; // fixed while still in the queue
    }
  }
  for (const [id, entry] of Object.entries(sticky)) {
    if (!inQueue.has(Number(id)) && !entry.isPublished) { entry.isPublished = true; entry.publishedAt = now; }
    if (now - entry.firstDetectedAt > STICKY_MAX_AGE_MS) delete sticky[id];
  }
  await saveStickyErrors(sticky);
}

/**
 * Re-read one published item with sticky errors and re-run its spelling.
 * Updates `entry` in place. Returns 'fixed' (no red spelling left), 'open'
 * (still has errors; entry.issues updated) or 'unchecked' (page or checker
 * unavailable: entry untouched, never read as "fixed").
 */
async function recheckStickyEntry(entry, dictMap, now = Date.now()) {
  try {
    const editHtml = await fetchPageHtml(entry.editUrl);
    const editFields = await parseEditPageFields(editHtml);

    // Also fetch show page for description/condition
    const showUrl = entry.showUrl || entry.editUrl.replace(/\/edit$/, '');
    const showHtml = await fetchPageHtml(showUrl);
    const showData = await parseShowPageForScan(showHtml);

    const combinedText = [editFields.editTitle, showData.description, showData.condition].filter(Boolean).join(' ');

    let spellingErrors;
    const stickyFields = [editFields.editTitle, showData.description, showData.condition];
    const consensus = await consensusSpellcheck(stickyFields, editFields.artist, entry.itemId, dictMap);
    if (consensus) {
      // Transient confirmer failure: leave the sticky entry untouched.
      if (!consensus.ok) return 'unchecked';
      // Sticky rows are what blocks: red words, and a grey word in the search word.
      spellingErrors = consensus.flags.filter(f => spellIssue(f, stickyFields).level === 'block');
    } else {
      const { errors: checkerErrors, cacheable } = await runSpellcheck(combinedText);
      // Transient checker failure: leave the sticky entry untouched rather than
      // treating "no result" as "fixed".
      if (!cacheable) return 'unchecked';
      spellingErrors = checkerErrors;
      // Merge dictionary results
      const dictErrors = checkSpellingDict(combinedText, dictMap);
      const ltWords = new Set(spellingErrors.map(e => e.word.toLowerCase()));
      for (const de of dictErrors) {
        if (!ltWords.has(de.word.toLowerCase())) spellingErrors.push(de);
      }
      // Suppress whitelisted words (same final pass as the main scan).
      spellingErrors = dropArtistWords(filterWhitelistedWords(spellingErrors), editFields.artist);
    }

    entry.lastCheckedAt = now;
    // Update title in case it was changed
    if (editFields.editTitle) entry.title = editFields.editTitle;
    if (spellingErrors.length === 0) return 'fixed';
    entry.issues = spellingErrors.map(f => spellIssue(f, stickyFields));
    return 'open';
  } catch (e) {
    // Could not re-check — keep in sticky but don't remove
    console.warn(`[PubScanBG] Could not re-check sticky item ${entry.itemId}:`, e.message);
    return 'unchecked';
  }
}

// Write recheck outcomes onto the stored list as it is now (a scan or another
// recheck may have changed it meanwhile). Only entries still there are touched.
async function applyStickyOutcomes(outcomes) {
  const sticky = await loadStickyErrors();
  for (const { entry, outcome } of outcomes) {
    if (!sticky[entry.itemId]) continue;
    if (outcome === 'fixed') delete sticky[entry.itemId];
    else if (outcome === 'open') sticky[entry.itemId] = entry;
  }
  await saveStickyErrors(sticky);
  return sticky;
}

// The card's recheck of one published-with-errors row (see recheckPublicationItem).
async function recheckStickyItem(itemId) {
  const entry = (await loadStickyErrors())[itemId];
  if (!entry) return null;
  try {
    await ensureOffscreen();
    const dictMap = await loadMisspellingsMap();
    await loadLearnedWhitelist(true);
    const outcome = await recheckStickyEntry(entry, dictMap);
    await saveSpellCache();
    const sticky = await applyStickyOutcomes([{ entry, outcome }]);
    // 'unchecked': the row stays as it was; `unchecked` lets the card say so.
    return outcome === 'unchecked' ? { sticky: sticky[itemId] || null, unchecked: true } : { sticky: sticky[itemId] || null };
  } catch (e) {
    console.warn(`[PubScanBG] Recheck of sticky item ${itemId} failed:`, e.message);
    return null;
  } finally {
    if (!scanRunning && !stickyRecheckRunning) closeOffscreen();
  }
}

/**
 * Re-check published items with sticky errors to see if they've been fixed.
 * Runs from the 20-min alarm and after a manual full scan ("Kör nu").
 */
let stickyRecheckRunning = false;

export async function recheckStickyErrors() {
  if (stickyRecheckRunning) return null;
  stickyRecheckRunning = true;
  let opened = false;

  try {
    const publishedEntries = Object.values(await loadStickyErrors()).filter(e => e.isPublished);
    if (publishedEntries.length === 0) return await loadStickyErrors();

    const dictMap = await loadMisspellingsMap();
    await loadLearnedWhitelist(true);
    await ensureOffscreen();
    opened = true;

    const now = Date.now();
    const outcomes = [];
    // Re-check in batches
    for (let i = 0; i < publishedEntries.length; i += PUB_SCAN_BATCH_SIZE) {
      const batch = publishedEntries.slice(i, i + PUB_SCAN_BATCH_SIZE);
      outcomes.push(...await Promise.all(batch.map(async entry => ({ entry, outcome: await recheckStickyEntry(entry, dictMap, now) }))));
    }
    await saveSpellCache();
    return await applyStickyOutcomes(outcomes);
  } catch (error) {
    console.error('[PubScanBG] Sticky recheck failed:', error);
    return null;
  } finally {
    stickyRecheckRunning = false;
    if (opened && !scanRunning) await closeOffscreen();
  }
}

export { PUB_SCAN_CACHE_KEY, PUB_SCAN_PROGRESS_KEY, PUB_SCAN_STICKY_KEY, PUB_SCAN_RESULT_VERSION };
// Test hooks (docs/consensus-dictionary/smoke-scanner.mjs).
export const __test = { scanItemDeep, fetchPageHtml, spellcheckItem, logResolved, promoteStickyErrors, loadMisspellingsMap, refreshConsensusDict, loadConsensusDict };
