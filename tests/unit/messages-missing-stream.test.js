// The Anthropic API answers with JSON when `stream` is missing. The gateway read a
// missing `stream` as streaming, while Anthropic returned JSON: the client got JSON
// followed by "data: [DONE]", and a combo counted every Claude member as failed.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ combos: {} }));
const core = vi.hoisted(() => vi.fn());

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback", ccFilterNaming: true }),
  getCombos: async () => Object.entries(fx.combos).map(([name, models]) => ({ name, models })),
  getProviderNodes: async () => [],
  getCustomModels: async () => [],
  getComboByName: async (name) => (fx.combos[name] ? { name, models: fx.combos[name] } : null),
  getModelAliases: async () => ({}),
}));
vi.mock("../../src/sse/services/auth.js", () => ({
  getProviderCredentials: async () => ({ connectionId: "conn-1", connectionName: "acc-1" }),
  markAccountUnavailable: async () => ({ shouldFallback: false }),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => false,
}));
vi.mock("../../src/sse/services/model.js", () => ({
  getModelInfo: async (name) => {
    const [provider, model] = String(name).split("/");
    return model ? { provider, model } : { provider: null, model: name };
  },
  getComboModels: async (name) => fx.combos[name] || null,
}));
vi.mock("../../src/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_ctx, models) => models,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: core }));
vi.mock("open-sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: (models) => models,
  withCapacityAdapterStripping: (fn) => fn,
  getActiveAdapterStrategy: () => "fallback",
}));
vi.mock("open-sse/handlers/chatCore/requestDetail.js", () => ({
  saveFailureUsage: vi.fn(async () => true),
  saveUsageStats: vi.fn(async () => true),
}));
vi.mock("../../src/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(),
  checkAndRefreshToken: async (_p, credentials) => credentials,
}));
vi.mock("../../src/sse/services/antigravityQuota.js", () => ({
  handleAntigravityQuotaError: vi.fn(),
  clearAntigravityStrikes: vi.fn(),
}));
vi.mock("../../src/sse/services/systemoneRouter.js", () => ({ resolveSmartChoice: vi.fn() }));
vi.mock("../../src/sse/utils/logger.js", () => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), maskKey: (k) => k, request: vi.fn(),
}));
vi.mock("@/lib/headroom/detect", () => ({ DEFAULT_HEADROOM_URL: "http://localhost" }));
vi.mock("@/lib/pxpipe/loader.js", () => ({ getTransform: vi.fn() }));
vi.mock("@/lib/pxpipe/events.js", () => ({ appendPxpipeEvent: vi.fn() }));

import { handleChat } from "../../src/sse/handlers/chat.js";

const message = { type: "message", role: "assistant", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };

const post = (path, body) => handleChat(new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", "user-agent": "claude-cli/2.1.355 (external, cli)" },
  body: JSON.stringify({ messages: [{ role: "user", content: "hello" }], ...body }),
}));

describe("missing stream on /v1/messages", () => {
  beforeEach(() => {
    delete process.env.PII_GUARD_MODULE;
    fx.combos = { reviewer: ["claude/claude-sonnet-5-6", "claude/claude-haiku-5-5"] };
    core.mockReset().mockImplementation(async () => ({ success: true, response: Response.json(message) }));
  });

  it.each([
    ["a single model", "claude/claude-sonnet-5-6"],
    ["a combo", "reviewer"],
  ])("means stream: false for %s", async (_name, model) => {
    const response = await post("/v1/messages", { model });
    expect(await response.json()).toEqual(message);
    expect(core).toHaveBeenCalledTimes(1);
    expect(core.mock.calls[0][0].body.stream).toBe(false);
    expect(core.mock.calls[0][0].sourceFormatOverride).toBe("claude");
  });

  it.each([true, false])("keeps an explicit stream: %s", async (stream) => {
    await post("/v1/messages", { model: "reviewer", stream });
    expect(core.mock.calls[0][0].body.stream).toBe(stream);
  });

  it("answers a locally handled naming request with JSON", async () => {
    const response = await post("/v1/messages", { model: "reviewer", system: "Reply with isNewTopic and title" });
    expect(core).not.toHaveBeenCalled();
    expect(response.headers.get("content-type")).toContain("application/json");
    expect((await response.json()).type).toBe("message");
  });

  it("leaves /v1/chat/completions as the client sent it", async () => {
    await post("/v1/chat/completions", { model: "reviewer" });
    expect(core.mock.calls[0][0].body.stream).toBeUndefined();
  });
});
