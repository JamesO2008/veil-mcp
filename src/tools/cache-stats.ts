import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getBrowserStatus } from "../browser-engine.js";
import { clearFetchCache, getFetchMetrics } from "../fetcher.js";
import { getHistoryIndex } from "../history-index.js";

export function registerCacheStatsTool(server: McpServer): void {
  server.tool(
    "cache_stats",
    "Inspect Veil's live performance telemetry (Tier-0/1/2 hit counts, native Rust extractor status & latency, browser pool state, SQLite history size) or clear the L1 memory cache.",
    {
      action: z.enum(["stats", "clear"]).default("stats").describe("Show stats or clear in-memory L1 caches"),
    },
    async (args) => {
      if (args.action === "clear") {
        clearFetchCache();
        return {
          content: [{ type: "text" as const, text: "Cleared Veil's in-memory HTML and parsed-page caches." }],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                fetchEngine: getFetchMetrics(),
                browser: getBrowserStatus(),
                historyIndex: getHistoryIndex().stats(),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
