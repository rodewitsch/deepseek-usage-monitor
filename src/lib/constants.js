// Shared constants and defaults.

export const PLATFORM_ORIGIN = 'https://platform.deepseek.com';
export const USAGE_PAGE_URL = `${PLATFORM_ORIGIN}/usage`;

/** DeepSeek public status page (Flashduty). */
export const STATUS_PAGE_URL = 'https://status.deepseek.com';
/**
 * JSON endpoint behind the status page. It sends no CORS headers, so it can
 * only be fetched from the service worker (which has `host_permissions`).
 * The page id `6410630422455` is baked into the status page HTML.
 */
export const STATUS_ENDPOINT = `${STATUS_PAGE_URL}/api/status-page/6410630422455/summary/active`;

/** Public pricing page (peak hours + per-model prices). */
export const PRICING_PAGE_URL = 'https://api-docs.deepseek.com/quick_start/pricing/';
/**
 * Markdown twin of the pricing page. It is a static asset (the rendered page
 * is a JS app), so the service worker can read it without opening a tab — the
 * same content, far easier to parse than the DOM.
 */
export const PRICING_MD_URL = 'https://api-docs.deepseek.com/quick_start/pricing.md';

export const ENDPOINTS = {
  userSummary: `${PLATFORM_ORIGIN}/api/v0/users/get_user_summary`,
  usageAmountByKey: `${PLATFORM_ORIGIN}/api/v0/usage/by_api_key/amount`,
  usageCostByKey: `${PLATFORM_ORIGIN}/api/v0/usage/by_api_key/cost`,
};

/** Cookie names that the DeepSeek console may use for its session token. */
export const TOKEN_COOKIE_NAMES = [
  'intercom-session',
  'userToken',
  'token',
  'access_token',
  'sessionToken',
  'session',
  'auth_token',
  'ds_session_id',
  '__Secure-next-auth.session-token',
];

/**
 * AWS WAF token-challenge cookies. The console API answers `202 text/html`
 * instead of JSON until the browser holds a valid challenge token.
 * `smidV2` is issued alongside the WAF token by the same challenge.
 */
export const WAF_COOKIE_NAMES = ['aws-waf-token', 'smidV2'];

/**
 * Popup sections, in their default order. `header` (brand, usage/settings/
 * refresh icons) is pinned (always visible, never reorderable) and is not part
 * of this list.
 * Declared before DEFAULT_SETTINGS, which uses POPUP_SECTION_IDS.
 */
export const POPUP_SECTIONS = [
  { id: 'summary', i18n: 'sectionSummaryName' },
  { id: 'budgets', i18n: 'sectionBudgetsName' },
  { id: 'pricing', i18n: 'sectionPricingName' },
  { id: 'forecast', i18n: 'forecastTitle' },
  { id: 'compare', i18n: 'sectionCompareName' },
  { id: 'chart', i18n: 'recentSpend' },
  { id: 'models', i18n: 'modelsTitle' },
  { id: 'keys', i18n: 'apiKeys' },
  { id: 'export', i18n: 'exportTitle' },
];

export const POPUP_SECTION_IDS = POPUP_SECTIONS.map((section) => section.id);

export const DEFAULT_SETTINGS = {
  /** What the toolbar badge shows. */
  badgeMetric: 'todayCost',
  /** API key ids the toolbar badge is measured for (empty = whole account). */
  badgeApiKeys: [],
  /** API key ids selected in the popup chart/budget (empty = whole account). */
  selectedApiKeys: [],
  /** Refresh interval in minutes (0 disables the background alarm). */
  refreshMinutes: 15,
  /** Show cents/tokens decimals on the popup cards. */
  showDecimals: true,
  /** Colour the badge red when the balance is below this value. */
  lowBalanceThreshold: 1,
  /** Daily spend budget for the whole account. 0 disables it. */
  dailyBudget: 0,
  /** Per-key daily budgets: `{ [apiKeyId]: budget }`. */
  keyBudgets: {},
  /** Ratio of the budget at which the badge turns orange (percent). */
  budgetWarnPercent: 90,
  /** Desktop notification when a budget is nearly used up or exceeded. */
  budgetNotifications: true,
  /** Warn when the pace so far will exceed the budget before midnight. */
  paceAlerts: true,
  /** Warn when a day's spend is far above the rolling average. */
  spikeAlerts: true,
  /** Multiplier over the rolling average that counts as a spike. */
  spikeRatio: 3,
  /** Notify when a new API key appears in the usage data. */
  newKeyAlerts: true,
  /** Notify when a key has not been used for this many days (0 = off). */
  inactiveKeyDays: 14,
  /** Keys unused for this long are highlighted in the popup key list. */
  inactiveKeyHighlight: true,
  /** Desktop notification when the wallet balance drops below the threshold. */
  lowBalanceNotifications: true,
  /** Desktop notification when DeepSeek has service issues (status page). */
  statusNotifications: true,
  /** Rolling window used to aggregate spend, in days. */
  windowDays: 30,
  /** Show the month-over-month block in the popup. */
  showMonthComparison: true,
  /** Show the "balance runs out on …" estimate in the popup. */
  showDepletion: true,
  /** Show the tariff panel (peak hours & pricing) in its compact form. */
  pricingCompact: false,
  /** Days of the ledger used for the depletion estimate (0 = whole ledger). */
  depletionWindowDays: 30,
  /** Opt-in: briefly open a background tab to refresh the console session. */
  wafTabRenew: false,
  /**
   * Open the console (once, in the background) when no session token can be
   * found — the only way the extension can restore it alone. Rate-limited.
   */
  autoOpenSession: true,
  /** Popup sections in display order. */
  popupSections: POPUP_SECTION_IDS,
  /** Popup sections the user has hidden. */
  popupHidden: [],
};

/** Distinct colours for plotting several API keys on one chart. */
export const SERIES_COLORS = [
  '#4d6bfe',
  '#d97706',
  '#067647',
  '#9333ea',
  '#0891b2',
  '#be123c',
  '#65a30d',
  '#475569',
];

/** Badge colours shared by the toolbar badge and the popup progress bar. */
export const BUDGET_COLORS = {
  ok: '#067647',
  warn: '#d97706',
  over: '#dc2626',
  neutral: '#4b5563',
  balance: '#2563eb',
};

export const STORAGE_KEYS = {
  settings: 'settings',
  token: 'platformToken',
  tokenSource: 'platformTokenSource',
  snapshot: 'usageSnapshot',
  lastError: 'lastError',
  /**
   * Legacy key from the stored-history era (up to 1.4.1). The ledger is now
   * read from the API, so this is only referenced to delete it on upgrade.
   */
  legacyHistory: 'usageHistory',
  /** API keys seen so far: `{ [id]: {name, firstSeen, lastSeen, lastUsedDay} }`. */
  keyRegistry: 'apiKeyRegistry',
  status: 'serviceStatus',
  statusNotified: 'statusNotified',
  /** Peak/off-peak schedule + prices read from the pricing page (daily). */
  pricing: 'pricingSchedule',
};
