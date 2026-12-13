// modules/pubscan-card.js — the Publiceringskontroll card on /admin/sas.
//
// A publish-readiness worklist: one row per item, ordered by value × severity,
// filter tabs instead of error-type groups, and controls that either fix the
// listing or teach the system something correct.
// Spec: PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md; product truth: PRODUCT.md.
//
// The card never edits a listing. It links to Auctionet's own edit page, then
// rechecks the item when the reviewer comes back.
//
// createPubscanCard(container, deps) → { render(scan), loading(text),
//   progress(text), empty(), onVisible(), showTab(id) }
//
// Tabs (decision 2026-12-12): Att åtgärda · Fotokö · Klara · Publicerade med fel
// (+ Ignorerade when non-empty). The card always opens on Att åtgärda; the last
// tab is not remembered.
//
// Publicerade med fel: lots already live on Auctionet with red spelling. The
// Worker checks every live lot twice a day (GET /published-scan/results); this
// machine's sticky list adds what it saw being published. Rows that end within
// 24 h or are worth ≥ 3 000 kr also top Att åtgärda's "Måste rättas".
//
// deps: {
//   storage: { get(keys) → Promise<obj>, set(obj) → Promise, remove(keys) → Promise },
//   send(msg) → Promise<response|null>    (chrome.runtime message to the background)
//   employee() → string|null              (logged-in name from Auctionet's header)
//   openWordlist(), runScan(), updateNav(blockCount, fixCount, highValueTodo)
// }

import { escapeHTML } from './core/html-escape.js';
import { worstLevel, isDone, itemKind, matchCase, isPhotoIssue, levelIssues, normalizeRules, presetOf, photoBar, RULE_PRESETS, DEFAULT_RULES, HIGH_VALUE, PAIR_RULES, RED_SPELLING, inSearchWord } from './pubscan-rules.js';
import { ICON, KIND_ICON } from './pubscan-icons.js';

const K = {
  results: 'publicationScanResults',
  ignored: 'publicationScanIgnored',          // { itemId: true }
  sticky: 'publicationScanStickyErrors',
  localWhitelist: 'pubScanLocalWhitelist',      // { word: true } (scanner honours it too)
  trusted: 'pubScanTrustedReviewer',
  skips: 'pubScanSkips',                         // { scanId, keys: { "itemId|word": true } }
  confirmed: 'pubScanConfirmedWords',            // { word: true } — confirmed here, hidden on this machine
  rules: 'pubScanRules',                         // last shared rule switches seen (GET /config), for a fast start
  live: 'pubScanLiveResults',                    // { data, fetchedAt }: last good GET /published-scan/results
  adminPaths: 'pubScanAdminPaths',               // { itemId: "/admin/sas/sellers/…/items/<id>-…" } for live lots
};
const SESSION_PENDING = 'extPubscanPendingRecheck'; // [{ itemId, at }] — survives same-tab navigation
const SESSION_LIVE_FIXED = 'extPubscanLiveFixed';   // { itemId: fixedAt ms } — fixed here, public API not caught up yet
const PENDING_MAX = 20;
const PENDING_TTL = 3 * 60 * 60 * 1000;
const RESULT_VERSION = 8;
const SUMMARY_TTL = 2 * 60 * 1000;
const LIVE_TTL = 10 * 60 * 1000;    // reload the Worker's results on return after this long
const LIVE_RETRY_MS = 6000;         // the Worker takes one single-lot recheck per 5 s
const LIVE_RETRIES = 2;             // a full check takes about 5–10 s
const URGENT_MS = 24 * 60 * 60 * 1000; // a published lot ending within this tops Att åtgärda
const FOLD_MS = 260; // the row fold-away, a little longer than the CSS animation
const LIVE_NOTE = 'En stavningsrättelse är ingen väsentlig ändring – den behöver normalt inte skickas till budgivarna.';

const FIELD_SV = { title: 'titeln', description: 'beskrivningen', condition: 'konditionen' };
const TABS = [
  { id: 'todo', label: 'Att åtgärda' },
  { id: 'photo', label: 'Fotokö', icon: 'camera' },
  { id: 'done', label: 'Klara' },
  { id: 'published', label: 'Publicerade med fel' }, // always shown: its "Kontrollera publicerade nu" lives there
  { id: 'ignored', label: 'Ignorerade', onlyIfAny: true },
];

// ─── Small helpers ──────────────────────────────────────────────────────────
const esc = v => escapeHTML(String(v ?? ''));
const kr = n => (n > 0 ? `${Math.round(n).toLocaleString('sv-SE')} kr` : '–');
const cleanTitle = t => String(t || '').replace(/^\d+\.\s*/, '');
const wordKey = (itemId, word) => `${itemId}|${String(word || '').toLowerCase()}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sleep = ms => new Promise(res => setTimeout(res, ms));

// Only links that stay on this site: a same-origin path, or auctionet.com.
// "//host" and "/\host" are other sites to a browser.
function safeHref(url) {
  const s = String(url || '');
  if (s.startsWith('/') && !/^\/[/\\]/.test(s)) return s;
  if (/^https:\/\/auctionet\.com\//.test(s)) return s;
  return '#';
}

function relTime(iso) {
  if (!iso) return '';
  const mins = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (mins < 1) return 'just nu';
  if (mins < 60) return `${mins} min sedan`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} tim sedan`;
  return new Date(iso).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });
}

function clock(iso) {
  return iso ? new Date(iso).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' }) : '';
}

// "i dag", "i går" or "11 dec" (sv-SE's own short month ends in a dot: "11 dec.").
const MONTHS_SV = ['jan', 'feb', 'mars', 'apr', 'maj', 'juni', 'juli', 'aug', 'sep', 'okt', 'nov', 'dec'];
function dayText(t) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  if (diff === 0) return 'i dag';
  if (diff === 1) return 'i går';
  return `${d.getDate()} ${MONTHS_SV[d.getMonth()]}`;
}
const dayClock = t => `${dayText(t)} ${clock(t)}`;

// Time left before a lot ends, in plain Swedish: "45 min", "3 h", "2 d 4 h".
function endsIn(ms) {
  const mins = Math.max(1, Math.floor((ms - Date.now()) / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `${h} h`;
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h / 24} d`;
}

// What a good photo set looks like for this kind of object (spec §3.3).
function photoChecklist(title, category) {
  const kind = itemKind(title, category);
  const head = String(title || '').split(',')[0];
  if (kind === 'jewellery') return ['Framsidan', 'Baksidan eller låset', 'Stämpeln på nära håll', 'Stenarna på nära håll', 'Buren, eller med något som visar storleken'];
  if (kind === 'coins' || kind === 'stamps') return ['Framsidan', 'Baksidan'];
  if (kind === 'watch') return ['Urtavlan', 'Baksidan på boetten', 'Märkningar och nummer', 'Armband och lås'];
  if (/\b(byrå|stol|stolar|bord|skåp|fåtölj|soffa|sekretär|hylla|skänk|pall|bänk|kommod)/i.test(head)) {
    return ['Framifrån', 'Från sidan', 'Baksidan', 'En detalj', 'Skador', 'Märkningar'];
  }
  if (/\b(olja|akvarell|litografi|etsning|serigrafi|träsnitt|gouache|teckning|pastell|blandteknik|grafik)/i.test(title)) {
    return ['Hela verket', 'Signaturen', 'Baksidan', 'Ramen på nära håll'];
  }
  return ['Hela föremålet', 'Detaljer', 'Märkningar eller stämplar', 'Skador'];
}

// Edit-page link that tells the edit page what to highlight (pubfix-assist.js).
// kind: 'check' (grey word), 'split' (särskrivning), 'hyphen' (missing hyphen) or none.
// live=1: the lot is already published (the edit page adds a note about bidders).
function fixUrl(item, word, suggestion, field, kind = '', base = item.editUrl) {
  if (!base) return '#';
  const u = new URL(base, location.origin);
  u.searchParams.set('pubfix', item.itemId);
  if (word) u.searchParams.set('hl', word);
  if (suggestion) u.searchParams.set('to', suggestion);
  if (field) u.searchParams.set('field', field);
  if (kind) u.searchParams.set('kind', kind);
  if (item.published) u.searchParams.set('live', '1');
  if (u.pathname.startsWith('//')) return '#'; // would leave the site as a protocol-relative link
  return u.pathname + u.search;
}

// Admin item pages are nested (/admin/sas/sellers/<sid>/contracts/<cid>/items/
// <id>-<slug>), the public API gives neither seller nor contract, and there is
// no /admin/…/items/<id> shortcut. Staff find a lot by searching its number in
// the admin search; so does the card, and keeps the item link the results show
// (the same lookup Räddningslistan used, July–October 2026).
function adminSearchUrls(itemId, doc = document) {
  const urls = [];
  const form = doc.querySelector('form[action*="search"], .site-header form[action]');
  const action = form?.getAttribute('action') || '';
  if (action.startsWith('/') && !/^\/[/\\]/.test(action)) {
    const input = form.querySelector('input[type="search"], input[type="text"]');
    urls.push(`${action.replace(/[?#].*$/, '')}?${encodeURIComponent(input?.name || 'q')}=${itemId}`);
  }
  urls.push(`/admin/sas/search?q=${itemId}`, `/admin/sas/items?q=${itemId}`, `/admin/sas/items?search=${itemId}`);
  return [...new Set(urls)];
}

// The item's own admin path in a page of HTML (an admin search result), or
// null. "/items/123" never matches item 1234.
function adminPathFromHtml(html, itemId) {
  const id = Number(itemId);
  if (!(id > 0)) return null;
  const re = new RegExp(`^(/admin/[^?#"'\\s]*?/items/${id}(?:-[^/?#"'\\s]*)?)(?:/edit)?/?(?:[?#]|$)`);
  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = m[1].replace(/&amp;/g, '&').replace(/^https:\/\/auctionet\.com(?=\/)/, '');
    const hit = re.exec(href);
    if (hit) return hit[1];
  }
  return null;
}

// What a red spelling issue is called on the card and in the edit-page bar.
const redLabel = i => PAIR_RULES[i.id] || (i.id === 'spell_format' ? 'Mellanslag saknas' : 'Stavfel');
const fixKind = i => !i ? '' : i.id === 'spell_kontrollera' ? 'check' : i.id === 'split_compound' ? 'split' : i.id === 'compound_hyphen' ? 'hyphen' : '';

// ─── Published lots (the Worker's GET /published-scan/results) ──────────────
const validLive = d => !!d && typeof d === 'object' && Array.isArray(d.rows);

// What the Worker knows about a live lot that the sticky list does not.
const liveFields = w => (w ? {
  endsAt: w.ends_at || null, bidCount: Number.isInteger(w.bid_count) ? w.bid_count : null,
  url: w.url || null, lastSeen: w.last_seen || null,
} : {});

// The public API keeps the artist apart: "JOHN CHRISTOFORO. Kompostion, …",
// the way the admin edit title reads.
function liveTitle(w) {
  const title = String(w.title || '').trim();
  const artist = String(w.artist || '').trim();
  return artist && !title.toUpperCase().startsWith(artist.toUpperCase()) ? `${artist}. ${title}` : title;
}

// Items whose sticky recheck said "fixed" this session: { itemId: fixedAt ms }.
function readLiveFixed() {
  try {
    const v = JSON.parse(sessionStorage.getItem(SESSION_LIVE_FIXED) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch (e) { return {}; } // private mode
}

function writeLiveFixed(map) {
  try { sessionStorage.setItem(SESSION_LIVE_FIXED, JSON.stringify(map)); } catch (e) { /* private mode */ }
}

// ─── The card ───────────────────────────────────────────────────────────────
export function createPubscanCard(container, deps) {
  const S = {
    scan: null, ignored: {}, sticky: {}, whitelist: new Set(), sharedStatus: new Map(),
    confirmedHere: new Set(), trusted: false, skips: { scanId: null, keys: {} }, suppressed: new Set(),
    summary: null, summaryAt: 0, tab: 'todo', greyOpen: null,
    openTips: new Set(), openCheck: new Set(), confirming: null, approving: null, leaving: new Set(),
    progress: null, recheckBusy: new Set(), focusAfter: null, lastPct: null,
    rules: { ...DEFAULT_RULES }, ruleStats: null,
    wordNote: new Map(),   // wordKey → { kind: 'failed'|'rejected', announce } after "Ordet är rätt"
    statsOpen: false, navigatingUntil: 0,
    // The Worker's check of every published lot. data: GET /published-scan/results
    // (null before the first fetch, or a Worker without the route); failed: the
    // last fetch did not go through (data is then the last good one, if any).
    live: { data: null, fetchedAt: 0, failed: false },
    liveBusy: false, liveMsg: null,
    liveFixed: readLiveFixed(),
    // Admin item paths of live lots the queue never showed (adminPath()).
    adminPaths: {}, adminMiss: new Set(), resolvingPaths: false,
  };
  const pop = createPopover();

  container.addEventListener('click', onClick);
  container.addEventListener('auxclick', onAuxClick);
  container.addEventListener('keydown', onKeydown);
  // <details> toggle does not bubble; listen in the capture phase.
  container.addEventListener('toggle', e => {
    if (e.target.classList?.contains('ext-pk-stats')) S.statsOpen = e.target.open;
  }, true);
  pop.el.addEventListener('click', onPopoverClick);
  pop.el.addEventListener('keydown', onPopoverKeydown);

  // ── Data ──
  async function loadSideData() {
    const st = await deps.storage.get([K.ignored, K.sticky, K.localWhitelist, K.trusted, K.skips, K.confirmed, K.rules, K.live, K.adminPaths]);
    S.adminPaths = { ...(st[K.adminPaths] || {}), ...S.adminPaths };
    S.rules = normalizeRules(st[K.rules]);
    S.ignored = { ...(st[K.ignored] || {}) };
    S.sticky = st[K.sticky] || {};
    S.trusted = st[K.trusted] === true;
    S.skips = st[K.skips] || { scanId: null, keys: {} };
    S.confirmedHere = new Set(Object.keys(st[K.confirmed] || {}));
    S.whitelist = new Set(Object.keys(st[K.localWhitelist] || {}).map(w => w.toLowerCase()));
    // The last good published check, until (or unless) a fresh one arrives.
    const cached = st[K.live];
    if (!S.live.data && validLive(cached?.data)) S.live = { data: cached.data, fetchedAt: Number(cached.fetchedAt) || 0, failed: false };

    const [cfgResp, ignoredResp, wlResp, supResp, live] = await Promise.all([
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/config' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/ignored' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/whitelist?status=all' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/pub/suppress' }),
      fetchLive(),
    ]);
    S.live = live || { ...S.live, failed: true };
    // One set of rule switches for every machine (Worker /config); keep the last
    // one seen. A Worker from before the switches only sends { ruleLevel }.
    if (cfgResp?.success && (cfgResp.data?.rules || cfgResp.data?.ruleLevel)) {
      const rules = normalizeRules(cfgResp.data.rules || cfgResp.data.ruleLevel);
      if (JSON.stringify(rules) !== JSON.stringify(st[K.rules])) await deps.storage.set({ [K.rules]: rules });
      S.rules = rules;
    }
    if (ignoredResp?.success && Array.isArray(ignoredResp.data)) {
      for (const id of ignoredResp.data) S.ignored[id] = true;
    }
    S.sharedStatus = new Map();
    if (wlResp?.success && Array.isArray(wlResp.data)) {
      for (const r of wlResp.data) {
        const w = String(r.word || '').toLowerCase();
        S.sharedStatus.set(w, r.status);
        if (r.status === 'active') S.whitelist.add(w);
      }
    }
    S.suppressed = new Set((supResp?.success && Array.isArray(supResp.data) ? supResp.data : []).map(r => `${r.item_id}|${r.kind}`));
    await loadSummary(false);
  }

  async function loadSummary(force) {
    if (!force && S.summary && Date.now() - S.summaryAt < SUMMARY_TTL) return;
    const [resp, rules] = await Promise.all([
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/pub/summary?weeks=6' }),
      S.trusted ? deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/pub/rules?days=30' }) : null,
    ]);
    if (resp?.success && resp.data) { S.summary = resp.data; S.summaryAt = Date.now(); }
    if (rules?.success && rules.data) S.ruleStats = rules.data;
  }

  // GET /published-scan/results → a new S.live, or null when it could not be
  // fetched (the caller keeps the last good one). A good response is also kept
  // in storage, so a failed fetch later still has something true to show.
  async function fetchLive() {
    const resp = await deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/published-scan/results' });
    if (!resp?.success) return null;
    const fetchedAt = Date.now();
    // 404 (a Worker without the route yet): nothing has been checked.
    if (resp.data == null) return { data: null, fetchedAt, failed: false };
    if (!validLive(resp.data)) return null;
    await deps.storage.set({ [K.live]: { data: resp.data, fetchedAt } });
    return { data: resp.data, fetchedAt, failed: false };
  }

  // POST /published-scan/run. Resolves { ok, status } (status: 409 already
  // running, 429 too soon, 502 Auctionet failed, 0 no answer / timeout).
  async function runLive(body) {
    const resp = await deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/published-scan/run', body });
    if (resp?.success && resp.data?.ok !== false) return { ok: true, status: 200 };
    return { ok: false, status: Number(/HTTP (\d{3})/.exec(resp?.error || '')?.[1]) || 0 };
  }

  // "Kontrollera publicerade nu": check every live lot now (can take minutes).
  async function runLiveNow() {
    S.liveBusy = true;
    S.liveMsg = null;
    S.focusAfter = '[data-action="live-run"]';
    draw();
    const { ok, status } = await runLive({});
    const live = await fetchLive();
    S.live = live || { ...S.live, failed: true };
    S.liveBusy = false;
    // A failed run the status line already reports (lastRun.ok false) needs no second line.
    const reported = S.live.data?.lastRun && S.live.data.lastRun.ok === false;
    S.liveMsg = ok ? null
      : status === 409 ? 'En kontroll pågår redan. Resultatet visas här när den är klar.'
      : status === 429 ? 'Föremålen kontrollerades nyss. Försök igen om en stund.'
      : status === 502 && reported ? null
      : status === 502 ? 'Auctionet svarade inte, så kontrollen kunde inte göras. Det tidigare resultatet visas.'
      : 'Kontrollen kunde inte göras just nu. Försök igen om en stund.';
    S.focusAfter = '[data-action="live-run"]';
    draw();
    resolveAdminPaths();
  }

  // itemId → admin item path (no /edit), from memory or the admin search.
  // null: the search did not find it (not asked again this page view).
  async function adminPath(id) {
    if (S.adminPaths[id]) return S.adminPaths[id];
    if (S.adminMiss.has(id)) return null;
    for (const url of adminSearchUrls(id)) {
      const resp = await deps.send({ type: 'fetch-admin-html', url: `https://auctionet.com${url}` });
      const path = resp?.success ? adminPathFromHtml(resp.html, id) : null;
      if (path) { S.adminPaths[id] = path; return path; }
    }
    S.adminMiss.add(id);
    return null;
  }

  // Live lots the Worker found that this machine never saw in the queue have
  // no admin link: look each one up once, so the row links are real ones.
  // Paths are kept while the lot is live.
  async function resolveAdminPaths() {
    if (S.resolvingPaths || !liveData()) return;
    S.resolvingPaths = true;
    try {
      const now = Date.now();
      const rows = liveData().rows || [];
      const todo = rows.filter(w => !(Date.parse(w.ends_at) <= now)).map(w => Number(w.item_id))
        .filter(id => id > 0 && !S.adminPaths[id] && !S.adminMiss.has(id) && !S.sticky[id]?.editUrl && !S.ignored[id]);
      let found = 0;
      for (const id of todo.slice(0, 60)) {
        if (await adminPath(id)) found++;
        await sleep(200);
      }
      const live = new Set(rows.map(w => String(w.item_id)));
      const keep = Object.fromEntries(Object.entries(S.adminPaths).filter(([id]) => live.has(id)));
      await deps.storage.set({ [K.adminPaths]: keep });
      if (found) draw();
    } finally {
      S.resolvingPaths = false;
    }
  }

  // A link drawn before its lot's admin path was known: look it up now.
  // Not found: the admin search for the lot number, one click from the item.
  async function openAdmin(e, el) {
    e.preventDefault();
    const newTab = e.button === 1 || e.metaKey || e.ctrlKey || e.shiftKey;
    if (!newTab && Date.now() < S.navigatingUntil) return;
    if (!newTab) S.navigatingUntil = Date.now() + 5000;
    const id = Number(el.dataset.adminItem);
    let post = null;
    if (el.dataset.action === 'open') { markPendingRecheck(id); post = logFix(el, id); }
    const [path] = await Promise.all([adminPath(id), post && Promise.race([post, sleep(400)])]);
    const url = path ? path + (el.dataset.adminSuffix || '') : adminSearchUrls(id)[0];
    // A new tab is still allowed a few seconds after the click.
    if (newTab) window.open(url, '_blank', 'noopener');
    else location.href = url;
    if (path) draw();
  }

  // href (and, for a live lot not looked up yet, what openAdmin needs) for a
  // link to the item: suffix '' is the item page, '/edit…' the edit page.
  function itemLinkAttrs(item, href, suffix) {
    if (!item.adminPending) return `href="${esc(safeHref(href))}"`;
    return `href="#" data-admin-item="${Number(item.itemId)}" data-admin-suffix="${esc(suffix)}"`;
  }
  // The edit-page link, with fixUrl's arguments.
  function fixAttrs(item, word, suggestion, field, kind = '') {
    return itemLinkAttrs(item, fixUrl(item, word, suggestion, field, kind), fixUrl(item, word, suggestion, field, kind, '/edit'));
  }

  // The latest run went through and has a result: only then may "0" or the
  // finish line show. A lot that could not be checked is never "no errors".
  const liveData = () => S.live.data;
  const liveTrusted = () => !!(liveData()?.lastOk && liveData()?.lastRun?.ok);
  const liveClean = () => liveTrusted() && !(Number(liveData().lastRun.unchecked) > 0);
  const liveRow = id => (liveData()?.rows || []).find(w => Number(w.item_id) === Number(id)) || null;

  const scanId = () => S.scan?.scannedAt || null;

  // Issues still true after what happened since the scan. Approved words and
  // a suppressed photo warning are decisions; a skip ("Inte nu") is not, so it
  // only hides the word card (withSkips) and never makes the item ready.
  function hideIssue(itemId, withSkips = false) {
    const skips = withSkips && S.skips.scanId === scanId() ? S.skips.keys : {};
    return (issue) => {
      if (issue.kind === 'spelling' && issue.word) {
        const w = issue.word.toLowerCase();
        if (S.whitelist.has(w) || S.confirmedHere.has(w) || skips[wordKey(itemId, w)]) return true;
      }
      if (isPhotoIssue(issue) && S.suppressed.has(`${itemId}|images`)) return true;
      return false;
    };
  }

  function rows() {
    const items = Object.values(S.scan?.items || {});
    return items.map(item => {
      const { all, issues, skipped } = leveled(item);
      // "Klar" = nothing the current rule level enforces is open. Rules not active
      // yet are info (quiet tips); photos only count from level 4.
      const urg = all.map(i => i.urgency).filter(Boolean);
      return {
        item, issues, all, skipped,
        done: !item.error && isDone(all), ignored: !!S.ignored[item.itemId],
        worst: worstLevel(all.filter(i => i.level !== 'info')), rank: textRank(all),
        photoWorst: urg.includes('block') ? 'block' : urg.length ? 'fix' : null,
      };
    });
  }

  // The item's issues at the shared rule level, minus what was handled since
  // the scan (all) and minus words set aside with "Inte nu" (issues, for display).
  function leveled(item) {
    const list = levelIssues(item, S.rules);
    const hide = hideIssue(item.itemId), hideShown = hideIssue(item.itemId, true);
    const all = list.filter(i => !hide(i));
    const issues = list.filter(i => !hideShown(i));
    return { all, issues, skipped: all.filter(i => !issues.includes(i)) };
  }

  // "Att åtgärda" order (decision 2026-12-12): items already live on Auctionet
  // with errors (rank 0, publishedRows), red spelling, gold without weight,
  // other red text, short description from 3 000 kr, the rest. Then by value.
  function textRank(text) {
    if (text.some(i => i.level === 'block' && inSearchWord(i))) return 0;
    const open = new Set(text.filter(i => i.level === 'block' || i.level === 'fix').map(i => i.id));
    if ([...open].some(id => RED_SPELLING.has(id))) return 1;
    if (open.has('gold_weight')) return 2;
    if (text.some(i => i.level === 'block')) return 3;
    if (open.has('desc_short')) return 4;
    return 5;
  }

  // Published lots with red spelling, one row per item: the Worker's check of
  // every live lot merged with this machine's sticky list (items it saw being
  // published with errors). The sticky entry's issues win: they come from the
  // admin edit page and are rechecked on return. The Worker adds when the lot
  // ends, when it was published, its bids and its public URL.
  function publishedRows() {
    const live = new Map((liveData()?.rows || []).map(w => [Number(w.item_id), w]).filter(([id]) => id > 0));
    const items = [];
    for (const e of Object.values(S.sticky)) {
      if (!e.isPublished) continue;
      const id = Number(e.itemId);
      items.push({ ...e, ...liveFields(live.get(id)), itemId: id, pubAt: Date.parse(live.get(id)?.published_at) || e.publishedAt || null, published: true });
      live.delete(id);
    }
    for (const [id, w] of live) {
      // Fixed on the edit page, but Auctionet's public API had not caught up
      // when the Worker last looked: hidden until a later check sees it again.
      if (S.liveFixed[id] && !(Date.parse(w.last_seen) > S.liveFixed[id])) continue;
      // The admin link comes from the admin search (resolveAdminPaths);
      // until it is known, a click looks it up (openAdmin).
      const path = S.adminPaths[id] || null;
      items.push({
        itemId: id, title: liveTitle(w), estimate: Number(w.estimate) || 0, imageCount: null,
        editUrl: path && `${path}/edit`, showUrl: path, adminPending: !path,
        issues: Array.isArray(w.issues) ? w.issues : [], ...liveFields(w), pubAt: Date.parse(w.published_at) || null, published: true,
      });
    }
    const ends = r => Date.parse(r.item.endsAt) || Infinity;
    const value = r => r.item.estimate || 0;
    return items
      // An ended lot can no longer be put right for its bidders.
      .filter(it => !S.ignored[it.itemId] && !(Date.parse(it.endsAt) <= Date.now()))
      .map(it => ({ item: it, ...leveled(it), rank: 0, worst: 'block', published: true }))
      .filter(r => r.all.some(i => i.level === 'block'))
      .sort((a, b) => ends(a) - ends(b) || value(b) - value(a));
  }

  // A spelling issue in the title's first word, the search word (not set aside
  // with "Inte nu"): first in Att åtgärda, published or not (decision 2026-12-13).
  const searchWordRow = r => r.issues.some(i => i.level === 'block' && inSearchWord(i));
  // Ends within 24 h, worth ≥ 3 000 kr or a wrong search word: also at the very
  // top of Att åtgärda. A sticky row without an end time qualifies by value only.
  const urgentPublished = r => (r.item.estimate || 0) >= HIGH_VALUE || Date.parse(r.item.endsAt) - Date.now() < URGENT_MS || searchWordRow(r);

  function filterTab(all, tab, pub = publishedRows()) {
    const live = all.filter(r => !r.ignored);
    const todo = live.filter(r => !r.done);
    const value = r => r.item.estimate || 0;
    const byRank = list => list.sort((a, b) => a.rank - b.rank || value(b) - value(a));
    const byValue = list => list.sort((a, b) => value(b) - value(a));
    const red = r => (r.photoWorst === 'block' ? 0 : 1);
    switch (tab) {
      case 'todo': {
        // Once per tab: a lot published since the last queue scan is listed as published.
        const top = pub.filter(urgentPublished);
        const ids = new Set(top.map(r => Number(r.item.itemId)));
        const list = [...top, ...byRank(todo.filter(r => !ids.has(Number(r.item.itemId))))];
        // A wrong search word goes first: soonest-ending, then by value.
        const ends = r => Date.parse(r.item.endsAt) || Infinity;
        const first = list.filter(searchWordRow).sort((a, b) => ends(a) - ends(b) || value(b) - value(a));
        return [...first, ...list.filter(r => !searchWordRow(r))];
      }
      case 'photo': return live.filter(r => r.photoWorst).sort((a, b) => red(a) - red(b) || value(b) - value(a));
      case 'done': return byValue(live.filter(r => r.done));
      case 'published': return pub;
      case 'ignored': return byValue(all.filter(r => r.ignored));
      default: return [];
    }
  }

  // ── Render ──
  function draw() {
    if (!S.scan) return;
    const all = rows();
    const pub = publishedRows();
    // Published lots stay out of the readiness bar: it measures the queue.
    const total = all.length;
    const ready = all.filter(r => r.done || r.ignored).length;
    const counts = Object.fromEntries(TABS.map(t => [t.id, filterTab(all, t.id, pub).length]));
    if (!TABS.some(t => t.id === S.tab)) S.tab = 'todo';
    const list = filterTab(all, S.tab, pub);
    const mode = S.tab === 'photo' ? 'photo' : 'text';
    // The urgent published lots are in "Måste rättas", so they count there too.
    const blockCount = all.filter(r => !r.ignored && !r.done && r.worst === 'block').length + pub.filter(urgentPublished).length;
    const fixCount = all.filter(r => !r.ignored && !r.done && r.worst === 'fix').length;
    const grey = greyRows(all);
    const highValueTodo = all.filter(r => !r.ignored && !r.done && (r.item.estimate || 0) >= HIGH_VALUE).length;
    deps.updateNav?.(blockCount, fixCount, highValueTodo);

    const pct = total ? Math.round((ready / total) * 100) : 100;
    const remaining = total - ready;
    const week = S.summary?.weeks?.find(w => w.week === S.summary.current);
    const fixedThisWeek = Number(week?.resolved) || 0;
    const keep = focusInfo();

    container.innerHTML = `
      <section class="ext-pk" aria-labelledby="ext-pk-title">
        <header class="ext-pk__head">
          <div class="ext-pk__titles">
            <h2 class="ext-pk__title" id="ext-pk-title">Publiceringskontroll</h2>
            <p class="ext-pk__meta">${metaHTML()}</p>
            ${weekendHTML()}
          </div>
          <div class="ext-pk__readiness">
            <div class="ext-pk__ready-label">
              <span>Klart att publicera: <strong class="ext-pk__num">${ready} / ${total}</strong></span>
              ${remaining > 0 && remaining <= 5 ? `<span class="ext-pk__coach">Nästan klart – ${plural(remaining, 'föremål', 'föremål')} kvar</span>` : ''}
            </div>
            <div class="ext-pk__bar" role="progressbar" aria-label="Klart att publicera" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${ready}">
              <span class="ext-pk__bar-fill" style="width:${pct}%"></span>
            </div>
            <p class="ext-pk__weekly">${fixedThisWeek > 0
              ? `Denna vecka: <strong class="ext-pk__num">${fixedThisWeek}</strong> fel rättade före publicering`
              : 'Denna vecka: inga rättade fel registrerade än'}</p>
          </div>
          <div class="ext-pk__tools">
            <button type="button" class="ext-pk-btn ext-pk-btn--ghost" data-action="wordlist">${ICON.book}<span>Ordlista</span></button>
            <button type="button" class="ext-pk-btn ext-pk-btn--ghost" data-action="run" aria-disabled="${!!S.progress}">${ICON.refresh}<span>Kör nu</span></button>
          </div>
        </header>

        <div class="ext-pk__tabs" role="tablist" aria-label="Visa">
          ${TABS.filter(t => !t.onlyIfAny || counts[t.id] || S.tab === t.id).map(t => `
            <button type="button" role="tab" class="ext-pk-tab" id="ext-pk-tab-${t.id}" data-action="tab" data-tab="${t.id}"
              aria-selected="${S.tab === t.id}" aria-controls="ext-pk-panel" tabindex="${S.tab === t.id ? 0 : -1}">
              ${t.icon ? ICON[t.icon] : ''}<span>${esc(t.label)}</span>${tabCountHTML(t.id, counts[t.id])}${t.id === 'todo' && grey.length ? `<span class="ext-pk-tab__extra">· ${grey.length} att kontrollera</span>` : ''}
            </button>`).join('')}
        </div>

        <div class="ext-pk__panel" id="ext-pk-panel" role="tabpanel" tabindex="-1" aria-labelledby="ext-pk-tab-${S.tab}">
          ${S.tab === 'todo' ? todoPanelHTML(list, grey, total, counts)
            : S.tab === 'published' ? livePanelHTML(list)
            : list.length ? `${S.tab === 'photo' ? photoNoteHTML() : ''}<ol class="ext-pk__list">${list.map(r => rowHTML(r, mode)).join('')}</ol>` : emptyHTML(S.tab, total, counts)}
        </div>

        ${statsHTML()}
      </section>`;

    // The readiness bar grows from where it was, so a fixed item visibly moves it.
    const fill = container.querySelector('.ext-pk__bar-fill');
    if (fill && S.lastPct != null && S.lastPct !== pct) {
      fill.style.width = `${S.lastPct}%`;
      fill.getBoundingClientRect();
      fill.style.width = `${pct}%`;
    }
    S.lastPct = pct;

    const after = S.focusAfter;
    S.focusAfter = null;
    if (!(after && tryFocus(container.querySelector(after)))) restoreFocus(keep);
  }

  // The header line: progress during a scan, else when the queue was last checked.
  // The text node keeps role="status" so progress() can update it in place.
  const metaText = () => S.progress
    || `Senast kontrollerad ${clock(S.scan.scannedAt)} (${relTime(S.scan.scannedAt)}) · ${plural(Object.keys(S.scan.items || {}).length, 'föremål', 'föremål')}`;
  const metaHTML = () => `<span class="ext-pk__spinner ext-pubscan__spinner" aria-hidden="true"${S.progress ? '' : ' hidden'}></span><span class="ext-pk__meta-text" role="status">${esc(metaText())}</span>`;

  // During a scan only the header line and "Kör nu" change. The list, and
  // keyboard focus in it, stay put.
  function setProgress(text) {
    S.progress = text || null;
    const meta = container.querySelector('.ext-pk__meta');
    const live = meta?.querySelector('.ext-pk__meta-text');
    if (!live || !container.querySelector('#ext-pk-panel')) { draw(); return; }
    live.textContent = metaText();
    meta.querySelector('.ext-pk__spinner')?.toggleAttribute('hidden', !S.progress);
    container.querySelector('[data-action="run"]')?.setAttribute('aria-disabled', String(!!S.progress));
  }

  // ── Focus across re-renders ──
  // draw() replaces the card's HTML. Remember where keyboard focus was (row,
  // action, word, tab) and put it back on the same control, or the nearest one.
  function focusInfo() {
    const a = document.activeElement;
    if (!a || a === container || !container.contains(a)) return null;
    return {
      item: a.closest('[data-item]')?.dataset.item || null,
      action: a.dataset.action || null, word: a.dataset.word ?? null, tab: a.dataset.tab || null,
      summary: !!a.closest('.ext-pk-stats summary'),
    };
  }

  function tryFocus(el) {
    if (!el) return false;
    el.focus({ preventScroll: true });
    return document.activeElement === el;
  }

  function restoreFocus(info) {
    if (!info) return;
    const q = sel => container.querySelector(sel);
    const row = info.item ? `.ext-pk-row[data-item="${CSS.escape(info.item)}"] ` : '';
    const own = info.action ? `[data-action="${CSS.escape(info.action)}"]`
      + (info.word != null ? `[data-word="${CSS.escape(info.word)}"]` : '')
      + (info.tab ? `[data-tab="${CSS.escape(info.tab)}"]` : '') : '';
    const candidates = [
      info.summary ? q('.ext-pk-stats summary') : null,
      own ? q(row + own) : null,
      row ? q(`${row}[data-action]`) : null,
      q('#ext-pk-panel'),
    ];
    candidates.some(tryFocus);
  }

  // Fotokö: one line on what the list is and what red means at this phase.
  function photoNoteHTML() {
    const bar = photoBar(S.rules);
    const red = `Rött: ${bar > 0 ? `från ${esc(kr(bar))} ` : ''}med 3 bilder eller färre.`;
    return `<div class="ext-pk__note">${ICON.info}<span>${S.rules.photos !== false
      ? `${red} De måste fotograferas innan föremålet är klart. Resten är förslag.`
      : `Fotokön stoppar inte publicering än. ${red}`}</span></div>`;
  }

  // A tab's count. "Publicerade med fel" is red while anything is in it, and
  // shows "–", never "0", until a run has gone through and checked every lot.
  function tabCountHTML(id, n) {
    if (id === 'published' && !n && !liveClean()) {
      return '<span class="ext-pk-tab__count ext-pk__num"><span aria-hidden="true">–</span><span class="ext-pk-sr">inte kontrollerat</span></span>';
    }
    return `<span class="ext-pk-tab__count ext-pk__num${id === 'published' && n ? ' ext-pk-tab__count--alert' : ''}">${n}</span>`;
  }

  // Mondays: what the Worker found over the weekend. A cached Monday result
  // is not news on Tuesday, so it only shows within 36 h of the weekend's end.
  function weekendHTML() {
    const w = liveData()?.weekend;
    const found = Number(w?.found) || 0;
    if (!found || !(Date.now() - Date.parse(w.to) < 36 * 60 * 60 * 1000)) return '';
    const fixed = Math.min(Number(w.fixed) || 0, found);
    const what = found === 1 ? '1 publicerat föremål' : `${found} publicerade föremål`;
    const how = !fixed ? 'inget rättat än'
      : fixed === found ? (found === 1 ? 'redan rättat' : 'alla rättade')
      : `${fixed} redan ${fixed === 1 ? 'rättat' : 'rättade'}`;
    return `<p class="ext-pk__weekend">Helgen: ${esc(what)} med fel hittades (${esc(how)}).</p>`;
  }

  // The line above the published list: when the lots were last checked, or
  // why there is no fresh result. Never a "0" after a failed or missing run.
  function liveStatusText() {
    if (S.liveBusy) return 'Kontrollerar alla publicerade föremål – det kan ta några minuter.';
    const d = liveData();
    const fetchNote = S.live.failed ? 'Kunde inte hämta det senaste resultatet. ' : '';
    if (!d) return S.live.failed ? 'Kunde inte hämta resultatet. Försök igen om en stund.' : 'Inte kontrollerat än.';
    const run = d.lastRun, ok = d.lastOk;
    if (!run && !ok) return `${fetchNote}Inte kontrollerat än.`;
    if (run && !run.ok) {
      return `${fetchNote}Senaste kontrollen misslyckades ${dayClock(run.at)}${ok ? ` – visar resultatet från ${dayClock(ok.at)}.` : '.'}`;
    }
    const last = run || ok;
    const lots = Number(last.lots) || 0;
    const unchecked = Number(run?.unchecked) || 0;
    return `${fetchNote}Senast kontrollerad ${dayClock(last.at)} · ${plural(lots, 'föremål', 'föremål')}${unchecked ? ` · ${unchecked} kunde inte kontrolleras` : ''}`;
  }

  // "Publicerade med fel": the check button and its status, the note about
  // bidders, then the lots (ends soonest first, then value).
  function livePanelHTML(list) {
    const d = liveData();
    const warn = !S.liveBusy && (S.live.failed || (d?.lastRun && !d.lastRun.ok));
    return `
      <div class="ext-pk-live">
        <div class="ext-pk-live__bar">
          <p class="ext-pk-live__status${warn ? ' ext-pk-live__status--warn' : ''}" role="status">${warn ? ICON.alert : ''}<span>${esc(liveStatusText())}</span></p>
          <button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="live-run" aria-disabled="${S.liveBusy}">${S.liveBusy
            ? '<span class="ext-pk__spinner" aria-hidden="true"></span><span>Kontrollerar publicerade…</span>'
            : `${ICON.refresh}<span>Kontrollera publicerade nu</span>`}</button>
        </div>
        ${S.liveMsg ? `<p class="ext-pk-live__msg" role="alert">${ICON.alert}<span>${esc(S.liveMsg)}</span></p>` : ''}
        ${list.length ? `<p class="ext-pk-live__note">${ICON.info}<span>${esc(LIVE_NOTE)}</span></p>` : ''}
      </div>
      ${list.length ? `<ol class="ext-pk__list">${list.map(r => rowHTML(r, 'text')).join('')}</ol>` : liveEmptyHTML()}`;
  }

  function liveEmptyHTML() {
    const d = liveData();
    const box = (title, text, good = false) => `<div class="ext-pk__empty${good ? ' ext-pk__empty--good' : ''}">
      ${good ? ICON.checkCircle : ''}<p class="ext-pk__empty-title">${esc(title)}</p>${text ? `<p class="ext-pk__empty-text">${esc(text)}</p>` : ''}</div>`;
    if (S.liveBusy) return box('Kontrollerar de publicerade föremålen', 'Listan fylls i när kontrollen är klar.');
    if (!d) {
      return S.live.failed ? box('Kunde inte hämta resultatet', 'Försök igen om en stund.')
        : box('Inget att visa än', 'Tryck på ”Kontrollera publicerade nu” för att kontrollera föremålen som ligger ute.');
    }
    if (!d.lastOk) {
      return d.lastRun ? box('Inget resultat än', 'Försök igen om en stund.')
        : box('Inget att visa än', 'Tryck på ”Kontrollera publicerade nu” för att kontrollera föremålen som ligger ute.');
    }
    if (!liveTrusted()) return box('Inga fel att visa just nu', 'Den senaste kontrollen misslyckades, så listan kan vara ofullständig.');
    const unchecked = Number(d.lastRun.unchecked) || 0;
    if (unchecked) return box('Inga fel bland de kontrollerade föremålen', `${plural(unchecked, 'föremål', 'föremål')} kunde inte kontrolleras. Försök igen om en stund.`);
    const lots = Number(d.lastRun.lots) || 0;
    return box('Inga fel hittades bland de publicerade föremålen', lots > 1 ? `Alla ${lots} föremål som ligger ute ser bra ut.` : '', true);
  }

  // Under a published lot's title: "Publicerad 11 dec · slutar om 2 d 4 h · 3 bud".
  function liveMetaHTML(item) {
    const parts = [];
    if (item.pubAt) parts.push(`Publicerad ${esc(dayText(item.pubAt))}`);
    const end = Date.parse(item.endsAt);
    if (end) parts.push(`<span class="ext-pk-row__ends${end - Date.now() < URGENT_MS ? ' ext-pk-row__ends--soon' : ''}">slutar om ${esc(endsIn(end))}</span>`);
    if (item.bidCount != null) parts.push(item.bidCount ? esc(plural(item.bidCount, 'bud', 'bud')) : 'inga bud');
    return parts.length ? `<p class="ext-pk-row__live">${ICON.clock}<span>${parts.join(' · ')}</span></p>` : '';
  }

  // "Klar" items that still have grey words to look at. They are not work that
  // blocks publishing, so they sit in their own section under "Måste rättas".
  function greyRows(all) {
    return all.filter(r => !r.ignored && r.done && r.issues.some(i => i.id === 'spell_kontrollera'))
      .sort((a, b) => (b.item.estimate || 0) - (a.item.estimate || 0));
  }

  const greyOpen = grey => S.greyOpen ?? grey.some(r => (r.item.estimate || 0) >= HIGH_VALUE);

  // Att åtgärda: red items first ("Måste rättas", or the finish line when there
  // are none), then "Ord att kontrollera", collapsed unless an item is ≥ 3 000 kr.
  function todoPanelHTML(must, grey, total, counts) {
    const top = must.length
      ? `<h3 class="ext-pk-sec">Måste rättas<span class="ext-pk-sec__n ext-pk__num">${must.length}</span></h3>
         <ol class="ext-pk__list">${must.map(r => rowHTML(r, 'text')).join('')}</ol>`
      : emptyHTML('todo', total, counts);
    if (!grey.length) return top;
    const open = greyOpen(grey);
    return `${top}
      <div class="ext-pk-greysec">
        <button type="button" class="ext-pk-sec ext-pk-sec--toggle" data-action="toggle-grey" aria-expanded="${open}">
          ${ICON.chevron}<span>Ord att kontrollera</span><span class="ext-pk-sec__n ext-pk__num">${grey.length}</span>
          <span class="ext-pk-sec__hint">Påverkar inte ”Klart att publicera”</span>
        </button>
        ${open ? `<ol class="ext-pk__list">${grey.map(greyRowHTML).join('')}</ol>` : ''}
      </div>`;
  }

  // A "Klar" item in the "Ord att kontrollera" section: the item and its words.
  function greyRowHTML(r) {
    const { item } = r;
    const high = (item.estimate || 0) >= HIGH_VALUE;
    const title = cleanTitle(item.title);
    return `
      <li class="ext-pk-row ext-pk-row--grey${S.leaving.has(Number(item.itemId)) ? ' ext-pk-row--leaving' : ''}" data-item="${Number(item.itemId)}">
        <div class="ext-pk-row__inner">
          <div class="ext-pk-row__head">
            <span class="ext-pk-row__value ext-pk__num${high ? ' ext-pk-row__value--high' : ''}">${high ? ICON.gem : ''}${esc(kr(item.estimate))}</span>
            <a class="ext-pk-row__title" href="${esc(safeHref(item.showUrl || item.editUrl))}" title="${esc(title)}">${esc(title)}</a>
          </div>
          ${r.issues.filter(i => i.id === 'spell_kontrollera').map(i => wordCardHTML(i, item, false)).join('')}
        </div>
      </li>`;
  }

  function emptyHTML(tab, total, counts = {}) {
    // The queue is clear, but lots already out may not be: say where they are.
    const pub = counts.published
      ? ` ${counts.published === 1 ? '1 publicerat föremål har fel – det' : `${counts.published} publicerade föremål har fel – de`} finns under ”Publicerade med fel”.` : '';
    const msg = {
      todo: total
        ? ['Allt klart att publicera', (counts.photo ? `Texten är klar på alla föremål. ${plural(counts.photo, 'föremål', 'föremål')} väntar på bilder i Fotokön.` : 'Alla föremål i kön ser bra ut.') + pub]
        : ['Kön är tom', `Inga föremål väntar på publicering.${pub}`],
      photo: ['Fotokön är tom', 'Inga föremål väntar på fler bilder.'],
      done: ['Inga klara föremål än', 'Föremål flyttas hit när texten är klar.'],
      ignored: ['Inga ignorerade föremål', ''],
    }[tab] || ['', ''];
    const good = tab === 'todo' && total > 0;
    return `<div class="ext-pk__empty${good ? ' ext-pk__empty--good' : ''}">
      ${good ? ICON.checkCircle : ''}<p class="ext-pk__empty-title">${esc(msg[0])}</p>${msg[1] ? `<p class="ext-pk__empty-text">${esc(msg[1])}</p>` : ''}</div>`;
  }

  // One item row (spec §3.1). mode 'text' is the reviewer's job (spelling,
  // weight, description); mode 'photo' is the photographer's (Fotokö). An item
  // with both shows each job in its own tab, never both in one row.
  function rowHTML(r, mode = 'text') {
    const { item } = r;
    const id = Number(item.itemId);
    const title = cleanTitle(item.title);
    const high = (item.estimate || 0) >= HIGH_VALUE;
    const photo = mode === 'photo';
    // Photo rows show photo tasks coloured by urgency. Text rows show what the
    // level enforces; photo issues appear there only once the level enforces them.
    const shown = photo
      ? r.issues.filter(i => i.urgency).map(i => ({ ...i, level: i.urgency }))
      : r.issues.filter(i => !isPhotoIssue(i) || i.level !== 'info');
    // Badges: every non-spelling issue that needs action, plus "spelling could not be checked".
    const actionable = shown.filter(i => i.level !== 'info' && (i.kind !== 'spelling' || i.id === 'spell_unchecked'));
    const redWords = photo ? [] : shown.filter(i => i.kind === 'spelling' && i.level === 'block' && i.word);
    // Grey words of a "Klar" item live in Att åtgärda's "Ord att kontrollera" section.
    const greyWords = photo || (r.done && !r.published) ? [] : shown.filter(i => i.id === 'spell_kontrollera' && i.level !== 'block');
    const state = r.published ? 'published' : r.ignored ? 'ignored' : item.error ? 'error'
      : photo ? r.photoWorst : r.done ? 'done' : r.worst;
    // Rules not active yet (and plain advice): one collapsed "ⓘ N tips", never a
    // coloured badge, never on a "Klar" row.
    const tips = photo || state === 'done' ? [] : [
      ...shown.filter(i => i.level === 'info' && i.id !== 'spell_kontrollera'),
      ...(item.hasKeywords === false ? [{ id: 'kw_missing', kind: 'keywords', level: 'info', text: 'Sökord saknas' }] : []),
    ];
    // The row's one blue button opens the edit page at the first red word
    // (even one set aside with "Inte nu": it is still what keeps the item back).
    const firstRed = photo ? null : (r.all || r.issues).find(i => i.kind === 'spelling' && i.level === 'block' && i.word);
    const skippedRed = photo ? [] : (r.skipped || []).filter(i => i.kind === 'spelling' && i.level === 'block');
    const leaving = S.leaving.has(id) ? ' ext-pk-row--leaving' : '';
    const showGrey = S.openCheck.has(id) || (high && !S.openCheck.has(`closed:${id}`));

    // First line: value, title, then Ignorera and the one blue action.
    let primary = '';
    if (state === 'ignored') {
      primary = `<button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="restore">${ICON.undo}<span>Visa igen</span></button>`;
    } else if (state === 'error') {
      // aria-disabled, not disabled: a disabled button drops keyboard focus.
      primary = `<button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="retry" aria-disabled="${S.recheckBusy.has(id)}">${ICON.refresh}<span>${S.recheckBusy.has(id) ? 'Kontrollerar…' : 'Försök igen'}</span></button>`;
    } else if (photo) {
      primary = `<a class="ext-pk-btn ext-pk-btn--primary" data-action="open" ${fixAttrs(item)}>Öppna föremålet${ICON.arrow}</a>`;
    } else if (state !== 'done') {
      const wordAttrs = firstRed
        ? ` data-word="${esc(firstRed.word)}" data-rule="${esc(firstRed.id)}" data-to="${esc(firstRed.suggestion || '')}"` : '';
      primary = `<a class="ext-pk-btn ext-pk-btn--primary" data-action="open"${wordAttrs} ${fixAttrs(item, firstRed?.word, firstRed?.suggestion, firstRed?.context?.field, fixKind(firstRed))}>Öppna och rätta${ICON.arrow}</a>`;
    }
    const ignoreBtn = state !== 'done' && state !== 'ignored'
      ? `<button type="button" class="ext-pk-btn ext-pk-btn--quiet ext-pk-row__ignore" data-action="ignore-menu" data-mode="${mode}" aria-haspopup="menu" aria-expanded="false">Ignorera${ICON.chevronDown}</button>` : '';

    // Second line: what is wrong, as badges, plus the tips toggle.
    const errBadge = item.error ? `<span class="ext-pk-badge ext-pk-badge--fix">${ICON.alert}${esc(item.error)}</span>` : '';
    const tipsToggle = tips.length
      ? `<button type="button" class="ext-pk-disclosure ext-pk-disclosure--tips" data-action="toggle-tips" aria-expanded="${S.openTips.has(id)}">${ICON.info}<span>${tips.length} tips</span></button>` : '';
    // Tips ride on the badge line; with no badges they go last, after the words.
    const badges = errBadge + actionable.map(i => badgeHTML(i, item)).join('');
    const tipsList = tips.length && S.openTips.has(id)
      ? `<ul class="ext-pk-tips">${tips.map(i => `<li>${KIND_ICON[i.kind] || ICON.info}<span>${esc(i.text)}</span></li>`).join('')}</ul>` : '';

    return `
      <li class="ext-pk-row ext-pk-row--${state || 'done'}${leaving}" data-item="${id}">
        <div class="ext-pk-row__inner">
          <div class="ext-pk-row__head">
            <span class="ext-pk-row__value ext-pk__num${high ? ' ext-pk-row__value--high' : ''}">${high ? ICON.gem : ''}${esc(kr(item.estimate))}</span>
            <a class="ext-pk-row__title" ${itemLinkAttrs(item, item.showUrl || item.editUrl, '')} title="${esc(title)}">${esc(title)}</a>
            ${state === 'done' ? `<span class="ext-pk-pill ext-pk-pill--done">${ICON.check}Klar</span>` : ''}
            ${ignoreBtn || primary ? `<div class="ext-pk-row__actions">${ignoreBtn}${primary}</div>` : ''}
          </div>
          ${r.published ? liveMetaHTML(item) : ''}

          ${badges ? `<div class="ext-pk-row__badges">${badges}${tipsToggle}</div>${tipsList}` : ''}
          ${redWords.map(i => wordCardHTML(i, item, i === firstRed)).join('')}
          ${skippedRed.map(i => `
            <div class="ext-pk-skipped">${ICON.clock}<span>${esc(i.id === 'spell_kontrollera' ? 'Kontrollera' : redLabel(i))}: ”${esc(i.context?.word || i.word)}” – inte nu</span>
              <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="unskip" data-word="${esc(i.word)}">Visa</button></div>`).join('')}
          ${greyWords.length ? `
            <div class="ext-pk-check">
              <button type="button" class="ext-pk-disclosure" data-action="toggle-check" aria-expanded="${showGrey}">
                ${ICON.chevron}<span>${plural(greyWords.length, 'ord', 'ord')} att kontrollera</span>
              </button>
              ${showGrey ? `<div class="ext-pk-check__cards">${greyWords.map(i => wordCardHTML(i, item, false)).join('')}</div>` : ''}
            </div>` : ''}

          ${!badges && tipsToggle ? `<div class="ext-pk-row__badges">${tipsToggle}</div>${tipsList}` : ''}
          ${approveHTML(r)}
        </div>
      </li>`;
  }

  function badgeHTML(issue, item) {
    const icon = KIND_ICON[issue.kind] || ICON.alert;
    const sr = issue.level === 'block' ? 'Måste åtgärdas: ' : 'Bör åtgärdas: ';
    if (issue.kind === 'images') {
      return `<button type="button" class="ext-pk-badge ext-pk-badge--${issue.level} ext-pk-badge--button" data-action="photo-help" data-issue="${esc(issue.id)}" aria-haspopup="dialog" aria-expanded="false" title="Visa vilka bilder som behövs">
        ${icon}<span class="ext-pk-sr">${sr}</span>${esc(issue.text)}${ICON.info}</button>`;
    }
    return `<span class="ext-pk-badge ext-pk-badge--${issue.level}">${icon}<span class="ext-pk-sr">${sr}</span>${esc(issue.text)}</span>`;
  }

  // Spelling word card (spec §3.2): the word in its sentence and what to do.
  // The row's blue button already opens the first red word, so that card only
  // names the suggestion; every other word gets its own way in.
  function wordCardHTML(issue, item, isPrimary) {
    const ctx = issue.context;
    const grey = issue.id === 'spell_kontrollera';
    const format = issue.id === 'spell_format';
    const pair = !!PAIR_RULES[issue.id]; // "vit guld": approving keeps the pair, never the single words
    const key = wordKey(item.itemId, issue.word);
    const confirming = S.confirming === key;
    const where = ctx?.field ? ` i ${FIELD_SV[ctx.field]}` : '';
    const label = inSearchWord(issue)
      ? (grey ? 'Kontrollera sökordet (titelns första ord)' : `${redLabel(issue)} i sökordet (titelns första ord)`)
      : grey ? `Kontrollera ordet${where}` : `${redLabel(issue)}${where}`;
    // A word the shared list already marks as wrong cannot be approved again.
    const canConfirm = !format && (!grey || S.trusted) && S.sharedStatus.get(String(issue.word).toLowerCase()) !== 'rejected';
    const sentence = ctx
      ? `${ctx.cutBefore ? '…' : ''}${esc(ctx.before)}<mark>${esc(ctx.word)}</mark>${esc(ctx.after)}${ctx.cutAfter ? '…' : ''}`
      : `<mark>${esc(issue.word)}</mark>`;
    const shown = ctx?.word || issue.word;
    // After "Ordet är rätt": why the word is still here (the save failed, or the
    // shared list says it is a misspelling). Announced once, then kept quietly.
    const note = S.wordNote.get(key);
    const noteHTML = note
      ? `<p class="ext-pk-word__note"${note.announce ? ' role="alert"' : ''}>${ICON.alert}<span>${note.kind === 'rejected'
        ? 'Ordet är markerat som fel i den gemensamma ordlistan.' : 'Kunde inte spara – försök igen.'}</span></p>` : '';
    if (note) note.announce = false;
    const hint = issue.suggestion
      ? `<span class="ext-pk-word__hint">${grey ? `Menade du ”${esc(issue.suggestion)}”?` : `Förslag: <strong>”${esc(matchCase(shown, issue.suggestion))}”</strong>`}</span>` : '';
    const open = !isPrimary && (item.editUrl || item.adminPending)
      ? `<a class="ext-pk-btn ext-pk-btn--${grey ? 'plain' : 'secondary'}" data-action="open" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}" data-to="${esc(issue.suggestion || '')}" ${fixAttrs(item, issue.word, issue.suggestion, ctx?.field, fixKind(issue))}>Öppna och rätta ”${esc(shown)}”</a>`
      : '';
    const actions = confirming
      ? `<p class="ext-pk-word__confirm" role="alert">${pair
          ? `Godkänn ”${esc(shown)}” skrivet så här för alla? Då varnar vi inte för just den skrivningen igen.`
          : `Lägg till ”${esc(issue.word)}” i ordlistan för alla? Då varnar vi inte för det igen.`}</p>
         <div class="ext-pk-word__actions">
           <button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="confirm-yes" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}" data-tier="${grey ? 'kontrollera' : 'stavfel'}">Ja, ${pair ? 'det är rätt' : 'ordet är rätt'}</button>
           <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="confirm-cancel">Avbryt</button>
         </div>`
      : `<div class="ext-pk-word__actions">
           ${open}
           ${canConfirm ? `<button type="button" class="ext-pk-btn ext-pk-btn--plain" data-action="correct" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}" data-tier="${grey ? 'kontrollera' : 'stavfel'}">Ordet är rätt</button>` : ''}
           <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="skip" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}">Inte nu</button>
         </div>`;
    return `
      <div class="ext-pk-word ext-pk-word--${grey ? 'grey' : 'red'}" data-word="${esc(issue.word)}">
        <p class="ext-pk-word__label">${grey ? ICON.spell : ICON.alert}<span>${esc(label)}</span>${hint}</p>
        <p class="ext-pk-word__ctx">${sentence}</p>
        ${noteHTML}
        ${actions}
      </div>`;
  }

  // "Ignorera föremålet och godkänn flaggade ord" — inline confirmation listing every word.
  function approveHTML(r) {
    if (S.approving !== Number(r.item.itemId)) return '';
    const words = approvableWords(r);
    return `
      <div class="ext-pk-approve" role="alert">
        <p>Dölj föremålet och lägg till ${words.map(w => `”${esc(w)}”`).join(', ')} i ordlistan för alla? Då varnar vi inte för dem igen.</p>
        <div class="ext-pk-word__actions">
          <button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="approve-yes">Ja, dölj och godkänn</button>
          <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="approve-cancel">Avbryt</button>
        </div>
      </div>`;
  }

  function approvableWords(r) {
    return (r.all || r.issues)
      .filter(i => i.kind === 'spelling' && i.word && i.id !== 'spell_format' && (i.id !== 'spell_kontrollera' || S.trusted))
      .map(i => i.word);
  }

  // For trusted reviewers only: the shared rule level, what the rules that are
  // not active yet would have caught (the numbers to show the valuers before a
  // level is raised), and weekly accuracy. Team totals only, never names.
  // `rule`/`from`: the switch and the lowest estimate the row covers, so "Gäller"
  // can say whether that part of the rule is on now. `level`: the preset that
  // turns it on. `log`: measured only, never shown on items.
  const MEASURES = [
    { tag: 'gold_weight', of: 'seg_gold', label: 'Guld utan vikt', ofLabel: 'guldföremål', rule: 'gold_weight', from: 0, level: 2 },
    { tag: 'desc_short_10k', of: 'seg_10k', label: 'Kort beskrivning, från 10 000 kr', ofLabel: 'föremål', rule: 'desc_short', from: 10000, level: 3 },
    { tag: 'img_le3_10k', of: 'seg_10k', label: 'Högst 3 bilder, från 10 000 kr', ofLabel: 'föremål', rule: 'photos', from: 10000, level: 4 },
    { tag: 'desc_short_3k', of: 'seg_3k', label: 'Kort beskrivning, 3 000–9 999 kr', ofLabel: 'föremål', rule: 'desc_short', from: 3000, level: 5 },
    { tag: 'img_le3_3k', of: 'seg_3k', label: 'Högst 3 bilder, 3 000–9 999 kr', ofLabel: 'föremål', rule: 'photos', from: 3000, level: 5 },
    { tag: 'split_compound', of: 'seg_all', label: 'Särskrivning (vit guld, sterling silver …)', ofLabel: 'föremål', rule: 'split_compound', from: 0 },
    { tag: 'compound_hyphen', of: 'seg_all', label: 'Bindestreck saknas (vit och rödguld)', ofLabel: 'föremål', rule: 'split_compound', from: 0 },
    { tag: 'split_generic', of: 'seg_all', label: 'Särskrivning (generell)', ofLabel: 'föremål', log: true },
    { tag: 'artist_title', of: 'seg_all', label: 'Konstnärsnamn i titeln', ofLabel: 'föremål' },
    { tag: 'kw_missing', of: 'seg_all', label: 'Sökord saknas', ofLabel: 'föremål' },
  ];
  // Fewer decisions than this and a false-alarm share says nothing yet.
  const MIN_DECISIONS = 30;

  function activeRulesText(rules) {
    const from = v => (v > 0 ? ` från ${kr(v)}` : '');
    const list = ['stavfel', 'publicerade med fel'];
    if (rules.split_compound !== false) list.push(`särskrivning${from(rules.split_compound)}`);
    if (rules.gold_weight !== false) list.push(`guld utan vikt${from(rules.gold_weight)}`);
    if (rules.desc_short !== false) list.push(`kort beskrivning${from(rules.desc_short)}`);
    if (rules.photos !== false) list.push(`högst 3 bilder${from(rules.photos)}`);
    return `${list.slice(0, -1).join(', ')} och ${list[list.length - 1]}`;
  }

  function levelSentence(rules) {
    const lvl = presetOf(rules);
    const now = `Det här stoppar ”Klar” nu: ${esc(activeRulesText(rules))}.`;
    const tail = ' Reglerna ändras centralt och gäller alla datorer.';
    if (!lvl) return `<strong>Egna regler.</strong> ${now}${tail}`;
    const next = lvl < 5 ? ` Nästa nivå: ${esc(RULE_PRESETS[lvl + 1].name.toLowerCase())}.` : '';
    return `<strong>Regelnivå ${lvl} av 5.</strong> ${now}${next}${tail}`;
  }

  function statsHTML() {
    if (!S.trusted) return ''; // tuning data, for the reviewers who train the list
    const rules = S.rules;
    const counts = S.ruleStats?.counts || {};
    const measureRows = MEASURES.map(m => {
      const n = Number(counts[m.tag]) || 0, of = Number(counts[m.of]) || 0;
      const value = of ? `${n} av ${of} ${esc(m.ofLabel)} <span class="ext-pk-stats__n">(${Math.round((100 * n) / of)} %)</span>` : '–';
      const sw = m.rule ? rules[m.rule] : false;
      // On, but from a higher value than this row starts at: say from where.
      const when = m.log ? 'Endast loggning' : sw !== false && sw <= m.from ? 'Aktiv'
        : sw !== false ? `Från ${esc(kr(sw))}` : m.level ? `Nivå ${m.level}` : m.rule ? 'Avstängd' : 'Inte planerad';
      return `<tr><th scope="row">${esc(m.label)}</th><td class="ext-pk__num">${value}</td><td>${when}</td></tr>`;
    }).join('');
    // Lots found live with errors. A fix counts only once a later check no
    // longer finds the error (the Worker's rule); shown as it comes.
    const fixedWord = n => (n === 1 ? 'rättat' : 'rättade');
    const l7 = liveData()?.last7;
    const liveMeasure = `<tr><th scope="row">Publicerade med fel, senaste 7 dagar</th><td class="ext-pk__num">${l7
      ? `${plural(Number(l7.found) || 0, 'föremål', 'föremål')} <span class="ext-pk-stats__n">(${Number(l7.fixed) || 0} ${fixedWord(Number(l7.fixed) || 0)})</span>` : '–'}</td><td>Aktiv</td></tr>`;
    // The generic pairs, most common first: what to move to the curated list
    // (or a stop list) after a few weeks.
    const pairs = (S.ruleStats?.pairs || []).slice(0, 12);
    const pairLine = pairs.length
      ? `<p class="ext-pk-stats__note">Vanligast i den generella loggningen: ${pairs.map(p => `”${esc(p.pair)}” → ${esc(p.candidate)} (${Number(p.items) || 0})`).join(', ')}.</p>` : '';

    const weeks = S.summary?.weeks || [];
    const tally = (rules, ids) => {
      let wrong = 0, right = 0;
      for (const id of ids) {
        const r = rules[id] || {};
        wrong += (Number(r.confirm) || 0) + (Number(r.skip) || 0) + (Number(r.ignore_images) || 0);
        right += Number(r.resolved) || 0;
      }
      return { wrong, decided: wrong + right };
    };
    // Weekly cells are plain numbers; the verdict (colour, "för lite data")
    // belongs to the total, where there is enough to judge.
    const cell = ({ wrong, decided }, total = false) => {
      if (!decided) return '<td class="ext-pk__num">–</td>';
      const pct = Math.round((100 * wrong) / decided);
      const few = decided < MIN_DECISIONS;
      const warn = total && !few && pct > 30 ? ' ext-pk-stats__warn' : '';
      return `<td class="ext-pk__num${warn}">${pct} %<span class="ext-pk-stats__n"> (${wrong}/${decided}${total && few ? ', för lite data' : ''})</span></td>`;
    };
    const COLS = [['spell_stavfel', 'spell_format'], ['split_compound', 'compound_hyphen'], ['spell_kontrollera'], ['img_min', 'img_lot', 'img_none', 'stamp_photo']];
    const sum = ids => weeks.reduce((acc, w) => {
      const t = tally(w.rules || {}, ids);
      return { wrong: acc.wrong + t.wrong, decided: acc.decided + t.decided };
    }, { wrong: 0, decided: 0 });
    // Published with errors per week (Worker), matched on the week id ("2026-W50").
    const liveWeeks = new Map((liveData()?.weeks || []).map(w => [String(w.week), w]));
    const liveCell = w => (w
      ? `<td class="ext-pk__num">${Number(w.found) || 0} / ${Number(w.fixed) || 0} <span class="ext-pk-stats__n">rättade</span></td>`
      : '<td class="ext-pk__num">–</td>');
    const liveShown = weeks.map(w => liveWeeks.get(String(w.week))).filter(Boolean);
    const liveTotal = liveShown.length
      ? liveShown.reduce((t, w) => ({ found: t.found + (Number(w.found) || 0), fixed: t.fixed + (Number(w.fixed) || 0) }), { found: 0, fixed: 0 }) : null;
    const weekTable = weeks.length ? `
        <h3 class="ext-pk-stats__h">Träffsäkerhet per vecka</h3>
        <div class="ext-pk-stats__scroll"><table class="ext-pk-stats__table">
          <thead><tr><th scope="col">Vecka</th><th scope="col">Rättade fel</th><th scope="col">Publicerade med fel</th><th scope="col">Stavfel, falsklarm</th><th scope="col">Särskrivning, falsklarm</th><th scope="col">Kontrollera, falsklarm</th><th scope="col">Bilder, falsklarm</th></tr></thead>
          <tbody>${weeks.map(w => `<tr><th scope="row">v${esc(String(w.week || '').slice(-2))}</th><td class="ext-pk__num">${Number(w.resolved) || 0}</td>${liveCell(liveWeeks.get(String(w.week)))}${COLS.map(ids => cell(tally(w.rules || {}, ids))).join('')}</tr>`).join('')}</tbody>
          <tfoot><tr><th scope="row">Totalt</th><td class="ext-pk__num">${weeks.reduce((n, w) => n + (Number(w.resolved) || 0), 0)}</td>${liveCell(liveTotal)}${COLS.map(ids => cell(sum(ids), true)).join('')}</tr></tfoot>
        </table></div>
        <p class="ext-pk-stats__note">Falsklarm = godkända eller överhoppade ÷ (dessa + rättade). Bedöm på totalen, och först när den bygger på minst ${MIN_DECISIONS} beslut. Över 30 % betyder att regeln behöver justeras. Ligger Kontrollera under 20 % i 3–4 veckor kan den flyttas upp till Stavfel.</p>` : '';

    return `
      <details class="ext-pk-stats"${S.statsOpen ? ' open' : ''}>
        <summary>${ICON.chevron}<span>Regelnivå och statistik</span></summary>
        <p class="ext-pk-stats__level">${levelSentence(rules)}</p>
        <h3 class="ext-pk-stats__h">Vad reglerna hade hittat, senaste ${Number(S.ruleStats?.days) || 30} dagarna</h3>
        <div class="ext-pk-stats__scroll"><table class="ext-pk-stats__table">
          <thead><tr><th scope="col">Regel</th><th scope="col">Föremål i kön</th><th scope="col">Gäller</th></tr></thead>
          <tbody>${liveMeasure}${measureRows}</tbody>
        </table></div>
        ${pairLine}
        ${weekTable}
      </details>`;
  }

  // ── Popover (ignore menu, photo checklist) ──
  function createPopover() {
    const el = document.createElement('div');
    el.className = 'ext-pk-pop';
    el.setAttribute('popover', 'auto');
    document.body.appendChild(el);
    let trigger = null;
    el.addEventListener('toggle', e => {
      if (e.newState === 'closed') {
        trigger?.setAttribute('aria-expanded', 'false');
        trigger?.focus({ preventScroll: true });
        trigger = null;
      }
    });
    return {
      el,
      open(btn, html, itemId) {
        if (el.matches(':popover-open')) el.hidePopover();
        trigger = btn;
        el.dataset.item = itemId;
        el.innerHTML = html;
        el.showPopover();
        btn.setAttribute('aria-expanded', 'true');
        const b = btn.getBoundingClientRect(), p = el.getBoundingClientRect();
        const left = Math.min(Math.max(8, b.right - p.width), window.innerWidth - p.width - 8);
        const below = b.bottom + 6 + p.height < window.innerHeight;
        el.style.left = `${left}px`;
        el.style.top = `${below ? b.bottom + 6 : Math.max(8, b.top - p.height - 6)}px`;
        // A menu starts on its first item; a dialog takes focus itself.
        (el.querySelector('[role="menuitem"]') || el.querySelector('[role="dialog"]'))?.focus();
      },
      close() { if (el.matches(':popover-open')) el.hidePopover(); },
    };
  }

  function ignoreMenuHTML(r, mode) {
    if (mode === 'photo') {
      return `
        <div class="ext-pk-menu" role="menu" aria-label="Ignorera">
          <button type="button" role="menuitem" data-action="ignore-images">${ICON.camera}<span><strong>Ta bort från fotokön</strong><small>Bildvarningen döljs för alla. Texten kontrolleras som vanligt.</small></span></button>
          <button type="button" role="menuitem" data-action="ignore-item">${ICON.eyeOff}<span><strong>Ignorera föremålet</strong><small>Döljs för alla, även i Att åtgärda.</small></span></button>
        </div>`;
    }
    const words = approvableWords(r);
    return `
      <div class="ext-pk-menu" role="menu" aria-label="Ignorera">
        <button type="button" role="menuitem" data-action="ignore-item">${ICON.eyeOff}<span><strong>Ignorera föremålet</strong><small>Döljs för alla. Lär inte ordlistan något.</small></span></button>
        ${words.length ? `<button type="button" role="menuitem" data-action="ignore-approve">${ICON.check}<span><strong>Ignorera och godkänn flaggade ord</strong><small>${words.map(w => `”${esc(w)}”`).join(', ')} läggs i ordlistan.</small></span></button>` : ''}
      </div>`;
  }

  function photoHelpHTML(item, issue) {
    const list = photoChecklist(cleanTitle(item.title), item.category);
    return `
      <div class="ext-pk-photo" role="dialog" aria-label="Bilder som behövs" tabindex="-1">
        <p class="ext-pk-photo__title">${ICON.camera}<span>${esc(issue.text)}</span></p>
        <p class="ext-pk-photo__lead">Bra bilder för den här typen av föremål:</p>
        <ul>${list.map(x => `<li>${ICON.check}<span>${esc(x)}</span></li>`).join('')}</ul>
      </div>`;
  }

  // ── Actions ──
  const rowOf = el => el.closest('.ext-pk-row');
  const itemOf = id => S.scan?.items?.[id] || Object.values(S.sticky).find(e => String(e.itemId) === String(id))
    || publishedRows().find(r => String(r.item.itemId) === String(id))?.item;
  const findRow = id => rows().find(r => String(r.item.itemId) === String(id)) || publishedRows().find(r => String(r.item.itemId) === String(id));

  function logEvent(e) {
    deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/events', body: { events: [{ user: deps.employee?.() || null, ...e }] } });
  }

  // A word card's own buttons, for focus after a re-render.
  const wordSel = (id, word, action) =>
    `.ext-pk-row[data-item="${Number(id)}"] .ext-pk-word[data-word="${CSS.escape(String(word ?? ''))}"] [data-action="${action}"]`;

  // Items opened for fixing, rechecked when the reviewer comes back. A list, so
  // several items opened one after another are all rechecked; an entry is only
  // removed once its recheck has gone through.
  function readPending() {
    let v = null;
    try { v = JSON.parse(sessionStorage.getItem(SESSION_PENDING) || 'null'); } catch (e) { /* private mode */ }
    const list = Array.isArray(v) ? v : v?.itemId ? [v] : []; // older builds stored one { itemId, at }
    return list
      .map(p => ({ itemId: Number(p?.itemId), at: Number(p?.at) }))
      .filter(p => p.itemId > 0 && Date.now() - p.at <= PENDING_TTL);
  }

  function writePending(list) {
    try { sessionStorage.setItem(SESSION_PENDING, JSON.stringify(list.slice(-PENDING_MAX))); } catch (e) { /* private mode */ }
  }

  function markPendingRecheck(itemId) {
    const id = Number(itemId);
    if (!(id > 0)) return;
    writePending([...readPending().filter(p => p.itemId !== id), { itemId: id, at: Date.now() }]);
  }

  const clearPending = id => writePending(readPending().filter(p => p.itemId !== Number(id)));

  // Opening a word to fix it is logged as a 'fix' (the word, and what we suggested).
  function logFix(el, id) {
    if (!el.dataset.word) return null;
    return deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/events', body: { events: [{
      item_id: id, event: 'fix', rule_id: el.dataset.rule || 'spell_stavfel', word: el.dataset.word, suggested: el.dataset.to || null,
      estimate: itemOf(id)?.estimate || null, user: deps.employee?.() || null }] } });
  }

  // A middle click opens the link in a new tab and fires no click event.
  function onAuxClick(e) {
    if (e.button !== 1) return;
    // Not looked up yet: a new tab would open this page. Same tab instead.
    const pending = e.target.closest('a[data-admin-item]');
    if (pending && container.contains(pending)) { openAdmin(e, pending); return; }
    const el = e.target.closest('[data-action="open"]');
    if (!el || !container.contains(el)) return;
    const id = Number(rowOf(el)?.dataset.item);
    if (!(id > 0)) return;
    markPendingRecheck(id);
    logFix(el, id);
  }

  async function onClick(e) {
    const pending = e.target.closest('a[data-admin-item]');
    if (pending && container.contains(pending)) return openAdmin(e, pending);
    const el = e.target.closest('[data-action]');
    if (!el || !container.contains(el)) return;
    const action = el.dataset.action;
    const rowEl = rowOf(el);
    const id = rowEl ? Number(rowEl.dataset.item) : null;

    switch (action) {
      case 'tab':
        S.tab = el.dataset.tab;
        S.focusAfter = `#ext-pk-tab-${S.tab}`;
        return draw();
      case 'run': return S.progress ? undefined : deps.runScan();
      case 'live-run': return S.liveBusy ? undefined : runLiveNow();
      case 'wordlist': return deps.openWordlist();
      case 'open': {
        // Auctionet's edit page, with the word marked; recheck on return.
        const newTab = e.metaKey || e.ctrlKey || e.shiftKey;
        // A second click while the first is on its way would log the fix twice.
        if (!newTab && Date.now() < S.navigatingUntil) { e.preventDefault(); return; }
        markPendingRecheck(id);
        const post = logFix(el, id);
        if (!post || newTab) return; // plain link, or a new tab or window: the browser handles it
        e.preventDefault();
        S.navigatingUntil = Date.now() + 2000;
        await Promise.race([post, sleep(400)]);
        location.href = el.getAttribute('href');
        return;
      }
      case 'correct': {
        const word = el.dataset.word;
        const status = S.sharedStatus.get(word.toLowerCase());
        S.wordNote.delete(wordKey(id, word));
        // Only a word the shared list already accepts (pending or active) skips
        // the question; a new or rejected word always asks. Avbryt is the
        // default: teaching every machine a word is the bigger step.
        if (status !== 'pending' && status !== 'active') {
          S.confirming = wordKey(id, word);
          S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="confirm-cancel"]`;
          return draw();
        }
        return confirmWords(id, [{ word, tier: el.dataset.tier, rule: el.dataset.rule }]);
      }
      case 'confirm-yes': return confirmWords(id, [{ word: el.dataset.word, tier: el.dataset.tier, rule: el.dataset.rule }]);
      case 'confirm-cancel':
        S.confirming = null;
        S.focusAfter = wordSel(id, el.closest('.ext-pk-word')?.dataset.word, 'correct');
        return draw();
      case 'toggle-grey':
        S.greyOpen = el.getAttribute('aria-expanded') !== 'true';
        S.focusAfter = '[data-action="toggle-grey"]';
        return draw();
      case 'unskip': {
        const keys = { ...(S.skips.keys || {}) };
        delete keys[wordKey(id, el.dataset.word)];
        S.skips = { ...S.skips, keys };
        await deps.storage.set({ [K.skips]: S.skips });
        return draw();
      }
      case 'skip': {
        const word = el.dataset.word;
        const keys = S.skips.scanId === scanId() ? { ...S.skips.keys } : {};
        keys[wordKey(id, word)] = true;
        S.skips = { scanId: scanId(), keys };
        await deps.storage.set({ [K.skips]: S.skips });
        logEvent({ item_id: id, event: 'skip', rule_id: el.dataset.rule || 'spell_stavfel', word, estimate: itemOf(id)?.estimate || null });
        return draw();
      }
      case 'toggle-check': {
        const high = (itemOf(id)?.estimate || 0) >= HIGH_VALUE;
        const open = el.getAttribute('aria-expanded') === 'true';
        S.openCheck.delete(id); S.openCheck.delete(`closed:${id}`);
        if (!open) S.openCheck.add(id); else if (high) S.openCheck.add(`closed:${id}`);
        S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="toggle-check"]`;
        return draw();
      }
      case 'toggle-tips':
        if (S.openTips.has(id)) S.openTips.delete(id); else S.openTips.add(id);
        S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="toggle-tips"]`;
        return draw();
      case 'ignore-menu': {
        const r = findRow(id);
        if (r) pop.open(el, ignoreMenuHTML(r, el.dataset.mode), id);
        return;
      }
      case 'photo-help': {
        // The badge names its own issue; fall back to the row's first photo issue.
        const r = findRow(id);
        const list = r?.issues || [];
        const issue = list.find(i => i.id === el.dataset.issue && isPhotoIssue(i)) || list.find(i => i.kind === 'images');
        if (r && issue) pop.open(el, photoHelpHTML(r.item, issue), id);
        return;
      }
      case 'approve-yes': {
        const r = findRow(id);
        if (!r) return;
        const words = approvableWords(r).map(w => {
          const i = r.all.find(x => x.word === w);
          return { word: w, tier: i?.id === 'spell_kontrollera' ? 'kontrollera' : 'stavfel', rule: i?.id };
        });
        S.approving = null;
        // The item is hidden even if a word could not be saved; only the saved
        // words are logged as confirmed (confirmWords).
        await confirmWords(id, words, { silent: true });
        return ignoreItem(id, 'ignore_item');
      }
      case 'approve-cancel': S.approving = null; return draw();
      case 'restore': return restoreItem(id);
      case 'retry': return el.getAttribute('aria-disabled') === 'true' ? undefined : recheck(id, { announce: true });
      default:
    }
  }

  async function onPopoverClick(e) {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const id = Number(pop.el.dataset.item);
    pop.close();
    if (el.dataset.action === 'ignore-item') return ignoreItem(id, 'ignore_item');
    if (el.dataset.action === 'ignore-approve') {
      S.approving = id;
      S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="approve-cancel"]`;
      return draw();
    }
    if (el.dataset.action === 'ignore-images') {
      // Which photo rule this was: read it before the suppression hides it.
      const ruleId = findRow(id)?.issues.find(isPhotoIssue)?.id || 'img_min';
      S.suppressed.add(`${id}|images`);
      deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/suppress', body: { item_id: id, kind: 'images' } });
      logEvent({ item_id: id, event: 'ignore_images', rule_id: ruleId, estimate: itemOf(id)?.estimate || null });
      return draw();
    }
  }

  // Arrow keys, Home and End move through the ignore menu (WAI-ARIA menu pattern).
  function onPopoverKeydown(e) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = [...pop.el.querySelectorAll('[role="menuitem"]')];
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : i < 0 ? 0 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  }

  // Arrow keys move between tabs (WAI-ARIA tabs pattern).
  function onKeydown(e) {
    const tab = e.target.closest('[role="tab"]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...container.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(tab);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault();
    tabs[next].click();
  }

  // "Ordet är rätt": add the word to the shared list. Only a word the Worker
  // took (any status but 'rejected') is hidden here, remembered and logged as a
  // confirm. Otherwise its card stays, with one line saying why.
  async function confirmWords(itemId, words, { silent = false } = {}) {
    const employee = deps.employee?.() || null;
    const est = itemOf(itemId)?.estimate || null;
    const confirmed = await deps.storage.get(K.confirmed);
    const mine = { ...(confirmed[K.confirmed] || {}) };
    const active = [];
    let saved = 0, firstFailed = null;
    for (const { word, tier, rule } of words) {
      const w = word.toLowerCase();
      const key = wordKey(itemId, w);
      // A trusted reviewer's grey-word approval is a decision → promote at once.
      const resp = await deps.send({
        type: 'spellcheck-fetch', method: 'POST', path: '/whitelist',
        body: { word, confidence: tier === 'kontrollera' ? 'different-word' : 'near-edit', added_by: employee },
      });
      const status = resp?.success ? (resp.data?.status || 'pending') : null;
      if (!status || status === 'rejected') {
        if (status) S.sharedStatus.set(w, status);
        S.wordNote.set(key, { kind: status ? 'rejected' : 'failed', announce: true });
        firstFailed ??= word;
        continue;
      }
      S.wordNote.delete(key);
      S.sharedStatus.set(w, status);
      S.confirmedHere.add(w);
      mine[w] = true;
      saved++;
      if (status === 'active') { S.whitelist.add(w); active.push(w); }
      logEvent({ item_id: itemId, event: 'confirm', rule_id: PAIR_RULES[rule] ? rule : tier === 'kontrollera' ? 'spell_kontrollera' : 'spell_stavfel', word: w, estimate: est, user: employee });
    }
    if (saved) await deps.storage.set({ [K.confirmed]: mine });
    if (active.length) {
      const st = await deps.storage.get(K.localWhitelist);
      await deps.storage.set({ [K.localWhitelist]: { ...(st[K.localWhitelist] || {}), ...Object.fromEntries(active.map(w => [w, true])) } });
    }
    S.confirming = null;
    if (silent) return;
    // Back on the word's own button, so "försök igen" is one key away.
    if (firstFailed != null) S.focusAfter = wordSel(itemId, firstFailed, 'correct');
    draw();
  }

  async function ignoreItem(id, event) {
    S.ignored[id] = true;
    const st = await deps.storage.get(K.ignored);
    await deps.storage.set({ [K.ignored]: { ...(st[K.ignored] || {}), [id]: true } });
    deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/ignored', body: { item_id: id } });
    logEvent({ item_id: id, event, estimate: itemOf(id)?.estimate || null });
    // A published row leaves the sticky list too.
    if (S.sticky[id]) {
      const sticky = { ...S.sticky }; delete sticky[id]; S.sticky = sticky;
      await deps.storage.set({ [K.sticky]: sticky });
    }
    draw();
  }

  async function restoreItem(id) {
    delete S.ignored[id];
    const st = await deps.storage.get(K.ignored);
    const ignored = { ...(st[K.ignored] || {}) }; delete ignored[id];
    await deps.storage.set({ [K.ignored]: ignored });
    deps.send({ type: 'spellcheck-fetch', method: 'DELETE', path: `/ignored?item_id=${encodeURIComponent(id)}` });
    draw();
  }

  // The rows on screen: the current tab, and in Att åtgärda the "Ord att
  // kontrollera" section too while it is open.
  function listedIds() {
    const all = rows();
    const ids = filterTab(all, S.tab).map(r => Number(r.item.itemId));
    if (S.tab === 'todo') {
      const grey = greyRows(all);
      if (greyOpen(grey)) ids.push(...grey.map(r => Number(r.item.itemId)));
    }
    return new Set(ids);
  }

  // Swap in a recheck result. A row that leaves the list on screen folds away
  // first, still showing what it was (spec §4.1); any other change just redraws.
  async function applyRecheck(id, apply, revert) {
    const before = listedIds();
    apply();
    if (!before.has(id) || listedIds().has(id)) { draw(); return; }
    revert();
    S.leaving.add(id);
    draw();
    await sleep(FOLD_MS);
    S.leaving.delete(id);
    apply();
    draw();
  }

  // The Worker rechecks one live lot from Auctionet's public API, then the
  // results are reloaded. 429 (another lot's recheck started seconds ago:
  // several lots fixed in a row) and 409 (a run is going) are tried again after
  // a short wait; a 409 that lasts is a full check, and it covers the lot.
  async function recheckLive(id) {
    let res = await runLive({ item_id: id });
    for (let i = 0; i < LIVE_RETRIES && !res.ok && (res.status === 429 || res.status === 409); i++) {
      await sleep(LIVE_RETRY_MS);
      res = await runLive({ item_id: id });
    }
    return { live: await fetchLive(), ran: res.ok || res.status === 409 };
  }

  // Recheck one item; a newly clean row folds away and the bar moves (spec §4.1).
  // A queue item or a sticky (published-with-errors) entry is rechecked from the
  // admin edit page by the background; a lot the Worker lists is also rechecked
  // by the Worker, at the same time. Resolves true once the recheck went through.
  async function recheck(id, { announce = false } = {}) {
    id = Number(id);
    if (S.recheckBusy.has(id)) return false;
    const local = !!(S.scan?.items?.[id] || S.sticky[id]);
    const inLive = !!liveRow(id);
    if (!local && !inLive) return false;
    S.recheckBusy.add(id);
    if (announce) draw();
    const [resp, worker] = await Promise.all([
      local ? deps.send({ type: 'recheck-publication-item', itemId: id }) : null,
      inLive ? recheckLive(id) : null,
    ]);
    S.recheckBusy.delete(id);
    const stickyResp = !!resp?.success && 'sticky' in resp;
    const itemResp = !!resp?.success && !stickyResp && !!resp.item && !!S.scan?.items;
    if (!stickyResp && !itemResp && !worker?.live) { draw(); return false; }
    const summary = resp?.fixed || (stickyResp && resp.sticky === null) ? loadSummary(true) : null;

    const old = { sticky: S.sticky, item: S.scan?.items?.[id], live: S.live, fixed: S.liveFixed };
    const apply = () => {
      if (worker?.live) S.live = worker.live;
      if (stickyResp) {
        // The updated sticky entry, or null once it is fixed (the background
        // has dropped it from storage).
        const sticky = { ...S.sticky };
        if (resp.sticky) sticky[id] = resp.sticky; else delete sticky[id];
        S.sticky = sticky;
        // Fixed on the edit page, while the Worker (reading the public API,
        // which can lag) may still list it: hide its row for this session,
        // until a later check sees the error again.
        if (resp.sticky === null) S.liveFixed = { ...S.liveFixed, [id]: Math.max(Date.now(), Date.parse(liveRow(id)?.last_seen) || 0) };
      } else if (itemResp) {
        S.scan.items[id] = resp.item;
      }
    };
    const revert = () => {
      S.sticky = old.sticky; S.live = old.live; S.liveFixed = old.fixed;
      if (itemResp) S.scan.items[id] = old.item;
    };
    await applyRecheck(id, apply, revert);
    if (S.liveFixed !== old.fixed) writeLiveFixed(S.liveFixed);
    if (summary) { await summary; draw(); }
    // With a local recheck, that one decides; a Worker-only row needs the Worker's run.
    return local ? stickyResp || itemResp : !!(worker.ran && worker.live);
  }

  async function recheckPending() {
    const list = readPending();
    writePending(list); // drops the expired ones
    for (const { itemId } of list) {
      // No longer in the queue, the sticky list or the Worker's list: nothing to recheck.
      if (!S.scan?.items?.[itemId] && !S.sticky[itemId] && !liveRow(itemId)) { clearPending(itemId); continue; }
      if (await recheck(itemId)) clearPending(itemId);
    }
  }

  // ── Public API ──
  return {
    async render(scan) {
      if (!scan || scan._version !== RESULT_VERSION) { this.empty(); return; }
      S.scan = scan;
      S.progress = null;
      S.leaving.clear();
      await loadSideData();
      draw();
      recheckPending();
      resolveAdminPaths();
    },
    loading(text) {
      if (S.scan) { setProgress(text); return; }
      const live = container.querySelector('.ext-pk[aria-busy="true"] .ext-pk__meta-text');
      if (live) { live.textContent = text || 'Kontrollerar kön…'; return; }
      container.innerHTML = `
        <section class="ext-pk" aria-busy="true" aria-labelledby="ext-pk-title">
          <header class="ext-pk__head"><div class="ext-pk__titles">
            <h2 class="ext-pk__title" id="ext-pk-title">Publiceringskontroll</h2>
            <p class="ext-pk__meta"><span class="ext-pk__spinner ext-pubscan__spinner" aria-hidden="true"></span><span class="ext-pk__meta-text" role="status">${esc(text || 'Kontrollerar kön…')}</span></p>
          </div></header>
          <ol class="ext-pk__list ext-pk__list--skeleton" aria-hidden="true">${'<li class="ext-pk-skel"><span></span><span></span><span></span></li>'.repeat(4)}</ol>
        </section>`;
    },
    progress(text) {
      if (S.scan) setProgress(text); else this.loading(text);
    },
    empty() {
      container.innerHTML = `
        <section class="ext-pk" aria-labelledby="ext-pk-title">
          <header class="ext-pk__head"><div class="ext-pk__titles">
            <h2 class="ext-pk__title" id="ext-pk-title">Publiceringskontroll</h2>
            <p class="ext-pk__meta">Ingen kontroll gjord än.</p>
          </div>
          <div class="ext-pk__tools"><button type="button" class="ext-pk-btn ext-pk-btn--primary" data-action="run">${ICON.refresh}<span>Kontrollera kön</span></button></div></header>
        </section>`;
    },
    onVisible() {
      if (!S.scan) return;
      recheckPending();
      // The Worker checks twice a day; a tab left open picks up the new result.
      if (!S.liveBusy && Date.now() - S.live.fetchedAt > LIVE_TTL) {
        fetchLive().then(live => { if (live) { S.live = live; draw(); resolveAdminPaths(); } });
      }
    },
    showTab(id) {
      if (!TABS.some(t => t.id === id)) return;
      S.tab = id;
      draw();
    },
  };
}


export const __test = { photoChecklist, fixUrl, adminPathFromHtml, adminSearchUrls };
