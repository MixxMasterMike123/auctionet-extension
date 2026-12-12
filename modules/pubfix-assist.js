// modules/pubfix-assist.js — the edit-page half of Publiceringskontroll.
//
// The card on /admin/sas links here with ?pubfix=<id>&hl=<word>&to=<suggestion>&field=<title|description|condition>.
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
const PARAMS = ['pubfix', 'hl', 'to', 'field', 'kind'];
const esc = v => escapeHTML(String(v ?? ''));

// Whole-word, case-insensitive match that also works for å/ä/ö.
function findWord(text, word) {
  const pattern = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'iu').exec(text);
  return m ? { start: m.index, end: m.index + m[0].length, found: m[0] } : null;
}

function locate(word, fieldKey) {
  const order = FIELDS[fieldKey] ? [fieldKey] : Object.keys(FIELDS);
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
  const check = q.get('kind') === 'check'; // a grey "Kontrollera" word: maybe right, maybe not

  // A refresh should not bring the bar back.
  try {
    const u = new URL(location.href);
    PARAMS.forEach(p => u.searchParams.delete(p));
    history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  } catch (e) { /* ignore */ }

  const spacing = to && word.replace(/\s+/g, '') === to.replace(/\s+/g, '');
  const hit = locate(word, fieldKey);
  const where = FIELDS[hit?.key || fieldKey]?.sv || 'texten';

  const bar = document.createElement('div');
  bar.className = 'ext-pubfix';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Rättning från publiceringskontrollen');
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
    bar.innerHTML = `
      <span class="ext-pubfix__icon" aria-hidden="true">${icon}</span>
      <p class="ext-pubfix__text" role="status">${html}</p>
      <div class="ext-pubfix__actions">${actions}${closeBtn}</div>`;
  };

  if (!hit) {
    show(ICON.info, 'muted',
      `<strong>”${esc(word)}”</strong> finns inte längre i ${esc(where)}. Det är kanske redan rättat.`, '');
  } else if (!to) {
    show(ICON.spell, check ? 'muted' : 'red',
      check
        ? `<strong>Kontrollera ordet i ${esc(where)}:</strong> ”${esc(hit.found)}” är markerat. Rätta det om det är fel, och spara.`
        : `<strong>Stavfel i ${esc(where)}:</strong> ”${esc(hit.found)}” är markerat. Rätta ordet och spara.`, '');
    setTimeout(() => markWord(hit.el, hit.start, hit.end), 150);
  } else {
    const replacement = matchCase(hit.found, to);
    const ask = () => show(ICON.spell, check ? 'muted' : 'red',
      `<strong>${spacing ? 'Mellanslag saknas' : check ? 'Kontrollera ordet' : 'Stavfel'} i ${esc(where)}:</strong> ”${esc(hit.found)}”`,
      `<button type="button" class="ext-pubfix__btn ext-pubfix__btn--primary" data-act="swap">Byt till ”${esc(replacement)}”</button>`);
    ask();
    setTimeout(() => markWord(hit.el, hit.start, hit.end), 150);

    let before = null;
    bar.addEventListener('click', e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'swap') {
        const cur = hit.el.value;
        const now = findWord(cur, hit.found) || findWord(cur, word);
        if (!now) { show(ICON.info, 'muted', `”${esc(word)}” finns inte längre i ${esc(where)}.`, ''); return; }
        before = cur;
        const fixed = matchCase(now.found, to);
        setValue(hit.el, cur.slice(0, now.start) + fixed + cur.slice(now.end));
        markWord(hit.el, now.start, now.start + fixed.length);
        show(ICON.checkCircle, 'green',
          `Bytt till ”${esc(fixed)}”. <strong>Glöm inte att spara.</strong>`,
          `<button type="button" class="ext-pubfix__btn" data-act="undo">${ICON.undo}<span>Ångra</span></button>`);
        bar.querySelector('[data-act="undo"]')?.focus({ preventScroll: true });
      } else if (act === 'undo' && before != null) {
        setValue(hit.el, before);
        before = null;
        ask();
        const again = findWord(hit.el.value, hit.found);
        if (again) markWord(hit.el, again.start, again.end);
      }
    });
  }

  bar.addEventListener('click', e => { if (e.target.closest('[data-act="close"]')) close(); });
}

export const __test = { findWord, matchCase };
