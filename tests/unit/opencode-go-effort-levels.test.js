import { describe, it, expect } from "vitest";
import { applyThinking, extractThinking } from "open-sse/translator/concerns/thinkingUnified.js";
import { getFixedEffortLevel } from "open-sse/services/modelEffort.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

// The order chatCore uses: a fixed level (if any) wins over the client's level.
function send(model, body, provider = "opencode-go", format = "openai") {
  const intent = extractThinking(body);
  return applyThinking(format, model, { model, ...body }, provider, intent, getFixedEffortLevel(provider, model));
}

describe("OpenCode Go effort levels", () => {
  it.each([
    ["none", "low"], ["minimal", "low"], ["low", "low"], ["medium", "high"], ["high", "high"], ["xhigh", "max"], ["max", "max"],
  ])("glm-5.3 maps %s to %s", (level, sent) => {
    expect(send("glm-5.3", { reasoning_effort: level }).reasoning_effort).toBe(sent);
  });

  it("glm-5.3 reads the level from a Claude request", () => {
    const body = { thinking: { type: "adaptive" }, output_config: { effort: "low" } };
    expect(send("glm-5.3", body)).toEqual({ model: "glm-5.3", thinking: { type: "enabled" }, reasoning_effort: "low" });
  });

  it.each([{}, { thinking: { type: "adaptive" } }])("glm-5.3 without a level stays max: %j", (body) => {
    expect(send("glm-5.3", body)).toEqual({ model: "glm-5.3", thinking: { type: "enabled" }, reasoning_effort: "max" });
  });

  it.each([
    ["none", "low"], ["minimal", "low"], ["low", "low"], ["medium", "high"], ["high", "high"], ["xhigh", "max"], ["max", "max"],
  ])("glm-5.4 maps %s to %s", (level, sent) => {
    expect(send("glm-5.4", { reasoning_effort: level })).toEqual({ model: "glm-5.4", reasoning_effort: sent });
  });

  it.each([{}, { thinking: { type: "adaptive" } }])("glm-5.4 without a level sends none: %j", (body) => {
    expect(send("glm-5.4", body)).toEqual({ model: "glm-5.4" });
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("minimax-m4 sends %s as asked", (level) => {
    expect(send("minimax-m4", { reasoning_effort: level })).toEqual({ model: "minimax-m4", reasoning_effort: level });
  });

  it("minimax-m4 without a level sends none", () => {
    expect(send("minimax-m4", {})).toEqual({ model: "minimax-m4" });
  });

  // [sent for none, low, medium, high, xhigh, max] on the Chat endpoint.
  it.each([
    ["deepseek-v4.1-flash-fast", ["none", "low", "high", "high", "max", "max"]],
    ["kimi-k3.1-pro", ["low", "low", "high", "high", "max", "max"]],
    ["kimi-k3.2-flash", ["low", "low", "medium", "high", "xhigh", "max"]],
    ["qwen3.8-flash", ["none", "low", "medium", "xhigh", "xhigh", "xhigh"]],
    ["hy4", ["none", "high", "high", "high", "high", "high"]],
  ])("%s sends the maker's levels on chat", (model, sent) => {
    const levels = ["none", "low", "medium", "high", "xhigh", "max"];
    expect(levels.map((level) => send(model, { reasoning_effort: level }))).toEqual(sent.map((reasoning_effort) => ({ model, reasoning_effort })));
    expect(send(model, {})).toEqual({ model });
  });

  it("deepseek-v4.1-flash sends low, high and max", () => {
    const sent = (level) => send("deepseek-v4.1-flash", { reasoning_effort: level });
    expect(sent("none")).toEqual({ model: "deepseek-v4.1-flash", thinking: { type: "disabled" } });
    expect(["low", "medium", "high", "max"].map((l) => sent(l).reasoning_effort)).toEqual(["low", "high", "high", "max"]);
  });

  it("longcat-2.5 is on or off", () => {
    const model = "longcat-2.5";
    expect(send(model, { reasoning_effort: "none" })).toEqual({ model, thinking: { type: "disabled" } });
    for (const level of ["low", "medium", "high", "max"]) {
      expect(send(model, { reasoning_effort: level })).toEqual({ model, thinking: { type: "enabled" }, reasoning_effort: "high" });
    }
    expect(send(model, {})).toEqual({ model });
  });

  it.each([
    ["gpt-6-luna", ["none", "low", "low", "medium", "high", "xhigh", "max"]],
    ["muse-ember-1.1", ["minimal", "minimal", "low", "medium", "high", "xhigh", "max"]],
  ])("%s sends its levels on responses", (model, sent) => {
    const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const out = levels.map((level) => send(model, { reasoning_effort: level }, "opencode-go", "openai-responses"));
    expect(out.map((body) => body.reasoning.effort)).toEqual(sent);
    expect(out.some((body) => "reasoning_effort" in body)).toBe(false);
    expect(send(model, {}, "opencode-go", "openai-responses")).toEqual({ model });
  });

  it.each([
    ["claude-haiku-5-5", ["low", "medium", "high", "xhigh", "max"]],
    ["qwen4-max", ["low", "high", "high", "xhigh", "xhigh"]],
    ["qwen3.8-flash", ["low", "medium", "xhigh", "xhigh", "xhigh"]],
    ["minimax-m4", ["low", "medium", "high", "xhigh", "max"]],
  ])("%s sends its levels on messages", (model, sent) => {
    const out = ["low", "medium", "high", "xhigh", "max"].map((effort) =>
      send(model, { thinking: { type: "adaptive" }, output_config: { effort } }, "opencode-go", "claude"));
    expect(out.map((body) => body.output_config.effort)).toEqual(sent);
  });

  it("leaves GLM on z.ai itself unchanged", () => {
    expect(getThinkingLevels("glm", "glm-5.3")).toEqual(["thinking"]);
    expect(send("glm-5.3", { reasoning_effort: "low" }, "glm").reasoning_effort).toBe("max");
  });
});
