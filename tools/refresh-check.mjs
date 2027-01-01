// Checks for refresh resilience: HTTP retries, early balance persistence,
// coalesced refresh rounds and balance freshness across fallback merges.
// Plain module calls with mocked chrome.* / fetch — no browser required.
import assert from 'node:assert/strict';
import { ApiError } from '../src/lib/format.js';
import { requestPlatformJson } from '../src/lib/http.js';
import { refreshUsage } from '../src/lib/refresh.js';
import { createRefreshQueue } from '../src/lib/refresh-queue.js';
import { mergeScrapedSnapshot, pickFreshBalance } from '../src/lib/scrape.js';
import { STORAGE_KEYS } from '../src/lib/constants.js';

const originalFetch = globalThis.fetch;
const originalChrome = globalThis.chrome;
const sleepCalls = [];
const noWait = async (ms) => { sleepCalls.push(ms); };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(predicate, label) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

function jsonResponse(payload, status = 200) {
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

const envelope = (bizData) => ({ code: 0, data: { biz_code: 0, biz_data: bizData } });
const summary = (total) =>
  envelope({ normal_wallets: [{ currency: 'USD', balance: String(total) }], bonus_wallets: [] });
const emptyUsage = () => ({ series: [] });
const emptyCost = () => ({ data: [] });

// --- HTTP retries ---------------------------------------------------------
{
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls < 3) return jsonResponse('temporary failure', 503);
    return jsonResponse({ ok: true });
  };
  sleepCalls.length = 0;
  const result = await requestPlatformJson('https://example.test/api', 'token', {
    sleep: noWait,
    random: () => 0.5,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3, 'two transient retries before giving up');
  assert.deepEqual(sleepCalls, [500, 1000], 'exponential backoff between attempts');
}

{
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('network down');
    return jsonResponse({ ok: true });
  };
  const result = await requestPlatformJson('https://example.test/api', 'token', {
    sleep: noWait,
    random: () => 0.5,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2, 'a network error is retried');
}

{
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return jsonResponse('still down', 429);
  };
  await assert.rejects(
    () => requestPlatformJson('https://example.test/api', 'token', { sleep: noWait, random: () => 0.5 }),
    (error) => error instanceof ApiError && error.kind === 'transient',
  );
  assert.equal(calls, 3, 'retry budget is 1 + 2 extra attempts');
}

{
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return jsonResponse({ message: 'nope' }, 401);
  };
  await assert.rejects(
    () => requestPlatformJson('https://example.test/api', 'token', { sleep: noWait }),
    (error) => error instanceof ApiError && error.kind === 'auth',
  );
  assert.equal(calls, 1, 'auth errors are never retried blindly');
}

{
  // 202 + HTML is the WAF interstitial: one delayed retry, then report. 
  globalThis.chrome = {
    ...originalChrome,
    cookies: { getAll: async () => [{ name: 'aws-waf-token', value: 'old', expirationDate: Date.now() / 1000 + 60 }] },
  };
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonResponse('<html>challenge</html>', 202);
    return jsonResponse({ ok: true });
  };
  sleepCalls.length = 0;
  const result = await requestPlatformJson('https://example.test/api', 'token', { sleep: noWait });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2, 'one WAF retry after the token renewal delay');
  assert.deepEqual(sleepCalls, [1500]);
}

globalThis.fetch = originalFetch;

// --- merge freshness ------------------------------------------------------
{
  const previous = {
    balance: { currency: 'USD', total: 5, toppedUp: 5, granted: 0, isAvailable: true },
    balanceUpdatedAt: 100,
    usage: { currency: 'USD', keys: [], windowCost: 2, windowTokens: 10, todayCost: 1, todayTokens: 1 },
    todayKey: '2026-11-10',
  };
  const scraped = mergeScrapedSnapshot(
    {
      capturedAt: 200,
      balance: 7,
      currency: 'USD',
      toppedUp: 7,
      granted: 0,
      todayCost: 3,
      todayTokens: 30,
    },
    previous,
  );
  assert.equal(scraped.balance.total, 7);
  assert.equal(scraped.balanceUpdatedAt, 200);

  // A page without a readable wallet figure must not wipe the stored balance.
  const noBalance = mergeScrapedSnapshot({ capturedAt: 300, todayTokens: 40, todayCost: 4 }, scraped);
  assert.equal(noBalance.balance.total, 7);
  assert.equal(noBalance.balanceUpdatedAt, 200);

  // The API persisted a newer balance after the page was scraped.
  const freshApi = { balance: { currency: 'USD', total: 9 }, balanceUpdatedAt: 400 };
  assert.equal(pickFreshBalance(scraped, freshApi).balance.total, 9);
  assert.equal(pickFreshBalance(scraped, freshApi).balanceUpdatedAt, 400);
  assert.equal(
    pickFreshBalance(scraped, { balance: { total: 4 }, balanceUpdatedAt: 150 }).balance.total,
    7,
    'an older API balance must not overwrite a newer scrape',
  );
  assert.equal(pickFreshBalance(scraped, freshApi).usage.todayCost, scraped.usage.todayCost);
}

// --- refresh queue --------------------------------------------------------
{
  const calls = [];
  const resolvers = [];
  const queue = createRefreshQueue(({ forceToken }) => {
    calls.push(forceToken);
    return new Promise((resolve) => resolvers.push(resolve));
  });
  const first = queue.request({ forceToken: false });
  const forced = queue.request({ forceToken: true });
  const third = queue.request({ forceToken: false });
  assert.deepEqual(calls, [false], 'requests during an active round join one follow-up');
  resolvers[0]('first-result');
  assert.equal(await first, 'first-result');
  await waitFor(() => calls.length === 2, 'follow-up round');
  assert.deepEqual(calls, [false, true], 'forceToken is OR-ed into the single follow-up');
  resolvers[1]('second-result');
  assert.equal(await forced, 'second-result');
  assert.equal(await third, 'second-result');
  assert.deepEqual(calls, [false, true], 'all waiters share the same follow-up');
}

{
  // Even a failed round must not strand the queued follow-up.
  const calls = [];
  let rejectFirst;
  const queue = createRefreshQueue(({ forceToken }) => {
    calls.push(forceToken);
    if (calls.length === 1) return new Promise((_, reject) => { rejectFirst = reject; });
    return Promise.resolve('recovered');
  });
  const first = queue.request();
  const second = queue.request({ forceToken: true });
  rejectFirst(new Error('boom'));
  await assert.rejects(() => first, /boom/);
  assert.equal(await second, 'recovered');
  assert.deepEqual(calls, [false, true]);
}

// --- refreshUsage with mocked chrome storage + fetch ----------------------
function installChrome(initial) {
  const store = { ...initial };
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (typeof keys === 'string') return { [keys]: store[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, store[key]]));
          return { ...store };
        },
        async set(values) {
          Object.assign(store, values);
        },
        async remove(keys) {
          for (const key of [].concat(keys)) delete store[key];
        },
      },
    },
    cookies: { getAll: async () => [] },
    tabs: { query: async () => [] },
    i18n: { getUILanguage: () => 'en', getMessage: () => null },
  };
  return store;
}

function baseStore() {
  return {
    [STORAGE_KEYS.token]: 'test-token',
    [STORAGE_KEYS.tokenSource]: 'page',
    [STORAGE_KEYS.snapshot]: {
      updatedAt: 111,
      todayKey: '2026-11-10',
      tokenSource: 'page',
      balance: { currency: 'USD', total: 5, toppedUp: 5, granted: 0, isAvailable: true },
      balanceUpdatedAt: 111,
      usage: {
        currency: 'USD',
        todayCost: 1,
        todayTokens: 10,
        windowCost: 2,
        windowTokens: 20,
        priorDaysCost: 1,
        daily: [],
        models: null,
        keys: [],
      },
      ledger: null,
    },
  };
}

function mockPlatformFetch({
  balanceTotal = 15,
  balanceStatus = 200,
  usageError = false,
  gate = null,
  onSummaryResolved = null,
} = {}) {
  let summaryCalls = 0;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('/users/get_user_summary')) {
      summaryCalls += 1;
      if (balanceStatus !== 200) return jsonResponse('down', balanceStatus);
      const response = jsonResponse(summary(balanceTotal));
      if (onSummaryResolved) onSummaryResolved();
      return response;
    }
    if (gate) await gate;
    if (usageError) return jsonResponse({ code: 123, msg: 'usage down' });
    if (href.includes('/amount')) return jsonResponse(envelope(emptyUsage()));
    if (href.includes('/cost')) return jsonResponse(envelope(emptyCost()));
    throw new Error(`unexpected URL ${href}`);
  };
  return () => summaryCalls;
}

{
  // The balance is stored as soon as it arrives, while usage is still pending.
  const store = installChrome(baseStore());
  let releaseUsage;
  const gate = new Promise((resolve) => { releaseUsage = resolve; });
  let summarySeen = false;
  mockPlatformFetch({ balanceTotal: 15, gate, onSummaryResolved: () => { summarySeen = true; } });
  const pending = refreshUsage();
  await waitFor(() => summarySeen && store[STORAGE_KEYS.snapshot]?.balance?.total === 15, 'early balance persist');
  const midway = store[STORAGE_KEYS.snapshot];
  assert.equal(midway.updatedAt, 111, 'an incomplete round must not claim fresh usage');
  assert.equal(midway.usage.todayCost, 1, 'previous usage stays intact while still loading');
  releaseUsage();
  const result = await pending;
  assert.equal(result.lastError, null);
  assert.equal(store[STORAGE_KEYS.snapshot].balance.total, 15);
  assert.ok(store[STORAGE_KEYS.snapshot].updatedAt > 111, 'a complete round updates the timestamp');
  assert.ok(store[STORAGE_KEYS.snapshot].balanceUpdatedAt > 111);
}

{
  // A failing usage endpoint does not discard the freshly fetched balance.
  const store = installChrome(baseStore());
  mockPlatformFetch({ balanceTotal: 20, usageError: true });
  const result = await refreshUsage();
  assert.ok(result.lastError, 'the usage failure is still reported');
  const saved = store[STORAGE_KEYS.snapshot];
  assert.equal(saved.balance.total, 20, 'fresh balance survives a failed usage lookup');
  assert.equal(saved.usage.todayCost, null, 'today is unknown after a failed round');
  assert.equal(saved.usage.todayUnknown, true);
  assert.equal(saved.stale, true);
  assert.equal(saved.updatedAt, 111, 'old usage timestamp is preserved');
  assert.ok(saved.balanceUpdatedAt > 111);
}

{
  // A failing balance endpoint keeps the last known balance and reports it.
  const store = installChrome(baseStore());
  mockPlatformFetch({ balanceStatus: 503 });
  const result = await refreshUsage();
  assert.ok(result.lastError);
  assert.equal(store[STORAGE_KEYS.snapshot].balance.total, 5, 'old balance is never wiped');
  assert.equal(store[STORAGE_KEYS.snapshot].stale, true);
}

globalThis.fetch = originalFetch;
globalThis.chrome = originalChrome;
console.log('refresh resilience checks passed');
