import { getSnapshot, getTokenInfo, saveSnapshot } from './settings.js';
import { PLATFORM_ORIGIN } from './constants.js';
import { urlPathname } from './format.js';

/**
 * Reads the console numbers from an already-open `platform.deepseek.com` tab.
 * No API request, no WAF challenge, and — deliberately — no tab is ever opened:
 * if no console tab exists the scraper simply reports `no-usage-tab`.
 */

/** @returns {Promise<{ok: boolean, data?: object, reason?: string, tabId?: number}>} */
export async function scrapeFromPage() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: `${PLATFORM_ORIGIN}/*` });
  } catch {
    tabs = [];
  }

  // Prefer the usage page, then anything else on the platform.
  const ordered = [...tabs].sort((a, b) => rank(b) - rank(a));
  for (const tab of ordered) {
    const result = await readTab(tab.id);
    if (result.ok) return { ...result, tabId: tab.id };
  }

  return { ok: false, reason: 'no-usage-tab' };
}

function rank(tab) {
  if (urlPathname(tab?.url)?.startsWith('/usage')) return 2;
  return 1;
}

async function readTab(tabId) {
  if (!tabId) return { ok: false, reason: 'no-tab' };
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'dsum:scrape-page' });
    return response || { ok: false, reason: 'no-response' };
  } catch {
    // Content script missing (tab predates the install) — inject and retry.
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        // Order matters: the parser defines `globalThis.DSUMScraper`.
        files: ['src/content/page-scraper.js', 'src/content/usage-scraper.js'],
      });
      const response = await chrome.tabs.sendMessage(tabId, { type: 'dsum:scrape-page' });
      return response || { ok: false, reason: 'no-response' };
    } catch (error) {
      return { ok: false, reason: error?.message || 'inject-failed' };
    }
  }
}

/**
 * Scrapes the page and stores a snapshot in the same shape the API path uses,
 * so the popup/badge code does not care where the numbers came from.
 *
 * `store:false` returns the snapshot without writing it: the service worker
 * uses it to paint the badge, but lets the API round be the one that persists —
 * a page sitting on "Time: Today" has no window total, and storing it made the
 * figures flip between rounds depending on which source finished last.
 */
export async function refreshFromPage({ store = true } = {}) {
  const [result, tokenInfo, previous] = await Promise.all([
    scrapeFromPage(),
    getTokenInfo(),
    getSnapshot(),
  ]);

  if (!result.ok) {
    // Nothing was read. Returning `previous.snapshot` here (the shape the
    // API-less fallback uses) made the caller believe a scrape had filled the
    // numbers in — `cached: true` in the worker response, a "cached" badge in
    // the popup — while the figure was just the old API one.
    return store
      ? { snapshot: previous.snapshot, lastError: previous.lastError, skipped: result.reason }
      : { snapshot: null, lastError: null, skipped: result.reason };
  }

  const snapshot = mergeScrapedSnapshot(result.data, previous.snapshot, {
    tokenSource: tokenInfo.source || 'page-scrape',
  });

  if (!store) return { snapshot, lastError: previous.lastError, tabId: result.tabId };

  // A page scrape may only ever ADD information. It must not shrink a known
  // figure: the parser reports a partial page (e.g. "Time: Today" with no
  // token row) as 0, and this write used to replace a complete API snapshot —
  // then the next API round merged onto that zero and kept it. Only write when
  // the scrape actually carries today's token count.
  const previousTokens = Number(previous.snapshot?.usage?.todayTokens) || 0;
  const mergedTokens = Number(snapshot.usage?.todayTokens) || 0;
  if (mergedTokens === 0 && previousTokens > 0) {
    return { snapshot: previous.snapshot, lastError: previous.lastError, tabId: result.tabId, skipped: 'tokens-regression' };
  }

  // Keep any existing error visible: a partial scrape must not hide the fact
  // that the per-key figures could not be fetched. Only the API path decides
  // when an error is resolved — see `refreshAndPaint()`.
  await saveSnapshot(snapshot, previous.lastError);
  return { snapshot, lastError: previous.lastError, tabId: result.tabId };
}

/**
 * Folds a scraped page object into the stored snapshot.
 *
 * Shared by the service worker and the popup — the popup used to keep its own
 * copy of this merge, which silently dropped `todayCost`/`todayTokens` and left
 * the "Spent today" card at the zero written by a failed API refresh.
 *
 * `todayCost` is only present when the console renders a "today" row, so when
 * it is missing the previous value is kept but flagged `todayUnknown`: the UI
 * shows "—" instead of a number that may belong to another day.
 *
 * CURRENCY: the console swaps the window's "Cost (Last 30 days)" for a plain
 * "Cost" plus `Cost(USD)` when the period is "Today", and the API's `today/cost`
 * series may still be denominated in CNY. Writing the scraped number over an
 * API value in a different currency mixes currencies inside one card. The
 * scrape outranks the API (it is what the user sees on the platform), so the
 * whole usage block — including the window total the chart draws —
 * moves to the scraped currency: amounts are never shown as if they were another
 * currency's.
 */
export function mergeScrapedSnapshot(page, previousSnapshot, { tokenSource = 'page-scrape' } = {}) {
  const previousUsage = previousSnapshot?.usage || {};
  const hasToday = Number.isFinite(Number(page.todayCost));
  // A parsed `0`/`null` means "the Today row was not on the page": the scraper
  // returns null for a figure it did not find. Keeping the previous count is
  // what stops a page read from wiping the API's hourly total.
  const scrapedTokens = Number(page.todayTokens);
  const hasTodayTokens = Number.isFinite(scrapedTokens) && scrapedTokens > 0;
  // "Cost(USD)" only applies to the Today period; the window total keeps its
  // own currency, which the balance row carries.
  const nextCurrency = String(page.todayCurrency || page.windowCurrency || page.currency || previousUsage.currency || '')
    .toUpperCase();
  const currencyChanged = Boolean(nextCurrency) && nextCurrency !== String(previousUsage.currency || '').toUpperCase();
  const hasBalance =
    page.balance !== null &&
    page.balance !== undefined &&
    page.balance !== '' &&
    Number.isFinite(Number(page.balance));
  const capturedAt = Number(page.capturedAt) || Date.now();

  return {
    ...(previousSnapshot || {}),
    updatedAt: page.capturedAt,
    todayKey: previousSnapshot?.todayKey || null,
    tokenSource,
    scraped: true,
    stale: false,
    balance: hasBalance
      ? {
          currency: page.currency,
          total: Number(page.balance),
          toppedUp: page.toppedUp ?? 0,
          granted: page.granted ?? 0,
          isAvailable: Number(page.balance) > 0,
        }
      : previousSnapshot?.balance || null,
    // Compared by `pickFreshBalance()` when the API round fails after the
    // page was read: whichever source saw the wallet balance more recently
    // wins, so an early API persist is never rolled back by an older scrape.
    balanceUpdatedAt: hasBalance
      ? capturedAt
      : previousSnapshot?.balanceUpdatedAt || null,
    usage: {
      ...previousUsage,
      currency: nextCurrency || previousUsage.currency,
      // A total in CNY cannot be kept under a USD label (and vice versa): the
      // old number is dropped rather than silently reinterpreted.
      windowCost: page.windowCost ?? (currencyChanged ? null : (previousUsage.windowCost ?? 0)),
      windowTokens: page.tokens ?? previousUsage.windowTokens ?? 0,
      todayCost: hasToday ? Number(page.todayCost) : (currencyChanged ? null : (previousUsage.todayCost ?? null)),
      todayTokens: hasTodayTokens ? scrapedTokens : (previousUsage.todayTokens ?? null),
      todayUnknown: !hasToday,
      requests: page.requests ?? null,
      source: 'page',
    },
  };
}

/**
 * Picks the balance from `candidate` when it is newer than the one already in
 * `snapshot`. Used when both a page scrape and a partially failed API round
 * are available: the scrape supplies fresh usage, while the API may have
 * persisted the wallet balance a moment later.
 */
export function pickFreshBalance(snapshot, candidate) {
  if (!snapshot || !candidate?.balance) return snapshot;
  const currentAt = Number(snapshot.balanceUpdatedAt) || 0;
  const candidateAt = Number(candidate.balanceUpdatedAt) || 0;
  if (candidateAt <= currentAt) return snapshot;
  return {
    ...snapshot,
    balance: candidate.balance,
    balanceUpdatedAt: candidate.balanceUpdatedAt,
  };
}
