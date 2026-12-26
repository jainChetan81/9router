// Regression: Next's compression middleware gzips SSE responses unless the
// Cache-Control header carries `no-transform`. Gzip flushes each event, so
// every streamed token paid a zlib flush. All shared SSE header sets must opt out.
import { describe, expect, it } from "vitest";
import {
  SSE_CACHE_CONTROL,
  SSE_HEADERS,
  SSE_HEADERS_CORS,
  SSE_HEADERS_NO_BUFFER,
} from "../../open-sse/utils/sseConstants.js";

describe("shared SSE headers opt out of compression", () => {
  it.each([
    ["SSE_HEADERS", SSE_HEADERS],
    ["SSE_HEADERS_NO_BUFFER", SSE_HEADERS_NO_BUFFER],
    ["SSE_HEADERS_CORS", SSE_HEADERS_CORS],
  ])("%s carries no-transform and keeps no-cache", (_name, headers) => {
    expect(headers["Content-Type"]).toBe("text/event-stream");
    expect(headers["Cache-Control"]).toBe(SSE_CACHE_CONTROL);
    expect(headers["Cache-Control"]).toMatch(/(?:^|,)\s*no-transform\s*(?:,|$)/);
    expect(headers["Cache-Control"]).toMatch(/(?:^|,)\s*no-cache\s*(?:,|$)/);
  });
});
