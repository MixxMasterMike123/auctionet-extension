# Auctionet consensus dictionary — handoff for the spellcheck (v1, 2026-12-12)

## File: `auctionet-consensus-dictionary-v1.json` (~500 KB, currently in ~/Downloads)
Built from the public Auctionet API v2: 52 573 lots (live and ended), 83 houses. Text = title + description + condition. HTML stripped, entities decoded, "Has resale rights." / "No remarks." removed.

| Key | Content |
|---|---|
| `sv` | 20 743 words from **57 Swedish-language houses**, seen in ≥ 2 houses. Value `[occurrences, distinct_houses]` |
| `fx` | 8 376 words from 26 non-Swedish houses (DE/DK/NO/UK/ES), seen in ≥ 3 houses. Covers foreign titles/quotes |
| `sas_local` | 1 359 words found in ≥ 2 Stadsauktion lots. Value: lot count. Covers local makers/stamps |

**Tokenizer** (use the same in the extension): `/[\p{L}\p{N}]+(?:[-'’&.][\p{L}\p{N}]+)*/gu`, lowercase, strip a trailing `.`, skip digit-only tokens.

## Proposed decision rules
1. **Code/model token → skip**: contains a digit, OR ALL CAPS with ≤ 4 letters, OR caps joined by `-`/`&` (`BXL`, `SA-GX`, `J&CG`, `USA-1`, `MHS`).
2. **Known word → no flag**: in Ordlista / whitelist, OR `sv[w].houses ≥ 3`, OR `fx[w].houses ≥ 3`, OR `sas_local[w] ≥ 2`.
3. **Exception, common typos**: if the word has ≥ 5 letters and an edit-distance-1 neighbour in `sv` with **≥ 100×** its count, flag anyway (`diamater` 14×/5 houses vs `diameter` 6 388×).
4. **Unknown word → suggestions**: candidates at Damerau-Levenshtein ≤ 2 among `sv` words with houses ≥ 3, ranked by distance then count.
5. **One-click ✓ fix** only if distance 1 AND candidate count ≥ 50 AND ≥ 20× more common than the flagged word. Otherwise show "Kontrollera" with no fix.
6. **Relax the capitalised-word guard**: drop a capitalised word only if the dictionary knows it; otherwise check it like any word (so `Citröen`, `Kompostion` stop being hidden).

## Measured against the replay (PUBLICERINGSKONTROLL-MANUAL §8)
- **False positives:** ~28 of the 41 named FP examples removed by rules 1–2 (14k, cal, tot, remmare, supkoppar, takplafond, dekordel, nålhål, årssatser, bestickdelar, der/und/zeit/junge/einer/made/toy/missing/rubis/won, model codes).
- **Still flagged** (corpus too small; should shrink as the corpus grows): kastmynt, myntset, randskrift, rackeffekt, årsfågel, rutslipat, kroner, korona, rubles, blef, afförd, hoya, kardon.
- **Real typos:** all 11 still flag (none appears in ≥ 3 houses). Corpus suggestions: slitag→slitage, mänster→mönster (LanguageTool said mäster), kopparrstick→kopparstick, instriktionshäfte→instruktionshäfte, rullbansspelare→rullbandspelare, tejpap→tejpad, pannp→pannå, knivarm→knivar.
- **Previously hidden by the capitalised-word guard**, now surface with good suggestions: kompostion→komposition (only 2 houses, so still flags), totalvik→totalvikt, orammad→oramad, diamete→diameter, dimeter→diameter, innre→inre, etuil→etui, uppslala→uppsala, yslitage→ytslitage, armbandsu→armbandsur, meed→med.

## Corrections to the manual (applied 2026-12-12)
- `samearbete` is valid (Sami handicraft, 38 uses / 12 houses) — keep whitelisted.
- Un-reject: `monotypi`, `mahognyfanér`, `puttis`, `kroner`, `centralur`.
- Reject (misspellings): `passerpartout`, `sterlingssilver`.
- Curated map: delete `repar`, `malning`, `collie`, `gull`, `markt`; `adelstenar`/`edelstener` → `ädelstenar`.

## Production (Cloudflare) — sketch
- Weekly rebuild via a Cron Worker; dictionary stored versioned in KV/R2.
- Extension checks the version on startup, downloads only on change, keeps it in IndexedDB, loads into an in-memory `Map`.
- Grow the corpus: more pages per house, plus Stadsauktion's own history (~135 k sold lots). Split fetching across cron runs to stay under the per-run subrequest limit.
- Learn from ✕: log dismissals per *word*, not just per item.
