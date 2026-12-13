# Publiceringskontroll — how it works today

Manual for the publication scanner on the Admin Dashboard (`/admin/sas`), as of 2026-12-12 (extension 1.9.0, spell version 8).

> **Note:** on branch `feat/consensus-dictionary` the spellcheck in §4 is replaced by the two-tier consensus-dictionary check described in [docs/consensus-dictionary/BUILD-SPEC.md](docs/consensus-dictionary/BUILD-SPEC.md) §7b. The legacy pipeline described in §4 remains as a fallback. This manual describes the state before that change.
>
> **Note (2026-12-12):** the card, the grouping into error types, the ✓ chips and the ✕ ignore button described here have been replaced by the worklist redesign. It has one row per item, tabs, and red/amber/info levels. See [docs/PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md](docs/PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md), and §10 there for what was actually built.
It describes how the scanner behaves **today** and does not propose fixes. Section 8 adds measurements on real listings, and section 10 lists facts relevant to building an Auctionet-specific dictionary.

---

## 1. What it is and when it runs

| | |
|---|---|
| UI | Card "📋 Publiceringskontroll" on the Admin Dashboard (`admin-dashboard.js`) |
| Engine | `publication-scanner-bg.js`, running in the background service worker, so no tab needs to be open |
| HTML parsing | `offscreen.js` (an offscreen document, because service workers have no DOMParser) |
| On/off | Popup checkbox `enable-pub-scanner` → `chrome.storage.local.enablePubScanner`. **Default OFF**, set per machine |
| Schedule | Alarm `publicationScan` every **30 min** (first run 1 min after enabling). Alarm `stickyErrorRecheck` every **20 min** |
| Manual run | "Kör nu ↻" button on the card |
| Spell engine | Popup select `pub-scan-spell-engine` → `pubScanSpellEngine`: `languagetool` (**default**) or `haiku` (Claude Haiku 5.5) |
| Shared backend | Cloudflare Worker `auctionet-spellcheck` + D1. URL/token in the popup (`spellcheckWorkerUrl`, `spellcheckWorkerToken`). Holds the shared result cache, the ignored-items list and the learned whitelist |

## 2. Pipeline, step by step

1. **Fetch the queue.** GET `/admin/sas/publishables`, then every further page (page count is read from "Visar resultat X–Y av Z"). Each table row gives `itemId`, the list title (`"1234567. TITLE"`), the edit URL, and whether the row has a thumbnail.
2. **Phase 1 (list-level checks)** run on each row (see §3).
3. **Phase 2 (deep scan)** runs in batches of **5 items in parallel**. For each item it fetches **two pages**:
   - the **show page** (`/admin/sas/items/{id}`) → image count, description, condition
   - the **edit page** (`…/edit`) → title (`#item_title_sv`), artist (`#item_artist_name_sv`), keywords, estimate
4. Phase 2 checks run, including spellcheck (§4).
5. **Results** are written to `chrome.storage.local.publicationScanResults`. An item with **any** critical issue lands in `critical` (red); otherwise one with any issue lands in `warnings` (yellow); otherwise `passed`.
6. **Sticky errors.** Any item with a "Stavfel" issue is copied into `publicationScanStickyErrors`. When it leaves the queue (published) it stays listed under "🔴 Publicerade med kvarstående stavfel" for **up to 7 days**. The 20-minute recheck refetches it and drops it once the spellcheck comes back clean.

On a scan error an item gets "Kunde inte skannas" (warning). An item with no edit link gets "Saknar redigera-länk" (warning).

## 3. All rules

Severity: 🔴 critical, 🟡 warning. "Hit rate" is the share of **600 already-published** Sundsvall items each rule fires on (method and caveats in §8).

| # | Rule (message shown) | Exact trigger | Sev | Data source | Hit rate on published items |
|---|---|---|---|---|---|
| 1 | `0 bilder (saknar primärbild)` | List row has no `<img>` in `td.square-image` | 🔴 | publishables list | 0% |
| 2 | `0 bilder` / `1 bild` / `2 bilder` | Show page has ≤ 2 `<img>` whose src contains `images.auctionet.com` and not `placeholder` | 🔴 | show page | **49%** (1 image: 7%, 2 images: 42%) |
| 3 | `Saknar titel` | Empty list title | 🟡 | list | 0% |
| 4 | `Kort titel (< 15 tecken)` | List title minus the `"123. "` prefix is < 15 characters | 🟡 | list | 0% |
| 5 | `Konstnärsnamn i titel ("X") — flytta till konstnärsfält` | Edit title starts with `^[A-ZÅÄÖÜ][A-ZÅÄÖÜ\s,-]+?\.\s` and that part splits into ≥ 2 words of ≥ 2 chars, all uppercase | 🔴 | edit page | 0% |
| 6 | `Saknar beskrivning` | Description empty | 🟡 | show page | 0% |
| 7 | `Kort beskrivning (< 40 tecken)` | Description < 40 characters | 🟡 | show page | **52%** |
| 8 | `Saknar kondition` | Condition empty | 🟡 | show page | 0% |
| 9 | `Endast "bruksslitage"…` | Condition is exactly `bruksslitage` (optional period) | 🟡 | show page | 0.3% |
| 10 | `Vag kondition ("…")` | Condition contains a vague term (list below) **and** is < 40 characters | 🟡 | show page | 3% |
| 11 | `"…" i kondition — överväg att specificera` | Same, but condition ≥ 40 characters | 🟡 | show page | 0.2% |
| 12 | `Kort kondition (< 15 tecken)` | None of the above, and condition < 15 characters | 🟡 | show page | 5% |
| 13 | `Stavfel: "x" → "y", …` | Spellcheck pipeline returns ≥ 1 word (§4) | 🔴 | edit title + description + condition | **10%** of items |
| 14 | `Måttenhet upprepas — skriv "cm" bara efter sista måttet` | One description line holds ≥ 3 `<number> cm` (or mm) and all use the same unit | 🟡 | show page | 0% |
| – | `🔑 N utan sökord` | Keywords field empty. **Stat only, not an issue** | info | edit page | – |
| – | `💎 N högvärde med fel` | Item has any issue and estimate ≥ **3 000 SEK**. **Stat and filter only** | info | edit page | – |

Vague condition terms (rules 10–11): `bruksslitage`, `bruksslitage` (listed twice in code), `normalt slitage`, `vanligt slitage`, `åldersslitage`, `slitage förekommer`. The match is a substring test, so "Lätt bruksslitage" and "Obetydligt bruksslitage" both trigger. "Bruks- och åldersrelaterat slitage" does **not**.

Rules 1 and 2 are de-duplicated: a Phase 2 "N bild…" issue is dropped when Phase 1 already reported an image issue.

## 4. Spellcheck in detail (rule 13)

### 4.1 Input text
`editTitle || listTitle` + `description` + `condition`, joined with spaces. The artist field is **not** included. Description and condition are the show page's `textContent` (HTML gone, so entities like `&amp;` are already decoded).

### 4.2 Cache lookup (skips everything below on a hit)
- Key: `itemId`. Staleness check: `hash = simpleHash("<engine>|<text>")`, which changes when the text changes or the engine is switched.
- **L1**: `chrome.storage.local.pubScanSpellCache_v2` (per browser).
- **L2**: Worker `GET /cache?item_id=&hash=` (shared by all machines). An L2 hit is copied into L1.
- The cache stores the **raw** findings. The whitelist and artist filters (steps 4.6–4.7) are re-applied on every read, so a word whitelisted later disappears from cached results too.
- `PUB_SCAN_SPELL_VERSION = 8`. Bumping it wipes the local caches and sticky errors (not the shared L2 cache; the engine in the hash keeps those apart).

### 4.3 Engine A: LanguageTool (default)
`POST https://api.languagetool.org/v2/check` (the free public API, 15 s timeout)
```
language=sv
enabledCategories=TYPOS,SPELLING
disabledCategories=GRAMMAR,STYLE,TYPOGRAPHY,PUNCTUATION,CASING
```
- Every Swedish match comes from **one rule, `HUNSPELL_RULE`**. LanguageTool reports real typos (`byrä→byrå`) and unknown valid words (`bemålning→oljemålning`) the same way, so the two can't be told apart at the source.
- The **first** suggested replacement is used as "the correction".
- Matches without a replacement are dropped. So are matches shorter than 3 characters, and matches where the word equals the correction ignoring case.
- On an HTTP error or timeout the result is "no errors", and that **is cached**.

### 4.3b Engine B: Claude Haiku 5.5 (opt-in)
- Model `claude-haiku-5-5`, `max_tokens 400`, prompt in `modules/spellcheck-ai-prompt.js`. When chosen, it is the confirmer everywhere the shared check runs (queue, edit and add pages, Stavningsaudit).
- The prompt tells the model **not** to report grammar, punctuation, abbreviations (`ink, bl.a, osv, resp, ca`), names, places, brands, case errors, valid inflections (`hängd, längd, höjd, märkt`), or these trade terms: `plymå, karott, karaff, tablå, terrin, skänk, chiffonjé, röllakan, tenn, emalj, porfyr, intarsia, gouache, applique, pendyl, boett, collier, rivière, cabochon, pavé, solitär, entourage`.
- Results with confidence < 0.8 are dropped.
- With no API key it falls back to LanguageTool. On any other error it returns nothing and does **not** cache.
- History: trialled 2026-10-07 to 10-12, reported nothing on several days of publications, reverted to LanguageTool by default.

### 4.4 Post-filter (`validateSpellingResults`)
In order. A flag is dropped if:
1. the word is in the **static safe-words set** (§5.2)
2. the correction contains a letter repeated three times (`glassservis`)
3. **Proper-noun guard (LanguageTool only):** the word matches `^[A-ZÅÄÖÜ][a-zåäöü]` and is not ALL CAPS.
   - Any word starting with a capital letter followed by a lowercase letter is dropped. This covers every sentence-initial word ("Oramad.", "Kompostion, …").
   - ALL-CAPS words (object words in titles: `BESTICKDELAR`, `KASTMYNT`, model codes like `BXL`) are **kept**.
   - Words whose second letter falls outside `a-zåäöü` (e.g. `Désiée`, with é) are kept.

### 4.5 Curated dictionary merge (`checkSpellingDict`)
Every token matching `\b[a-zåäöüA-ZÅÄÖÜ]{4,}\b` is looked up exactly (lowercased) in the curated misspellings map (§5.1). A hit is added unless the engine already flagged the same word. A dictionary hit is marked `curated: true`.

### 4.6 Learned whitelist filter (`filterWhitelistedWords`)
The flag is dropped if the lowercased word is in:
- the **shared whitelist** (Worker `GET /whitelist?status=active`, force-refreshed at the start of each scan, otherwise cached 30 min), or
- the **local mirror** `pubScanLocalWhitelist` (words this browser just confirmed), or
- the static safe-words set (again).

### 4.7 Artist filter (`dropArtistWords`)
The flag is dropped if the word is a substring of the artist field (case-insensitive).

### 4.8 Confidence tag (`classifyFlag`, `modules/spellcheck-confidence.js`)
Each surviving flag gets a tag that decides how fast a ✓ promotes the word (§6):
- **different-word** when any of these hold: the word is an anagram of the correction, it shares no first letter with the correction, the Levenshtein distance is ≥ 3, or the correction is more than 2 characters longer. Example: `nålhål → hårnål`.
- **near-edit** otherwise, i.e. a small edit that keeps the start of the word. Example: `slitag → slita`.

The dashboard also re-applies the whitelist **at render time**, so words confirmed since the last scan vanish immediately.

## 5. Word lists

### 5.1 Curated misspellings map (`modules/swedish-spellchecker.js`, 104 entries)
These flag as **"Känd felstavning"**. They are **not clickable** (no ✓), so staff can't dismiss them.

```
respt.→resp., respkt.→resp., ungf.→ungefär, inkll.→inkl., exkll.→exkl., colier→collier, collie→collier,
kolier→collier, briliant→briljant, brilljant→briljant, brutovikt→bruttovikt, brutovigt→bruttovikt,
nettovigt→nettovikt, halstband→halsband, halband→halsband, örhange→örhänge, orhänge→örhänge, blåa→blå,
groen→grön, guhl→gul, vhit→vit, swart→svart, svat→svart, röt→röd, sylver→silver, silwer→silver, gull→guld,
kopar→koppar, masing→mässing, mesing→mässing, porlin→porslin, porslinn→porslin, krystal→kristall,
cristall→kristall, marmur→marmor, granitt→granit, graniet→granit, skadoor→skador, reppar→repor, repar→repor,
nag→nagg, fleckar→fläckar, flackar→fläckar, sprikor→sprickor, slitasje→slitage, säkel→sekel, sekkel→sekel,
aarhundrade→århundrade, arrhundrade→århundrade, antikk→antik, vintange→vintage, wintage→vintage,
signeradt→signerad, markt→märkt, märt→märkt, dateradt→daterad, datered→daterad, handmalad→handmålad,
forgylld→förgylld, förgöld→förgylld, oxyderad→oxiderad, diamater→diameter, diameeter→diameter, hojd→höjd,
hojt→höjd, langd→längd, lenght→längd, viktt→vikt, tilverkad→tillverkad, ursprumg→ursprung,
examplar→exemplar, exemplaar→exemplar, kollection→kollektion, proveniense→provenienser, utropris→utropspris,
utroppris→utropspris, estimaat→estimat, klubslag→klubbslag, clubslag→klubbslag, budgiwning→budgivning,
forsaljning→försäljning, försäljnig→försäljning, katlog→katalog, oljemalning→oljemålning,
aquarell→akvarell, akwarelle→akvarell, lithografi→litografi, litograaf→litografi, etsninng→etsning,
skulptrur→skulptur, malning→målning, mobler→möbler, upsättning→uppsättning, uppsettning→uppsättning,
stopning→stoppning, stoppninng→stoppning, polstreing→polstring, polstrig→polstring, smyken→smycken,
berloker→berlocker, berlocks→berlocker, diaments→diamanter, adelstenar→edelstenar, edelstener→edelstenar
```
> **Changed 2026-12-12 (now 99 entries):**
> - removed `repar`, `malning`, `collie`, `gull` and `markt`;
> - `adelstenar` and `edelstener` now correct to `ädelstenar`.
>
> The list above and the notes below describe the state *before* this change.

Observed properties of this list:
- **Entries that can never fire in the scanner.** `respt.`, `respkt.`, `ungf.`, `inkll.`, `exkll.` contain a period, and `nag`, `röt` are 3 letters; the tokenizer only matches 4+ letters with no punctuation.
- **Entries that flag valid words, with no way to dismiss them:**
  - `repar` (present tense of *repa*)
  - `malning` (grinding)
  - `collie` (the dog)
  - `gull` (Norwegian/Danish for gold, as in "Gull 585")
  - `markt` (German)
- **Entries whose "correction" is itself misspelled:** `adelstenar → edelstenar` and `edelstener → edelstenar`. Standard Swedish is *ädelstenar*.
- Since 2026-12-13 the edit and add pages and Stavningsaudit run the scanner's own check (`spellcheck-fields` in the background), so they use the same exact map and safe words. The fuzzy matcher (similarity > 0.85) in the same file is no longer used for spelling.

### 5.2 Static safe words (`getSafeWordsSet`, 22 words)
```
anlupet, anlupning, anlöpning, delvist, glasservis, kaffeservis, porslinsservis, teservis, serveringsskål,
serveringsfat, bultlås, smide, stramalj, plymå, röllakan, chiffonjé, pendyl, boett, karott, tablå,
funktionstesterad, funktionstested, funktionstestad
```

### 5.3 Seed whitelist (Worker D1, `added_by = seed-script`, 145 words, status active)
Loaded once by `workers/spellcheck/seed.mjs`: brand components, auction terms, safe words, period and rug descriptors.
```
akvarell, anlupet, anlupning, anlöpning, antik, arabia, armband, art, barock, benporslin, berlocker, bidjar,
biedermeier, bing, blå, boda, boett, briljant, bruttovikt, budgivning, bultlås, cartier, chiffonjé,
chippendale, collier, constantin, copenhagen, daterad, deco, delvist, diamanter, diameter, empire, estimat,
etsning, exemplar, fajans, fläckar, funktionstestad, funktionstesterad, förgylld, försäljning, gabbeh,
glasservis, granit, grön, grøndahl, gul, guld, gustaviansk, gustavsberg, halsband, handknuten, handmålad,
handvävd, heriz, hermès, hårdporslin, höjd, iittala, isfahan, jugend, kaffeservis, karott, kashan, katalog,
kilim, klubbslag, kollektion, koppar, kosta, kristall, källemo, lammhults, lemania, lergods, litografi,
louis, längd, marmor, mjukporslin, märkt, mässing, målning, möbler, nain, neoklassisk, nettovikt, nouveau,
nuutajärvi, oljemålning, omega, orientalisk, orrefors, oxiderad, patek, pendyl, persisk, philippe, plymå,
polstring, porslin, porslinsservis, provenienser, qom, repor, rokoko, rolex, royal, röd, röllakan,
rörstrand, sekel, serveringsfat, serveringsskål, sheraton, signerad, silver, skador, skulptur, slitage,
smide, smycken, sprickor, stengods, stoppning, stramalj, svart, svenskt, tablå, tabriz, tenn, teservis,
tillverkad, ungefär, uppsättning, ursprung, utropspris, vacheron, vikt, vintage, vit, vuitton, århundrade,
örhänge
```

### 5.4 Learned whitelist: words staff confirmed with ✓ (snapshot 2026-12-12)
**Active (168)**, with `[ignore_count]`:
```
amplifier[1], aski[1], aui[1], automatic[1], bemålning[1], bergskristall[7], blue[2], blueset[1], boajan[1],
boettnr[1], boettnummer[2], bomärkt[4], bomärkta[1], bonbonjär[1], bølgen[1], camé[4], cgh[1],
chamotterat[1], chipmärkt[1], coaster[1], coasters[1], cocktailshaker[1], creoler[1], datum[1], dcd[5],
dekordelar[2], dertill[4], dux[1], egyptiserande[1], ekfanér[3], ekplatta[2], elarmatur[5], enträ[3],
etikettmärkt[1], fanérskador[3], fed[2], filtinnersko[6], fjäll-labb[1], floral[4], floralt[3],
formgivningsår[1], fotring[1], färgserigrafi[2], gab[1], gallerfat[4], garderobsdel[1], glasfusing[1],
grepplist[1], grönbetsat[2], halvmånebord[1], halvopal[1], heliogravyr[1], heritage[1], hermés[1],
herrgårdsur[2], hänklar[3], hörnvitrinskåp[1], inc[1], irai[1], iras[1], jakaranda[1], jardinär[1],
jesusbarnet[1], jvc[5], kaffeservisdelar[1], kantringsnagg[1], kastlåda[1], klotlampa[1], klotmodell[3],
label[1], labs[2], lapsteel[1], linklädsel[1], linnehandukar[1], lockask[2], lodur[2], ltd[1], lundhags[6],
lådsektion[1], lövträ[3], margerit[3], matservisdelar[2], mattel[1], medelpadsduk[1], menora[1], mgab[2],
minitele[1], minora[1], mockaskedar[1], mormorsur[3], musselmalet[4], møbelfabrik[3], nad[2], nagg[2],
natursena[1], nautika[1], net[1], niab[2], nåjdens[1], ocirkulerade[1], oktagonalt[1], oramad[1],
oramade[3], orangetonat[1], originalask[1], orlandini[2], paladino[2], passerpartout[4], pepparkar[1],
pieces[1], pint[1], plexi[2], pmp[1], rana[1], rapala[2], rauterrin[1], rba[4], rca[1], resin[5], resp[2],
ripsmatta[1], ripsmattor[3], salladiärer[2], samearbete[3], seiko[1], selterglas[1], servisdelar[1],
silverlås[2], silverplate[1], skansenglas[2], skavmärken[1], skålfat[3], slevar[1], släpp[1],
sorgesmycken[1], spindelur[9], sprint[1], sterlingsilver[2], sterlingssilver[2], strindbergsmodell[1],
stringmodell[1], stålboett[1], stötmärke[1], stötmärken[1], svepask[3], teakfanér[1], tele[2], tergo[1],
teservisdelar[1], tube[1], tumring[3], uppfodrad[6], uranglas[1], ussr[5], valnötsfanér[2], vevtelefon[2],
vrilar[1], vrilskål[1], världsur[1], weil[1], xxl[1], ytslitage[2], ytsmuts[1], ytterfoder[1], zebrano[3],
årsset[2], être[1], öfver[4]
```
**Pending (10)**, waiting for 3 dismissals (still flag):
`afförd[2], blef[2], dubletter[2], electric[1], elljusstakar[1], myntset[2], op-mönster[1], oscarianska[1], remmare[1], rutslipat[1]`

**Rejected (24)**, set in the review view (**these flag forever**):
`adk, ajh, broom, centralur, cnm, csp, exkl, fälspatsporslin, fätad, höstol, kmb, kroner[2], kup, les, mahognyfanér[2], monotypi, oriando, parerstången, pidestal, puttis[2], rommerska, störmärken, vattenså, yone`

> **Changed 2026-12-12 (shared D1):**
> - un-rejected (now active): `monotypi`, `mahognyfanér`, `puttis`, `kroner`, `centralur`;
> - set to rejected (flag again): `passerpartout`, `sterlingssilver`.

Observed properties of the learned list:
- Some active entries are **real misspellings that are now permanently hidden**. Corpus evidence comes from the consensus dictionary v1 (§11):
  - `passerpartout`: not in the corpus; `passepartout` is in 32 houses. Confirmed misspelling.
  - `sterlingssilver`: not in the corpus; `sterlingsilver` is in 49 houses. Confirmed misspelling.
  - `minora` (menora?) and `salladiärer` (salladjärer?): neither form is in the corpus, so unconfirmed.
  - ~~`samearbete`~~: *correction:* this is a **valid word** (Sami handicraft: 38 uses in 12 houses). It belongs on the whitelist.
- Some rejected entries are **valid words**:
  - `monotypi` (3 houses) and `mahognyfanér` (13 houses) are confirmed by the corpus.
  - `puttis` (2 houses), `kroner` (Norwegian/Danish currency) and `centralur` are valid by language knowledge, but there is too little corpus evidence to confirm them.
  - `kroner` alone produced 6 flags on one live item in the replay.
- Added per month (human):

  | Jun | Jul | Aug | Sep | Oct | Nov | Dec |
  |---|---|---|---|---|---|---|
  | 18 | 31 | 37 | 55 | 42 | 16 | 3 |

## 6. What staff can do in the card

| Control | Where | Effect | Learns? |
|---|---|---|---|
| **✓ word chip** | Each flagged spelling word (not curated ones) | `POST /whitelist {word, confidence, added_by}`. Also added to the local mirror, so it disappears in this browser at once. Promotion to `active` (global, all machines): **different-word → 1st click**, **near-edit → 3rd click** (`PROMOTE_AT_DIFFERENT_WORD = 1`, `PROMOTE_AT_NEAR_EDIT = 3`) | Yes, per word, globally |
| **Grey chip "Känd felstavning"** | Curated dictionary hits | Not clickable | – |
| **✕ (Ignorera föremålet)** | Each item row, also on sticky rows | `POST /ignored {item_id}`. The whole item is hidden for everyone | **No** |
| **↩** | Under "Visa ignorerade (N)" | `DELETE /ignored` (un-ignore) | – |
| **Filter groups** | Body | Grouped per issue label, plus "Alla" and "Högvärde (≥ 3 000 SEK) med fel" | – |
| **Redigera →** | Each row | Opens the edit page | – |

A whitelist review view exists in the Worker (`POST /whitelist/status`: active, rejected or pending).

**Observed usage (D1, 2026-12-12):**
- 202 human whitelist entries: **189 by Micke Öhlén**, 6 by Anders Melin, 7 unattributed.
- **858 items ignored** with ✕. That route teaches the system nothing.

## 7. Storage keys and endpoints

| Key / endpoint | Content |
|---|---|
| `publicationScanResults` | Latest scan (`critical`, `warnings`, `passed`, `_keywordMap`, `_estimateMap`, …) |
| `publicationScanProgress` | Progress text while scanning |
| `publicationScanStickyErrors` | Published items with unresolved spelling errors (7 days) |
| `pubScanSpellCache_v2` / `pubScanSpellVersion` | L1 spell cache / version |
| `pubScanLocalWhitelist` | Local mirror of words confirmed with ✓ |
| `pubScanSpellEngine`, `enablePubScanner` | Popup settings |
| Worker `/cache`, `/ignored`, `/whitelist`, `/whitelist/status`, `/health` | Shared backend (D1 tables `spellcheck_cache`, `spellcheck_ignored`, `spellcheck_whitelist`) |

---

## 8. Measured accuracy (snapshot 2026-12-12)

### Method
- All **600 live (published) items** for Stadsauktion Sundsvall (`company_id=48`) were taken from the public Auctionet API.
- The exact LanguageTool pipeline from §4 ran offline (same request parameters and filter order, the real curated map and safe words, the current D1 whitelist).
- Every remaining flag was judged by hand as real typo or false positive. The non-spelling rules were evaluated on the same text.
- Reproducible version: the same 600 lots are frozen in `docs/consensus-dictionary/fixture/items.json` (with cached LanguageTool answers and hand labels); `docs/consensus-dictionary/run-fixture.mjs` replays them.

### Caveats
- **These items are already published.** Typos that were fixed before publishing are gone, so spelling precision in the real queue is somewhat higher. The convention-based rules (short description, ≤ 2 images) don't depend on fixes and fire the same way in the queue.
- **API text vs admin text.** The public API HTML-escapes text and swaps in English boilerplate. The replay decoded entities, mapped "No remarks." back to "Inga anmärkningar." and removed "Has resale rights." It also split the artist off the public title (`"ARTIST. title"`) the way admin keeps it in its own field. Two flags caused by that split (`DALÍ`, `GRÖNDAHL`) are excluded.
- **Image counts** come from the API's image list. The scanner instead counts `<img>` tags on the admin show page, which has not been checked against the real admin HTML (thumbnails plus a large image could double-count).

### Results: item level
| | Items | Share |
|---|---|---|
| Published items | 600 | |
| Would appear in Publiceringskontroll (≥ 1 issue) | **483** | **80%** |
| of which shown red (critical) | 328 | |
| of which have a real spelling error | 12 | 2.5% of surfaced |
| of which have anything plausibly actionable (real typo, a single image, or condition just "Slitage.") | 54 | 11% of surfaced |
| **Surfaced items with nothing to fix** | | **89–98%** |

### Results: spellcheck only
| | |
|---|---|
| Items with a Stavfel flag | 59 (10%) |
| Flags | 80 |
| Real typos | **12 (15%)** |
| Abbreviation punctuation (`inkl`, `mfl`) | 2 |
| **False positives** | **66 (83%)** |
| Items where every flag is false | 47 of 59 |
| Items flagged with only the seed whitelist (no human ✓ words) | 108, so Micke's 168 words remove roughly 45% of the noise |
| Real typos where the suggested correction is **also wrong** | 6 of 12 (`mänster→mäster`, `pannp→panna`, `slitag→slita`, `tejpap→tejpa`, `instriktionshäfte→restriktionsfri`, `RULLBANSSPELARE→balansspelare`) |

**False-positive categories (66 flags):**

| Category | Flags | Examples |
|---|---|---|
| Model codes, brands, abbreviations | 21 | `BXL`, `SA-GX`, `PSS`, `G-SHOCK`, `HOYA`, `J&CG`, `USA-1`, `MHS`/`UHS` (mint marks), `14k`, `cal`, `tot`, `kardon` (Harman/Kardon) |
| Valid Swedish compounds and trade terms | 19 | `BESTICKDELAR`, `KASTMYNT`, `MYNTSET`, `REMMARE`, `SUPKOPPAR`, `TAKPLAFOND`, `RACKEFFEKT`, `dekordel`, `nålhål`, `randskrift`, `årsfågel`, `årssatser`, `rutslipat` |
| Foreign-language text (book titles, quotes, English notes) | 13 | `der`, `und`, `zeit`, `junge`, `einer`, `made`, `toy`, `missing`, `protection`, `rubis` |
| Currency names | 9 | `kroner` ×6, `korona`, `rubles`, `won` |
| Archaic spelling in quoted inscriptions | 4 | `blef`, `afförd` |

**Real typos found (12):** `instriktionshäfte`, `knivarm`, `kopparrstick`, `längd18`, `maginalien`, `mänster`, `pannp`, `slitag`, `stuvbid`, `tejpap`, `Désiée`, `RULLBANSSPELARE`.

### Results: what the filters hide (false negatives)
- The proper-noun guard (§4.4 step 3) dropped **373 flags**. Most are genuine names, but it also silently drops real typos at the start of a sentence:
  - `Citröen` ×18
  - `Kompostion` ×2, `Figurikompostion`, `Kompoition`
  - `Diamete`, `Dimeter`, `Innre`, `Orammad`, `Totalvik`
  - `Resturanginteriör`, `Yslitage`, `Etuil`, `Motivyt`, `Uppslala`
- Whitelisted misspellings (§5.4) are hidden permanently.

### Results: non-spelling rules on published items
| Rule | Fires on | Typical trigger |
|---|---|---|
| ≤ 2 images (🔴) | 49% | Coins (front + back), prints, stamp lots: two images is normal there |
| Description < 40 chars | 52% | `Höjd 25 cm.`, `Totalvikt ca 280 gram.`, `Bladstorlek ca 47 x 36 cm`. Measurements-only is the house norm |
| Condition < 15 chars | 5% | `Oramad.` ×15, `Slitage.` ×8, `Oanvänd.`, `Ramskada.`, `Hål i duk.` |
| Vague condition | 3% | `Obetydligt bruksslitage.`, `Lätt bruksslitage.`, `Smärre bruksslitage.` |
| Artist in title, short title, unit repetition, missing fields | 0% | – |

**Where the "wrong most of the time" feeling comes from:** two non-spelling rules (≤ 2 images as *critical*, description < 40) fire on about half of all good listings. Spelling adds a further 83% false-positive rate on its own flags.

## 9. Mechanical quirks worth knowing (descriptive, not fixes)
1. **ALL-CAPS words bypass the proper-noun guard**, so title object words and model codes reach the user. Capitalised words are dropped wholesale, including real sentence-initial typos.
2. **The guard's regex has no accented letters**: `Désiée` gets through, `Citröen` is dropped.
3. **A LanguageTool timeout or HTTP error is cached as "no errors"** for that text hash. With Haiku, a failure is not cached.
4. **Curated-dictionary flags can't be dismissed**, so a wrong curated entry (§5.1) flags forever.
5. **Rejected whitelist words flag forever**, on every item.
6. **✕ ignores the item for everyone and teaches nothing**, and staff mostly use ✕ rather than ✓.
7. **The show page is read with `textContent`.** Adjacent elements without whitespace between them would glue words together (e.g. `cm.Höjd`). This hasn't been checked against the real admin markup.
8. **The image count is every matching `<img>` on the admin show page**, not the item's image list. Also unverified.
9. **The Worker runs in open mode.** `SPELLCHECK_API_TOKEN` is not set (the token rollout is still pending), so `GET /whitelist?status=all` returns `added_by` names to anyone. The README says `added_by` is only returned to authenticated callers.
10. **The vague-term list contains `bruksslitage` twice** (harmless).

## 10. Facts relevant to an Auctionet-specific dictionary
- **Where a dictionary would act today.** Suppression happens in three places: the static safe words (§4.4 step 1), the whitelist filter (§4.6) and the artist filter (§4.7). The curated map (§4.5) is the only place that *adds* flags.
- **LanguageTool can't be tuned per word class.** All Swedish matches come from one `HUNSPELL_RULE`, so any domain knowledge has to be applied after LanguageTool returns.
- **Of the 66 measured false positives:**
  - about 40 are tokens that recur across Auctionet listings: trade compounds, currencies, mint marks, brand and model fragments.
  - about 17 are foreign-language or archaic text inside quotes or titles, which can recur too (German book titles, `blef`).
  - the rest are one-off model codes (`BXL 900A`, `SA-GX 530`).
- **The real typos are rare tokens** in the measured set (`kopparrstick`, `maginalien`, `pannp`, `stuvbid`), and several are near-edits of common tokens (`slitag` vs `slitage`, `mänster` vs `mönster`).
- **Current whitelist inputs:** 145 seed + 168 human-confirmed words. Two of the human words are confirmed misspellings and two more are unconfirmed (§5.4). Two rejected words are corpus-confirmed valid and three more are probably valid.
- **Corpus source:** the public API returns `title`, `description` and `condition` for any house (`/api/v2/items.json?company_id=…&per_page=200&page=…`, plus `is=ended` for history). Text comes HTML-escaped, with English boilerplate ("No remarks.", "Has resale rights.") that has to be normalised.

## 11. Addendum: Auctionet consensus dictionary v1 (2026-12-12)
A dictionary built from the public API (52 573 lots, 83 houses) now exists as `~/Downloads/auctionet-consensus-dictionary-v1.json`. **It is not used by the scanner yet.**

| Key | Content |
|---|---|
| `sv` | 20 743 words from 57 Swedish houses, each seen in ≥ 2 houses, as `[count, houses]` |
| `fx` | 8 376 words from 26 non-Swedish houses, each seen in ≥ 3 houses |
| `sas_local` | 1 359 words found in ≥ 2 Stadsauktion lots |

Measured against the §8 replay:
- The proposed rules remove about 28 of the named false-positive examples.
- All real typos still flag, with better suggestions than LanguageTool gives (`mänster→mönster`, `pannp→pannå`, `slitag→slitage`).
- Relaxing the capitalised-word guard would surface the hidden typos (`Kompostion`, `Totalvikt`, `Orammad`).
- Still flagged because the corpus is too small: `kastmynt`, `myntset`, `randskrift`, `rackeffekt`, `årsfågel`, `rutslipat`, `kroner`, `korona`, `rubles`, `blef`, `afförd`, `hoya`, `kardon`.

The proposed rules, the Cloudflare cron rebuild and the per-word ✕ logging are in the separate handoff note. The word-list corrections were applied on 2026-12-12 (§5.1, §5.4). The rules, the cron rebuild and the ✕ logging are not implemented.
