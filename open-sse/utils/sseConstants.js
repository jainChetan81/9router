// Shared SSE primitives (no imports → safe for executors + stream.js)
export const SSE_DONE = "data: [DONE]\n\n";

// `no-transform` stops Next's compression middleware from gzipping the stream.
// Gzip flushes every event separately, which costs CPU and wall time per token.
export const SSE_CACHE_CONTROL = "no-cache, no-transform";

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": SSE_CACHE_CONTROL,
  "Connection": "keep-alive"
};

// Variant for web-cookie executors behind nginx (disable proxy buffering)
export const SSE_HEADERS_NO_BUFFER = {
  "Content-Type": "text/event-stream",
  "Cache-Control": SSE_CACHE_CONTROL,
  "X-Accel-Buffering": "no"
};

// Variant for client-facing SSE responses (adds permissive CORS)
export const SSE_HEADERS_CORS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": SSE_CACHE_CONTROL,
  "Connection": "keep-alive",
  "Access-Control-Allow-Origin": "*"
};
