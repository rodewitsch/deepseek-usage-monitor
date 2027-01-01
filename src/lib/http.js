import { ApiError } from './format.js';
import { delay, withWafRetry } from './waf.js';

const REQUEST_TIMEOUT = 20000;
/** How long a WAF-blocked request waits for a token renewal before giving up. */
const WAF_RETRY_DELAY = 1500;
/** Extra attempts for transient GET failures (network, timeouts, 429, 5xx). */
const TRANSIENT_RETRIES = 2;
const RETRY_BASE_DELAY = 500;
const RETRY_MAX_DELAY = 4000;

/**
 * Requests the DeepSeek console API.
 *
 * Important details verified against the live console:
 *  - `credentials: 'include'` is REQUIRED. The console sits behind AWS WAF and
 *    a request without the `aws-waf-token`/`smidV2` cookies gets `202 text/html`
 *    instead of JSON.
 *  - The session token comes from `localStorage.userToken` (`{"value":"..."}`)
 *    and is passed as `Authorization: Bearer <token>`.
 */
export async function requestJson(url, token, { platform = true } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  if (platform) {
    headers['x-client-platform'] = 'web';
    headers['x-client-version'] = '1.0.0';
  }

  try {
    try {
      const response = await fetch(url, {
        method: 'GET',
        // Usage changes continuously and the same URLs are queried by the open
        // console tab as well. Never let the browser reuse a cached response:
        // a stale 200 would otherwise keep replacing fresh numbers with old ones.
        cache: 'no-store',
        credentials: 'include',
        headers,
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new ApiError(
          'Session expired — open platform.deepseek.com and sign in again',
          'auth',
          response.status,
        );
      }

      // Read the body under the same timeout: a stalled response body used to
      // outlive the timer and leave a refresh hanging indefinitely.
      const text = await response.text();

      // 429 / 5xx are transient. They must not be parsed as a successful
      // envelope (a 500 JSON body used to pass straight through to the caller).
      if (response.status === 429 || response.status >= 500) {
        throw new ApiError(
          `Server temporarily unavailable (${response.status})`,
          'transient',
          response.status,
        );
      }

      try {
        return JSON.parse(text);
      } catch {
        // 202 + HTML is the WAF interstitial, not an expired session.
        if (response.status === 202) {
          throw new ApiError('Blocked by DeepSeek WAF', 'waf', response.status);
        }
        throw new ApiError(
          `Unexpected ${response.status} ${response.statusText || ''} response (not JSON)`.trim(),
          'parse',
          response.status,
        );
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        error?.name === 'AbortError' ? 'Request timed out' : `Network error: ${error.message}`,
        'network',
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Same as {@link requestJson}, with two resilience rules for idempotent GETs:
 *  - a WAF interception is retried once after a short pause so a token renewal
 *    that is already in flight can land before the error is reported;
 *  - transient network / timeout / 429 / 5xx failures are retried with
 *    exponential backoff and jitter, so one blip does not fail a whole refresh.
 */
export async function requestPlatformJson(
  url,
  token,
  { retries = TRANSIENT_RETRIES, retryDelayMs = RETRY_BASE_DELAY, sleep = delay, random = Math.random } = {},
) {
  let wafRetried = false;
  let transientAttempt = 0;

  for (;;) {
    try {
      return await withWafRetry(() => requestJson(url, token));
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;

      if (error.kind === 'waf' && !wafRetried) {
        wafRetried = true;
        await sleep(WAF_RETRY_DELAY);
        continue;
      }

      const retryable = error.kind === 'network' || error.kind === 'transient';
      if (retryable && transientAttempt < retries) {
        const base = Math.min(RETRY_MAX_DELAY, retryDelayMs * 2 ** transientAttempt);
        transientAttempt += 1;
        // Jitter avoids several parallel requests retrying in lockstep.
        const wait = Math.round(base * (0.8 + random() * 0.4));
        await sleep(wait);
        continue;
      }

      throw error;
    }
  }
}
