import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getDownloadsDir, withInteractiveTab } from "../browser-engine.js";

function safeImageFilename(raw: string, ext: string): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!base || base === "." || base === "..") return `veil-shot-${Date.now()}.${ext}`;
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

export function registerScreenshotTool(server: McpServer): void {
  server.tool(
    "screenshot",
    "Capture a visual screenshot (JPEG or PNG) of any URL or open tab in Veil, with full images/CSS enabled, and return it inline as an MCP image.",
    {
      url: z.string().optional().describe("Optional URL to open before taking the screenshot"),
      tab_id: z.string().optional().describe("Optional tab ID to capture"),
      full_page: z.boolean().default(false).describe("Capture the full scrollable page instead of the viewport"),
      format: z.enum(["jpeg", "png"]).default("jpeg").describe("Image format"),
      quality: z.number().int().min(20).max(100).default(80).describe("JPEG quality (20-100, ignored for PNG)"),
      width: z.number().int().min(320).max(2560).default(1366).describe("Viewport width in CSS pixels"),
      height: z.number().int().min(320).max(2560).default(860).describe("Viewport height in CSS pixels"),
      save_filename: z.string().optional().describe("Optional filename to also save inside Veil's downloads folder"),
    },
    async (args) => {
      const captured = await withInteractiveTab(
        { tabId: args.tab_id, url: args.url, disableResourceBlocking: true },
        async (tab) => {
          await tab.page.setViewport({ width: args.width, height: args.height });
          // Wait briefly for images/fonts to paint
          await new Promise((r) => setTimeout(r, 300));
          const shotOpts: Record<string, unknown> = {
            type: args.format,
            fullPage: args.full_page,
            encoding: "base64",
          };
          if (args.format === "jpeg") shotOpts.quality = args.quality;
          const raw = await tab.page.screenshot(shotOpts);
          const base64 = typeof raw === "string" ? raw : Buffer.from(raw).toString("base64");
          const title = await tab.page.title().catch(() => "");
          return {
            tabId: tab.id,
            url: tab.page.url(),
            title,
            base64,
          };
        },
      );

      let savedPath: string | undefined;
      if (args.save_filename) {
        const dir = getDownloadsDir();
        mkdirSync(dir, { recursive: true });
        savedPath = path.join(dir, safeImageFilename(args.save_filename, args.format));
        writeFileSync(savedPath, Buffer.from(captured.base64, "base64"));
      }

      const mimeType = args.format === "png" ? "image/png" : "image/jpeg";
      const approxKb = Math.round((captured.base64.length * 3) / 4 / 1024);

      return {
        content: [
          {
            type: "image" as const,
            data: captured.base64,
            mimeType,
          },
          {
            type: "text" as const,
            text: [
              `Captured ${args.full_page ? "full-page" : `${args.width}x${args.height}`} ${args.format.toUpperCase()} (${approxKb} KB) from ${captured.tabId}.`,
              `URL: ${captured.url}`,
              captured.title ? `Title: ${captured.title}` : "",
              savedPath ? `Saved to: ${savedPath}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      };
    },
  );
}
