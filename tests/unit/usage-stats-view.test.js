import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-view-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDataDir;

const LARGE = ["byAccount", "byApiKey", "byEndpoint"];
let db;
let usageRepo;
let GET;

beforeAll(async () => {
  db = await import("@/lib/db/index.js");
  await db.initDb();
  usageRepo = await import("@/lib/db/repos/usageRepo.js");
  ({ GET } = await import("@/app/api/usage/stats/route"));

  const rows = [
    { connectionId: "conn-a", apiKey: "sk-test-key-one", endpoint: "/v1/chat/completions", model: "gpt-4o", provider: "openai" },
    { connectionId: "conn-b", apiKey: "sk-test-key-two", endpoint: "/v1/messages", model: "claude-x", provider: "anthropic" },
    { connectionId: null, apiKey: null, endpoint: "/v1/chat/completions", model: "gpt-4o", provider: "openai" },
  ];
  for (let i = 0; i < 9; i++) {
    const row = rows[i % rows.length];
    await db.saveRequestUsage({
      ...row,
      timestamp: new Date(Date.now() - i * 1000).toISOString(),
      tokens: { prompt_tokens: 10 + i, completion_tokens: 2 + i },
      status: "ok",
    });
  }
  // Flush the in-memory daily delta so the 7d path reads usageDaily.
  await new Promise((r) => setTimeout(r, 2300));
});

afterAll(() => {
  process.env.DATA_DIR = previousDataDir;
});

// last10Minutes depends on the wall clock minute, so it is compared separately.
function stable(stats) {
  const { last10Minutes, ...rest } = stats;
  return rest;
}

function expectSlim(full, slim, keptLarge) {
  for (const name of LARGE) {
    if (keptLarge === name) expect(slim[name]).toEqual(full[name]);
    else expect(slim).not.toHaveProperty(name);
  }
  const fullKept = { ...stable(full) };
  const slimKept = { ...stable(slim) };
  for (const name of LARGE) {
    delete fullKept[name];
    delete slimKept[name];
  }
  expect(slimKept).toEqual(fullKept);
  expect(slim.byModel).toEqual(full.byModel);
  expect(slim.byProvider).toEqual(full.byProvider);
}

describe.each(["today", "7d"])("getUsageStats view for period %s", (period) => {
  it("no view keeps every map", async () => {
    const full = await usageRepo.getUsageStats(period);
    expect(Object.keys(full.byAccount).length).toBeGreaterThan(0);
    expect(Object.keys(full.byApiKey).length).toBeGreaterThan(0);
    expect(Object.keys(full.byEndpoint).length).toBeGreaterThan(0);
  });

  it.each([
    ["model", null],
    ["account", "byAccount"],
    ["apiKey", "byApiKey"],
    ["endpoint", "byEndpoint"],
  ])("view %s keeps only its own large map", async (view, keptLarge) => {
    const full = await usageRepo.getUsageStats(period);
    const slim = await usageRepo.getUsageStats(period, null, view);
    expectSlim(full, slim, keptLarge);
  });

  it("an unknown view returns the full response", async () => {
    const full = await usageRepo.getUsageStats(period);
    const unknown = await usageRepo.getUsageStats(period, null, "bogus");
    expect(Object.keys(unknown).sort()).toEqual(Object.keys(full).sort());
    for (const name of LARGE) expect(unknown[name]).toEqual(full[name]);
  });
});

describe("GET /api/usage/stats view parameter", () => {
  const get = async (query) => (await GET(new Request(`http://localhost/api/usage/stats?${query}`))).json();

  it("view=account returns byAccount only among the large maps", async () => {
    const body = await get("period=today&view=account");
    expect(body).toHaveProperty("byAccount");
    expect(body).not.toHaveProperty("byApiKey");
    expect(body).not.toHaveProperty("byEndpoint");
  });

  it("an unknown view and no view return the same maps", async () => {
    const bogus = await get("period=today&view=..%2Fetc");
    const none = await get("period=today");
    expect(Object.keys(bogus).sort()).toEqual(Object.keys(none).sort());
    expect(bogus.byAccount).toEqual(none.byAccount);
    expect(bogus.byApiKey).toEqual(none.byApiKey);
    expect(bogus.byEndpoint).toEqual(none.byEndpoint);
  });
});
