import {
  POPUP_SECTION_IDS,
  PRICING_PAGE_URL,
  SERIES_COLORS,
  STATUS_PAGE_URL,
  STORAGE_KEYS,
  USAGE_PAGE_URL,
} from '../lib/constants.js';
import { evaluateBudgets } from '../lib/budget.js';
import { exportFileName, historyToCsv, historyToJson } from '../lib/exporter.js';
import { projectToday } from '../lib/forecast.js';
import { currencySymbol, formatMoney, formatRelativeTime, formatTokens, localDayKey } from '../lib/format.js';
import {
  compareMonths,
  compareToday,
  dailyAverage,
  estimateDepletion,
  firstRecordedDay,
  shiftDayKey,
  sortedDays,
} from '../lib/history.js';
import { applyDocumentLanguage, localizeDocument, t } from '../lib/i18n.js';
import { ensureCatalog } from '../lib/locales.js';
import { modelLabel } from '../lib/models.js';
import {
  describeWindows,
  formatUtcClock,
  isPeak,
  nextTransition,
  normalisePricing,
  utcMinutes,
} from '../lib/pricing.js';
import { mergeScrapedSnapshot, pickFreshBalance, scrapeFromPage } from '../lib/scrape.js';
import { getKeyRegistry, getSettings, getSnapshot, saveSettings, saveSnapshot } from '../lib/settings.js';

const el = (id) => document.getElementById(id);

const ui = {
  refresh: el('refresh'),
  updated: el('updated'),
  error: el('error'),
  errorText: el('error-text'),
  errorFix: el('error-fix'),
  status: el('status'),
  statusIcon: el('status-icon'),
  statusText: el('status-text'),
  balance: el('balance'),
  balanceDetail: el('balance-detail'),
  todayCost: el('today-cost'),
  todayTokens: el('today-tokens'),
  chart: el('chart'),
  chartTotal: el('chart-total'),
  chartLegend: el('chart-legend'),
  models: el('models'),
  modelsTotal: el('models-total'),
  modelList: el('model-list'),
  cacheNote: el('cache-note'),
  forecast: el('forecast'),
  forecastValue: el('forecast-value'),
  forecastNote: el('forecast-note'),
  compare: el('compare'),
  compareTodayDelta: el('compare-today-delta'),
  compareTodayNote: el('compare-today-note'),
  compareMonthDelta: el('compare-month-delta'),
  compareMonthNote: el('compare-month-note'),
  depletionRow: el('depletion-row'),
  depletionValue: el('depletion-value'),
  depletionNote: el('depletion-note'),
  historyRange: el('history-range'),
  exportCsv: el('export-csv'),
  exportJson: el('export-json'),
  exportNote: el('export-note'),
  budgets: el('budgets'),
  budgetList: el('budget-list'),
  pricingSource: el('pricing-source'),
  pricingToggle: el('pricing-toggle'),
  pricingState: el('pricing-state'),
  pricingNext: el('pricing-next'),
  pricingSchedule: el('pricing-schedule'),
  pricingList: el('pricing-list'),
  pricingCompact: el('pricing-compact'),
  pricingOffpeak: el('pricing-offpeak'),
  pricingFallback: el('pricing-fallback'),
  keySelected: el('key-selected'),
  keyClear: el('key-clear'),
  keyList: el('key-list'),
  keyEmpty: el('key-empty'),
  openUsage: el('open-usage'),
  openOptions: el('open-options'),
  renewSession: el('renew-session'),
  layout: el('layout'),
};

let settings = null;
/** Day-by-day ledger built from the API (`snapshot.ledger`) — never stored. */
let history = null;
let keyRegistry = null;
/** Response of the last `dsum:refresh` round (null before the first one). */
let lastRefresh = null;
/** True while the popup's own refresh is in flight (the worker can take seconds). */
let refreshingNow = false;
/** Transient page-scrape preview shown only while refresh() is running. */
let renderPreview = null;
/** Render coalescing: never let an older async render overwrite a newer one. */
let renderRequested = false;
let renderLoop = null;

init();

async function init() {
  // `t()` renders templates itself because Chrome drops the space that
  // follows a substituted value, so the catalog must be registered before the
  // first label is written.
  ensureCatalog();
  applyDocumentLanguage();
  localizeDocument();
  ui.openUsage.href = USAGE_PAGE_URL;
  ui.status.href = STATUS_PAGE_URL;
  ui.pricingSource.href = PRICING_PAGE_URL;
  // Peak hours change on the clock, not on a refresh: keep the tariff block
  // honest while the popup stays open.
  setInterval(() => {
    void renderPricing();
  }, 60 * 1000);
  ui.refresh.addEventListener('click', () => refresh(true));
  ui.openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());
  ui.errorFix.addEventListener('click', () => chrome.runtime.openOptionsPage());
  // A real page load on the origin is the only thing that (re)mints the WAF
  // token or writes `localStorage.userToken` back. The click IS the user
  // gesture, so the console tab opens in the foreground (the worker owns the
  // actual `tabs.create`); after that the refresh runs again on its own.
  ui.renewSession.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'dsum:open-session', userGesture: true }).catch(() => {});
    refresh(true);
  });
  ui.exportCsv.addEventListener('click', () => exportHistory('csv'));
  ui.exportJson.addEventListener('click', () => exportHistory('json'));
  // The compact/full switch lives in the panel header and is remembered.
  ui.pricingToggle.addEventListener('click', async () => {
    await saveSettings({ pricingCompact: !settings?.pricingCompact });
    await render();
  });

  ui.keyList.addEventListener('click', async (event) => {
    const item = event.target.closest('[data-key-id]');
    if (!item) return;
    await toggleKey(item.dataset.keyId);
  });
  ui.keyClear.addEventListener('click', async () => {
    await saveSettings({ selectedApiKeys: [] });
    await render();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.apiKeyRegistry) keyRegistry = changes.apiKeyRegistry.newValue || null;
    if (
      changes.settings ||
      changes.usageSnapshot ||
      changes.apiKeyRegistry ||
      changes.lastError
    ) {
      render();
    }
    else if (changes.serviceStatus) renderServiceStatus(changes.serviceStatus.newValue);
    else if (changes[STORAGE_KEYS.pricing]) void renderPricing();
  });


  // Ask the service worker for the current status so the indicator appears
  // immediately, even when the usage snapshot is still fresh.
  chrome.runtime.sendMessage({ type: 'dsum:status' }).catch(() => {});

  await render();
  const { snapshot } = await getSnapshot();
  // A stale snapshot is obvious; a *fresh-looking* one can still be wrong (the
  // WAF block keeps `updatedAt` moving through page scrapes), so the interval
  // here is short enough that opening the popup always means a lookup — and a
  // snapshot that was written from a page scrape is never treated as fresh.
  const isStale =
    !snapshot?.updatedAt || snapshot.scraped === true || Date.now() - snapshot.updatedAt > 60 * 1000;
  if (isStale) await refresh(false);
  else ui.refresh.classList.remove('is-busy');
}

/** Adds/removes one API key from the selection shared by chart and budget. */
async function toggleKey(id) {
  const current = settings?.selectedApiKeys || [];
  const next = current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id];
  await saveSettings({ selectedApiKeys: next });
  await render();
}

async function refresh(interactive) {
  ui.refresh.classList.add('is-busy');
  refreshingNow = true;
  renderPreview = null;
  await render();
  try {
    // The page scrape is NOT stored here. It only paints a quick preview: the
    // worker below owns the snapshot, and writing a scrape first meant its
    // "0" placeholders became the stored values whenever the page did not
    // render the Today row (the card then read "0 tokens" until a lucky round).
    const scraped = await scrapeFromPage();
    if (scraped.ok) {
      const current = await getSnapshot();
      const preview = mergeScrapedSnapshot(scraped.data, current.snapshot);
      renderPreview = { snapshot: preview, lastError: null };
      await render();
    }

    // Per-day / per-key numbers only exist in the console API, so always ask
    // the service worker for them (it reuses the scraped values when the API is
    // unavailable, and renews an expired WAF token when allowed). The response
    // is the authoritative result — re-reading storage alone would miss a WAF
    // block that the worker resolved to "cached".
    const result = await chrome.runtime.sendMessage({ type: 'dsum:refresh' }).catch(() => null);
    lastRefresh = result || null;
  } catch {
    // Service worker may be asleep — it wakes up for the message anyway.
  } finally {
    refreshingNow = false;
    renderPreview = null;
    ui.refresh.classList.remove('is-busy');
    await render();
  }
  if (interactive) ui.updated.textContent = t('statusUpdated', [formatRelativeTime(Date.now())]);
}

/** Merges the scraped page numbers into the stored snapshot. */
async function applyScrapedSnapshot(page) {
  const { snapshot } = await getSnapshot();
  // Same merge the service worker uses — the popup used to have its own copy
  // that silently dropped `todayCost`, leaving the card at $0.00.
  const next = mergeScrapedSnapshot(page, snapshot);
  await saveSnapshot(next, null);
}

// NOTE: `applyScrapedSnapshot()` is intentionally NOT called from `refresh()`.
// A page read is a *preview*: its parser returns 0 for any figure the page did
// not render (e.g. the Today row while the console sits on another period), and
// storing that overwrote the API's hourly token count for good.

/**
 * Serialises renders and coalesces bursts of storage events. Overlapping
 * async renders used to finish out of order, letting an older snapshot repaint
 * the popup after a newer balance had already arrived.
 */
function render() {
  renderRequested = true;
  if (!renderLoop) {
    renderLoop = (async () => {
      while (renderRequested) {
        renderRequested = false;
        await renderNow();
      }
    })().finally(() => {
      renderLoop = null;
    });
  }
  return renderLoop;
}

async function renderNow() {
  settings = await getSettings();
  const stored = await getSnapshot();
  // A page-scrape preview stays on screen while refresh() runs, but a balance
  // persisted by the worker in the meantime is newer and must win.
  const snapshot = renderPreview
    ? pickFreshBalance(renderPreview.snapshot, stored.snapshot)
    : stored.snapshot;
  const lastError = renderPreview ? renderPreview.lastError : stored.lastError;
  history = snapshot?.ledger || null;
  if (!keyRegistry) keyRegistry = await getKeyRegistry();
  const selected = selectedKeys(snapshot?.usage, settings);


  applyLayout(settings);
  renderStatus(snapshot, lastError);
  await renderServiceStatus();
  renderSummary(snapshot, selected);
  renderBudgets(snapshot, settings, selected.map((key) => key.id));
  await renderPricing();
  renderChart(snapshot, settings, selected);
  renderModels(snapshot);
  renderForecast(snapshot, settings);
  renderCompare(snapshot, settings);
  renderKeys(snapshot, settings, selected);
  renderExport(snapshot);
}

/**
 * Which tariff applies right now — peak or off-peak — and the per-model prices
 * of that tariff, taken from the pricing page (stored by the service worker,
 * re-read at most once a day). The schedule is evaluated locally, so the block
 * is correct without any network request when the popup opens.
 */
async function renderPricing() {
  const stored = (await chrome.storage.local.get(STORAGE_KEYS.pricing))[STORAGE_KEYS.pricing] || null;
  const pricing = normalisePricing(stored);
  const now = new Date();
  const peak = isPeak(now, pricing);
  const compact = Boolean(settings?.pricingCompact);

  ui.pricingToggle.classList.toggle('is-collapsed', compact);
  ui.pricingToggle.title = compact ? t('pricingExpand') : t('pricingCollapse');
  ui.pricingToggle.setAttribute('aria-label', ui.pricingToggle.title);
  ui.pricingSchedule.hidden = compact;
  ui.pricingList.hidden = compact;
  ui.pricingCompact.hidden = !compact;

  ui.pricingState.textContent = peak ? t('pricingStatePeak') : t('pricingStateOffPeak');
  ui.pricingState.classList.toggle('is-peak', peak);
  ui.pricingState.classList.toggle('is-offpeak', !peak);

  const transition = nextTransition(now, pricing);
  ui.pricingNext.textContent = transition
    ? t(transition.peak ? 'pricingStarts' : 'pricingUntil', [transitionLabel(transition.at, now)])
    : '';

  ui.pricingSchedule.textContent = t('pricingSchedule', [describeWindows(pricing.peakWindows)]);

  ui.pricingList.replaceChildren();
  ui.pricingCompact.replaceChildren();
  for (const model of pricing.models) {
    const tier = peak ? model.peak : model.offPeak;
    ui.pricingList.append(pricingRow(model, tier));
    ui.pricingCompact.append(pricingCompactRow(model, tier));
  }

  const notes = [t('pricingOffPeakRatio', [String(Math.round(pricing.offPeakRatio * 100))])];
  if (pricing.checkedAt) notes.push(t('statusUpdated', [formatRelativeTime(pricing.checkedAt)]));
  ui.pricingOffpeak.textContent = notes.join(' · ');

  // The built-in schedule is a safety net, and it must say so: showing yesterday's
  // prices without a hint would look like a fresh read of the page.
  const loaded = pricing.checkedAt > 0 && pricing.ok;
  ui.pricingFallback.hidden = loaded;
  ui.pricingFallback.textContent = loaded ? '' : t('pricingFallback');
}

/** One model row: the id, the unit and the three rates of the active tier. */
function pricingRow(model, tier) {
  const item = document.createElement('li');
  item.className = 'pricing-item';

  const head = document.createElement('div');
  head.className = 'pricing-item__head';

  const name = document.createElement('span');
  name.className = 'pricing-item__name';
  name.textContent = model.id;

  const unit = document.createElement('span');
  unit.className = 'pricing-item__unit';
  unit.textContent = t('pricingPerMillion');

  head.append(name, unit);

  const rates = document.createElement('div');
  rates.className = 'pricing-item__rates';
  const entries = [
    ['pricingHit', tier.hit],
    ['pricingMiss', tier.miss],
    ['pricingOutput', tier.out],
  ];
  for (const [labelKey, value] of entries) {
    const rate = document.createElement('span');
    rate.className = 'pricing-rate';

    const label = document.createElement('span');
    label.className = 'pricing-rate__label';
    label.textContent = t(labelKey);

    const amount = document.createElement('b');
    amount.textContent = formatPrice(value);

    rate.append(label, amount);
    rates.append(rate);
  }

  item.append(head, rates);
  return item;
}

/**
 * Compact row: `deepseek-flash  $0.003 / $0.15 / $0.60`. The order of the three
 * values is spelled out in the tooltip — labels would eat the whole width of a
 * 360 px popup.
 */
function pricingCompactRow(model, tier) {
  const item = document.createElement('li');
  item.className = 'pricing-row';

  const name = document.createElement('span');
  name.className = 'pricing-row__name';
  name.textContent = model.id;

  const rates = document.createElement('span');
  rates.className = 'pricing-row__rates';
  rates.textContent = [tier.hit, tier.miss, tier.out].map(formatPrice).join(' / ');
  rates.title = [
    t('pricingHit'),
    t('pricingMiss'),
    t('pricingOutput'),
    t('pricingPerMillion'),
  ].join(' · ');

  item.append(name, rates);
  return item;
}

/**
 * `$0.60` / `$0.003` — cents get two decimals, sub-cent prices keep the digits
 * the page shows, and float dust (`0.15000000000000002`) never reaches the UI.
 */
function formatPrice(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return '—';
  const text =
    parsed >= 0.1 ? parsed.toFixed(2) : parsed.toFixed(6).replace(/\.?0+$/, '');
  return `$${text}`;
}

/**
 * `10:00` for a boundary later today, `Mon 01:00` when it is another UTC day —
 * a bare clock would read as "in an hour" for a window that starts on Monday.
 */
function transitionLabel(at, now) {
  const date = new Date(at);
  const clock = formatUtcClock(utcMinutes(date));
  if (Math.floor(at / 86400000) === Math.floor(now.getTime() / 86400000)) return clock;
  let weekday = '';
  try {
    weekday = date.toLocaleDateString(chrome.i18n.getUILanguage(), {
      weekday: 'short',
      timeZone: 'UTC',
    });
  } catch {
    weekday = '';
  }
  return weekday ? `${weekday} ${clock}` : clock;
}

/** Per-model spend for the aggregation window, plus the prompt-cache savings. */
function renderModels(snapshot) {
  const usage = snapshot?.usage;
  const stats = usage?.models;
  const models = Array.isArray(stats?.models) ? stats.models : [];
  const currency = usage?.currency || 'USD';

  ui.modelList.replaceChildren();
  ui.cacheNote.hidden = true;
  ui.cacheNote.textContent = '';
  ui.models.hidden = models.length === 0;
  ui.modelsTotal.textContent = '';
  if (!models.length) return;

  const total = models.reduce((sum, entry) => sum + entry.cost, 0) || 1;
  ui.modelsTotal.textContent = formatMoney(total, currency, { decimals: settings.showDecimals });

  for (const entry of models) {
    const item = document.createElement('li');
    item.className = 'model-item';

    const head = document.createElement('div');
    head.className = 'model-item__head';

    const name = document.createElement('span');
    name.className = 'model-item__name';
    name.textContent = modelLabel(entry.model);

    const cost = document.createElement('span');
    cost.className = 'model-item__cost';
    cost.textContent = formatMoney(entry.cost, currency, { decimals: settings.showDecimals });

    const meta = document.createElement('span');
    meta.className = 'model-item__meta';
    meta.textContent = t('modelMeta', [
      formatTokens(entry.tokens),
      String(Math.round((entry.cost / total) * 100)),
    ]);

    head.append(name, cost);

    const track = document.createElement('div');
    track.className = 'model-item__track';
    const fill = document.createElement('div');
    fill.className = 'model-item__fill';
    fill.style.width = `${Math.max(1, Math.round((entry.cost / total) * 100))}%`;
    track.append(fill);

    item.append(head, track, meta);
    ui.modelList.append(item);
  }

  const cache = stats?.cache;
  if (cache && cache.promptTokens > 0) {
    ui.cacheNote.hidden = false;
    ui.cacheNote.textContent = t('cacheNote', [
      String(Math.round(cache.hitRate * 100)),
      formatMoney(cache.saved, currency, { decimals: settings.showDecimals }),
    ]);
  }
}

/** Projected spend for the whole day, from the pace so far today. */
function renderForecast(snapshot, currentSettings) {
  const usage = snapshot?.usage;
  const todayCost = Number(usage?.todayCost) || 0;
  if (!usage || !snapshot?.todayKey || snapshot.todayKey !== localDayKey() || todayCost <= 0) {
    ui.forecast.hidden = true;
    return;
  }

  const forecast = projectToday(todayCost, new Date(), {
    windowCost: usage.priorDaysCost ?? Math.max(0, (usage.windowCost || 0) - todayCost),
    windowDays: currentSettings.windowDays,
  });
  if (forecast.tooEarly) {
    ui.forecast.hidden = true;
    return;
  }

  ui.forecast.hidden = false;
  ui.forecastValue.textContent = formatMoney(forecast.projected, usage.currency, {
    decimals: settings.showDecimals,
  });

  const notes = [
    t('forecastRemaining', [formatMoney(Math.max(0, forecast.projected - todayCost), usage.currency)]),
  ];
  if (forecast.baseline > 0 && forecast.ratio > 0) {
    notes.push(t('forecastVsAverage', [`${Math.round(forecast.ratio * 100)}%`]));
  }
  ui.forecastNote.textContent = notes.join(' · ');
}

/**
 * Today vs. yesterday and this month vs. the previous one, both from the
 * API-built ledger, plus the "balance runs out on …" estimate. The whole block
 * hides when the ledger has nothing to compare.
 */
function renderCompare(snapshot, currentSettings) {
  const usage = snapshot?.usage;
  const todayKey = localDayKey();
  const days = sortedDays(history || {});
  const currency = history?.currency || usage?.currency || 'USD';
  const money = (value) => formatMoney(value, currency, { decimals: currentSettings.showDecimals });

  ui.compare.hidden = true;
  ui.historyRange.textContent = '';
  ui.depletionRow.hidden = true;
  if (!days.length) return;

  const today = compareToday(usage, history, todayKey);
  const months = compareMonths(history, todayKey);

  const showToday = today.comparable;
  const showMonth = currentSettings.showMonthComparison && months.comparable;
  const depletion = currentSettings.showDepletion
    ? estimateDepletion(snapshot?.balance?.total, averageForDepletion(currentSettings, todayKey), todayKey)
    : null;

  if (!showToday && !showMonth && !depletion) return;

  ui.compare.hidden = false;
  ui.historyRange.textContent = t('historyRange', [
    firstRecordedDay(history) || '—',
    String(days.length),
  ]).trim();

  // Today vs. yesterday.
  ui.compareTodayDelta.closest('.compare__item').hidden = !showToday;
  if (showToday) {
    setDelta(ui.compareTodayDelta, today.todayCost, today.yesterday, money);
    // No baseline (yesterday spent nothing) → nothing to compare against, so
    // the "(±0%)"/"(—)" tail would only be noise.
    const change = today.ratio ? signedPercent(today.ratio) : '';
    ui.compareTodayNote.textContent = t('compareTodayNote', [
      `${money(today.yesterday)} → ${money(today.todayCost)}`,
      change || '—',
    ]).trim();
  }

  // This month (so far) vs. the same days of the previous month — comparing a
  // partial month with a whole month would always look like a drop.
  ui.compareMonthDelta.closest('.compare__item').hidden = !showMonth;
  if (showMonth) {
    setDelta(ui.compareMonthDelta, months.sameDaysCurrent, months.sameDaysPrevious, money);
    ui.compareMonthNote.textContent = t('compareMonthNote', [
      `${money(months.sameDaysPrevious)} → ${money(months.sameDaysCurrent)}`,
      String(Number(todayKey.slice(8, 10))),
      signedPercent(months.sameDaysRatio),
    ]).trim();
  }

  // Balance depletion. A date is not "bad news" on its own: red only when it
  // is imminent (≤ 3 days), muted otherwise. `is-up` is the red modifier here.
  if (depletion) {
    ui.depletionRow.hidden = false;
    ui.depletionValue.textContent = depletion.depleted
      ? t('depletionNow')
      : formatDate(depletion.runsOutOn);
    ui.depletionValue.classList.remove('is-up', 'is-down', 'is-flat');
    ui.depletionValue.classList.add(depletion.daysLeft <= 3 ? 'is-up' : 'is-flat');
    ui.depletionNote.textContent = t('depletionNote', [
      String(depletion.daysLeft),
      money(depletion.perDay),
    ]).trim();
  }
}

/** Average daily spend over the configured depletion window (0 = whole ledger). */
function averageForDepletion(currentSettings, todayKey) {
  const windowDays = Number(currentSettings.depletionWindowDays) || 0;
  const from = windowDays > 0 ? shiftDayKey(todayKey, -windowDays) : null;
  return dailyAverage(history, { from, to: shiftDayKey(todayKey, -1) }).average;
}

/** Colours the delta red for growth, green for a drop, muted for no change. */
function setDelta(node, current, previous, money) {
  const diff = (Number(current) || 0) - (Number(previous) || 0);
  node.classList.remove('is-up', 'is-down', 'is-flat');
  if (!previous) {
    node.classList.add('is-flat');
    node.textContent = money(current);
    return;
  }
  node.classList.add(diff > 0 ? 'is-up' : diff < 0 ? 'is-down' : 'is-flat');
  const sign = diff > 0 ? '+' : diff < 0 ? '−' : '';
  node.textContent = `${sign}${money(Math.abs(diff))}`;
}

/** `1.25` → "+25%", `0.6` → "−40%", no change → "±0%". */
function signedPercent(ratio) {
  const percent = Math.round((Number(ratio) - 1) * 100);
  if (!Number.isFinite(percent) || percent === 0) return '±0%';
  return `${percent > 0 ? '+' : '−'}${Math.abs(percent)}%`;
}

/** `2026-11-24` → a locale-agnostic short date (`24 Nov 2026`). */
function formatDate(dayKey) {
  const [year, month, day] = String(dayKey).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  try {
    return date.toLocaleDateString(chrome.i18n.getUILanguage(), {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return dayKey;
  }
}

/** How many days of the ledger the export buttons can offer. */
function renderExport(snapshot) {
  const days = sortedDays(history || {}).length;
  ui.exportNote.textContent = days
    ? t('exportNote', [String(days)])
    : t('exportEmpty');
  ui.exportCsv.disabled = days === 0 && !snapshot?.usage;
  ui.exportJson.disabled = ui.exportCsv.disabled;
}

/** Downloads the history as CSV or JSON through a temporary blob URL. */
async function exportHistory(format) {
  const { snapshot } = await getSnapshot();
  const ledger = snapshot?.ledger || null;
  const todayKey = localDayKey();
  const payload =
    format === 'csv'
      ? historyToCsv(ledger, { usage: snapshot?.usage, todayKey })
      : historyToJson(ledger, { usage: snapshot?.usage, balance: snapshot?.balance, todayKey });
  const type = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';

  const blob = new Blob([payload], { type });
  const url = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url,
      filename: exportFileName(format, todayKey),
      saveAs: false,
    });
  } catch (error) {
    // `downloads` permission missing or blocked — fall back to an `<a download>`.
    console.warn('[DeepSeek Usage] download failed, using an anchor:', error?.message || error);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = exportFileName(format, todayKey);
    anchor.click();
  } finally {
    // Give the browser a moment to start the download before revoking.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

/** `{ id: HTMLElement }` — the wrappers that can be reordered and hidden. */
function sectionWrappers() {
  return new Map(
    [...ui.layout.querySelectorAll('.section-wrap')].map((node) => [node.dataset.section, node]),
  );
}

/** Applies the stored order and visibility to the popup sections. */
function applyLayout(currentSettings) {
  const hidden = new Set(currentSettings?.popupHidden || []);
  const order = currentSettings?.popupSections?.length ? currentSettings.popupSections : POPUP_SECTION_IDS;
  const wrappers = sectionWrappers();

  for (const id of order) {
    const node = wrappers.get(id);
    if (!node) continue;
    node.hidden = hidden.has(id);
    ui.layout.append(node);
  }
  // Sections stored before an update still get appended after the known ones.
  for (const [id, node] of wrappers) {
    if (!order.includes(id)) node.hidden = hidden.has(id);
  }
}

function selectedKeys(usage, currentSettings) {
  const ids = currentSettings?.selectedApiKeys || [];
  if (!usage?.keys?.length) return [];
  return ids.map((id) => usage.keys.find((key) => key.id === id || key.name === id)).filter(Boolean);
}

function renderStatus(snapshot, lastError) {
  // A refresh round can take seconds (the ledger walks a year of history), and
  // the previous round's error is still in storage meanwhile. Painting it made
  // the popup flash "No DeepSeek session found" on open even though the worker
  // was already repairing it.
  if (refreshingNow) {
    ui.error.hidden = true;
    ui.renewSession.hidden = true;
    ui.updated.textContent = t('popupLoading');
    return;
  }

  // A WAF block is not something the user must fix: cached numbers stay on
  // screen and the status line says when they will refresh. Auth problems and
  // real failures still show the banner.
  const isWaf = lastError?.kind === 'waf';
  const isAuth = lastError?.kind === 'auth';
  const closed = lastError?.reason === 'session-tab';
  // The banner stays ONE short line. When the console was opened and still had
  // no session, `errorNoSession` ("open the console and sign in") is the only
  // thing left to do, so the button offers it and the paragraph is unchanged.
  if (lastError?.message && !isWaf) {
    ui.error.hidden = false;
    ui.errorText.textContent = lastError.message;
    ui.errorFix.hidden = lastError.kind !== 'auth';
    // "No session" is only half the story: the worker may not have looked yet
    // or could not look at all, so the button says what will happen.
    if (isAuth) {
      ui.renewSession.textContent = closed ? t('openConsoleAgain') : t('openConsole');
      ui.renewSession.dataset.fix = 'auto';
      ui.renewSession.hidden = false;
    } else {
      ui.renewSession.hidden = true;
    }
  } else {
    ui.error.hidden = true;
  }

  if (!snapshot?.updatedAt) {
    ui.renewSession.hidden = !isWaf && !isAuth;
    if (isWaf) {
      ui.renewSession.textContent = t('renewSession');
      delete ui.renewSession.dataset.fix;
    }
    ui.updated.textContent = isWaf ? t('badgeNoData') : t('statusNoData');
    return;
  }
  const ago = formatRelativeTime(snapshot.updatedAt);
  // A stored WAF block means "these numbers are older than they look" — the
  // user can renew it with one click instead of waiting for a random visit.
  // `cached` is the resolved form of the same situation (a page scrape filled
  // in the numbers while the API stayed blocked).
  const needsRenewal = isWaf || Boolean(lastRefresh?.cached);
  if (needsRenewal) {
    ui.renewSession.textContent = t('renewSession');
    delete ui.renewSession.dataset.fix;
  }
  ui.renewSession.hidden = !needsRenewal && !isAuth;
  if (isWaf) {
    ui.updated.textContent = t('statusStale', [ago]);
    return;
  }
  if (snapshot.stale) {
    ui.updated.textContent = t('statusLastKnown', [ago]);
    return;
  }
  const stale = snapshot.todayKey && snapshot.todayKey !== localDayKey();
  ui.updated.textContent = stale ? t('statusYesterday', [ago]) : t('statusUpdated', [ago]);
}

const STATUS_COLORS = {
  operational: '#067647',
  degraded: '#d97706',
  partial_outage: '#d97706',
  full_outage: '#dc2626',
  unknown: '#6b7280',
};

/** Service-status pill from https://status.deepseek.com (stored by the SW). */
async function renderServiceStatus(freshStatus) {
  const status =
    freshStatus ||
    (await chrome.storage.local.get('serviceStatus')).serviceStatus ||
    null;
  if (!status) {
    ui.status.hidden = true;
    return;
  }

  const level = status.level || 'operational';
  const trouble = level !== 'operational';
  ui.status.hidden = false;
  ui.status.classList.toggle('is-trouble', trouble);
  ui.status.dataset.level = level;

  const color = STATUS_COLORS[level] || STATUS_COLORS.unknown;
  ui.statusIcon.innerHTML = trouble
    ? `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
         <circle class="status__pulse" cx="8" cy="8" r="7" fill="none" stroke="${color}" stroke-width="1.5"></circle>
         <circle cx="8" cy="8" r="4.5" fill="${color}"></circle>
       </svg>`
    : `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
         <circle cx="8" cy="8" r="5" fill="${color}"></circle>
       </svg>`;
  ui.statusText.textContent = statusLabel(level);
}

function statusLabel(level) {
  switch (level) {
    case 'operational':
      return t('statusOperational');
    case 'degraded':
      return t('statusDegraded');
    case 'partial_outage':
      return t('statusPartialOutage');
    case 'full_outage':
      return t('statusFullOutage');
    default:
      return t('statusUnknown');
  }
}

function renderSummary(snapshot, selected) {
  const usage = snapshot?.usage;
  const balance = snapshot?.balance;

  // The wallet balance is independent from usage: show a freshly fetched
  // balance even when the usage endpoints are still failing/unavailable.
  ui.balance.textContent = balance
    ? formatMoney(balance.total, balance.currency, { decimals: settings.showDecimals })
    : '—';
  if (balance) {
    ui.balanceDetail.textContent = t('balancePaidBonus', [
      formatMoney(balance.toppedUp, balance.currency, { decimals: settings.showDecimals }),
      formatMoney(balance.granted, balance.currency, { decimals: settings.showDecimals }),
    ]);
  } else {
    ui.balanceDetail.textContent = usage ? t('balanceUnavailable') : t('signInPrompt');
  }

  if (!usage) {
    ui.todayCost.textContent = '—';
    ui.todayCost.classList.remove('is-unknown');
    ui.todayTokens.textContent = '—';
    return;
  }

  const sum = (field) => selected.reduce((total, key) => total + (Number(key[field]) || 0), 0);
  // `null` means "we do not know": a failed refresh used to write 0 here, which
  // is indistinguishable from a day with no spending at all.
  const unknown = usage.todayUnknown || usage.todayCost === null || usage.todayCost === undefined;
  const todayCost = unknown ? null : selected.length ? sum('todayCost') : usage.todayCost;
  const todayTokens = unknown ? null : selected.length ? sum('todayTokens') : usage.todayTokens;

  ui.todayCost.textContent = formatMoney(todayCost, usage.currency, { decimals: settings.showDecimals });
  ui.todayCost.classList.toggle('is-unknown', unknown);
  const scope =
    selected.length === 1
      ? selected[0].name
      : selected.length > 1
        ? t('keysCount', [String(selected.length)])
        : '';
  if (unknown) {
    ui.todayTokens.textContent = t('todayUnknownHint');
    return;
  }
  const tokens = t('tokensCount', [formatTokens(todayTokens)]);
  ui.todayTokens.textContent = scope ? t('tokensScope', [tokens, scope]) : tokens;
}

/** One progress bar per active budget: the account plus each selected key. */
function renderBudgets(snapshot, currentSettings, selectedIds) {
  const usage = snapshot?.usage;
  const budgets = evaluateBudgets(usage, currentSettings, selectedIds);
  const rows = [];

  if (budgets.account.status !== 'off') {
    const scope =
      selectedIds.length === 1
        ? t('budgetForSelection', [budgets.keys[0]?.name || t('budgetForSelectionFallback')])
        : t('budgetAccount');
    rows.push({ label: t('budgetDailyScope', [scope]), budget: budgets.account });
  }
  for (const budget of budgets.keys) rows.push({ label: budget.name, budget });

  ui.budgetList.replaceChildren();
  ui.budgets.hidden = rows.length === 0;
  if (!rows.length) return;

  const currency = usage?.currency || 'USD';
  const money = (value) => `${currencySymbol(currency)}${Math.abs(Number(value) || 0).toFixed(2)}`;
  const warnMark = Math.min(99, Number(currentSettings.budgetWarnPercent) || 90);

  for (const row of rows) {
    const { budget } = row;
    const unknown = budget.status === 'unknown';

    const wrapper = document.createElement('div');
    wrapper.className = 'budget';

    const head = document.createElement('div');
    head.className = 'budget__head';
    const label = document.createElement('span');
    label.className = 'budget__label';
    label.textContent = row.label;
    const percent = document.createElement('span');
    percent.className = 'budget__percent';
    percent.style.color = budget.color;
    percent.textContent = unknown ? '—' : `${Math.round(budget.percent)}%`;
    head.append(label, percent);

    const track = document.createElement('div');
    track.className = 'budget__track';
    const fill = document.createElement('div');
    fill.className = 'budget__fill';
    fill.style.width = `${Math.min(100, Math.max(0, budget.percent))}%`;
    fill.style.background = budget.color;
    const mark = document.createElement('div');
    mark.className = 'budget__mark';
    mark.title = t('budgetWarnMark', [String(warnMark)]);
    mark.style.left = `${warnMark}%`;
    track.append(fill, mark);

    const detail = document.createElement('span');
    detail.className = 'budget__detail';
    if (unknown) {
      // "$0.00 spent of $5.00" for a number we do not have is a lie.
      detail.textContent = t('budgetUnknown', [money(budget.budget)]);
    } else {
      detail.textContent =
        budget.status === 'over'
          ? t('budgetSpentOver', [money(budget.spent), money(budget.remaining)])
          : t('budgetSpentLeft', [money(budget.spent), money(budget.remaining), money(budget.budget)]);
    }

    wrapper.append(head, track, detail);
    ui.budgetList.append(wrapper);
  }
}

/**
 * Stacked per-day chart. With nothing selected the account total is drawn as a
 * single series; with N selected keys the bars are split into N coloured
 * segments, so each key's contribution stays visible.
 */
function renderChart(snapshot, currentSettings, selected) {
  const usage = snapshot?.usage;
  const daily = usage?.daily || [];
  ui.chart.replaceChildren();
  ui.chartTotal.textContent = '';
  ui.chartLegend.replaceChildren();
  ui.chartLegend.hidden = true;

  if (!daily.length) {
    const empty = document.createElement('span');
    empty.className = 'chart-empty';
    empty.textContent = t('chartEmpty');
    ui.chart.append(empty);
    return;
  }

  const series = selected.length
    ? selected.map((key, index) => ({
        id: key.id,
        name: key.name,
        color: SERIES_COLORS[index % SERIES_COLORS.length],
        values: daily.map((day) => Number(key.dailyCost?.[day.date]) || 0),
      }))
    : [
        {
          id: 'account',
          name: t('chartSeriesAllKeys'),
          color: null,
          values: daily.map((day) => Number(day.cost) || 0),
        },
      ];

  const days = daily.slice(-currentSettings.windowDays);
  const offset = daily.length - days.length;
  const totals = days.map((day, index) =>
    series.reduce((sum, entry) => sum + (entry.values[offset + index] || 0), 0),
  );
  const max = Math.max(...totals, 0.0001);
  const today = localDayKey();
  const currency = usage.currency || 'USD';

  days.forEach((day, index) => {
    const column = document.createElement('div');
    column.className = `chart__column${day.date === today ? ' chart__column--today' : ''}`;

    const stack = document.createElement('div');
    stack.className = 'chart__stack';
    stack.style.height = `${Math.max(2, Math.round((totals[index] / max) * 100))}%`;

    for (const entry of series) {
      const value = entry.values[offset + index] || 0;
      if (totals[index] > 0 && value <= 0) continue;
      const segment = document.createElement('div');
      segment.className = 'chart__segment';
      segment.style.flexGrow = String(totals[index] > 0 ? value : 1);
      if (entry.color) segment.style.background = entry.color;
      stack.append(segment);
    }

    const lines = [t('chartTooltipDay', [day.date, formatMoney(totals[index], currency)])];
    if (series.length > 1) {
      for (const entry of series) {
        const value = entry.values[offset + index] || 0;
        if (value > 0) lines.push(`${entry.name}: ${formatMoney(value, currency)}`);
      }
    } else {
      lines.push(t('tokensCount', [formatTokens(day.tokens)]));
    }
    column.title = lines.join('\n');
    column.append(stack);
    ui.chart.append(column);
  });

  const total = totals.reduce((sum, value) => sum + value, 0);
  ui.chartTotal.textContent = t('chartTotal', [formatMoney(total, currency), String(days.length)]);

  if (series.length > 1) {
    ui.chartLegend.hidden = false;
    for (const entry of series) {
      const item = document.createElement('span');
      item.className = 'legend__item';
      const dot = document.createElement('span');
      dot.className = 'legend__dot';
      dot.style.background = entry.color;
      const name = document.createElement('span');
      name.textContent = entry.name;
      item.append(dot, name);
      ui.chartLegend.append(item);
    }
  }
}

function renderKeys(snapshot, currentSettings, selected) {
  const usage = snapshot?.usage;
  const keys = usage?.keys || [];
  const selectedIds = new Set(selected.map((key) => key.id));
  const todayKey = localDayKey();

  ui.keySelected.textContent = selectedIds.size ? t('keysCountSelected', [String(selectedIds.size)]) : '';
  ui.keyClear.hidden = selectedIds.size === 0;

  ui.keyList.replaceChildren();
  if (!keys.length) {
    ui.keyEmpty.hidden = false;
    return;
  }
  ui.keyEmpty.hidden = true;

  keys.forEach((key, index) => {
    const isSelected = selectedIds.has(key.id);
    // "Idle" uses the stored registry, not just the current window: a key that
    // disappeared from the API payload entirely is the most idle of all.
    const idleDays = idleDaysFor(key.id, currentSettings, snapshot, todayKey);
    const item = document.createElement('li');
    item.className = `key-item${isSelected ? ' is-selected' : ''}${idleDays > 0 ? ' is-idle' : ''}`;
    item.dataset.keyId = key.id;
    item.title = isSelected ? t('keyRemoveFromChart') : t('keyPlot');

    const marker = document.createElement('span');
    marker.className = 'key-item__marker';
    if (isSelected) {
      const index2 = selected.findIndex((entry) => entry.id === key.id);
      marker.style.background = SERIES_COLORS[index2 % SERIES_COLORS.length];
    }

    const name = document.createElement('span');
    name.className = 'key-item__name';
    name.textContent = key.name;

    if (idleDays > 0) {
      const idle = document.createElement('span');
      idle.className = 'key-item__badge';
      idle.textContent = t('keyIdleBadge', [String(idleDays)]);
      idle.title = t('keyIdleTitle', [String(idleDays)]);
      name.append(' ', idle);
    }

    const meta = document.createElement('span');
    meta.className = 'key-item__meta';
    const budget = Number(currentSettings.keyBudgets?.[key.id]) || 0;
    const today = formatMoney(key.todayCost, usage.currency, { decimals: currentSettings.showDecimals });
    meta.textContent =
      budget > 0
        ? t('keyTodayMetaBudget', [
            today,
            formatMoney(budget, usage.currency, { decimals: currentSettings.showDecimals }),
          ])
        : t('keyTodayMeta', [today]);

    const cost = document.createElement('span');
    cost.className = 'key-item__cost';
    cost.textContent = formatMoney(key.windowCost, usage.currency, {
      decimals: currentSettings.showDecimals,
    });

    // A key without spend in the window gets a dimmed amount instead of the
    // same bold `$0.00` as a key that actually costs money.
    if (!(Number(key.windowCost) > 0)) item.classList.add('is-zero');

    item.append(marker, name, meta, cost);
    ui.keyList.append(item);
  });
}

/**
 * How many days a key has been idle, or 0 when it is active enough (or when
 * the highlight is switched off). Uses the registry first, then the current
 * payload's `lastUsedDay`, so the badge appears even before a full history.
 */
function idleDaysFor(keyId, currentSettings, snapshot, todayKey) {
  if (!currentSettings.inactiveKeyHighlight) return 0;
  const threshold = Number(currentSettings.inactiveKeyDays) || 0;
  if (!(threshold > 0)) return 0;

  const key = snapshot?.usage?.keys?.find((entry) => entry.id === keyId);
  const lastUsed = keyRegistry?.[keyId]?.lastUsedDay || key?.lastUsedDay || null;
  if (!lastUsed) return 0;

  // Spend today means the key is obviously alive, whatever the registry says.
  if ((Number(key?.todayCost) || 0) > 0) return 0;

  const days = dayDistance(lastUsed, todayKey);
  return days >= threshold ? days : 0;
}

/** Whole days between two `YYYY-MM-DD` keys (UTC math, no DST surprises). */
function dayDistance(fromDay, toDay) {
  const toMs = (day) => {
    const [year, month, dayOfMonth] = String(day).split('-').map(Number);
    return Date.UTC(year, month - 1, dayOfMonth);
  };
  return Math.round((toMs(toDay) - toMs(fromDay)) / 86400000);
}
