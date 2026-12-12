// modules/pubfix-assist.js — the edit-page half of Publiceringskontroll.
//
// The card on /admin/sas links here with ?pubfix=<id>&hl=<word>&to=<suggestion>&field=<title|description|condition>
// and kind=check (grey word), split (särskrivning: hl is the pair, "vit guld") or hyphen ("vit och rödguld").
// live=1: the lot is already published; a quiet second line says a spelling fix
// need not be sent to the bidders (on Auctionet the cataloguer decides whether to).
// This marks the word in Auctionet's own field and offers one button that swaps
// it for the suggestion. Nothing is saved: the cataloguer saves on Auctionet as
// usual, and the card rechecks the item when they go back.

import { ICON } from './pubscan-icons.js';
import { escapeHTML } from './core/html-escape.js';
import { matchCase } from './pubscan-rules.js';

const FIELDS = {
  title: { sel: '#item_title_sv', sv: 'titeln' },
  description: { sel: '#item_description_sv', sv: 'beskrivningen' },
  condition: { sel: '#item_condition_sv', sv: 'konditionen' },
};
const PARAMS = ['pubfix', 'hl', 'to', 'field', 'kind', 'live'];
const LIVE_NOTE = 'En stavningsrättelse är ingen väsentlig ändring – den behöver normalt inte skickas till budgivarna.';
const esc = v => escapeHTML(String(v ?? ''));

// Whole-word, case-insensitive match that also works for å/ä/ö. The spaces of
// a word pair match any run of spaces (incl. a non-breaking one), never a line break.
function findWord(text, word) {
  const pattern = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[ \u00a0]+/g, '[ \\t\\u00a0]+');
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu').exec(text);
  return m ? { start: m.index, end: m.index + m[0].length, found: m[0] } : null;
}

// The named field first, then the others: the word may have moved, or the scan
// may have named the wrong field. Only a word missing from every field is "gone".
function locate(word, fieldKey) {
  const keys = Object.keys(FIELDS);
  const order = FIELDS[fieldKey] ? [fieldKey, ...keys.filter(k => k !== fieldKey)] : keys;
  for (const key of order) {
    const el = document.querySelector(FIELDS[key].sel);
    const hit = el && findWord(el.value || '', word);
    if (hit) return { key, el, ...hit };
  }
  return null;
}

function markWord(el, start, end) {
  try {
    el.focus({ preventScroll: true });
    el.setSelectionRange(start, end);
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } catch (e) { /* field not focusable */ }
}

function setValue(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

export function initPubfixAssist() {
  const q = new URLSearchParams(location.search);
  const word = (q.get('hl') || '').trim();
  if (!q.get('pubfix') || !word) return;
  const to = (q.get('to') || '').trim();
  const fieldKey = q.get('field');
  const kind = q.get('kind');
  const check = kind === 'check'; // a grey "Kontrollera" word: maybe right, maybe not
  const live = q.get('live') === '1'; // opened from a lot that is already published

  // A refresh should not bring the bar back.
  try {
    const u = new URL(location.href);
    PARAMS.forEach(p => u.searchParams.delete(p));
    history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  } catch (e) { /* ignore */ }

  // A word run into the next ("slitage.ej") vs two words that belong together ("vit guld").
  const spacing = kind !== 'split' && to && word.replace(/\s+/g, '') === to.replace(/\s+/g, '');
  const label = kind === 'split' ? 'Särskrivning' : kind === 'hyphen' ? 'Bindestreck saknas'
    : spacing ? 'Mellanslag saknas' : check ? 'Kontrollera ordet' : 'Stavfel';
  const hit = locate(word, fieldKey);
  const where = FIELDS[hit?.key || fieldKey]?.sv || 'texten';

  // The text is one live region, made once and then only updated, so every
  // change (swapped, undone) is announced.
  const bar = document.createElement('div');
  bar.className = 'ext-pubfix';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Rättning från publiceringskontrollen');
  // A published lot gets a quiet second line, outside the live region so it is
  // not read out again on every change.
  bar.innerHTML = `
    <span class="ext-pubfix__icon" aria-hidden="true"></span>
    <div class="ext-pubfix__body">
      <p class="ext-pubfix__text" role="status"></p>
      ${live ? `<p class="ext-pubfix__note">${esc(LIVE_NOTE)}</p>` : ''}
    </div>
    <div class="ext-pubfix__actions"></div>`;
  const iconEl = bar.querySelector('.ext-pubfix__icon');
  const textEl = bar.querySelector('.ext-pubfix__text');
  const actionsEl = bar.querySelector('.ext-pubfix__actions');
  document.body.appendChild(bar);

  const close = () => {
    bar.classList.add('ext-pubfix--leaving');
    setTimeout(() => bar.remove(), 180);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = e => { if (e.key === 'Escape' && document.activeElement?.closest?.('.ext-pubfix')) close(); };
  document.addEventListener('keydown', onKey);

  const closeBtn = `<button type="button" class="ext-pubfix__close" data-act="close" aria-label="Stäng">Stäng</button>`;

  const show = (icon, tone, html, actions) => {
    bar.dataset.tone = tone;
    iconEl.innerHTML = icon;
    textEl.innerHTML = html;
    actionsEl.innerHTML = actions + closeBtn;
  };

  if (!hit) {
    show(ICON.info, 'muted',
      `<strong>”${esc(word)}”</strong> finns inte längre i ${esc(where)}. Det är kanske redan rättat.`, '');
  } else if (!to) {
    show(ICON.spell, check ? 'muted' : 'red',
      check
        ? `<strong>Kontrollera ordet i ${esc(where)}:</strong> ”${esc(hit.found)}” är markerat. Rätta det om det är fel, och spara.`
        : `<strong>${esc(label)} i ${esc(where)}:</strong> ”${esc(hit.found)}” är markerat. Rätta och spara.`, '');
    setTimeout(() => markWord(hit.el, hit.start, hit.end), 150);
  } else {
    const replacement = matchCase(hit.found, to);
    const ask = () => show(ICON.spell, check ? 'muted' : 'red',
      `<strong>${esc(label)} i ${esc(where)}:</strong> ”${esc(hit.found)}”`,
      `<button type="button" class="ext-pubfix__btn ext-pubfix__btn--primary" data-act="swap">Byt till ”${esc(replacement)}”</button>`);
    ask();
    setTimeout(() => markWord(hit.el, hit.start, hit.end), 150);

    let last = null; // { start, found, fixed }: the swap Ångra can take back
    bar.addEventListener('click', e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'swap') {
        const cur = hit.el.value;
        const now = findWord(cur, hit.found) || findWord(cur, word);
        if (!now) { show(ICON.info, 'muted', `”${esc(word)}” finns inte längre i ${esc(where)}.`, ''); return; }
        const fixed = matchCase(now.found, to);
        last = { start: now.start, found: now.found, fixed };
        setValue(hit.el, cur.slice(0, now.start) + fixed + cur.slice(now.end));
        markWord(hit.el, now.start, now.start + fixed.length);
        show(ICON.checkCircle, 'green',
          `Bytt till ”${esc(fixed)}”. <strong>Glöm inte att spara.</strong>`,
          `<button type="button" class="ext-pubfix__btn" data-act="undo">${ICON.undo}<span>Ångra</span></button>`);
        bar.querySelector('[data-act="undo"]')?.focus({ preventScroll: true });
      } else if (act === 'undo' && last) {
        // Take back only the swapped word, and only if it is still there as we
        // left it: anything typed since stays.
        const cur = hit.el.value;
        const { start, found, fixed } = last;
        last = null;
        const end = start + fixed.length;
        const wordChar = c => /[\p{L}\p{N}]/u.test(c || '');
        if (cur.slice(start, end) !== fixed || wordChar(cur[start - 1]) || wordChar(cur[end])) {
          show(ICON.info, 'muted', 'Texten har ändrats sedan bytet – ångra för hand.', '');
          return;
        }
        setValue(hit.el, cur.slice(0, start) + found + cur.slice(end));
        ask();
        markWord(hit.el, start, start + found.length);
        bar.querySelector('[data-act="swap"]')?.focus({ preventScroll: true });
      }
    });
  }

  bar.addEventListener('click', e => { if (e.target.closest('[data-act="close"]')) close(); });
}

export const __test = { findWord, matchCase };
