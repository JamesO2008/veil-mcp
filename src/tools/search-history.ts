import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getHistoryIndex } from "../history-index.js";

export function registerSearchHistoryTool(server: McpServer): void {
  server.tool(
    "search_history",
    "Instant offline full-text search (SQLite FTS5 + BM25) over every web page Veil has read, optionally filtered by domain.",
    {
      query: z.string().optional().describe("Search query; omit to return local history index statistics"),
      domain: z.string().optional().describe("Optional domain filter (e.g. 'github.com', 'unknowncheats.me', 'youtube.com')"),
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum number of hits to return"),
    },
    async (args) => {
      const history = getHistoryIndex();
      if (!args.query || !args.query.trim()) {
        const stats = history.stats();
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(stats, null, 2),
            },
          ],
        };
      }

      const t0 = performance.now();
      const hits = history.search(args.query, args.domain, args.limit);
      const ms = Number((performance.now() - t0).toFixed(2));

      if (hits.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No local history matches for "${args.query}"${args.domain ? ` on ${args.domain}` : ""} (${ms}ms).`,
            },
          ],
        };
      }

      const lines = [
        `Found ${hits.length} local history hit(s) in ${ms}ms:`,
        ...hits.map(
          (h, i) =>
            `\n${i + 1}. **${h.title}** (${h.domain})\n   URL: ${h.url}\n   Read: ${h.fetchedAt} (${h.tier})\n   ${h.excerpt.replace(/\s+/g, " ").trim()}`,
        ),
      ];
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    },
  );
}
