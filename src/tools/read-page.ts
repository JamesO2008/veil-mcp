import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { fetchAndExtract } from "../fetcher.js";
import { formatFetchResult } from "./format.js";

export function registerReadPageTool(server: McpServer): void {
  server.tool(
    "read_page",
    "Read any web page at maximum speed using Veil's 3-tier engine (L1 cache -> cookie-backed HTTP/2 -> pooled headless Chrome) and native Rust HTML-to-Markdown extractor. Automatically uses your saved logins for any site.",
    {
      url: z.string().min(1).describe("URL to read (any public http/https website)"),
      mode: z
        .enum(["auto", "fast", "render"])
        .default("auto")
        .describe("auto: fast HTTP/2 with automatic headless Chrome escalation for SPAs; fast: HTTP only; render: always render JS in Chrome"),
      max_chars: z.number().int().min(500).max(200_000).default(20_000).describe("Maximum markdown text length to return"),
      include_links: z.boolean().default(false).describe("Append extracted links from the page"),
      include_images: z.boolean().default(false).describe("Append extracted image URLs"),
      include_code: z.boolean().default(true).describe("Include detected code blocks"),
      wait_for: z.string().optional().describe("Optional CSS selector to wait for (forces Chrome render)"),
      bypass_cache: z.boolean().default(false).describe("Skip Veil's fresh L1 cache and re-fetch"),
    },
    async (args) => {
      const result = await fetchAndExtract(args.url, {
        mode: args.mode,
        maxChars: args.max_chars,
        maxLinks: args.include_links ? 80 : 10,
        waitFor: args.wait_for,
        bypassCache: args.bypass_cache,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: formatFetchResult(result, {
              includeLinks: args.include_links,
              includeImages: args.include_images,
              includeCode: args.include_code,
            }),
          },
        ],
      };
    },
  );
}
