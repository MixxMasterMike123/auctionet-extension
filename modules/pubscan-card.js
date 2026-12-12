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
// Tabs (decision 2026-12-12): Att åtgärda · Fotokö · Klara (+ Ignorerade when
// non-empty). The card always opens on Att åtgärda; the last tab is not remembered.
//
// deps: {
//   storage: { get(keys) → Promise<obj>, set(obj) → Promise, remove(keys) → Promise },
//   send(msg) → Promise<response|null>    (chrome.runtime message to the background)
//   employee() → string|null              (logged-in name from Auctionet's header)
//   openWordlist(), runScan(), updateNav(blockCount, fixCount, highValueTodo)
// }

import { escapeHTML } from './core/html-escape.js';
import { worstLevel, isDone, itemKind, matchCase, isPhotoIssue, levelIssues, clampLevel, valueBar, RULE_LEVELS, DEFAULT_RULE_LEVEL, HIGH_VALUE } from './pubscan-rules.js';
import { ICON, KIND_ICON } from './pubscan-icons.js';

const K = {
  results: 'publicationScanResults',
  ignored: 'publicationScanIgnored',          // { itemId: true }
  sticky: 'publicationScanStickyErrors',
  localWhitelist: 'pubScanLocalWhitelist',      // { word: true } (scanner honours it too)
  trusted: 'pubScanTrustedReviewer',
  skips: 'pubScanSkips',                         // { scanId, keys: { "itemId|word": true } }
  confirmed: 'pubScanConfirmedWords',            // { word: true } — confirmed here, hidden on this machine
  level: 'pubScanRuleLevel',                     // last shared rule level seen (GET /config), for a fast start
};
const SESSION_PENDING = 'extPubscanPendingRecheck'; // { itemId, at } — survives same-tab navigation
const RESULT_VERSION = 8;
const SUMMARY_TTL = 2 * 60 * 1000;

const FIELD_SV = { title: 'titeln', description: 'beskrivningen', condition: 'konditionen' };
const TABS = [
  { id: 'todo', label: 'Att åtgärda' },
  { id: 'photo', label: 'Fotokö', icon: 'camera' },
  { id: 'done', label: 'Klara' },
  { id: 'ignored', label: 'Ignorerade', onlyIfAny: true },
];

// ─── Small helpers ──────────────────────────────────────────────────────────
const esc = v => escapeHTML(String(v ?? ''));
const kr = n => (n > 0 ? `${Math.round(n).toLocaleString('sv-SE')} kr` : '–');
const cleanTitle = t => String(t || '').replace(/^\d+\.\s*/, '');
const wordKey = (itemId, word) => `${itemId}|${String(word || '').toLowerCase()}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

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
function fixUrl(item, word, suggestion, field, check = false) {
  if (!item.editUrl) return '#';
  const u = new URL(item.editUrl, location.origin);
  u.searchParams.set('pubfix', item.itemId);
  if (word) u.searchParams.set('hl', word);
  if (suggestion) u.searchParams.set('to', suggestion);
  if (field) u.searchParams.set('field', field);
  if (check) u.searchParams.set('kind', 'check');
  return u.pathname + u.search;
}

// ─── The card ───────────────────────────────────────────────────────────────
export function createPubscanCard(container, deps) {
  const S = {
    scan: null, ignored: {}, sticky: {}, whitelist: new Set(), sharedStatus: new Map(),
    confirmedHere: new Set(), trusted: false, skips: { scanId: null, keys: {} }, suppressed: new Set(),
    summary: null, summaryAt: 0, tab: 'todo', greyOpen: null,
    openTips: new Set(), openCheck: new Set(), confirming: null, approving: null, leaving: new Set(),
    progress: null, recheckBusy: new Set(), focusAfter: null, lastPct: null,
    ruleLevel: DEFAULT_RULE_LEVEL, ruleStats: null,
  };
  const pop = createPopover();

  container.addEventListener('click', onClick);
  container.addEventListener('keydown', onKeydown);
  pop.el.addEventListener('click', onPopoverClick);

  // ── Data ──
  async function loadSideData() {
    const st = await deps.storage.get([K.ignored, K.sticky, K.localWhitelist, K.trusted, K.skips, K.confirmed, K.level]);
    S.ruleLevel = clampLevel(st[K.level]);
    S.ignored = { ...(st[K.ignored] || {}) };
    S.sticky = st[K.sticky] || {};
    S.trusted = st[K.trusted] === true;
    S.skips = st[K.skips] || { scanId: null, keys: {} };
    S.confirmedHere = new Set(Object.keys(st[K.confirmed] || {}));
    S.whitelist = new Set(Object.keys(st[K.localWhitelist] || {}).map(w => w.toLowerCase()));

    const [cfgResp, ignoredResp, wlResp, supResp] = await Promise.all([
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/config' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/ignored' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/whitelist?status=all' }),
      deps.send({ type: 'spellcheck-fetch', method: 'GET', path: '/pub/suppress' }),
    ]);
    // One shared rule level for every machine (Worker /config); keep the last one seen.
    if (cfgResp?.success && cfgResp.data?.ruleLevel) {
      const level = clampLevel(cfgResp.data.ruleLevel);
      if (level !== st[K.level]) await deps.storage.set({ [K.level]: level });
      S.ruleLevel = level;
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
    const list = levelIssues(item, S.ruleLevel);
    const hide = hideIssue(item.itemId), hideShown = hideIssue(item.itemId, true);
    const all = list.filter(i => !hide(i));
    const issues = list.filter(i => !hideShown(i));
    return { all, issues, skipped: all.filter(i => !issues.includes(i)) };
  }

  // "Att åtgärda" order (decision 2026-12-12): items already live on Auctionet
  // with errors (rank 0, publishedRows), red spelling, gold without weight,
  // other red text, short description from 3 000 kr, the rest. Then by value.
  function textRank(text) {
    const open = new Set(text.filter(i => i.level === 'block' || i.level === 'fix').map(i => i.id));
    if (open.has('spell_stavfel') || open.has('spell_format')) return 1;
    if (open.has('gold_weight')) return 2;
    if (text.some(i => i.level === 'block')) return 3;
    if (open.has('desc_short')) return 4;
    return 5;
  }

  function publishedRows() {
    return Object.values(S.sticky)
      .filter(e => e.isPublished && !S.ignored[e.itemId])
      .map(e => ({ item: e, ...leveled(e), rank: 0, worst: 'block', published: true }))
      .filter(r => r.all.some(i => i.level === 'block'))
      .sort((a, b) => (b.item.publishedAt || 0) - (a.item.publishedAt || 0));
  }

  function filterTab(all, tab) {
    const live = all.filter(r => !r.ignored);
    const todo = live.filter(r => !r.done);
    const value = r => r.item.estimate || 0;
    const byRank = list => list.sort((a, b) => a.rank - b.rank || value(b) - value(a));
    const byValue = list => list.sort((a, b) => value(b) - value(a));
    const red = r => (r.photoWorst === 'block' ? 0 : 1);
    switch (tab) {
      case 'todo': return [...publishedRows(), ...byRank(todo)];
      case 'photo': return live.filter(r => r.photoWorst).sort((a, b) => red(a) - red(b) || value(b) - value(a));
      case 'done': return byValue(live.filter(r => r.done));
      case 'ignored': return byValue(all.filter(r => r.ignored));
      default: return [];
    }
  }

  // ── Render ──
  function draw() {
    if (!S.scan) return;
    const all = rows();
    const total = all.length;
    const ready = all.filter(r => r.done || r.ignored).length;
    const counts = Object.fromEntries(TABS.map(t => [t.id, filterTab(all, t.id).length]));
    if (!TABS.some(t => t.id === S.tab)) S.tab = 'todo';
    const list = filterTab(all, S.tab);
    const mode = S.tab === 'photo' ? 'photo' : 'text';
    const blockCount = all.filter(r => !r.ignored && !r.done && r.worst === 'block').length + publishedRows().length;
    const fixCount = all.filter(r => !r.ignored && !r.done && r.worst === 'fix').length;
    const grey = greyRows(all);
    const highValueTodo = all.filter(r => !r.ignored && !r.done && (r.item.estimate || 0) >= HIGH_VALUE).length;
    deps.updateNav?.(blockCount, fixCount, highValueTodo);

    const pct = total ? Math.round((ready / total) * 100) : 100;
    const remaining = total - ready;
    const week = S.summary?.weeks?.find(w => w.week === S.summary.current);
    const fixedThisWeek = week?.resolved || 0;

    container.innerHTML = `
      <section class="ext-pk" aria-labelledby="ext-pk-title">
        <header class="ext-pk__head">
          <div class="ext-pk__titles">
            <h2 class="ext-pk__title" id="ext-pk-title">Publiceringskontroll</h2>
            <p class="ext-pk__meta">${S.progress
              ? `<span class="ext-pk__spinner ext-pubscan__spinner" aria-hidden="true"></span><span role="status">${esc(S.progress)}</span>`
              : `Senast kontrollerad ${esc(clock(S.scan.scannedAt))} (${esc(relTime(S.scan.scannedAt))}) · ${plural(total, 'föremål', 'föremål')}`}</p>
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
            <button type="button" class="ext-pk-btn ext-pk-btn--ghost" data-action="run" ${S.progress ? 'disabled' : ''}>${ICON.refresh}<span>Kör nu</span></button>
          </div>
        </header>

        <div class="ext-pk__tabs" role="tablist" aria-label="Visa">
          ${TABS.filter(t => !t.onlyIfAny || counts[t.id] || S.tab === t.id).map(t => `
            <button type="button" role="tab" class="ext-pk-tab" id="ext-pk-tab-${t.id}" data-action="tab" data-tab="${t.id}"
              aria-selected="${S.tab === t.id}" aria-controls="ext-pk-panel" tabindex="${S.tab === t.id ? 0 : -1}">
              ${t.icon ? ICON[t.icon] : ''}<span>${esc(t.label)}</span><span class="ext-pk-tab__count ext-pk__num">${counts[t.id]}</span>${t.id === 'todo' && grey.length ? `<span class="ext-pk-tab__extra">· ${grey.length} att kontrollera</span>` : ''}
            </button>`).join('')}
        </div>

        <div class="ext-pk__panel" id="ext-pk-panel" role="tabpanel" aria-labelledby="ext-pk-tab-${S.tab}">
          ${S.tab === 'todo' ? todoPanelHTML(list, grey, total, counts)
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

    if (S.focusAfter) {
      container.querySelector(S.focusAfter)?.focus();
      S.focusAfter = null;
    }
  }

  // Fotokö: one line on what the list is and what red means at this phase.
  function photoNoteHTML() {
    const red = `Rött: från ${esc(kr(valueBar(S.ruleLevel)))} med 3 bilder eller färre.`;
    return `<div class="ext-pk__note">${ICON.info}<span>${S.ruleLevel >= 4
      ? `${red} De måste fotograferas innan föremålet är klart. Resten är förslag.`
      : `Fotokön stoppar inte publicering än. ${red}`}</span></div>`;
  }

  // "Klar" items that still have grey words to look at. They are not work that
  // blocks publishing, so they sit in their own section under "Måste rättas".
  function greyRows(all) {
    return all.filter(r => !r.ignored && r.done && r.issues.some(i => i.id === 'spell_kontrollera'))
      .sort((a, b) => (b.item.estimate || 0) - (a.item.estimate || 0));
  }

  // Att åtgärda: red items first ("Måste rättas", or the finish line when there
  // are none), then "Ord att kontrollera", collapsed unless an item is ≥ 3 000 kr.
  function todoPanelHTML(must, grey, total, counts) {
    const top = must.length
      ? `<h3 class="ext-pk-sec">Måste rättas<span class="ext-pk-sec__n ext-pk__num">${must.length}</span></h3>
         <ol class="ext-pk__list">${must.map(r => rowHTML(r, 'text')).join('')}</ol>`
      : emptyHTML('todo', total, counts);
    if (!grey.length) return top;
    const open = S.greyOpen ?? grey.some(r => (r.item.estimate || 0) >= HIGH_VALUE);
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
      <li class="ext-pk-row ext-pk-row--grey${S.leaving.has(item.itemId) ? ' ext-pk-row--leaving' : ''}" data-item="${item.itemId}">
        <div class="ext-pk-row__inner">
          <div class="ext-pk-row__head">
            <span class="ext-pk-row__value ext-pk__num${high ? ' ext-pk-row__value--high' : ''}">${high ? ICON.gem : ''}${esc(kr(item.estimate))}</span>
            <a class="ext-pk-row__title" href="${esc(item.showUrl || item.editUrl || '#')}" title="${esc(title)}">${esc(title)}</a>
          </div>
          ${r.issues.filter(i => i.id === 'spell_kontrollera').map(i => wordCardHTML(i, item, false)).join('')}
        </div>
      </li>`;
  }

  function emptyHTML(tab, total, counts = {}) {
    const msg = {
      todo: total
        ? ['Allt klart att publicera', counts.photo ? `Texten är klar på alla föremål. ${plural(counts.photo, 'föremål', 'föremål')} väntar på bilder i Fotokön.` : 'Alla föremål i kön ser bra ut.']
        : ['Kön är tom', 'Inga föremål väntar på publicering.'],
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
    const id = item.itemId;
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
    const greyWords = photo || (r.done && !r.published) ? [] : shown.filter(i => i.id === 'spell_kontrollera');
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
      primary = `<button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="retry" ${S.recheckBusy.has(id) ? 'disabled' : ''}>${ICON.refresh}<span>${S.recheckBusy.has(id) ? 'Kontrollerar…' : 'Försök igen'}</span></button>`;
    } else if (photo) {
      primary = `<a class="ext-pk-btn ext-pk-btn--primary" data-action="open" href="${esc(fixUrl(item))}">Öppna föremålet${ICON.arrow}</a>`;
    } else if (state !== 'done') {
      const wordAttrs = firstRed
        ? ` data-word="${esc(firstRed.word)}" data-rule="${esc(firstRed.id)}" data-to="${esc(firstRed.suggestion || '')}"` : '';
      primary = `<a class="ext-pk-btn ext-pk-btn--primary" data-action="open"${wordAttrs} href="${esc(fixUrl(item, firstRed?.word, firstRed?.suggestion, firstRed?.context?.field))}">Öppna och rätta${ICON.arrow}</a>`;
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
            <a class="ext-pk-row__title" href="${esc(item.showUrl || item.editUrl || '#')}" title="${esc(title)}">${esc(title)}</a>
            ${r.published ? `<span class="ext-pk-pill ext-pk-pill--published">${ICON.clock}Publicerad ${esc(relTime(new Date(item.publishedAt).toISOString()))}</span>` : ''}
            ${state === 'done' ? `<span class="ext-pk-pill ext-pk-pill--done">${ICON.check}Klar</span>` : ''}
            ${ignoreBtn || primary ? `<div class="ext-pk-row__actions">${ignoreBtn}${primary}</div>` : ''}
          </div>

          ${badges ? `<div class="ext-pk-row__badges">${badges}${tipsToggle}</div>${tipsList}` : ''}
          ${redWords.map(i => wordCardHTML(i, item, i === firstRed)).join('')}
          ${skippedRed.map(i => `
            <div class="ext-pk-skipped">${ICON.clock}<span>${esc(i.id === 'spell_format' ? 'Mellanslag saknas' : 'Stavfel')}: ”${esc(i.context?.word || i.word)}” – inte nu</span>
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
      return `<button type="button" class="ext-pk-badge ext-pk-badge--${issue.level} ext-pk-badge--button" data-action="photo-help" aria-haspopup="dialog" title="Visa vilka bilder som behövs">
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
    const key = wordKey(item.itemId, issue.word);
    const confirming = S.confirming === key;
    const where = ctx?.field ? ` i ${FIELD_SV[ctx.field]}` : '';
    const label = format ? `Mellanslag saknas${where}` : grey ? `Kontrollera ordet${where}` : `Stavfel${where}`;
    const canConfirm = !format && (!grey || S.trusted);
    const sentence = ctx
      ? `${ctx.cutBefore ? '…' : ''}${esc(ctx.before)}<mark>${esc(ctx.word)}</mark>${esc(ctx.after)}${ctx.cutAfter ? '…' : ''}`
      : `<mark>${esc(issue.word)}</mark>`;
    const shown = ctx?.word || issue.word;
    const hint = issue.suggestion
      ? `<span class="ext-pk-word__hint">${grey ? `Menade du ”${esc(issue.suggestion)}”?` : `Förslag: <strong>”${esc(matchCase(shown, issue.suggestion))}”</strong>`}</span>` : '';
    const open = !isPrimary && item.editUrl
      ? `<a class="ext-pk-btn ext-pk-btn--${grey ? 'plain' : 'secondary'}" data-action="open" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}" data-to="${esc(issue.suggestion || '')}" href="${esc(fixUrl(item, issue.word, issue.suggestion, ctx?.field, grey))}">Öppna och rätta ”${esc(shown)}”</a>`
      : '';
    const actions = confirming
      ? `<p class="ext-pk-word__confirm" role="alert">Lägg till ”${esc(issue.word)}” i ordlistan för alla? Då varnar vi inte för det igen.</p>
         <div class="ext-pk-word__actions">
           <button type="button" class="ext-pk-btn ext-pk-btn--secondary" data-action="confirm-yes" data-word="${esc(issue.word)}" data-tier="${grey ? 'kontrollera' : 'stavfel'}">Ja, ordet är rätt</button>
           <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="confirm-cancel">Avbryt</button>
         </div>`
      : `<div class="ext-pk-word__actions">
           ${open}
           ${canConfirm ? `<button type="button" class="ext-pk-btn ext-pk-btn--plain" data-action="correct" data-word="${esc(issue.word)}" data-tier="${grey ? 'kontrollera' : 'stavfel'}">Ordet är rätt</button>` : ''}
           <button type="button" class="ext-pk-btn ext-pk-btn--quiet" data-action="skip" data-word="${esc(issue.word)}" data-rule="${esc(issue.id)}">Inte nu</button>
         </div>`;
    return `
      <div class="ext-pk-word ext-pk-word--${grey ? 'grey' : 'red'}" data-word="${esc(issue.word)}">
        <p class="ext-pk-word__label">${grey ? ICON.spell : ICON.alert}<span>${esc(label)}</span>${hint}</p>
        <p class="ext-pk-word__ctx">${sentence}</p>
        ${actions}
      </div>`;
  }

  // "Ignorera föremålet och godkänn flaggade ord" — inline confirmation listing every word.
  function approveHTML(r) {
    if (S.approving !== r.item.itemId) return '';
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
  const MEASURES = [
    { tag: 'gold_weight', of: 'seg_gold', label: 'Guld utan vikt', ofLabel: 'guldföremål', level: 2 },
    { tag: 'desc_short_10k', of: 'seg_10k', label: 'Kort beskrivning, från 10 000 kr', ofLabel: 'föremål', level: 3 },
    { tag: 'img_le3_10k', of: 'seg_10k', label: 'Högst 3 bilder, från 10 000 kr', ofLabel: 'föremål', level: 4 },
    { tag: 'desc_short_3k', of: 'seg_3k', label: 'Kort beskrivning, 3 000–9 999 kr', ofLabel: 'föremål', level: 5 },
    { tag: 'img_le3_3k', of: 'seg_3k', label: 'Högst 3 bilder, 3 000–9 999 kr', ofLabel: 'föremål', level: 5 },
    { tag: 'artist_title', of: 'seg_all', label: 'Konstnärsnamn i titeln', ofLabel: 'föremål', level: null },
    { tag: 'kw_missing', of: 'seg_all', label: 'Sökord saknas', ofLabel: 'föremål', level: null },
  ];

  function activeRulesText(lvl) {
    const bar = kr(valueBar(lvl));
    const list = ['stavfel', 'publicerade med fel'];
    if (lvl >= 2) list.push('guld utan vikt');
    if (lvl >= 3) list.push(`kort beskrivning från ${bar}`);
    if (lvl >= 4) list.push(`högst 3 bilder från ${bar}`);
    return list.length > 1 ? `${list.slice(0, -1).join(', ')} och ${list[list.length - 1]}` : list[0];
  }

  function statsHTML() {
    if (!S.trusted) return ''; // tuning data, for the reviewers who train the list
    const lvl = S.ruleLevel;
    const counts = S.ruleStats?.counts || {};
    const measureRows = MEASURES.map(m => {
      const n = counts[m.tag] || 0, of = counts[m.of] || 0;
      const value = of ? `${n} av ${of} ${esc(m.ofLabel)} <span class="ext-pk-stats__n">(${Math.round((100 * n) / of)} %)</span>` : '–';
      const when = m.level == null ? 'Inte planerad' : m.level <= lvl ? 'Aktiv' : `Nivå ${m.level}`;
      return `<tr><th scope="row">${esc(m.label)}</th><td class="ext-pk__num">${value}</td><td>${when}</td></tr>`;
    }).join('');

    const weeks = S.summary?.weeks || [];
    const share = (rules, ids) => {
      let wrong = 0, right = 0;
      for (const id of ids) {
        const r = rules[id] || {};
        wrong += (r.confirm || 0) + (r.skip || 0) + (r.ignore_images || 0);
        right += r.resolved || 0;
      }
      const decided = wrong + right;
      if (!decided) return '<td class="ext-pk__num">–</td>';
      const pct = Math.round((100 * wrong) / decided);
      return `<td class="ext-pk__num${pct > 30 ? ' ext-pk-stats__warn' : ''}">${pct} %<span class="ext-pk-stats__n"> (${wrong}/${decided})</span></td>`;
    };
    const imgRules = ['img_min', 'img_lot', 'img_none', 'stamp_photo'];
    const weekTable = weeks.length ? `
        <h3 class="ext-pk-stats__h">Träffsäkerhet per vecka</h3>
        <table class="ext-pk-stats__table">
          <thead><tr><th scope="col">Vecka</th><th scope="col">Rättade fel</th><th scope="col">Stavfel, falsklarm</th><th scope="col">Kontrollera, falsklarm</th><th scope="col">Bilder, falsklarm</th></tr></thead>
          <tbody>${weeks.map(w => `<tr><th scope="row">v${esc(w.week.slice(-2))}</th><td class="ext-pk__num">${w.resolved || 0}</td>${share(w.rules || {}, ['spell_stavfel', 'spell_format'])}${share(w.rules || {}, ['spell_kontrollera'])}${share(w.rules || {}, imgRules)}</tr>`).join('')}</tbody>
        </table>
        <p class="ext-pk-stats__note">Falsklarm = godkända eller överhoppade ÷ (dessa + rättade). Över 30 % betyder att regeln behöver justeras. Ligger Kontrollera under 20 % flera veckor i rad kan den flyttas upp till Stavfel.</p>` : '';

    return `
      <details class="ext-pk-stats">
        <summary>${ICON.chevron}<span>Regelnivå och statistik</span></summary>
        <p class="ext-pk-stats__level"><strong>Regelnivå ${lvl} av 5.</strong> Det här stoppar ”Klar” nu: ${esc(activeRulesText(lvl))}.${lvl < 5 ? ` Nästa nivå: ${esc(RULE_LEVELS[lvl + 1].toLowerCase())}.` : ''} Nivån ändras centralt och gäller alla datorer.</p>
        <h3 class="ext-pk-stats__h">Vad reglerna hade hittat, senaste ${S.ruleStats?.days || 30} dagarna</h3>
        <table class="ext-pk-stats__table">
          <thead><tr><th scope="col">Regel</th><th scope="col">Föremål i kön</th><th scope="col">Gäller</th></tr></thead>
          <tbody>${measureRows}</tbody>
        </table>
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
        el.querySelector('button, [tabindex="0"]')?.focus();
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
      <div class="ext-pk-photo" role="dialog" aria-label="Bilder som behövs">
        <p class="ext-pk-photo__title">${ICON.camera}<span>${esc(issue.text)}</span></p>
        <p class="ext-pk-photo__lead">Bra bilder för den här typen av föremål:</p>
        <ul>${list.map(x => `<li>${ICON.check}<span>${esc(x)}</span></li>`).join('')}</ul>
      </div>`;
  }

  // ── Actions ──
  const rowOf = el => el.closest('.ext-pk-row');
  const itemOf = id => S.scan?.items?.[id] || Object.values(S.sticky).find(e => String(e.itemId) === String(id));
  const findRow = id => rows().find(r => String(r.item.itemId) === String(id)) || publishedRows().find(r => String(r.item.itemId) === String(id));

  function logEvent(e) {
    deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/events', body: { events: [{ user: deps.employee?.() || null, ...e }] } });
  }

  function markPendingRecheck(itemId) {
    try { sessionStorage.setItem(SESSION_PENDING, JSON.stringify({ itemId: Number(itemId), at: Date.now() })); } catch (e) { /* private mode */ }
  }

  async function onClick(e) {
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
      case 'run': return deps.runScan();
      case 'wordlist': return deps.openWordlist();
      case 'open': {
        // Auctionet's edit page, with the word marked; recheck on return.
        markPendingRecheck(id);
        const word = el.dataset.word;
        if (!word) return; // plain link
        const post = deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/events', body: { events: [{
          item_id: id, event: 'fix', rule_id: el.dataset.rule || 'spell_stavfel', word, suggested: el.dataset.to || null,
          estimate: itemOf(id)?.estimate || null, user: deps.employee?.() || null }] } });
        if (e.metaKey || e.ctrlKey || e.shiftKey) return; // new tab or window: the browser handles it
        e.preventDefault();
        await Promise.race([post, new Promise(res => setTimeout(res, 400))]);
        location.href = el.getAttribute('href');
        return;
      }
      case 'correct': {
        const word = el.dataset.word;
        const known = S.sharedStatus.has(word.toLowerCase());
        if (!known) { S.confirming = wordKey(id, word); S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="confirm-yes"]`; return draw(); }
        return confirmWords(id, [{ word, tier: el.dataset.tier }]);
      }
      case 'confirm-yes': return confirmWords(id, [{ word: el.dataset.word, tier: el.dataset.tier }]);
      case 'confirm-cancel': S.confirming = null; return draw();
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
        const r = findRow(id);
        const issue = r?.issues.find(i => i.kind === 'images');
        if (r && issue) pop.open(el, photoHelpHTML(r.item, issue), id);
        return;
      }
      case 'approve-yes': {
        const r = findRow(id);
        if (!r) return;
        const words = approvableWords(r).map(w => {
          const i = r.all.find(x => x.word === w);
          return { word: w, tier: i?.id === 'spell_kontrollera' ? 'kontrollera' : 'stavfel' };
        });
        S.approving = null;
        await confirmWords(id, words, { silent: true });
        return ignoreItem(id, 'ignore_item');
      }
      case 'approve-cancel': S.approving = null; return draw();
      case 'restore': return restoreItem(id);
      case 'retry': return recheck(id, { announce: true });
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
      S.focusAfter = `.ext-pk-row[data-item="${id}"] [data-action="approve-yes"]`;
      return draw();
    }
    if (el.dataset.action === 'ignore-images') {
      S.suppressed.add(`${id}|images`);
      deps.send({ type: 'spellcheck-fetch', method: 'POST', path: '/pub/suppress', body: { item_id: id, kind: 'images' } });
      logEvent({ item_id: id, event: 'ignore_images', rule_id: findRow(id)?.issues.find(i => i.kind === 'images')?.id || 'img_min', estimate: itemOf(id)?.estimate || null });
      return draw();
    }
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

  async function confirmWords(itemId, words, { silent = false } = {}) {
    const employee = deps.employee?.() || null;
    const est = itemOf(itemId)?.estimate || null;
    const confirmed = await deps.storage.get(K.confirmed);
    const mine = { ...(confirmed[K.confirmed] || {}) };
    for (const { word, tier } of words) {
      const w = word.toLowerCase();
      // A trusted reviewer's grey-word approval is a decision → promote at once.
      const resp = await deps.send({
        type: 'spellcheck-fetch', method: 'POST', path: '/whitelist',
        body: { word, confidence: tier === 'kontrollera' ? 'different-word' : 'near-edit', added_by: employee },
      });
      const status = resp?.success ? resp.data?.status : null;
      S.sharedStatus.set(w, status || 'pending');
      S.confirmedHere.add(w);
      mine[w] = true;
      if (status === 'active') {
        S.whitelist.add(w);
        const st = await deps.storage.get(K.localWhitelist);
        await deps.storage.set({ [K.localWhitelist]: { ...(st[K.localWhitelist] || {}), [w]: true } });
      }
      logEvent({ item_id: itemId, event: 'confirm', rule_id: tier === 'kontrollera' ? 'spell_kontrollera' : 'spell_stavfel', word: w, estimate: est, user: employee });
    }
    await deps.storage.set({ [K.confirmed]: mine });
    S.confirming = null;
    if (!silent) draw();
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

  // Recheck one item; a newly clean row folds away and the bar moves (spec §4.1).
  async function recheck(id, { announce = false } = {}) {
    if (S.recheckBusy.has(id)) return;
    const wasDone = (() => { const r = findRow(id); return r ? r.done : false; })();
    S.recheckBusy.add(id);
    if (announce) draw();
    const resp = await deps.send({ type: 'recheck-publication-item', itemId: id });
    S.recheckBusy.delete(id);
    if (!resp?.success || !resp.item) { draw(); return; }
    S.scan.items[id] = resp.item;
    if (resp.fixed) await loadSummary(true);
    const nowDone = !resp.item.error && isDone(leveled(resp.item).all);
    if (nowDone && !wasDone && S.tab !== 'done') {
      S.leaving.add(id);
      draw();
      await new Promise(res => setTimeout(res, 260));
      S.leaving.delete(id);
    }
    draw();
  }

  async function recheckPending() {
    let pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(SESSION_PENDING) || 'null'); } catch (e) { /* ignore */ }
    if (!pending || Date.now() - pending.at > 3 * 60 * 60 * 1000) return;
    try { sessionStorage.removeItem(SESSION_PENDING); } catch (e) { /* ignore */ }
    if (S.scan?.items?.[pending.itemId]) await recheck(pending.itemId);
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
    },
    loading(text) {
      if (S.scan) { S.progress = text; draw(); return; }
      container.innerHTML = `
        <section class="ext-pk" aria-busy="true" aria-labelledby="ext-pk-title">
          <header class="ext-pk__head"><div class="ext-pk__titles">
            <h2 class="ext-pk__title" id="ext-pk-title">Publiceringskontroll</h2>
            <p class="ext-pk__meta"><span class="ext-pk__spinner ext-pubscan__spinner" aria-hidden="true"></span><span role="status">${esc(text || 'Kontrollerar kön…')}</span></p>
          </div></header>
          <ol class="ext-pk__list ext-pk__list--skeleton" aria-hidden="true">${'<li class="ext-pk-skel"><span></span><span></span><span></span></li>'.repeat(4)}</ol>
        </section>`;
    },
    progress(text) {
      if (S.scan) { S.progress = text; draw(); } else this.loading(text);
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
    onVisible() { if (S.scan) recheckPending(); },
    showTab(id) {
      if (!TABS.some(t => t.id === id)) return;
      S.tab = id;
      draw();
    },
  };
}


export const __test = { photoChecklist, fixUrl };
