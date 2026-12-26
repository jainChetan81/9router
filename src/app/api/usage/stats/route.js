import { getUsageStats } from "@/lib/usageDb";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

// Table views of the Usage page. Unknown or missing view returns the full response.
const VIEWS = new Set(["model", "account", "apiKey", "endpoint"]);

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });
    const rawView = new URL(request.url).searchParams.get("view");
    const view = VIEWS.has(rawView) ? rawView : null;

    const result = await getUsageStats(period, keyId, view);
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    return Response.json(result);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
