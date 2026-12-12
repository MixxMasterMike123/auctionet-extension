#!/usr/bin/env node
// Build a fixture file from public Auctionet lots (normalised as the admin
// show page presents them) with cached LanguageTool matches, so replays are
// offline and deterministic.
//
//   node docs/consensus-dictionary/build-fixture.mjs <out.json> <company_id> <is: live|ended> <firstPage> <lastPage>
import fs from 'node:fs';

const [out, company = '48', state = 'ended', p0 = '1', p1 = '2'] = process.argv.slice(2);
if (!out) { console.error('usage: build-fixture.mjs <out.json> <company_id> <live|ended> <firstPage> <lastPage>'); process.exit(1); }

const ent = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
// The API returns English boilerplate; admin shows Swedish (or nothing).
const norm = h => ent((h || '').replace(/<[^>]*>/g, ' ')).replace(/Has resale rights\.?/gi, ' ').replace(/No remarks\./g, 'Inga anmärkningar.');
// Admin keeps the artist in its own field; the public title is "ARTIST NAME. rest".
function splitArtist(t) {
  const run = t.match(/^[^a-zåäöüéèáíóúæøñ]*/)[0];
  const i = run.lastIndexOf('. ');
  if (i > 0 && /[A-ZÅÄÖÜÉÍ]{2,}/.test(run.slice(0, i))) return { artist: run.slice(0, i).trim(), title: t.slice(i + 2) };
  return { artist: '', title: t };
}

const items = [];
for (let p = +p0; p <= +p1; p++) {
  const url = `https://auctionet.com/api/v2/items.json?company_id=${company}&per_page=100&page=${p}${state === 'ended' ? '&is=ended' : ''}`;
  const data = await (await fetch(url)).json();
  for (const it of data.items || []) {
    const { artist, title } = splitArtist(ent(it.title || ''));
    const text = [title, norm(it.description), norm(it.condition)].map(s => (s || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'); // fields on separate lines, as the scanner joins them
    items.push({ id: it.id, artist, text, lt: [] });
  }
  console.error(`page ${p}: ${items.length} items`);
}

// LanguageTool, batched (offsets mapped back per item).
const SEP = '\n\n';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let batch = [], len = 0;
const flush = async () => {
  if (!batch.length) return;
  let off = 0; const spans = batch.map(it => { const s = [off, off + it.text.length, it]; off += it.text.length + SEP.length; return s; });
  const full = batch.map(it => it.text).join(SEP);
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch('https://api.languagetool.org/v2/check', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: full, language: 'sv', enabledCategories: 'TYPOS,SPELLING', disabledCategories: 'GRAMMAR,STYLE,TYPOGRAPHY,PUNCTUATION,CASING' }),
    });
    if (r.ok) {
      for (const m of (await r.json()).matches || []) {
        const s = spans.find(([a, z]) => m.offset >= a && m.offset < z);
        if (!s || !m.replacements?.length) continue;
        const word = full.substring(m.offset, m.offset + m.length);
        if (word.length >= 3) s[2].lt.push({ word, correction: m.replacements[0].value });
      }
      break;
    }
    console.error('LanguageTool HTTP', r.status); await sleep(20000);
  }
  batch = []; len = 0; await sleep(4000);
};
for (const it of items) { if (len + it.text.length > 15000) await flush(); batch.push(it); len += it.text.length + 2; }
await flush();

fs.writeFileSync(out, JSON.stringify({ captured: new Date().toISOString().slice(0, 10), source: `auctionet api v2 company_id=${company} ${state} pages ${p0}-${p1}; LanguageTool sv TYPOS,SPELLING`, items }, null, 0));
console.error(`wrote ${items.length} items to ${out}`);
