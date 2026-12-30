import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { withInteractiveTab } from "../browser-engine.js";
import { extractPage } from "../extractor.js";
import { getHistoryIndex } from "../history-index.js";
import { validateUrl } from "../url-safety.js";
import { formatExtractedPage } from "./format.js";

const ActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), selector: z.string().min(1) }),
  z.object({ type: z.literal("hover"), selector: z.string().min(1) }),
  z.object({
    type: z.literal("type"),
    selector: z.string().min(1),
    text: z.string(),
    clear: z.boolean().default(false),
    submit: z.boolean().default(false),
  }),
  z.object({ type: z.literal("press"), key: z.string().min(1) }),
  z.object({
    type: z.literal("scroll"),
    direction: z.enum(["down", "up", "top", "bottom"]).default("down"),
    pixels: z.number().int().min(50).max(20_000).default(900),
  }),
  z.object({
    type: z.literal("wait_for"),
    selector: z.string().min(1),
    timeout_ms: z.number().int().min(100).max(30_000).default(8_000),
  }),
  z.object({
    type: z.literal("wait_ms"),
    ms: z.number().int().min(50).max(10_000).default(500),
  }),
  z.object({
    type: z.literal("select"),
    selector: z.string().min(1),
    value: z.string(),
  }),
  z.object({ type: z.literal("go_back") }),
  z.object({ type: z.literal("reload") }),
]);

export function registerInteractTool(server: McpServer): void {
  server.tool(
    "interact",
    "Drive a live browser tab (headless or visible): click buttons, fill forms, scroll feeds, navigate SPAs, and immediately return the updated clean page markdown.",
    {
      tab_id: z.string().optional().describe("Persistent tab ID (e.g. tab_1); omit to reuse the active tab"),
      url: z.string().optional().describe("Optional URL to navigate to before executing actions"),
      actions: z.array(ActionSchema).min(1).max(20).describe("Ordered UI actions to perform on the page"),
      max_chars: z.number().int().min(500).max(100_000).default(15_000).describe("Max extracted markdown length"),
      include_links: z.boolean().default(false).describe("Include extracted links from the resulting page"),
    },
    async (args) => {
      const t0 = performance.now();
      const actionLog: string[] = [];

      const outcome = await withInteractiveTab(
        { tabId: args.tab_id, url: args.url },
        async (tab) => {
          const { page } = tab;

          for (const step of args.actions) {
            switch (step.type) {
              case "click":
                await page.waitForSelector(step.selector, { timeout: 8_000 });
                await page.click(step.selector);
                actionLog.push(`click(${step.selector})`);
                break;
              case "hover":
                await page.waitForSelector(step.selector, { timeout: 8_000 });
                await page.hover(step.selector);
                actionLog.push(`hover(${step.selector})`);
                break;
              case "type":
                await page.waitForSelector(step.selector, { timeout: 8_000 });
                if (step.clear) {
                  await page.evaluate((sel: string) => {
                    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
                    if (el) {
                      el.value = "";
                      el.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                  }, step.selector);
                }
                await page.type(step.selector, step.text, { delay: 15 });
                if (step.submit) await page.keyboard.press("Enter");
                actionLog.push(`type(${step.selector}, ${step.text.length} chars${step.submit ? ", submit" : ""})`);
                break;
              case "press":
                await page.keyboard.press(step.key);
                actionLog.push(`press(${step.key})`);
                break;
              case "scroll":
                await page.evaluate(
                  (dir: string, px: number) => {
                    if (dir === "top") window.scrollTo(0, 0);
                    else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
                    else if (dir === "up") window.scrollBy(0, -px);
                    else window.scrollBy(0, px);
                  },
                  step.direction,
                  step.pixels,
                );
                actionLog.push(`scroll(${step.direction}${step.direction === "down" || step.direction === "up" ? ` ${step.pixels}px` : ""})`);
                break;
              case "wait_for":
                await page.waitForSelector(step.selector, { timeout: step.timeout_ms });
                actionLog.push(`wait_for(${step.selector})`);
                break;
              case "wait_ms":
                await new Promise((r) => setTimeout(r, step.ms));
                actionLog.push(`wait_ms(${step.ms})`);
                break;
              case "select":
                await page.waitForSelector(step.selector, { timeout: 8_000 });
                await page.select(step.selector, step.value);
                actionLog.push(`select(${step.selector}=${step.value})`);
                break;
              case "go_back":
                await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
                actionLog.push("go_back()");
                break;
              case "reload":
                await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
                actionLog.push("reload()");
                break;
            }
          }

          // Small settle for SPA DOM updates after the last action
          await new Promise((r) => setTimeout(r, 250));
          const finalUrl = page.url();
          if (finalUrl.startsWith("http://") || finalUrl.startsWith("https://")) {
            validateUrl(finalUrl);
          }
          const html = await page.content();
          const tExtract = performance.now();
          const extracted = extractPage(html, finalUrl || "https://about.blank/", {
            maxChars: args.max_chars,
            maxLinks: args.include_links ? 80 : 10,
          });
          const extractMs = Number((performance.now() - tExtract).toFixed(3));

          if (!extracted.challengeDetected && extracted.textLength > 0 && finalUrl.startsWith("http")) {
            try {
              getHistoryIndex().recordPage({
                url: finalUrl,
                title: extracted.title || finalUrl,
                description: extracted.description,
                content: extracted.markdown,
                tier: "tier2-interact",
              });
            } catch {}
          }

          return { tabId: tab.id, finalUrl, extracted, extractMs };
        },
      );

      const elapsedMs = Number((performance.now() - t0).toFixed(2));
      const body = formatExtractedPage(
        outcome.extracted,
        {
          url: outcome.finalUrl,
          tabId: outcome.tabId,
          tier: "tier2-interact",
          elapsedMs,
          extractMs: outcome.extractMs,
        },
        { includeLinks: args.include_links },
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Actions executed: ${actionLog.join(" -> ")}\n\n${body}`,
          },
        ],
      };
    },
  );
}
