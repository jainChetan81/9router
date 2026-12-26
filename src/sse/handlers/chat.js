import "open-sse/index.js";
import { randomUUID } from "node:crypto";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getCombos, markComboEmptyFinal } from "@/lib/db/index.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint, FORMATS } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";
import { observeRequest, blockMessage } from "@/lib/piiGuard/observe.js";
import { saveFailureUsage } from "open-sse/handlers/chatCore/requestDetail.js";
import { takeTraceHeaders, recordComboAttempt, comboAttemptsOf } from "open-sse/utils/traceMeta.js";
import { resolveSafeUsageTarget } from "../services/usageTarget.js";
import { register as registerLiveRequest, unregister as unregisterLiveRequest, markFirstToken } from "@/lib/agents/liveRegistry.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

function cleanupLiveAbortListener(liveState) {
  if (liveState?.signal && liveState.onAbort) {
    try {
      liveState.signal.removeEventListener("abort", liveState.onAbort);
    } catch { /* live telemetry must fail open */ }
    liveState.onAbort = null;
  }
}

function finishLiveRequest(clientRawRequest, outcome) {
  const liveState = clientRawRequest?.liveState;
  if (liveState) {
    liveState.closed = true;
    cleanupLiveAbortListener(liveState);
  }
  try {
    unregisterLiveRequest(clientRawRequest?.reqId, outcome);
  } catch { /* live telemetry must fail open */ }
}

function startLiveRequest(clientRawRequest, data) {
  if (!clientRawRequest || clientRawRequest.isFusionPanel) return false;
  const reqId = clientRawRequest.reqId;
  if (!reqId) return false;
  const liveState = clientRawRequest.liveState;
  if (liveState?.closed || liveState?.signal?.aborted) {
    if (liveState) {
      liveState.closed = true;
      cleanupLiveAbortListener(liveState);
    }
    try { unregisterLiveRequest(reqId, "aborted"); } catch { /* live telemetry must fail open */ }
    return false;
  }
  if (liveState?.signal && !liveState.onAbort && typeof liveState.signal.addEventListener === "function") {
    liveState.onAbort = () => {
      finishLiveRequest(clientRawRequest, "aborted");
    };
    try {
      liveState.signal.addEventListener("abort", liveState.onAbort, { once: true });
    } catch {
      liveState.onAbort = null;
    }
    if (liveState.signal.aborted) {
      finishLiveRequest(clientRawRequest, "aborted");
      return false;
    }
  }
  try {
    return registerLiveRequest(reqId, data);
  } catch {
    return false;
  }
}

function isStreamingResponse(response, clientRawRequest) {
  if (!response?.body) return false;
  const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType) return contentType.includes("text/event-stream");
  return clientRawRequest?.body?.stream === true;
}

function createUsageContext(request) {
  let settingsPromise = null;
  let keyValidationPromise = null;
  let apiKey = null;
  try { apiKey = extractApiKey(request); } catch { /* malformed request wrappers still get normal handling */ }

  return {
    apiKey,
    getSettings() {
      settingsPromise ||= getSettings();
      return settingsPromise;
    },
    isApiKeyValid() {
      keyValidationPromise ||= apiKey ? isValidApiKey(apiKey).catch(() => false) : Promise.resolve(false);
      return keyValidationPromise;
    },
  };
}

async function recordFailure({ response = null, clientRawRequest, usageContext, statusCode = null, error = null, errorKind = null, aborted = false }) {
  finishLiveRequest(clientRawRequest, aborted ? "aborted" : "error");
  try {
    const settings = await usageContext.getSettings();
    const validApiKey = await usageContext.isApiKeyValid();
    // A failed key check must never let an unauthenticated caller write usage rows.
    if (settings.requireApiKey && !validApiKey) return response;

    const target = clientRawRequest?.usageTarget || await resolveSafeUsageTarget(clientRawRequest?.body?.model);
    await saveFailureUsage({
      provider: target.provider,
      model: target.model || "invalid",
      connectionId: target.connectionId,
      apiKey: validApiKey ? usageContext.apiKey : null,
      endpoint: clientRawRequest?.endpoint,
      clientRawRequest,
      statusCode: statusCode ?? response?.status ?? null,
      error,
      aborted,
      stream: clientRawRequest?.body?.stream === true,
      errorKind: errorKind || clientRawRequest?.usageState?.failureKind || null,
    });
  } catch { /* usage telemetry must never change the response */ }
  return response;
}

async function withLogicalUsage(responsePromise, clientRawRequest, usageContext) {
  try {
    const response = await responsePromise;
    try {
      if (clientRawRequest) clientRawRequest.usageResponseCommitted = true;
      if (clientRawRequest?.usageState) clientRawRequest.usageState.responseCommitted = true;
      if (Number.isInteger(response?.status) && response.status >= 400) {
        await recordFailure({ response, clientRawRequest, usageContext, statusCode: response.status, aborted: response.status === 499 });
      } else if (isStreamingResponse(response, clientRawRequest)) {
        return wrapLiveTerminal(response, clientRawRequest);
      } else {
        finishLiveRequest(clientRawRequest, "ok");
      }
    } catch { /* usage telemetry must never change the response */ }
    return response;
  } catch (error) {
    try {
      if (clientRawRequest) clientRawRequest.usageResponseCommitted = true;
      if (clientRawRequest?.usageState) clientRawRequest.usageState.responseCommitted = true;
      await recordFailure({
        clientRawRequest,
        usageContext,
        statusCode: Number.isInteger(error?.status) ? error.status : null,
        error,
        aborted: error?.name === "AbortError",
      });
    } catch { /* usage telemetry must never change the response */ }
    throw error;
  }
}

function wrapLiveTerminal(response, clientRawRequest) {
  const reqId = clientRawRequest?.reqId;
  if (!response?.body || !reqId) return response;
  try {
    const reader = response.body.getReader();
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finishLiveRequest(clientRawRequest, "ok");
            controller.close();
          } else controller.enqueue(value);
        } catch (error) {
          finishLiveRequest(clientRawRequest, error?.name === "AbortError" ? "aborted" : "error");
          controller.error(error);
        }
      },
      async cancel(reason) {
        try { await reader.cancel(reason); } finally { finishLiveRequest(clientRawRequest, "aborted"); }
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    finishLiveRequest(clientRawRequest, "error");
    return response;
  }
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  const usageStartedAt = globalThis.performance?.now?.() ?? Date.now();
  const reqId = randomUUID();
  const usageContext = createUsageContext(request);
  if (!clientRawRequest) {
    let endpoint = "";
    try { endpoint = new URL(request.url).pathname; } catch { /* retain empty endpoint */ }
    clientRawRequest = {
      endpoint,
      body: null,
      headers: Object.fromEntries(request.headers.entries()),
    };
  }
  try {
    clientRawRequest.headers ||= Object.fromEntries(request.headers.entries());
    clientRawRequest.reqId = reqId;
    clientRawRequest.usageStartedAt = usageStartedAt;
    clientRawRequest.usageResponseCommitted = false;
    clientRawRequest.validatedApiKey = null;
    clientRawRequest.usageState = { responseCommitted: false, failureRecorded: false, successRecorded: false };
    clientRawRequest.liveState = { closed: false, signal: request?.signal || null, onAbort: null };
    clientRawRequest.comboAttempts = [];
    clientRawRequest.comboMemberNames = new Map();
  } catch { /* telemetry context is best-effort */ }
  // Trace headers label the usage row. Remove them so no provider receives them.
  takeTraceHeaders(clientRawRequest);
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    const response = errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
    return recordFailure({ response, clientRawRequest, usageContext, errorKind: "bad_request" });
  }
  try {
    clientRawRequest.body = body;
  } catch { /* telemetry context is best-effort */ }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    const response = errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid request body");
    return recordFailure({ response, clientRawRequest, usageContext, errorKind: "bad_request" });
  }
  // The Anthropic API answers with JSON when `stream` is missing. State it once here:
  // later code reads a missing value both ways, and the upstream returned JSON that
  // the gateway then ended as SSE. chatCore holds the default of the other endpoints.
  if (body.stream === undefined && request.url && detectFormatByEndpoint(new URL(request.url).pathname, body) === FORMATS.CLAUDE) {
    body.stream = false;
  }
  // Resolved before the scan so PII Guard can link stored prompts to the conversation.
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  clientRawRequest.session = session?.sessionId || null;
  const settings = await usageContext.getSettings();
  const suppliedApiKey = usageContext.apiKey;
  const validApiKey = suppliedApiKey ? await usageContext.isApiKeyValid() : false;
  const apiKey = validApiKey ? suppliedApiKey : null;
  clientRawRequest.validatedApiKey = apiKey;
  let guard;
  if (process.env.PII_GUARD_MODULE) {
    const guardSettings = settings.piiGuard;
    const requested = stripModelContextMarker(body.model).model;
    // Malformed models stay for the normal 400 path below; the combo label is best effort.
    const combo = guardSettings?.mode !== "off" && typeof requested === "string" && requested && await getComboModels(requested).catch(() => null) ? requested : undefined;
    guard = await observeRequest(body, { endpoint: clientRawRequest.endpoint, userAgent: clientRawRequest.headers?.["user-agent"], model: body?.model, sessionId: session?.random ? null : session?.sessionId, combo }, guardSettings);
    if (guard?.blocked) {
      const response = errorResponse(HTTP_STATUS.BAD_REQUEST, blockMessage(guard.blocked, true, guard.stuck));
      return recordFailure({ response, clientRawRequest, usageContext, errorKind: "blocked" });
    }
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const modelInput = typeof body.model === "string" ? body.model.trim() : "";
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(modelInput);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest.headers = headers;
  }

  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      const response = errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
      return recordFailure({ response, clientRawRequest, usageContext, errorKind: "auth" });
    }
    if (!validApiKey) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      const response = errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
      return recordFailure({ response, clientRawRequest, usageContext, errorKind: "auth" });
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    const response = errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
    return recordFailure({ response, clientRawRequest, usageContext, errorKind: "bad_request" });
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  // Claude Code's compact model, when set, is a second target and is checked too.
  const keyAccess = await getKeyAccessContext(request);
  clientRawRequest.keyAccess = keyAccess;
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return recordFailure({ response: keyAccessDenied, clientRawRequest, usageContext, errorKind: "blocked" });

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return recordFailure({ response: compactDenied, clientRawRequest, usageContext, errorKind: "blocked" });
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) {
    return bypassResponse.response || bypassResponse;
  }

  const context = { clientRawRequest, request, apiKey, settings, keyAccess, sessionId, userAgent, piiGuard: guard };

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    clientRawRequest.combo = modelStr;
    clientRawRequest.usageTarget = { provider: null, model: modelStr };
    startLiveRequest(clientRawRequest, {
      session: sessionId,
      combo: modelStr,
      model: modelStr,
      startedAt: usageStartedAt,
    });
    return withLogicalUsage(handleChatCombo(body, modelStr, comboModels, context), clientRawRequest, usageContext);
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const requiredCapabilities = detectRequiredCapabilities(body);
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return withLogicalUsage(handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, context, null, true),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
      rawSession: sessionId,
      keyAccess,
      ua: userAgent,
    }), clientRawRequest, usageContext);
  }

  return withLogicalUsage(
    handleSingleModelChat(body, modelStr, context, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null),
    clientRawRequest,
    usageContext,
  );
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, modelStr, comboModels, context) {
  const { clientRawRequest, settings, keyAccess, sessionId, deferUnsupported, userAgent } = context;
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  const path = new Set(context.path).add(modelStr);
  const members = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!members.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");

  const comboCfg = settings.comboStrategies?.[modelStr] || {};
  const comboStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  // PII Guard labels a request with its outermost combo.
  const child = { ...context, path, comboLookup, deferUnsupported: null, piiCombo: context.piiCombo || modelStr };
  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${modelStr}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          if (!isPanel) return handleSingleModelChat(b, m, next);
          if (!clientRawRequest) return handleSingleModelChat(b, m, { ...next, piiGuard: null }, null, true);
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          return handleSingleModelChat(b, m, {
            ...next,
            piiGuard: null,
            clientRawRequest: { ...clientRawRequest, body: cleanBody, isFusionPanel: true },
          }, null, true);
        },
        log,
        comboName: modelStr,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: modelStr,
          lastResort: true,
          run: (b) => handleChatCombo(b, modelStr, remaining, { ...context, comboLookup, deferUnsupported: null }),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const augmented = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  // The outer key grants original members only; adapter additions still need explicit access.
  const models = await filterAdapterModels(keyAccess, augmented, members);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body, models, comboLookup, capabilityRank, deferUnsupported,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, defer) => handleSingleModelChat(b, m, defer ? { ...child, deferUnsupported: defer } : child, null, true),
      adapterAdded
    ),
    log,
    comboName: modelStr,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    rawSession: sessionId,
    keyAccess,
    ua: userAgent,
    onMemberFailed: (attempt) => noteComboMemberFailed(clientRawRequest, attempt),
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
      : null,
  });
}

// Stores a failed combo member on the request, named as `provider/model` like
// its usage row. The row that finally serves the request carries the list.
// Synchronous on purpose: the next member must not wait for telemetry. The
// name comes from the lookup handleSingleModelChat already did for this member.
function noteComboMemberFailed(clientRawRequest, attempt) {
  try {
    const model = clientRawRequest?.comboMemberNames?.get?.(attempt.model) || attempt.model;
    recordComboAttempt(clientRawRequest, { ...attempt, model });
    if (attempt.final) markEmptyFinalRow(clientRawRequest);
  } catch { /* telemetry must not break a request */ }
}

// The last combo member returned an empty 200 and its "ok" row is already
// saved (or being saved). Amend that row in the background so Insights counts
// the request as not served. Never awaited by the request.
function markEmptyFinalRow(clientRawRequest) {
  const row = clientRawRequest?.lastUsageRow;
  const reqId = clientRawRequest?.reqId;
  if (!row || typeof reqId !== "string") return;
  const attempts = comboAttemptsOf(clientRawRequest);
  Promise.resolve(row.saved)
    .then((saved) => (saved ? markComboEmptyFinal({ reqId, timestamp: row.timestamp, attempts }) : false))
    .catch(() => {});
}

function rememberMemberName(clientRawRequest, modelStr, modelInfo) {
  try {
    if (modelInfo?.provider && modelInfo?.model) clientRawRequest?.comboMemberNames?.set?.(modelStr, `${modelInfo.provider}/${modelInfo.model}`);
  } catch { /* telemetry only */ }
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, context, requestedModel = null, bodyIsolated = false) {
  const { clientRawRequest, request, apiKey, comboLookup, path, piiGuard = null, piiCombo = null } = context;
  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  // Combo and fusion callers already isolate each attempt. Direct requests need
  // their own copy before translators and token savers mutate the body.
  if (!bodyIsolated) body = structuredClone(body);
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], context);
  }
  const modelInfo = await getModelInfo(modelStr);
  rememberMemberName(clientRawRequest, modelStr, modelInfo);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    if (clientRawRequest?.usageState) clientRawRequest.usageState.failureKind = "not_found";
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  if (clientRawRequest) {
    clientRawRequest.usageTarget = await resolveSafeUsageTarget(modelStr, modelInfo);
    if (clientRawRequest.usageState) clientRawRequest.usageState.modelResolved = true;
    startLiveRequest(clientRawRequest, {
      session: clientRawRequest.session,
      combo: clientRawRequest.combo || null,
      model: modelStr,
      provider,
      startedAt: clientRawRequest.usageStartedAt,
    });
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel: requestedModel || model,
    });

    if (clientRawRequest && credentials?.connectionId) {
      clientRawRequest.usageTarget = { ...clientRawRequest.usageTarget, connectionId: credentials.connectionId };
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (excludeConnectionIds.size === 0) await piiGuard?.recordRouting?.({ provider, resolvedModel: `${provider}/${model}`, account: null, ...(piiCombo && { combo: piiCombo }) });
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        if (clientRawRequest?.usageState) clientRawRequest.usageState.failureKind = "auth";
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      accountChanged: excludeConnectionIds.size > 0,
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      modelOverrides: chatSettings.modelOverrides || {},
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onFirstToken: clientRawRequest?.reqId && !clientRawRequest?.isFusionPanel
        ? (now) => {
            try {
              if (!clientRawRequest.liveState?.closed && !clientRawRequest.liveState?.signal?.aborted) {
                markFirstToken(clientRawRequest.reqId, now);
              }
            } catch { /* live telemetry must fail open */ }
          }
        : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    await piiGuard?.recordRouting?.({ provider, resolvedModel: `${provider}/${model}`, account: credentials.connectionName, ...(piiCombo && { combo: piiCombo }) });

    if (result.success) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
