#!/usr/bin/env node
// Replay the särskrivning pair step on real lots and list every hit in context,
// for a by-hand false-alarm review.
//
//   node docs/consensus-dictionary/replay-compounds.mjs <dictionary.json> <lots.json> [more lots.json …] [--generic] [--sv-only]
//
// --sv-only keeps lots written in Swedish (the scanner only reads Swedish
// fields; "sterling silver" is right in an English or Danish lot).
// Lots files: the fixture shape { items: [{ id, text }] } or the Auctionet API
// shape { items: [{ id, title, description, condition }] }. Text is joined the
// way the scanner joins it (one field per line, HTML stripped).
import fs from 'node:fs';
import { buildDictionary, checkText } from '../../modules/consensus-spellcheck.js';

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const GENERIC = process.argv.includes('--generic');
const SV_ONLY = process.argv.includes('--sv-only');
const SV_WORDS = /(?<![\p{L}])(och|med|samt|höjd|längd|bredd|cirka|stämplad|slitage|märkt|ca)(?![\p{L}])/giu;
const isSwedish = text => new Set((text.match(SV_WORDS) || []).map(w => w.toLowerCase())).size >= 2;
const [dictPath, ...lotFiles] = args;
if (!dictPath || !lotFiles.length) { console.error('usage: replay-compounds.mjs <dictionary.json> <lots.json> […] [--generic]'); process.exit(1); }
const d = buildDictionary(JSON.parse(fs.readFileSync(dictPath, 'utf8')));

const clean = h => String(h || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/[ \t\r]+/g, ' ').replace(/ *\n */g, '\n').trim();
const lots = new Map();
for (const f of lotFiles) {
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const it of j.items || []) {
    const text = it.text != null ? clean(it.text) : [it.title, it.description, it.condition].map(clean).filter(Boolean).join('\n');
    if (SV_ONLY && !isSwedish(text)) continue;
    if (!lots.has(it.id)) lots.set(it.id, { id: it.id, house: it.house || it.company_id || '', text });
  }
}

const hits = [], generic = new Map();
for (const lot of lots.values()) {
  const pairLog = [];
  for (const f of checkText(lot.text, d, { pairLog })) if (f.rule) hits.push({ ...f, lot });
  for (const p of pairLog) {
    const g = generic.get(p.pair) || { candidate: p.candidate, lots: [] };
    g.lots.push({ lot, raw: p.raw });
    generic.set(p.pair, g);
  }
}

const context = (text, raw) => {
  const flat = text.replace(/\n/g, ' ¶ ');
  const i = flat.indexOf(raw);
  if (i < 0) return flat.slice(0, 90);
  return `${i > 45 ? '…' : ''}${flat.slice(Math.max(0, i - 45), i)}[${raw}]${flat.slice(i + raw.length, i + raw.length + 45)}${i + raw.length + 45 < flat.length ? '…' : ''}`;
};

console.log(`${lots.size} lots, ${hits.length} pair flags\n`);
const byRule = {};
for (const h of hits) (byRule[`${h.rule}: ${h.word} → ${h.correction}`] ||= []).push(h);
for (const [k, list] of Object.entries(byRule).sort((a, b) => b[1].length - a[1].length)) console.log(`${String(list.length).padStart(4)}  ${k}`);
console.log('\nEvery hit:');
for (const h of hits) console.log(`  ${h.rule === 'split_compound' ? 'SÄR' : 'BIN'}  ${String(h.lot.id).padEnd(8)} ${context(h.lot.text, h.raw)}`);

if (GENERIC) {
  console.log(`\nGeneric (log only, joined word in ≥ 20 sv houses): ${generic.size} distinct pairs`);
  for (const [pair, g] of [...generic].sort((a, b) => b[1].lots.length - a[1].lots.length).slice(0, 60)) {
    console.log(`${String(g.lots.length).padStart(4)}  ${pair} → ${g.candidate}   e.g. ${context(g.lots[0].lot.text, g.lots[0].raw)}`);
  }
}
