# Build spec: Auctionet consensus dictionary (v2, 2026-12-12)

v1 of this spec was reviewed by Fable 5.2 on 2026-12-12. This version incorporates that review. The two cheapest claims (API page cap, `kompostion` in `sas_local`) were re-verified by hand.

Read alongside: [HANDOFF-v1.md](HANDOFF-v1.md) (v1 dictionary file and measurements) and [PUBLICERINGSKONTROLL-MANUAL.md](../../PUBLICERINGSKONTROLL-MANUAL.md) (current system).

**Goal:** make Publiceringskontroll's spelling flags trustworthy (target: under 20 % false, from 83 % today). The method is an Auctionet-wide "consensus dictionary": a word that many auction houses use is a real word.

---

## Phases

| Phase | What | Gate before starting the next phase |
|---|---|---|
| **0** | Pure chain module + frozen fixture + offline replay using the v1 JSON | Replay meets §6 targets |
| **1** | Bundle the v1 JSON in the extension; the **scanner only** uses the chain, with LanguageTool as confirmer; ship the §7 clean-ups | Phase 1 runs a week on the three machines; false-positive share is checked from real ✓ data |
| **2** | Cloudflare crawl + compile Worker that grows and refreshes the dictionary | Workers Paid plan confirmed; slicing strategy for the API depth cap verified |
| later | Edit-page surface; per-word ✕ learning; monitoring tiles | — |

Cut from scope: SymSpell, IndexedDB, a separate `dict_feedback` table (the existing whitelist covers it), weekly language re-detection, and §7 monitoring of v1.

---

## 1. Data facts (verified)

- **Endpoint:** `GET https://auctionet.com/api/v2/items.json?company_id={id}&is=ended&per_page=100&page={p}`. Use `is=ended` (`ended=true` also works). `per_page=200` also works.
- **Depth cap:** `total_pages` is capped at **100**. For company 48 the API reports `total_entries` 135 885, but page 101 is empty. So one query reaches at most about 10 k lots (at `per_page=100`). Deeper history needs slicing (per `category_id`, to be verified in Phase 2) or patient forward accumulation.
- **Text normalisation:**
  - the API HTML-escapes text;
  - boilerplate comes in English: "No remarks." means *Inga anmärkningar.*, and "Has resale rights." should be dropped;
  - the public title carries the artist as `"ARTIST NAME. rest"`, while admin keeps the artist in its own field.

## 2. The dictionary file (v1 format, unchanged)

`{ sv: {word: [occurrences, houses]}, fx: {word: [occ, houses]}, sas_local: {word: lots} }`, as described in HANDOFF-v1.

## 3. Tokenizer (identical in Worker and extension)

1. Match `/[\p{L}\p{N}]+(?:[-'’&.][\p{L}\p{N}]+)*/gu` on the **original-case** text.
2. **Classify the case before lowercasing:**
   - `upper`: all letters uppercase;
   - `title`: first letter upper, the rest lower;
   - `lower`;
   - `mixed`.
   Also record whether the token starts a sentence (it is first in the text or follows `.` `!` `?` `:`).
3. Lowercase. Strip a trailing `.`.
4. **Glue handling:** if the token contains `.`, `-` or `&`, or letters and digits glued together (`längd18`, `slitage.ej`, `cm.Höjd`), check the whole token first. If the whole token is unknown, split it on the joiners and on letter/digit boundaries, and check each letter part on its own. A glued token whose parts are all known gets a **formatting** flag (missing space). It never gets a spelling flag.

## 4. Decision chain (per token), in order

1. **Skip codes:** the token has no letters, or is `upper` with ≤ 4 letters, or is `upper` with joiners where **each** part is ≤ 4 letters (`SA-GX`, `J&CG`, `BO1`). `ART-DECO` is checked normally.
2. **House override (existing whitelist):** the shared whitelist (`status=active`) plus the local mirror and the static safe words mean known. Shared `status=rejected` means flag.
3. **Curated map** (`COMMON_MISSPELLINGS` etc.): a hit is flagged with its correction. Curated hits become dismissable (§7).
4. **Artist field:** a token contained in the artist field is known.
5. **Known predicate** (this exact predicate is also used by the sanity check):
   - `sv[w].houses ≥ SV_MIN` (3), or
   - `sas_local[w] ≥ LOCAL_MIN` (5) **and** no `sv` word at distance 1 with count ≥ 20× the token's count, or
   - `fx[w].houses ≥ 3` **and** (the token is in a run of ≥ 2 adjacent fx-known tokens, **or** no `sv` word at distance 1 with count ≥ 50).
6. **Typo-neighbour candidates** (common shared typos that slip past step 5): the token is known by step 5, has ≥ 5 letters, and an `sv` word at Damerau-Levenshtein distance 1 is ≥ 20× more common. **Flag only if LanguageTool also rejects the token.** Skip `title` tokens that do not start a sentence (they are probably names).
7. **Unknown token** (rules as tuned in Phase 0; the source of truth is `modules/consensus-spellcheck.js`). Each check below can drop the token; a token that survives all of them is flagged:
   - **Quoted text is skipped.** Text in `"…"`, `”…”`, `«…»` is verbatim (titles, inscriptions, foreign book names), not the cataloguer's spelling.
   - **LanguageTool must agree.** An unknown token that LanguageTool accepts is dropped. The corpus knows auction vocabulary and LanguageTool knows general Swedish; a token is flagged only if both object.
   - **Length:** unknown tokens shorter than 4 letters are dropped (`won`, `ami`, `fils`).
   - **Compounds:** a token made of two parts (each ≥ 3 letters, with ≥ 2 sv houses or fx-known) is treated as a valid compound and dropped. The first part may drop a final -a or -e (`klock(a)+ask`) or add a linking -s. Exception: a token with a solid sv word at distance 1 and ≥ 20 uses is never treated as a compound, so `knivarm` and `innediameter` still flag.
   - **ALL-CAPS** tokens longer than 4 letters are title object words (BYRÅ, STOLAR) and are checked like lowercase.
   - **Mid-sentence `title`/`mixed`** tokens are treated as names and dropped, unless they have ≥ 6 letters and a distance-1 suggestion with ≥ 50 uses and the same first two letters (`Uppslala`→uppsala). Those are flagged as `check` only. A single capital initial (`A. Morlon`) does not start a sentence.
8. **Suggestions:** brute-force Damerau-Levenshtein ≤ 2 against `sv` words with houses ≥ 3, with a length prefilter of ±2. Rank by distance, then count. Run this only for tokens that reach step 7.
9. **One-click fix:** offered only if the suggestion is at distance 1, has count ≥ 50, and is ≥ 20× more common than the token. Otherwise the flag reads "Kontrollera" with no fix.

**Thresholds** are constants in one place (`SV_MIN`, `LOCAL_MIN`, `NEIGHBOUR_RATIO`, `FX_MIN`). They are tuned with the Phase 0 replay and re-tuned whenever the corpus grows (absolute thresholds drift as the corpus grows).

## 5. Extension integration (Phase 1)

- **New file `modules/consensus-spellcheck.js`:** pure ES module, no `chrome.*`. It exports `tokenize`, `checkText(text, {artist, dict, whitelist, rejected, ltRejects})` and the threshold constants. It is used by the scanner and the replay.
- **Dictionary location:** `data/consensus-dictionary-v1.json`, bundled and loaded once per service-worker wake through `fetch(chrome.runtime.getURL(...))`, then turned into `Map`s. Expected under 30 ms; verify.
- **Scanner (`publication-scanner-bg.js`):**
  - `runSpellcheck` becomes: chain first, then LanguageTool *only* for texts that contain step-6 or step-7 candidates (this saves most LanguageTool calls). LanguageTool's verdicts feed `ltRejects`.
  - The existing post-filters (`validateSpellingResults`, `filterWhitelistedWords`, `dropArtistWords`) are superseded by chain steps 2–4.
  - Haiku remains selectable as the engine, but in consensus mode Haiku only replaces LanguageTool as the confirmer.
- **Cache:**
  - Bump `PUB_SCAN_SPELL_VERSION` to 9. The hash input becomes `consensus-v1|<engine>|text`.
  - Cache only the LanguageTool/Haiku confirmer results, never the chain verdict, so whitelist and dictionary updates apply immediately.
- **Flag shape:** spell issues keep `{word, correction, confidence, curated}` and add `kind: 'spelling' | 'formatting' | 'check'`. The dashboard renders `check` with "Kontrollera" and no suggestion arrow, and `formatting` as "Saknar mellanslag".
- **Edit page:** unchanged in Phase 1. Later it will use a background message `consensus-check {text, artist}`.

## 6. Acceptance test (Phase 0 gate; also run before each later release)

Frozen fixture in `docs/consensus-dictionary/fixture/`:
- `items.json`: the 600 Sundsvall lots captured 2026-12-12, already normalised as admin shows them (artist split off, entities decoded, boilerplate mapped), plus each item's cached LanguageTool matches. That makes the test **offline and deterministic**.
- `labels.json`: `{word: "typo" | "fp" | "style"}` for every token any version of the chain flags. New flags must be labelled before a run counts.
- **Contamination:** these lots are part of the v1 corpus. The replay subtracts the fixture's own lot counts from `sas_local` before evaluating. `sv` house counts cannot be adjusted (no per-lot data); this is a documented caveat.

Targets:
1. Spelling false positives are ≤ 20 % of spelling flags (today 83 %).
2. All 12 known real typos are still flagged, ≥ 8 of them with the correct suggestion.
3. The previously hidden capitalised typos (`Citröen`, `Kompostion`, `Totalvik`, `Orammad`, `Diamete`, `Dimeter`, `Innre`, …) are flagged.
4. Report total flags per 100 lots next to the old pipeline's count.

### Phase 0 result (2026-12-12, v1 dictionary)

The replay was run with `node docs/consensus-dictionary/run-fixture.mjs <dict.json> [--items fixture/holdout-ended.json] --list`.

| | Tuned set (600 live lots) | Holdout (400 older ended lots, not tuned on) |
|---|---|---|
| Flags per 100 lots (old pipeline 13.3) | 8.3 | 6.0 |
| Real typos flagged | 36 | 16 |
| `spelling` (one-click fix): false | 3 / 22 (14 %) | 0 / 9 |
| `check` ("Kontrollera"): false | 10 / 28 (36 %) | 8 / 15 (53 %) |
| All flags: false | 26 % | 33 % |

- The ≤ 20 % target is met for the confident tier, not for all flags.
- The remaining false positives are names, currencies, archaic banknote text and compounds whose parts are rare in the corpus. Phase 2 corpus growth and the whitelist (✓) are the levers for those.
- Known real typos: 11/12 (missed `Désiée`, a mid-sentence name). 8/12 have the right suggestion. 14/14 previously hidden capitalised typos are now flagged.
- Speed: dictionary load ~35 ms; check ~1 ms per lot.

## 7. Clean-ups

Already applied on 2026-12-12:
- curated map: removed `repar`, `malning`, `collie`, `gull`, `markt`; `adelstenar`/`edelstener` → `ädelstenar`;
- shared whitelist: `monotypi`, `mahognyfanér`, `puttis`, `kroner`, `centralur` → active; `passerpartout`, `sterlingssilver` → rejected.

Still to do in Phase 1:
- ~~Remove the dead curated entries~~: keys with `.` and 3-letter keys never match in the scanner, but the edit page (`inline-brand-validator.js`) uses `COMMON_MISSPELLINGS` directly and does match them. Kept.
- Make curated hits dismissable in the dashboard (they become ✓-able like any other flag).

## 7b. Phase 1 as built (2026-12-12, branch `feat/consensus-dictionary`)

- **Scanner** (`publication-scanner-bg.js`):
  - The consensus chain runs first; the legacy pipeline is the fallback if `data/consensus-dictionary-v1.json` fails to load.
  - Fields are joined with newlines, so each field starts a sentence.
  - The confirmer cache key is `consensus-v2|engine|text` (v2 since 2026-12-12: the confirmer now returns every word LanguageTool rejects, also those without a suggestion). A LanguageTool failure returns `null` and is never cached.
  - Rejected whitelist words are loaded and always flagged.
  - `PUB_SCAN_SPELL_VERSION` = 9.
- **Two tiers:**
  - red `Stavfel` (severity `critical`, tier `spelling`; formatting flags included, not ✓-able);
  - grey `Kontrollera stavning` (severity `info`, tier `check`).
  - Grey chips are always open for items with an estimate ≥ 3 000 SEK and inside their own group. Elsewhere they sit behind a "＋N att kontrollera" toggle.
  - Curated hits are now ✓-able.
- **Training data:**
  - ✓ on a grey word is possible only on machines with the popup setting *Granskare av Kontrollera-ord* (`pubScanTrustedReviewer`).
  - It is sent as `confidence: 'different-word'`, so the word becomes `active` at once. The extension treats active whitelist words as known (check chain step 2, applied at scan time). Phase 2's `compile()` does not fold the whitelist into the dictionary file; the effect for reviewers is the same. (Corrected 2026-12-12: an earlier version said compile did this.)
- **Weekly accuracy** (`pubScanTierStats`, dashboard "📊 Träffsäkerhet per vecka"):
  - per tier: flagged, fixed (the word disappeared while the item was still in the queue and was not whitelisted), and confirmed (✓);
  - false share = confirmed ÷ (confirmed + fixed);
  - stats are per machine; the reviewer's machine is the authoritative one.
- **Tests:**
  - `docs/consensus-dictionary/run-fixture.mjs`: acceptance replay;
  - `docs/consensus-dictionary/smoke-scanner.mjs`: scanner wiring with chrome.* and the network mocked.

## 8. Phase 2 (Cloudflare): as deployed 2026-12-12

Deployed in `workers/spellcheck`, version `dd260759`, on the Stadsauktion account (now Workers Paid). Operations are documented in `workers/spellcheck/README.md`. What differs from the requirements below:

- **Crawl unit:**
  - Each house's newest 10 000 lots come in one pass (`category_id = 0`).
  - Per-leaf-category rows (138 leaves) are added only when a house has more than the 10 000-result cap.
  - Probe: leaf slicing reaches 133 016 / 135 885 Stadsauktion lots. Paintings and "European" exceed the cap, and the API ignores sort parameters, so only their newest 10 000 are reachable.
- **House language** is detected at compile time from the house's own most frequent function word (`och` → sv; `og`/`und`/`and`/`ja`/`y`/`et` → fx). `dict_houses.lang_manual` overrides it.
- **Publishing:** the v1 file was seeded as version 1, so compiled versions only publish once the crawl has caught up (the sanity check requires ≥ 90 % of v1's sv words).
- **Extension:**
  - The scanner checks `GET /dictionary/version` at most every 12 h (at scan start, no separate alarm).
  - It stores a newer, valid download in `chrome.storage.local` and otherwise uses the bundled file.
  - The dashboard meta line shows "ordlista vN".

### Original Phase 2 requirements

- **Plan:** Workers **Paid** is required. The free tier's limits (10 ms CPU, 50 subrequests per invocation, 100 k D1 rows written per day) rule out the crawl.
- **Location:** inside the existing `auctionet-spellcheck` Worker and D1. Pin `account_id` in `wrangler.toml` and add `[triggers] crons` plus an R2 (or KV) binding.
- **Writes:**
  - aggregate `(word, company_id)` counts in memory per run;
  - write with a chunked `INSERT … SELECT FROM json_each(?) ON CONFLICT DO UPDATE`;
  - don't store digit-only tokens;
  - keep `dict_items` for dedupe.
- **Compile:** a nightly job uses `HAVING COUNT(DISTINCT company_id) >= 2`, writes a gzipped JSON to R2, and updates a version pointer. Sanity check before publishing:
  - the word count drops by no more than 10 %;
  - control words pass the **step-5 known predicate**: `slitage`, `diameter`, `komposition`, `remmare`, `passepartout` and `ädelstenar` must be known; `slitag`, `kompostion` and `diamater` must not be.
- **Auth:** gate only the new write and admin routes with a token. Public `GET /dictionary` and `/dictionary/version` stay open. Setting the global `SPELLCHECK_API_TOKEN` still follows the rollout order in `workers/spellcheck/README.md`.
- **Depth cap:** verify `category_id` slicing reaches deeper than 100 pages. If it doesn't, accept about 10 k lots per house plus forward accumulation.
- **Extension:** check the version on a `chrome.alarms` schedule (daily) and store the JSON in `chrome.storage.local` (`unlimitedStorage` is granted). If a download fails, keep the previous version and never fall back to "no errors".
