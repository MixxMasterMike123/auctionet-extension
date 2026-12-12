/**
 * Publication Scanner — Background Service Worker Module
 * Runs publication queue quality scans independently of any open tab.
 * Results are cached in chrome.storage.local for the dashboard to render.
 *
 * DOMParser is not available in service workers, so HTML parsing is
 * delegated to an offscreen document (offscreen.html / offscreen.js).
 */

import { classifyFlag } from './modules/spellcheck-confidence.js';
import { buildDictionary, checkText } from './modules/consensus-spellcheck.js';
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
const PUB_SCAN_SPELL_VERSION = 9; // Bumped: consensus-dictionary spellcheck (cache now holds raw confirmer words, not verdicts)
const PUB_SCAN_TIER_STATS_KEY = 'pubScanTierStats';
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

const looksValid = d => d && typeof d.version === 'number' && d.sv && typeof d.sv === 'object' &&
  Object.keys(d.sv).length >= CONSENSUS_MIN_SV_WORDS;

async function loadConsensusDict() {
  if (consensusDict || consensusDictFailed) return consensusDict;
  try {
    const resp = await fetch(chrome.runtime.getURL(CONSENSUS_DICT_PATH));
    let json = await resp.json();
    try {
      const remote = (await chrome.storage.local.get(CONSENSUS_REMOTE_KEY))[CONSENSUS_REMOTE_KEY];
      if (looksValid(remote?.data) && remote.data.version > (json.version || 0)) json = remote.data;
    } catch (e) { /* no stored download — bundled file */ }
    consensusDict = buildDictionary(json);
  } catch (e) {
    consensusDictFailed = true;
    console.warn('[PubScanBG] Consensus dictionary failed to load — using legacy spellcheck:', e.message);
  }
  return consensusDict;
}

// At most every 12 h: ask the Worker for its latest version and download it if
// newer. Any failure keeps the current dictionary (never "no dictionary").
async function refreshConsensusDict() {
  const scFetch = globalThis.__spellcheckFetch;
  if (!scFetch) return;
  try {
    const stored = await chrome.storage.local.get(CONSENSUS_CHECKED_KEY);
    if (Date.now() - (stored[CONSENSUS_CHECKED_KEY] || 0) < CONSENSUS_CHECK_INTERVAL_MS) return;
    await chrome.storage.local.set({ [CONSENSUS_CHECKED_KEY]: Date.now() });
    const current = (await loadConsensusDict())?.version || 0;
    const latest = await scFetch('GET', '/dictionary/version');
    if (!latest || !(latest.version > current)) return;
    const data = await scFetch('GET', '/dictionary');
    if (!looksValid(data) || data.version !== latest.version) {
      console.warn('[PubScanBG] Downloaded dictionary rejected (invalid or version mismatch)');
      return;
    }
    await chrome.storage.local.set({ [CONSENSUS_REMOTE_KEY]: { version: data.version, data } });
    consensusDict = null; // reload on next use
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

async function fetchPageHtml(path) {
  const url = path.startsWith('http') ? path : AUCTIONET_BASE + path;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      credentials: 'include',
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.text();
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

// ─── Quality checks ─────────────────────────────────────────────────

function runPhase1Checks(item) {
  const issues = [];
  if (!item.hasImage) {
    issues.push({ text: '0 bilder (saknar primärbild)', severity: 'critical' });
  }
  if (!item.title || !item.title.trim()) {
    issues.push({ text: 'Saknar titel', severity: 'warning' });
  } else if (item.title.replace(/^\d+\.\s*/, '').length < PUB_SCAN_MIN_TITLE_LENGTH) {
    issues.push({ text: 'Kort titel (< 15 tecken)', severity: 'warning' });
  }
  return issues;
}

async function runPhase2Checks(editData, dictMap, itemId) {
  const issues = [];

  // Image checks
  if (editData.imageCount === 0) {
    issues.push({ text: '0 bilder', severity: 'critical' });
  } else if (editData.imageCount === 1) {
    issues.push({ text: '1 bild', severity: 'critical' });
  } else if (editData.imageCount === 2) {
    issues.push({ text: '2 bilder', severity: 'critical' });
  }

  // Artist name in title
  if (editData.editTitle) {
    const capsMatch = editData.editTitle.match(/^([A-ZÅÄÖÜ][A-ZÅÄÖÜ\s,-]+?)\.\s+/);
    if (capsMatch) {
      const capsName = capsMatch[1].trim();
      const nameWords = capsName.split(/[\s,]+/).filter(w => w.length >= 2);
      if (nameWords.length >= 2 && nameWords.every(w => /^[A-ZÅÄÖÜ-]+$/.test(w))) {
        issues.push({ text: `Konstnärsnamn i titel ("${capsName}") — flytta till konstnärsfält`, severity: 'critical' });
      }
    }
  }

  // Description checks
  if (!editData.description) {
    issues.push({ text: 'Saknar beskrivning', severity: 'warning' });
  } else if (editData.description.length < PUB_SCAN_MIN_DESC_LENGTH) {
    issues.push({ text: 'Kort beskrivning (< 40 tecken)', severity: 'warning' });
  }

  // Condition checks
  if (!editData.condition) {
    issues.push({ text: 'Saknar kondition', severity: 'warning' });
  } else {
    const condLower = editData.condition.toLowerCase();
    if (/^bruksslitage\.?\s*$/i.test(editData.condition.trim())) {
      issues.push({ text: 'Endast "bruksslitage" — specificera typ av slitage', severity: 'warning' });
    } else if (PUB_SCAN_VAGUE_CONDITION_TERMS.some(term => condLower.includes(term))) {
      const matched = PUB_SCAN_VAGUE_CONDITION_TERMS.find(term => condLower.includes(term));
      if (editData.condition.length < 40) {
        issues.push({ text: `Vag kondition ("${matched}")`, severity: 'warning' });
      } else {
        issues.push({ text: `"${matched}" i kondition — överväg att specificera`, severity: 'warning' });
      }
    } else if (editData.condition.length < PUB_SCAN_MIN_CONDITION_LENGTH) {
      issues.push({ text: 'Kort kondition (< 15 tecken)', severity: 'warning' });
    }
  }

  // Spellcheck. Primary: consensus dictionary + confirmer (two tiers, red
  // "Stavfel" and grey "Kontrollera"). Fallback if the dictionary is missing:
  // the legacy LanguageTool/Haiku + filters pipeline below.
  const combinedText = [editData.editTitle || editData.title, editData.description, editData.condition].filter(Boolean).join(' ');
  const consensus = await consensusSpellcheck([editData.editTitle || editData.title, editData.description, editData.condition], editData.artist, itemId, dictMap);
  if (consensus) {
    issues.push(...spellIssuesFromFlags(consensus.flags));
  } else {
    issues.push(...await legacySpellIssues(combinedText, editData, dictMap, itemId));
  }

  // Repeated measurement units
  const descText = editData.description || '';
  const descLines = descText.replace(/<[^>]*>/g, '').split(/\n/);
  for (const line of descLines) {
    const unitMatches = line.match(/\d+([.,]\d+)?\s*(cm|mm)\b/gi);
    if (unitMatches && unitMatches.length >= 3) {
      const units = unitMatches.map(m => m.match(/(cm|mm)/i)?.[1]?.toLowerCase());
      if (units.every(u => u === units[0])) {
        issues.push({ text: `Måttenhet upprepas — skriv "${units[0]}" bara efter sista måttet`, severity: 'warning' });
        break;
      }
    }
  }

  return issues;
}

// ─── Consensus spellcheck ───────────────────────────────────────────

// Runs the chain on an item's fields (title, description, condition), joined
// by newlines so each field starts a sentence. Returns { flags, ok } or null
// when the dictionary is unavailable. The confirmer (LanguageTool/Haiku) result is
// cached per item+text; the chain verdict is never cached, so whitelist and
// dictionary changes apply on the next scan.
async function consensusSpellcheck(fields, artist, itemId, dictMap) {
  const d = await loadConsensusDict();
  if (!d) return null;
  const clean = fields
    .filter(Boolean)
    .map(f => String(f).replace(/<[^>]*>/g, ' ').replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').trim())
    .filter(Boolean)
    .join('\n');
  const conf = await getConfirmerWords(itemId, clean);
  const ltRejects = new Set(conf.words.flatMap(w => String(w.word || '').toLowerCase().split(/\s+/)));
  const whitelist = new Set([...(learnedWhitelist || []), ...(safeWordsSet || [])]);
  const flags = checkText(clean, d, {
    artist: artist || '',
    whitelist,
    rejected: learnedRejected || new Set(),
    curated: new Map(Object.entries(dictMap || {})),
    ltRejects,
  });
  return { flags, ok: conf.ok };
}

// Confirmer words for a text: cached raw LanguageTool/Haiku findings.
// A failed confirmer is never cached (next scan retries).
async function getConfirmerWords(itemId, text) {
  if (itemId) {
    const cached = await getCachedSpellcheck(itemId, text, 'consensus-v1');
    if (cached) return { words: cached, ok: true };
  }
  let result;
  if ((await getSpellEngine()) === 'haiku') {
    try {
      result = { words: await checkSpellingAI(text), ok: true };
    } catch (err) {
      if (err?.code !== 'NO_API_KEY') result = { words: [], ok: false };
    }
  }
  if (!result) {
    const lt = await checkSpellingLanguageTool(text);
    result = { words: lt || [], ok: lt !== null };
  }
  if (result.ok && itemId) await setCachedSpellcheck(itemId, text, result.words, 'consensus-v1');
  return result;
}

// Flags → scan issues: red "Stavfel" (spelling + formatting) and grey
// "Kontrollera" (check). spellWords carry kind/tier for the dashboard chips.
function spellIssuesFromFlags(flags) {
  const toWord = f => ({
    word: f.word,
    correction: f.correction || '',
    confidence: classifyFlag(f.word, f.correction || ''),
    curated: !!f.curated,
    kind: f.kind,
  });
  const red = flags.filter(f => f.kind !== 'check');
  const grey = flags.filter(f => f.kind === 'check');
  const issues = [];
  if (red.length) {
    issues.push({
      text: `Stavfel: ${red.map(f => `"${f.word}" → "${f.correction || ''}"`).join(', ')}`,
      severity: 'critical', tier: 'spelling', spellWords: red.map(toWord),
    });
  }
  if (grey.length) {
    issues.push({
      text: `Kontrollera: ${grey.map(f => `"${f.word}"`).join(', ')}`,
      severity: 'info', tier: 'check', spellWords: grey.map(toWord),
    });
  }
  return issues;
}

// ─── Legacy spellcheck (fallback when the consensus dictionary is missing) ──

async function legacySpellIssues(combinedText, editData, dictMap, itemId) {
  const issues = [];
  let spellingErrors;
  if (itemId) {
    const cached = await getCachedSpellcheck(itemId, combinedText);
    if (cached) {
      spellingErrors = cached;
    } else {
      const { errors, cacheable } = await runSpellcheck(combinedText);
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
    spellingErrors = (await runSpellcheck(combinedText)).errors;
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
  if (spellingErrors.length > 0) {
    const corrections = spellingErrors.map(e => `"${e.word}" → "${e.correction}"`).join(', ');
    // Carry the structured pairs through so the dashboard's ✕ (Ignorera) can
    // record the flagged word(s) as correct. Tag each with a confidence so the
    // whitelist write knows whether to instant-promote (different-word false
    // positive) or require N independent dismissals (plausible near-edit typo).
    const spellWords = spellingErrors.map(e => ({
      word: e.word,
      correction: e.correction,
      confidence: classifyFlag(e.word, e.correction), // 'different-word' | 'near-edit'
      curated: isCuratedFlag(e.word, dictMap)
    }));
    issues.push({ text: `Stavfel: ${corrections}`, severity: 'critical', tier: 'spelling', spellWords });
  }
  return issues;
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

async function saveSpellCache() {
  if (!spellCache) return;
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
  if (entry && entry.hash === hash) return entry.results;

  // L2: Cloudflare Worker shared cache (shared across all users)
  const sharedResults = await getSharedCachedSpellcheck(itemId, hash);
  if (sharedResults !== null) {
    // Populate L1 with the shared result for next time
    cache[itemId] = { hash, results: sharedResults };
    return sharedResults;
  }

  return null; // True cache miss — need to run the spellchecker
}

async function setCachedSpellcheck(itemId, text, results, mode = 'legacy') {
  const hash = await spellHash(text, mode);

  // L1: Local cache
  const cache = await loadSpellCache();
  cache[itemId] = { hash, results };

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
  const cleanText = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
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
// Returns { errors, cacheable }.
async function runSpellcheck(text) {
  if ((await getSpellEngine()) !== 'haiku') {
    return { errors: validateSpellingResults((await checkSpellingLanguageTool(text)) || []), cacheable: true };
  }
  try {
    return { errors: validateSpellingResults(await checkSpellingAI(text), { properNounGuard: false }), cacheable: true };
  } catch (err) {
    if (err?.code === 'NO_API_KEY') {
      if (!loggedLanguageToolFallback) {
        loggedLanguageToolFallback = true;
        console.info('[PubScanBG] No Anthropic API key set — spellcheck falling back to LanguageTool');
      }
      return { errors: validateSpellingResults((await checkSpellingLanguageTool(text)) || []), cacheable: true };
    }
    console.warn('[PubScanBG] AI spellcheck failed — skipping (not cached):', err?.message || err);
    return { errors: [], cacheable: false };
  }
}

// ─── Spellcheck engine B: LanguageTool API (default; also the no-API-key fallback for Haiku) ──

async function checkSpellingLanguageTool(text) {
  if (!text || text.length < 5) return [];

  // Strip HTML tags and collapse whitespace
  const cleanText = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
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
      return null; // failure — callers must not cache this as "no errors"
    }

    const data = await response.json();
    if (!data.matches || !Array.isArray(data.matches)) return [];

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

const PUB_SCAN_LOCAL_WHITELIST_KEY = 'pubScanLocalWhitelist'; // { word: true }

async function loadLearnedWhitelist(force = false) {
  const fresh = Date.now() - learnedWhitelistFetchedAt < WHITELIST_TTL_MS;
  if (learnedWhitelist && fresh && !force) return learnedWhitelist;
  let shared = [];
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
  if (shared.length || localWords.length || !learnedWhitelist) {
    learnedWhitelist = new Set([...shared, ...localWords]);
    learnedWhitelistFetchedAt = Date.now();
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
      const result = { _version: 7, scannedAt: new Date().toISOString(), sharedBackend: getSharedBackendStatus(), totalItems: 0, critical: [], warnings: [], passed: 0 };
      await chrome.storage.local.set({ [PUB_SCAN_CACHE_KEY]: result });
      clearProgress();
      return result;
    }

    // Phase 1: surface checks
    allItems.forEach(item => { item.phase1Issues = runPhase1Checks(item); });

    // Phase 2: deep scan (show + edit page + spellcheck)
    let scanned = 0;
    for (let i = 0; i < allItems.length; i += PUB_SCAN_BATCH_SIZE) {
      const batch = allItems.slice(i, i + PUB_SCAN_BATCH_SIZE);
      await Promise.all(batch.map(async (item) => {
        if (!item.editUrl) {
          item.phase2Issues = [{ text: 'Saknar redigera-länk', severity: 'warning' }];
          return;
        }
        try {
          const showUrl = item.editUrl.replace(/\/edit$/, '');
          const [showHtml, editHtml] = await Promise.all([
            fetchPageHtml(showUrl),
            fetchPageHtml(item.editUrl)
          ]);
          const showData = await parseShowPageForScan(showHtml);
          const editFields = await parseEditPageFields(editHtml);
          const editData = {
            title: item.title, editTitle: editFields.editTitle, artist: editFields.artist,
            imageCount: showData.imageCount, description: showData.description,
            condition: showData.condition, keywords: editFields.keywords,
            estimate: editFields.estimate
          };
          item.showUrl = showUrl;
          item.editData = editData;
          item.phase2Issues = await runPhase2Checks(editData, dictMap, item.itemId);
        } catch (e) {
          console.error(`[PubScanBG] Failed to scan item ${item.itemId}:`, e);
          item.phase2Issues = [{ text: 'Kunde inte skannas', severity: 'warning' }];
        }
      }));
      scanned += batch.length;
      reportProgress(`Skannar ${Math.min(scanned, totalItems)}/${totalItems}...`);
    }

    // Build final results
    const critical = [];
    const warnings = [];
    let passed = 0;
    let missingKeywords = 0;
    let highValueWithIssues = 0;
    const passedIds = [];
    const keywordMap = {};
    const estimateMap = {};

    allItems.forEach(item => {
      let hasKeywords = null;
      if (item.editData && item.editData.keywords !== undefined) {
        hasKeywords = item.editData.keywords !== '';
      }
      if (hasKeywords === false) missingKeywords++;
      if (hasKeywords !== null) keywordMap[item.itemId] = hasKeywords;

      let estimate = 0;
      if (item.editData && item.editData.estimate !== undefined) {
        estimate = item.editData.estimate || 0;
      }
      if (estimate > 0) estimateMap[item.itemId] = estimate;

      const allIssues = [...item.phase1Issues];
      if (item.phase2Issues) {
        item.phase2Issues.forEach(p2 => {
          const p2Text = typeof p2 === 'string' ? p2 : p2.text;
          const isDupImage = p2Text.match(/^\d+ bild/) && allIssues.some(p1 => (typeof p1 === 'string' ? p1 : p1.text).includes('bilder'));
          if (!isDupImage) allIssues.push(p2);
        });
      }
      if (allIssues.length === 0) { passed++; passedIds.push(item.itemId); return; }

      if (estimate >= PUB_SCAN_HIGH_VALUE_THRESHOLD) highValueWithIssues++;

      const hasCritical = allIssues.some(i => (typeof i === 'string' ? 'warning' : i.severity) === 'critical');
      const showUrl = item.showUrl || (item.editUrl ? item.editUrl.replace(/\/edit$/, '') : null);
      const entry = {
        itemId: item.itemId,
        title: item.title,
        editUrl: item.editUrl,
        showUrl: showUrl,
        issues: allIssues.map(i => typeof i === 'string'
          ? { text: i, severity: 'warning' }
          : { text: i.text, severity: i.severity, ...(i.spellWords ? { spellWords: i.spellWords, tier: i.tier || 'spelling' } : {}) }),
        severity: hasCritical ? 'critical' : (allIssues.every(i => typeof i === 'object' && i.severity === 'info') ? 'info' : 'warning'),
        imageCount: item.editData ? item.editData.imageCount : (item.hasImage ? null : 0),
        hasKeywords: hasKeywords,
        estimate: estimate
      };
      if (hasCritical) critical.push(entry); else warnings.push(entry);
    });

    const result = {
      _version: 7, // bumped: issues now carry structured spellWords for the learned whitelist
      scannedAt: new Date().toISOString(),
      dictVersion: consensusDict?.version || null,
      sharedBackend: getSharedBackendStatus(), // ok | unconfigured | error: <msg> | unknown
      totalItems,
      critical,
      warnings,
      passed,
      missingKeywords,
      highValueWithIssues,
      _passedIds: passedIds,
      _keywordMap: keywordMap,
      _estimateMap: estimateMap
    };

    await chrome.storage.local.set({ [PUB_SCAN_CACHE_KEY]: result });
    await saveSpellCache();
    await promoteStickyErrors(result);
    await updateTierStats(result, new Set(allItems.filter(it => it.editData).map(it => it.itemId)));
    clearProgress();
    return result;

  } catch (error) {
    console.error('[PubScanBG] Scan failed:', error);
    clearProgress();
    return null;
  } finally {
    scanRunning = false;
    // Close offscreen document to free resources
    closeOffscreen();
  }
}

// ─── Tier accuracy stats (dashboard "Träffsäkerhet per vecka") ──────
// Per ISO week and tier (spelling = red "Stavfel", check = grey "Kontrollera"):
//   flagged   — new (item, word) flags seen this week
//   fixed     — a flagged word disappeared while the item was still in the queue
//               and the word was not whitelisted ⇒ the cataloguer corrected it (true alarm)
//   confirmed — someone clicked ✓ "rätt ord" (false alarm); written by the dashboard
// False share = confirmed / (confirmed + fixed). Items that leave the queue with
// the flag unresolved are dropped (no verdict). Formatting flags are not counted.

export function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const emptyTierWeek = () => ({
  spelling: { flagged: 0, fixed: 0, confirmed: 0 },
  check: { flagged: 0, fixed: 0, confirmed: 0 },
});

async function updateTierStats(scanResult, scannedIds) {
  try {
    const stored = (await chrome.storage.local.get(PUB_SCAN_TIER_STATS_KEY))[PUB_SCAN_TIER_STATS_KEY] || {};
    const stats = { open: stored.open || {}, weeks: stored.weeks || {} };
    const week = isoWeek();
    const w = stats.weeks[week] || (stats.weeks[week] = emptyTierWeek());

    const current = new Map(); // "itemId|word" → tier
    for (const item of [...(scanResult.critical || []), ...(scanResult.warnings || [])]) {
      for (const issue of item.issues || []) {
        if (!Array.isArray(issue.spellWords)) continue;
        for (const sw of issue.spellWords) {
          if (sw.kind === 'formatting') continue;
          current.set(`${item.itemId}|${String(sw.word || '').toLowerCase()}`, issue.tier === 'check' ? 'check' : 'spelling');
        }
      }
    }
    for (const [key, tier] of current) {
      if (!stats.open[key]) { stats.open[key] = { tier, week }; w[tier].flagged++; }
    }
    const whitelist = learnedWhitelist || new Set();
    for (const [key, o] of Object.entries(stats.open)) {
      if (current.has(key)) continue;
      const [id, word] = key.split('|');
      // Still in the queue and scanned OK, word not whitelisted ⇒ it was corrected.
      if (scannedIds.has(Number(id)) && !whitelist.has(word)) w[o.tier === 'check' ? 'check' : 'spelling'].fixed++;
      delete stats.open[key];
    }
    // Keep the last 12 weeks.
    for (const k of Object.keys(stats.weeks).sort().slice(0, -12)) delete stats.weeks[k];
    await chrome.storage.local.set({ [PUB_SCAN_TIER_STATS_KEY]: stats });
  } catch (e) {
    console.warn('[PubScanBG] Tier stats update failed:', e.message);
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
 */
async function promoteStickyErrors(scanResult) {
  if (!scanResult) return;
  const sticky = await loadStickyErrors();
  const now = Date.now();

  // Track which items are currently in the publishable queue
  const publishableIds = new Set();
  [...(scanResult.critical || []), ...(scanResult.warnings || [])].forEach(item => {
    publishableIds.add(item.itemId);
  });
  // Also include passed items
  (scanResult._passedIds || []).forEach(id => publishableIds.add(id));

  // Add new spelling errors from this scan
  const allItems = [...(scanResult.critical || []), ...(scanResult.warnings || [])];
  for (const item of allItems) {
    const spellingIssues = item.issues.filter(i => {
      const text = typeof i === 'string' ? i : i.text;
      return text.startsWith('Stavfel:');
    });
    if (spellingIssues.length > 0) {
      sticky[item.itemId] = {
        itemId: item.itemId,
        title: item.title,
        editUrl: item.editUrl,
        showUrl: item.showUrl || (item.editUrl ? item.editUrl.replace(/\/edit$/, '') : null),
        issues: spellingIssues.map(i => typeof i === 'string'
          ? { text: i, severity: 'critical' }
          : { text: i.text, severity: i.severity, ...(i.spellWords ? { spellWords: i.spellWords, tier: i.tier || 'spelling' } : {}) }),
        estimate: item.estimate || 0,
        firstDetectedAt: sticky[item.itemId]?.firstDetectedAt || now,
        lastCheckedAt: now,
        isPublished: false,
      };
    }
  }

  // Mark items that have left the publishable queue as published
  for (const [id, entry] of Object.entries(sticky)) {
    if (!publishableIds.has(parseInt(id)) && !publishableIds.has(id)) {
      entry.isPublished = true;
      if (!entry.publishedAt) entry.publishedAt = now;
    }
  }

  // Remove expired entries (older than 7 days)
  for (const [id, entry] of Object.entries(sticky)) {
    if (now - entry.firstDetectedAt > STICKY_MAX_AGE_MS) {
      delete sticky[id];
    }
  }

  // Remove entries where the item is still in publishable queue and has no spelling errors
  // (i.e., the error was fixed while still in the queue)
  for (const [id, entry] of Object.entries(sticky)) {
    if (!entry.isPublished) {
      const stillHasError = allItems.some(item =>
        item.itemId == id && item.issues.some(i => {
          const text = typeof i === 'string' ? i : i.text;
          return text.startsWith('Stavfel:');
        })
      );
      if (!stillHasError) delete sticky[id];
    }
  }

  await saveStickyErrors(sticky);
}

/**
 * Re-check published items with sticky errors to see if they've been fixed.
 * Fetches the edit page of each published sticky item and re-runs spellcheck.
 */
let stickyRecheckRunning = false;

export async function recheckStickyErrors() {
  if (stickyRecheckRunning) return null;
  stickyRecheckRunning = true;

  try {
    const sticky = await loadStickyErrors();
    const publishedEntries = Object.values(sticky).filter(e => e.isPublished);

    if (publishedEntries.length === 0) {
      stickyRecheckRunning = false;
      return sticky;
    }

    const dictMap = await loadMisspellingsMap();
    await loadLearnedWhitelist(true);
    await ensureOffscreen();

    const now = Date.now();

    // Re-check in batches
    for (let i = 0; i < publishedEntries.length; i += PUB_SCAN_BATCH_SIZE) {
      const batch = publishedEntries.slice(i, i + PUB_SCAN_BATCH_SIZE);
      await Promise.all(batch.map(async (entry) => {
        try {
          const editHtml = await fetchPageHtml(entry.editUrl);
          const editFields = await parseEditPageFields(editHtml);

          // Also fetch show page for description/condition
          const showUrl = entry.showUrl || entry.editUrl.replace(/\/edit$/, '');
          const showHtml = await fetchPageHtml(showUrl);
          const showData = await parseShowPageForScan(showHtml);

          const combinedText = [editFields.editTitle, showData.description, showData.condition].filter(Boolean).join(' ');

          let spellingErrors;
          const consensus = await consensusSpellcheck([editFields.editTitle, showData.description, showData.condition], editFields.artist, entry.itemId, dictMap);
          if (consensus) {
            // Transient confirmer failure: leave the sticky entry untouched.
            if (!consensus.ok) return;
            // Sticky rows are the red tier only ("Kontrollera" never becomes sticky).
            spellingErrors = consensus.flags.filter(f => f.kind !== 'check');
          } else {
            const { errors: checkerErrors, cacheable } = await runSpellcheck(combinedText);
            // Transient AI failure: leave the sticky entry untouched rather than
            // treating "no result" as "fixed".
            if (!cacheable) return;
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

          if (spellingErrors.length === 0) {
            // Error is fixed — remove from sticky
            delete sticky[entry.itemId];
          } else {
            // Update the issues with current errors. Carry structured spellWords
            // (with confidence) so the dashboard can render per-word \u2713 chips on
            // published-with-errors rows, same as the main scan.
            const corrections = spellingErrors.map(e => `"${e.word}" \u2192 "${e.correction}"`).join(', ');
            const spellWords = spellingErrors.map(e => ({
              word: e.word,
              correction: e.correction,
              confidence: classifyFlag(e.word, e.correction),
              curated: e.curated ?? isCuratedFlag(e.word, dictMap),
              kind: e.kind || 'spelling'
            }));
            entry.issues = [{ text: `Stavfel: ${corrections}`, severity: 'critical', tier: 'spelling', spellWords }];
          }
        } catch (e) {
          // Could not re-check — keep in sticky but don't remove
          console.warn(`[PubScanBG] Could not re-check sticky item ${entry.itemId}:`, e.message);
        }
      }));
    }

    await saveStickyErrors(sticky);
    await closeOffscreen();
    stickyRecheckRunning = false;
    return sticky;
  } catch (error) {
    console.error('[PubScanBG] Sticky recheck failed:', error);
    stickyRecheckRunning = false;
    await closeOffscreen();
    return null;
  }
}

export { PUB_SCAN_CACHE_KEY, PUB_SCAN_PROGRESS_KEY, PUB_SCAN_STICKY_KEY, PUB_SCAN_TIER_STATS_KEY };
// Test hooks (docs/consensus-dictionary/smoke-scanner.mjs).
export const __test = { runPhase2Checks, updateTierStats, loadMisspellingsMap, refreshConsensusDict, loadConsensusDict };
