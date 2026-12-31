import { alertNoticeKey, detectSpikes, forecastBudgetBreach, trackKeys } from './lib/alerts.js';
import { computeBadge } from './lib/badge.js';
import { budgetNoticeKey, evaluateBudgets } from './lib/budget.js';
import { STORAGE_KEYS, USAGE_PAGE_URL, WAF_COOKIE_NAMES } from './lib/constants.js';
import { isHostOrSubdomain, localDayKey, normaliseNotificationText, urlPathname } from './lib/format.js';
import { t } from './lib/i18n.js';
import { ensureCatalog } from './lib/locales.js';
import { PRICING_RETRY_MS, PRICING_TTL_MS, fetchPricingSchedule, normalisePricing } from './lib/pricing.js';
import { refreshUsage } from './lib/refresh.js';
import { refreshFromPage } from './lib/scrape.js';
import {
  getKeyRegistry,
  getSettings,
  getSnapshot,
  saveKeyRegistry,
  saveSnapshot,
} from './lib/settings.js';
import { fetchServiceStatus, statusHasTrouble } from './lib/status.js';
import {
  consumedRenewTab,
  delay,
  ensureWafToken,
  markRenewTab,
  waitForWafRenewal,
  wafCookieSignature,
} from './lib/waf.js';

const ALARM_NAME = 'dsum-refresh';
const STATUS_ALARM_NAME = 'dsum-status';
/** The status page updates itself every ~60 s; 5 min is a good polling rate. */
const STATUS_PERIOD_MINUTES = 5;
/** How long a page gets to load the console and hand over its session token. */
const SESSION_TAB_WAIT = 8000;
/** At most one automatic console tab per hour — a stuck session cannot loop. */
const SESSION_TAB_COOLDOWN_MS = 60 * 60 * 1000;
/** How long a reloaded console page gets to renew the WAF token. */
const WAF_RENEW_WAIT = 8000;
/** How many times the API is asked again after a renewal was started. */
const WAF_RETRY_ATTEMPTS = 2;
let refreshing = null;
/** A refresh requested by a tab/cookie event while one is already in flight. */
let pendingRefresh = null;
let statusChecking = null;
/** Epoch ms of the last automatic console tab (persisted in storage.local). */
let lastSessionTabAt = 0;
/** How the LAST refresh round ended, so the popup can explain a bare error. */
let lastDiagnostic = null;

chrome.runtime.onInstalled.addListener(async () => {
  // The ledger is read from the API now, so a stored history from ≤ 1.4.1 is
  // dead weight — drop it instead of leaving megabytes behind forever.
  await chrome.storage.local.remove(STORAGE_KEYS.legacyHistory).catch(() => {});
  await scheduleAlarm();
  await ensureStatusAlarm();
  await updateBadge();
  await refreshAndPaint();
});

chrome.runtime.onStartup.addListener(async () => {
  await scheduleAlarm();
  await ensureStatusAlarm();
  await updateBadge();
  // A console tab restored by the browser already has the numbers — read them.
  await refreshAndPaint();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) await refreshAndPaint();
  else if (alarm.name === STATUS_ALARM_NAME) await checkStatus();
});

// A console page changed or finished loading → its DOM has fresh numbers (and
// its challenge usually just renewed the WAF token). Debounced so a reload does
// not trigger three refresh rounds.
let tabRefreshTimer = null;
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // The WAF token is renewed by the platform page itself. When the browser stores
  // a new one, the API becomes reachable again — so retry immediately instead of
  // waiting for the next alarm. Debounced: the page often writes several cookies.
  // `waitForPage()` has the same listener temporarily registered (a session tab
  // leaving about:blank), so this is acknowledged with `consumedRenewTab()`.
  if (consumedRenewTab(tabId)) return;
  if (changeInfo.status !== 'complete') return;
  if (!isHostOrSubdomain(tab?.url, 'deepseek.com')) return;
  clearTimeout(tabRefreshTimer);
  // Let the React app render before scraping.
  tabRefreshTimer = setTimeout(() => {
    tabRefreshTimer = null;
    queueRefresh({ forceToken: true });
  }, 1500);
});

// Paint immediately when the user changes settings.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    await scheduleAlarm();
    await updateBadge();
  }
  // NOTE: usageSnapshot changes are painted by refreshAndPaint() itself, which
  // also knows the error kind. Painting here would race and drop that info.
});

/**
 * The WAF token is renewed by the platform page itself. When the browser stores
 * a new one, the API becomes reachable again — so retry immediately instead of
 * waiting for the next alarm. Debounced: the page often writes several cookies.
 */
let wafRenewTimer = null;
chrome.cookies.onChanged.addListener(({ cookie, removed }) => {
  if (removed || !cookieMatchesDomain(cookie?.domain, 'deepseek.com')) return;
  if (!WAF_COOKIE_NAMES.includes(cookie.name)) return;

  // Do not restart the debounce on every write: an open console tab may keep
  // touching the cookie, and resetting the timer would postpone the refresh
  // forever. One pending timer per burst is enough.
  if (wafRenewTimer !== null) return;
  wafRenewTimer = setTimeout(() => {
    wafRenewTimer = null;
    queueRefresh();
  }, 2000);
});

/**
 * Cookie `domain` is not a URL (it starts with a dot for wildcard cookies),
 * so compare it label-by-label instead of using `String#includes`.
 * `.deepseek.com` and `deepseek.com` both match; `.notdeepseek.com` does not.
 */
function cookieMatchesDomain(domain, base) {
  if (typeof domain !== 'string' || !domain) return false;
  const host = domain.replace(/^\./, '').toLowerCase();
  const target = String(base || '').toLowerCase();
  if (!host || !target) return false;
  return host === target || host.endsWith(`.${target}`);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'dsum:refresh') {
    refreshAndPaint({ forceToken: Boolean(message.forceToken) })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true; // async response
  }
  if (message?.type === 'dsum:status') {
    checkStatus()
      .then((result) => sendResponse({ ok: true, status: result?.ok ? result.status : null }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true; // async response
  }
  if (message?.type === 'dsum:open-session') {
    openSessionTab({ userGesture: Boolean(message.userGesture) })
      .then((opened) => sendResponse({ ok: true, opened }))
      .catch(() => sendResponse({ ok: false, opened: false }));
    return true; // async response
  }
  return false;
});

/**
 * Opens the console in a real tab so its WAF challenge and the page's own
 * `localStorage` write give the extension back its session.
 *
 * This is the ONLY place a visible tab is created: it runs either because the
 * user asked for it (the status line, a keyboard command — `userGesture`) or
 * because the extension may no longer read a token any other way, since
 * `chrome.cookies` holds at most ~1 month of data and `aws-waf-token` lives
 * barely a week. `wafTabRenew` / a background tab cannot fix a MISSING token.
 */
async function openSessionTab({ userGesture = false } = {}) {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://platform.deepseek.com/*' });
    const existing = tabs.find((entry) => urlPathname(entry.url)?.startsWith('/usage')) || tabs[0];
    if (existing?.id) {
      await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
      // Activating an old tab does not re-run the challenge: only a page load
      // writes a fresh `localStorage.userToken`, and the user just asked for a
      // renewal by pressing the button. Deliberately NOT marked as a renewal
      // tab: its `complete` event is wanted here — it runs the refresh that
      // reads the new session.
      await chrome.tabs.reload(existing.id, { bypassCache: false }).catch(() => {});
      return true;
    }
    const created = await chrome.tabs.create({ url: USAGE_PAGE_URL, active: userGesture });
    return Boolean(created?.id);
  } catch {
    return false;
  }
}

/**
 * Gives a freshly opened (or reloaded) console tab time to load before its
 * token is read again. Resolves `true` when a `complete` load was seen.
 */
function waitForPage(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(value);
    };
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info?.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    timer = setTimeout(() => finish(false), timeoutMs);
  });
}

/**
 * Runs a background refresh, or remembers a single follow-up when one is
 * already in flight. Previously such a request (e.g. the one triggered by
 * opening the usage tab) was dropped when it coincided with another round:
 * `refreshAndPaint()` returned the in-flight promise and the caller's fresh
 * numbers were never read. The follow-up is started only after the current
 * round has fully settled.
 */
function queueRefresh({ forceToken = false } = {}) {
  if (refreshing) {
    if (!pendingRefresh) pendingRefresh = { forceToken: Boolean(forceToken) };
    else pendingRefresh.forceToken = pendingRefresh.forceToken || Boolean(forceToken);
    return refreshing;
  }
  return refreshAndPaint({ forceToken });
}

async function refreshAndPaint({ forceToken = false } = {}) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const settings = await getSettings();

    // The DeepSeek service status is independent of the console session, so it
    // is checked alongside every usage refresh (fire-and-forget).
    void checkStatus();

    // 1. An open console tab is the cheapest source: its page has already
    //    passed the WAF challenge. It is only PAINTED here — storing it before
    //    the API round used to leave its numbers in storage (a scrape is read
    //    from a page that may sit on "Time: Today", which carries no window
    //    total). It is written in step 5, when the API could not answer.
    const scraped = await refreshFromPage({ store: false });
    if (scraped.snapshot) {
      await paintBadge(computeBadge(withErrorKind(scraped.snapshot, null), settings));
    }

    // 2. Ask the console API. The WAF token comes from the browser's cookies
    //    and renews on normal visits; no tab is ever opened here.
    const diagnostic = { reason: null, openedTab: false, at: Date.now() };
    lastDiagnostic = diagnostic;
    let result = await refreshUsage({ forceToken });

    // 2b. The page scrape is NOT authoritative for the headline numbers: while
    //     the console sits on "Time: Today" the DOM carries today's figures but
    //     no window total, and the parse can differ from round to round. Only
    //     the API/ledger pair is self-consistent (same currency, same day), so
    //     its "today" always replaces the scraped one. The scrape stays as the
    //     fallback for the rounds where the API is blocked.
    //     The ledger only supplies the COST (it is built from the cost endpoint
    //     and carries `tokens: 0`); the token count must stay the hourly one.
    if (!result.lastError && result.snapshot?.usage) {
      const ledgerToday = todayFromLedger(result.snapshot.ledger, result.snapshot.todayKey || localDayKey());
      if (ledgerToday !== null) {
        result.snapshot.usage = {
          ...result.snapshot.usage,
          todayCost: ledgerToday.cost,
          todayUnknown: false,
          todaySource: 'ledger',
        };
      }
    }

    const current = result.snapshot;
    if (scraped.snapshot && current) {
      await paintBadge(computeBadge(withErrorKind(current, null), settings));
      await afterSuccessfulRefresh(current, settings);
    }


    // 3. No session at all → nothing that is read locally can help, and the
    //    pages this extension already has open may not even be signed in. The
    //    console is opened ONCE and read again: a valid session writes the
    //    token back into localStorage/cookies, which IS the repair.
    const earlierSessionTab = result.lastError?.reason === 'session-tab';
    if (result.lastError?.kind === 'auth' && !earlierSessionTab && settings.autoOpenSession) {
      diagnostic.reason = result.lastError.reason || 'no-token';
      if (await claimSessionTab()) {
        diagnostic.openedTab = true;
        const tabId = await openingSessionTab();
        if (tabId) {
          await waitForPage(tabId, SESSION_TAB_WAIT);
          await delay(1500);
          // Tagged, so the failure below does not wait a whole hour for another
          // attempt: only a sign-in (or a new login) can change the outcome.
          result = await refreshUsage({ forceToken: true, reason: 'session-tab' });
        }
      }
    }

    if (!result.lastError) {
      // One write per round, API numbers over the stored snapshot — the scrape
      // alone was never stored, so the next round cannot inherit its gaps.
      //
      // The merge BASE must be the stored snapshot, not `scraped.snapshot`:
      // a page scrape carries no token row when the console sits on another
      // period, so merging onto it read `0` as the previous value and stored
      // that zero over a perfectly good count.
      const base = (await getSnapshot()).snapshot || scraped.snapshot;
      const merged = base ? applyApiNumbers(base, result.snapshot) : null;
      if (merged) await saveSnapshot(merged, null);
      await afterSuccessfulRefresh(merged || result.snapshot, settings);
      return merged ? { ...result, snapshot: merged } : result;
    }

    // 4. WAF block → renew the token. With `wafTabRenew` enabled a short-lived
    //    background tab is used (the challenge only runs in a real document);
    //    otherwise an already-open console tab is reloaded, as before.
    //
    //    The renewal is NOT instant: the console is a heavy SPA and the
    //    challenge writes `aws-waf-token` well after the first paint. A fixed
    //    pause was a coin flip — the round gave up, the figure stayed stale and
    //    the user had to press Refresh two or three times. Wait for the page to
    //    finish AND for the cookie to actually change, then ask again (twice).
    if (result.lastError.kind === 'waf') {
      const beforeSignature = await wafCookieSignature();
      let renewal = null;
      if (settings.wafTabRenew) {
        if (await ensureWafToken({ timeoutMs: WAF_RENEW_WAIT })) renewal = { loaded: Promise.resolve(true) };
      } else {
        renewal = await reloadConsoleTab();
      }

      for (let attempt = 0; renewal && attempt < WAF_RETRY_ATTEMPTS; attempt += 1) {
        await renewal.loaded;
        await waitForWafRenewal(beforeSignature, { timeoutMs: WAF_RENEW_WAIT });
        const retried = await refreshUsage({ forceToken: true });
        if (!retried.lastError) {
          // Same rule as above: the stored snapshot is the base, never the
          // scrape (it may read 0 for a figure it could not find).
          const base = (await getSnapshot()).snapshot || scraped.snapshot;
          const merged = base ? applyApiNumbers(base, retried.snapshot) : null;
          if (merged) await saveSnapshot(merged, null);
          await afterSuccessfulRefresh(merged || retried.snapshot, settings);
          return merged ? { ...retried, snapshot: merged } : retried;
        }
        // A missing session or a network failure is not cured by a renewal.
        if (retried.lastError.kind !== 'waf') {
          result = retried;
          break;
        }
      }
    }

    // 5. API still unavailable → keep whatever the page gave us and report a
    //    WAF block as "cached", not as an error the user has to fix. The
    //    resolved state is WRITTEN, not just painted: a stale `kind:'waf'` in
    //    storage used to keep the popup saying "cached data" for hours.
    diagnostic.reason = result.lastError.reason || diagnostic.reason || 'refresh-failed';
    const effective = result.lastError.kind === 'waf' ? null : result.lastError;
    const snapshot = scraped.snapshot || result.snapshot;
    if (snapshot) await saveSnapshot(snapshot, effective);
    await paintBadge(computeBadge(withErrorKind(snapshot, effective), settings));
    return {
      snapshot,
      lastError: effective,
      cached: Boolean(scraped.snapshot),
      reason: diagnostic.reason,
      openedTab: diagnostic.openedTab,
    };
  })();
  try {
    return await refreshing;
  } finally {
    refreshing = null;
    // Never discard a refresh that was requested while this round was running.
    // Run it once after the round settles; events that arrive during the
    // follow-up coalesce into the next one instead of piling up.
    const next = pendingRefresh;
    pendingRefresh = null;
    if (next) queueMicrotask(() => void refreshAndPaint(next));
  }
}

/**
 * Opens (or reuses) a console tab for the token repair above and mimics a user
 * visit, so `tabs.onUpdated` neither schedules a second round nor ignores the
 * tab this time. Rate-limited: returns `false` when a tab was already opened
 * within {@link SESSION_TAB_COOLDOWN_MS}.
 */
async function claimSessionTab() {
  if (!lastSessionTabAt) {
    const stored = await chrome.storage.local.get('lastSessionTabAt');
    lastSessionTabAt = Number(stored.lastSessionTabAt) || 0;
  }
  const now = Date.now();
  if (now - lastSessionTabAt < SESSION_TAB_COOLDOWN_MS) return false;
  lastSessionTabAt = now;
  await chrome.storage.local.set({ lastSessionTabAt: now }).catch(() => {});
  return true;
}

async function openingSessionTab() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://platform.deepseek.com/*' });
    const existing = tabs.find((entry) => urlPathname(entry.url)?.startsWith('/usage')) || tabs[0];
    if (existing?.id) {
      markRenewTab(existing.id);
      await chrome.tabs.reload(existing.id, { bypassCache: false });
      return existing.id;
    }
    const created = await chrome.tabs.create({ url: USAGE_PAGE_URL, active: false });
    markRenewTab(created?.id);
    return created?.id || null;
  } catch {
    return null;
  }
}

/**
 * Today's figures straight from the API ledger (`ledger.js`).
 *
 * The ledger is built from the **cost** endpoint only, so every day it holds
 * has `tokens: 0` — reading tokens from here overwrote the real hourly count
 * with a zero ("spent $0.56 / 0 tokens"). Only the cost is taken; the caller
 * keeps the tokens it already has.
 *
 * Returns `null` when the ledger has no bar for the day.
 */
function todayFromLedger(ledger, todayKey) {
  const day = ledger?.days?.[todayKey];
  if (!day) return null;
  return { cost: Number(day.cost) || 0 };
}

/**
 * Today's token count, with the hourly payload as the only real source.
 *
 * `usage.todayTokens` is EXACT (the hourly `today/amount` answer sums every
 * bucket), while `usage.daily` is built from the day-aligned rollup, whose last
 * bar is YESTERDAY when the window ends at "now" — reading it returned 0 and
 * wiped the headline. It is only used when the hourly figure is missing, and
 * then only a positive value is accepted.
 */
function todayTokensFrom(payload, todayKey) {
  const amount = payload?.usage;
  if (!amount) return 0;
  if (Number(amount.todayTokens) > 0) return Number(amount.todayTokens);
  const bar = (amount.daily || []).find((day) => day.date === todayKey);
  const fromDaily = Number(bar?.tokens) || 0;
  return fromDaily;
}

/**
 * Layers the API round's self-consistent figures over a stored page scrape.
 * `today`/`windowCost`/`tokens` must belong to the same currency and the same
 * day; a page read while the console sits on "Time: Today" cannot promise that.
 */
function applyApiNumbers(snapshot, apiSnapshot) {
  if (!snapshot?.usage || !apiSnapshot?.usage) return snapshot;
  const api = apiSnapshot.usage;
  const todayKey = apiSnapshot.todayKey || snapshot.todayKey || localDayKey();
  // Cost may come from the ledger (complete days + today), but the ledger has
  // no token counts — those must stay the API's hourly figures.
  const ledgerToday = todayFromLedger(apiSnapshot.ledger, todayKey);
  const apiToday = ledgerToday || (api.todayUnknown ? null : { cost: api.todayCost });
  const apiTokens = todayTokensFrom(api, todayKey);
  return {
    ...snapshot,
    // The API round is the authority, so its timestamps win as well: the base
    // may be an hours-old page scrape whose `updatedAt` kept the popup from
    // asking for a refresh at all.
    updatedAt: apiSnapshot.updatedAt || snapshot.updatedAt,
    todayKey,
    scraped: false,
    stale: false,
    balance: apiSnapshot.balance || snapshot.balance,
    ledger: apiSnapshot.ledger || snapshot.ledger,
    usage: {
      ...snapshot.usage,
      currency: api.currency || snapshot.usage.currency,
      // The page scrape has NO per-key / per-model data: it only carries the
      // headline totals. Merging onto it without copying these dropped the key
      // list entirely (and with it every per-key "today" figure).
      keys: api.keys || snapshot.usage.keys || [],
      models: api.models || snapshot.usage.models || null,
      daily: api.daily?.length ? api.daily : snapshot.usage.daily,
      windowCost: api.windowCost,
      windowTokens: api.windowTokens,
      priorDaysCost: api.priorDaysCost,
      todayCost: apiToday ? apiToday.cost : (api.todayUnknown ? null : api.todayCost),
      // A round that produced no token figure must not replace a known one:
      // the hourly answer can occasionally come back empty (a failed request is
      // swallowed as "no data"), and writing its 0 showed "0 tokens" all day.
      todayTokens: apiTokens > 0 ? apiTokens : Number(snapshot.usage.todayTokens) || 0,
      // If neither side knows, say "unknown" instead of a confident zero.
      todayTokensUnknown: !(apiTokens > 0) && !(Number(snapshot.usage.todayTokens) > 0),
      todayUnknown: !apiToday && Boolean(api.todayUnknown),
      todaySource: 'api',
    },
  };
}

/**
 * Reloads an already-open console tab so its JavaScript challenge renews the
 * WAF token. Returns `{loaded}` (a promise for the tab's `complete` load) when
 * a console tab exists, `null` otherwise — the extension never creates one here
 * (that is `ensureWafToken()`, opt-in via `wafTabRenew`).
 */
async function reloadConsoleTab() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://platform.deepseek.com/*' });
    const tab = tabs.find((entry) => urlPathname(entry.url)?.startsWith('/usage')) || tabs[0];
    if (!tab?.id) return null;
    // Its own `complete` event must not queue another refresh round.
    markRenewTab(tab.id);
    // Registered BEFORE the reload: a fast load must not slip between the call
    // and the listener, or every renewal would wait out the whole timeout.
    const loaded = waitForPage(tab.id, WAF_RENEW_WAIT);
    await chrome.tabs.reload(tab.id, { bypassCache: false });
    return { loaded };
  } catch {
    return null;
  }
}

async function updateBadge() {
  const [{ snapshot, lastError }, settings] = await Promise.all([getSnapshot(), getSettings()]);
  await paintBadge(computeBadge(withErrorKind(snapshot, lastError), settings));
}

/**
 * Everything that should happen after a refresh that produced real numbers:
 * paint the badge, then run every notification rule. Each rule is independent
 * and swallows its own errors — a failed alert must never fail the refresh.
 */
async function afterSuccessfulRefresh(snapshot, settings) {
  await paintBadge(computeBadge(withErrorKind(snapshot, null), settings));
  await notifyBudget(snapshot, settings);
  await notifyLowBalance(snapshot, settings);
  await notifyPace(snapshot, settings);
  await notifySpikes(snapshot, settings);
  await notifyKeys(snapshot, settings);
}

/**
 * Desktop notification when a budget is nearly used up or exceeded.
 * Fires once per day and per budget scope (account, or one API key) for the
 * warn level and once for the over level.
 */
async function notifyBudget(snapshot, settings) {
  if (!settings.budgetNotifications) return;
  ensureCatalog();

  const keyIds =
    settings.badgeMetric === 'balance'
      ? []
      : Array.isArray(settings.badgeApiKeys)
        ? settings.badgeApiKeys
        : [];
  const budgets = evaluateBudgets(snapshot?.usage, settings, keyIds);

  const scopes = [];
  if (budgets.account.status === 'warn' || budgets.account.status === 'over') {
    scopes.push({ scope: 'account', budget: budgets.account, suffix: '' });
  }
  for (const budget of budgets.keys) {
    if (budget.status === 'warn' || budget.status === 'over') {
      scopes.push({ scope: `key:${budget.id}`, budget, suffix: t('notifyForKey', [budget.name]) });
    }
  }
  if (!scopes.length) return;

  const dayKey = snapshot?.todayKey || new Date().toISOString().slice(0, 10);
  const { notified = [] } = await chrome.storage.local.get('notified');
  const currency = snapshot?.usage?.currency || 'USD';
  const money = (value) => `${currency} ${Number(value).toFixed(2)}`;
  const added = [];

  for (const { scope, budget, suffix } of scopes) {
    const key = budgetNoticeKey(scope, budget.status, dayKey);
    if (notified.includes(key)) continue;
    added.push(key);

    const title =
      budget.status === 'over' ? t('notifyTitleOver', [suffix]) : t('notifyTitleWarn', [suffix]);
    const message =
      budget.status === 'over'
        ? t('notifyMessageOver', [
            money(budget.spent),
            money(budget.budget),
            String(Math.round(budget.percent)),
          ])
        : t('notifyMessageWarn', [
            money(budget.spent),
            money(budget.budget),
            String(Math.round(budget.percent)),
            money(budget.remaining),
          ]);

    await createNotification(key, {
      title,
      message,
      priority: budget.status === 'over' ? 2 : 1,
    });
  }

  if (!added.length) return;

  // Keep only today's markers so the list does not grow forever.
  const kept = notified.filter((entry) => entry.startsWith(dayKey));
  await chrome.storage.local.set({ notified: [...kept, ...added] });
}

/**
 * Desktop notification when the wallet balance falls below the configured
 * threshold. Fires once per day.
 */
async function notifyLowBalance(snapshot, settings) {
  if (!settings.lowBalanceNotifications) return;
  ensureCatalog();

  const threshold = Number(settings.lowBalanceThreshold) || 0;
  const total = Number(snapshot?.balance?.total);
  if (!(threshold > 0) || !Number.isFinite(total) || total >= threshold) return;

  const dayKey = snapshot?.todayKey || new Date().toISOString().slice(0, 10);
  const marker = `${dayKey}:low-balance`;
  const { notified = [] } = await chrome.storage.local.get('notified');
  if (notified.includes(marker)) return;

  const currency = snapshot.balance.currency || 'USD';
  await createNotification(marker, {
    title: t('notifyLowBalanceTitle'),
    message: t('notifyLowBalanceMessage', [
      `${currency} ${total.toFixed(2)}`,
      `${currency} ${threshold.toFixed(2)}`,
    ]),
    priority: 2,
  });

  const kept = notified.filter((entry) => entry.startsWith(dayKey));
  await chrome.storage.local.set({ notified: [...kept, marker] });
}

/**
 * Pace alert: the day is still under its budget, but at the current rate it
 * will be over before midnight. Fires once per day and per scope.
 */
async function notifyPace(snapshot, settings) {
  if (!settings.paceAlerts) return;
  ensureCatalog();

  const keyIds =
    settings.badgeMetric === 'balance'
      ? []
      : Array.isArray(settings.badgeApiKeys)
        ? settings.badgeApiKeys
        : [];
  const breach = forecastBudgetBreach(snapshot?.usage, settings, keyIds, new Date());
  if (!breach) return;

  const dayKey = snapshot?.todayKey || localDayKey();
  const marker = alertNoticeKey(dayKey, 'pace', breach.scope);
  if (!(await claimNotice(marker, dayKey))) return;

  const currency = snapshot?.usage?.currency || 'USD';
  const money = (value) => `${currency} ${Number(value).toFixed(2)}`;
  const suffix = breach.name ? t('notifyForKey', [breach.name]) : '';

  await safeNotify(marker, {
    title: t('notifyPaceTitle', [suffix]),
    message: t('notifyPaceMessage', [
      money(breach.spent),
      money(breach.budget),
      money(breach.projected),
      String(Math.round(breach.percent)),
      String(Math.max(1, Math.round(breach.hoursLeft))),
    ]),
    priority: 1,
  });
}

/**
 * Spike alert: today (or one key) is several times its own rolling average.
 * Today is excluded from the baseline, so the alert does not dilute itself.
 */
async function notifySpikes(snapshot, settings) {
  if (!settings.spikeAlerts) return;
  ensureCatalog();

  const ledger = snapshot?.ledger || null;
  if (!ledger) return;
  const dayKey = snapshot?.todayKey || localDayKey();
  const spikes = detectSpikes(ledger, snapshot?.usage, dayKey, {
    ratio: settings.spikeRatio,
  });

  const currency = snapshot?.usage?.currency || 'USD';
  const money = (value) => `${currency} ${Number(value).toFixed(2)}`;
  const found = [];
  if (spikes.account) found.push(spikes.account);
  found.push(...spikes.keys);

  for (const spike of found) {
    const marker = alertNoticeKey(dayKey, 'spike', spike.scope);
    if (!(await claimNotice(marker, dayKey))) continue;
    const suffix = spike.name ? t('notifyForKey', [spike.name]) : '';
    await safeNotify(marker, {
      title: t('notifySpikeTitle', [suffix]),
      message: t('notifySpikeMessage', [
        money(spike.spent),
        `${spike.ratio.toFixed(1)}x`,
        money(spike.average),
      ]),
      priority: 2,
    });
  }
}

/**
 * Key lifecycle alerts: a brand-new API key, or a key that has been idle for
 * longer than the configured number of days (paid-for but unused).
 */
async function notifyKeys(snapshot, settings) {
  const usage = snapshot?.usage;
  if (!usage) return;
  ensureCatalog();

  const dayKey = snapshot?.todayKey || localDayKey();
  const known = await getKeyRegistry();
  // A first ever refresh must not announce every existing key as "new".
  const firstRun = Object.keys(known).length === 0;

  const result = trackKeys(known, usage, dayKey, {
    inactiveDays: Number(settings.inactiveKeyDays) || 0,
    newKeys: !firstRun && settings.newKeyAlerts,
  });

  await saveKeyRegistry(result.registry);

  for (const key of result.newKeys) {
    const marker = alertNoticeKey(dayKey, 'new-key', key.id);
    if (!(await claimNotice(marker, dayKey))) continue;
    await safeNotify(marker, {
      title: t('notifyNewKeyTitle'),
      message: t('notifyNewKeyMessage', [key.name]),
      priority: 1,
    });
  }

  // Inactive keys are reported at most once per day each, and only when the
  // user asked for the alert (inactiveKeyDays > 0).
  for (const key of result.inactiveKeys) {
    const marker = alertNoticeKey(dayKey, 'inactive-key', key.id);
    if (!(await claimNotice(marker, dayKey))) continue;
    await safeNotify(marker, {
      title: t('notifyInactiveKeyTitle'),
      message: t('notifyInactiveKeyMessage', [key.name, String(key.days)]),
      priority: 0,
    });
  }
}

/**
 * Atomically-ish claims a notification marker for the day. Returns false when
 * the same marker was already used, so a rule cannot notify twice for one day.
 * Old markers are dropped on every write to keep the list short.
 */
async function claimNotice(marker, dayKey) {
  const { notified = [] } = await chrome.storage.local.get('notified');
  if (notified.includes(marker)) return false;
  const kept = notified.filter((entry) => entry.startsWith(dayKey));
  await chrome.storage.local.set({ notified: [...kept, marker] });
  return true;
}

/**
 * Windows renders `chrome.notifications` through the system toast, and text
 * that crosses that boundary is not always encoded correctly: non-ASCII
 * characters (Cyrillic in the title, an API key name…) arrive as U+FFFD boxes.
 * Every notification therefore goes through this one place, which normalises
 * the strings first so the payload handed to the OS is always clean UTF-8.
 */
async function createNotification(id, { title, message, priority = 1 }) {
  const options = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: normaliseNotificationText(title),
    message: normaliseNotificationText(message),
    priority,
  };
  try {
    await chrome.notifications.create(id, options);
  } catch (error) {
    console.warn('[DeepSeek Usage] notification failed:', error?.message || error);
  }
}

/** Creates a notification, swallowing failures (a missing icon, a rate cap…). */
async function safeNotify(id, { title, message, priority = 1 }) {
  await createNotification(id, { title, message, priority });
}

/**
 * Fetches the DeepSeek service status and notifies on state transitions.
 * Failure keeps the previous status; notification dedup is per incident id.
 */
async function checkStatus() {
  if (statusChecking) return statusChecking;
  statusChecking = (async () => {
    const settings = await getSettings();
    // Independent of the status page, but the same cadence: the pricing page is
    // re-read at most once a day (see `ensurePricing()`).
    void ensurePricing();
    const result = await fetchServiceStatus();
    if (!result.ok) return result;

    const current = result.status;
    const previous =
      (await chrome.storage.local.get(STORAGE_KEYS.status))[STORAGE_KEYS.status] || null;
    await chrome.storage.local.set({ [STORAGE_KEYS.status]: current });

    if (settings.statusNotifications) {
      ensureCatalog();
      await notifyStatus(previous, current);
    }
    return result;
  })();
  try {
    return await statusChecking;
  } finally {
    statusChecking = null;
  }
}

/** One notification per new incident, plus one on recovery. */
async function notifyStatus(previous, current) {
  const prevTrouble = hasIssues(previous);
  const currTrouble = hasIssues(current);

  if (prevTrouble && !currTrouble) {
    await createNotification('dsum-status-recovered', {
      title: t('notifyStatusRecoveredTitle'),
      message: t('notifyStatusRecoveredMessage'),
      priority: 0,
    });
    await chrome.storage.local.set({ [STORAGE_KEYS.statusNotified]: { ids: [] } });
    return;
  }

  const { ids = [] } = await chrome.storage.local.get(STORAGE_KEYS.statusNotified);
  const known = new Set(ids);
  const added = [];

  for (const incident of current?.incidents || []) {
    if (known.has(incident.id)) continue;
    known.add(incident.id);
    added.push(incident.id);

    const title =
      incident.kind === 'maintenance'
        ? t('notifyStatusMaintenanceTitle')
        : t('notifyStatusTitle');
    await createNotification(`dsum-status-${incident.id}`, {
      title,
      message: incident.summary || incident.title,
      priority: 2,
    });
  }

  if (added.length) {
    await chrome.storage.local.set({ [STORAGE_KEYS.statusNotified]: { ids: [...known].slice(-50) } });
  }
}

/** True when the status page reports an active incident or an outage. */
function hasIssues(status) {
  if (!status) return false;
  return statusHasTrouble(status) || Boolean(status.incidents?.length);
}

function withErrorKind(snapshot, lastError) {
  return { ...(snapshot || {}), lastErrorKind: lastError?.kind || null };
}

async function paintBadge(badge) {
  const text = badge?.text ? String(badge.text).slice(0, 5) : '';
  await chrome.action.setBadgeText({ text });
  if (text) {
    await chrome.action.setBadgeBackgroundColor({ color: badge.color || '#4b5563' });
  }
  await chrome.action.setTitle({ title: badge?.title || t('actionTitle') });
}

/**
 * Peak/off-peak schedule + prices from the pricing page.
 *
 * Read AT MOST once a day: the page changes rarely and the popup only needs
 * the stored copy. A failed read is retried after an hour so a momentary
 * network blip does not leave the fallback schedule in place for 24 h.
 * Several triggers (worker start, every refresh round, the status alarm) call
 * this; the stored timestamp is what actually throttles the fetch.
 */
let pricingRefreshing = null;

async function ensurePricing() {
  if (pricingRefreshing) return pricingRefreshing;
  pricingRefreshing = (async () => {
    const stored = (await chrome.storage.local.get(STORAGE_KEYS.pricing))[STORAGE_KEYS.pricing] || null;
    const checkedAt = Number(stored?.checkedAt) || 0;
    const ttl = stored?.ok === false ? PRICING_RETRY_MS : PRICING_TTL_MS;
    if (checkedAt && Date.now() - checkedAt < ttl) return stored;

    const result = await fetchPricingSchedule();
    const next = result.ok
      ? { ...normalisePricing(result.pricing), checkedAt: Date.now(), ok: true, error: null }
      : {
          ...normalisePricing(stored),
          checkedAt: Date.now(),
          ok: false,
          error: result.error || 'fetch-failed',
        };
    await chrome.storage.local.set({ [STORAGE_KEYS.pricing]: next });
    return next;
  })();
  try {
    return await pricingRefreshing;
  } finally {
    pricingRefreshing = null;
  }
}

async function scheduleAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(ALARM_NAME);
  if (settings.refreshMinutes > 0) {
    chrome.alarms.create(ALARM_NAME, {
      periodInMinutes: settings.refreshMinutes,
      delayInMinutes: 1,
    });
  }
}

/**
 * The status alarm runs independently of the usage refresh: it must survive an
 * unpacked-extension reload (which fires neither `onInstalled` nor `onStartup`).
 * It is re-created when missing, not on every worker start, so waking the
 * worker does not keep postponing it.
 */
async function ensureStatusAlarm() {
  try {
    const existing = await chrome.alarms.get(STATUS_ALARM_NAME);
    if (!existing) {
      chrome.alarms.create(STATUS_ALARM_NAME, {
        periodInMinutes: STATUS_PERIOD_MINUTES,
        delayInMinutes: 1,
      });
    }
  } catch {
    // alarms API unavailable — the popup-triggered check still works.
  }
}

// Re-create the status alarm as soon as the worker starts.
void ensureStatusAlarm();
// Cheap when the stored schedule is fresh (< 24 h); the fetch itself is
// throttled inside `ensurePricing()`.
void ensurePricing();
