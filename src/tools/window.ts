import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  closeInteractiveTab,
  getBrowserStatus,
  hideWindow,
  listInteractiveTabs,
  showWindow,
} from "../browser-engine.js";
import { summarizeSessions } from "../session-store.js";

export function registerWindowTool(server: McpServer): void {
  server.tool(
    "window",
    "Control Veil's browser window and tabs: 'show' opens a real visible Chrome tab so you can read, watch, or log into any site (sessions auto-save); 'hide' captures all cookies/storage and returns to silent headless mode; 'tabs' lists open tabs; 'close_tab' closes one; 'status' inspects engine state.",
    {
      action: z.enum(["show", "hide", "tabs", "close_tab", "status"]).describe("Window or tab action to perform"),
      url: z.string().optional().describe("URL to open when action='show'"),
      tab_id: z.string().optional().describe("Tab ID to focus ('show') or close ('close_tab')"),
    },
    async (args) => {
      if (args.action === "show") {
        const res = await showWindow({ url: args.url, tabId: args.tab_id });
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Visible Chrome window active (${res.tabId}).`,
                `URL: ${res.url}`,
                res.title ? `Title: ${res.title}` : "",
                "Any logins, cookies, or site sessions you establish in this window are automatically captured by Veil across sites and restored in headless mode.",
                "When finished, call `window` with `action: \"hide\"` to return to silent headless mode.",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
        };
      }

      if (args.action === "hide") {
        const res = await hideWindow();
        return {
          content: [{ type: "text" as const, text: res.message }],
        };
      }

      if (args.action === "tabs") {
        const tabs = await listInteractiveTabs();
        if (tabs.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No open interactive browser tabs." }],
          };
        }
        const lines = tabs.map((t) => `- ${t.tabId}: ${t.title || "(untitled)"} — ${t.url}`);
        return {
          content: [{ type: "text" as const, text: `Open interactive tabs (${tabs.length}):\n${lines.join("\n")}` }],
        };
      }

      if (args.action === "close_tab") {
        if (!args.tab_id) {
          return {
            content: [{ type: "text" as const, text: "Missing required parameter: tab_id" }],
            isError: true,
          };
        }
        const closed = await closeInteractiveTab(args.tab_id);
        return {
          content: [
            {
              type: "text" as const,
              text: closed ? `Closed tab ${args.tab_id}.` : `Tab ${args.tab_id} was not found.`,
            },
          ],
        };
      }

      // action === "status"
      const [status, sessions, tabs] = await Promise.all([
        Promise.resolve(getBrowserStatus()),
        summarizeSessions(),
        listInteractiveTabs(),
      ]);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                browser: status,
                tabs,
                savedSessions: {
                  totalDomains: sessions.totalDomains,
                  totalCookies: sessions.totalCookies,
                  updatedAt: sessions.updatedAt,
                },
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
