// modules/pubscan-icons.js — the Publiceringskontroll icon set.
// One drawn family: 16 px box, 1.5 px stroke, round caps and joins,
// currentColor. Decorative by default (aria-hidden); text carries meaning.

const svg = (body, extra = '') =>
  `<svg class="ext-pk-icon${extra}" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export const ICON = {
  gem: svg('<path d="M4.5 2.5h7l2.5 3.5-6 7.5-6-7.5z"/><path d="M2 6h12M6.5 2.5 5.5 6 8 13.5 10.5 6l-1-3.5"/>'),
  key: svg('<circle cx="5" cy="10.5" r="2.5"/><path d="m6.8 8.7 6.2-6.2M11 4.5l1.5 1.5M9.5 6l1.2 1.2"/>'),
  camera: svg('<path d="M2 5.5h2.5l1.2-2h4.6l1.2 2H14v7.5H2z"/><circle cx="8" cy="9" r="2.4"/>'),
  scale: svg('<path d="M8 2.5v11M4.5 13.5h7M3 4.5h10M3 4.5 1.5 8.5h3zM13 4.5l-1.5 4h3z"/>'),
  text: svg('<path d="M3 3.5h10M3 6.5h10M3 9.5h6M3 12.5h8"/>'),
  spell: svg('<path d="M2.5 11.5 5 4.5l2.5 7M3.4 9h3.2"/><path d="m9 9.5 1.8 1.8L14 7.5"/>'),
  title: svg('<path d="M3 4h10M8 4v9"/>'),
  alert: svg('<circle cx="8" cy="8" r="6"/><path d="M8 4.8v3.6M8 10.9v.1"/>'),
  check: svg('<path d="m3 8.5 3.2 3L13 4.5"/>'),
  checkCircle: svg('<circle cx="8" cy="8" r="6"/><path d="m5.3 8.2 1.9 1.8 3.6-3.8"/>'),
  arrow: svg('<path d="M3 8h10M9 4l4 4-4 4"/>'),
  chevron: svg('<path d="m6 4 4 4-4 4"/>', ' ext-pk-icon--chevron'),
  chevronDown: svg('<path d="m4 6 4 4 4-4"/>'),
  refresh: svg('<path d="M13 3.5v3h-3"/><path d="M12.6 6.5A5 5 0 1 0 13 9.5"/>'),
  book: svg('<path d="M3 3h4a1.5 1.5 0 0 1 1 .4A1.5 1.5 0 0 1 9 3h4v9.5H9a1 1 0 0 0-1 1 1 1 0 0 0-1-1H3z"/><path d="M8 3.4v10"/>'),
  eyeOff: svg('<path d="M2.5 8S4.5 4 8 4s5.5 4 5.5 4-2 4-5.5 4-5.5-4-5.5-4z"/><circle cx="8" cy="8" r="1.8"/><path d="m2.5 2.5 11 11"/>'),
  undo: svg('<path d="M5 6.5H10a3 3 0 0 1 0 6H6"/><path d="M7 4 4.5 6.5 7 9"/>'),
  clock: svg('<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/>'),
  info: svg('<circle cx="8" cy="8" r="6"/><path d="M8 7.2v4M8 5v.1"/>'),
};

export const KIND_ICON = {
  images: ICON.camera,
  jewellery: ICON.scale,
  description: ICON.text,
  condition: ICON.text,
  title: ICON.title,
  spelling: ICON.spell,
  scan: ICON.alert,
  keywords: ICON.key,
};
