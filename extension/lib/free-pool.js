// Free proxy pool. First choice is the pre-checked list (CURATED_URLS) that the
// wildbots-dev/proxypilot-pool job rebuilds every 15 min by probing every feed
// entry against Gemini (~600 of ~10k live from the job's runner; it publishes the
// 200 fastest). If the list is unreachable or stale — or none of its proxies work
// from the user's network — falls back to the raw public feeds (SOURCES): merged,
// deduped, filtered. Either way one candidate is picked and validated by routing
// a probe through Chrome's proxy. Used by the background service worker when
// state.proxySource === 'free'.
//
// Side effects:
//   - network fetches to CURATED_URLS, then (fallback) to the feeds in SOURCES
//   - temporary chrome.proxy.settings.set during validateProxy (restored on return)
//
// Three-tier cache: memory → chrome.storage → network.

import { validateProxy as _validateProxy } from './proxy-backend.js';
export { validateProxy } from './proxy-backend.js';

const POOL_TTL_MS = 5 * 60 * 1000;
const POOL_CACHE_KEY = 'freeProxyPoolCache';
const FETCH_TIMEOUT_MS = 15_000;
const BLOCKED_COUNTRIES = new Set(['RU', 'BY', 'CN', 'IR']);
export const DEAD_HOST_TTL_MS = 30 * 60 * 1000;
// Cap how many candidates we probe per pick. Public free lists have hundreds of
// dead entries; at 4s each, probing them all would take many minutes. Candidates
// are pre-sorted (HTTPS-capable + trusted feeds first), so a live one is usually
// found early — this cap just bounds the worst case and lets us stop honestly.
export const MAX_VALIDATION_ATTEMPTS = 100;
// Latency-aware selection: a candidate that answers the validation probe within
// FAST_LATENCY_MS is taken immediately. Otherwise we keep scanning for a fast
// one, but consider at most MAX_WORKING_TO_CONSIDER working-but-slow candidates
// before settling on the fastest of those — so a pool of only slow proxies still
// yields a pick quickly instead of returning the first sluggish one (whose first
// real connection tends to time out and trigger a costly rotation).
export const FAST_LATENCY_MS = 1500;
export const MAX_WORKING_TO_CONSIDER = 5;

let memoryPool = null;
let memoryFetchedAt = 0;

const VALID_PROTOCOLS = ['http', 'https', 'socks4', 'socks5'];
// Полные имена стран → ISO только для блокируемых (hideip отдаёт страну именем).
const BLOCKED_NAME_TO_ISO = { Russia: 'RU', Belarus: 'BY', China: 'CN', Iran: 'IR' };

/** Валидирует и нормализует одну запись. Возвращает NormalizedProxy или null. */
export function makeProxy({ host, port, protocol, country = null, score = 0, anonymity = null, https = false }) {
  const h = String(host == null ? '' : host).trim();
  const p = Number(port);
  // Hosts end up inside a PAC script: anything beyond a plain IPv4/hostname is
  // rejected so a crafted feed entry can't break or inject into the PAC.
  if (!/^[A-Za-z0-9.-]+$/.test(h) || !Number.isInteger(p) || p < 1 || p > 65535) return null;
  const proto = String(protocol || '').toLowerCase();
  if (!VALID_PROTOCOLS.includes(proto)) return null;
  // SOCKS туннелирует любой TCP → HTTPS-способен; http — только если фид это явно подтвердил.
  const httpsCapable = https === true || proto === 'socks4' || proto === 'socks5';
  return {
    host: h, port: p, protocol: proto,
    country: country || null, score: Number(score) || 0,
    anonymity: anonymity || null, httpsCapable,
  };
}

/** JSON-массив ИЛИ объект ИЛИ NDJSON (по объекту на строку) → массив объектов. */
function parseJsonOrNdjson(text) {
  if (typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try { const v = JSON.parse(trimmed); return Array.isArray(v) ? v : [v]; }
    catch { return []; }
  }
  if (trimmed.startsWith('{')) {
    // Одиночный объект-обёртка — попробовать как цельный JSON; при неудаче — NDJSON.
    try { return [JSON.parse(trimmed)]; } catch { /* fall through to NDJSON */ }
  }
  const out = [];
  for (const line of trimmed.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* skip malformed */ }
  }
  return out;
}

/** Proxifly: ip/port/protocol, geolocation.country||country (уже ISO), https, anonymity, score. */
export function parseProxifly(text) {
  const out = [];
  for (const e of parseJsonOrNdjson(text)) {
    const p = makeProxy({
      host: e?.ip, port: e?.port, protocol: e?.protocol,
      country: e?.geolocation?.country || e?.country || null,
      score: Number(e?.score) || 0,
      anonymity: e?.anonymity || null,
      https: e?.https === true,
    });
    if (p) out.push(p);
  }
  return out;
}

/** ProxyScrape (GitHub CDN): country=полное имя, ISO в country_code; ssl→https, uptime_percent→score. */
export function parseProxyscrape(text) {
  let data = parseJsonOrNdjson(text);
  // Развернуть обёртку {proxies:[...]} / {data:[...]}, если она пришла как единственный объект.
  if (data.length === 1 && !data[0]?.ip && (Array.isArray(data[0]?.proxies) || Array.isArray(data[0]?.data))) {
    data = data[0].proxies || data[0].data;
  }
  const arr = Array.isArray(data) ? data : [];
  const out = [];
  for (const e of arr) {
    const p = makeProxy({
      host: e?.ip, port: e?.port, protocol: e?.protocol,
      country: e?.country_code || null,
      score: Number(e?.uptime_percent) || 0,
      anonymity: e?.anonymity || null,
      https: e?.ssl === true,
    });
    if (p) out.push(p);
  }
  return out;
}

/** monosans: host/port/protocol, ISO в geolocation.country.iso_code; нет anonymity/ssl/score. */
export function parseMonosans(text) {
  const data = parseJsonOrNdjson(text);
  const arr = Array.isArray(data) ? data : [];
  const out = [];
  for (const e of arr) {
    const p = makeProxy({
      host: e?.host, port: e?.port, protocol: e?.protocol,
      country: e?.geolocation?.country?.iso_code || null,
    });
    if (p) out.push(p);
  }
  return out;
}

/** hideip.me: строки "ip:port:CountryName". Имя→ISO только для блокируемых, прочее→null. */
export function parseHideip(text, proto) {
  const out = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const parts = s.split(':');
    if (parts.length < 2) continue;
    const name = parts.slice(2).join(':').trim();
    const p = makeProxy({
      host: parts[0], port: parts[1], protocol: proto,
      country: BLOCKED_NAME_TO_ISO[name] || null,
    });
    if (p) out.push(p);
  }
  return out;
}

/** Чистый список "ip:port" (по строке). Протокол из аргумента, страна неизвестна. */
export function parseTxt(text, proto) {
  const out = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s || !s.includes(':')) continue;
    const [host, rawPort = ''] = s.split(':');
    const port = rawPort.split(/[\s#]/)[0];
    const p = makeProxy({ host, port, protocol: proto });
    if (p) out.push(p);
  }
  return out;
}

/**
 * Объединённый пул из всех SOURCES. Трёхуровневый кэш: память → chrome.storage
 * → сеть. Кэш хранит УЖЕ нормализованный объединённый массив (не сырой JSON).
 * `force: true` пропускает оба кэша.
 */
export async function fetchPool({ force = false } = {}) {
  const now = Date.now();

  if (!force && memoryPool && (now - memoryFetchedAt) < POOL_TTL_MS) {
    return memoryPool;
  }

  if (!force) {
    try {
      const cached = (await chrome.storage.local.get(POOL_CACHE_KEY))[POOL_CACHE_KEY];
      // Принимаем только новый формат {pool, at}; старый {raw, at} игнорируем.
      if (cached && Array.isArray(cached.pool) && (now - cached.at) < POOL_TTL_MS) {
        memoryPool = cached.pool;
        memoryFetchedAt = cached.at;
        return memoryPool;
      }
    } catch (err) {
      console.warn('[FreePool] Cache read failed:', err.message);
    }
  }

  const pool = await loadPool();
  memoryPool = pool;
  memoryFetchedAt = now;

  try {
    await chrome.storage.local.set({ [POOL_CACHE_KEY]: { pool, at: now } });
  } catch (err) {
    console.warn('[FreePool] Cache write failed:', err.message);
  }

  return memoryPool;
}

// Pages first (updated on every run); jsDelivr lags one run behind; raw last — it
// is often slow or blocked from Russian networks.
export const CURATED_URLS = [
  'https://wildbots-dev.github.io/proxypilot-pool/pool.json',
  'https://cdn.jsdelivr.net/gh/wildbots-dev/proxypilot-pool@pool/pool.json',
  'https://raw.githubusercontent.com/wildbots-dev/proxypilot-pool/pool/pool.json',
];
// The job runs every 15 min; older than this means it stopped — use raw feeds.
export const CURATED_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// Curated items arrive sorted by latency. Give each block of this many the same
// score so filterPool shuffles within it — otherwise every user hits proxy #1.
const CURATED_TIER_SIZE = 10;
// Most of the curated list is reachable from a typical network (14 of the top 20
// from Russia, 2026-11-28). If this many fail, the user's network can't reach it.
export const CURATED_MAX_ATTEMPTS = 30;
// Short: two hung mirrors must not add 30 s before the raw-feed fallback even starts.
const CURATED_FETCH_TIMEOUT_MS = 5_000;
// Tolerated clock skew for an updatedAt in the future (user clock behind).
const CURATED_FUTURE_SKEW_MS = 10 * 60 * 1000;

/** Validate + normalize a pool.json payload. Returns [] for anything unusable. Pure. */
export function parseCurated(data, now = Date.now()) {
  if (!data || data.v !== 1 || !Array.isArray(data.items)) return [];
  const at = Date.parse(data.updatedAt);
  if (!Number.isFinite(at) || now - at > CURATED_MAX_AGE_MS || at - now > CURATED_FUTURE_SKEW_MS) return [];
  const out = [];
  data.items.forEach((e, i) => {
    // https: true — the job proved this proxy tunnels HTTPS to Gemini.
    // 'ZZ' = unknown feed country; filterPool treats it as "almost always dead",
    // which doesn't hold for a proxy the job just proved working.
    const country = e?.country === 'ZZ' ? null : e?.country;
    const p = makeProxy({ host: e?.host, port: e?.port, protocol: e?.protocol, country, https: true });
    if (p) out.push({ ...p, score: 1000 - Math.floor(i / CURATED_TIER_SIZE), curated: true });
  });
  return out;
}

/** First fresh, non-empty curated list from CURATED_URLS, or null. */
export async function fetchCurated() {
  for (const url of CURATED_URLS) {
    try {
      const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(CURATED_FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pool = parseCurated(await res.json());
      if (pool.length > 0) return pool;
      console.warn(`[FreePool] curated list empty or stale: ${url}`);
    } catch (err) {
      console.warn(`[FreePool] curated list unavailable (${url}):`, err.message);
    }
  }
  return null;
}

async function loadPool() {
  return (await fetchCurated()) || fetchAllSources();
}

export const SOURCES = [
  { name: 'proxifly',    kind: 'proxifly',    url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.json' },
  { name: 'proxyscrape', kind: 'proxyscrape', url: 'https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/all/data.json' },
  { name: 'monosans',    kind: 'monosans',    url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies.json',          defaultScore: 60 },
  { name: 'zloi-http',   kind: 'hideip', proto: 'http',   url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',   defaultScore: 55 },
  { name: 'zloi-socks5', kind: 'hideip', proto: 'socks5', url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt', defaultScore: 70 },
  { name: 'hookzof',     kind: 'txt',    proto: 'socks5', url: 'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt', defaultScore: 50 },
];

const ADAPTERS = {
  proxifly: parseProxifly,
  proxyscrape: parseProxyscrape,
  monosans: parseMonosans,
  hideip: parseHideip,
  txt: parseTxt,
};

/**
 * Тянет все SOURCES параллельно (Promise.allSettled — падение одного фида не
 * роняет остальные), нормализует адаптером, применяет дефолтный score фида к
 * записям без score, сливает с дедупом. Бросает, только если упали ВСЕ источники.
 */
export async function fetchAllSources() {
  const settled = await Promise.allSettled(SOURCES.map(async (src) => {
    const res = await fetch(src.url, { cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${src.name}: HTTP ${res.status}`);
    const text = await res.text();
    const parsed = ADAPTERS[src.kind](text, src.proto);
    if (src.defaultScore) for (const p of parsed) if (!p.score) p.score = src.defaultScore;
    return parsed;
  }));

  const merged = [];
  let okCount = 0;
  for (let i = 0; i < settled.length; i++) {
    // Не push(...arr): фиды бывают на 80k+ записей — spread в аргументы переполняет стек.
    if (settled[i].status === 'fulfilled') { okCount++; for (const p of settled[i].value) merged.push(p); }
    else console.warn(`[FreePool] источник ${SOURCES[i].name} недоступен:`, settled[i].reason?.message || settled[i].reason);
  }
  if (okCount === 0) {
    // Russian message = fallback for logs/tests; `code` lets pickAndValidate map
    // this to a fully localized errorCode instead of embedding raw Russian text
    // into the localized error shown to non-RU users.
    const err = new Error('все источники недоступны');
    err.code = 'all_sources_failed';
    throw err;
  }
  return dedupePool(merged);
}

// Reset memory cache — used by tests. Not exported in production usage.
export function __resetMemoryCache() {
  memoryPool = null;
  memoryFetchedAt = 0;
}

/**
 * Filter a normalized pool. Drops:
 *   - entries whose country is in BLOCKED_COUNTRIES (RU/BY/CN/IR)
 *   - entries whose country is 'ZZ' (Proxifly's "unknown" — almost always dead)
 *   - protocol 'https' (TLS to the proxy): Chrome validates the proxy's certificate
 *     strictly and free ones are self-signed — 0 of 150 passed (2026-11-28)
 *   - entries in deadHosts (TTL pruned in-place)
 * Anonymity is NOT filtered: "transparent" means the proxy adds X-Forwarded-For to
 * plain-HTTP requests, but routed sites are HTTPS, tunnelled via CONNECT/SOCKS where
 * the proxy cannot touch headers. 24 of 29 proxies that opened Gemini were
 * "transparent" — dropping them threw away most of the live pool.
 * Sorts kept entries by score DESC, then shuffles within equal-score tiers so
 * runs don't all hit the same top-scoring proxy.
 */
export function filterPool(pool, { deadHosts = {} } = {}) {
  const now = Date.now();
  // Prune expired dead entries
  for (const key of Object.keys(deadHosts)) {
    if (deadHosts[key] < now) delete deadHosts[key];
  }
  const kept = [];
  for (const entry of pool) {
    if (entry.country && BLOCKED_COUNTRIES.has(entry.country)) continue;
    if (entry.country === 'ZZ') continue;
    if (entry.protocol === 'https') continue;
    const key = `${entry.host}:${entry.port}`;
    if (deadHosts[key]) continue;
    kept.push(entry);
  }
  // Shuffle (Fisher-Yates) so equal tiers vary across runs, then stable-sort:
  // HTTPS-capable first (a proxy that can't tunnel HTTPS is useless — every
  // routed site is HTTPS), then score DESC.
  for (let i = kept.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [kept[i], kept[j]] = [kept[j], kept[i]];
  }
  kept.sort((a, b) =>
    (b.httpsCapable ? 1 : 0) - (a.httpsCapable ? 1 : 0)
    || (b.score || 0) - (a.score || 0));
  return kept;
}

/**
 * First proxy from `proxies` that isn't currently marked dead in `deadHosts`
 * (a { 'host:port': expiryTs } map). Used by the own-pool picker. Pure — no I/O.
 */
export function nextLiveProxy(proxies, deadHosts = {}, now = Date.now()) {
  return (proxies || []).find((p) => {
    if (!p || !p.host || !p.port) return false;
    const exp = deadHosts[`${p.host}:${p.port}`];
    return !(exp && exp > now);
  }) || null;
}

// Warm standby entries are validated picks collected during the last scan. They
// go stale (the proxy may have died since) — anything validated longer ago than
// WARM_MAX_AGE_MS is ignored, falling back to a fresh scan.
export const WARM_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * First warm-pool entry that is still fresh (validated within maxAgeMs) and not
 * marked dead. Used to switch proxies instantly on rotation without a full scan.
 * Pure — no I/O.
 */
export function nextWarmProxy(warmPool, deadHosts = {}, now = Date.now(), maxAgeMs = WARM_MAX_AGE_MS) {
  return (warmPool || []).find((p) => {
    if (!p || !p.host || !p.port) return false;
    if (p.validatedAt && (now - p.validatedAt) > maxAgeMs) return false; // stale
    const exp = deadHosts[`${p.host}:${p.port}`];
    return !(exp && exp > now);
  }) || null;
}

/**
 * Fetch pool, filter by deadHosts from state.freeProxy, validate candidates
 * sequentially until one passes or the attempt cap is reached (CURATED_MAX_ATTEMPTS
 * for the curated list, then one fallback scan of the raw feeds). Caller
 * can also interrupt by ignoring the response (popup closes, etc.).
 *
 * Does NOT mutate the passed-in state. Caller is responsible for writing
 * state.freeProxy.selected / deadHosts / poolFetchedAt based on the return value.
 *
 * `onProgress(index, total, candidate)` is invoked before each validateProxy
 * call so the caller can stream progress to the UI. Errors thrown by
 * onProgress are swallowed.
 *
 * Returns { pick, attemptedHosts, poolSize, error, errorCode, errorParams }.
 *   pick: { host, port, scheme, country, latencyMs, validatedAt } | null
 *   error: Russian fallback string when pick is null (kept for tests + as a
 *     fallback). errorCode/errorParams are machine-readable; background.js
 *     localizes them via the chrome.i18n key `free_err_<errorCode>`.
 */
export async function pickAndValidate(state, { onProgress, validate = _validateProxy } = {}) {
  const deadHosts = (state.freeProxy && state.freeProxy.deadHosts) || {};
  let pool;
  try {
    pool = await fetchPool();
  } catch (err) {
    const allDown = err.code === 'all_sources_failed';
    return {
      pick: null,
      warm: [],
      attemptedHosts: [],
      poolSize: 0,
      error: `не удалось загрузить список: ${err.message}`,
      errorCode: allDown ? 'all_sources_failed' : 'load_list_failed',
      errorParams: allDown ? null : [err.message],
    };
  }
  const curated = pool.some((p) => p.curated);
  const first = await scanPool(pool, deadHosts, {
    onProgress, validate, maxAttempts: curated ? CURATED_MAX_ATTEMPTS : MAX_VALIDATION_ATTEMPTS,
  });
  if (first.pick || !curated) return first;

  // The curated list is checked from abroad: the user's network may reach none of
  // it, or all of it already sits in deadHosts. Fall back to the raw feeds once.
  let raw;
  try {
    raw = await fetchAllSources();
  } catch (err) {
    console.warn('[FreePool] raw feeds fallback failed:', err.message);
    return first;
  }
  const second = await scanPool(raw, deadHosts, { onProgress, validate, maxAttempts: MAX_VALIDATION_ATTEMPTS });
  return { ...second, attemptedHosts: [...first.attemptedHosts, ...second.attemptedHosts] };
}

/** Filter `pool` by deadHosts and validate candidates in order (see pickAndValidate). */
async function scanPool(pool, deadHosts, { onProgress, validate, maxAttempts }) {
  const candidates = filterPool(pool, { deadHosts });
  if (candidates.length === 0) {
    return {
      pick: null,
      warm: [],
      attemptedHosts: [],
      poolSize: pool.length,
      error: 'В бесплатном списке нет подходящих прокси. Лучше укажи свой прокси.',
      errorCode: 'no_suitable',
      errorParams: null,
    };
  }

  // How many candidates can actually tunnel HTTPS? If none, the free list is
  // effectively useless right now — say so instead of probing for minutes.
  const httpsCapable = candidates.filter((c) => c.httpsCapable).length;

  const attempted = [];
  const limit = Math.min(candidates.length, maxAttempts);
  const working = []; // every candidate that passed this scan: { cand, latencyMs }
  for (let i = 0; i < limit; i++) {
    const cand = candidates[i];
    attempted.push(`${cand.host}:${cand.port}`);
    if (onProgress) {
      try { onProgress(i + 1, limit, cand); } catch { /* swallow — UI is best-effort */ }
    }
    const result = await validate(cand);
    if (!result.ok) continue;
    // Stamp validation time NOW — the scan can run for minutes, and a stamp taken
    // at return time would overstate warm-standby freshness (WARM_MAX_AGE_MS).
    working.push({ cand, latencyMs: result.latencyMs, validatedAt: Date.now() });
    // Fast enough → stop scanning. It becomes the pick; anything slower already
    // collected becomes the warm standby (validated, just not the fastest).
    if (result.latencyMs <= FAST_LATENCY_MS) break;
    // Working but slow → keep scanning for a fast one, up to the cap.
    if (working.length >= MAX_WORKING_TO_CONSIDER) break;
  }
  if (working.length > 0) {
    working.sort((a, b) => a.latencyMs - b.latencyMs);
    const [first, ...rest] = working;
    return {
      pick: makePick(first.cand, first.latencyMs, first.validatedAt),
      warm: rest.map((w) => makePick(w.cand, w.latencyMs, w.validatedAt)),
      attemptedHosts: attempted,
      poolSize: pool.length,
      error: null,
    };
  }
  return {
    pick: null,
    warm: [],
    attemptedHosts: attempted,
    poolSize: pool.length,
    error: httpsCapable === 0
      ? 'В бесплатном списке сейчас нет HTTPS-прокси — он почти бесполезен. Лучше укажи свой прокси.'
      : `Рабочий прокси не найден (проверено ${attempted.length}). Попробуй позже или укажи свой.`,
    errorCode: httpsCapable === 0 ? 'no_https' : 'no_working',
    errorParams: httpsCapable === 0 ? null : [attempted.length],
  };
}

/** Build a free-pick object from a validated candidate + measured latency. */
function makePick(cand, latencyMs, validatedAt = Date.now()) {
  return {
    host: cand.host,
    port: cand.port,
    scheme: cand.protocol,
    country: cand.country || null,
    latencyMs,
    validatedAt,
  };
}

/** Дедуп по protocol:host:port. При дубле: max score, OR httpsCapable, первое непустое country/anonymity. */
export function dedupePool(list) {
  const map = new Map();
  for (const p of list) {
    const key = `${p.protocol}:${p.host}:${p.port}`;
    const existing = map.get(key);
    if (!existing) { map.set(key, { ...p }); continue; }
    existing.score = Math.max(existing.score || 0, p.score || 0);
    existing.httpsCapable = existing.httpsCapable || p.httpsCapable;
    if (!existing.country && p.country) existing.country = p.country;
    if (!existing.anonymity && p.anonymity) existing.anonymity = p.anonymity;
  }
  return [...map.values()];
}
