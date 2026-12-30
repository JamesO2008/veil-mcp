import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fetchAndExtractMany } from "../fetcher.js";
import { formatFetchResult } from "./format.js";

export function registerReadManyTool(server: McpServer): void {
  server.tool(
    "read_many",
    "Read up to 25 URLs simultaneously in parallel across Tier-0 cache, concurrent HTTP/2 with saved logins, and pooled headless Chrome tabs, parsed by Veil's native Rust extractor.",
    {
      urls: z.array(z.string().min(1)).min(1).max(25).describe("List of 1 to 25 URLs to read concurrently"),
      mode: z
        .enum(["auto", "fast", "render"])
        .default("auto")
        .describe("auto: fast HTTP/2 + auto SPA render; fast: HTTP only; render: pooled Chrome tabs"),
      max_chars_per_page: z.number().int().min(500).max(50_000).default(6_000).describe("Character cap per page"),
      include_links: z.boolean().default(false).describe("Include extracted links per page"),
      include_code: z.boolean().default(false).describe("Include extracted code blocks per page"),
      concurrency: z.number().int().min(1).max(25).optional().describe("Override max parallel requests"),
      bypass_cache: z.boolean().default(false).describe("Skip Veil's fresh L1 cache"),
    },
    async (args) => {
      const t0 = performance.now();
      const items = await fetchAndExtractMany(args.urls, {
        mode: args.mode,
        maxChars: args.max_chars_per_page,
        maxLinks: args.include_links ? 40 : 5,
        concurrency: args.concurrency,
        bypassCache: args.bypass_cache,
      });
      const wallMs = Number((performance.now() - t0).toFixed(2));

      const succeeded = items.filter((i) => i.ok).length;
      const tierCounts: Record<string, number> = {};
      for (const item of items) {
        if (item.ok && item.result) {
          tierCounts[item.result.tier] = (tierCounts[item.result.tier] ?? 0) + 1;
        }
      }
      const tierSummary = Object.entries(tierCounts)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");

      const sections: string[] = [
        `Batch read complete: ${succeeded}/${items.length} succeeded in ${wallMs}ms (${tierSummary || "none"})`,
      ];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        sections.push(`\n---\n### [${i + 1}/${items.length}] ${item.url}`);
        if (item.ok && item.result) {
          sections.push(
            formatFetchResult(item.result, {
              includeLinks: args.include_links,
              includeCode: args.include_code,
            }),
          );
        } else {
          sections.push(`Error: ${item.error ?? "Unknown error"}`);
        }
      }

      return {
        content: [{ type: "text" as const, text: sections.join("\n") }],
      };
    },
  );
}
