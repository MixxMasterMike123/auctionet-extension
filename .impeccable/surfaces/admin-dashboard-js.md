---
version: 1
slug: "admin-dashboard-js"
primary_target: "admin-dashboard.js"
related_targets: ["modules/pubscan-card.js","styles/components/admin-dashboard.css"]
---

# Publiceringskontroll card (Admin Dashboard, /admin/sas)

- **Scope:** the Publiceringskontroll card injected into Auctionet's admin dashboard: header, tabs, item rows, word cards, menus, empty/loading/error states. Scan engine and dictionary are specified elsewhere (docs/consensus-dictionary/BUILD-SPEC.md).
- **Mode:** Operate.
- **Audience and job:** a few non-technical reviewers glancing at the publication queue between other tasks; they fix a few items at a time on Auctionet's edit page.
- **Inputs:** PUBLICERINGSKONTROLL-UI-REDESIGN-SPEC.md (2026-12-12) plus confirmed decisions: Kontrollera words are info (never block "Klar") and only trusted reviewers may approve them; published-with-errors becomes its own tab; only team totals are shown, never per-person numbers; no gamey celebration, must sit naturally in Auctionet's admin, every row scannable in a second, no hover-only actions.
- **Constraints:** vanilla JS content script + ES module, `--aet-*` tokens, shares the host page's DOM and styles, Swedish UI, no login (names come from Auctionet's header).
- **Open decisions:** none.

## Direction contract

**THESIS:** A publish-readiness worklist. One row per item, ordered by value × severity, where every control either fixes the listing or teaches the system correctly. It refuses the category default of error-type accordions that repeat the same item in four groups and paint everything red.

**OWN-WORLD:** Inherits the extension's world inside Auctionet's admin: white card, `--aet-border` hairlines, the host's system sans, blue `--aet-blue` for the one primary action per row, red and amber only on badges whose meaning they carry, info in `--aet-text-muted`. One authored inline-SVG icon set (16 px, 1.5 px stroke, round caps) replaces all emoji. Tabular numerals for every count and price.

**STORY:** The reviewer sees "Klart att publicera 34 / 62" and the most valuable problem at the top. They press "Öppna och rätta", fix it on Auctionet's edit page with the word already highlighted, return, and watch the row fold away as the readiness bar advances. Words are only ever taught through an explicit "Ordet är rätt".

**FIRST VIEWPORT:** Card header with title and scan meta on the left; the readiness meter (label, count, bar) and the team's weekly fixes on the right; Ordlista and Kör nu as quiet secondary buttons. Below it, a tab row with distinct-item counts, then the first four to five item rows. Each row: value, title, keyword hint, and a right-aligned, always-visible "Öppna och rätta" button; issue badges beneath.

**FORM:** Item-centric worklist with filter tabs. seed: none (pinned) "One row per item, sorted by value times severity. The current error groups become tabs (To fix, High value, Spelling, Images, Done, Ignored), and the tab counts are distinct items." Amended 2026-12-12 by Micke after the live run: Att åtgärda holds text problems only (published-with-errors first, then red spelling, gold without weight, short description from 3 000 kr); Images becomes the Fotokö (photographer's list by value, never blocks Klar); Klar = text ready; Ignorera sits on the first line next to the row's blue action. Amended again the same day: what stops Klar follows a shared rule level 1–5 (Worker /config); rules not active yet are a collapsed "ⓘ N tips", never a coloured badge, never on Klar rows; Högvärde and Ignorerade show only when non-empty. Amended a third time: tabs are Att åtgärda · Fotokö · Klara (+ Ignorerade when non-empty), always opening on Att åtgärda; Att åtgärda holds "Måste rättas" then a collapsed "Ord att kontrollera" section (auto-open at ≥ 3 000 kr); tab count is red items plus a quiet "· N att kontrollera".

**FINISH:** "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
