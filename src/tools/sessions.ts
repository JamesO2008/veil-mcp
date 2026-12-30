import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { captureLiveSession } from "../browser-engine.js";
import { clearDomainFromSession, summarizeSessions } from "../session-store.js";

export function registerSessionsTool(server: McpServer): void {
  server.tool(
    "sessions",
    "Inspect or manage Veil's automatic persistent multi-site login sessions (list remembered domains and cookie counts, snapshot live Chrome cookies now, or clear a single domain). Never exposes raw cookie values or tokens.",
    {
      action: z.enum(["list", "capture", "clear_domain"]).default("list").describe("Session management action"),
      domain: z.string().optional().describe("Target domain to clear when action='clear_domain' (e.g. 'instagram.com')"),
    },
    async (args) => {
      if (args.action === "capture") {
        const captured = await captureLiveSession();
        const summary = await summarizeSessions();
        return {
          content: [
            {
              type: "text" as const,
              text: `Captured ${captured} cookies from active browser session.\n` + JSON.stringify(summary, null, 2),
            },
          ],
        };
      }

      if (args.action === "clear_domain") {
        if (!args.domain) {
          return {
            content: [{ type: "text" as const, text: "Missing required parameter: domain" }],
            isError: true,
          };
        }
        const removed = await clearDomainFromSession(args.domain);
        return {
          content: [
            {
              type: "text" as const,
              text: `Cleared ${removed} saved cookie(s) and origin storage for ${args.domain}.`,
            },
          ],
        };
      }

      const summary = await summarizeSessions();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
      };
    },
  );
}
