# Publiceringskontroll: UI/UX redesign spec (Phase 1 UI)

**For:** Claude Code · **Date:** 2026-12-12
**Read with:** `PUBLICERINGSKONTROLL-MANUAL.md` (current behaviour), `consensus-dictionary-BUILD-SPEC.md` (dictionary and two-tier spelling)
**Scope:** the Admin Dashboard card and the result model behind it. The scan engine and dictionary are covered by the other specs. This spec only changes how results are **classified, shown and acted on**.

---

## 0. Why

The card is in use, but in a way that gives nothing back. Observed on 2026-12-12 (62 items in the queue):

| Problem | Evidence | Consequence |
|---|---|---|
| **The ✓ chip teaches the wrong thing** | The chip reads `double → doublé ✓`, but its tooltip says *"Rätt ord — lägg till i ordlistan"* | Staff read ✓ as "accept the fix" and instead whitelist the misspelling. The dictionary gets poisoned. |
| **Items repeat across groups** | The 22 000 kr bracelet appears in Högvärde, 2 bilder, Stavfel and Kort beskrivning. The groups add up to about 132 rows for 54 items. | The size of the job is unreadable, and the same item gets handled several times. |
| **Everything is red** | 53 of 62 items are critical (`≤ 2 bilder` and short descriptions fire on about 50 % of good listings, manual §8) | Alarm fatigue: nothing reads as urgent. |
| **Grouped by error type, not value** | An 800 kr silver bracelet ranks the same as a 22 000 kr gold bracelet | Time goes to the wrong items. |
| **✕ ignores the item and teaches nothing** | 858 ignored items. Today's `14k → 4k` was dismissed at item level and will come back | Learning happens only through Micke (189 of 202 ✓) |
| **No finish line and no reward** | There's only a count of errors; nothing shows "done" | The tool feels like criticism, so people avoid it. |

**Goal:** staff open the card and see **one short, ordered worklist**. Fixing an item visibly moves a progress bar, and every click either fixes the listing or teaches the system something correct.

---

## 1. Information architecture

### 1.1 One row per item, always
- The list is **item-centric**. Each item appears **exactly once** in any view.
- All of an item's issues show **inside its row** as badges, with the most severe first.
- The current issue-type accordions (`2 bilder`, `1 bild`, `Stavfel`, `Kort beskrivning`, `Högvärde`) are **removed** and replaced by filter tabs (§1.3).

### 1.2 Sort order (default)
```
priority = severity_weight × value_weight
severity_weight: block = 100, fix = 10, info = 1   (use the item's worst issue)
value_weight:    max(estimate, 500) / 1000        (missing estimate → 0.5)
```
Sort by `priority` descending, then by estimate descending. Items with no issues are not in the worklist; they sit under the **Klara** tab (done).

### 1.3 Tabs (filters, not copies)
`Att åtgärda (N)` · `💎 Högvärde (N)` · `Stavning (N)` · `Bilder (N)` · `Klara (N)` · `Ignorerade (N)`

- **Att åtgärda** (default): items with at least one 🔴 or 🟡 issue.
- **💎 Högvärde:** estimate ≥ 3 000 SEK with any 🔴 or 🟡 issue.
- **Stavning / Bilder:** items that have at least one issue of that kind (the row still shows all its issues).
- **Klara:** items with no 🔴 or 🟡 issues. These can still show ⚪ info, collapsed.
- Tab counts are **distinct items**.

### 1.4 Header
```
Publiceringskontroll                       Klart att publicera: 34 / 62  ▓▓▓▓▓▓░░░
Senast skannad 09:47 · 62 föremål          Denna vecka: 47 fel rättade före publicering
                                                              [Ordlista] [Kör nu ↻]
```
- **Progress bar:** `Klara / total in the queue`. It's the main motivator and must update live after a recheck (§4.3).
- **Weekly counter:** issues resolved before publishing, counted from `pub_fix_events` (§5). It is positive feedback, not a list of faults.
- **Remove** the header stats `🔑 N utan sökord` and `💎 N högvärde med fel`. Their tabs replace them.

---

## 2. Severity model (replaces rules 2, 7 and 13 as they stand)

| Level | Visual | Meaning | Counts as "not done" |
|---|---|---|---|
| 🔴 **Block** | red badge | Should not be published as it is | yes |
| 🟡 **Fix** | amber badge | Should be improved before publishing | yes |
| ⚪ **Info** | grey text, collapsed | Nice to have | **no** |

### 2.1 Rules

**Images**: use the item's estimate (`_estimateMap`) and category:

| Condition | Level | Badge text |
|---|---|---|
| Estimate ≥ 3 000 and images < 6 | 🔴 | `N bilder — minst 6 för föremål ≥ 3 000 kr` |
| Estimate 1 000–2 999 and images < 4 | 🟡 | `N bilder — minst 4 rekommenderas` |
| Estimate < 1 000 and images < 2 | 🟡 | `1 bild` |
| Estimate < 1 000 and images = 2 | ⚪ | (nothing shown) |
| Lot of `N st.` (regex `\b(\d+)\s*st\.?` in the title) with images < N + 1 | 🔴 | `N föremål men bara M bilder` |
| Category is coins/stamps with 2 images (front + back) | ⚪ | (nothing shown) |

**Jewellery and gold** (title or category matches gold `\b(8|9|14|18|20|21|22|23|24)\s*k\b|\bguld\b|\b(585|750)\b`) — since 2026-12-13 not when the title says plated or gilded (`förgyll`, `pläter`, `doublé`, `gold filled`, `GP`/`GF`, `vermeil`), and not when the gold is only the clasp (`lås av/i …`); watches never):

| Condition | Level | Badge text |
|---|---|---|
| Gold with no weight (`\d+([,.]\d+)?\s*(g|gram)\b` missing from description and condition) | 🔴 | `Vikt saknas (guld)` |
| Description mentions a stamp (`stämpl|stpl|märkt`) and images < 4 | 🟡 | `Stämpel nämns — fotografera den` |

**Description**:

| Condition | Level |
|---|---|
| Estimate ≥ 3 000 and description < 40 characters | 🟡 `Kort beskrivning` |
| Estimate < 3 000 and description < 40 characters | ⚪ (house norm: `Höjd 25 cm.` is fine) |
| Description empty | 🟡 |

**Spelling** (two tiers from the dictionary spec):

| Tier | Level | Display |
|---|---|---|
| `Stavfel`: confident (distance 1, candidate ≥ 50×, ≥ 20× ratio, or a `typo_neighbours` hit) | 🔴 | Inline word card with the suggestion (§3.2) |
| `Kontrollera`: unknown word, no confident fix | 🟡, **collapsed** to a one-line summary `2 ord att kontrollera ▸`; **expanded by default when estimate ≥ 3 000** | Inline word card without the "Använd" button |

**Condition**: keep today's rules 8–12, but make **all of them ⚪**, except an empty condition, which is 🟡.

**Keywords**: missing keywords are ⚪ (shown as a small `🔑` icon on the row, no badge).

**Artist in title** (rule 5): stays 🔴. It never fires today, but it's cheap to keep.

### 2.2 Expected effect (sanity check on today's queue)
Today 53 of 62 items are 🔴. With these rules, about **15–20** should be 🔴, mostly gold jewellery at ≥ 3 000 kr with 1–2 images and no weight. If Phase 1 produces more than 30 🔴 on a normal day, the thresholds are wrong. Log the counts per rule and report back.

---

## 3. Row design

### 3.1 Layout
```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 💎 22 000 kr   ARMBAND, 18k guld, treradigt bismarcklänk …   🔑   [Öppna och rätta →] │
│   🔴 2 bilder — minst 6 för föremål ≥ 3 000 kr    🔴 Vikt saknas (guld)              │
│   ⚪ 1 info ▸                                                       [Ignorera ▾]   │
└──────────────────────────────────────────────────────────────────────────────┘
```
- Line 1: value (💎 if ≥ 3 000), the title (truncated, full title on hover), a `🔑` icon if keywords are missing, and the primary button **Öppna och rätta →**.
- Line 2: issue badges, 🔴 before 🟡.
- Line 3: a collapsed info count, plus the ignore menu (§3.4).
- Spelling issues render as **word cards** under line 2 (§3.2).

### 3.2 Spelling word card (replaces the chip)
```
🔴 Stavning: "ARMBANDSUR, **double**, Le Mania med ARMBAND …"
     [Använd "doublé"]   [Ordet är rätt]   [Hoppa över]
```
- **Show the context:** about 40 characters on each side of the word, with the word in **bold**. Truncate on word boundaries.
- **[Använd "X"]** (only for the 🔴 tier): opens the edit page with the word highlighted (§4.1). It **does not** add anything to any list. It records a `fix` event (§5) with `suggested = X`.
- **[Ordet är rätt]**: the first time any user marks a given word, show a confirmation:
  > *Lägg till "double" i ordlistan för alla? Den flaggas då aldrig igen.* `[Ja, ordet är rätt]` `[Avbryt]`

  On confirm, POST the word to the feedback endpoint as `confirm`. Later users who mark the same word see no dialog.
- **[Hoppa över]**: hides the card for this user in this item for this scan. It records `skip`, which **does not** teach the dictionary.
- **Remove the old ✓ chip completely.** Its single button carried two meanings.
- **Curated-dictionary hits** ("Känd felstavning") use the same card and **can be dismissed** via [Ordet är rätt] (manual §9.4).

### 3.3 Images badge
Make the badge clickable. It opens a small popover with a checklist for that type of item:
- jewellery: front, back or clasp, stamp close-up, stones close-up, worn or with a scale reference
- furniture: front, side, back, detail, damage, marks
- art: whole work, signature, back, frame detail

This is guidance only; no state is stored.

### 3.4 Ignore menu (replaces item-level ✕)
`[Ignorera ▾]` opens:
- **Ignorera föremålet** (as today): hides it for everyone, logs `ignore_item`.
- **Ignorera föremålet och godkänn flaggade ord**: hides it **and** sends every flagged word in the item as `confirm`, through the same first-time confirmation dialog (one dialog that lists all the words).
- **Ignorera bara bildvarningen**: suppresses only the image issue for this item (stored per item).

The existing `Visa ignorerade` list moves into the **Ignorerade** tab, with its restore (↩) action.

---

## 4. Behaviour

### 4.1 Open and fix → recheck on return
- **[Öppna och rätta →]** opens the edit page in the same tab, with `?pubfix={itemId}&hl={word}` appended. The content script highlights the `hl` word(s) in the title, description and condition fields (yellow background and scroll into view).
- **On save** (the edit form submit) or **when the tab regains focus on the dashboard**, the dashboard re-scans **only that item** (Phase 2 deep scan plus spelling) and updates its row in place.
- **If the item now has no 🔴 or 🟡 issues:** animate it out of the worklist (a short fade), increment the progress bar and add a `resolved` event.

### 4.2 Live updates without a full rescan
- Dictionary confirmations apply **immediately** to every row on screen (the same word disappears in other items too). This already happens at render time for the whitelist (manual §4.8); keep that.

### 4.3 Progress
- `Klara / total` is computed from the current scan results plus recheck updates.
- **Celebrate when the queue is clean:** if it reaches 100 % with no 🔴 or 🟡 issues, show *"Allt klart att publicera ✓"*.

### 4.4 Empty and error states
- **Scan running:** a skeleton list with the progress text from `publicationScanProgress`.
- **Scan failed:** show which item(s) failed with "Kunde inte skannas", plus a retry button. **Never show a failed spellcheck as "0 fel"** (manual §9.3).

---

## 5. Events and data (new)

### 5.1 Local result model
Change `publicationScanResults` from `{critical, warnings, passed}` to item-centric:
```json
{
  "scannedAt": "...",
  "items": {
    "5614335": {
      "title": "...", "estimate": 22000, "imageCount": 2, "category": "Smycken",
      "hasKeywords": false, "editUrl": "...",
      "issues": [
        {"id": "img_min", "level": "block", "text": "2 bilder — minst 6 …"},
        {"id": "gold_weight", "level": "block", "text": "Vikt saknas (guld)"},
        {"id": "spell", "level": "block", "word": "double", "suggestion": "doublé",
         "tier": "stavfel", "context": "ARMBANDSUR, double, Le Mania …"}
      ],
      "status": "todo" | "done" | "ignored"
    }
  }
}
```
Keep writing the old keys for one release if anything else reads them.

### 5.2 Worker: `POST /pub/events` (behind the Worker token)
```json
{"item_id": 5614335, "event": "fix|confirm|skip|ignore_item|ignore_images|resolved",
 "word": "double", "suggested": "doublé", "rule_id": "spell", "estimate": 22000,
 "user": "Markus", "at": "2026-12-12T10:15:00Z"}
```
- `confirm` events also feed `dict_feedback` (dictionary spec §4b).
- **User name:** the popup gets a one-time "Ditt namn" field (stored in `chrome.storage.local.pubUserName`), sent with every event. No login.

### 5.3 D1 table
```sql
CREATE TABLE pub_fix_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER, event TEXT, rule_id TEXT, word TEXT, suggested TEXT,
  estimate INTEGER, user TEXT, at TEXT
);
```

---

## 6. Metrics (show in "Datainsikter" or a small footer)
- **Ready to publish at publish time:** the share of items in each day's queue that were `done` before they left the queue.
- **Errors fixed this week**, total and per person (positive framing; never show "errors made per person").
- **False-alarm rate per rule:** `skip + confirm` ÷ issues shown, per `rule_id` and spelling tier. If a rule exceeds 30 %, flag it for tuning.
- **💎 High-value items published with 🔴 issues:** this is the one number to drive towards zero.

---

## 7. Copy (Swedish UI strings)

| Key | Text |
|---|---|
| tab.todo | Att åtgärda |
| tab.highvalue | 💎 Högvärde |
| tab.spelling | Stavning |
| tab.images | Bilder |
| tab.done | Klara |
| tab.ignored | Ignorerade |
| btn.open | Öppna och rätta → |
| btn.use | Använd "{x}" |
| btn.correct | Ordet är rätt |
| btn.skip | Hoppa över |
| dlg.confirm | Lägg till "{w}" i ordlistan för alla? Den flaggas då aldrig igen. |
| progress | Klart att publicera: {done} / {total} |
| weekly | Denna vecka: {n} fel rättade före publicering |
| clean | Allt klart att publicera ✓ |
| kontrollera.collapsed | {n} ord att kontrollera ▸ |

---

## 8. Acceptance criteria
1. Every item appears **once** per tab, and tab counts equal distinct items.
2. On the 2026-12-12 queue (62 items), 🔴 items number **≤ 25**, and every gold item ≥ 3 000 kr with ≤ 2 images or no weight is 🔴.
3. Clicking a word card never whitelists anything without the explicit **[Ordet är rätt]** button. The first confirmation of a new word shows the dialog.
4. `[Använd "X"]` opens the edit page with the word highlighted, and after saving, the item rechecks and leaves the worklist if it's clean.
5. The progress bar and the weekly counter update without a full rescan.
6. A failed spellcheck shows as an error, never as clean.
7. Item-level ignore offers the three options, and "ignore + approve words" sends `confirm` events for the item's words.
8. Every action in §3 writes a `pub_fix_events` row with the user name.

## 9. Out of scope (later)
- Bulk actions across items.
- Assigning items to named people.
- Writing fixes directly to Auctionet from the dashboard (the admin edit page remains the only place where edits are saved).

---

## 10. As built (2026-12-12)

The spec above is kept as written. Where the shipped build differs, this section wins.

**Where the code is:**
- `modules/pubscan-rules.js` holds the rules. It is pure and has no DOM, so the scanner, the card and the preview all share it.
- `modules/pubscan-card.js` is the card. `admin-dashboard.js` only places it on the page and feeds it scan results.
- `modules/pubfix-assist.js` is the helper bar on the edit page.
- `modules/pubscan-icons.js` holds the icons.
- Worker routes: `/pub/events`, `/pub/summary` and `/pub/suppress`, with tables from `workers/spellcheck/schema-pub.sql`. Deployed 2026-12-12.
- The preview, with synthetic data, is in `docs/pubscan-preview/`.

**Deliberate differences from the spec, and why:**

| Spec | Built | Why |
|---|---|---|
| A lot with fewer images than pieces always blocks (§2.2) | Scaled by value: from 3 000 kr it blocks below N+1 images; at 1 000–2 999 kr it is a fix below N; under 1 000 kr it is info | The always-block rule put 31 cheap matching sets in red on the fixture |
| Grey "Kontrollera" words in the worklist | Info level: they never stop an item from being "Klar". Only machines set as trusted reviewer may approve them | Micke's decision: grey words are training material, and too many of them are false (36–53%) |
| Staff name chosen in the popup | The name is read from Auctionet's own header (`.site-header__employee-name`) | No setup step and no name to mistype |
| Emoji (🔴 💎 🔑 …) | Drawn SVG icons plus text labels | The meaning stays in the words, and the look matches Auctionet's admin |
| A dialog for the first confirmation of a new word | Confirmation inside the word card | No modal over the worklist, and focus stays in place |
| `[Använd "X"]` on every word card | The row's blue "Öppna och rätta" opens the first red word. That word card shows "Förslag: ”X”" as text. Other words get "Öppna och rätta ”word”". The helper bar on the edit page swaps the word with one click and offers Ångra | After the Fable finish review: two buttons went to the same place, and "Använd" promised a change that the dashboard cannot make (§9) |
| "Hoppa över" | "Inte nu". The word stays listed on one line with a "Visa" button, and the item is **not** counted as ready | After the Fable finish review: skipping must never make an item look ready to publish while it still has a known misspelling |
| Dialog text "Den flaggas då aldrig igen." | "Då varnar vi inte för det igen." | Plainer words for non-technical readers |
| Per-rule false-alarm table for everyone | Only on trusted-reviewer machines. Everyone sees "Denna vecka: N fel rättade" | Tuning data is for the people who train the list. Totals are for the team only, never per person (Micke's decision) |
| A key icon for missing keywords | A neutral grey badge, "Sökord saknas" | Visible text instead of a hover-only title. Grey, not amber, because it never blocks "Klar" |
| Ordlista version shown in the header | Removed | Maintainer detail, noise for the team |
| Published items with errors in a section | A separate tab, "Publicerade med fel", shown only when there is something in it | Micke's decision |

**Changed after the first live run (2026-12-12).** On the live queue, 48 of 55 items had a photo warning and only 2 had spelling errors. The list read as noise, and the progress bar stood at 6 / 55.

| Before | Now |
|---|---|
| One list for every problem | **Att åtgärda** holds text problems only, in this order: published items with errors (live on Auctionet now), red spelling, gold without weight, other red text, short description from 3 000 kr, then the rest. Within each group, highest value first |
| A separate "Publicerade med fel" tab | Those items come first in Att åtgärda. The tab is gone |
| A "Bilder" tab of faults | **Fotokö**: the photographer's list. Red first, then by value. Its rows show only photo tasks, with "Öppna föremålet". Its menu offers "Ta bort från fotokön" or "Ignorera föremålet" |
| "Klar" needed photos too | **"Klar" means the text is ready.** The bar on the live queue goes from about 6 / 55 to about 50 / 55 |
| The full photo rule from day one | Phased in with `PHOTO_PHASE` in `modules/pubscan-rules.js`. Phase 1, now: red from 10 000 kr with ≤ 3 photos. Phase 2: from 3 000 kr with ≤ 3. Phase 3: the full rule. Everything else that falls short is amber in the Fotokö. No photos at all is always red. Move a step only once the Fotokö is under control |
| "Ignorera" on its own line | On the first line, next to the blue button. "Tips" sits on the badge line |

`stamp_photo` ("Stämpeln nämns – fotografera den") moved to the photo queue (kind `images`), and it is never made red by the phase rule.

A live-shaped simulation of 55 items (2 spelling errors, 1 gold item without weight, 2 short descriptions at ≥ 3 000 kr, 48 items with 2–3 photos) gives:
- Klart att publicera: 50 / 55.
- Att åtgärda: 5.
- Fotokö: 35, of which 6 are red: the gold pieces from 10 000 kr.

**Rule levels (same day, replacing the photo phases above).** Start with what nobody can argue with, then raise the bar step by step. That gives a plan to present to the valuers, instead of a tool that suddenly demands more of them.
- The scan records every rule at the full house standard. `levelIssues()` in `modules/pubscan-rules.js` decides what counts **now**, from one shared setting: `ruleLevel` 1–5 in the Worker (`GET /config`, set with `POST /config` and the admin token; see the Worker README). Every machine follows it at once, with no release and no rescan. `PHOTO_PHASE` is gone.

| Level | Stops "Klar" | Quiet tips only | Move on when |
|---|---|---|---|
| 1 | Red spelling errors · published with errors | Everything else: short description, weight, keywords, artist in title, photos (in the Fotokö) | 3–4 weeks with the list cleared daily, and spelling false alarms below 20 % |
| 2 | + gold without weight | Short description, stamp photo | The valuers agree the weight rule |
| 3 | + short description from 10 000 kr | Short description 3 000–9 999 kr | A written description standard is agreed |
| 4 | + 3 photos or fewer from 10 000 kr | The rest of the Fotokö | The photo routine and capacity are in place |
| 5 | The thresholds drop to 3 000 kr | | The earlier levels run without friction |

- **Always enforced:** "Spelling could not be checked" (a failed check must never look clean) and a scan error. An empty description follows the short-description switch (it is the shortest description there is), and no photos at all counts as "3 or fewer" for the photo switch (changed after the Fable review). Artist in title and the other empty fields are not part of any level yet. They show as tips and are measured, and can be slotted into a level later.
- **Rules that are not active yet** show as one collapsed "ⓘ N tips" on the row. They are never a coloured badge and never appear on "Klar" rows. "Sökord saknas" is now one of those tips.
- **The Fotokö** still lists every photo shortfall, coloured by urgency: red from the level's value bar (10 000 kr, or 3 000 kr at level 5) with 3 photos or fewer, or no photos at all. Its note says whether photos stop "Klar" yet (from level 4).
- **Tabs:** Högvärde and Ignorerade only show when they have items.
- **Measurement:** each queue item is reported once (`POST /pub/seen`) with the rules it would trigger at the full standard, plus the groups gold, 3 000–9 999 kr and from 10 000 kr. Trusted reviewers see "Regelnivå och statistik", for example "Guld utan vikt: 14 av 61 guldföremål (23 %)", next to the level each rule belongs to.
- **Simulation:** 60 items shaped like the live queue (1 spelling error, 2 gold items without weight, 2 short descriptions, 48 with 2–3 photos):

| Level | Klart att publicera | Att åtgärda |
|---|---|---|
| 1 | 59 / 60 | 1 item |
| 2 | 57 / 60 | 3 |
| 3 | 57 / 60 | 3 |
| 4 | 53 / 60 | 7 |

**Three tabs (same day).** A tab that holds part of the main list is a tab nobody opens. The grey words in "Stavning" were never seen anywhere else.
- **Tabs:** Att åtgärda · Fotokö · Klara, plus Ignorerade when it has items. Stavning and Högvärde are gone.
- **The card always opens on Att åtgärda.** The last tab is not remembered.
- **Att åtgärda has two sections.**
  - **Måste rättas:** what stops "Klar" at the current level. Published items with errors come first. When nothing is red, the finish line "Allt klart att publicera" shows here instead.
  - **Ord att kontrollera:** "Klar" items with grey words. It is collapsed, with its count on the heading, and opens by itself when an item is ≥ 3 000 kr. Its counts never touch the progress bar. Grey words on items that are not "Klar" stay inside their own row.
- **The tab count is red items only**, followed by a quiet "· N att kontrollera".
- Published items with errors stay at the top of Måste rättas rather than in a tab of their own, so the one starting place shows the most urgent thing.
- The Högvärde KPI tile now opens Att åtgärda.

**Rule switches (same day).** The levels were a fixed order (1 → 5). If the photo routine is ready before the description standard, the house needs photos on without descriptions.
- Each rule has its own switch in `GET /config` → `rules`: `gold_weight`, `desc_short`, `photos` and `split_compound`. Each is `false` (off) or a number of kr to switch on from (0 = every item). The levels are presets over the first three. When the switches match no level, the panel says "Egna regler". The Worker README has the commands.
- The Fotokö turns red from the photo switch's threshold once it is on, and from 10 000 kr otherwise.
- In the statistics, false-alarm shares are judged on a "Totalt" row over the weeks shown. Below 30 decisions it says "för lite data" and is never red. The weekly cells are plain numbers.

**Särskrivning (same day).** "ARMBAND, 18k vit guld" passed, because "vit" and "guld" are both known words.
- A pair step runs before the single-word check (`checkPairs` in `modules/consensus-spellcheck.js`). Two neighbouring words with only spaces between them are joined. If the pair is on the curated list (`COMPOUNDS` v2: vit/gul/röd/rosé guld, sterling silver, ny silver, berg kristall, sötvattens pärla, pärle mor, valnöts/mahogny fanér; from the generic log on 2026-12-13: kaffe koppar, total vikt, total längd), it is a red "Särskrivning" with a one-click fix that keeps the first word's case.
- A missing hyphen in "vit och rödguld" (any of vit/gul/röd/rosé) is a red "Bindestreck saknas" → "vit- och rödguld". "vit och röd guld" gets one fix: "vit- och rödguld".
- A generic rule logs, and never shows, any pair whose joined word is in at least 20 Swedish houses (`pub_pair_seen`). The most common pairs are listed in the statistics panel, to review after 2–3 weeks.
- "Ordet är rätt" on a pair whitelists the pair, never its words. The edit page's own inline spellcheck runs the same pair step and follows the shared switch (cached `pubScanRules`).
- "Ordet är rätt" now puts focus on Avbryt, for every red word.
- **Replay:**
  - The 600-lot fixture: 6 hits, all "Sterling silver" in Swedish text, all real. The single-word results are unchanged.
  - Holdout plus Sundsvall's own lots (1 700): 28 hits, all real.
  - 1 394 Swedish lots from every house, picked by searching for each pair: 142 hits. One is debatable: an English product name inside a Swedish lot ("Sterling silver necklace/pendant").
  - Run `docs/consensus-dictionary/replay-compounds.mjs` and `test-compounds.mjs`.
- **Gold weight:** watches with a brand-led title ("OMEGA, … boett i 14k guld") or "SAVONETTUR" were taken for gold jewellery. They are watches now (movement and case words in the title).

**After the Fable review (same day).** Three read-only reviews (spellcheck engine, Worker, card UI) found nothing critical. Every important finding is fixed. The behaviour that changed:
- **"Resolved" events** are only logged when the spelling check itself succeeded. When the dictionary, the curated list or the checker changed between scans, they are not logged either: each item carries a spelling fingerprint. So the weekly "fel rättade" counts only real fixes.
- **Published items with errors** are rechecked when the cataloguer comes back from the edit page, and after "Kör nu". Before, only the 20-minute alarm did it.
- **Pending rechecks** are a list (several tabs, middle-click), and an entry is cleared only when its recheck succeeds.
- **"Ordet är rätt"** hides a word only after the Worker saves it. A failed save says "Kunde inte spara – försök igen", and a word the shared list marks as wrong offers no "Ordet är rätt".
- **Ångra** on the edit page swaps back only the swapped word, and only if it is still there unchanged.
- **Focus** stays on the control you used through redraws and scan progress. The statistics panel stays open. Avbryt is the default in every confirmation.
- **Spellcheck:**
  - A curated typo in a short ALL-CAPS word ("BYRÄ") is caught.
  - An inch mark (`10"`) no longer hides the rest of the text as a quotation.
  - Decomposed accents match.
  - Curated abbreviations ending in a dot match.
  - LanguageTool rejections without a suggestion now reach the confirmer.
- **Crawl:** counts, "counted" marks and the crawl cursor are committed in one transaction. A failing house no longer blocks the crawl.

**Not verified offline:**
- Acceptance criteria 2 (red ≤ 25 on the live 62-item queue) and 4 (recheck after saving on Auctionet) need a real scan and a real edit. The scan result logs `ruleCounts`, so criterion 2 can be read from the console after the first run.
- On the 600-lot fixture: block 71, fix 143, info 222, clean 164. Every red item is ≥ 3 000 kr with fewer than 6 images.

**Publicerade med fel, checked by the Worker (same day).** The sticky list only knew the items this machine saw being published with red spelling. A Worker job now checks every live lot of the house from Auctionet's public API, at 06:30 and 12:30, with the same spelling chain. This replaces the "Three tabs" and "Published items … rather than in a tab of their own" lines above.
- **Tab:** Att åtgärda · Fotokö · Klara · **Publicerade med fel**, plus Ignorerade when it has items. The new tab always shows, so "Kontrollera publicerade nu" can always be reached. Its count is red while it holds anything. It shows "–", never "0", until the latest run has gone through and checked every lot.
- **Rows:** the Worker's rows (`GET /published-scan/results`) merged with the sticky published rows, one per item.
  - The sticky entry's issues win: they come from the admin edit page and are rechecked on return. The Worker adds `ends_at`, `published_at`, `bid_count` and `url`.
  - A Worker-only row has no admin link of its own: the public API gives neither seller nor contract, and `/admin/sas/items/<id>` does not exist. The card looks the lot number up in the admin search (as Räddningslistan did) and keeps the item link the results point to (`pubScanAdminPaths`, kept while the lot is live). Its title opens the admin item page and its buttons open the edit page. A click before the lookup finishes looks it up then; if the lot is not found, the admin search for its number opens. Rows never link to the public listing.
  - Sorted by the soonest end, then by value. A lot that has ended meanwhile, and an ignored item, are not shown.
  - Each row is the usual row, with the red word cards, plus one line: "Publicerad 11 dec · slutar om 2 d 4 h · 3 bud" ("i dag" for today, "inga bud" for none). The end time is amber within 24 h.
- **Priority:** a published row that ends within 24 h, or is worth ≥ 3 000 kr, also comes first in Att åtgärda's "Måste rättas". The rest are only in the new tab. A sticky row without an end time qualifies by value only.
  - Those urgent rows count in the Att åtgärda tab, in "Måste rättas" and in the red nav count. Published rows stay out of the readiness bar.
  - When the queue is clear but the new tab is not, the finish line adds: "2 publicerade föremål har fel – de finns under ”Publicerade med fel”."
- **Above the list:** "Kontrollera publicerade nu" (`POST /published-scan/run`, busy as "Kontrollerar publicerade…", then the results reload) and a status line.
  - "Senast kontrollerad i dag 12:31 · 601 föremål". It adds "· N kunde inte kontrolleras" when the run could not check every lot.
  - "Senaste kontrollen misslyckades … – visar resultatet från …", or "Inte kontrollerat än."
  - A failed fetch shows the last good result kept in `pubScanLiveResults`, behind "Kunde inte hämta det senaste resultatet."
  - 409, 429 and an unreported 502 get one plain line under the status.
  - With rows, a quiet note: "En stavningsrättelse är ingen väsentlig ändring – den behöver normalt inte skickas till budgivarna."
  - Only after a successful run that checked every lot: "Inga fel hittades bland de publicerade föremålen".
- **Recheck on return:** a Worker row also gets `POST /published-scan/run { item_id }` (in parallel with the local recheck), then the results reload. The row leaves when the Worker no longer finds the error. The Worker takes one single-lot recheck per 5 s, so when several lots were fixed in a row, a 429 (or a 409 while another run is going) is tried again twice, 6 s apart.
  - When the local sticky recheck says "fixed" but the Worker still lists the row (the public API can lag), the row is hidden for the session. `sessionStorage.extPubscanLiveFixed` maps item → fixedAt. The row only comes back if a later check (a newer `last_seen`) still finds the error.
- **Edit page:** links from a published row carry `live=1`. The helper bar then shows the same note as a quiet second line. `live` is stripped with the other params. The note is styled with CSSOM in `pubfix-assist.js`.
- **Mondays:** when `weekend` is set (within 36 h of its end) and something was found, the header shows: "Helgen: 3 publicerade föremål med fel hittades (1 redan rättat)." It reads "(inget rättat än)" at 0 and "(alla rättade)" when all are fixed.
- **Statistics (trusted reviewers):**
  - A first row "Publicerade med fel, senaste 7 dagar": "N föremål (X rättade)", Aktiv.
  - A weekly column "Publicerade med fel": "found / fixed rättade", matched on the week id, with a total.
  - A fix counts only when a later scan no longer finds the error (the Worker's rule).
- **Timeouts:** `spellcheckFetch` gives `/published-scan/run` 300 s. A tab left open reloads the results on return after 10 minutes.
- **Preview:** `?tab=published` with `?live=fail|never|empty|fetchfail`, `?day=monday` and `?state=liverun`. `?state=return` now also folds a sticky row the Worker still lists and a Worker-only row.
