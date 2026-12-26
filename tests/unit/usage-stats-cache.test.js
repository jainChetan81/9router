// getUsageStats reuses its aggregated maps between polls; prove the cached
// result matches the row-by-row aggregation and that any change invalidates it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-stats-cache-"));
process.env.DATA_DIR = tempDir;

let db;
let usageRepo;
let adapter;

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const todayStart = (() => {
  const ist = new Date(now + 5.5 * 3600e3).toISOString().slice(0, 10);
  return Date.parse(`${ist}T00:00:00.000+05:30`);
})();

const rows = [
  // Today (also inside 24h)
  { ts: now - 60e3, provider: "openai", model: "gpt-5.2", cid: "c1", key: "sk-alpha-000001", ep: "/v1/chat/completions", tokens: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 10 }, cost: 0.01 },
  { ts: now - 50e3, provider: "openai", model: "gpt-5.2", cid: "c1", key: "sk-alpha-000001", ep: "/v1/chat/completions", tokens: { prompt_tokens: 40, completion_tokens: 5, cached_tokens: 0 }, cost: 0.004 },
  { ts: now - 40e3, provider: "anthropic", model: "claude-opus-5-6", cid: "c2", key: "sk-beta-000002", ep: "/v1/messages", tokens: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 50 }, cost: 0.02 },
  { ts: now - 1000, provider: "openai", model: "gpt-5.2", cid: "c2", key: null, ep: "/v1/responses", tokens: { prompt_tokens: 7, completion_tokens: 3 }, cost: 0.001 },
  // Inside 24h (yesterday before IST midnight, when today starts after now-24h)
  { ts: Math.min(todayStart - 60e3, now - 2 * 3600e3), provider: "anthropic", model: "claude-sonnet-5-6", cid: "c1", key: "sk-beta-000002", ep: "/v1/messages", tokens: { prompt_tokens: 60, completion_tokens: 15, cached_tokens: 5 }, cost: 0.003 },
  // Inside 7d window, outside 24h
  { ts: now - 3 * 86400e3, provider: "openai", model: "gpt-5.2", cid: "c1", key: "sk-alpha-000001", ep: "/v1/chat/completions", tokens: { prompt_tokens: 11, completion_tokens: 2 }, cost: 0.002 },
  // Outside 7d
  { ts: now - 10 * 86400e3, provider: "openai", model: "gpt-5.2", cid: "c1", key: "sk-alpha-000001", ep: "/v1/chat/completions", tokens: { prompt_tokens: 999, completion_tokens: 1 }, cost: 9 },
];

const connections = [
  { id: "c1", name: "Alpha" },
  { id: "c2", name: "Beta" },
];
const keys = [
  { id: "k1", key: "sk-alpha-000001", name: "Key A" },
  { id: "k2", key: "sk-beta-000002", name: "Key B" },
];

// Original row-by-row aggregation for the raw periods (today/24h).
function reference(period) {
  const start = period === "today" ? iso(todayStart) : iso(now - 86400e3);
  const connMap = Object.fromEntries(connections.map((c) => [c.id, c.name]));
  const keyMap = Object.fromEntries(keys.map((k) => [k.key.trim(), k]));
  const mask = (raw) => { const t = raw.trim(); return t.slice(0, 8) + "***" + t.slice(-4); };
  const out = { totalRequests: 0, totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0, byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {} };
  for (const r of rows) {
    const ts = iso(r.ts);
    if (ts < start) continue;
    const t = r.tokens;
    const pt = t.prompt_tokens || t.input_tokens || 0;
    const ct = t.completion_tokens || t.output_tokens || 0;
    const ca = t.cached_tokens || t.cache_read_input_tokens || 0;
    const add = (map, k, init) => {
      if (!map[k]) map[k] = init;
      const e = map[k];
      e.requests++; e.promptTokens += pt; e.completionTokens += ct; e.cachedTokens += ca; e.cost += r.cost;
      if (new Date(ts) > new Date(e.lastUsed)) e.lastUsed = ts;
    };
    out.totalPromptTokens += pt; out.totalCompletionTokens += ct; out.totalCachedTokens += ca; out.totalCost += r.cost;
    add(out.byProvider, r.provider, { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 });
    add(out.byModel, `${r.model} (${r.provider})`, { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: r.provider, lastUsed: ts });
    if (r.cid) {
      const accountName = connMap[r.cid];
      add(out.byAccount, `${r.model} (${r.provider} - ${accountName})`, { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: r.provider, connectionId: r.cid, accountName, lastUsed: ts });
    }
    if (r.key) {
      const masked = mask(r.key);
      add(out.byApiKey, `${r.key}|${r.model}|${r.provider}`, { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: r.provider, apiKeyMasked: masked, keyName: keyMap[r.key.trim()].name, apiKeyKey: masked, lastUsed: ts });
    } else {
      add(out.byApiKey, "local-no-key", { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: r.provider, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: ts });
    }
    add(out.byEndpoint, `${r.ep}|${r.model}|${r.provider}`, { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint: r.ep, rawModel: r.model, provider: r.provider, lastUsed: ts });
  }
  out.totalRequests = Object.values(out.byProvider).reduce((n, p) => n + p.requests, 0);
  return out;
}

beforeAll(async () => {
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  usageRepo = await import("@/lib/db/repos/usageRepo.js");
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  for (const c of connections) {
    await adapter.run(`INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt) VALUES(?,?,?,?,?,?,?,?,?)`,
      [c.id, "openai", "apikey", c.name, 1, 1, "{}", iso(now), iso(now)]);
  }
  for (const k of keys) {
    await adapter.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES(?,?,?,?,?,?)`,
      [k.id, k.key, k.name, "machine", 1, iso(now)]);
  }
  for (const r of rows) {
    await adapter.run(`INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta, session) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [iso(r.ts), r.provider, r.model, r.cid, r.key, r.ep, r.tokens.prompt_tokens || r.tokens.input_tokens || 0, r.tokens.completion_tokens || r.tokens.output_tokens || 0, r.cost, "ok", JSON.stringify(r.tokens), "{}", null]);
  }
  // Empty rolled-up days: the first daily read folds every history row in.
  await adapter.run(`INSERT INTO _meta(key, value) VALUES('usageDailyFlushedMaxId', '0') ON CONFLICT(key) DO UPDATE SET value = '0'`);
});

afterAll(() => {
  process.env.DATA_DIR = originalDataDir;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("getUsageStats cache", () => {
  it("returns the same raw stats as the row-by-row aggregation", async () => {
    const core = ({ totalRequests, totalPromptTokens, totalCompletionTokens, totalCachedTokens, totalCost, byProvider, byModel, byAccount, byApiKey, byEndpoint }) =>
      ({ totalRequests, totalPromptTokens, totalCompletionTokens, totalCachedTokens, totalCost, byProvider, byModel, byAccount, byApiKey, byEndpoint });
    for (const period of ["today", "24h"]) {
      const got = await usageRepo.getUsageStats(period);
      const want = reference(period);
      expect(core(got)).toEqual(want);
      // Second call comes from the cache and is still identical.
      expect(core(await usageRepo.getUsageStats(period))).toEqual(want);
    }
  });

  it("returns 7d daily-summary stats matching the rows in the window", async () => {
    const stats = await usageRepo.getUsageStats("7d");
    const expected = rows.filter((r) => r.ts >= todayStart - 6 * 86400e3);
    const pt = (r) => r.tokens.prompt_tokens || r.tokens.input_tokens || 0;
    const ct = (r) => r.tokens.completion_tokens || r.tokens.output_tokens || 0;
    const ca = (r) => r.tokens.cached_tokens || r.tokens.cache_read_input_tokens || 0;
    expect(stats.totalRequests).toBe(expected.length);
    expect(stats.totalPromptTokens).toBe(expected.reduce((n, r) => n + pt(r), 0));
    expect(stats.totalCompletionTokens).toBe(expected.reduce((n, r) => n + ct(r), 0));
    expect(stats.totalCachedTokens).toBe(expected.reduce((n, r) => n + ca(r), 0));
    expect(stats.totalCost).toBeCloseTo(expected.reduce((n, r) => n + r.cost, 0), 9);
    expect(Object.keys(stats.byModel).sort()).toEqual(["claude-opus-5-6 (anthropic)", "claude-sonnet-5-6 (anthropic)", "gpt-5.2 (openai)"]);
    expect(stats.byAccount["gpt-5.2 (openai - Alpha)"].requests).toBe(3);
    expect(stats.byApiKey["sk-alpha-000001|gpt-5.2|openai"].requests).toBe(3);
    expect(stats.byEndpoint["/v1/messages|claude-opus-5-6|anthropic"].requests).toBe(1);
    expect(await usageRepo.getUsageStats("7d")).toEqual(stats);
  });

  it("invalidates the cache when a new usage row arrives", async () => {
    const before = await usageRepo.getUsageStats("today");
    const before7d = await usageRepo.getUsageStats("7d");
    await db.saveRequestUsage({
      provider: "openai", model: "gpt-5.2", connectionId: "c1", apiKey: "sk-alpha-000001",
      endpoint: "/v1/chat/completions", tokens: { prompt_tokens: 5, completion_tokens: 2 }, status: "ok",
    });
    const after = await usageRepo.getUsageStats("today");
    expect(after.totalRequests).toBe(before.totalRequests + 1);
    expect(after.totalPromptTokens).toBe(before.totalPromptTokens + 5);
    expect(after.byModel["gpt-5.2 (openai)"].requests).toBe(before.byModel["gpt-5.2 (openai)"].requests + 1);
    const after7d = await usageRepo.getUsageStats("7d");
    expect(after7d.totalRequests).toBe(before7d.totalRequests + 1);
    expect(after7d.totalPromptTokens).toBe(before7d.totalPromptTokens + 5);
  });

  it("invalidates when a connection or key name changes", async () => {
    const before = await usageRepo.getUsageStats("today");
    expect(before.byAccount["gpt-5.2 (openai - Alpha)"]).toBeTruthy();
    await adapter.run(`UPDATE providerConnections SET name = ?, updatedAt = ? WHERE id = ?`, ["Alpha Renamed", iso(Date.now()), "c1"]);
    const after = await usageRepo.getUsageStats("today");
    expect(after.byAccount["gpt-5.2 (openai - Alpha Renamed)"]).toBeTruthy();
    await adapter.run(`UPDATE apiKeys SET name = ? WHERE id = ?`, ["Key A Renamed", "k1"]);
    const afterKey = await usageRepo.getUsageStats("today");
    expect(afterKey.byApiKey["sk-alpha-000001|gpt-5.2|openai"].keyName).toBe("Key A Renamed");
  });
  it("keeps a view's cached result apart from the full result", async () => {
    for (const period of ["today", "7d"]) {
      const full = await usageRepo.getUsageStats(period);
      const model = await usageRepo.getUsageStats(period, null, "model");
      expect(model.byAccount).toBeUndefined();
      expect(model.byModel).toEqual(full.byModel);
      // A cached view result must not leak into a later full or other-view read.
      const fullAgain = await usageRepo.getUsageStats(period);
      expect(fullAgain).toEqual(full);
      const account = await usageRepo.getUsageStats(period, null, "account");
      expect(account.byAccount).toEqual(full.byAccount);
      expect(account.byApiKey).toBeUndefined();
      expect(await usageRepo.getUsageStats(period, null, "model")).toEqual(model);
    }
  });
});
