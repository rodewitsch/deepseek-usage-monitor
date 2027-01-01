import { fetchUsageByKey, parseBalance } from './api.js';
import { ENDPOINTS } from './constants.js';
import { ApiError, localDayKey } from './format.js';
import { requestPlatformJson } from './http.js';
import { t } from './i18n.js';
import { fetchLedger } from './ledger.js';
import { getSettings, getSnapshot, saveSnapshot, clearToken } from './settings.js';
import { discoverPlatformToken } from './token.js';

/** How far back the ledger reaches (in days). */
export const LEDGER_DAYS = 365;

/**
 * Fetches balance + usage and persists one snapshot object.
 * Returns `{ snapshot, lastError }`.
 */
export async function refreshUsage({ forceToken = false, reason = null } = {}) {
  const settings = await getSettings();
  const found = await discoverPlatformToken({ force: forceToken });
  let token = found.token;
  let source = found.source;

  if (!token) {
    const error = new ApiError(t('errorNoSession'), 'auth');
    // Which lookup failed decides whether `errorNoSession` is even accurate:
    // an already-open page WITHOUT a token means the user has to sign in,
    // while a missing/locked-down page just means the extension could not look.
    // `reason` (set by the caller) wins, e.g. "session-tab" after the console
    // tab was opened and still had no token.
    error.reason = reason || (found.sawPlatformPage ? 'signed-out' : 'no-token');
    const previous = await getSnapshot();
    await saveSnapshot(
      {
        ...(previous.snapshot || {}),
        updatedAt: previous.snapshot?.updatedAt || null,
        todayKey: localDayKey(),
      },
      { message: error.message, kind: error.kind, reason: error.reason, at: Date.now() },
    );
    return {
      snapshot: (await getSnapshot()).snapshot,
      lastError: { message: error.message, kind: 'auth', reason: error.reason, at: Date.now() },
    };
  }

  let outcome = await load(token, settings);
  const authError =
    outcome.balanceError?.kind === 'auth'
      ? outcome.balanceError
      : outcome.usageError?.kind === 'auth'
        ? outcome.usageError
        : null;
  // A cached token can go stale (or be the wrong key). Drop it, re-read the
  // session from the browser and try exactly once more. The balance is fetched
  // before this retry and may already have been persisted from the old token;
  // a successful retry overwrites it with the fresh account's figures.
  if (authError && !forceToken) {
    console.warn('[DeepSeek Usage] token rejected, re-reading the session');
    await clearToken();
    const retry = await discoverPlatformToken({ force: true });
    if (retry.token && retry.token !== token) {
      token = retry.token;
      source = retry.source;
      outcome = await load(token, settings);
    } else {
      // Re-reading produced the same token (or none): the session itself is
      // invalid, so never keep feeding the same rejected token to the API.
      await clearToken();
      return failWith(authError);
    }
  }

  if (outcome.balanceError || outcome.usageError) {
    return failWith(primaryError(outcome.balanceError, outcome.usageError));
  }

  const { balance, usage } = outcome;

  const now = new Date();
  const todayKey = localDayKey(now);
  // The ledger costs up to twelve more requests, so it is read BEFORE the
  // snapshot is assembled: storing the usage first and the ledger afterwards
  // left the popup painting a ledger without today's bar for several seconds.
  const ledger = await buildLedger(token, todayKey);

  const snapshot = {
    updatedAt: Date.now(),
    todayKey,
    tokenSource: source,
    balance,
    balanceUpdatedAt: outcome.balanceAt || Date.now(),
    usage,
    // The day-by-day ledger is read from the API in 31-day chunks (see
    // `ledger.js`), so nothing is accumulated locally. A failure there must
    // never fail the whole refresh — the snapshot is usable without it.
    ledger,
  };

  await saveSnapshot(snapshot, null);
  return { snapshot, lastError: null };
}

/**
 * Builds the ledger for the last year, falling back to whatever the previous
 * snapshot holds when the API refuses mid-way.
 *
 * @param {string} token
 * @param {string} todayKey
 * @returns {Promise<{currency: string|null, days: object, keys: object} | null>}
 */
export async function buildLedger(token, todayKey = localDayKey()) {
  try {
    return await fetchLedger(token, { days: LEDGER_DAYS, todayKey });
  } catch (error) {
    console.warn('[DeepSeek Usage] ledger build failed:', error?.message || error);
    const previous = await getSnapshot();
    return previous.snapshot?.ledger || null;
  }
}

async function load(token, settings) {
  const now = new Date();
  let balanceAt = 0;

  // The wallet balance is independent of usage and the day-by-day ledger.
  // Persist it as soon as its request resolves, BEFORE waiting for usage: a
  // slow/failing usage endpoint (or the 12-request ledger afterwards) must not
  // keep a valid balance from being stored and painted.
  const balanceTask = requestPlatformJson(ENDPOINTS.userSummary, token)
    .then(parseBalance)
    .then(async (balance) => {
      balanceAt = Date.now();
      await persistBalance(balance, balanceAt);
      return balance;
    });

  const usageTask = fetchUsageByKey(token, { windowDays: settings.windowDays, now });

  const [balanceResult, usageResult] = await Promise.allSettled([
    balanceTask,
    usageTask,
  ]);

  return {
    balance: balanceResult.status === 'fulfilled' ? balanceResult.value : null,
    balanceAt,
    usage: usageResult.status === 'fulfilled' ? usageResult.value : null,
    balanceError: balanceResult.status === 'rejected' ? normaliseError(balanceResult.reason) : null,
    usageError: usageResult.status === 'rejected' ? normaliseError(usageResult.reason) : null,
  };
}

/**
 * Writes a freshly fetched balance into the stored snapshot immediately.
 * The old `updatedAt` is deliberately left untouched: usage in that snapshot
 * may still be stale, so only a complete round may claim the snapshot is fresh.
 */
async function persistBalance(balance, fetchedAt) {
  const previous = await getSnapshot();
  const next = {
    ...(previous.snapshot || {}),
    balance,
    balanceUpdatedAt: fetchedAt,
  };
  await saveSnapshot(next, previous.lastError);
}

/**
 * Chooses which error best explains a failed round. Auth and WAF deserve
 * priority because the caller has dedicated recovery paths for them; a
 * transient error on one endpoint must not hide a blocked session.
 */
function primaryError(balanceError, usageError) {
  if (!balanceError) return usageError;
  if (!usageError) return balanceError;
  const priority = { auth: 0, waf: 1, transient: 2, network: 3, api: 4, parse: 5 };
  const balanceRank = priority[balanceError.kind] ?? 6;
  const usageRank = priority[usageError.kind] ?? 6;
  return usageRank < balanceRank ? usageError : balanceError;
}

/**
 * Keeps the previous numbers visible instead of blanking them.
 *
 * "Today" is the one figure that must NOT survive a failed refresh: a value
 * from hours ago shown as today's spend is worse than no value at all. It is
 * therefore replaced with `null` (the UI renders "—") rather than with `0`,
 * which used to be indistinguishable from a genuinely empty day.
 */
async function failWith(error) {
  const normalised = normaliseError(error);
  console.warn('[DeepSeek Usage] refresh failed:', normalised.message);
  const previous = await getSnapshot();
  const stale = previous.snapshot
    ? {
        ...previous.snapshot,
        usage: previous.snapshot.usage
          ? {
              ...previous.snapshot.usage,
              // `null` means "unknown" to the UI, but `Number(null) === 0`, so
              // a later merge would read it as a real zero and store that. The
              // previous count is kept and only flagged as unknown.
              todayCost: null,
              todayTokens: previous.snapshot.usage.todayTokens ?? null,
              todayUnknown: true,
              stale: true,
            }
          : null,
        stale: true,
      }
    : null;
  const lastError = { message: normalised.message, kind: normalised.kind, at: Date.now() };
  await saveSnapshot(stale, lastError);
  return { snapshot: stale, lastError };
}

function normaliseError(error) {
  if (error instanceof ApiError) return error;
  return new ApiError(error?.message || String(error), 'api');
}
