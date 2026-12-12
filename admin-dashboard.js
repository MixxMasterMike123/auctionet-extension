// admin-dashboard.js — Visual dashboard enhancements for the Auctionet admin main page
// Pure DOM scraping, rendering, and cache display.
// Publication scan logic runs in background service worker (publication-scanner-bg.js).

(async function() {
  'use strict';

  // Only run on the exact /admin/sas page (not subpages)
  const path = window.location.pathname;
  if (!/\/admin\/sas\/?$/.test(path)) return;

  // Admin mode gate: skip all enhancements unless unlocked via PIN
  try {
    const { adminUnlocked } = await chrome.storage.sync.get('adminUnlocked');
    if (!adminUnlocked) {
      return;
    }
  } catch (e) {
    return;
  }

  // Shared comment-UI helpers (used by KPI/comment feed rendering below).
  // Dynamic import from a classic script — mirrors content-script.js's pattern.
  const { getInitials, getAvatarColor, relativeTimestamp, safeHref } =
    await import(chrome.runtime.getURL('modules/core/comment-ui-helpers.js'));
  const { escapeHTML } = await import(chrome.runtime.getURL('modules/core/html-escape.js'));

  // ─── Utility ──────────────────────────────────────────────────────

  // True while this content script can still reach the extension. After the
  // extension is reloaded/updated, old content scripts in already-open tabs
  // lose their context; touching chrome.* then throws "Extension context
  // invalidated". Guard background-event listeners with this so they fail
  // silently (the user just reloads the page to get a fresh context).
  function extensionAlive() {
    try { return !!(chrome.runtime && chrome.runtime.id); }
    catch (e) { return false; }
  }

  // The logged-in employee's name, read from Auctionet's header dropdown.
  // Used to attribute whitelist additions (added_by). Null if not found.
  function getCurrentEmployeeName() {
    const el = document.querySelector('.site-header__employee-name');
    const name = el ? el.textContent.trim() : '';
    return name || null;
  }

  // Send a message without ever throwing "Extension context invalidated"
  // (happens when an old content script outlives an extension reload). Returns
  // a promise of the response, or null if the context is gone / errored.
  function safeSendMessage(msg) {
    if (!extensionAlive()) return Promise.resolve(null);
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(msg, resp => {
          void chrome.runtime.lastError; // swallow async context errors
          resolve(resp ?? null);
        });
      } catch (e) {
        resolve(null); // synchronous "context invalidated"
      }
    });
  }

  function formatSEK(num) {
    return Math.round(num).toLocaleString('sv-SE');
  }

  // ─── DOM Scrapers ─────────────────────────────────────────────────

  function scrapeRequestedActions() {
    // Redesigned overview (2026): reminders are <a class="test-requested-action-*">
    // links inside "Viktiga påminnelser", each containing "<count> <label>" text.
    const actions = [];
    document.querySelectorAll('a[class*="test-requested-action"]').forEach(link => {
      const text = link.textContent.trim();
      const countMatch = text.match(/(\d+)/);
      const count = countMatch ? parseInt(countMatch[1]) : 0;
      const label = text.replace(/^\D*\d+\s*/, '').trim();
      const href = link.getAttribute('href');
      if (!label) return;
      actions.push({ count, label, href });
    });
    return actions;
  }

  function scrapeDailyGoal() {
    const el = document.querySelector('.test-new-items');
    if (!el) return null;
    const text = el.textContent.trim();
    // "Inskrivet idag: 3/20 st : 1 234 SEK"
    const match = text.match(/(\d+)\s*\/\s*(\d+)\s*st\s*:\s*([\d\s]+)\s*SEK/);
    if (!match) return null;
    return {
      current: parseInt(match[1]),
      goal: parseInt(match[2]),
      sek: parseInt(match[3].replace(/\s/g, ''))
    };
  }

  // ─── DOM Scraper: Comments ──────────────────────────────────────

  function scrapeComments() {
    const comments = [];
    document.querySelectorAll('#comments ul.unstyled li.comment').forEach(li => {
      const employeeEl = li.querySelector('.employee');
      const commentedEl = li.querySelector('.commented');
      const postedAtEl = li.querySelector('.posted_at');
      const bodyEl = li.querySelector('.body');

      const employee = employeeEl ? employeeEl.textContent.trim() : '';
      const commentedLink = commentedEl ? commentedEl.querySelector('a') : null;
      const commentedText = commentedLink ? commentedLink.textContent.trim() : '';
      const commentedHref = commentedLink ? commentedLink.getAttribute('href') : '';
      const postedAt = postedAtEl ? postedAtEl.textContent.trim() : '';
      const body = bodyEl ? bodyEl.textContent.trim() : '';

      // Determine entity type from href
      let entityType = 'other';
      if (/\/buyers\//.test(commentedHref)) entityType = 'buyer';
      else if (/\/items\//.test(commentedHref)) entityType = 'item';
      else if (/\/return_claims\//.test(commentedHref)) entityType = 'claim';

      comments.push({ employee, commentedText, commentedHref, postedAt, body, entityType });
    });
    return comments;
  }

  function entityBadgeHTML(type) {
    const badges = {
      buyer: { label: 'Köpare', cls: 'ext-comment-badge--buyer' },
      item: { label: 'Föremål', cls: 'ext-comment-badge--item' },
      claim: { label: 'Reklamation', cls: 'ext-comment-badge--claim' },
      other: { label: 'Övrigt', cls: 'ext-comment-badge--other' }
    };
    const b = badges[type] || badges.other;
    return `<span class="ext-comment-badge ${b.cls}">${b.label}</span>`;
  }

  // ─── 1. KPI Hero Cards ────────────────────────────────────────────

  async function renderKPICards() {
    const actions = scrapeRequestedActions();

    // ── Row 1: Action items (from Auctionet "Viktiga påminnelser" alerts) ──
    // Note: the sidebar count cards were removed in the 2026 redesign — the new
    // left nav (.site-menu) no longer exposes per-section counts to scrape.
    const actionCards = [];

    actions.forEach(a => {
      let color = 'blue', icon = 'fas fa-bell';
      if (/reklamation|ångerrätt/i.test(a.label)) { color = 'red'; icon = 'fas fa-reply'; }
      else if (/värdering/i.test(a.label)) { color = 'orange'; icon = 'fas fa-balance-scale'; }
      else if (/export/i.test(a.label)) { color = 'yellow'; icon = 'fas fa-globe'; }
      else if (/omlist/i.test(a.label)) { color = 'yellow'; icon = 'fas fa-redo'; }
      actionCards.push({ ...a, color, icon });
    });

    // ── Row 2: Insight cards (daily stats, comments, reklamation tracking) ──
    const insightCards = [];

    // Daily registration count
    const dailyStats = scrapeDailyGoal();
    if (dailyStats) {
      const sekLabel = dailyStats.sek > 0 ? ` · ${formatSEK(dailyStats.sek)} SEK` : '';
      insightCards.push({
        count: dailyStats.current,
        label: `Inskrivet idag${sekLabel}`,
        href: '#',
        color: 'green',
        icon: 'fas fa-pen'
      });
    }

    const comments = scrapeComments();
    if (comments.length > 0) {
      const today = new Date();
      const todayStr = `${today.getDate()} ${['jan','feb','mar','apr','maj','jun','jul','aug','sep','okt','nov','dec'][today.getMonth()]} ${today.getFullYear()}`;
      const todayCount = comments.filter(c => c.postedAt.includes(todayStr)).length;
      insightCards.push({
        count: todayCount > 0 ? todayCount : comments.length,
        label: todayCount > 0 ? 'Kommentarer idag' : 'Senaste kommentarer',
        href: '/admin/sas/comments',
        color: 'blue',
        icon: 'fas fa-comments'
      });

      const sevenDaysAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
      const monthNames = { jan: 0, feb: 1, mar: 2, apr: 3, maj: 4, jun: 5, jul: 6, aug: 7, sep: 8, okt: 9, nov: 10, dec: 11 };
      const claimComments = comments.filter(c => {
        if (c.entityType !== 'claim') return false;
        const m = c.postedAt.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})\s+kl\.\s*(\d{1,2}):(\d{2})/);
        if (!m) return false;
        const d = new Date(parseInt(m[3]), monthNames[m[2].toLowerCase()] ?? 0, parseInt(m[1]), parseInt(m[4]), parseInt(m[5]));
        return d >= sevenDaysAgo;
      });
      if (claimComments.length > 0) {
        insightCards.push({
          count: claimComments.length,
          label: 'Reklamationskommentarer (7d)',
          href: '/admin/sas/comments?filter=reklamation',
          color: 'red',
          icon: 'fas fa-exclamation-triangle'
        });
      }
    }

    // High-value items that still need work (from the publication scan cache).
    // A first estimate; the card corrects it once it knows approved words and
    // the shared ignore list (updateHighValueKpi). The tile is always made,
    // hidden at 0, so the card can show it later. If the card has already
    // counted, its number wins.
    let highValueTodo = 0;
    try {
      const scanCache = await loadScanCache();
      if (scanCache && scanCache._version === PUB_SCAN_RESULT_VERSION) {
        // Same predicate as the card (an item with a scan error is not done),
        // with the last shared rule switches this machine saw.
        const R = await import(chrome.runtime.getURL('modules/pubscan-rules.js'));
        const st = await chrome.storage.local.get(['pubScanRules', 'publicationScanIgnored']);
        const rules = R.normalizeRules(st.pubScanRules);
        const ignored = st.publicationScanIgnored || {};
        highValueTodo = Object.values(scanCache.items || {}).filter(it => (it.estimate || 0) >= PUB_SCAN_HIGH_VALUE
          && !ignored[it.itemId] && (it.error || !R.isDone(R.levelIssues(it, rules)))).length;
      }
    } catch (e) { /* no scan cache */ }
    if (lastHighValueCount != null) highValueTodo = lastHighValueCount;
    insightCards.push({
      count: highValueTodo,
      label: 'Högvärde med fel',
      href: '#ext-pubscan',
      color: 'purple',
      icon: 'fas fa-gem',
      hidden: highValueTodo === 0,
    });

    // Helper to render a card
    const cardHTML = (c) => `
      <a class="ext-kpi-card ext-kpi-card--${c.color}" href="${c.href}"${c.hidden ? ' style="display:none"' : ''}>
        <div class="ext-kpi-card__icon"><i class="icon ${c.icon}"></i></div>
        <div>
          <div class="ext-kpi-card__count">${c.count}</div>
          <div class="ext-kpi-card__label">${c.label}</div>
        </div>
      </a>
    `;

    const container = document.createElement('div');
    container.className = 'ext-kpi-container ext-animate-in';

    // Row 1: Action items
    if (actionCards.length > 0) {
      const actionGrid = document.createElement('div');
      actionGrid.className = 'ext-kpi-grid ext-kpi-grid--actions';
      actionGrid.innerHTML = actionCards.map(cardHTML).join('');
      container.appendChild(actionGrid);
    }

    // Row 2: Insights
    if (insightCards.length > 0) {
      const insightRow = document.createElement('div');
      insightRow.className = 'ext-kpi-insights';
      insightRow.innerHTML = `
        <div class="ext-kpi-insights__label">
          <i class="icon fas fa-chart-line" style="opacity: 0.4; margin-right: 4px;"></i>Insikter
        </div>
        <div class="ext-kpi-grid ext-kpi-grid--insights">
          ${insightCards.map(cardHTML).join('')}
        </div>
      `;
      container.appendChild(insightRow);
    }
    syncKpiRows(container);

    // Insert at the top of the overview content. The legacy .requested-actions
    // container no longer exists (2026 redesign moved reminders into
    // "Viktiga påminnelser"), so anchor to the first heading inside .view and
    // place our cards above it. Native reminders are left in place.
    const view = document.querySelector('.view');
    const firstHeading = view ? view.querySelector('h2') : null;
    if (firstHeading && firstHeading.parentNode) {
      firstHeading.parentNode.insertBefore(container, firstHeading);
    } else if (view) {
      view.insertBefore(container, view.firstChild);
    }
  }

  // Daily registration count is rendered inline within renderKPICards
  // (via scrapeDailyGoal). The former Pipeline Funnel, Cataloger Leaderboard,
  // Pricing Insights and Inventory Health widgets were removed in the 2026
  // Auctionet redesign — their on-page data sources no longer exist; those
  // metrics now live in Auctionet's own "Datainsikter" Metabase embed.

  // ─── 2. Dashboard API: Fixed Sidebar ──────────────────────────────

  function fmtMSEK(n) { return (n / 1000000).toFixed(1).replace('.', ',') + 'M'; }

  function sidebarSparkline(values, width = 160, height = 28, formatFn) {
    if (!values || values.length < 2) return '';
    const max = Math.max(...values);
    const min = Math.min(...values);
    const range = max - min || 1;
    const topPad = 14; // Room for tooltip text above the line
    const botPad = 3;
    const totalH = height + topPad;
    const fmt = formatFn || (v => formatSEK(Math.round(v)));

    const coords = values.map((v, i) => ({
      x: (i / (values.length - 1)) * width,
      y: totalH - ((v - min) / range) * (height - botPad) - botPad,
      val: v
    }));

    const polyline = coords.map(c => `${c.x},${c.y}`).join(' ');

    const hoverPoints = coords.map((c) => {
      const anchor = c.x < 30 ? 'start' : c.x > width - 30 ? 'end' : 'middle';
      return `
        <circle cx="${c.x}" cy="${c.y}" r="10" fill="transparent" class="ext-sb__spark-hit"/>
        <circle cx="${c.x}" cy="${c.y}" r="0" fill="#006ccc" class="ext-sb__spark-dot"/>
        <text x="${c.x}" y="${c.y - 6}" text-anchor="${anchor}" class="ext-sb__spark-tip">${fmt(c.val)}</text>
      `;
    }).join('');

    return `<svg class="ext-sb__spark" viewBox="0 0 ${width} ${totalH}" width="${width}" height="${totalH}" style="overflow:visible">
      <polyline points="${polyline}" fill="none" stroke="#006ccc" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${coords[coords.length-1].x}" cy="${coords[coords.length-1].y}" r="2.5" fill="#006ccc"/>
      ${hoverPoints}
    </svg>`;
  }

  function buildSidebarHTML(data, dashboardAPI) {
    const h = data.hammered;
    const a = data.auctions;
    const n = data.newItems;
    const s = data.sharedSessions;
    const shared = data.sharedSearches || [];
    const company = data.sasEmployeesSearches || [];

    let html = '';

    // ── Header ──
    html += `
      <div class="ext-sb__header">
        <span class="ext-sb__title">Live</span>
        <button class="ext-sb__toggle" title="Dölj">&#x25B6;</button>
      </div>
    `;

    // ── Hero KPIs ──
    if (h) {
      html += `<div class="ext-sb__section">`;
      if (h.r12) html += `
        <div class="ext-sb__kpi">
          <span class="ext-sb__kpi-label">R12</span>
          <span class="ext-sb__kpi-value">${fmtMSEK(h.r12)}</span>
        </div>`;
      if (h.ytd) html += `
        <div class="ext-sb__kpi">
          <span class="ext-sb__kpi-label">YTD</span>
          <span class="ext-sb__kpi-value">${fmtMSEK(h.ytd)}</span>
        </div>`;
      html += `</div>`;
    }

    // ── Sessions ──
    if (s?.buyers) {
      html += `
        <div class="ext-sb__section">
          <div class="ext-sb__sessions">
            <span class="ext-da-pulse"></span>
            <span class="ext-sb__kpi-value">${s.buyers.toLocaleString('sv-SE')}</span>
            <span class="ext-sb__kpi-label">köpare</span>
          </div>
          <div class="ext-sb__sub">${s.employees || 0} anställda online</div>
        </div>
      `;
    }

    // ── Sparklines ──
    if (h) {
      html += `<div class="ext-sb__section">`;
      if (h.average_price_by_day_last_week) {
        html += `
          <div class="ext-sb__spark-row">
            <div class="ext-sb__spark-label">Snittpris 7d</div>
            ${sidebarSparkline(h.average_price_by_day_last_week, 160, 28, v => formatSEK(Math.round(v)) + ' kr')}
            <div class="ext-sb__spark-value">${formatSEK(h.average_price_today || 0)} SEK</div>
          </div>`;
      }
      if (a?.published_by_week) {
        html += `
          <div class="ext-sb__spark-row">
            <div class="ext-sb__spark-label">Publicering 12v</div>
            ${sidebarSparkline(a.published_by_week, 160, 28, v => Math.round(v) + ' st')}
            <div class="ext-sb__spark-value">${a.published_last_seven_days_average || 0}/dag</div>
          </div>`;
      }
      if (n?.new_items_by_week) {
        html += `
          <div class="ext-sb__spark-row">
            <div class="ext-sb__spark-label">Inleverans 12v</div>
            ${sidebarSparkline(n.new_items_by_week, 160, 28, v => Math.round(v) + ' st')}
            <div class="ext-sb__spark-value">${n.work_day_average || 0}/dag</div>
          </div>`;
      }
      if (h.sum_by_week) {
        html += `
          <div class="ext-sb__spark-row">
            <div class="ext-sb__spark-label">Omsättning 12v</div>
            ${sidebarSparkline(h.sum_by_week, 160, 28, v => formatSEK(Math.round(v)) + ' kr')}
            <div class="ext-sb__spark-value">${formatSEK(h.last_seven_days_average || 0)}/dag</div>
          </div>`;
      }
      html += `</div>`;
    }

    // ── Pipeline health pills ──
    const pipeline = dashboardAPI.computePipelineHealth(data);
    const reserve = dashboardAPI.computeReserveCoverage(data);
    const balance = dashboardAPI.computeIntakeOutputBalance(data);

    if (pipeline) {
      const relistCls = pipeline.relistRatio < 20 ? 'green' : pipeline.relistRatio < 35 ? 'amber' : 'red';
      const reserveCls = reserve && reserve.rate > 40 ? 'green' : reserve && reserve.rate > 20 ? 'amber' : 'red';
      const balanceCls = !balance ? 'muted' : balance.status === 'balanced' ? 'green' : balance.status === 'growing' ? 'amber' : 'blue';
      const balanceText = !balance ? '—' : balance.status === 'growing' ? `+${pipeline.backlogGrowth}/dag` : balance.status === 'shrinking' ? `${pipeline.backlogGrowth}/dag` : 'Balanserad';

      html += `
        <div class="ext-sb__section">
          <div class="ext-sb__section-title">PIPELINE</div>
          <div class="ext-sb__pills">
            <span class="ext-sb__pill ext-sb__pill--${relistCls}">${pipeline.relistRatio}% omlistat</span>
            ${reserve ? `<span class="ext-sb__pill ext-sb__pill--${reserveCls}">${reserve.rate}% reserv</span>` : ''}
            <span class="ext-sb__pill ext-sb__pill--${balanceCls}">${balanceText}</span>
          </div>
        </div>
      `;
    }

    // ── Live searches ──
    const allSearches = [...shared, ...company];
    if (allSearches.length > 0) {
      const zeroResults = allSearches.filter(s => s.count === 0 && !s.ended);
      const activeSearches = allSearches.filter(s => s.count > 0 && !s.ended).sort((a, b) => b.count - a.count).slice(0, 8);

      let searchItems = '';

      if (zeroResults.length > 0) {
        searchItems += `<div class="ext-sb__search-group">Nollresultat</div>`;
        for (const s of zeroResults.slice(0, 5)) {
          searchItems += `<div class="ext-sb__search ext-sb__search--zero">${escapeHTML(s.query)}<span>0</span></div>`;
        }
      }

      if (activeSearches.length > 0) {
        searchItems += `<div class="ext-sb__search-group">Populärt</div>`;
        for (const s of activeSearches) {
          searchItems += `<div class="ext-sb__search">${escapeHTML(s.query)}<span>${s.count.toLocaleString('sv-SE')}</span></div>`;
        }
      }

      if (searchItems) {
        html += `
          <div class="ext-sb__section ext-sb__section--scroll">
            <div class="ext-sb__section-title">SÖKNINGAR</div>
            <div class="ext-sb__searches">${searchItems}</div>
          </div>
        `;
      }
    }

    // ── Footer ──
    const now = new Date();
    const timeStr = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
    html += `<div class="ext-sb__footer">Uppdaterad ${timeStr}</div>`;

    return html;
  }

  function createDashboardSidebar(data, dashboardAPI) {
    const sidebar = document.createElement('aside');
    sidebar.className = 'ext-sb';
    sidebar.id = 'ext-dashboard-sidebar';
    sidebar.innerHTML = buildSidebarHTML(data, dashboardAPI);
    document.body.appendChild(sidebar);

    // Reserve space on the right for the panel
    document.body.classList.add('ext-has-sidebar');

    // Restore collapsed state. Panel is right-anchored: collapsed shows ◀
    // ("show"), expanded shows ▶ ("hide → slide off the right edge").
    chrome.storage.sync.get('sidebarCollapsed', (result) => {
      if (result.sidebarCollapsed) {
        sidebar.classList.add('ext-sb--collapsed');
        document.body.classList.add('ext-sidebar-collapsed');
        const btn = sidebar.querySelector('.ext-sb__toggle');
        if (btn) btn.innerHTML = '&#x25C0;';
      }
    });

    // Toggle handler
    sidebar.addEventListener('click', (e) => {
      const btn = e.target.closest('.ext-sb__toggle');
      if (!btn) return;

      const isCollapsed = sidebar.classList.toggle('ext-sb--collapsed');
      document.body.classList.toggle('ext-sidebar-collapsed', isCollapsed);
      btn.innerHTML = isCollapsed ? '&#x25C0;' : '&#x25B6;';
      chrome.storage.sync.set({ sidebarCollapsed: isCollapsed });
    });
  }

  function refreshSidebarContent(data, dashboardAPI) {
    const sidebar = document.getElementById('ext-dashboard-sidebar');
    if (!sidebar) return;
    // Preserve collapsed state
    const isCollapsed = sidebar.classList.contains('ext-sb--collapsed');
    sidebar.innerHTML = buildSidebarHTML(data, dashboardAPI);
    if (isCollapsed) {
      sidebar.classList.add('ext-sb--collapsed');
      const btn = sidebar.querySelector('.ext-sb__toggle');
      if (btn) btn.innerHTML = '&#x25C0;'; // collapsed on the right → ◀ "show"
    }
  }

  // ─── 7. Enhanced Comment Feed ──────────────────────────────────────

  function renderCommentFeed() {
    const comments = scrapeComments();
    if (comments.length === 0) return;

    const feedHTML = comments.map(c => {
      const initials = getInitials(c.employee);
      const avatarColor = getAvatarColor(c.employee);
      const relTime = relativeTimestamp(c.postedAt);
      const badge = entityBadgeHTML(c.entityType);
      const truncatedBody = c.body.length > 140 ? c.body.substring(0, 140) + '...' : c.body;

      return `
        <div class="ext-comment-item" data-href="${escapeHTML(safeHref(c.commentedHref))}">
          <div class="ext-comment-item__avatar" style="background: ${avatarColor};">${escapeHTML(initials)}</div>
          <div class="ext-comment-item__content">
            <div class="ext-comment-item__header">
              <span class="ext-comment-item__name">${escapeHTML(c.employee)}</span>
              ${badge}
              <span class="ext-comment-item__time">${escapeHTML(relTime)}</span>
            </div>
            <div class="ext-comment-item__entity-text">${escapeHTML(c.commentedText)}</div>
            <div class="ext-comment-item__body">${escapeHTML(truncatedBody)}</div>
          </div>
        </div>
      `;
    }).join('');

    const feed = document.createElement('div');
    feed.className = 'ext-comment-feed ext-animate-in';
    feed.innerHTML = `
      <div class="ext-comment-feed__header">
        <span class="ext-comment-feed__title">
          <i class="icon fas fa-comments" style="opacity: 0.5; margin-right: 6px;"></i>
          Senaste kommentarer
        </span>
        <a class="ext-comment-feed__viewall" href="/admin/sas/comments">Visa alla &raquo;</a>
      </div>
      <div class="ext-comment-feed__list">
        ${feedHTML}
      </div>
    `;

    // Click handler: navigate to entity unless user clicked an inner link
    feed.addEventListener('click', function(e) {
      if (e.target.closest('a')) return;
      const item = e.target.closest('.ext-comment-item');
      if (item && item.dataset.href) {
        window.location.href = item.dataset.href;
      }
    });

    // Insert above the original "Allas kommentarer" section
    const origSection = document.querySelector('#comments');
    if (origSection) {
      // Find the parent .well that contains the "Allas kommentarer" heading
      const parentWell = origSection.closest('.well');
      if (parentWell) {
        parentWell.parentNode.insertBefore(feed, parentWell);
        // Hide the original section
        parentWell.style.display = 'none';
      }
    }

    // Also hide "Mina kommentarer" section (the other .well next to it)
    const allWells = document.querySelectorAll('.well');
    allWells.forEach(well => {
      const heading = well.querySelector('h3');
      if (heading && /Mina kommentarer/.test(heading.textContent)) {
        well.style.display = 'none';
      }
    });
  }

  // ─── 8. Publication Queue Scanner ────────────────────────────────

  // Scan logic runs in background service worker (publication-scanner-bg.js).
  // Dashboard only reads cached results and renders them.
  const PUB_SCAN_CACHE_KEY = 'publicationScanResults';
  const PUB_SCAN_LOCAL_WHITELIST_KEY = 'pubScanLocalWhitelist'; // { word: true } — instant local mirror of confirmed words
  const PUB_SCAN_RESULT_VERSION = 8; // must match publication-scanner-bg.js
  const PUB_SCAN_HIGH_VALUE = 3000;  // SEK — same as HIGH_VALUE in modules/pubscan-rules.js

  // The wrapper <div> around Auctionet's "Datainsikter" <h2> + #statistics
  // Metabase embed. Our widgets are inserted ABOVE this so the useful info
  // (scanner, warehouse) sits at the top of the page.
  function getDatainsikterWrapper() {
    const stats = document.getElementById('statistics');
    return stats ? stats.parentElement : null;
  }

  // Insert one of our widgets just before the Datainsikter wrapper, keeping a
  // stable order among our own widgets (warehouse above scanner, etc.).
  function insertAboveDatainsikter(node) {
    const wrapper = getDatainsikterWrapper();
    if (wrapper && wrapper.parentNode) {
      wrapper.parentNode.insertBefore(node, wrapper);
      return true;
    }
    // Fallback: top of the main view.
    const view = document.querySelector('.view');
    if (view) { view.insertBefore(node, view.firstChild); return true; }
    return false;
  }

  // ─── Collapsible "Datainsikter" (Auctionet's Metabase embed) ────────
  // The embed is a ~2000px-tall iframe that dominates the page but isn't
  // useful for everyday work. Inject a toggle into Auctionet's <h2> heading
  // and collapse the #statistics block. Collapsed by default; state persists.
  const DATAINSIKTER_COLLAPSED_KEY = 'datainsikterCollapsed';

  async function makeDatainsikterCollapsible() {
    const stats = document.getElementById('statistics');
    if (!stats) return;
    // Find Auctionet's "Datainsikter" heading (the <h2> sibling above #statistics).
    const wrapper = stats.parentElement;
    const heading = wrapper && wrapper.querySelector('h2');
    if (!heading || heading.dataset.extCollapsible) return; // already wired
    heading.dataset.extCollapsible = '1';

    // Restore persisted state — default to collapsed.
    let collapsed = true;
    try {
      const stored = await new Promise(resolve =>
        chrome.storage.sync.get(DATAINSIKTER_COLLAPSED_KEY, r => resolve(r[DATAINSIKTER_COLLAPSED_KEY])));
      if (stored === false) collapsed = false;
    } catch (e) { /* default collapsed */ }

    // Build the toggle and make the whole heading clickable.
    const arrow = document.createElement('span');
    arrow.className = 'ext-datainsikter-toggle';
    heading.appendChild(arrow);
    heading.style.cursor = 'pointer';
    heading.style.userSelect = 'none';

    const apply = (isCollapsed) => {
      stats.style.display = isCollapsed ? 'none' : '';
      arrow.textContent = isCollapsed ? '▸' : '▾';
      arrow.title = isCollapsed ? 'Visa Datainsikter' : 'Dölj Datainsikter';
    };
    apply(collapsed);

    heading.addEventListener('click', () => {
      collapsed = !collapsed;
      apply(collapsed);
      try { chrome.storage.sync.set({ [DATAINSIKTER_COLLAPSED_KEY]: collapsed }); } catch (e) { /* ignore */ }
    });
  }

  // Place the scanner just after the warehouse widget if it exists (both above
  // Datainsikter), otherwise above the Datainsikter wrapper directly.
  function insertPublicationContainer(node) {
    const after = document.querySelector('.ext-warehouse')
      || document.querySelector('.ext-inventory')
      || document.querySelector('.ext-pipeline');
    if (after && after.parentNode) {
      after.parentNode.insertBefore(node, after.nextSibling);
      return true;
    }
    return insertAboveDatainsikter(node);
  }

  // Tint the "Publicerbara föremål" nav link while items need work before
  // publishing (red if anything blocks, amber if only fixes), with the count
  // and a jump to the card.
  function updatePublishableNavLink(blockCount, fixCount) {
    const navLink = document.querySelector('a[href="/admin/sas/publishables"]');
    if (!navLink) return;
    navLink.querySelector('.ext-pubscan-nav-badge')?.remove();
    navLink.querySelector('.ext-pubscan-nav-arrow')?.remove();
    const icon = navLink.querySelector('i');
    const n = blockCount + fixCount;
    if (!n) {
      navLink.style.color = '';
      navLink.style.fontWeight = '';
      if (icon) icon.style.color = '';
      return;
    }
    const color = blockCount ? 'var(--aet-red)' : 'var(--aet-amber-deep)';
    navLink.style.color = color;
    navLink.style.fontWeight = '600';
    if (icon) icon.style.color = color;

    const badge = document.createElement('span');
    badge.className = 'ext-pubscan-nav-badge';
    badge.textContent = ` (${n})`;
    badge.title = `${n} föremål att åtgärda före publicering`;
    badge.style.cssText = `font-size: 11px; color: ${color}; font-variant-numeric: tabular-nums;`;
    navLink.appendChild(badge);

    const arrow = document.createElement('span');
    arrow.className = 'ext-pubscan-nav-arrow';
    arrow.textContent = ' ↓';
    arrow.title = 'Visa publiceringskontrollen';
    arrow.style.cssText = 'cursor: pointer; font-size: 14px; color: var(--aet-blue); font-weight: 900;';
    arrow.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById('ext-pubscan')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    navLink.appendChild(arrow);
  }

  // The "Högvärde med fel" KPI tile follows the card's own count (which knows
  // about ignored items and approved words) once the card has rendered. The
  // count is kept for a tile that is made after the card has counted.
  let lastHighValueCount = null;
  function updateHighValueKpi(count) {
    lastHighValueCount = count;
    const tile = document.querySelector('.ext-kpi-card[href="#ext-pubscan"]');
    if (!tile) return;
    const num = tile.querySelector('.ext-kpi-card__count');
    if (num) num.textContent = count;
    tile.style.display = count ? '' : 'none';
    if (!tile.dataset.extWired) {
      tile.dataset.extWired = '1';
      tile.addEventListener('click', () => pubscanCard?.showTab('todo'));
    }
    syncKpiRows(tile.closest('.ext-kpi-container'));
  }

  // A KPI row (and the whole block) with no visible tile is hidden, so a
  // hidden "Högvärde med fel" tile never leaves an empty "Insikter" heading.
  function syncKpiRows(container) {
    if (!container) return;
    const anyShown = el => [...el.querySelectorAll('.ext-kpi-card')].some(c => c.style.display !== 'none');
    container.querySelectorAll('.ext-kpi-insights').forEach(row => { row.style.display = anyShown(row) ? '' : 'none'; });
    container.style.display = anyShown(container) ? '' : 'none';
  }

  // ─── Publication Scanner: the card ────────────────────────────
  // Rendering and interaction live in modules/pubscan-card.js. This file only
  // places the card, feeds it scan results and forwards progress.

  let pubscanCard = null;
  let pubscanCardPromise = null;

  function getPubscanCard() {
    if (pubscanCardPromise) return pubscanCardPromise;
    pubscanCardPromise = (async () => {
      const container = document.createElement('div');
      container.className = 'ext-pubscan ext-animate-in';
      container.id = 'ext-pubscan';
      if (!insertPublicationContainer(container)) { pubscanCardPromise = null; return null; }
      const { createPubscanCard } = await import(chrome.runtime.getURL('modules/pubscan-card.js'));
      pubscanCard = createPubscanCard(container, {
        storage: {
          get: async keys => { try { return extensionAlive() ? await chrome.storage.local.get(keys) : {}; } catch (e) { return {}; } },
          set: async obj => { try { if (extensionAlive()) await chrome.storage.local.set(obj); } catch (e) { /* stale context */ } },
          remove: async keys => { try { if (extensionAlive()) await chrome.storage.local.remove(keys); } catch (e) { /* stale context */ } },
        },
        send: safeSendMessage,
        employee: getCurrentEmployeeName,
        openWordlist: openWordlistReview,
        runScan: triggerPublicationScan,
        updateNav: (block, fix, highValue) => {
          updatePublishableNavLink(block, fix);
          updateHighValueKpi(highValue);
        },
      });
      return pubscanCard;
    })();
    return pubscanCardPromise;
  }

  async function loadScanCache() {
    if (!extensionAlive()) return null;
    try { return (await chrome.storage.local.get(PUB_SCAN_CACHE_KEY))[PUB_SCAN_CACHE_KEY] || null; }
    catch (e) { return null; }
  }

  async function showLatestScan() {
    const card = await getPubscanCard();
    if (!card) return;
    const cached = await loadScanCache();
    if (cached && cached._version === PUB_SCAN_RESULT_VERSION) await card.render(cached);
    else card.empty();
  }

  function triggerPublicationScan() {
    getPubscanCard().then(card => card?.progress('Startar kontrollen…'));
    safeSendMessage({ type: 'run-publication-scan' });
  }

  // ─── "Granska ordlista" — whitelist review modal ────────────────────
  async function openWordlistReview() {
    // Remove any existing modal
    document.querySelector('.ext-wordlist-overlay')?.remove();

    const overlay = document.createElement('div');
    overlay.className = 'ext-wordlist-overlay';
    overlay.innerHTML = `
      <div class="ext-wordlist-modal">
        <div class="ext-wordlist-header">
          <span class="ext-wordlist-title">Ordlista – godkända stavningar</span>
          <button class="ext-wordlist-close" title="Stäng">✕</button>
        </div>
        <div class="ext-wordlist-body"><div class="ext-wordlist-loading">Hämtar ordlistan…</div></div>
      </div>
    `;
    document.body.appendChild(overlay);

    const close = () => overlay.remove();
    overlay.querySelector('.ext-wordlist-close').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function esc(e) {
      if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); }
    });

    const body = overlay.querySelector('.ext-wordlist-body');
    const resp = await safeSendMessage({ type: 'spellcheck-fetch', method: 'GET', path: '/whitelist?status=all' });
    const rows = (resp?.success && Array.isArray(resp.data)) ? resp.data : null;
    if (!rows) {
      body.innerHTML = '<div class="ext-wordlist-empty">Kunde inte hämta ordlistan just nu. Försök igen om en stund.</div>';
      return;
    }
    renderWordlistRows(body, rows);
  }

  function renderWordlistRows(body, rows) {
    if (rows.length === 0) {
      body.innerHTML = '<div class="ext-wordlist-empty">Ordlistan är tom. Ord hamnar här när någon trycker ”Ordet är rätt” i publiceringskontrollen.</div>';
      return;
    }
    const order = { pending: 0, active: 1, rejected: 2 };
    const sorted = [...rows].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
    const statusBadge = (s) => {
      const map = {
        active: ['Aktiv', 'ext-wl-badge--active'],
        pending: ['Väntar', 'ext-wl-badge--pending'],
        rejected: ['Avvisad', 'ext-wl-badge--rejected']
      };
      const [label, cls] = map[s] || [s, ''];
      return `<span class="ext-wl-badge ${cls}">${label}</span>`;
    };
    const rowHTML = (r) => {
      const by = r.added_by ? ` · ${escapeHTML(r.added_by)}` : '';
      const cnt = r.ignore_count > 1 ? ` · ${r.ignore_count}×` : '';
      // Actions depend on current status.
      let actions = '';
      if (r.status !== 'active') actions += `<button class="ext-wl-act ext-wl-act--promote" data-word="${escapeHTML(r.word)}" data-to="active" title="Godkänn — sluta flagga överallt">✓ Godkänn</button>`;
      if (r.status !== 'rejected') actions += `<button class="ext-wl-act ext-wl-act--reject" data-word="${escapeHTML(r.word)}" data-to="rejected" title="Detta är ett riktigt stavfel — flagga igen">✕ Avvisa</button>`;
      return `
        <div class="ext-wl-row" data-word="${escapeHTML(r.word)}">
          <div class="ext-wl-main">
            <span class="ext-wl-word">${escapeHTML(r.word)}</span>
            ${statusBadge(r.status)}
            <span class="ext-wl-meta">${escapeHTML(String(by + cnt).replace(/^ · /, ''))}</span>
          </div>
          <div class="ext-wl-actions">${actions}</div>
        </div>
      `;
    };
    body.innerHTML = `<div class="ext-wordlist-list">${sorted.map(rowHTML).join('')}</div>`;

    body.querySelectorAll('.ext-wl-act').forEach(btn => {
      btn.addEventListener('click', async () => {
        const word = btn.dataset.word;
        const to = btn.dataset.to;
        btn.disabled = true;
        const resp = await safeSendMessage({
          type: 'spellcheck-fetch', method: 'POST', path: '/whitelist/status',
          body: { word, status: to }
        });
        if (resp?.success) {
          // Update local mirror: promoting → suppress here too; rejecting → un-suppress.
          try {
            const stored = await new Promise(resolve => chrome.storage.local.get(PUB_SCAN_LOCAL_WHITELIST_KEY, r => resolve(r[PUB_SCAN_LOCAL_WHITELIST_KEY])));
            const local = stored || {};
            if (to === 'active') local[word.toLowerCase()] = true;
            else delete local[word.toLowerCase()];
            await new Promise(resolve => chrome.storage.local.set({ [PUB_SCAN_LOCAL_WHITELIST_KEY]: local }, resolve));
          } catch (e) { /* optional */ }
          // Re-fetch and re-render so the row reflects the new status.
          const refreshed = await safeSendMessage({ type: 'spellcheck-fetch', method: 'GET', path: '/whitelist?status=all' });
          if (refreshed?.success && Array.isArray(refreshed.data)) renderWordlistRows(body, refreshed.data);
        } else {
          btn.disabled = false;
        }
      });
    });
  }

  async function initPublicationScanner() {
    try {
      await showLatestScan();
    } catch (e) {
      console.error('[AdminDashboard] Publication scanner init failed:', e);
      pubscanCard?.empty();
    }
  }

  // Background scan finished (or failed, or rechecked published items):
  // show the latest stored result.
  chrome.runtime.onMessage.addListener((message) => {
    if (!extensionAlive()) return;
    const t = message?.type;
    if (t === 'publication-scan-complete' || t === 'publication-scan-failed' || t === 'sticky-recheck-complete') {
      showLatestScan().catch(e => console.error('[AdminDashboard] Failed to render after scan:', e));
    }
  });

  // Scan progress from the background service worker ("Kontrollerar 12 av 62…").
  // The card keeps the current list on screen and shows progress in its header.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!extensionAlive()) return; // stale context after extension reload
    const progress = area === 'local' && changes.publicationScanProgress?.newValue;
    if (progress) getPubscanCard().then(card => card?.progress(progress));
  });

  // Coming back to the tab: recheck the item the reviewer just went to fix,
  // and rescan the queue after 10+ idle minutes (respects enablePubScanner).
  let pubScanLastVisible = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      pubscanCard?.onVisible();
      const idleMinutes = (Date.now() - pubScanLastVisible) / 60000;
      if (idleMinutes >= 10) safeSendMessage({ type: 'run-publication-scan', auto: true });
    }
    pubScanLastVisible = Date.now();
  });
  // Back button from the edit page can restore this page from the bfcache.
  window.addEventListener('pageshow', (e) => { if (e.persisted) pubscanCard?.onVisible(); });

  // ─── 9. Warehouse Cost Widget ────────────────────────────────────

  const WAREHOUSE_CACHE_KEY = 'warehouseCostCache';
  const WAREHOUSE_CACHE_TTL = 12 * 60 * 60 * 1000; // 12 hours
  const WAREHOUSE_FEE_PER_DAY = 100; // SEK

  async function fetchWarehouseCosts() {
    // Check cache first
    try {
      const cached = await new Promise(resolve => {
        chrome.storage.local.get(WAREHOUSE_CACHE_KEY, r => resolve(r[WAREHOUSE_CACHE_KEY]));
      });
      if (cached && (Date.now() - cached.timestamp) < WAREHOUSE_CACHE_TTL) {
        renderWarehouseCosts(cached, true);
        return;
      }
    } catch (e) { /* no cache, fetch fresh */ }

    // Show loading state
    renderWarehouseLoading();

    try {
      const result = await fetchSoldsPages('to_be_collected');

      const data = {
        timestamp: Date.now(),
        items: result.items,
        totalItems: result.totalItems,
        totalDays: result.totalDays
      };

      // Cache results
      chrome.storage.local.set({ [WAREHOUSE_CACHE_KEY]: data });
      renderWarehouseCosts(data, false);
    } catch (error) {
      console.error('[AdminDashboard] Warehouse cost fetch failed:', error);
      renderWarehouseError(error.message);
    }
  }

  async function fetchSoldsPages(filter) {
    const baseUrl = `/admin/sas/solds?filter=${filter}`;
    const firstPageHtml = await fetchPageHtml(baseUrl);

    const totalPages = detectTotalPages(firstPageHtml);

    // Parse first page
    const items = parseWarehouseTable(firstPageHtml);

    // Fetch remaining pages concurrently (batches of 5)
    if (totalPages > 1) {
      const pageNumbers = [];
      for (let p = 2; p <= totalPages; p++) pageNumbers.push(p);

      const batchSize = 5;
      for (let i = 0; i < pageNumbers.length; i += batchSize) {
        const batch = pageNumbers.slice(i, i + batchSize);
        const pages = await Promise.all(
          batch.map(p => fetchPageHtml(`${baseUrl}&page=${p}`))
        );
        pages.forEach(html => items.push(...parseWarehouseTable(html)));
      }
    }

    const totalDays = items.reduce((sum, item) => sum + item.auctionHouseDays, 0);
    return { totalItems: items.length, totalDays, items };
  }

  function detectTotalPages(html) {
    // Strategy 1: "Visar resultat 1 - 30 av 337" (handles &nbsp; as \u00a0)
    const normalized = html.replace(/&nbsp;/g, ' ').replace(/\u00a0/g, ' ');
    const resultMatch = normalized.match(/Visar resultat\s+\d+\s*[-–]\s*\d+\s+av\s+(\d[\d\s]*)/i);
    if (resultMatch) {
      const total = parseInt(resultMatch[1].replace(/\s/g, ''));
      if (total > 0) return Math.ceil(total / 30);
    }

    // Strategy 2: find highest page number in pagination links
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    let maxPage = 1;
    doc.querySelectorAll('a[href*="page="]').forEach(a => {
      const m = a.getAttribute('href').match(/page=(\d+)/);
      if (m) maxPage = Math.max(maxPage, parseInt(m[1]));
    });
    if (maxPage > 1) return maxPage;

    // Strategy 3: look for .pagination links with page numbers
    doc.querySelectorAll('.pagination a, .pagination span, nav a').forEach(el => {
      const num = parseInt(el.textContent.trim());
      if (!isNaN(num) && num > maxPage) maxPage = num;
    });

    return maxPage;
  }

  async function fetchPageHtml(url) {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.text();
  }

  function parseWarehouseTable(html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const table = doc.querySelector('table');
    if (!table) return [];

    // Auto-detect column indices from table headers
    let daysColIdx = -1;
    let sluttidColIdx = -1;
    const headers = table.querySelectorAll('thead th');
    headers.forEach((th, i) => {
      const text = th.textContent.trim().toLowerCase();
      if (text.includes('lagerdagar')) daysColIdx = i;
      if (text.includes('sluttid')) sluttidColIdx = i;
    });

    // Fallback: scan all cells for the "NN / NN" pattern if header detection failed
    const rows = table.querySelectorAll('tbody tr');
    if (daysColIdx === -1 && rows.length > 0) {
      const firstRowCells = rows[0].querySelectorAll('td');
      for (let i = 0; i < firstRowCells.length; i++) {
        if (/\d+\s*\/\s*\d+/.test(firstRowCells[i].textContent.trim())) {
          daysColIdx = i;
          break;
        }
      }
    }

    const items = [];
    rows.forEach(tr => {
      const cells = tr.querySelectorAll('td');
      if (cells.length < 2) return;

      const titleLink = tr.querySelector('a[href*="/items/"]');
      const title = titleLink ? titleLink.textContent.trim() : '';
      const url = titleLink ? titleLink.getAttribute('href') : '';

      // Warehouse days from detected column
      let auctionHouseDays = 0;
      if (daysColIdx >= 0 && cells[daysColIdx]) {
        const daysText = cells[daysColIdx].textContent.trim();
        const daysMatch = daysText.match(/(\d+)\s*\/\s*(\d+)/);
        if (daysMatch) auctionHouseDays = parseInt(daysMatch[1]);
      }

      // Sluttid (auction end date) from detected column
      let endDate = null;
      if (sluttidColIdx >= 0 && cells[sluttidColIdx]) {
        endDate = parseSwedishDate(cells[sluttidColIdx].textContent.trim());
      }

      let buyer = '';
      cells.forEach(cell => {
        const buyerLink = cell.querySelector('a[href*="/buyers/"]');
        if (buyerLink) buyer = buyerLink.textContent.trim();
      });

      items.push({ title, url, buyer, auctionHouseDays, endDate: endDate ? endDate.getTime() : null });
    });

    return items;
  }

  function parseSwedishDate(text) {
    // Handles "20 feb 2026 13:52" or "20 feb 2026 kl. 13:52" etc.
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, maj: 4, jun: 5, jul: 6, aug: 7, sep: 8, okt: 9, nov: 10, dec: 11 };
    const m = text.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})/);
    if (!m) return null;
    const monthIdx = months[m[2].toLowerCase()];
    if (monthIdx === undefined) return null;
    return new Date(parseInt(m[3]), monthIdx, parseInt(m[1]));
  }

  function renderWarehouseLoading() {
    let container = document.querySelector('.ext-warehouse');
    if (!container) {
      container = document.createElement('div');
      container.className = 'ext-warehouse ext-animate-in';
      if (!insertAboveDatainsikter(container)) return;
    }
    container.innerHTML = `
      <div class="ext-warehouse__loading">
        <div class="ext-warehouse__spinner"></div>
        <span>Hämtar lagerkostnader...</span>
      </div>
    `;
  }

  function renderWarehouseError(message) {
    const container = document.querySelector('.ext-warehouse');
    if (!container) return;
    container.innerHTML = `
      <div class="ext-warehouse__error">
        Kunde inte hämta data: ${escapeHTML(message)}
        <button class="ext-warehouse__retry">Försök igen</button>
      </div>
    `;
    container.querySelector('.ext-warehouse__retry').addEventListener('click', () => container.remove());
  }

  function renderWarehouseCosts(data, fromCache) {
    const allItems = data.items;
    const now = Date.now();
    const MS_PER_DAY = 86400000;

    function bucketStats(items) {
      const days = items.reduce((s, i) => s + i.auctionHouseDays, 0);
      return { count: items.length, days, cost: days * WAREHOUSE_FEE_PER_DAY };
    }

    const items30d = allItems.filter(i => i.endDate && (now - i.endDate) <= 30 * MS_PER_DAY);
    const items90d = allItems.filter(i => i.endDate && (now - i.endDate) <= 90 * MS_PER_DAY);

    const bucket30 = bucketStats(items30d);
    const bucket90 = bucketStats(items90d);
    const bucketAll = bucketStats(allItems);

    const cacheTime = new Date(data.timestamp);
    const timeStr = cacheTime.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
    const dateStr = cacheTime.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });

    let container = document.querySelector('.ext-warehouse');
    if (!container) {
      container = document.createElement('div');
      container.className = 'ext-warehouse ext-animate-in';
      if (!insertAboveDatainsikter(container)) return;
    }

    container.innerHTML = `
      <div class="ext-warehouse__card">
        <div class="ext-warehouse__primary">
          <div class="ext-warehouse__label">Lagerkostnader (30 dagar)</div>
          <div class="ext-warehouse__amount">${formatSEK(bucket30.cost)} SEK</div>
          <div class="ext-warehouse__detail">${bucket30.count} föremål · ${formatSEK(bucket30.days)} dagar</div>
        </div>
        <div class="ext-warehouse__secondary">
          <div class="ext-warehouse__sub">
            <span class="ext-warehouse__sub-label">90 dagar</span>
            <span class="ext-warehouse__sub-value">${formatSEK(bucket90.cost)} SEK</span>
            <span class="ext-warehouse__sub-detail">${bucket90.count} st · ${formatSEK(bucket90.days)}d</span>
          </div>
          <div class="ext-warehouse__sub">
            <span class="ext-warehouse__sub-label">Totalt</span>
            <span class="ext-warehouse__sub-value">${formatSEK(bucketAll.cost)} SEK</span>
            <span class="ext-warehouse__sub-detail">${bucketAll.count} st · ${formatSEK(bucketAll.days)}d</span>
          </div>
          <div class="ext-warehouse__meta">
            ${fromCache ? 'Cachad' : 'Uppd.'} ${dateStr} ${timeStr}
            <button class="ext-warehouse__refresh" title="Uppdatera">↻</button>
          </div>
        </div>
      </div>
    `;

    container.querySelector('.ext-warehouse__refresh')?.addEventListener('click', () => {
      chrome.storage.local.remove(WAREHOUSE_CACHE_KEY);
      fetchWarehouseCosts();
    });
  }

  // ─── Dashboard API initialization ──────────────────────────────────

  let _dashboardAPIInstance = null;

  async function initDashboardAPI() {
    try {
      const mod = await import(chrome.runtime.getURL('modules/dashboard-api.js'));
      _dashboardAPIInstance = new mod.DashboardAPI();
      const data = await _dashboardAPIInstance.fetchAll();
      if (data) {
        createDashboardSidebar(data, _dashboardAPIInstance);
        dashboardAPILastRefresh = Date.now();
      }
    } catch (e) {
      // Dashboard API unavailable — all features degrade gracefully
      console.warn('[AdminDashboard] Dashboard API init failed:', e.message);
    }
  }

  // Auto-refresh sidebar on tab visibility change
  let dashboardAPILastRefresh = 0;
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && _dashboardAPIInstance) {
      const idleMinutes = (Date.now() - dashboardAPILastRefresh) / 60000;
      if (idleMinutes >= 5) {
        dashboardAPILastRefresh = Date.now();
        const data = await _dashboardAPIInstance.fetchAll();
        if (data) refreshSidebarContent(data, _dashboardAPIInstance);
      }
    }
  });

  // ─── Initialize ───────────────────────────────────────────────────

  let hasRenderedKPI = false;
  let hasRenderedComments = false;
  let hasStartedWarehouseFetch = false;
  let hasStartedPublicationScan = false;
  let hasRenderedDashboardAPI = false;
  let hasMadeDatainsikterCollapsible = false;

  function tryRenderAll() {
    try {
      // KPI cards — built from "Viktiga påminnelser" reminder links plus
      // insight cards (daily goal, comments). Wait until at least one real
      // signal is present so we don't render an empty set on first paint.
      const kpiReady = document.querySelector('a[class*="test-requested-action"]') ||
                       document.querySelector('#comments ul.unstyled li.comment') ||
                       document.querySelector('.test-new-items');
      if (!hasRenderedKPI && kpiReady) {
        renderKPICards();
        hasRenderedKPI = true;
      }

      // Pipeline funnel, Pricing insights, Inventory health and the Cataloger
      // leaderboard were removed in the 2026 redesign: their data sources
      // (.auction-company-stats table, .well--nav-list counts, .test-cataloger-stats)
      // no longer exist on the page — those metrics now live in Auctionet's own
      // Metabase analytics embed (#statistics turbo-frame).

      // Comment feed — needs #comments with li.comment entries
      if (!hasRenderedComments && document.querySelector('#comments ul.unstyled li.comment')) {
        renderCommentFeed();
        hasRenderedComments = true;
      }

      // Make Auctionet's "Datainsikter" Metabase embed collapsible (collapsed
      // by default). Needs #statistics, which loads lazily via turbo-frame.
      if (!hasMadeDatainsikterCollapsible && document.getElementById('statistics')) {
        hasMadeDatainsikterCollapsible = true;
        makeDatainsikterCollapsible();
      }

      // Dashboard API sections — start after KPI cards are in place
      if (!hasRenderedDashboardAPI && hasRenderedKPI) {
        hasRenderedDashboardAPI = true;
        initDashboardAPI();
      }

      // Warehouse costs — start once the page has basic structure
      if (!hasStartedWarehouseFetch && hasRenderedKPI) {
        hasStartedWarehouseFetch = true;
        fetchWarehouseCosts();
      }

      // Publication scanner — start after warehouse widget is placed
      if (!hasStartedPublicationScan && hasStartedWarehouseFetch) {
        hasStartedPublicationScan = true;
        initPublicationScanner();
      }
    } catch (error) {
      console.error('[AdminDashboard] Render error:', error);
    }
  }

  function init() {

    // Render immediately with whatever is in the DOM
    tryRenderAll();

    // Watch for turbo-frames and other lazy content arriving.
    // Many sidebar counts and the cataloger table load lazily via turbo-frames
    // that only fire when scrolled into view or after a delay.
    const observer = new MutationObserver(() => {
      tryRenderAll();

      // Stop observing once everything has rendered
      if (hasRenderedKPI && hasRenderedComments && hasStartedWarehouseFetch &&
          hasStartedPublicationScan && hasRenderedDashboardAPI &&
          hasMadeDatainsikterCollapsible) {
        observer.disconnect();
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    // Also retry a few times quickly in case DOM settles after script runs
    setTimeout(tryRenderAll, 200);
    setTimeout(tryRenderAll, 600);
    setTimeout(tryRenderAll, 1500);

    // Safety: disconnect observer after 60s
    setTimeout(() => observer.disconnect(), 60000);
  }

  // Run when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
