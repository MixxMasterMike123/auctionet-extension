#!/usr/bin/env node
// Offline acceptance test for the consensus spellcheck (BUILD-SPEC §6).
//
//   node docs/consensus-dictionary/run-fixture.mjs <dictionary.json> [--items <fixture.json>] [--list] [--unlabeled]
//
// Deterministic: fixture items carry their cached LanguageTool matches, and the
// whitelist is a frozen snapshot. Fixture lots are subtracted from sas_local
// (they are part of the v1 corpus).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDictionary, checkText, tokenize } from '../../modules/consensus-spellcheck.js';
import { SwedishSpellChecker } from '../../modules/swedish-spellchecker.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dictPath = process.argv[2];
if (!dictPath) { console.error('usage: run-fixture.mjs <dictionary.json> [--list] [--unlabeled]'); process.exit(1); }
const LIST = process.argv.includes('--list');
const UNLABELED = process.argv.includes('--unlabeled');

const itemsArg = process.argv.indexOf('--items');
const itemsPath = itemsArg > 0 ? process.argv[itemsArg + 1] : path.join(here, 'fixture/items.json');
const { items } = JSON.parse(fs.readFileSync(itemsPath, 'utf8'));
const wl = JSON.parse(fs.readFileSync(path.join(here, 'fixture/whitelist.json'), 'utf8'));
const labels = JSON.parse(fs.readFileSync(path.join(here, 'fixture/labels.json'), 'utf8')).labels;

// Contamination: lots per word inside the fixture.
const excludeLocal = {};
for (const it of items) for (const w of new Set(tokenize(it.text).map(t => t.word))) excludeLocal[w] = (excludeLocal[w] || 0) + 1;

const t0 = performance.now();
const dict = buildDictionary(JSON.parse(fs.readFileSync(dictPath, 'utf8')), { excludeLocal });
const tBuild = performance.now() - t0;

const whitelist = new Set([...wl.active, ...SwedishSpellChecker.getSafeWordsSet()].map(w => w.toLowerCase()));
const rejected = new Set(wl.rejected.map(w => w.toLowerCase()));
const curated = new Map(Object.entries(SwedishSpellChecker.getMisspellingsMap()));

const t1 = performance.now();
const results = items.map(it => {
  const ltRejects = new Set(it.lt.flatMap(m => m.word.toLowerCase().split(/\s+/)));
  return { it, flags: checkText(it.text, dict, { artist: it.artist, whitelist, rejected, curated, ltRejects }) };
});
const tCheck = performance.now() - t1;

const all = results.flatMap(r => r.flags.map(f => ({ ...f, id: r.it.id, text: r.it.text })));
const label = f => labels[f.word];
const spell = all.filter(f => f.kind !== 'formatting');
const fmt = all.filter(f => f.kind === 'formatting');
const count = (arr, l) => arr.filter(f => label(f) === l).length;
const unl = all.filter(f => !label(f));

const typos = spell.filter(f => label(f) === 'typo');
const fps = spell.filter(f => label(f) === 'fp');
const fpShare = spell.length ? fps.length / spell.length : 0;

const KNOWN_TYPOS = { instriktionshäfte: 'instruktionshäfte', knivarm: 'knivar', kopparrstick: 'kopparstick', längd18: null, maginalien: 'marginalen', mänster: 'mönster', pannp: 'pannå', slitag: 'slitage', stuvbid: 'stuvbit', tejpap: null, 'désiée': 'désirée', rullbansspelare: 'rullbandspelare' };
const HIDDEN = ['citröen', 'kompostion', 'totalvik', 'orammad', 'diamete', 'dimeter', 'innre', 'etuil', 'uppslala', 'yslitage', 'motivyt', 'resturanginteriör', 'kompoition', 'figurikompostion'];
const flaggedWords = new Map(all.map(f => [f.word, f]));
const knownHit = Object.keys(KNOWN_TYPOS).filter(w => flaggedWords.has(w) || [...flaggedWords.keys()].some(k => k.startsWith(w.replace(/\d+$/, ''))));
const knownCorrect = Object.entries(KNOWN_TYPOS).filter(([w, c]) => c && flaggedWords.get(w)?.correction === c).map(([w]) => w);
const hiddenHit = HIDDEN.filter(w => flaggedWords.has(w));

console.log(`dictionary build ${tBuild.toFixed(0)} ms, check ${items.length} items ${tCheck.toFixed(0)} ms`);
console.log(`items flagged: ${results.filter(r => r.flags.length).length}/${items.length}`);
console.log(`spelling+check flags: ${spell.length} (${(100 * spell.length / items.length).toFixed(1)} per 100 lots; old pipeline 80 = 13.3)`);
console.log(`  typo ${typos.length}, style ${count(spell, 'style')}, fp ${fps.length}, unlabeled ${spell.filter(f => !label(f)).length}`);
console.log(`  FALSE-POSITIVE SHARE: ${(100 * fpShare).toFixed(0)}%  (target ≤ 20%, old 83%)`);
console.log(`  kinds: spelling ${spell.filter(f => f.kind === 'spelling').length}, check ${spell.filter(f => f.kind === 'check').length}`);
console.log(`formatting flags: ${fmt.length} (typo/format ${count(fmt, 'typo')}, fp ${count(fmt, 'fp')})`);
console.log(`known real typos flagged: ${knownHit.length}/12 — correct suggestion ${knownCorrect.length} (target 12 / ≥8)`);
console.log(`  missing: ${Object.keys(KNOWN_TYPOS).filter(w => !knownHit.includes(w)).join(', ') || '—'}`);
console.log(`hidden capitalised typos now flagged: ${hiddenHit.length}/${HIDDEN.length}; missing: ${HIDDEN.filter(w => !hiddenHit.includes(w)).join(', ') || '—'}`);

const show = arr => arr.sort((a, b) => a.word.localeCompare(b.word, 'sv')).forEach(f => {
  const i = f.text.toLowerCase().indexOf(f.word);
  console.log(`  [${label(f) || '??'}] ${f.word} → ${f.correction || '∅'} (${f.kind}/${f.reason}) #${f.id} …${f.text.slice(Math.max(0, i - 30), i + f.word.length + 20)}…`);
});
if (LIST) { console.log('\nAll flags:'); show(all); }
else if (UNLABELED && unl.length) { console.log('\nUnlabeled:'); show(unl); }
