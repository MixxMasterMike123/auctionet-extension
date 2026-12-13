// modules/inline-brand-validator.js - Inline Brand Spell Checking with Tooltips
// Real-time brand validation with in-field highlighting and correction tooltips

import { SwedishSpellChecker } from './swedish-spellchecker.js';
import { escapeHTML } from './core/html-escape.js';
import { getSharedWhitelist, reportIgnoredWord } from './spellcheck-whitelist.js';
import { matchCase, levelIssues, RED_SPELLING, PAIR_RULES, inSearchWord } from './pubscan-rules.js';
import { quotedRanges } from './consensus-spellcheck.js';

const SAFE_WORDS = SwedishSpellChecker.getSafeWordsSet();
// The edit page's estimate (kr), or null when none is entered yet.
function editPageEstimate() {
  const el = document.querySelector('#item_current_auction_attributes_estimate');
  const n = parseFloat(String(el?.value ?? '').replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}
// The ignore/whitelist key of an issue: a pair's collapsed lowercase form
// ("vit guld"), whatever spaces it was written with; otherwise the word.
const ignoreKeyOf = issue => issue.ignoreKey || (issue.originalBrand || '').toLowerCase();
// The words as written in the field: the check collapses runs of spaces, so a
// pair reported as "vit guld" may stand as "vit  guld" (never across a line).
function exactText(text, found) {
  const words = String(found || '').trim().split(/\s+/).filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const m = words.length ? new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[ \\t\\u00a0]+')}(?![\\p{L}\\p{N}])`, 'iu').exec(text) : null;
  return m ? m[0] : String(found || '');
}

export class InlineBrandValidator {
  constructor(brandValidationManager = null) {
    this.brandValidationManager = brandValidationManager;
    this.activeTooltip = null;
    this.monitoredFields = new Map();
    this.debounceTimeout = null;
    this.ignoredTerms = new Set(); // Session-based ignore list
    this.artistCache = new Map();      // artistName → {result, timestamp}
    this.cacheTTL = 30 * 60 * 1000;   // 30 minutes
  }

  // Set brand validation manager
  setBrandValidationManager(brandValidationManager) {
    this.brandValidationManager = brandValidationManager;
  }

  // Start monitoring fields for brand misspellings
  startMonitoring() {

    const fieldsToMonitor = [
      { selector: '#item_title_sv', type: 'title' },
      { selector: '#item_title', type: 'title' },
      { selector: 'input[name*="title"]', type: 'title' },
      { selector: '#item_description_sv', type: 'description' },
      { selector: 'textarea[name*="description"]', type: 'description' },
      { selector: '#item_condition_sv', type: 'condition' },
      { selector: 'textarea[name*="condition"]', type: 'condition' },
      { selector: '#item_artist_name_sv', type: 'artist' },
      { selector: 'input[name*="artist"]', type: 'artist' }
    ];

    fieldsToMonitor.forEach(({ selector, type }) => {
      const field = document.querySelector(selector);
      if (field) {

        this.attachToField(field, type);
      }
    });

    // Add styles for highlighting and tooltips
    this.addInlineStyles();
    
  }

  // Attach validation to a specific field
  attachToField(field, type) {
    if (this.monitoredFields.has(field)) {

      return;
    }

    // Store field info
    this.monitoredFields.set(field, { type, originalField: field });

    // Each field gets its own debounce timer so they don't cancel each other
    let fieldDebounce = null;
    const validateHandler = () => {
      clearTimeout(fieldDebounce);
      fieldDebounce = setTimeout(() => {
        this.validateFieldContent(field, null, type);
      }, 1200); // Debounce typing (slightly longer for AI calls)
    };

    field.addEventListener('input', validateHandler);
    field.addEventListener('paste', validateHandler);

    // Validate existing content immediately (important for EDIT pages)
    // Uses its own setTimeout — independent of the typing debounce
    if (field.value && field.value.trim().length > 0) {
      setTimeout(() => {
        this.validateFieldContent(field, null, type);
      }, 800 + Math.random() * 400); // Stagger to avoid API rate limits
    }

  }

  // Create marker container for highlighting misspelled words
  createOverlay(field) {
    const markerContainer = document.createElement('div');
    markerContainer.className = 'brand-spell-markers';
    
    markerContainer.style.cssText = `
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 1000;
      overflow: hidden;
    `;

    // Create wrapper container to ensure proper positioning
    const wrapper = document.createElement('div');
    wrapper.className = 'brand-spell-wrapper';
    wrapper.style.cssText = `
      position: relative;
      display: inline-block;
      width: 100%;
    `;

    // Ensure parent can contain absolutely positioned markers
    const parent = field.parentElement;
    const originalPosition = parent.style.position;
    if (!originalPosition || originalPosition === 'static') {
      parent.style.position = 'relative';
    }

    // Insert wrapper and marker container
    field.parentNode.insertBefore(wrapper, field);
    wrapper.appendChild(field);
    wrapper.appendChild(markerContainer);

    // Store original position for cleanup
    markerContainer.dataset.originalParentPosition = originalPosition;

    return markerContainer;
  }

  // Show markers when field is focused
  showOverlay(markerContainer) {
    markerContainer.style.display = 'block';
  }

  // Validate field content using AI + fuzzy matching
  async validateFieldContent(field, _unused, type) {
    if (!this.brandValidationManager) {
      return;
    }

    const text = field.value;
    if (!text || text.length < 3) {
      this.removeInlineNotifications(field);
      field.style.boxShadow = '';
      field.style.borderColor = '';
      return;
    }

    // Artist field uses specialized validation
    if (type === 'artist') {
      return this.validateArtistFieldContent(field, text);
    }

    try {
      // Brand check, spelling (the same check as Publiceringskontroll, run by
      // the background) and the shared-whitelist fetch in parallel (the
      // whitelist is cached 30 min after first load).
      const [brandIssues, spellIssues, sharedWhitelist] = await Promise.all([
        this.brandValidationManager.validateBrandsInContent(text, ''),
        this.checkSpelling(text, type),
        getSharedWhitelist()
      ]);
      // The field changed while the check ran (it can wait for LanguageTool):
      // this result is for old text, and the newer check shows its own.
      if (field.value !== text) return;

      const allIssues = [...brandIssues, ...spellIssues];

      // Mark type for brand issues that don't have one
      allIssues.forEach(issue => {
        if (!issue.type) issue.type = 'brand';
        if (!issue.displayCategory) issue.displayCategory = 'märke';
      });

      // Deduplicate: a word both checks found is shown once (higher confidence wins)
      const deduped = this.deduplicateIssues(allIssues);

      // Filter out ignored terms and false positives
      const filteredIssues = deduped.filter(issue => {
        const key = ignoreKeyOf(issue);
        if (this.ignoredTerms.has(key)) {
          return false;
        }

        // Shared learned whitelist (Cloudflare D1): words employees have
        // dismissed as correct never flag again — for anyone, from any check.
        // (The spelling check applies it too; this also covers a word
        // approved here a moment ago.)
        if (sharedWhitelist.has(key)) {
          return false;
        }

        // Spelling is decided by the shared check alone, so the page shows
        // exactly what Publiceringskontroll does. The guards below are for
        // brand matches.
        if (issue.source === 'shared_spellcheck' || issue.source === 'split_compound') return true;

        // Known-valid words never flag, and a triple-letter "correction"
        // (glassservis) is always bogus.
        if (SAFE_WORDS.has(key)) return false;
        if (/(.)\1\1/.test((issue.suggestedBrand || '').toLowerCase())) return false;

        if (this.isLikelyProperName(issue.originalBrand, text)) {
          if ((issue.confidence || 0) < 0.95) {
            return false;
          }
        }

        if (this.differOnlyInDiacritics(issue.originalBrand, issue.suggestedBrand) &&
            this.isLikelyProperName(issue.originalBrand, text)) {
          return false;
        }

        // Filter if the artist field already contains this name
        const artistField = document.querySelector('#item_artist_name_sv');
        if (artistField && artistField.value) {
          const artistName = artistField.value.toLowerCase();
          if (artistName.includes(key)) {
            return false;
          }
        }

        return true;
      });

      if (filteredIssues.length > 0) {
        this.showInlineNotifications(field, filteredIssues);
      } else {
        this.removeInlineNotifications(field);
      }
    } catch (error) {
      console.error('[SpellCheck] Error validating field content:', error);
    }
  }

  // Spelling: the same check as Publiceringskontroll, run by the background
  // (dictionary from Auctionet's listings, LanguageTool when its answer can
  // change the verdict, the shared approved and rejected lists, särskrivning).
  // Only what is red there is marked here, under the same rule switches.
  async checkSpelling(text, type = 'description') {
    // The field's place in [title, description, condition], so the check knows
    // whether the first word is the title's search word.
    const fields = type === 'title' ? [text] : type === 'condition' ? ['', '', text] : ['', text];
    let resp = null;
    try {
      resp = await chrome.runtime.sendMessage({
        type: 'spellcheck-fields',
        fields,
        artist: document.querySelector('#item_artist_name_sv')?.value || '',
      });
    } catch (e) {
      return []; // extension reloaded: no verdict
    }
    if (!resp?.success || !Array.isArray(resp.issues)) return [];
    let rules = null;
    try {
      rules = (await chrome.storage.local.get('pubScanRules')).pubScanRules;
    } catch (e) { /* storage unavailable: default switches */ }
    // No estimate entered yet: särskrivning stays on (its value bar cannot apply).
    const estimate = editPageEstimate() ?? Number.MAX_SAFE_INTEGER;
    return levelIssues({ issues: resp.issues, estimate }, rules)
      // Red, and a grey word in the title's search word (it blocks there too).
      .filter(i => i.level === 'block' && (RED_SPELLING.has(i.id) || inSearchWord(i)))
      .map(i => {
        const found = exactText(text, i.found);
        const pair = !!PAIR_RULES[i.id];
        const search = inSearchWord(i);
        return {
          originalBrand: found,
          suggestedBrand: i.suggestion ? matchCase(found, i.suggestion) : '',
          ignoreKey: i.word,
          confidence: 0.95,
          category: 'spelling',
          source: pair ? 'split_compound' : 'shared_spellcheck',
          curated: !!i.curated,
          type: 'spelling',
          displayCategory: search ? (i.id === 'spell_kontrollera' ? 'kontrollera sökordet' : 'stavfel i sökordet')
            : i.id === 'compound_hyphen' ? 'bindestreck saknas' : pair ? 'särskrivning'
            : i.id === 'spell_format' ? 'mellanslag saknas' : 'stavning',
        };
      });
  }

  // Remove duplicate issues (prefer higher confidence). Spaces are collapsed in
  // the key, so the AI's "vit guld" and the pair step's "vit  guld" are one
  // issue; on a tie the pair step wins, as it holds the exact field text.
  deduplicateIssues(issues) {
    const seen = new Map();
    for (const issue of issues) {
      const key = ignoreKeyOf(issue).replace(/\s+/g, ' ');
      const existing = seen.get(key);
      const c = issue.confidence || 0, e = existing ? existing.confidence || 0 : 0;
      if (!existing || c > e || (c === e && issue.source === 'split_compound')) {
        seen.set(key, issue);
      }
    }
    return Array.from(seen.values());
  }

  // Specialized validation for the artist/designer name field
  async validateArtistFieldContent(field, text) {
    const issues = [];

    // Check 1: Capitalization — artist names should be Title Case
    const titleCased = text.replace(/\b([a-zåäöü])([a-zåäöü]*)\b/g, (match, first, rest) => {
      // Skip very short words that might be particles (von, van, de, af)
      if (match.length <= 2 && ['av', 'af', 'de', 'le', 'la', 'di', 'du'].includes(match)) return match;
      if (['von', 'van', 'den', 'der', 'del'].includes(match)) return match;
      return first.toUpperCase() + rest;
    });

    if (titleCased !== text) {
      issues.push({
        originalBrand: text,
        suggestedBrand: titleCased,
        confidence: 0.95,
        type: 'artist_case',
        displayCategory: 'versaler'
      });
    }

    // Check 2: AI-powered artist name spelling check (if API available)
    const apiManager = this.brandValidationManager?.apiManager;
    if (apiManager && apiManager.apiKey) {
      try {
        const aiCorrection = await this.checkArtistNameWithAI(text, apiManager);
        if (aiCorrection) {
          // If AI found a correction, prefer it over the simple capitalization fix
          const existingCaseIssue = issues.findIndex(i => i.type === 'artist_case');
          if (existingCaseIssue >= 0) {
            issues.splice(existingCaseIssue, 1);
          }
          issues.push(aiCorrection);
        }
      } catch (error) {
        console.error('AI artist name validation failed:', error);
      }
    }

    // Filter ignored terms
    const filteredIssues = issues.filter(issue =>
      !this.ignoredTerms.has(issue.originalBrand.toLowerCase())
    );

    if (filteredIssues.length > 0) {
      this.showInlineNotifications(field, filteredIssues);
    } else {
      this.removeInlineNotifications(field);
    }
  }

  // Ask AI to check if an artist name is misspelled
  async checkArtistNameWithAI(artistName, apiManager) {
    // Check cache — skip API call if same name was checked recently
    const cacheKey = artistName.trim().toLowerCase();
    const cached = this.artistCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < this.cacheTTL) {
      return cached.result;
    }

    const prompt = `Kontrollera om detta konstnärs-/formgivarnamn är korrekt stavat:
"${artistName}"

Kontrollera:
1. Stavfel i för- eller efternamn (t.ex. "christan" → "Christian", "Beijar" → "Beijer")
2. Korrekt versalisering (t.ex. "christan beijer" → "Christian Beijer")
3. Vanliga namnförväxlingar

VIKTIGT: Om namnet ser korrekt ut, svara med corrected: null.
Svara BARA om du är SÄKER på korrekt stavning.

Svara ENDAST med JSON:
{"corrected":"Korrekt Stavat Namn","confidence":0.95}
Om korrekt: {"corrected":null}`;

    try {
      const response = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({
          type: 'anthropic-fetch',
          body: {
            model: 'claude-haiku-5-5',
            max_tokens: 200,
            temperature: 0,
            system: 'Du är expert på konstnärs- och formgivarnamn inom skandinavisk konst och design. Svara med valid JSON.',
            messages: [{ role: 'user', content: prompt }]
          }
        }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (response?.success) {
            resolve(response);
          } else {
            reject(new Error('Artist name AI check failed'));
          }
        });
      });

      if (response.success && response.data?.content?.[0]?.text) {
        const text = response.data.content[0].text.trim();
        const jsonMatch = text.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const result = JSON.parse(jsonMatch[0]);
          if (result.corrected && result.corrected.toLowerCase() !== artistName.toLowerCase()) {
            const correction = {
              originalBrand: artistName,
              suggestedBrand: result.corrected,
              confidence: result.confidence || 0.9,
              type: 'artist_spelling',
              displayCategory: 'konstnärsnamn'
            };
            this.artistCache.set(cacheKey, { result: correction, timestamp: Date.now() });
            return correction;
          }
        }
      }
    } catch (error) {
      // Silently fail — capitalization check still works
    }

    this.artistCache.set(cacheKey, { result: null, timestamp: Date.now() });
    return null;
  }

  // Create spell markers for misspellings
  createSpellMarkers(field, markerContainer, text, issues) {
    // Clear existing markers
    markerContainer.innerHTML = '';

    const fieldStyles = getComputedStyle(field);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    
    // Set canvas font to match field
    ctx.font = `${fieldStyles.fontSize} ${fieldStyles.fontFamily}`;

    issues.forEach(issue => {
      const originalBrand = issue.originalBrand;
      const suggestedBrand = issue.suggestedBrand;
      
      // Find word position in text
      const wordIndex = text.toLowerCase().indexOf(originalBrand.toLowerCase());
      if (wordIndex === -1) return;

      // Calculate text metrics
      const beforeText = text.substring(0, wordIndex);
      const wordText = text.substring(wordIndex, wordIndex + originalBrand.length);
      
      const beforeWidth = ctx.measureText(beforeText).width;
      const wordWidth = ctx.measureText(wordText).width;

      // Create marker element
      const marker = document.createElement('div');
      marker.className = `spelling-marker ${issue.type}-error`;
      marker.dataset.original = originalBrand;
      marker.dataset.suggested = suggestedBrand;
      marker.dataset.confidence = issue.confidence;
      marker.dataset.category = issue.category;
      marker.dataset.type = issue.type;
      marker.dataset.displayCategory = issue.displayCategory;
      
      // Calculate position including field padding
      const paddingLeft = parseInt(fieldStyles.paddingLeft) || 0;
      const paddingTop = parseInt(fieldStyles.paddingTop) || 0;
      
      marker.style.cssText = `
        position: absolute;
        left: ${paddingLeft + beforeWidth}px;
        top: ${paddingTop}px;
        width: ${wordWidth}px;
        height: ${parseInt(fieldStyles.fontSize) + 4}px;
        pointer-events: auto;
        cursor: pointer;
        z-index: 1001;
        border-bottom: 3px wavy ${issue.type === 'brand' ? '#d32f2f' : '#e65100'};
        background: rgba(${issue.type === 'brand' ? '244, 67, 54' : '255, 152, 0'}, 0.25);
        border-radius: 3px;
      `;

      // Add event listeners
      marker.addEventListener('click', (e) => {
        e.stopPropagation();
        this.showCorrectionTooltip(marker, field);
      });
      
      marker.addEventListener('mouseenter', (e) => {
        this.showCorrectionTooltip(marker, field);
      });

      markerContainer.appendChild(marker);
    });

  }

  // Show persistent inline notifications below the field
  showInlineNotifications(field, issues) {
    this.removeInlineNotifications(field);

    const container = document.createElement('div');
    container.className = 'brand-inline-notifications';
    container.style.cssText = 'margin-top: 4px; margin-bottom: 10px;';

    // Detect if we're in a narrow context (artist field column)
    const fieldInfo = this.monitoredFields.get(field);
    const isArtistField = fieldInfo?.type === 'artist';

    issues.forEach(issue => {
      const notification = document.createElement('div');
      notification.className = 'brand-inline-notification';

      const confidence = Math.round((issue.confidence || 0) * 100);
      const categoryText = issue.displayCategory || 'märke';

      // Curated-map hits are real typos by construction: dismissing one must
      // not disable the rule globally, so it is only hidden for this session.
      // Everything else is "ignore = learn" (single tokens only — the shared
      // whitelist is per-word), labelled like the dashboard's ✓ chip. A
      // särskrivning pair is the exception: it is learned as the pair
      // ("vit guld"), never as its single words.
      const curated = !!issue.curated;
      const learnable = !curated && (issue.source === 'split_compound' || !/\s/.test(issue.originalBrand.trim()));

      notification.innerHTML = `
        <span class="brand-notif-text">
          <strong>${escapeHTML(issue.originalBrand)}</strong>${issue.suggestedBrand ? ` → <strong>${escapeHTML(issue.suggestedBrand)}</strong>` : ''}
          <span class="brand-notif-meta">(${confidence}%, ${escapeHTML(categoryText)})</span>
        </span>
        <span class="brand-notif-actions">
          ${issue.suggestedBrand ? '<button class="brand-notif-fix" type="button">Rätta</button>' : ''}
          <button class="brand-notif-ignore" type="button" title="${learnable ? 'Rätt ord — lägg till i ordlistan' : 'Dölj tills sidan laddas om'}">${learnable ? 'Rätt ord ✓' : 'Ignorera'}</button>
        </span>
      `;

      const fixBtn = notification.querySelector('.brand-notif-fix');
      fixBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.applyCorrection(field, issue.originalBrand, issue.suggestedBrand);
      });

      const ignoreBtn = notification.querySelector('.brand-notif-ignore');
      ignoreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Add to session ignore list so it doesn't come back
        this.ignoredTerms.add(ignoreKeyOf(issue));
        // Ignore = learn: feed the shared whitelist so the word stops
        // flagging everywhere once promoted (fire-and-forget).
        if (learnable) {
          const pair = issue.source === 'split_compound';
          reportIgnoredWord(pair ? ignoreKeyOf(issue) : issue.originalBrand, issue.suggestedBrand, { pair });
        }
        notification.style.opacity = '0';
        notification.style.transition = 'opacity 0.2s ease';
        setTimeout(() => notification.remove(), 200);
      });

      container.appendChild(notification);
    });

    // Tag with field ID so removeInlineNotifications removes the right one
    const fieldId = field.id || field.name || fieldInfo?.type || '';
    container.dataset.fieldId = fieldId;

    // Insert after the field's wrapper (or the field itself)
    const wrapper = field.closest('.brand-spell-wrapper') || field;
    wrapper.parentNode.insertBefore(container, wrapper.nextSibling);
  }

  // Remove inline notifications for a specific field
  removeInlineNotifications(field) {
    const fieldInfo = this.monitoredFields.get(field);
    const fieldId = field.id || field.name || fieldInfo?.type || '';
    const wrapper = field.closest('.brand-spell-wrapper') || field;
    // Find the notification container for THIS specific field
    const existing = wrapper.parentNode?.querySelector(`.brand-inline-notifications[data-field-id="${fieldId}"]`);
    if (existing) existing.remove();
  }

  // Show correction tooltip
  showCorrectionTooltip(element, field) {
    // Hide existing tooltip
    this.hideTooltip();

    const original = element.dataset.original;
    const suggested = element.dataset.suggested;
    const confidence = Math.round(parseFloat(element.dataset.confidence) * 100);
    const category = element.dataset.category;

    const categoryMap = {
      watches: 'klockfabrikat',
      glass: 'glasmärke', 
      ceramics: 'keramikmärke',
      furniture: 'möbelmärke',
      luxury: 'lyxmärke',
      unknown: 'märke'
    };

    const categoryText = element.dataset.displayCategory || categoryMap[category] || 'märke';

    const errorType = element.dataset.type;
    const headerText = errorType === 'brand' ? 'MÖJLIGT MÄRKESFEL' : 'MÖJLIGT STAVFEL';
    
    // Create tooltip
    const tooltip = document.createElement('div');
    tooltip.className = `brand-correction-tooltip ${errorType}-tooltip`;
    tooltip.innerHTML = `
      <div class="tooltip-header">
        <strong>${headerText}</strong>
        <button class="tooltip-close" type="button" aria-label="Stäng">×</button>
      </div>
      <div class="tooltip-content">
        <div class="correction-text">
          "${escapeHTML(original)}"${suggested ? ` → föreslår "<strong>${escapeHTML(suggested)}</strong>"` : ' – inget förslag finns'}
          <br><small>(${confidence}% säkerhet, ${escapeHTML(categoryText)})</small>
        </div>
        ${suggested ? `<button class="correction-button">
          Uppdatera
        </button>` : ''}
      </div>
    `;

    // Position tooltip
    const elementRect = element.getBoundingClientRect();
    tooltip.style.cssText = `
      position: fixed;
      left: ${elementRect.left}px;
      top: ${elementRect.bottom + 8}px;
      z-index: 10001;
      background: white;
      border: 1px solid var(--aet-border);
      border-radius: 8px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.15);
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      max-width: 280px;
      animation: tooltipFadeIn 0.2s ease-out;
    `;

    // Inline onclick is blocked by CSP — wire handlers here
    tooltip.querySelector('.tooltip-close').addEventListener('click', () => tooltip.remove());
    tooltip.querySelector('.correction-button')?.addEventListener('click', () => {
      this.applyCorrection(field, original, suggested);
      this.hideTooltip();
    });

    document.body.appendChild(tooltip);
    this.activeTooltip = tooltip;

    // Auto-hide after 5 seconds
    setTimeout(() => {
      if (this.activeTooltip === tooltip) {
        this.hideTooltip();
      }
    }, 5000);

  }

  // Apply correction to field
  applyCorrection(field, original, suggested) {
    const currentValue = field.value;

    // Build regex — handle words with periods (abbreviations like "respt.").
    // Word edges are Unicode-aware: \b only knows ASCII letters, so a word
    // starting or ending in å/ä/ö/é never matched. Combining marks count as
    // part of the word (decomposed "rosé"). `original` is the exact field
    // text, so a pair written with two spaces or a no-break space still matches.
    const escaped = this.escapeRegex(original);
    const hasPeriod = original.endsWith('.');
    const regex = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${escaped}${hasPeriod ? '' : '(?![\\p{L}\\p{N}\\p{M}])'}`, 'giu');
    // Each occurrence keeps its own case: `suggested` is cased like `original`,
    // so the others get it case-neutral first ("Kompostion … kompostion" →
    // "Komposition … komposition"). Quoted text (an inscription, a model name)
    // is left as written, as the check never flags it.
    const allCaps = t => t.length > 1 && t === t.toUpperCase() && t !== t.toLowerCase();
    const neutral = allCaps(original) ? suggested.toLowerCase()
      : /^\p{Lu}/u.test(original) ? suggested.charAt(0).toLowerCase() + suggested.slice(1) : suggested;
    const quotes = quotedRanges(currentValue);
    const correctedValue = currentValue.replace(regex, (m, offset) =>
      quotes.some(([a, b]) => offset > a && offset < b) ? m
        : m === original ? suggested : matchCase(m, neutral)); // literal: no $-patterns
    
    field.value = correctedValue;
    
    // Clear inline notifications
    this.removeInlineNotifications(field);
    
    // Hide any active tooltip
    this.hideTooltip();
    
    // Trigger events
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    
    // Show success feedback
    this.showSuccessAnimation(field, `Rättat till "${suggested}"`);
    
    // Re-validate after correction to check for remaining issues
    setTimeout(() => {
      const fieldInfo = this.monitoredFields.get(field);
      if (fieldInfo) {
        this.validateFieldContent(field, null, fieldInfo.type);
      }
    }, 1500); // Longer delay for AI call to complete

  }

  // Show success animation
  showSuccessAnimation(field, message) {
    const successDiv = document.createElement('div');
    successDiv.innerHTML = `✓ ${escapeHTML(message)}`;
    successDiv.style.cssText = `
      position: fixed;
      left: ${field.getBoundingClientRect().left}px;
      top: ${field.getBoundingClientRect().top - 30}px;
      background: var(--aet-green);
      color: white;
      padding: 6px 12px;
      border-radius: 4px;
      font-size: 12px;
      font-weight: 500;
      z-index: 10002;
      animation: successSlideUp 2s ease-out forwards;
    `;

    document.body.appendChild(successDiv);

    setTimeout(() => {
      if (successDiv.parentElement) {
        successDiv.parentElement.removeChild(successDiv);
      }
    }, 2000);
  }

  // Hide active tooltip
  hideTooltip() {
    if (this.activeTooltip) {
      this.activeTooltip.remove();
      this.activeTooltip = null;
    }
  }

  // Add required CSS styles
  addInlineStyles() {
    if (document.getElementById('inline-brand-validator-styles')) return;

    const style = document.createElement('style');
    style.id = 'inline-brand-validator-styles';
    style.textContent = `
      .brand-spell-wrapper {
        position: relative !important;
        display: inline-block;
        width: 100%;
      }
      
      .brand-spell-markers {
        pointer-events: none;
        user-select: none;
      }
      
      .spelling-marker {
        transition: all 0.2s ease;
      }
      
      .spelling-marker:hover {
        background: rgba(244, 67, 54, 0.35) !important;
      }
      
      .spelling-error:hover {
        background: rgba(255, 152, 0, 0.35) !important;
      }
      
      .spelling-tooltip .tooltip-header {
        color: #f57c00 !important;
      }
      
      .brand-correction-tooltip .tooltip-header {
        background: #f5f5f5;
        padding: 8px 12px;
        border-bottom: 1px solid #eee;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-weight: 600;
        color: #d32f2f;
        border-radius: 8px 8px 0 0;
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      
      .brand-correction-tooltip .tooltip-close {
        background: none;
        border: none;
        font-size: 16px;
        cursor: pointer;
        color: var(--aet-text-muted);
        padding: 0;
        width: 20px;
        height: 20px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      
      .brand-correction-tooltip .tooltip-close:hover {
        color: var(--aet-text-muted);
      }
      
      .brand-correction-tooltip .tooltip-content {
        padding: 12px;
      }
      
      .brand-correction-tooltip .correction-text {
        margin-bottom: 10px;
        line-height: 1.4;
      }
      
      .brand-correction-tooltip .correction-button {
        background: var(--aet-blue);
        color: white;
        border: none;
        padding: 6px 16px;
        border-radius: 4px;
        cursor: pointer;
        font-size: 12px;
        font-weight: 500;
        width: 100%;
        transition: background 0.2s ease;
      }
      
      .brand-correction-tooltip .correction-button:hover {
        background: var(--aet-blue-dark);
      }
      
      /* Gentle inline suggestion below field */
      .brand-inline-notifications {
        display: block;
        width: 100%;
        box-sizing: border-box;
      }
      .brand-inline-notification {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 8px;
        padding: 6px 10px;
        margin-top: 3px;
        background: var(--aet-bg-soft);
        border: 1px solid var(--aet-border);
        border-radius: var(--aet-radius);
        font-size: 12px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        color: var(--aet-text-muted);
        line-height: 1.4;
        animation: brandNotifFadeIn 0.3s ease-out;
        width: 100%;
        box-sizing: border-box;
      }
      .brand-notif-text {
        flex: 1 1 auto;
        min-width: 0;
      }
      .brand-notif-text strong {
        color: var(--aet-text);
      }
      .brand-notif-meta {
        color: var(--aet-text-muted);
        font-size: 11px;
      }
      .brand-notif-actions {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .brand-notif-fix {
        flex-shrink: 0;
        background: var(--aet-blue);
        color: white;
        border: 1px solid var(--aet-blue);
        padding: 3px 12px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.15s;
        font-family: inherit;
      }
      .brand-notif-fix:hover {
        background: var(--aet-blue-dark);
        border-color: var(--aet-blue-dark);
      }
      .brand-notif-ignore {
        flex-shrink: 0;
        background: transparent;
        color: var(--aet-text-muted);
        border: none;
        padding: 3px 6px;
        font-size: 11px;
        cursor: pointer;
        transition: color 0.15s;
        font-family: inherit;
      }
      .brand-notif-ignore:hover {
        color: var(--aet-text-secondary);
      }
      @keyframes brandNotifFadeIn {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      
      @keyframes tooltipFadeIn {
        from { opacity: 0; transform: translateY(-10px); }
        to { opacity: 1; transform: translateY(0); }
      }
      
      @keyframes successSlideUp {
        0% { opacity: 1; transform: translateY(0); }
        100% { opacity: 0; transform: translateY(-20px); }
      }
    `;

    document.head.appendChild(style);
  }

  // Detect if a word is likely a proper name in context (person name, place name)
  isLikelyProperName(word, fullText) {
    if (!word || word.length < 2) return false;
    
    // Check if preceded by an initial (e.g., "E. Jarup" → "Jarup" is a proper name)
    const escapedWord = this.escapeRegex(word);
    const initialPattern = new RegExp(`[A-ZÅÄÖÜ]\\.\\s*${escapedWord}`, 'i');
    if (initialPattern.test(fullText)) return true;
    
    // Check if the word itself starts with uppercase (Title Case) and is not ALL CAPS
    if (/^[A-ZÅÄÖÜ][a-zåäöü]/.test(word)) {
      // In a comma-separated auction title, capitalized words after commas are often proper names
      const afterCommaPattern = new RegExp(`,\\s*${escapedWord}\\b`);
      if (afterCommaPattern.test(fullText)) return true;
      
      // Check if next to another capitalized word → person name pattern
      const namePattern = new RegExp(`[A-ZÅÄÖÜ][a-zåäöü]+\\s+${escapedWord}\\b|${escapedWord}\\s+[A-ZÅÄÖÜ][a-zåäöü]+`);
      if (namePattern.test(fullText)) return true;
    }
    
    return false;
  }
  
  // Check if two words differ only in diacritical marks (a↔ä, o↔ö, u↔ü)
  differOnlyInDiacritics(word1, word2) {
    if (!word1 || !word2) return false;
    const normalize = (s) => s.toLowerCase()
      .replace(/[äàáâã]/g, 'a')
      .replace(/[öòóôõ]/g, 'o')
      .replace(/[üùúû]/g, 'u')
      .replace(/[éèêë]/g, 'e')
      .replace(/[åàáâã]/g, 'a');
    return normalize(word1) === normalize(word2) && word1.toLowerCase() !== word2.toLowerCase();
  }

  // Helper method to escape regex
  escapeRegex(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Stop monitoring (cleanup)
  stopMonitoring() {
    this.monitoredFields.clear();
    this.hideTooltip();
    
    // Clean up wrappers and markers
    const wrappers = document.querySelectorAll('.brand-spell-wrapper');
    wrappers.forEach(wrapper => {
      const field = wrapper.querySelector('input, textarea');
      const markerContainer = wrapper.querySelector('.brand-spell-markers');
      
      if (field && markerContainer) {
        // Restore original parent position
        const originalPosition = markerContainer.dataset.originalParentPosition;
        if (originalPosition) {
          wrapper.parentElement.style.position = originalPosition;
        }
        
        // Move field back to original parent
        wrapper.parentElement.insertBefore(field, wrapper);
      }
      
      // Remove wrapper
      wrapper.remove();
    });
    
  }

  // Manually trigger validation for all monitored fields
  validateAllFields() {
    
    this.monitoredFields.forEach((fieldInfo, field) => {
      if (field.value && field.value.trim().length > 0) {
        const markerContainer = field.parentElement.querySelector('.brand-spell-markers');
        if (markerContainer) {
          this.validateFieldContent(field, markerContainer, fieldInfo.type);
        }
      }
    });
  }

  // Get current validation results for all fields
  getCurrentErrors() {
    const errors = [];
    
    this.monitoredFields.forEach((fieldInfo, field) => {
      const markers = field.parentElement.querySelectorAll('.spelling-marker');
      markers.forEach(marker => {
        errors.push({
          field: fieldInfo.type,
          original: marker.dataset.original,
          suggested: marker.dataset.suggested,
          confidence: parseFloat(marker.dataset.confidence),
          category: marker.dataset.category
        });
      });
    });
    
    return errors;
  }

  // Debug information
  debug() {
    
    // Log field contents
    this.monitoredFields.forEach((fieldInfo, field) => {
    });
  }
} 