window.AITrace = window.AITrace || {
    step: () => {}, end: () => {}
};
/**
 * API Utility Functions with Smart Model Fallback
 * FACIT - Gemini AI Integration
 * 
 * قوانین انتخاب مدل:
 * 1. اگر کاربر مدل خاصی انتخاب کرده → فقط همان مدل
 * 2. در حالت Auto → فقط مدل‌های فعال (کپسول روشن)
 * 3. intent تعیین‌کننده ترتیب: quick = ضعیف‌ترین اول، strong = قوی‌ترین اول
 * 
 * استراتژی کلیدها:
 * 1. کلیدها رندوم انتخاب می‌شوند (توزیع بار)
 * 2. برای هر مدل، همه کلیدها امتحان می‌شوند
 * 3. اگر موفق شد → برگشت، اگر همه fail شدند → مدل بعدی
 */

// ═══════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════

const RETRY_CONFIG = {
    maxRetries: 2,          // 1 initial + 1 retry on 5xx to avoid wasting time on overloaded models
    initialDelay: 1200,
    maxDelay: 4000,
    timeout: 45000          // 45 seconds default (adaptive per intent)
};

const ERROR_TYPES = {
    NETWORK: 'NETWORK_ERROR',
    AUTH: 'AUTH_ERROR',
    SERVER: 'SERVER_ERROR',
    UNKNOWN: 'UNKNOWN_ERROR',
    MODEL_ERROR: 'MODEL_ERROR'
};

const ERROR_MESSAGES = {
    [ERROR_TYPES.NETWORK]: 'خطا در اتصال به اینترنت.',
    [ERROR_TYPES.AUTH]: 'کلید API معتبر نیست.',
    [ERROR_TYPES.SERVER]: 'خطای سرویس گوگل.',
    [ERROR_TYPES.UNKNOWN]: 'خطای ناشناخته.',
    [ERROR_TYPES.MODEL_ERROR]: 'مدل‌های درخواست شده در دسترس نیستند.'
};

// ═══════════════════════════════════════════════════════════════════
// AI MODEL REGISTRY (SINGLE SOURCE OF TRUTH)
// ═══════════════════════════════════════════════════════════════════
// How to add, reorder, or retire Gemini models in the future:
//   1. Edit ONLY `AI_MODEL_REGISTRY` below (ordered strongest → weakest).
//      - `roles`: ['strong', 'quick'] = eligible for main modal generation AND quick helpers.
//                 ['quick']           = fast/lite model used ONLY for quick tasks (spell/homograph
//                                       preflight, small fixers); NEVER used for main modal generation
//                                       in Auto mode (preserving full modal quality).
//      - `thinking`: per-intent `thinkingLevel` ('minimal' | 'low' | 'medium' | 'high') and
//                    whether the model accepts 'minimal' without returning HTTP 400.
//      - `stripSamplingParams`: true for Gemini 3.x / 4.x+ models (Google API rejects temperature/topP/topK).
//   2. If retiring an old model ID, add `'old-id': 'new-canonical-id'` to `DEPRECATED_MODEL_ALIASES`
//      so existing users' saved `localStorage.preferred_model` migrates automatically.
//   3. Everything else (fallback chains, display names, thinkingConfig, validation) derives automatically.
const AI_MODEL_REGISTRY = Object.freeze([
    Object.freeze({
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        tier: 'strong',
        roles: Object.freeze(['strong', 'quick']),
        thinking: Object.freeze({ strong: 'medium', quick: 'low', supportsMinimal: false }),
        stripSamplingParams: true,
        enabledByDefault: true
    }),
    Object.freeze({
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        tier: 'balanced',
        roles: Object.freeze(['strong', 'quick']),
        thinking: Object.freeze({ strong: 'medium', quick: 'low', supportsMinimal: false }),
        stripSamplingParams: true,
        enabledByDefault: true
    }),
    Object.freeze({
        id: 'gemini-3.6-flash',
        label: 'Gemini 3.6 Flash',
        tier: 'balanced',
        roles: Object.freeze(['strong', 'quick']),
        thinking: Object.freeze({ strong: 'medium', quick: 'minimal', supportsMinimal: true }),
        stripSamplingParams: true,
        enabledByDefault: true
    }),
    Object.freeze({
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash Lite',
        tier: 'lite',
        roles: Object.freeze(['quick']), // Fast/lite: quick tasks only — never degrades main modal quality
        thinking: Object.freeze({ strong: 'low', quick: 'minimal', supportsMinimal: true }),
        stripSamplingParams: true,
        enabledByDefault: true
    })
]);

// Retired / preview / auto-routed model IDs → active canonical target in AI_MODEL_REGISTRY.
const DEPRECATED_MODEL_ALIASES = Object.freeze({
    'gemini-3.7-flash': 'gemini-3.8-flash',
    'gemini-3.5-flash': 'gemini-3.6-flash',
    'gemini-3-flash-preview': 'gemini-3.6-flash',
    'gemini-3-pro-preview': 'gemini-4-hydrogen',
    'gemini-3.1-pro-preview': 'gemini-4-hydrogen',
    'gemini-2.5-flash': 'gemini-3.5-flash-lite',
    'gemini-2.5-pro': 'gemini-3.8-flash',
    'gemini-2.0-flash': 'gemini-3.6-flash',
    'gemini-2.0-flash-thinking-exp': 'gemini-3.6-flash',
    'gemini-2.0-pro-exp': 'gemini-4-hydrogen',
    'gemini-1.5-pro': 'gemini-4-hydrogen',
    'gemini-1.5-flash': 'gemini-3.6-flash'
});

// Historical/paid-tier display labels (for rendering old stored `usedModel` badges cleanly)
const LEGACY_MODEL_DISPLAY_NAMES = Object.freeze({
    'gemini-4-argon': 'Gemini 4 Argon',
    'gemini-4-neon': 'Gemini 4 Neon',
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-3.7-flash': 'Gemini 3.7 Flash',
    'gemini-3.5-flash': 'Gemini 3.5 Flash',
    'gemini-3.1-pro-preview': 'Gemini 3.1 Pro',
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-2.0-flash': 'Gemini 2.0 Flash',
    'gemini-1.5-flash': 'Gemini 1.5 Flash'
});

// Derived lookups (auto-computed from AI_MODEL_REGISTRY — do not edit manually)
const AI_MODEL_BY_ID = new Map(AI_MODEL_REGISTRY.map(m => [m.id, m]));

// Strong intent: strongest → weakest among models that support the 'strong' role
const MODELS_STRONG_TO_WEAK = AI_MODEL_REGISTRY
    .filter(m => m.roles.includes('strong'))
    .map(m => m.id);

// Quick intent: fastest/weakest → strongest among models that support the 'quick' role
const MODELS_WEAK_TO_STRONG = AI_MODEL_REGISTRY
    .filter(m => m.roles.includes('quick'))
    .slice()
    .reverse()
    .map(m => m.id);

const SUPPORTED_MODELS = new Set(AI_MODEL_REGISTRY.map(m => m.id));

const MODEL_DISPLAY_NAMES = Object.freeze({
    ...LEGACY_MODEL_DISPLAY_NAMES,
    ...Object.fromEntries(AI_MODEL_REGISTRY.map(m => [m.id, m.label]))
});

const DEFAULT_DISABLED_MODELS = AI_MODEL_REGISTRY
    .filter(m => m.enabledByDefault === false)
    .map(m => m.id);

function getModelConfig(modelId) {
    if (!modelId) return null;
    return AI_MODEL_BY_ID.get(modelId) || null;
}

function getModelDisplayName(modelId) {
    if (!modelId) return 'AI';
    return MODEL_DISPLAY_NAMES[modelId] || modelId;
}

function normalizeModelId(modelId) {
    if (!modelId) return null;
    if (modelId === 'hybrid') return 'hybrid';
    if (SUPPORTED_MODELS.has(modelId)) return modelId;
    if (Object.prototype.hasOwnProperty.call(DEPRECATED_MODEL_ALIASES, modelId)) {
        return DEPRECATED_MODEL_ALIASES[modelId];
    }
    return null;
}

function resolveModelThinkingConfig(modelId, intent, customThinkingLevel = null, options = {}) {
    const cfg = getModelConfig(modelId);
    const isQuick = intent === 'quick';
    const supportsMinimal = cfg ? !!cfg.thinking?.supportsMinimal : false;
    const includeThoughts = options?.includeThoughts === true;

    let resolvedLevel = null;
    if (customThinkingLevel) {
        const reqLevel = String(customThinkingLevel).toLowerCase();
        resolvedLevel = (reqLevel === 'minimal' && !supportsMinimal) ? 'low' : reqLevel;
    } else if (cfg?.thinking) {
        const level = isQuick ? cfg.thinking.quick : cfg.thinking.strong;
        if (level) resolvedLevel = level;
    } else if (/^gemini-[3-9]/i.test(String(modelId || ''))) {
        // Safe fallback for any future/unregistered Gemini 3+/4+/5+ model forced by ID
        resolvedLevel = isQuick ? 'low' : 'medium';
    }

    if (!resolvedLevel) return null;
    return includeThoughts
        ? { thinkingLevel: resolvedLevel, includeThoughts: true }
        : { thinkingLevel: resolvedLevel };
}

// ═══════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════

let cachedGeminiKeys = [];
let cachedGeminiKeysPromise = null;
let apiKeyStatsRefreshPromise = null;
const modelsRejectingIncludeThoughts = new Set();

const KEY_RUNTIME_STATE_STORAGE_KEY = 'facit_gemini_key_runtime_state_v1';
const KEY_SELECTOR_META_STORAGE_KEY = 'facit_gemini_key_selector_meta_v1';
const MODEL_RUNTIME_STATE_STORAGE_KEY = 'facit_gemini_model_runtime_state_v2';
let keyRuntimeState = {};
let keySelectorMeta = { rr: 0 };
let modelRuntimeState = {};
let lastStatsRefreshAt = 0;

try {
    const saved = localStorage.getItem(KEY_RUNTIME_STATE_STORAGE_KEY);
    if (saved) keyRuntimeState = JSON.parse(saved) || {};
} catch {
    keyRuntimeState = {};
}

// Clean up expired runtime states and stale inFlight counters on load so keys
// with stale cooldowns (e.g. from yesterday's daily-quota 429) or leaked
// inFlight leases from a closed tab are immediately usable again.
try {
    const _loadNow = Date.now();
    let _stateChanged = false;
    for (const _stateId of Object.keys(keyRuntimeState)) {
        const _st = keyRuntimeState[_stateId];
        if (!_st || typeof _st !== 'object') continue;
        if (_st.inFlight) {
            _st.inFlight = 0;
            _stateChanged = true;
        }
        if (_st.disabledUntil && _loadNow >= _st.disabledUntil) {
            delete _st.disabledUntil;
            _stateChanged = true;
        }
        if (_st.cooldownUntil && _loadNow >= _st.cooldownUntil) {
            delete _st.cooldownUntil;
            delete _st.dailyQuotaExceeded;
            _st.consecutiveFails = 0;
            _st.consecutive429 = 0;
            _stateChanged = true;
        }
        if (_st.modelCooldowns && typeof _st.modelCooldowns === 'object') {
            for (const _m of Object.keys(_st.modelCooldowns)) {
                if (_loadNow >= (_st.modelCooldowns[_m] || 0)) {
                    delete _st.modelCooldowns[_m];
                    _stateChanged = true;
                }
            }
        }
    }
    if (_stateChanged) {
        localStorage.setItem(KEY_RUNTIME_STATE_STORAGE_KEY, JSON.stringify(keyRuntimeState));
    }
} catch {}

try {
    const savedMeta = localStorage.getItem(KEY_SELECTOR_META_STORAGE_KEY);
    if (savedMeta) keySelectorMeta = JSON.parse(savedMeta) || { rr: 0 };
} catch {
    keySelectorMeta = { rr: 0 };
}

try {
    const savedModel = localStorage.getItem(MODEL_RUNTIME_STATE_STORAGE_KEY);
    if (savedModel) modelRuntimeState = JSON.parse(savedModel) || {};
    const _mNow = Date.now();
    let _mChanged = false;
    for (const _m of Object.keys(modelRuntimeState)) {
        const _ms = modelRuntimeState[_m];
        if (_ms && _ms.cooldownUntil && _mNow >= _ms.cooldownUntil) {
            delete _ms.cooldownUntil;
            _ms.failCount = 0;
            _mChanged = true;
        }
    }
    if (_mChanged) {
        localStorage.setItem(MODEL_RUNTIME_STATE_STORAGE_KEY, JSON.stringify(modelRuntimeState));
    }
} catch {
    modelRuntimeState = {};
}

function persistKeyRuntimeState() {
    try {
        localStorage.setItem(KEY_RUNTIME_STATE_STORAGE_KEY, JSON.stringify(keyRuntimeState));
    } catch {
    }
}

function persistKeySelectorMeta() {
    try {
        localStorage.setItem(KEY_SELECTOR_META_STORAGE_KEY, JSON.stringify(keySelectorMeta));
    } catch {
    }
}

function persistModelRuntimeState() {
    try {
        localStorage.setItem(MODEL_RUNTIME_STATE_STORAGE_KEY, JSON.stringify(modelRuntimeState));
    } catch {
    }
}

function getKeyState(keyId) {
    if (!keyId) return {};
    if (!keyRuntimeState[keyId]) keyRuntimeState[keyId] = {};
    return keyRuntimeState[keyId];
}

// BUGFIX: runtime state (disabledUntil after an auth error, cooldownUntil after
// rate limits/failures, consecutiveFails, etc.) used to be keyed purely by
// keyObj.id — the Firestore FIELD NAME (e.g. "gemini_key_1"), not the actual key
// VALUE. If an old key under that field failed (e.g. an auth error disables it
// for 7 days), and the user later ROTATES the value in Firebase to a brand new,
// valid key but keeps the same field name, the new key silently inherited the
// old key's ban/cooldown from localStorage — so the app kept skipping it and
// never actually used the freshly-updated key. Folding a short fingerprint of
// the key's own VALUE into the state id means a rotated key always starts with
// a clean slate, while the (server-tracked, field-based) usage/quota stats in
// window.apiKeyStatsCache are intentionally left untouched.
function getKeyValueFingerprint(value) {
    try {
        const v = String(value || '').trim();
        if (!v) return 'novalue';
        return v.slice(-10);
    } catch {
        return 'novalue';
    }
}

function getKeyStateId(keyObj) {
    const id = (keyObj && keyObj.id) ? String(keyObj.id) : '';
    const fp = getKeyValueFingerprint(keyObj && keyObj.value);
    return id ? `${id}::${fp}` : '';
}

// ═══════════════════════════════════════════════════════════════════
// GOOGLE-DRIVEN QUOTA / RATE-LIMIT HANDLING
//
// There used to be a second, app-invented quota system here: a hard-coded
// "5000 requests / 2M tokens per month" cap (see the old API_QUOTA_LIMITS in
// index.html) that the app tracked itself and used to permanently gray out
// a key for the rest of the calendar month. That cap had no relationship to
// Google's actual per-key limits (which are per-minute / per-day, not
// monthly, and are usually far more generous than 5000/mo across a shared
// pool of keys) — it just caused keys to get benched early, shrinking the
// usable pool and pushing the remaining keys into real 429s faster, which is
// what produced "ارتباط با هوش مصنوعی برقرار نشد" even though several keys
// still had plenty of real Google quota left.
//
// The app no longer invents its own limits. Every cooldown/disable decision
// below comes from something Google itself told us in a response:
//   - A 429's structured error body (google.rpc.RetryInfo.retryDelay and/or
//     google.rpc.QuotaFailure.violations[].quotaId) tells us exactly how
//     long to wait, and whether it's a per-minute throttle or a per-day
//     quota exhaustion.
//   - A 401/403 with an API_KEY_INVALID-style message tells us the key
//     itself is bad.
// See extractGoogleQuotaInfo() and markKeyFailure() below.
// ═══════════════════════════════════════════════════════════════════

/**
 * Parse Google's structured 429 error body to find out exactly how long to
 * wait and what kind of limit was hit, instead of guessing.
 *
 * Typical Gemini API 429 body:
 * {
 *   "error": {
 *     "code": 429, "status": "RESOURCE_EXHAUSTED",
 *     "details": [
 *       { "@type": ".../google.rpc.QuotaFailure",
 *         "violations": [{ "quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier", ... }] },
 *       { "@type": ".../google.rpc.RetryInfo", "retryDelay": "31s" }
 *     ]
 *   }
 * }
 */
function extractGoogleQuotaInfo(parsedBody) {
    try {
        const details = parsedBody?.error?.details;
        if (!Array.isArray(details)) return null;

        let retryDelaySeconds = null;
        let isPerDay = false;
        let isPerMinute = false;
        let quotaId = null;

        for (const d of details) {
            const type = String(d?.['@type'] || '');
            if (type.includes('RetryInfo') && d?.retryDelay) {
                const m = String(d.retryDelay).match(/([\d.]+)\s*s/i);
                if (m) retryDelaySeconds = parseFloat(m[1]);
            }
            if (type.includes('QuotaFailure') && Array.isArray(d?.violations)) {
                for (const v of d.violations) {
                    const id = String(v?.quotaId || v?.quotaMetric || '');
                    if (id && !quotaId) quotaId = id;
                    if (/perday/i.test(id)) isPerDay = true;
                    if (/perminute/i.test(id)) isPerMinute = true;
                }
            }
        }

        if (retryDelaySeconds === null && !isPerDay && !isPerMinute) return null;
        return { retryDelaySeconds, isPerDay, isPerMinute, quotaId };
    } catch {
        return null;
    }
}

/**
 * Next daily-quota reset boundary Google actually uses for Gemini API
 * free-tier per-day limits: midnight Pacific Time. Used only as the
 * cooldown target when Google flags a per-day quota violation but doesn't
 * hand back an explicit retryDelay for it.
 */
function getNextPacificMidnightMs() {
    try {
        const now = new Date();
        const fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Los_Angeles',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
        });
        const parts = fmt.formatToParts(now).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
        const secondsIntoDay = ((parseInt(parts.hour, 10) || 0) % 24) * 3600 +
            (parseInt(parts.minute, 10) || 0) * 60 + (parseInt(parts.second, 10) || 0);
        const secondsUntilMidnight = (24 * 3600) - secondsIntoDay;
        return now.getTime() + secondsUntilMidnight * 1000 + 5000; // small buffer past the boundary
    } catch {
        // Timezone data unavailable for some reason — 24h is a safe fallback,
        // not an invented business rule, just a last-resort default.
        return nowMs() + 24 * 60 * 60 * 1000;
    }
}

function getModelState(modelId) {
    if (!modelId) return {};
    if (!modelRuntimeState[modelId]) modelRuntimeState[modelId] = {};
    return modelRuntimeState[modelId];
}

function nowMs() {
    return Date.now();
}

async function ensureGeminiKeysLoaded(options = {}) {
    const forceRefresh = options?.forceRefresh === true;
    if (!window.auth?.currentUser) return [];
    if (!forceRefresh && cachedGeminiKeys.length > 0) return cachedGeminiKeys;
    if (!window.fetchGeminiApiKey) return cachedGeminiKeys;

    if (!forceRefresh && cachedGeminiKeysPromise) {
        return cachedGeminiKeysPromise;
    }

    cachedGeminiKeysPromise = (async () => {
        try {
            const keys = await window.fetchGeminiApiKey();
            const nextKeys = Array.isArray(keys) ? keys : (keys ? [keys] : null);
            if (nextKeys) {
                cachedGeminiKeys = nextKeys;
            }
            return cachedGeminiKeys;
        } finally {
            cachedGeminiKeysPromise = null;
        }
    })();

    return cachedGeminiKeysPromise;
}

async function refreshApiKeyStats(options = {}) {
    const force = options?.force === true;
    const background = options?.background === true;
    const now = nowMs();
    const hasCachedStats = !!(window.apiKeyStatsCache && Object.keys(window.apiKeyStatsCache).length > 0);
    if (!force && hasCachedStats && (now - lastStatsRefreshAt) <= 60000) {
        return window.apiKeyStatsCache;
    }
    if (!window.getApiKeyStatsFromServer) {
        return window.apiKeyStatsCache || {};
    }
    if (!force && apiKeyStatsRefreshPromise) {
        return background ? (window.apiKeyStatsCache || {}) : apiKeyStatsRefreshPromise;
    }

    apiKeyStatsRefreshPromise = (async () => {
        try {
            const response = await window.getApiKeyStatsFromServer();
            lastStatsRefreshAt = nowMs();
            return response?.data || window.apiKeyStatsCache || {};
        } catch (error) {
            return window.apiKeyStatsCache || {};
        } finally {
            apiKeyStatsRefreshPromise = null;
        }
    })();

    if (background) {
        apiKeyStatsRefreshPromise.catch(() => {});
        return window.apiKeyStatsCache || {};
    }
    return apiKeyStatsRefreshPromise;
}

async function warmupGeminiResources(options = {}) {
    if (!window.auth?.currentUser) return;
    try {
        await ensureGeminiKeysLoaded({ forceRefresh: options?.forceRefresh === true });
    } catch {}
    try {
        await refreshApiKeyStats({ force: options?.forceRefresh === true, background: false });
    } catch {}
}

function formatDayKeyUTC(date) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, '0');
    const d = String(date.getUTCDate()).padStart(2, '0');
    return `${y}${m}${d}`;
}

function getKeyLastNDaysStats(keyId, days = 3) {
    const keyStat = window.apiKeyStatsCache?.[keyId] || {};
    const daily = keyStat.d || {};
    let req = 0;
    let ok = 0;
    let err = 0;
    let tok = 0;
    let e429 = 0;
    let eAuth = 0;
    let e5xx = 0;
    let eTimeout = 0;

    const base = new Date();
    for (let i = 0; i < days; i++) {
        const dt = new Date(base);
        dt.setUTCDate(dt.getUTCDate() - i);
        const dk = formatDayKeyUTC(dt);
        const ds = daily[dk] || {};
        req += ds.req || 0;
        ok += ds.ok || 0;
        err += ds.err || 0;
        tok += ds.tok || 0;
        e429 += ds.e429 || 0;
        eAuth += ds.eAuth || 0;
        e5xx += ds.e5xx || 0;
        eTimeout += ds.eTimeout || 0;
    }

    return { req, ok, err, tok, e429, eAuth, e5xx, eTimeout };
}

function computeKeyScore(keyObj, targetModel = null) {
    if (!keyObj || !keyObj.id) return -Infinity;

    const state = getKeyState(getKeyStateId(keyObj));
    const now = nowMs();

    if (state.disabledUntil && now < state.disabledUntil) return -Infinity;
    if (targetModel && state.modelCooldowns && state.modelCooldowns[targetModel] && now < state.modelCooldowns[targetModel]) {
        return -Infinity;
    }
    if (state.cooldownUntil && now < state.cooldownUntil) {
        const remaining = state.cooldownUntil - now;
        // Pacing delay (e.g. <= 2500ms post-success buffer): keep eligible with small penalty so caller can pace it
        if (remaining <= 2500) {
            return -1000 - remaining;
        }
        // Longer cooldown (rate limit 429 or server error): exclude from ready keys
        return -Infinity;
    }

    if (state.inFlight && state.inFlight > 0) {
        return -500000 - (state.inFlight * 10000);
    }

    const last = getKeyLastNDaysStats(keyObj.id, 3);
    const total = last.req;
    const successRate = total > 0 ? last.ok / total : 1;

    let score = 1000 * successRate;
    score -= Math.log10(total + 1) * 80;
    score -= (state.consecutiveFails || 0) * 120;
    score -= last.e429 * 250;
    score -= last.eAuth * 500;
    score -= last.e5xx * 80;
    score -= last.eTimeout * 60;

    const sinceLastUse = now - (state.lastUsedAt || 0);
    if (sinceLastUse < 800) score -= 200;
    else if (sinceLastUse < 2000) score -= 80;

    return score;
}

function getOrderedKeys(keys, targetModel = null, options = {}) {
    const scored = keys
        .map(k => ({ k, score: computeKeyScore(k, targetModel) }))
        .filter(x => Number.isFinite(x.score))
        .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            const aLast = getKeyState(getKeyStateId(a.k)).lastUsedAt || 0;
            const bLast = getKeyState(getKeyStateId(b.k)).lastUsedAt || 0;
            return aLast - bLast;
        });

    if (scored.length === 0) return [];

    const bestScore = scored[0].score;
    let topCount = 1;
    for (let i = 1; i < scored.length; i++) {
        if (scored[i].score === bestScore) topCount++;
        else break;
    }

    let ordered;
    if (topCount > 1) {
        const start = Math.abs(keySelectorMeta.rr || 0) % topCount;
        const rotatedTop = scored.slice(0, topCount);
        const rotated = rotatedTop.slice(start).concat(rotatedTop.slice(0, start));
        ordered = rotated.concat(scored.slice(topCount)).map(x => x.k);
    } else {
        ordered = scored.map(x => x.k);
    }

    // Sticky key affinity for cache-benefiting prompts (e.g. requests with a static systemInstruction):
    // Gemini's Implicit Prefix Cache is scoped per (API key / project, model) and stays warm for ~5 minutes.
    // Match by targetModel first so quick-mode preflight (flash-lite) doesn't hijack the strong model's
    // warm master-prompt cache key, while still falling back immediately on concurrency, 429, or 503.
    if (options?.preferStickyKey && ordered.length > 1) {
        const modelEntry = targetModel && keySelectorMeta.lastSuccessByModel && keySelectorMeta.lastSuccessByModel[targetModel];
        const fallbackGlobalMatches = !modelEntry && (!targetModel || !keySelectorMeta.lastSuccessModel || keySelectorMeta.lastSuccessModel === targetModel);
        const stickyId = modelEntry?.stateId || (fallbackGlobalMatches ? keySelectorMeta.lastSuccessStateId : null);
        const stickyAt = modelEntry?.at || (fallbackGlobalMatches ? (keySelectorMeta.lastSuccessAt || 0) : 0);
        const stickyAge = nowMs() - stickyAt;
        if (stickyId && stickyAge >= 0 && stickyAge <= 5 * 60 * 1000) {
            const idx = ordered.findIndex(k => getKeyStateId(k) === stickyId);
            if (idx > 0) {
                const st = getKeyState(stickyId);
                const cooldownRem = (st.cooldownUntil || 0) - nowMs();
                const isIdleHealthy = !(st.inFlight > 0) && !(st.consecutiveFails > 0) && cooldownRem <= 2500;
                if (isIdleHealthy) {
                    const [stickyKey] = ordered.splice(idx, 1);
                    ordered.unshift(stickyKey);
                }
            }
        }
    }

    // If a key already timed out earlier during this exact API call, move it to the back so the
    // fallback model tries a fresh key/project first (without dropping the key if none other remain).
    if (options?.deprioritizeStateIds && options.deprioritizeStateIds.size > 0 && ordered.length > 1) {
        const fresh = [];
        const deprioritized = [];
        for (const k of ordered) {
            if (options.deprioritizeStateIds.has(getKeyStateId(k))) deprioritized.push(k);
            else fresh.push(k);
        }
        if (fresh.length > 0 && deprioritized.length > 0) {
            ordered = fresh.concat(deprioritized);
        }
    }

    return ordered;
}

function classifyGeminiError(error) {
    const msg = (error?.message || '').toString();
    const status = typeof error?.status === 'number' ? error.status : undefined;

    const low = msg.toLowerCase();
    if (low.includes('api_key_invalid') || low.includes('api key not valid') || low.includes('invalid api key') || low.includes('permission_denied')) {
        return { type: 'auth', statusCode: status || 403 };
    }

    if (error?.name === 'AbortError') {
        return { type: 'abort' };
    }

    if (msg === 'RATE_LIMIT_429' || status === 429 || msg.includes('HTTP_429')) {
        return { type: 'rate_limit', statusCode: 429, quotaInfo: error?.quotaInfo || null };
    }
    if (msg === 'MODEL_NOT_FOUND' || status === 404) {
        return { type: 'model_not_found', statusCode: 404 };
    }
    if (msg === 'TIMEOUT' || error?.code === 'TIMEOUT') {
        return { type: 'timeout' };
    }
    if (status === 401 || status === 403 || msg.includes('HTTP_401') || msg.includes('HTTP_403')) {
        return { type: 'auth', statusCode: status || (msg.includes('HTTP_401') ? 401 : 403) };
    }
    if ((status && status >= 500) || msg.includes('HTTP_5')) {
        return { type: 'server', statusCode: status };
    }

    if (error?.name === 'TypeError' || msg.toLowerCase().includes('failed to fetch')) {
        return { type: 'network' };
    }

    if (msg.startsWith('HTTP_')) {
        const m = msg.match(/HTTP_(\d+)/);
        return { type: 'http', statusCode: m ? parseInt(m[1], 10) : undefined };
    }

    return { type: 'unknown' };
}

function acquireKeyLease(keyObj) {
    const stateId = getKeyStateId(keyObj);
    const state = getKeyState(stateId);
    state.lastUsedAt = nowMs();
    state.inFlight = (state.inFlight || 0) + 1;
    persistKeyRuntimeState();

    keySelectorMeta.rr = (keySelectorMeta.rr || 0) + 1;
    persistKeySelectorMeta();

    let released = false;
    return () => {
        if (released) return;
        released = true;

        const st = getKeyState(stateId);
        st.inFlight = Math.max(0, (st.inFlight || 0) - 1);
        persistKeyRuntimeState();
    };
}

function markKeySuccess(keyObj, model = null) {
    const stateId = getKeyStateId(keyObj);
    const state = getKeyState(stateId);
    const now = nowMs();
    state.consecutiveFails = 0;
    state.consecutive429 = 0;
    try { delete state.lastError; } catch {}
    state.lastSuccessAt = now;
    state.cooldownUntil = now + 500;
    delete state.dailyQuotaExceeded;

    persistKeyRuntimeState();

    if (stateId) {
        keySelectorMeta.lastSuccessStateId = stateId;
        keySelectorMeta.lastSuccessAt = now;
        if (model) {
            keySelectorMeta.lastSuccessModel = model;
            if (!keySelectorMeta.lastSuccessByModel || typeof keySelectorMeta.lastSuccessByModel !== 'object') {
                keySelectorMeta.lastSuccessByModel = {};
            }
            keySelectorMeta.lastSuccessByModel[model] = { stateId, at: now };
        }
        persistKeySelectorMeta();
    }
}

function markKeyFailure(keyObj, info) {
    const state = getKeyState(getKeyStateId(keyObj));
    state.lastFailureAt = nowMs();
    state.consecutiveFails = (state.consecutiveFails || 0) + 1;

    const isDailyQuota = !!(info?.type === 'rate_limit' && info?.quotaInfo?.isPerDay);

    try {
        state.lastError = {
            type: info?.type,
            statusCode: info?.statusCode,
            message: (info?.message || '').toString().slice(0, 300),
            at: nowMs(),
            dailyQuota: isDailyQuota
        };
    } catch {}

    if (info?.type === 'rate_limit') {
        state.consecutive429 = (state.consecutive429 || 0) + 1;
        const q = info.quotaInfo;

        // 🐛 کوتای روزانه‌ی Google «به‌ازای هر پروژه و هر مدل» است (quotaId شامل PerModel).
        // قبلاً با یک ۴۲۹ روزانه برای یک مدل، کل کلید برای همه‌ی مدل‌ها تا نیمه‌شبِ Pacific قفل می‌شد
        // و مدل‌های دیگری که کوتای خودشان را دارند (مثلاً 3.8) هم قابل استفاده نبودند.
        // حالا فقط همان جفتِ (کلید، مدل) قفل می‌شود.
        if (isDailyQuota && info.model && /permodel/i.test(String(q?.quotaId || ''))) {
            const until = (q?.retryDelaySeconds != null && Number.isFinite(q.retryDelaySeconds))
                ? nowMs() + Math.ceil(q.retryDelaySeconds * 1000) + 500
                : getNextPacificMidnightMs();
            state.modelCooldowns = { ...(state.modelCooldowns || {}), [info.model]: until };
            state.consecutiveFails = Math.max(0, (state.consecutiveFails || 1) - 1); // کلید خودش سالم است
            persistKeyRuntimeState();
            return;
        }

        if (q?.retryDelaySeconds != null && Number.isFinite(q.retryDelaySeconds)) {
            // Google told us exactly how long to wait (google.rpc.RetryInfo) —
            // trust that verbatim rather than guessing our own backoff.
            state.cooldownUntil = nowMs() + Math.ceil(q.retryDelaySeconds * 1000) + 500;
            state.dailyQuotaExceeded = isDailyQuota;
        } else if (isDailyQuota) {
            // Google flagged a per-day quota violation (QuotaFailure with a
            // "...PerDay..." quotaId) but gave no explicit retryDelay. The
            // real reset boundary for Gemini API free-tier daily quotas is
            // midnight Pacific Time, so wait for that instead of a guess.
            state.cooldownUntil = getNextPacificMidnightMs();
            state.dailyQuotaExceeded = true;
        } else {
            // Bare 429 with no structured details at all — Google gave us
            // nothing to go on, so fall back to a conservative exponential
            // backoff purely as a last resort (not a substitute for real info
            // when it's available).
            const base = 30000;
            const delay = Math.min(10 * 60 * 1000, base * Math.pow(2, Math.max(0, state.consecutive429 - 1)));
            state.cooldownUntil = nowMs() + delay;
            state.dailyQuotaExceeded = false;
        }
    } else if (info?.type === 'auth') {
        state.disabledUntil = nowMs() + (7 * 24 * 60 * 60 * 1000);
        state.cooldownUntil = nowMs() + (7 * 24 * 60 * 60 * 1000);
        // Force re-fetch keys on next call in case the key was rotated in Firebase
        cachedGeminiKeys = [];
        cachedGeminiKeysPromise = null;
    } else if (info?.type === 'server' && Number(info?.statusCode) === 503) {
        // ۵۰۳ = کمبود ظرفیتِ «مدل» (نه خرابیِ کلید). طبق مستندات Google ربطی به سهمیه یا کلید ندارد؛
        // خنک‌سازیِ سراسریِ کلید باعث می‌شد با چند ۵۰۳ همه‌ی کلیدها «در حال استراحت» شوند.
        // مدل خودش (در abortModelEarly) خنک می‌شود؛ کلید فقط برای همین مدل کوتاه کنار می‌رود.
        if (info.model) {
            state.modelCooldowns = { ...(state.modelCooldowns || {}), [info.model]: nowMs() + 800 };
        }
        state.consecutiveFails = Math.max(0, (state.consecutiveFails || 1) - 1);
    } else if (info?.type === 'network') {
        // قطع/تغییر شبکه‌ی خودِ کاربر تقصیر کلید نیست؛ کلید را خنک نکن.
        state.consecutiveFails = Math.max(0, (state.consecutiveFails || 1) - 1);
    } else if (info?.type === 'server') {
        const base = 15000;
        const exp = Math.max(0, (state.consecutiveFails || 1) - 1);
        const delay = Math.min(10 * 60 * 1000, base * Math.pow(2, Math.min(6, exp)));
        state.cooldownUntil = nowMs() + delay;
    } else if (info?.type === 'timeout') {
        // Timeout is a request/model latency issue, NOT a key rate limit.
        // Do not lock the key into cooldownUntil so it isn't misreported as
        // "all keys are resting for 5s" on the next try or retry.
        state.consecutiveFails = Math.max(0, (state.consecutiveFails || 1) - 1);
    } else {
        const base = 2500;
        const exp = Math.max(0, (state.consecutiveFails || 1) - 1);
        const delay = Math.min(2 * 60 * 1000, base * Math.pow(2, Math.min(6, exp)));
        state.cooldownUntil = nowMs() + delay;
    }

    persistKeyRuntimeState();
}

// ═══════════════════════════════════════════════════════════════════
// UTILITY FUNCTIONS
// ═══════════════════════════════════════════════════════════════════

/**
 * Shuffle array using Fisher-Yates algorithm
 */
function shuffleArray(array) {
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

/**
 * Safe JSON parse with fallback
 */
function safeJsonParse(str, fallback = []) {
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

/**
 * Extract text from Gemini response safely
 * Thinking models (Gemini 3.x / 4.x / 2.5) may include "thought" parts before
 * the actual answer, or split the final answer across multiple non-thought parts.
 */
function extractResponseText(result) {
    try {
        const parts = result?.candidates?.[0]?.content?.parts || [];
        const answerParts = [];
        for (let i = 0; i < parts.length; i++) {
            const p = parts[i];
            if (p && !p.thought && typeof p.text === 'string' && p.text.length > 0) {
                answerParts.push(p.text);
            }
        }
        if (answerParts.length > 0) {
            return answerParts.join('');
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Extract token usage from Gemini response
 */
function extractTokenUsage(result) {
    const meta = result?.usageMetadata || {};
    const promptTokens = meta.promptTokenCount || 0;
    const candidatesTokens = meta.candidatesTokenCount || 0;
    const cachedTokens = meta.cachedContentTokenCount || 0;
    const totalTokens = meta.totalTokenCount || (promptTokens + candidatesTokens);
    
    return { promptTokens, candidatesTokens, cachedTokens, totalTokens };
}

function normalizeSystemInstruction(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        return trimmed ? { parts: [{ text: trimmed }] } : null;
    }
    if (typeof raw === 'object' && Array.isArray(raw.parts) && raw.parts.length > 0) {
        return raw;
    }
    return null;
}

/**
 * Read a Gemini SSE stream (`:streamGenerateContent?alt=sse`) with an idle-chunk timeout
 * and a hard max-duration cap, assembling a standard GenerateContentResponse object.
 * Keeps the connection alive as long as Google is actively streaming thinking/output chunks,
 * while still aborting cleanly if the stream stalls or the caller cancels.
 */
async function readGeminiSSEStream(response, options = {}) {
    const idleTimeoutMs = options.idleTimeoutMs || 35000;
    const firstChunkTimeoutMs = options.firstChunkTimeoutMs || idleTimeoutMs;
    const maxDurationMs = options.maxDurationMs || 180000;
    const externalSignal = options.signal;
    const abortController = options.abortController;

    if (!response?.body || typeof response.body.getReader !== 'function') {
        return await response.json();
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const answerParts = [];
    let lastFinishReason = null;
    let lastUsageMetadata = null;
    let lastPromptFeedback = null;
    let buffer = '';
    let timedOut = false;
    let timeoutPhase = null;
    let timeoutMs = null;
    let receivedAnyBytes = false;
    let idleTimer = null;
    let hardCapTimer = null;

    const triggerTimeout = (phase, ms) => {
        if (timedOut) return;
        timedOut = true;
        timeoutPhase = phase;
        timeoutMs = ms;
        try { abortController?.abort(); } catch {}
        try { reader.cancel().catch(() => {}); } catch {}
    };

    const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        const ms = receivedAnyBytes ? idleTimeoutMs : firstChunkTimeoutMs;
        const phase = receivedAnyBytes ? 'stream_idle' : 'first_chunk';
        idleTimer = setTimeout(() => triggerTimeout(phase, ms), ms);
    };

    const onExternalAbort = () => {
        try { abortController?.abort(); } catch {}
        try { reader.cancel().catch(() => {}); } catch {}
    };

    if (externalSignal) {
        if (externalSignal.aborted) {
            onExternalAbort();
            throw new DOMException('Aborted', 'AbortError');
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    hardCapTimer = setTimeout(() => triggerTimeout('max_duration', maxDurationMs), maxDurationMs);
    resetIdleTimer();

    const processEventLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) return;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') return;

        let parsed;
        try {
            parsed = JSON.parse(payload);
        } catch {
            return;
        }

        if (parsed?.error) {
            const code = Number(parsed.error.code) || 500;
            const msg = parsed.error.message || 'Stream error';
            const err = new Error(code === 429 ? 'RATE_LIMIT_429' : `HTTP_${code}: ${msg}`);
            err.status = code;
            if (code === 429) err.quotaInfo = extractGoogleQuotaInfo(parsed);
            throw err;
        }

        if (parsed?.usageMetadata) {
            lastUsageMetadata = parsed.usageMetadata;
        }
        if (parsed?.promptFeedback) {
            lastPromptFeedback = parsed.promptFeedback;
        }

        const candidate = parsed?.candidates?.[0];
        if (candidate?.finishReason) {
            lastFinishReason = candidate.finishReason;
        }
        const parts = candidate?.content?.parts;
        if (Array.isArray(parts)) {
            for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                if (p && !p.thought && typeof p.text === 'string' && p.text.length > 0) {
                    answerParts.push(p.text);
                }
            }
        }
    };

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                receivedAnyBytes = true;
                resetIdleTimer();
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split(/\r?\n/);
                buffer = lines.pop() || '';
                for (let i = 0; i < lines.length; i++) {
                    processEventLine(lines[i]);
                }
            }
        }
        // Flush any trailing decoded bytes and remaining line in buffer
        buffer += decoder.decode();
        if (buffer.trim()) {
            const remainingLines = buffer.split(/\r?\n/);
            for (let i = 0; i < remainingLines.length; i++) {
                processEventLine(remainingLines[i]);
            }
        }
    } catch (error) {
        if (timedOut) {
            const err = new Error('TIMEOUT');
            err.code = 'TIMEOUT';
            err.timeoutPhase = timeoutPhase || 'stream_idle';
            err.timeoutMs = timeoutMs || idleTimeoutMs;
            throw err;
        }
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        throw error;
    } finally {
        if (idleTimer) clearTimeout(idleTimer);
        if (hardCapTimer) clearTimeout(hardCapTimer);
        if (externalSignal) {
            try { externalSignal.removeEventListener('abort', onExternalAbort); } catch {}
        }
        try { reader.releaseLock(); } catch {}
    }

    if (timedOut) {
        const err = new Error('TIMEOUT');
        err.code = 'TIMEOUT';
        err.timeoutPhase = timeoutPhase || 'stream_idle';
        err.timeoutMs = timeoutMs || idleTimeoutMs;
        throw err;
    }

    const assembledText = answerParts.join('');
    return {
        candidates: [{
            content: {
                role: 'model',
                parts: assembledText ? [{ text: assembledText }] : []
            },
            finishReason: lastFinishReason || undefined
        }],
        usageMetadata: lastUsageMetadata || {},
        promptFeedback: lastPromptFeedback || undefined
    };
}

// ═══════════════════════════════════════════════════════════════════
// FETCH WITH RETRY
// ═══════════════════════════════════════════════════════════════════

async function fetchWithRetry(url, options = {}, config = RETRY_CONFIG) {
    let lastError;
    const externalSignal = options?.signal;
    
    for (let attempt = 0; attempt < config.maxRetries; attempt++) {
        try {
            const controller = new AbortController();
            const onExternalAbort = () => controller.abort();
            if (externalSignal) {
                if (externalSignal.aborted) {
                    controller.abort();
                } else {
                    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
                }
            }
            const timeoutId = setTimeout(() => controller.abort(), config.timeout);
            let response;
            const keepExternalAbortForStream = Boolean(config?.keepAbortSignalAfterHeaders);
            try {
                response = await fetch(url, { ...options, signal: controller.signal });
            } finally {
                clearTimeout(timeoutId);
                // For streaming SSE responses, keep the abort bridge alive after HTTP 200 headers
                // so readGeminiSSEStream timeouts / user cancellations genuinely abort the live HTTP body.
                if (externalSignal && !(keepExternalAbortForStream && response && response.ok)) {
                    try { externalSignal.removeEventListener('abort', onExternalAbort); } catch {}
                }
            }
            
            // 404 = Model not found, don't retry
            if (response.status === 404) {
                const err = new Error("MODEL_NOT_FOUND");
                err.status = 404;
                throw err;
            }
            
            // 429 = Rate limit, throw immediately for key switching.
            // Read the body so we can pull Google's own retryDelay / quota
            // type (RetryInfo / QuotaFailure) instead of guessing our own
            // backoff — see extractGoogleQuotaInfo / markKeyFailure.
            if (response.status === 429) {
                let quotaInfo = null;
                try {
                    const bodyText = await response.text();
                    quotaInfo = extractGoogleQuotaInfo(JSON.parse(bodyText));
                } catch {}
                const err = new Error("RATE_LIMIT_429");
                err.status = 429;
                err.quotaInfo = quotaInfo;
                throw err;
            }

            if (!response.ok) {
                const errorBody = await response.text();
                const err = new Error(`HTTP_${response.status}: ${errorBody}`);
                err.status = response.status;
                err.body = errorBody;
                throw err;
            }
            
            return response;
        } catch (error) {
            // Don't retry for specific errors - let upper layer handle
            if (error?.name === 'AbortError') {
                if (externalSignal?.aborted) {
                    throw error;
                }
                const err = new Error('TIMEOUT');
                err.code = 'TIMEOUT';
                err.timeoutPhase = 'headers';
                err.timeoutMs = config.timeout;
                throw err;
            }

            if (error.message === "MODEL_NOT_FOUND" || error.message === "RATE_LIMIT_429") {
                throw error;
            }

            const httpMatch = (error?.message || '').toString().match(/^HTTP_(\d+)/);
            if (httpMatch) {
                const httpStatus = parseInt(httpMatch[1], 10);
                // 503 = Google capacity overload: let upper layer rotate keys/models immediately without hidden double-retries.
                if (httpStatus === 503) {
                    throw error;
                }
                if (httpStatus >= 500) {
                    // 5xx (non-503): retry با exponential backoff
                    lastError = error;
                    if (attempt < config.maxRetries - 1) {
                        const delay = Math.min(config.maxDelay, config.initialDelay * Math.pow(2, attempt));
                        await new Promise(r => setTimeout(r, delay));
                    }
                    continue;
                }
                // 4xx غیر از 429 و 404: throw فوری (کلید اشتباه، بدی ریکوئست و...)
                throw error;
            }

            lastError = error;
            
            // Wait before retry (exponential backoff)
            if (attempt < config.maxRetries - 1) {
                await new Promise(r => setTimeout(r, config.initialDelay * (attempt + 1)));
            }
        }
    }
    
    throw lastError;
}

// ═══════════════════════════════════════════════════════════════════
// MAIN API FUNCTION
// ═══════════════════════════════════════════════════════════════════

async function callGeminiAPIWithRetry(generationConfig, history = [], customRetryConfig = {}) {
    // Validate user is logged in
    if (!window.auth?.currentUser) {
        throw new Error("لطفاً وارد شوید.");
    }

    // Load API keys if not cached
    await ensureGeminiKeysLoaded();
    
    if (cachedGeminiKeys.length === 0) {
        throw new Error("کلید API یافت نشد.");
    }

    // Get model selection settings
    const disabledRaw = localStorage.getItem('disabled_ai_models');
    let disabledModels = safeJsonParse(disabledRaw, []);
    if (!disabledRaw) {
        try {
            localStorage.setItem('disabled_ai_models', JSON.stringify(DEFAULT_DISABLED_MODELS));
        } catch {
        }
        disabledModels = [...DEFAULT_DISABLED_MODELS];
    } else {
        if (!Array.isArray(disabledModels)) disabledModels = [];
        if (disabledModels.length === 0 && disabledRaw.trim() !== '[]') {
            try {
                localStorage.setItem('disabled_ai_models', JSON.stringify(DEFAULT_DISABLED_MODELS));
            } catch {
            }
            disabledModels = [...DEFAULT_DISABLED_MODELS];
        }
    }
    disabledModels = disabledModels.filter(m => SUPPORTED_MODELS.has(m));
    let preferredModel = localStorage.getItem('preferred_model') || 'hybrid';
    const intent = customRetryConfig.intent || 'strong';
    const forcedModel = normalizeModelId(customRetryConfig.model);

    console.log('[AI settings]', {
        preferred_model: preferredModel,
        disabled_ai_models_raw: disabledRaw,
        disabled_ai_models: disabledModels,
        intent,
        forcedModel
    });

    const now = nowMs();
    if ((now - lastStatsRefreshAt) > 60000) {
        refreshApiKeyStats({ background: true }).catch(() => {});
    }
    
    // Determine which models to try
    let modelsToTry;
    
    if (forcedModel && forcedModel !== 'hybrid') {
        modelsToTry = [forcedModel];
    } else {
        preferredModel = normalizeModelId(preferredModel) || preferredModel;

        if (preferredModel !== 'hybrid') {
            // User selected specific model - use only that model
            if (!normalizeModelId(preferredModel)) {
                preferredModel = 'hybrid';
                try { localStorage.setItem('preferred_model', 'hybrid'); } catch {}
            }
            modelsToTry = preferredModel === 'hybrid' ? [] : [preferredModel];
            if (preferredModel !== 'hybrid') {
                const modelOrder = intent === 'quick' ? MODELS_WEAK_TO_STRONG : MODELS_STRONG_TO_WEAK;
                const otherModels = modelOrder.filter(m => m !== preferredModel && !disabledModels.includes(m));
                modelsToTry.push(...otherModels);
            }
        }

        if (!modelsToTry || modelsToTry.length === 0) {
            // Auto mode - filter by enabled models, order by intent
            const modelOrder = intent === 'quick' ? MODELS_WEAK_TO_STRONG : MODELS_STRONG_TO_WEAK;
            modelsToTry = modelOrder.filter(m => !disabledModels.includes(m));

            // Emergency fallback if all disabled
            if (modelsToTry.length === 0) {
                modelsToTry = modelOrder.slice(0, 2);
            }
        }
    }
    
    // Log selection (single line for cleaner output)
    console.log(`🤖 AI: ${intent} mode, models: [${modelsToTry.join(', ')}]`);

    try {
        const now = nowMs();
        const ready = [];
        const cooling = [];
        for (const m of modelsToTry) {
            const st = getModelState(m);
            if (st.cooldownUntil && now < st.cooldownUntil) {
                cooling.push(m);
            } else {
                ready.push(m);
            }
        }
        // Never drop cooled-down models completely; put ready models first and
        // keep cooling models at the end as last-resort fallbacks.
        modelsToTry = ready.concat(cooling);
    } catch {}

    const isQuick = intent === 'quick';
    const isForegroundRequest = customRetryConfig?.source !== 'auto-word-update';
    const useStreaming = !isQuick && customRetryConfig?.stream !== false && typeof TextDecoder !== 'undefined';
    // Base timeout (overridden adaptively per model/round for streaming strong requests below).
    const requestTimeout = customRetryConfig?.timeout || (isQuick ? 25000 : (useStreaming ? 55000 : 55000));
    const effectiveRetryConfig = {
        ...RETRY_CONFIG,
        timeout: requestTimeout,
        maxRetries: customRetryConfig?.maxRetries ?? (isQuick ? 1 : 2)
    };

    let lastError = null;
    const triedModels = [];

    // 🆕 تشخیصِ دقیقِ «چرا هیچ کلیدی امتحان نشد»: قبلاً وقتی همه‌ی کلیدها برای مدل کنار گذاشته شده بودند
    // (سهمیه‌ی روزانه‌ی همان مدل، ۴۰۴، کلیدِ غیرفعال‌شده یا استراحت)، حلقه بی‌صدا رد می‌شد و فقط
    // «All models/keys failed: undefined» چاپ می‌شد؛ در نتیجه رفعِ نقص «بدون خطای API» گزارش می‌شد.
    const describeNoUsableKey = (model) => {
        const t = nowMs();
        let disabled = 0, modelCd = 0, cooling = 0, minWait = Infinity;
        for (const k of (cachedGeminiKeys || [])) {
            const st = getKeyState(getKeyStateId(k));
            if (st.disabledUntil && t < st.disabledUntil) { disabled++; continue; }
            const mc = st.modelCooldowns && st.modelCooldowns[model];
            if (mc && t < mc) { modelCd++; minWait = Math.min(minWait, mc - t); continue; }
            if (st.cooldownUntil && t < st.cooldownUntil) { cooling++; minWait = Math.min(minWait, st.cooldownUntil - t); }
        }
        return { total: (cachedGeminiKeys || []).length, disabled, modelCd, cooling, minWait: Number.isFinite(minWait) ? minWait : 0 };
    };
    const noKeyNotes = [];
    // ۵۰۳ = ظرفیتِ سمتِ گوگل: شمارش برای پیامِ دقیق و رفتارِ «تلاشِ مجدد با backoff»
    let overloadAttempts = 0;
    const overloadModels = [];

    const normalizedSystemInstruction = normalizeSystemInstruction(
        customRetryConfig?.systemInstruction ?? generationConfig?.systemInstruction
    );
    const preferStickyKey = Boolean(normalizedSystemInstruction || customRetryConfig?.preferStickyKey);

    const callStartedAt = nowMs();
    const canMultiRoundRecover = isForegroundRequest && !isQuick && modelsToTry.length > 1;
    const maxRounds = canMultiRoundRecover ? 3 : 1;
    const timedOutKeyIds = new Set();
    const transientFailedModels = new Set();

    const sleepAbortable = (ms, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
            if (signal) {
                try { signal.removeEventListener('abort', onAbort); } catch {}
            }
            resolve();
        }, ms);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });

    const recordTransientModelCooldown = (model) => {
        if (transientFailedModels.has(model)) return;
        transientFailedModels.add(model);
        try {
            const ms = getModelState(model);
            ms.failCount = (ms.failCount || 0) + 1;
            const delay = isForegroundRequest
                ? Math.min(30 * 1000, 20000 * Math.pow(1.25, Math.min(2, (ms.failCount || 1) - 1)))
                : Math.min(45 * 1000, 15000 * Math.pow(1.5, Math.min(3, (ms.failCount || 1) - 1)));
            ms.cooldownUntil = nowMs() + delay;
            persistModelRuntimeState();
        } catch {}
    };

    // Try models across up to maxRounds (Round 1 = normal full-quality pass; Round 2-3 = foreground
    // overload/timeout recovery across the SAME strong models with jittered backoff and lighter thinking).
    for (let round = 1; round <= maxRounds; round++) {
        const isRecoveryRound = round > 1;
        let roundHadTransientOverload = false;
        let roundHadTimeout = false;
        let roundNetworkTrouble = false;

        for (let modelIdx = 0; modelIdx < modelsToTry.length; modelIdx++) {
            const model = modelsToTry[modelIdx];
            const hasFallbackModel = modelIdx < modelsToTry.length - 1;
            if (!triedModels.includes(model)) triedModels.push(model);
            let keysToTry = getOrderedKeys(cachedGeminiKeys, model, {
                preferStickyKey,
                deprioritizeStateIds: timedOutKeyIds
            });

            let transientFailCountForModel = 0;
            let timeoutCountForModel = 0;
            let abortModelEarly = false;
            let networkTrouble = false;

            // Adaptive streaming timeouts: fail over faster when other strong models remain, while
            // includeThoughts streaming keeps live reasoning requests from falsely hitting idle timeout.
            const attemptHeaderTimeout = customRetryConfig?.timeout || (
                isQuick
                    ? 25000
                    : (useStreaming
                        ? (isRecoveryRound ? (hasFallbackModel ? 30000 : 45000) : (hasFallbackModel ? 35000 : 55000))
                        : 55000)
            );
            const attemptFirstChunkTimeout = customRetryConfig?.firstChunkTimeoutMs || customRetryConfig?.idleTimeoutMs || (
                isRecoveryRound ? (hasFallbackModel ? 30000 : 40000) : (hasFallbackModel ? 35000 : 45000)
            );
            const attemptIdleTimeout = customRetryConfig?.idleTimeoutMs || 35000;
            const attemptRetryConfig = {
                ...effectiveRetryConfig,
                timeout: attemptHeaderTimeout,
                keepAbortSignalAfterHeaders: useStreaming
            };

            // If no keys are immediately ready, check if all keys are in a short cooldown we can wait out
            if (keysToTry.length === 0) {
                const all = cachedGeminiKeys || [];
                let minWait = Infinity;
                for (const k of all) {
                    const st = getKeyState(getKeyStateId(k));
                    if (st.disabledUntil && nowMs() < st.disabledUntil) continue;
                    const waitGlobal = (st.cooldownUntil || 0) - nowMs();
                    const waitModel = (st.modelCooldowns?.[model] || 0) - nowMs();
                    const wait = Math.max(waitGlobal, waitModel);
                    if (wait > 0 && wait < minWait) minWait = wait;
                }
                if (Number.isFinite(minWait) && minWait > 0 && minWait <= 8000) {
                    console.log(`⏳ [AI] Waiting ${Math.ceil(minWait)}ms for key cooldown on ${model}...`);
                    await sleepAbortable(minWait, customRetryConfig?.signal);
                    keysToTry = getOrderedKeys(cachedGeminiKeys, model, {
                        preferStickyKey,
                        deprioritizeStateIds: timedOutKeyIds
                    });
                }
            }

            // If still no keys available for this model, fall back to the next model in modelsToTry
            if (keysToTry.length === 0) {
                try {
                    if (!noKeyNotes.some(n => n.model === model)) {
                        noKeyNotes.push({ model, ...describeNoUsableKey(model) });
                    }
                } catch {}
                continue;
            }

            // Try each key for this model
            for (let keyIdx = 0; keyIdx < keysToTry.length; keyIdx++) {
                if (customRetryConfig?.signal?.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                const keyObj = keysToTry[keyIdx];
                const st = getKeyState(getKeyStateId(keyObj));
                const nowTry = nowMs();
                if (st.disabledUntil && nowTry < st.disabledUntil) continue;
                if (st.modelCooldowns && st.modelCooldowns[model] && nowTry < st.modelCooldowns[model]) continue;

                // Pace rapid sequential requests on the same key instead of dropping the key
                if (st.cooldownUntil && nowTry < st.cooldownUntil) {
                    const waitMs = st.cooldownUntil - nowTry;
                    if (waitMs > 0 && waitMs <= 2500) {
                        await sleepAbortable(waitMs, customRetryConfig?.signal);
                    } else {
                        continue;
                    }
                }

                const releaseLease = acquireKeyLease(keyObj);
                let sentIncludeThoughts = false;

                try {
                    const apiVersion = model.includes('-exp') ? 'v1alpha' : 'v1beta';
                    // کلید در هدر می‌رود (نه در آدرس) تا در لاگ کنسول/شبکه/تاریخچه‌ی مرورگر دیده نشود.
                    const endpoint = useStreaming
                        ? `https://generativelanguage.googleapis.com/${apiVersion}/models/${model}:streamGenerateContent?alt=sse`
                        : `https://generativelanguage.googleapis.com/${apiVersion}/models/${model}:generateContent`;
                    
                    let finalGenerationConfig = { ...generationConfig };
                    // Top-level systemInstruction is sent outside generationConfig per Gemini REST API spec
                    delete finalGenerationConfig.systemInstruction;
                    // Registry-driven sampling & thinking configuration (zero hardcoded per-model regexes)
                    const modelCfg = getModelConfig(model);
                    const shouldStripSampling = modelCfg ? !!modelCfg.stripSamplingParams : /^gemini-[3-9]/i.test(model);
                    if (shouldStripSampling) {
                        for (const k of ['temperature', 'topP', 'topK', 'top_p', 'top_k']) delete finalGenerationConfig[k];
                        if (!finalGenerationConfig.thinkingConfig) {
                            // Round 1 uses full registry thinking ('medium' for strong). Only after an all-model
                            // overload/timeout round (or a retry after timeout) step down to 'low' on the SAME strong models.
                            const effectiveThinkingLevel = customRetryConfig?.thinkingLevel || (
                                (intent === 'strong' && (isRecoveryRound || timeoutCountForModel > 0)) ? 'low' : null
                            );
                            const wantIncludeThoughts = useStreaming && !modelsRejectingIncludeThoughts.has(model);
                            const resolvedThinking = resolveModelThinkingConfig(model, intent, effectiveThinkingLevel, {
                                includeThoughts: wantIncludeThoughts
                            });
                            if (resolvedThinking) finalGenerationConfig.thinkingConfig = resolvedThinking;
                        }
                    }
                    sentIncludeThoughts = Boolean(finalGenerationConfig.thinkingConfig?.includeThoughts);
                    let effectiveHistory = history;
                    const requestPayload = { contents: effectiveHistory, generationConfig: finalGenerationConfig };
                    if (model.includes('thinking')) {
                        delete finalGenerationConfig.response_mime_type;
                        delete finalGenerationConfig.responseSchema;
                        if (normalizedSystemInstruction) {
                            const sysText = normalizedSystemInstruction.parts.map(p => p?.text || '').filter(Boolean).join('\n\n');
                            if (sysText && Array.isArray(history) && history.length > 0) {
                                effectiveHistory = history.map((msg, idx) => {
                                    if (idx !== 0) return msg;
                                    const firstParts = Array.isArray(msg?.parts) ? msg.parts : [];
                                    return { ...msg, parts: [{ text: sysText }, ...firstParts] };
                                });
                                requestPayload.contents = effectiveHistory;
                            }
                        }
                    } else if (normalizedSystemInstruction) {
                        requestPayload.systemInstruction = normalizedSystemInstruction;
                    }

                    const streamAbortController = useStreaming ? new AbortController() : null;
                    let onStreamExternalAbort = null;
                    if (streamAbortController && customRetryConfig?.signal) {
                        onStreamExternalAbort = () => streamAbortController.abort();
                        if (customRetryConfig.signal.aborted) {
                            streamAbortController.abort();
                        } else {
                            customRetryConfig.signal.addEventListener('abort', onStreamExternalAbort, { once: true });
                        }
                    }

                    let result;
                    try {
                        const response = await fetchWithRetry(endpoint, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': keyObj.value },
                            body: JSON.stringify(requestPayload),
                            signal: streamAbortController ? streamAbortController.signal : customRetryConfig?.signal
                        }, attemptRetryConfig);

                        result = useStreaming
                            ? await readGeminiSSEStream(response, {
                                firstChunkTimeoutMs: attemptFirstChunkTimeout,
                                idleTimeoutMs: attemptIdleTimeout,
                                maxDurationMs: customRetryConfig?.maxDurationMs || 180000,
                                signal: customRetryConfig?.signal,
                                abortController: streamAbortController
                            })
                            : await response.json();
                    } finally {
                        if (onStreamExternalAbort && customRetryConfig?.signal) {
                            try { customRetryConfig.signal.removeEventListener('abort', onStreamExternalAbort); } catch {}
                        }
                    }
                    const text = extractResponseText(result);
                    
                    if (text) {
                        const fallbackFrom = triedModels.length > 0 && triedModels[0] !== model ? triedModels[0] : null;
                        const rawText = (text ?? '').toString();
                        const cleanedText = rawText.replace(/```json|```/gi, '').trim();
                        const wantsJson = (generationConfig?.response_mime_type || '').toString().toLowerCase().includes('json');
                        const looksLikeJson = cleanedText.startsWith('{') || cleanedText.startsWith('[') || /```json/i.test(rawText);

                        let parsedJson = null;
                        if (wantsJson || looksLikeJson) {
                            const candidates = [];

                            if (cleanedText) {
                                candidates.push(cleanedText);

                                const firstBrace = cleanedText.indexOf('{');
                                const lastBrace = cleanedText.lastIndexOf('}');
                                if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
                                    candidates.push(cleanedText.substring(firstBrace, lastBrace + 1));
                                }

                                const firstBracket = cleanedText.indexOf('[');
                                const lastBracket = cleanedText.lastIndexOf(']');
                                if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
                                    candidates.push(cleanedText.substring(firstBracket, lastBracket + 1));
                                }
                            }

                            for (const c of candidates) {
                                try {
                                    parsedJson = JSON.parse(c);
                                    break;
                                } catch (e) {
                                    try {
                                        parsedJson = JSON.parse(c.replace(/,\s*([}\]])/g, '$1'));
                                        break;
                                    } catch (e2) {}
                                }
                            }

                            if (wantsJson && !(parsedJson && typeof parsedJson === 'object')) {
                                // پاسخ JSON ناقص/خراب است → به مدل بعدی Failover کن و به‌عنوان موفقیت ثبت نکن
                                console.warn(`[AI Warning] Malformed/truncated JSON from ${model}, failing over to next model.`);
                                lastError = new Error('پاسخ JSON نامعتبر یا ناقص از مدل دریافت شد');
                                releaseLease();
                                break;
                            }
                        }

                        // Log success and token usage ONLY after response/JSON validation succeeds
                        const usage = extractTokenUsage(result);
                        window.logApiKeyUsage?.(keyObj.id, true, usage, { statusCode: 200 });
                        markKeySuccess(keyObj, model);
                        try {
                            const ms = getModelState(model);
                            ms.failCount = 0;
                            delete ms.cooldownUntil;
                            persistModelRuntimeState();
                        } catch {}
                        releaseLease();
                        const cacheTag = usage.cachedTokens > 0 ? ` | Cached: ${usage.cachedTokens}` : '';
                        const roundTag = isRecoveryRound ? ` | Recovery R${round}` : '';
                        console.log(`✅ ${model} | Key: ${keyObj.id} | Tokens: ${usage.totalTokens}${cacheTag}${roundTag}`);

                        if (parsedJson && typeof parsedJson === 'object') {
                            parsedJson.usedModel = model;
                            parsedJson.triedModels = triedModels;
                            if (fallbackFrom) parsedJson.fallbackFrom = fallbackFrom;
                            return parsedJson;
                        }

                        // Return as enhanced string (non-JSON text response)
                        const strObj = new String(rawText);
                        strObj.usedModel = model;
                        strObj.triedModels = triedModels;
                        if (fallbackFrom) strObj.fallbackFrom = fallbackFrom;
                        return strObj;
                    }

                    // If text is empty or null (e.g. finishReason MAX_TOKENS or SAFETY)
                    const candidate = result?.candidates?.[0];
                    const finishReason = candidate?.finishReason || result?.promptFeedback?.blockReason;
                    console.warn(`[AI Warning] Empty response text from ${model}. Finish reason:`, finishReason);
                    lastError = new Error(finishReason ? `پاسخ توسط مدل مسدود یا متوقف شد (${finishReason})` : 'پاسخ دریافتی خالی بود');
                    releaseLease();
                    if (finishReason === 'MAX_TOKENS' || finishReason === 'SAFETY' || finishReason === 'RECITATION') {
                        break;
                    }
                } catch (error) {
                    const info = classifyGeminiError(error);
                    if (info.type === 'abort') {
                        releaseLease();
                        throw error;
                    }
                    // Defensive compatibility guard: if a model rejects includeThoughts in thinkingConfig
                    // with HTTP 400, remember it for this session and immediately retry once without it.
                    if (
                        info.type === 'http' &&
                        info.statusCode === 400 &&
                        sentIncludeThoughts &&
                        /includethoughts|include_thoughts|thinkingconfig|thinking_config/i.test(String(error?.message || ''))
                    ) {
                        modelsRejectingIncludeThoughts.add(model);
                        console.warn(`⚠️ ${model}: rejected includeThoughts in thinkingConfig; retrying once without it.`);
                        releaseLease();
                        keyIdx--;
                        continue;
                    }
                    if (info.type !== 'model_not_found') {
                        window.logApiKeyUsage?.(keyObj.id, false, { promptTokens: 0, candidatesTokens: 0, totalTokens: 0 }, { errorType: info.type, statusCode: info.statusCode });
                        markKeyFailure(keyObj, { ...info, model, message: (error?.message || '').toString() });
                    }
                    releaseLease();
                    lastError = error;

                    if (info.type === 'network') {
                        // مشکل از شبکه‌ی خودِ کاربر است؛ مدل دیگر/کلید دیگر کمکی نمی‌کند و مدل نباید خنک شود.
                        networkTrouble = true;
                        roundNetworkTrouble = true;
                        abortModelEarly = true;
                        break;
                    }

                    const __is503 = info.type === 'server' && Number(info.statusCode) === 503;
                    if (__is503) {
                        overloadAttempts++;
                        roundHadTransientOverload = true;
                        if (!overloadModels.includes(model)) overloadModels.push(model);
                    }
                    if (info.type === 'server') {
                        transientFailCountForModel++;
                        const elapsedNow = nowMs() - callStartedAt;
                        const hasNextRecoveryRound = canMultiRoundRecover && round < maxRounds && (
                            round === 1
                                ? elapsedNow < 60000
                                : (!roundHadTimeout && elapsedNow < 25000)
                        );
                        // When another fallback model or a higher-priority recovery round remains, fail over
                        // immediately on 503 instead of spending retries on a single overloaded model.
                        const maxAttempts = __is503
                            ? ((hasFallbackModel || hasNextRecoveryRound) ? 1 : (isForegroundRequest ? (modelsToTry.length === 1 ? 3 : 2) : 2))
                            : 1;
                        if (__is503 && transientFailCountForModel < maxAttempts) {
                            const backoff = (hasFallbackModel || hasNextRecoveryRound)
                                ? (850 + Math.floor(Math.random() * 350))
                                : (1000 * Math.pow(1.6, transientFailCountForModel - 1) + Math.floor(Math.random() * 400));
                            console.warn(`⏳ ${model}: ۵۰۳ (ظرفیتِ سمتِ گوگل) — تلاشِ مجدد ${transientFailCountForModel}/${maxAttempts - 1} بعد از ${Math.round(backoff)}ms`);
                            await sleepAbortable(backoff, customRetryConfig?.signal);
                            if (keyIdx === keysToTry.length - 1) keyIdx--;   // آخرین/تنها کلید: دوباره همان کلید
                            continue;
                        }
                        abortModelEarly = true;
                        break;
                    }
                    if (info.type === 'timeout') {
                        timeoutCountForModel++;
                        roundHadTimeout = true;
                        timedOutKeyIds.add(getKeyStateId(keyObj));
                        const tPhase = error?.timeoutPhase || 'headers';
                        const tMs = error?.timeoutMs || attemptHeaderTimeout;
                        const hasNextRecoveryRound = canMultiRoundRecover && round < maxRounds && round === 1 && (nowMs() - callStartedAt) < 60000;
                        // In Auto mode, do not waste another full timeout on a second key while other models or
                        // a recovery round remain. Only retry a second key on the last model of the final round.
                        if (!hasFallbackModel && !hasNextRecoveryRound && timeoutCountForModel < 2 && keyIdx < keysToTry.length - 1) {
                            console.warn(`⏱️ ${model}: timeout (${tPhase}, ${tMs}ms) on ${keyObj.id}, trying next key`);
                            continue;
                        }
                        console.warn(`⏱️ ${model}: timeout (${tPhase}, ${tMs}ms), trying next model`);
                        abortModelEarly = true;
                        break;
                    }

                    if (info.type === 'model_not_found') {
                        // ۴۰۴ فقط برای «همین کلید و همین مدل» است (گوگل دسترسی مدل‌ها را به‌ازای پروژه محدود کرده).
                        console.warn(`🚨 ${model} برای کلید ${keyObj.id} در دسترس نیست (۴۰۴)؛ فقط همین جفتِ (کلید، مدل) کنار گذاشته شد.`);
                        try {
                            const kst = getKeyState(getKeyStateId(keyObj));
                            kst.modelCooldowns = { ...(kst.modelCooldowns || {}), [model]: nowMs() + 6 * 60 * 60 * 1000 };
                            persistKeyRuntimeState();
                        } catch {}
                        continue;
                    }
                }
            }

            if (networkTrouble) {
                console.warn(`🌐 ${model}: خطای شبکه (قطع/تغییر اینترنت)؛ مدل خنک نشد و مدل بعدی هم امتحان نمی‌شود.`);
                break;
            }

            if (abortModelEarly) {
                console.warn(`⚠️ ${model}: transient failure or overload detected, falling back to next model`);
                recordTransientModelCooldown(model);
                continue;
            }
            
            // All keys failed for this model, try next
            console.warn(`⚠️ ${model}: all keys failed, trying next model`);
        }

        if (roundNetworkTrouble) {
            break;
        }

        if (round < maxRounds) {
            const elapsed = nowMs() - callStartedAt;
            const allowNextRound = (round === 1)
                ? ((roundHadTransientOverload || roundHadTimeout) && elapsed < 60000)
                : (!roundHadTimeout && roundHadTransientOverload && elapsed < 25000);
            if (!allowNextRound) break;

            const recoveryDelay = typeof customRetryConfig?.recoveryDelayMs === 'number'
                ? customRetryConfig.recoveryDelayMs
                : (round === 1
                    ? (2500 + Math.floor(Math.random() * 1000))
                    : (4000 + Math.floor(Math.random() * 1500)));
            console.warn(`🔄 [AI] همه‌ی مدل‌های قوی در دور ${round} با شلوغی/تایم‌اوت روبه‌رو شدند — تلاش مجدد در دور ${round + 1}/${maxRounds} (thinking: low) بعد از ${Math.round(recoveryDelay)}ms`);
            await sleepAbortable(recoveryDelay, customRetryConfig?.signal);
        }
    }

    // All models and keys failed
    if (!lastError && noKeyNotes.length > 0) {
        // هیچ درخواستی ارسال نشد چون هیچ کلیدِ قابل‌استفاده‌ای نبود → خطای توضیح‌دار (نه «undefined»)
        const worst = noKeyNotes.reduce((a, b) => ((b.minWait || 0) > (a.minWait || 0) ? b : a), noKeyNotes[0]);
        const waitMs = Math.max(0, ...noKeyNotes.map(n => n.minWait || 0));
        const parts = [];
        if (worst.modelCd) parts.push(`${worst.modelCd} کلید برای مدل ${worst.model} در محدودیتِ سهمیه/۴۰۴ هستند`);
        if (worst.cooling) parts.push(`${worst.cooling} کلید در حالت استراحت‌اند`);
        if (worst.disabled) parts.push(`${worst.disabled} کلید غیرفعال شده‌اند (خطای احراز هویت)`);
        const modelsTxt = noKeyNotes.map(n => n.model).join('، ');
        let msg;
        if (waitMs > 0 && waitMs <= 5 * 60 * 1000) {
            msg = `همه کلیدها در حالت استراحت هستند. لطفاً حدود ${Math.ceil(waitMs / 1000)} ثانیه صبر کنید.`;
        } else if (waitMs > 0) {
            const until = new Date(nowMs() + waitMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
            msg = `هیچ کلیدِ قابل‌استفاده‌ای برای مدل(های) ${modelsTxt} نیست (${parts.join('؛ ')}). حدود ${Math.ceil(waitMs / 60000)} دقیقه دیگر (نزدیک ساعت ${until}) آزاد می‌شود؛ یا در تنظیمات یک مدل دیگر را فعال کنید.`;
        } else {
            msg = `هیچ کلیدِ قابل‌استفاده‌ای برای مدل(های) ${modelsTxt} نیست (${parts.join('؛ ') || 'همه‌ی کلیدها کنار گذاشته شده‌اند'}).`;
        }
        console.error('❌ No usable API key:', { models: modelsTxt, ...worst });
        const err = new Error(msg);
        err.apiUnavailable = true;
        err.retryAfterMs = waitMs;
        err.noUsableKey = true;
        throw err;
    }
    console.error("❌ All models/keys failed:", lastError?.message || '(بدون خطا: هیچ درخواستی ارسال نشد)');

    const disabledHint = (preferredModel === 'hybrid' && disabledModels.length > 0)
        ? ` (توجه: مدل‌های ${disabledModels.join('، ')} در تنظیمات شما غیرفعال هستند و امتحان نشدند.)`
        : '';

    if (overloadAttempts > 0 && /503|UNAVAILABLE|high demand/i.test(String(lastError?.message || ''))) {
        const err = new Error(
            `سرورهای گوگل برای مدل ${overloadModels.join('، ')} در حال حاضر شلوغ‌اند (خطای ۵۰۳: کمبود ظرفیتِ سمتِ گوگل؛ مشکل از کلید یا اپ نیست). ` +
            `${overloadAttempts} بار با backoff تلاش شد. چند ثانیه بعد «تلاش مجدد» را بزنید؛ اگر ادامه داشت، در تنظیمات یک مدل دیگر را هم فعال کنید تا اپ خودکار به آن سوئیچ کند.${disabledHint}`
        );
        err.apiOverloaded = true;
        err.statusCode = 503;
        throw err;
    }

    const all = cachedGeminiKeys || [];
    const nowEnd = nowMs();
    let activeKeyCount = 0;
    let coolingActiveKeyCount = 0;
    let disabledAuthKeyCount = 0;
    let minWaitOverall = Infinity;
    for (const k of all) {
        const st = getKeyState(getKeyStateId(k));
        if (st.disabledUntil && nowEnd < st.disabledUntil) {
            disabledAuthKeyCount++;
            continue;
        }
        activeKeyCount++;
        const wait = (st.cooldownUntil || 0) - nowEnd;
        // Ignore the tiny 500ms post-success pacing delay; only count genuine error/rate-limit cooldowns
        if (wait > 1000 && st.lastError?.type === 'rate_limit') {
            coolingActiveKeyCount++;
            if (wait < minWaitOverall) minWaitOverall = wait;
        }
    }

    const lastInfo = lastError ? classifyGeminiError(lastError) : null;
    if (
        activeKeyCount > 0 &&
        coolingActiveKeyCount === activeKeyCount &&
        Number.isFinite(minWaitOverall) &&
        minWaitOverall > 0 &&
        (!lastInfo || lastInfo.type === 'rate_limit')
    ) {
        const err = new Error(`همه کلیدها در حالت استراحت هستند. لطفاً حدود ${Math.ceil(minWaitOverall / 1000)} ثانیه صبر کنید.`);
        err.apiUnavailable = true;
        err.retryAfterMs = minWaitOverall;
        err.statusCode = 429;
        throw err;
    }

    if (lastInfo?.type === 'auth' || (activeKeyCount === 0 && disabledAuthKeyCount > 0)) {
        const err = new Error("کلیدهای API توسط گوگل رد شدند (خطای احراز هویت ۴۰۱/۴۰۳). لطفاً کلیدهای معتبر را در تنظیمات Firebase بررسی کنید.");
        err.statusCode = lastInfo?.statusCode || 403;
        throw err;
    }

    if (lastInfo?.type === 'rate_limit') {
        const err = new Error("ظرفیت استفاده از کلیدهای هوش مصنوعی تکمیل شده است. لطفاً کمی صبر کنید.");
        err.statusCode = 429;
        err.apiUnavailable = true;
        throw err;
    }

    if (lastInfo?.type === 'timeout') {
        const err = new Error("پاسخ‌دهی مدل‌های هوش مصنوعی بیش از حد طول کشید (Timeout). لطفاً دوباره تلاش کنید.");
        err.code = 'TIMEOUT';
        throw err;
    }

    if (lastInfo?.type === 'model_not_found') {
        throw new Error("مدل‌های انتخاب‌شده روی کلیدهای فعلی در دسترس نیستند (خطای ۴۰۴). در تنظیمات مدل دیگری یا Auto را انتخاب کنید.");
    }
    
    throw new Error(`خطای API گوگل: ${lastError?.message || 'پاسخی از مدل‌های هوش مصنوعی دریافت نشد'}`);
}

// ═══════════════════════════════════════════════════════════════════
// ERROR DISPLAY
// ═══════════════════════════════════════════════════════════════════

function displayErrorWithRetry(error, retryCallback, containerElement, dismissCallback = null) {
    const safeMsg = String(error?.message || error || 'خطای نامشخص')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    containerElement.innerHTML = `
        <div class="p-4 bg-red-50 dark:bg-red-900/30 text-red-800 dark:text-red-200 rounded border border-red-200 dark:border-red-800">
            <p class="font-bold text-sm">خطا</p>
            <p class="text-xs mt-1">${safeMsg}</p>
            <div class="flex gap-2 mt-2">
                <button class="retry-btn bg-red-600 text-white px-3 py-1 rounded text-xs hover:bg-red-700">تلاش مجدد</button>
                <button class="dismiss-btn bg-gray-300 dark:bg-gray-600 text-gray-800 dark:text-gray-200 px-3 py-1 rounded text-xs hover:bg-gray-400">بستن</button>
            </div>
        </div>`;
    
    containerElement.querySelector('.retry-btn')?.addEventListener('click', () => {
        cachedGeminiKeys = []; // Reset keys cache
        cachedGeminiKeysPromise = null;
        retryCallback();
    });
    
    containerElement.querySelector('.dismiss-btn')?.addEventListener('click', () => {
        if (typeof dismissCallback === 'function') {
            dismissCallback();
            return;
        }
        containerElement.innerHTML = '';
        containerElement.classList.add('hidden');
    });
}

// ═══════════════════════════════════════════════════════════════════
// OTHER API FUNCTIONS
// ═══════════════════════════════════════════════════════════════════

function extractGoogleTranslateText(payload, provider) {
    if (!payload) return '';
    if (provider === 'gtx') {
        if (Array.isArray(payload?.[0])) {
            return payload[0]
                .map(seg => (Array.isArray(seg) && typeof seg[0] === 'string') ? seg[0] : '')
                .join('')
                .trim();
        }
        return '';
    }
    if (provider === 'dict-chrome-ex') {
        if (Array.isArray(payload)) {
            if (typeof payload[0] === 'string') {
                return payload.filter(x => typeof x === 'string').join('').trim();
            }
            if (Array.isArray(payload[0])) {
                return payload
                    .map(item => (Array.isArray(item) && typeof item[0] === 'string') ? item[0] : '')
                    .join('')
                    .trim();
            }
        }
        return '';
    }
    if (provider === 'mymemory') {
        if (payload?.responseStatus && Number(payload.responseStatus) !== 200) return '';
        const text = String(payload?.responseData?.translatedText || '').trim();
        if (!text || /MYMEMORY WARNING|INVALID LANGUAGE PAIR|NO QUERY SPECIFIED/i.test(text)) return '';
        return text;
    }
    return '';
}

async function callGoogleTranslateAPI(term, targetLang, options = {}) {
    const cleanTerm = String(term || '').trim();
    if (!cleanTerm) throw new Error('Empty term');
    const sourceLang = String(options?.sourceLang || 'auto').trim() || 'auto';
    const providers = [
        {
            name: 'gtx',
            url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(cleanTerm)}`
        },
        {
            name: 'dict-chrome-ex',
            url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&q=${encodeURIComponent(cleanTerm)}`
        }
    ];
    if (sourceLang !== 'auto') {
        providers.push({
            name: 'mymemory',
            url: `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleanTerm)}&langpair=${encodeURIComponent(`${sourceLang}|${targetLang}`)}`
        });
    }

    let lastErr = null;
    for (const provider of providers) {
        if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (options?.signal) options.signal.addEventListener('abort', onAbort, { once: true });
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        try {
            const response = await fetch(provider.url, { signal: controller.signal });
            if (!response.ok) {
                lastErr = new Error(`${provider.name} HTTP ${response.status}`);
                continue;
            }
            const json = await response.json();
            const translatedText = extractGoogleTranslateText(json, provider.name);
            if (!translatedText) {
                lastErr = new Error(`${provider.name} returned empty translation`);
                continue;
            }
            return provider.name === 'gtx' ? json : [[[translatedText, cleanTerm]]];
        } catch (err) {
            if (err?.name === 'AbortError' && options?.signal?.aborted) throw err;
            lastErr = err;
        } finally {
            clearTimeout(timeoutId);
            if (options?.signal) options.signal.removeEventListener('abort', onAbort);
        }
    }
    const finalErr = new Error('سرویسِ ترجمه‌ی گوگل موقتاً پاسخ نداد (این یک قطعیِ لحظه‌ای است، نه مشکلِ کلید یا سهمیه).');
    finalErr.cause = lastErr;
    throw finalErr;
}

async function checkVersion() {
    try {
        const response = await fetch('/version.json?t=' + Date.now());
        if (!response.ok) return null;
        const data = await response.json();
        return data.version;
    } catch {
        return null;
    }
}

// ═══════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════

// 🆕 پاک‌کردنِ کولداون‌های محلیِ کلید/مدل (به‌جز کلیدهای غیرفعال‌شده به‌خاطر خطای احراز هویت).
// از کنسول: APIUtils.clearAiCooldowns()
function clearAiCooldowns() {
    let n = 0;
    try {
        for (const id of Object.keys(keyRuntimeState || {})) {
            const st = keyRuntimeState[id];
            if (!st) continue;
            if (st.cooldownUntil && !(st.disabledUntil && st.disabledUntil > nowMs())) { delete st.cooldownUntil; n++; }
            if (st.modelCooldowns && Object.keys(st.modelCooldowns).length) { st.modelCooldowns = {}; n++; }
            st.consecutiveFails = 0;
        }
        persistKeyRuntimeState();
        for (const m of Object.keys(modelRuntimeState || {})) { delete modelRuntimeState[m].cooldownUntil; }
        persistModelRuntimeState();
    } catch {}
    return n;
}

window.APIUtils = {
    AI_MODEL_REGISTRY,
    DEPRECATED_MODEL_ALIASES,
    getModelConfig,
    resolveModelThinkingConfig,
    clearAiCooldowns,
    fetchWithRetry,
    callGeminiAPIWithRetry,
    callGoogleTranslateAPI,
    checkVersion,
    displayErrorWithRetry,
    ensureGeminiKeysLoaded,
    refreshApiKeyStats,
    warmupGeminiResources,
    normalizeModelId,
    getModelDisplayName,
    MODEL_DISPLAY_NAMES,
    SUPPORTED_MODELS,
    ERROR_TYPES,
    ERROR_MESSAGES,
    MODELS_STRONG_TO_WEAK,
    MODELS_WEAK_TO_STRONG
};

try {
    window.getApiKeyRuntimeState = (keyId, keyValue) => {
        if (!keyId) return null;
        if (keyValue) return getKeyState(getKeyStateId({ id: keyId, value: keyValue }));
        // Fallback (no value provided): try to find the current key by id from
        // the loaded cache so the fingerprinted state is still used correctly.
        const found = (cachedGeminiKeys || []).find(k => k && k.id === keyId);
        if (found) return getKeyState(getKeyStateId(found));
        return getKeyState(keyId);
    };
} catch {}
