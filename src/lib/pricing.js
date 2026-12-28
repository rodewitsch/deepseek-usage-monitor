import { PRICING_MD_URL } from './constants.js';

/**
 * Peak / off-peak schedule and per-model prices, read from the public pricing
 * page (https://api-docs.deepseek.com/quick_start/pricing/).
 *
 * The page is fetched at most once a day by the service worker, from the
 * markdown twin of the page — the rendered page is a JS app, the `.md` is the
 * same text without the DOM. The popup never touches the network: it reads the
 * stored schedule and decides locally whether *now* is a peak hour.
 *
 * The sentence the schedule is parsed from (verified 2026-12-28):
 *   "(2) Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00
 *    and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public
 *    holidays. All other hours are off-peak, including weekends and Chinese
 *    public holidays in full."
 *
 * Chinese public holidays are NOT in the document as dates, so they cannot be
 * applied; the UI says so instead of pretending to know them.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/** A successful read is reused for a day — the page changes rarely. */
export const PRICING_TTL_MS = DAY_MS;
/** A failed read is retried after an hour instead of on every refresh. */
export const PRICING_RETRY_MS = 60 * 60 * 1000;

/**
 * Built-in copy of the schedule and prices: used before the first successful
 * fetch and whenever the page cannot be parsed (the popup must never be blank).
 * Windows are UTC minutes of the day, `[start, end)`.
 */
export const FALLBACK_PRICING = {
  peakWindows: [
    [60, 240], // 01:00 – 04:00
    [360, 600], // 06:00 – 10:00
  ],
  offPeakRatio: 0.5,
  models: [
    {
      id: 'deepseek-flash',
      peak: { hit: 0.006, miss: 0.3, out: 1.2 },
      offPeak: { hit: 0.003, miss: 0.15, out: 0.6 },
    },
    {
      id: 'deepseek-v4-pro',
      peak: { hit: 0.044, miss: 1.32, out: 3.96 },
      offPeak: { hit: 0.022, miss: 0.66, out: 1.98 },
    },
  ],
};

/** Fetches the pricing markdown and parses it. Never throws. */
export async function fetchPricingSchedule({ timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(PRICING_MD_URL, {
      headers: { Accept: 'text/markdown, text/plain' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const text = await response.text();
    const pricing = parsePricingMarkdown(text);
    return { ok: true, pricing };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the schedule note and the price table out of the markdown page.
 * Every missing piece falls back to {@link FALLBACK_PRICING}, so a layout
 * change on the page degrades to the built-in numbers instead of crashing.
 */
export function parsePricingMarkdown(text) {
  const source = String(text || '');
  const peakWindows = parsePeakWindows(source);
  const offPeakRatio = parseOffPeakRatio(source);
  const models = parseModelPrices(source, offPeakRatio);

  return normalisePricing({
    peakWindows: peakWindows.length ? peakWindows : FALLBACK_PRICING.peakWindows,
    offPeakRatio,
    models: models.length ? models : FALLBACK_PRICING.models,
  });
}

/** `01:00 - 04:00 and 06:00 - 10:00 UTC` → `[[60, 240], [360, 600]]`. */
function parsePeakWindows(text) {
  const flat = text.replace(/\s+/g, ' ');
  const sentence = flat.match(/Peak hours are([^.]*)\./i);
  if (!sentence) return [];

  const windows = [];
  const range = /(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/g;
  let match;
  while ((match = range.exec(sentence[1])) !== null) {
    const start = Number(match[1]) * 60 + Number(match[2]);
    const end = Number(match[3]) * 60 + Number(match[4]);
    if (start >= 0 && start < 1440 && end > 0 && end <= 1440 && start !== end) {
      windows.push([start, end]);
    }
  }
  return windows.sort((a, b) => a[0] - b[0]);
}

/** "Off-peak rates are half of the peak rates" → 0.5. */
function parseOffPeakRatio(text) {
  const flat = text.replace(/\s+/g, ' ');
  if (/off-?peak rates are half (of )?the peak/i.test(flat)) return 0.5;
  const percent = flat.match(/off-?peak rates are (\d+(?:\.\d+)?)\s*%/i);
  if (percent) {
    const value = Number(percent[1]) / 100;
    if (value > 0 && value <= 1) return value;
  }
  return FALLBACK_PRICING.offPeakRatio;
}

/**
 * The price table is a markdown grid of rows shaped like
 *
 *   | PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | OFF-PEAK | $0.003 | $0.022 |
 *   | PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK     | $0.006 | $0.044 |
 *
 * The model ids come from the header row (`| MODEL | MODEL | MODEL | id | id |`),
 * the tier from the `PEAK` / `OFF-PEAK` cell, the field from the label cell.
 */
function parseModelPrices(text, offPeakRatio) {
  const lines = String(text || '').split(/\r?\n/);
  let modelIds = null;
  /** @type {{ tier: string, field: string, values: number[] }[]} */
  const rows = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());

    if (!modelIds && /^MODEL$/i.test(cells[0] || '')) {
      const ids = cells
        .map((cell) => cell.replace(/\(\d+\)/g, '').trim())
        .filter((cell) => /^deepseek[-_a-z0-9.]*$/i.test(cell));
      if (ids.length) {
        modelIds = ids;
        continue;
      }
    }

    const tierCell = cells.find((cell) => /^(off-?peak|peak)$/i.test(cell));
    if (!tierCell) continue;
    const tier = /^off/i.test(tierCell) ? 'offPeak' : 'peak';

    const label = cells.join(' ').toUpperCase();
    const field = /CACHE HIT/.test(label)
      ? 'hit'
      : /CACHE MISS/.test(label)
        ? 'miss'
        : /OUTPUT/.test(label)
          ? 'out'
          : null;
    if (!field) continue;

    const values = cells
      .filter((cell) => /^\$\s*\d/.test(cell))
      .map((cell) => Number(cell.replace(/[^\d.]/g, '')));
    if (!values.length) continue;
    rows.push({ tier, field, values });
  }

  const ids = modelIds || [];
  if (!ids.length || !rows.length) return [];

  const models = ids.map((id) => ({
    id,
    peak: {},
    offPeak: {},
  }));

  for (const row of rows) {
    // Price columns are right-aligned with the model columns in case a cell
    // holds a footnote instead of a value.
    const offset = ids.length - row.values.length;
    ids.forEach((_id, index) => {
      const value = row.values[index - offset];
      if (!Number.isFinite(value)) return;
      models[index][row.tier][row.field] = value;
    });
  }

  return models.filter((model) => {
    const complete = (tier) => ['hit', 'miss', 'out'].every((field) => Number.isFinite(tier[field]));
    if (!complete(model.peak) && complete(model.offPeak)) {
      model.peak = scalePrices(model.offPeak, 1 / offPeakRatio);
    }
    if (!complete(model.offPeak) && complete(model.peak)) {
      model.offPeak = scalePrices(model.peak, offPeakRatio);
    }
    return complete(model.peak) && complete(model.offPeak);
  });
}

function scalePrices(prices, factor) {
  const scale = (value) => Number((Number(value) * factor).toFixed(6));
  return { hit: scale(prices.hit), miss: scale(prices.miss), out: scale(prices.out) };
}

/**
 * Coerces anything (stored JSON, a partial parse, `null`) into the shape the
 * UI and the peak-hour maths expect, filling gaps from the built-in copy.
 */
export function normalisePricing(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const offPeakRatio = normaliseRatio(source.offPeakRatio);
  const peakWindows = normaliseWindows(source.peakWindows);
  const models = normaliseModels(source.models);

  return {
    peakWindows,
    offPeakRatio,
    models,
    checkedAt: Number(source.checkedAt) || 0,
    ok: source.ok !== false,
  };
}

function normaliseRatio(value) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) return parsed;
  return FALLBACK_PRICING.offPeakRatio;
}

function normaliseWindows(value) {
  const windows = (Array.isArray(value) ? value : [])
    .map((window) => (Array.isArray(window) ? [Number(window[0]), Number(window[1])] : null))
    .filter(
      (window) =>
        window &&
        Number.isFinite(window[0]) &&
        Number.isFinite(window[1]) &&
        window[0] >= 0 &&
        window[0] < 1440 &&
        window[1] > 0 &&
        window[1] <= 1440 &&
        window[0] !== window[1],
    );
  return windows.length ? windows : FALLBACK_PRICING.peakWindows.map((window) => [...window]);
}

function normaliseModels(value) {
  const models = (Array.isArray(value) ? value : [])
    .map((model) => {
      const id = String(model?.id || '').trim();
      const peak = normalisePrices(model?.peak);
      const offPeak = normalisePrices(model?.offPeak);
      if (!id || !peak || !offPeak) return null;
      return { id, peak, offPeak };
    })
    .filter(Boolean);
  return models.length
    ? models
    : FALLBACK_PRICING.models.map((model) => ({ ...model, peak: { ...model.peak }, offPeak: { ...model.offPeak } }));
}

function normalisePrices(value) {
  if (!value || typeof value !== 'object') return null;
  const prices = {
    hit: Number(value.hit),
    miss: Number(value.miss),
    out: Number(value.out),
  };
  if (!Object.values(prices).every(Number.isFinite)) return null;
  return prices;
}

/** UTC minutes of the day (`0`…`1439`). */
export function utcMinutes(date) {
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

/**
 * True when `date` falls into a peak window: Monday–Friday (UTC) inside one of
 * the ranges from the pricing page. Weekends are off-peak all day. Chinese
 * public holidays are off-peak too — they are not in the document as dates,
 * so they cannot be detected here.
 */
export function isPeak(date, pricing) {
  const schedule = normalisePricing(pricing);
  const day = date.getUTCDay(); // 0 = Sunday
  if (day === 0 || day === 6) return false;
  const minute = utcMinutes(date);
  return schedule.peakWindows.some(([start, end]) => coversWindow(start, end, minute));
}

function coversWindow(start, end, minute) {
  if (end > start) return minute >= start && minute < end;
  // A window that crosses midnight: [start, 24h) ∪ [0, end).
  return minute >= start || minute < end;
}

/**
 * The next moment the peak/off-peak state flips: `{at, peak}` (`peak` = the
 * state AFTER the flip), or `null` when the schedule has no windows.
 */
export function nextTransition(date, pricing) {
  const schedule = normalisePricing(pricing);
  const current = isPeak(date, schedule);
  const now = date.getTime();
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const candidates = [];

  for (let offset = 0; offset <= 8; offset += 1) {
    const base = dayStart + offset * DAY_MS;
    for (const [start, end] of schedule.peakWindows) {
      candidates.push(base + start * MINUTE_MS, base + end * MINUTE_MS);
    }
  }
  candidates.sort((a, b) => a - b);

  for (const at of candidates) {
    if (at <= now) continue;
    if (isPeak(new Date(at), schedule) !== current) return { at, peak: !current };
  }
  return null;
}

/** `[60, 240]` → `01:00`. */
export function formatUtcClock(minutes) {
  const value = ((Math.round(Number(minutes) || 0) % 1440) + 1440) % 1440;
  const hours = String(Math.floor(value / 60)).padStart(2, '0');
  return `${hours}:${String(value % 60).padStart(2, '0')}`;
}

/** `[[60, 240], [360, 600]]` → `01:00–04:00, 06:00–10:00`. */
export function describeWindows(windows) {
  return (Array.isArray(windows) ? windows : [])
    .map(([start, end]) => `${formatUtcClock(start)}–${formatUtcClock(end)}`)
    .join(', ');
}
