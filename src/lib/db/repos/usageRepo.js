import { EventEmitter } from "events";
import { getAdapter, getAdapterSync, onBeforeDbClose } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, setMeta, setMetaSync } from "../helpers/metaStore.js";
import { DAY_MS, fmtIstDay, fmtIstHhmm, istDayKey, istDayKeyOffset, istDayKeyToMs, istMidnightMs } from "../../spend/time.js";
import { bumpCoalesced } from "../../live/bus.js";

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

const PENDING_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const ERROR_HIGHLIGHT_MS = 10 * 1000;
const RING_CAP = 50;
const RECENT_REQUEST_LIMIT = 20;
const IMAGE_GENERATION_ENDPOINT = /^\/(?:api\/)?v1\/images\/generations\/?$/;
const CONN_CACHE_TTL_MS = 30 * 1000;
const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._pendingGroups) global._pendingGroups = new Map();
if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };
if (!global._usageDailyBuffer) global._usageDailyBuffer = { days: new Map(), timer: null };

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const pendingGroups = global._pendingGroups;
const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;

export const statsEmitter = global._statsEmitter;

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
    if (event === "update") bumpCoalesced("usage", undefined, 250);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

function getLocalDateKey(timestamp) {
  return istDayKey(timestamp);
}

const usageDailyBuffer = global._usageDailyBuffer;
const USAGE_DAILY_FLUSH_MS = 2000;

function getEmptyDay() {
  return {
    requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
  };
}

function mergeDay(target, source) {
  for (const key of ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"]) {
    target[key] = (target[key] || 0) + (source[key] || 0);
  }
  for (const group of ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"]) {
    target[group] ||= {};
    for (const [key, value] of Object.entries(source[group] || {})) {
      const current = target[group][key] ||= {};
      for (const metric of ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"]) {
        current[metric] = (current[metric] || 0) + (value[metric] || 0);
      }
      for (const [metaKey, metaValue] of Object.entries(value)) {
        if (!["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"].includes(metaKey)) {
          current[metaKey] = metaValue;
        }
      }
    }
  }
  return target;
}

function queueDailyAggregate(entry) {
  const dateKey = getLocalDateKey(entry.timestamp);
  let day = usageDailyBuffer.days.get(dateKey);
  if (!day) {
    day = getEmptyDay();
    usageDailyBuffer.days.set(dateKey, day);
  }
  aggregateEntryToDay(day, entry);
  scheduleDailyFlush();
}

function scheduleDailyFlush() {
  if (usageDailyBuffer.timer) return;
  usageDailyBuffer.timer = setTimeout(() => {
    usageDailyBuffer.timer = null;
    flushDailyBuffer().catch((err) => console.error("Failed to flush usage daily rollup:", err));
  }, USAGE_DAILY_FLUSH_MS);
  usageDailyBuffer.timer?.unref?.();
}

// Highest usageHistory id folded into usageDaily, stored in _meta inside the
// same transaction as the merged rows. A crash between flushes loses only the
// in-memory buffer; rows past this marker are re-aggregated before the next
// process's first flush or daily read (reconcileUsageDailySync).
const FLUSHED_MAX_ID_KEY = "usageDailyFlushedMaxId";

// Merge one rollup delta into usageDaily and record the history marker. Runs
// inside a transaction, so the marker can never name a row whose rollup was
// not written.
function mergeSnapshotIntoDaily(db, snapshot) {
  const maxRow = db.get(`SELECT MAX(id) AS m FROM usageHistory`);
  const maxId = Number(maxRow?.m) || 0;
  for (const [dateKey, delta] of snapshot) {
    const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
    const day = row ? parseJson(row.data, getEmptyDay()) : getEmptyDay();
    mergeDay(day, delta);
    db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);
  }
  // Move the marker only after a successful reconcile; otherwise it would skip
  // rows a crash left out of usageDaily.
  if (maxId && global._usageDailyReconciled && !global._usageDailyReconcileFailed) setMetaSync(db, FLUSHED_MAX_ID_KEY, maxId);
}

async function flushDailyBuffer() {
  if (usageDailyBuffer.days.size === 0) return;

  // The writes are synchronous (node:sqlite / better-sqlite3), so no in-flight
  // guard is needed: two flushes cannot interleave, and an inner async IIFE
  // here would actually run to completion — including its `finally` — before
  // the assignment stores it, leaving a stale truthy `flushing` behind.
  const snapshot = new Map(usageDailyBuffer.days);
  usageDailyBuffer.days = new Map();
  try {
    const db = getAdapterSync();
    // Before the marker moves: fold what a crash lost (once per process).
    reconcileUsageDailySync(db);
    db.transaction(() => mergeSnapshotIntoDaily(db, snapshot));
  } catch (err) {
    // Roll the failed snapshot back into the buffer so nothing is lost.
    for (const [dateKey, delta] of snapshot) {
      const pending = usageDailyBuffer.days.get(dateKey) || getEmptyDay();
      mergeDay(delta, pending);
      usageDailyBuffer.days.set(dateKey, delta);
    }
    throw err;
  } finally {
    if (usageDailyBuffer.days.size > 0) scheduleDailyFlush();
  }
}

function addToCounter(target, key, values) {
  if (!target[key]) target[key] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
  target[key].requests += values.requests || 1;
  target[key].promptTokens += values.promptTokens || 0;
  target[key].completionTokens += values.completionTokens || 0;
  target[key].cachedTokens += values.cachedTokens || 0;
  target[key].cost += values.cost || 0;
  if (values.meta) Object.assign(target[key], values.meta);
}

function aggregateEntryToDay(day, entry) {
  const promptTokens = entry.tokens?.prompt_tokens || entry.tokens?.input_tokens || 0;
  const completionTokens = entry.tokens?.completion_tokens || entry.tokens?.output_tokens || 0;
  const cachedTokens = entry.tokens?.cached_tokens || entry.tokens?.cache_read_input_tokens || 0;
  const cost = entry.cost || 0;
  const vals = { promptTokens, completionTokens, cachedTokens, cost };

  day.requests = (day.requests || 0) + 1;
  day.promptTokens = (day.promptTokens || 0) + promptTokens;
  day.completionTokens = (day.completionTokens || 0) + completionTokens;
  day.cachedTokens = (day.cachedTokens || 0) + cachedTokens;
  day.cost = (day.cost || 0) + cost;

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};

  if (entry.provider) addToCounter(day.byProvider, entry.provider, vals);

  const modelKey = entry.provider ? `${entry.model}|${entry.provider}` : entry.model;
  addToCounter(day.byModel, modelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, entry.connectionId, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  const apiKeyVal = entry.apiKey && typeof entry.apiKey === "string" ? entry.apiKey : "local-no-key";
  const akModelKey = `${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byApiKey, akModelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  const epKey = `${endpoint}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byEndpoint, epKey, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });
}

function pushToRing(entry) {
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections();
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  recentRing.initialized = true;
  try {
    const db = await getAdapter();
    const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`, [RING_CAP]);
    recentRing.items = rows.reverse().map((r) => ({
      timestamp: r.timestamp, provider: r.provider, model: r.model, connectionId: r.connectionId,
      apiKey: r.apiKey, endpoint: r.endpoint, cost: r.cost, status: r.status,
      tokens: parseJson(r.tokens, {}),
    }));
  } catch {}
}

async function calculateCost(provider, model, tokens) {
  if (!tokens || !provider || !model) return 0;
  try {
    const { getPricingForModel } = await import("./pricingRepo.js");
    const pricing = await getPricingForModel(provider, model);
    if (!pricing) return 0;

    // Delegate the actual math to the single source of truth (avoids the two
    // copies drifting apart — see open-sse/providers/pricing.js for the
    // cache-inclusive prompt_tokens convention this assumes).
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    return calculateCostFromTokens(tokens, pricing);
  } catch (e) {
    console.error("Error calculating cost:", e);
    return 0;
  }
}

function adjustPending(counts, key, delta) {
  const count = (counts[key] || 0) + delta;
  if (count > 0) counts[key] = count;
  else delete counts[key];
}

export function getActiveProviders() {
  const providers = new Set();
  for (const group of pendingGroups.values()) {
    if (group.provider) providers.add(group.provider);
  }
  return [...providers];
}

export function trackPendingRequest(model, provider, connectionId, started, error = false) {
  const key = JSON.stringify([connectionId, model, provider]);
  let group = pendingGroups.get(key);
  if (!started) {
    // Legacy callers pair start/stop by account and model, not by handle.
    const finish = group?.requests.values().next().value;
    finish?.(error);
    return;
  }

  if (!group) {
    group = { provider, requests: new Set() };
    pendingGroups.set(key, group);
  }
  const modelKey = provider ? `${model} (${provider})` : model;
  const updateCounts = (delta) => {
    adjustPending(pendingRequests.byModel, modelKey, delta);
    if (connectionId) {
      const counts = pendingRequests.byAccount[connectionId] ??= {};
      adjustPending(counts, modelKey, delta);
      if (!Object.keys(counts).length) delete pendingRequests.byAccount[connectionId];
    }
    scheduleStatsEvent("pending");
  };

  const finish = (failed = false) => {
    if (!group.requests.delete(finish)) return;
    clearTimeout(timer);
    if (failed && provider) {
      lastErrorProvider.provider = provider.toLowerCase();
      lastErrorProvider.ts = Date.now();
      clearTimeout(lastErrorProvider.timer);
      lastErrorProvider.timer = setTimeout(() => scheduleStatsEvent("pending"), ERROR_HIGHLIGHT_MS);
      lastErrorProvider.timer.unref?.();
    }
    updateCounts(-1);
    if (!group.requests.size) {
      pendingGroups.delete(key);
      statsEmitter.emit("activity");
    }
  };
  const timer = setTimeout(finish, PENDING_IDLE_TIMEOUT_MS);
  timer.unref?.();
  group.requests.add(finish);
  updateCounts(1);
  if (group.requests.size === 1) statsEmitter.emit("activity");
  return {
    finish,
    touch() {
      if (group.requests.has(finish)) timer.refresh?.();
    },
  };
}

export async function getActiveRequests() {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  await ensureRingInitialized();
  const recentRequests = buildRecentRequests(
    [...recentRing.items].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
  );

  const errorProvider = (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "";
  return { activeRequests, recentRequests, errorProvider };
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const { timestamp, model } = row;
    const provider = row.provider || "";
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    // Distinct image requests often have identical or missing token counts.
    if (!IMAGE_GENERATION_ENDPOINT.test(row.endpoint)) {
      if (promptTokens === 0 && completionTokens === 0) continue;
      const minute = timestamp ? timestamp.slice(0, 16) : "";
      const key = `${model}|${provider}|${promptTokens}|${completionTokens}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }

    recent.push({
      timestamp, model, provider, promptTokens, completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    });
    if (recent.length === RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

export async function getSlimUsageStats() {
  const { activeRequests, recentRequests, errorProvider } = await getActiveRequests();
  return { activeRequests, recentRequests, errorProvider, pending: pendingRequests };
}

export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();

    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    const failureStatus = ["error", "aborted"].includes(entry.meta?.status) ? entry.meta.status : null;
    entry.cost = failureStatus ? 0 : await calculateCost(entry.provider, entry.model, entry.tokens);

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;
    const session = typeof entry.meta?.session === "string" ? entry.meta.session : null;

    let inserted = false;

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    // better-sqlite3 is sync → no JS yield mid-transaction → no race in same process.
    db.transaction(() => {
      let existing = null;
      // Failure finalization is single-shot in the request's in-memory usageState.
      // Avoid reading usageHistory by request metadata on the outage hot path.
      // A reqId groups physical calls under one logical request. Each success
      // row with that id represents a distinct upstream call, so timestamp and
      // token equality must not merge fusion panels or the judge.
      // Each image completion is already reported once, even when two finish in the same millisecond.
      if (!failureStatus && !entry.meta?.reqId && !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint)) {
        existing = db.get(
          `SELECT id, endpoint FROM usageHistory
           WHERE timestamp = ?
             AND COALESCE(provider, '') = COALESCE(?, '')
             AND COALESCE(model, '') = COALESCE(?, '')
             AND COALESCE(connectionId, '') = COALESCE(?, '')
             AND COALESCE(apiKey, '') = COALESCE(?, '')
             AND promptTokens = ?
             AND completionTokens = ?
           ORDER BY id DESC LIMIT 1`,
          [
            entry.timestamp, entry.provider || null, entry.model || null,
            entry.connectionId || null, entry.apiKey || null,
            promptTokens, completionTokens,
          ]
        );
      }

      if (existing) {
        if (!existing.endpoint && entry.endpoint) {
          db.run(`UPDATE usageHistory SET endpoint = ? WHERE id = ?`, [entry.endpoint, existing.id]);
        }
        return;
      }

      db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta, session) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null,
          promptTokens, completionTokens, entry.cost || 0, entry.status === "success" ? "ok" : (entry.status || "ok"),
          stringifyJson(tokens), stringifyJson(entry.meta || {}), session,
        ]
      );

      // Remember the first row this process saves. Rows from that id on reach
      // usageDaily through the in-memory buffer, so the startup reconcile must
      // stop before it.
      if (global._usageFirstSavedId == null) {
        global._usageFirstSavedId = Number(db.get(`SELECT last_insert_rowid() AS id`)?.id) || null;
      }

      // Atomic counter increment in same transaction.
      const cur = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + 1;
      db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(next)]);
      inserted = true;
    });

    if (inserted) {
      queueDailyAggregate(entry);
      pushToRing(entry);
      scheduleStatsEvent("update", 250);
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

/**
 * Marks the usage row of a combo's last member as an empty answer. The combo
 * sees the empty 200 only after that member saved its "ok" row, so the row is
 * amended: it gets the full failed-attempt list and `meta.comboEmptyFinal`.
 * The lookup is an exact timestamp match (idx_uh_ts). Telemetry only: never throws.
 */
export async function markComboEmptyFinal({ reqId, timestamp, attempts } = {}) {
  try {
    if (typeof reqId !== "string" || !reqId || typeof timestamp !== "string" || !timestamp) return false;
    const db = await getAdapter();
    db.run(
      `UPDATE usageHistory
       SET meta = json_set(COALESCE(meta, '{}'), '$.comboEmptyFinal', json('true'), '$.comboAttempts', json(?))
       WHERE id = (
         SELECT id FROM usageHistory
         WHERE timestamp = ? AND json_extract(meta, '$.reqId') = ?
         ORDER BY id DESC LIMIT 1
       )`,
      [stringifyJson(Array.isArray(attempts) ? attempts : []), timestamp, reqId]
    );
    return true;
  } catch {
    return false;
  }
}

// Request count per connection since `sinceIso` (drives "most used first" on the quota page).
export async function getRequestCountsByConnection(sinceIso) {
  const db = await getAdapter();
  const rows = db.all(`SELECT connectionId, COUNT(*) AS n FROM usageHistory WHERE timestamp >= ? AND connectionId IS NOT NULL GROUP BY connectionId`, [sinceIso]);
  return Object.fromEntries(rows.map((r) => [r.connectionId, Number(r.n) || 0]));
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens FROM usageHistory ${where} ORDER BY id ASC`, params);

  return rows.map((r) => ({
    timestamp: r.timestamp, provider: r.provider, model: r.model,
    connectionId: r.connectionId, apiKeyMasked: maskApiKey(r.apiKey), endpoint: r.endpoint,
    cost: r.cost, status: r.status, tokens: parseJson(r.tokens, {}),
  }));
}

function mergeUnflushedDailyRows(rows, maxDays) {
  if (usageDailyBuffer.days.size === 0) return rows;

  const rowMap = new Map();
  for (const r of rows) {
    rowMap.set(r.dateKey, r);
  }

  const cutoffKey = maxDays != null ? istDayKeyOffset(maxDays - 1) : null;

  for (const [dateKey, delta] of usageDailyBuffer.days.entries()) {
    if (cutoffKey && dateKey < cutoffKey) continue;
    if (rowMap.has(dateKey)) {
      const r = rowMap.get(dateKey);
      const parsed = parseJson(r.data, getEmptyDay());
      mergeDay(parsed, delta);
      r.data = stringifyJson(parsed);
    } else {
      const day = getEmptyDay();
      mergeDay(day, delta);
      const newRow = { dateKey, data: stringifyJson(day) };
      rows.push(newRow);
      rowMap.set(dateKey, newRow);
    }
  }

  rows.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  return rows;
}

function loadDaysInRange(adapter, maxDays) {
  // The first daily read of a process must see rows a crash lost.
  reconcileUsageDailySync(adapter);
  let rows;
  if (maxDays == null) {
    rows = adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`);
  } else {
    const cutoffKey = istDayKeyOffset(maxDays - 1);
    rows = adapter.all(`SELECT dateKey, data FROM usageDaily WHERE dateKey >= ? ORDER BY dateKey ASC`, [cutoffKey]);
  }
  return mergeUnflushedDailyRows(rows, maxDays);
}

export { flushDailyBuffer as flushUsageDaily };
export function globalFlushBuffer() {
  return usageDailyBuffer.days;
}
export function runShutdownFlush() {
  _shutdownUsageFlush();
}

const _shutdownUsageFlush = () => {
  try {
    if (usageDailyBuffer.timer) {
      clearTimeout(usageDailyBuffer.timer);
      usageDailyBuffer.timer = null;
    }
    if (usageDailyBuffer.days.size > 0) {
      const db = getAdapterSync();
      reconcileUsageDailySync(db);
      db.transaction(() => mergeSnapshotIntoDaily(db, usageDailyBuffer.days));
      usageDailyBuffer.days.clear();
    }
  } catch {}
};

// Runs before the adapter closes the database on SIGINT/SIGTERM/beforeExit,
// and on "exit". The adapters own those signals; a listener of our own would
// run after the close whenever the adapter loaded first.
onBeforeDbClose("usageDaily", _shutdownUsageFlush);

// Crash recovery: a SIGKILL/OOM loses only the unflushed in-memory buffer.
// usageHistory rows past the last flush marker are re-aggregated into
// usageDaily with the same aggregation code path, so daily totals stay
// exact.
//
// Runs once per process and is fully synchronous. It is called lazily before
// the first flush and before the first usageDaily read (and from bootstrap),
// so it always runs before a flush of this process can move the marker past
// the lost rows.
const RECONCILE_MAX_ATTEMPTS = 5;

// Runs the tail reconcile once per process. A failure is retried on the next
// call, and until it succeeds no flush moves the marker, so a later start can
// still fold the lost rows (the per-day guard skips days already counted).
function reconcileUsageDailySync(db) {
  if (global._usageDailyReconciled) return;
  try {
    reconcileTailSync(db);
    global._usageDailyReconciled = true;
    global._usageDailyReconcileFailed = false;
  } catch (err) {
    global._usageDailyReconcileFailed = true;
    global._usageDailyReconcileAttempts = (global._usageDailyReconcileAttempts || 0) + 1;
    // Stop retrying after a few attempts; the marker stays frozen for this process.
    if (global._usageDailyReconcileAttempts >= RECONCILE_MAX_ATTEMPTS) global._usageDailyReconciled = true;
    console.error("[usageRepo] usageDaily reconcile failed:", err?.message || err);
  }
}

function reconcileTailSync(db) {
  {
    const markerRow = db.get(`SELECT value FROM _meta WHERE key = ?`, [FLUSHED_MAX_ID_KEY]);
    const maxId = Number(db.get(`SELECT MAX(id) AS m FROM usageHistory`)?.m) || 0;
    // Rows this process saved are in the buffer already; stop before them.
    const firstSaved = Number(global._usageFirstSavedId) || 0;
    const upper = firstSaved ? firstSaved - 1 : maxId;
    if (!markerRow) {
      // No marker yet: this is the first start with the buffered rollup.
      // Earlier builds wrote usageDaily on every save, so the table is already
      // complete. Folding history in now would count every row twice.
      if (upper > 0) db.transaction(() => setMetaSync(db, FLUSHED_MAX_ID_KEY, upper));
      return;
    }
    const marker = Number(markerRow.value) || 0;
    if (upper <= marker) return;
    const rows = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, tokens
       FROM usageHistory WHERE id > ? AND id <= ? ORDER BY id ASC`,
      [marker, upper]
    );
    if (!rows.length) return;
    const days = new Map();
    const tailCount = new Map();
    for (const r of rows) {
      const dateKey = getLocalDateKey(r.timestamp);
      let day = days.get(dateKey);
      if (!day) days.set(dateKey, day = getEmptyDay());
      tailCount.set(dateKey, (tailCount.get(dateKey) || 0) + 1);
      aggregateEntryToDay(day, {
        timestamp: r.timestamp, provider: r.provider, model: r.model,
        connectionId: r.connectionId, apiKey: r.apiKey, endpoint: r.endpoint,
        cost: r.cost, tokens: parseJson(r.tokens, {}),
      });
    }
    let folded = 0;
    // The marker moves to `upper` for every outcome, so a skipped day is
    // judged once and never re-examined with a longer tail.
    db.transaction(() => {
      for (const [dateKey, delta] of days) {
        const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
        const day = row ? parseJson(row.data, getEmptyDay()) : getEmptyDay();
        // Per-day guard. A build without the marker (a rollback) writes
        // usageDaily on every save and leaves the marker behind, so the tail
        // may be counted already. Fold a day only when exactly the tail is
        // missing from it; an undercount is the safe failure.
        const have = Number(day.requests) || 0;
        const tail = tailCount.get(dateKey);
        const history = countHistoryForDay(db, dateKey, upper);
        if (have >= history) continue;
        if (have + tail !== history) {
          console.warn(`[usageRepo] usageDaily ${dateKey} has ${have} requests, history has ${history}, tail is ${tail}; not folding (totals for that day may be low)`);
          continue;
        }
        mergeDay(day, delta);
        db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);
        folded += tail;
      }
      setMetaSync(db, FLUSHED_MAX_ID_KEY, upper);
    });
    console.log(`[usageRepo] reconciled ${folded} of ${rows.length} usageHistory rows into usageDaily after restart (marker ${marker})`);
  }
}

// usageHistory rows of one IST day with id <= upper, counted with the rollup's
// own day-key function. The SQL window is a day wider on each side, so the
// timestamp's exact text format does not decide which day a row belongs to.
function countHistoryForDay(db, dateKey, upper) {
  const start = istDayKeyToMs(dateKey);
  const rows = db.all(
    `SELECT timestamp FROM usageHistory WHERE id <= ? AND timestamp >= ? AND timestamp < ?`,
    [upper, new Date(start - DAY_MS).toISOString(), new Date(start + 2 * DAY_MS).toISOString()]
  );
  let n = 0;
  for (const r of rows) if (getLocalDateKey(r.timestamp) === dateKey) n++;
  return n;
}

export async function reconcileUsageDaily() {
  reconcileUsageDailySync(await getAdapter());
}

// Match the dashboard's local calendar days, except for the rolling 24h window.
function usageStart(period) {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
  const days = { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period];
  // Calendar days follow IST, like the daily totals. IST has no clock changes.
  return new Date(istMidnightMs(Date.now()) - (days - 1) * PERIOD_MS["24h"]).toISOString();
}

export async function getKeyUsage(period = "7d", keyId = null) {
  const db = await getAdapter();
  // Keep the time predicate in the join so inactive keys still have a row.
  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
            COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
            COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
            COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
     FROM apiKeys k
     LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
     ${keyId !== null ? "WHERE k.id = ?" : ""}
     GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
    keyId !== null ? [usageStart(period), keyId] : [usageStart(period)]
  );
}

// Usage page views: each table view needs one large map. Other large maps are not built.
const LARGE_MAP_BY_VIEW = { model: null, account: "byAccount", apiKey: "byApiKey", endpoint: "byEndpoint" };
const LARGE_MAPS = ["byAccount", "byApiKey", "byEndpoint"];

// new Date().toISOString() stamps sort as strings; other formats fall back to
// Date parsing so the newer timestamp is always picked.
function isLaterTimestamp(ts, other) {
  if (ts && other && ts.length === 24 && other.length === 24 && ts.charCodeAt(23) === 90 && other.charCodeAt(23) === 90) {
    return ts > other;
  }
  return new Date(ts) > new Date(other);
}

export async function getUsageStats(period = "all", keyId = null, view = null) {
  const db = await getAdapter();
  // view null (or unknown) keeps every map.
  const viewMap = Object.hasOwn(LARGE_MAP_BY_VIEW, view) ? LARGE_MAP_BY_VIEW[view] : undefined;
  const wants = (name) => viewMap === undefined || viewMap === name;

  const [{ getProviderConnections }, { getApiKeys }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./apiKeysRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections(); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  let nodes = [];
  try {
    nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  let allApiKeys = [];
  try { allApiKeys = await getApiKeys(); } catch (error) {
    if (keyId !== null) throw error;
  }
  const apiKeyMap = {};
  for (const k of allApiKeys) {
    if (k.key) apiKeyMap[k.key.trim()] = { name: k.name, id: k.id, createdAt: k.createdAt };
  }

  const selected = keyId === null ? null : allApiKeys.find((k) => k.id === keyId);
  if (keyId !== null && !selected?.key) return null;
  const keyParams = selected ? [selected.key] : [];
  // Live pending/error state is global and cannot be attributed to one key.
  const pending = selected ? { byAccount: {}, byModel: {} } : pendingRequests;

  // recentRequests from live history (last 100 entries enough for 20 deduped)
  const recentRows = db.all(`SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory
    ${selected ? "WHERE apiKey = ?" : ""} ORDER BY id DESC LIMIT 100`, keyParams);
  const recentRequests = buildRecentRequests(recentRows);

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
    last10Minutes: [],
    pending,
    activeRequests: [],
    recentRequests,
    errorProvider: !selected && (Date.now() - lastErrorProvider.ts < ERROR_HIGHLIGHT_MS) ? lastErrorProvider.provider : "",
  };

  // Active requests
  for (const [connectionId, models] of Object.entries(pending.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ? ${selected ? "AND apiKey = ?" : ""}`,
    [tenMinutesAgo.toISOString(), now.toISOString(), ...keyParams]
  );
  for (const r of recent10) {
    const tt = new Date(r.timestamp).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  const useDailySummary = !selected && period !== "24h" && period !== "today";
  const periodDays = { "7d": 7, "30d": 30, "60d": 60 };
  const maxDays = useDailySummary ? (periodDays[period] || null) : null;
  const nowMs = Date.now();
  const overlayCutoffMs = Math.max(maxDays ? nowMs - maxDays * 86400000 : 0, nowMs - 2 * 86400000);
  const rawStart = useDailySummary ? null : usageStart(period);
  // Fixed windows move only at IST midnight (or never); rolling windows are
  // checked against the oldest row they included.
  const windowStart = period === "24h" || period === "all" ? "" : (useDailySummary ? usageStart(period) : rawStart);
  const cutoffIso = useDailySummary
    ? new Date(overlayCutoffMs).toISOString()
    : (period === "24h" ? rawStart : null);
  let metaKey = "";
  for (const c of allConnections) metaKey += `${c.id}\x01${c.name || c.email || c.id}\x02`;
  for (const k of allApiKeys) metaKey += `${k.id}\x01${k.key}\x01${k.name || ""}\x02`;
  for (const n of nodes) metaKey += `${n.id}\x01${n.name || ""}\x02`;
  // Reuse the aggregated maps while no usage row and no name changed and the
  // period window still holds the same rows. Keyed per DB adapter.
  if (!global._usageStatsCache) global._usageStatsCache = new WeakMap();
  let cacheMap = global._usageStatsCache.get(db);
  if (!cacheMap) {
    cacheMap = new Map();
    global._usageStatsCache.set(db, cacheMap);
  }
  const readUsageState = () => {
    const row = db.all(`SELECT (SELECT MAX(id) FROM usageHistory) AS maxId, total_changes() AS changes`)[0];
    return `${row?.maxId ?? ""}:${row?.changes ?? ""}`;
  };
  const cloneBucketMap = (map) => {
    const out = {};
    for (const k in map) out[k] = { ...map[k] };
    return out;
  };
  // A view skips the large maps of other views, so each view has its own entry.
  const viewKey = viewMap === undefined ? "" : view;
  const cacheKey = useDailySummary ? `daily|${period}|${viewKey}` : `${period}|${keyId ?? ""}|${viewKey}`;
  const usageState = readUsageState();
  const cached = cacheMap.get(cacheKey);
  // Daily summaries cache only the day blobs. The history overlay changes when
  // rows cross its rolling cutoff, so it runs on every daily call.
  // sql.js reopens the database on export, which resets total_changes():
  // the state token is not a revision there, so that driver never reuses.
  const cachedValid = !!(cached
    && db.driver !== "sql.js"
    && cached.usageState === usageState
    && cached.metaKey === metaKey
    && cached.windowStart === windowStart
    && (useDailySummary || cached.oldestTs == null || cutoffIso == null || !isLaterTimestamp(cutoffIso, cached.oldestTs)));
  if (cachedValid) {
    const core = cached.core;
    stats.totalRequests = core.totalRequests;
    stats.totalPromptTokens = core.totalPromptTokens;
    stats.totalCompletionTokens = core.totalCompletionTokens;
    stats.totalCachedTokens = core.totalCachedTokens;
    stats.totalCost = core.totalCost;
    // Overlay writes lastUsed into buckets, so daily hits work on copies.
    const copy = useDailySummary ? cloneBucketMap : (m) => m;
    stats.byProvider = copy(core.byProvider);
    stats.byModel = copy(core.byModel);
    stats.byAccount = copy(core.byAccount);
    stats.byApiKey = copy(core.byApiKey);
    stats.byEndpoint = copy(core.byEndpoint);
  }
  let oldestTs = null;

  if (!cachedValid && useDailySummary) {
    const dayRows = loadDaysInRange(db, maxDays);

    for (const dr of dayRows) {
      const dateKey = dr.dateKey;
      const day = parseJson(dr.data, {});
      stats.totalPromptTokens += day.promptTokens || 0;
      stats.totalCompletionTokens += day.completionTokens || 0;
      stats.totalCachedTokens += day.cachedTokens || 0;
      stats.totalCost += day.cost || 0;

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
        stats.byProvider[prov].requests += p.requests || 0;
        stats.byProvider[prov].promptTokens += p.promptTokens || 0;
        stats.byProvider[prov].completionTokens += p.completionTokens || 0;
        stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
        stats.byProvider[prov].cost += p.cost || 0;
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        if (dateKey > (stats.byModel[statsKey].lastUsed || "")) stats.byModel[statsKey].lastUsed = dateKey;
      }

      for (const [connId, a] of Object.entries(wants("byAccount") ? day.byAccount || {} : {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        if (dateKey > (stats.byAccount[accountKey].lastUsed || "")) stats.byAccount[accountKey].lastUsed = dateKey;
      }

      for (const [akKey, ak] of Object.entries(wants("byApiKey") ? day.byApiKey || {} : {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || (apiKeyVal ? (apiKeyMasked || apiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
        const apiKeyKey = apiKeyMasked || "local-no-key";
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        if (dateKey > (stats.byApiKey[akKey].lastUsed || "")) stats.byApiKey[akKey].lastUsed = dateKey;
      }

      for (const [epKey, ep] of Object.entries(wants("byEndpoint") ? day.byEndpoint || {} : {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        if (dateKey > (stats.byEndpoint[epKey].lastUsed || "")) stats.byEndpoint[epKey].lastUsed = dateKey;
      }
    }

    stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
    if (cacheMap.size >= 8) cacheMap.delete(cacheMap.keys().next().value);
    // Re-read after loadDaysInRange so a reconcile marker write does not
    // invalidate this entry on the next call.
    cacheMap.set(cacheKey, {
      usageState: readUsageState(), metaKey, windowStart,
      core: {
        totalRequests: stats.totalRequests,
        totalPromptTokens: stats.totalPromptTokens,
        totalCompletionTokens: stats.totalCompletionTokens,
        totalCachedTokens: stats.totalCachedTokens,
        totalCost: stats.totalCost,
        byProvider: cloneBucketMap(stats.byProvider),
        byModel: cloneBucketMap(stats.byModel),
        byAccount: cloneBucketMap(stats.byAccount),
        byApiKey: cloneBucketMap(stats.byApiKey),
        byEndpoint: cloneBucketMap(stats.byEndpoint),
      },
    });
    // A failed usageDaily reconcile must be retried on the next poll.
    if (global._usageDailyReconcileFailed) cacheMap.delete(cacheKey);
  }

  if (useDailySummary) {
    // Overlay precise lastUsed timestamps from history.
    // ponytail: overlay scans only a recent window; entries older than that keep
    // day-level lastUsed from usageDaily. Upgrade to a materialized per-key
    // MAX(timestamp) table if exact old timestamps ever matter.
    const histRows = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint FROM usageHistory WHERE timestamp >= ?`,
      [cutoffIso]
    );
    for (const e of histRows) {
      const ts = e.timestamp;
      const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
      if (stats.byModel[modelKey] && isLaterTimestamp(ts, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = ts;

      if (e.connectionId) {
        const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
        const accountKey = `${e.model} (${e.provider} - ${accountName})`;
        if (stats.byAccount[accountKey] && isLaterTimestamp(ts, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = ts;
      }

      const apiKeyKey = (e.apiKey && typeof e.apiKey === "string")
        ? `${e.apiKey}|${e.model}|${e.provider || "unknown"}`
        : "local-no-key";
      if (stats.byApiKey[apiKeyKey] && isLaterTimestamp(ts, stats.byApiKey[apiKeyKey].lastUsed)) stats.byApiKey[apiKeyKey].lastUsed = ts;

      const endpoint = e.endpoint || "Unknown";
      const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byEndpoint[endpointKey] && isLaterTimestamp(ts, stats.byEndpoint[endpointKey].lastUsed)) stats.byEndpoint[endpointKey].lastUsed = ts;
    }
  } else if (!cachedValid) {
    // Daily totals do not preserve the connection and endpoint for each key.
    const filtered = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, tokens FROM usageHistory WHERE timestamp >= ? ${selected ? "AND apiKey = ?" : ""}`,
      [rawStart, ...keyParams]
    );
    const apiKeyMeta = new Map();

    for (const r of filtered) {
      if (period === "24h" && (!oldestTs || isLaterTimestamp(oldestTs, r.timestamp))) oldestTs = r.timestamp;
      const tokens = parseJson(r.tokens, {}) || {};
      const promptTokens = tokens.prompt_tokens || tokens.input_tokens || r.promptTokens || 0;
      const completionTokens = tokens.completion_tokens || tokens.output_tokens || r.completionTokens || 0;
      const cachedTokens = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
      const entryCost = r.cost || 0;
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;

      stats.totalPromptTokens += promptTokens;
      stats.totalCompletionTokens += completionTokens;
      stats.totalCachedTokens += cachedTokens;
      stats.totalCost += entryCost;

      if (!stats.byProvider[r.provider]) stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
      stats.byProvider[r.provider].requests++;
      stats.byProvider[r.provider].promptTokens += promptTokens;
      stats.byProvider[r.provider].completionTokens += completionTokens;
      stats.byProvider[r.provider].cachedTokens += cachedTokens;
      stats.byProvider[r.provider].cost += entryCost;

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      stats.byModel[modelKey].requests++;
      stats.byModel[modelKey].promptTokens += promptTokens;
      stats.byModel[modelKey].completionTokens += completionTokens;
      stats.byModel[modelKey].cachedTokens += cachedTokens;
      stats.byModel[modelKey].cost += entryCost;
      if (isLaterTimestamp(r.timestamp, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = r.timestamp;

      if (wants("byAccount") && r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.timestamp };
        }
        stats.byAccount[accountKey].requests++;
        stats.byAccount[accountKey].promptTokens += promptTokens;
        stats.byAccount[accountKey].completionTokens += completionTokens;
        stats.byAccount[accountKey].cachedTokens += cachedTokens;
        stats.byAccount[accountKey].cost += entryCost;
        if (isLaterTimestamp(r.timestamp, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = r.timestamp;
      }

      if (wants("byApiKey")) {
        if (r.apiKey && typeof r.apiKey === "string") {
          let meta = apiKeyMeta.get(r.apiKey);
          if (!meta) {
            const apiKeyVal = r.apiKey.trim();
            const keyInfo = apiKeyMap[apiKeyVal];
            const apiKeyMasked = maskApiKey(apiKeyVal);
            meta = { apiKeyMasked, keyName: keyInfo?.name || apiKeyMasked || r.apiKey.slice(0, 8) + "..." };
            apiKeyMeta.set(r.apiKey, meta);
          }
          const { apiKeyMasked, keyName } = meta;
          // Filtered reports use the public ID. Preserve legacy buckets otherwise.
          const akKey = `${selected?.id ?? r.apiKey}|${r.model}|${r.provider || "unknown"}`;
          if (!stats.byApiKey[akKey]) {
            stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey: apiKeyMasked, lastUsed: r.timestamp };
          }
          const ake = stats.byApiKey[akKey];
          ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
          if (isLaterTimestamp(r.timestamp, ake.lastUsed)) ake.lastUsed = r.timestamp;
        } else {
          if (!stats.byApiKey["local-no-key"]) {
            stats.byApiKey["local-no-key"] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.timestamp };
          }
          const ake = stats.byApiKey["local-no-key"];
          ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
          if (isLaterTimestamp(r.timestamp, ake.lastUsed)) ake.lastUsed = r.timestamp;
        }
      }

      if (!wants("byEndpoint")) continue;
      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      const epe = stats.byEndpoint[epKey];
      epe.requests++; epe.promptTokens += promptTokens; epe.completionTokens += completionTokens; epe.cachedTokens += cachedTokens; epe.cost += entryCost;
      if (isLaterTimestamp(r.timestamp, epe.lastUsed)) epe.lastUsed = r.timestamp;
    }
  }

  if (!cachedValid && !useDailySummary) {
    stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
    if (cacheMap.size >= 8) cacheMap.delete(cacheMap.keys().next().value);
    cacheMap.set(cacheKey, {
      usageState, metaKey, windowStart, oldestTs,
      core: {
        totalRequests: stats.totalRequests,
        totalPromptTokens: stats.totalPromptTokens,
        totalCompletionTokens: stats.totalCompletionTokens,
        totalCachedTokens: stats.totalCachedTokens,
        totalCost: stats.totalCost,
        byProvider: stats.byProvider,
        byModel: stats.byModel,
        byAccount: stats.byAccount,
        byApiKey: stats.byApiKey,
        byEndpoint: stats.byEndpoint,
      },
    });
  }
  for (const name of LARGE_MAPS) if (!wants(name)) delete stats[name];
  return stats;
}

export async function getChartData(period = "7d") {
  const db = await getAdapter();
  const now = Date.now();

  if (period === "today") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const startTime = istMidnightMs(now);
    const endTime = startTime + bucketCount * bucketMs;
    const labelFn = (ts) => fmtIstHhmm(ts);
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const rows = db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [new Date(startTime).toISOString()]
    );
    for (const r of rows) {
      const t = new Date(r.timestamp).getTime();
      if (t < startTime || t >= endTime) continue;
      const idx = Math.floor((t - startTime) / bucketMs);
      if (idx >= 0 && idx < bucketCount) {
        buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
        buckets[idx].cost += r.cost || 0;
        buckets[idx].requests += 1;
      }
    }
    return buckets;
  }

  if (period === "24h") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const labelFn = (ts) => fmtIstHhmm(ts);
    const startTime = now - bucketCount * bucketMs;
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const rows = db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [new Date(startTime).toISOString()]
    );
    for (const r of rows) {
      const t = new Date(r.timestamp).getTime();
      if (t < startTime || t > now) continue;
      const idx = Math.min(Math.floor((t - startTime) / bucketMs), bucketCount - 1);
      buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      buckets[idx].cost += r.cost || 0;
      buckets[idx].requests += 1;
    }
    return buckets;
  }

  if (period === "all") {
    const dayRows = loadDaysInRange(db, null);
    if (!dayRows.length) return [];
    const dayMap = {};
    for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

    const earliestMs = istDayKeyToMs(dayRows[0].dateKey);
    const todayMs = istMidnightMs(now);
    const diffDays = Math.max(1, Math.round((todayMs - earliestMs) / DAY_MS) + 1);

    return Array.from({ length: diffDays }, (_, i) => {
      const ms = earliestMs + i * DAY_MS;
      const dateKey = istDayKey(ms);
      const dayData = dayMap[dateKey];
      return {
        label: fmtIstDay(ms),
        tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
        cost: dayData ? (dayData.cost || 0) : 0,
        requests: dayData ? (dayData.requests || 0) : 0,
      };
    });
  }

  const bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
  const todayMs = istMidnightMs(now);

  // Build map of dateKey → day data
  const dayRows = loadDaysInRange(db, bucketCount);
  const dayMap = {};
  for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

  return Array.from({ length: bucketCount }, (_, i) => {
    const ms = todayMs - (bucketCount - 1 - i) * DAY_MS;
    const dateKey = istDayKey(ms);
    const dayData = dayMap[dateKey];
    return {
      label: fmtIstDay(ms),
      tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
      cost: dayData ? (dayData.cost || 0) : 0,
      requests: dayData ? (dayData.requests || 0) : 0,
    };
  });
}

function formatLogDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// No-op: request log is now derived from usageHistory table on read.
export async function appendRequestLog() {}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = db.all(
      `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}
