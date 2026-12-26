import { afterEach, describe, expect, it } from "vitest";
import {
  getCapabilitiesForModel,
  setCatalogSource,
} from "../../open-sse/providers/capabilities.js";

// The pattern scan is memoized; refine() must still run on every call so the
// dynamic sources (synced catalog here) keep applying after the memo is warm.
describe("getCapabilitiesForModel pattern memo", () => {
  afterEach(() => setCatalogSource(null));

  it("returns equal results on repeated calls", () => {
    const first = getCapabilitiesForModel("unknown-provider", "claude-sonnet-4-7-preview");
    const second = getCapabilitiesForModel("unknown-provider", "claude-sonnet-4-7-preview");
    expect(second).toEqual(first);
    expect(first).toMatchObject({ reasoning: true, thinkingFormat: "claude-budget" });
  });

  it("does not share the returned object between calls", () => {
    const first = getCapabilitiesForModel("unknown-provider", "gemini-2.5-flash-preview");
    first.contextWindow = 1;
    first.vision = false;
    const second = getCapabilitiesForModel("unknown-provider", "gemini-2.5-flash-preview");
    expect(second.contextWindow).toBe(1048576);
    expect(second.vision).toBe(true);
  });

  it("applies the catalog limits installed after the memo is warm", () => {
    const before = getCapabilitiesForModel("unknown-provider", "gemini-2.5-flash-preview");
    expect(before.contextWindow).toBe(1048576);

    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) =>
        provider === "unknown-provider" && model === "gemini-2.5-flash-preview"
          ? { contextWindow: 333333, maxOutput: 4444 }
          : null,
    });
    const after = getCapabilitiesForModel("unknown-provider", "gemini-2.5-flash-preview");
    expect(after).toMatchObject({ contextWindow: 333333, maxOutput: 4444 });

    setCatalogSource(null);
    const reverted = getCapabilitiesForModel("unknown-provider", "gemini-2.5-flash-preview");
    expect(reverted.contextWindow).toBe(1048576);
  });

  it("keeps results correct after the memo reaches its size bound", () => {
    for (let i = 0; i < 5000; i++) getCapabilitiesForModel("unknown-provider", `filler-model-${i}`);
    expect(getCapabilitiesForModel("unknown-provider", "claude-opus-4.7")).toMatchObject({
      vision: true,
      thinkingFormat: "claude-adaptive",
    });
    expect(getCapabilitiesForModel("unknown-provider", "filler-model-42")).toMatchObject({
      tools: true,
      reasoning: false,
    });
  });
  it("still matches a model id too long to memoize", () => {
    const long = `claude-opus-4.7-${"x".repeat(600)}`;
    const first = getCapabilitiesForModel("unknown-provider", long);
    expect(first).toMatchObject({ vision: true });
    expect(getCapabilitiesForModel("unknown-provider", long)).toEqual(first);
  });
});
