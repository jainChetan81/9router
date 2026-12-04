import { describe, expect, it } from "vitest";

import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { getFixedEffortLevel } from "../../open-sse/services/modelEffort.js";

// 2026-11-30: openrouter z-ai/glm-5.2 and z-ai/glm-5.3-flash resolve to the
// single z.ai level "thinking", which getFixedEffortLevel pins as the request
// effort. The generic openai branches emitted it literally and OpenRouter
// answered 400 reasoning_effort: Invalid option. It now maps to medium.
const MODELS = ["z-ai/glm-5.2", "z-ai/glm-5.3-flash"];

describe("OpenRouter GLM thinking toggle maps to medium effort", () => {
  it.each(MODELS)("fixed effort pins %s to thinking", (model) => {
    expect(getFixedEffortLevel("openrouter", model)).toBe("thinking");
  });

  it.each(MODELS)("plain request to %s sends reasoning_effort medium", (model) => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking("openai", model, body, "openrouter", undefined, "thinking");
    expect(body.reasoning_effort).toBe("medium");
  });

  it("responses lane nests medium effort instead of thinking", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking("openai-responses", "z-ai/glm-5.3-flash", body, "muse", undefined, "thinking");
    expect(body.reasoning?.effort).toBe("medium");
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("real effort values still pass through untouched", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking("openai", "z-ai/glm-5.3-flash", body, "openrouter", undefined, "high");
    expect(body.reasoning_effort).toBe("high");
  });
});
