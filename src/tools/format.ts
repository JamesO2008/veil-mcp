import type { ExtractedPage } from "../extractor.js";
import type { FetchPageResult } from "../fetcher.js";

export interface FormatOptions {
  includeLinks?: boolean;
  includeImages?: boolean;
  includeCode?: boolean;
  includeHeadings?: boolean;
}

export function formatExtractedPage(
  page: ExtractedPage,
  meta: {
    url: string;
    status?: number;
    tier?: string;
    elapsedMs?: number;
    extractMs?: number;
    tabId?: string;
  },
  opts?: FormatOptions,
): string {
  const lines: string[] = [];

  lines.push(`# ${page.title || meta.url}`);
  const metaParts = [`URL: ${meta.url}`];
  if (meta.tabId) metaParts.push(`Tab: ${meta.tabId}`);
  if (meta.status !== undefined) metaParts.push(`HTTP ${meta.status}`);
  if (meta.tier) metaParts.push(`Tier: ${meta.tier}`);
  if (meta.elapsedMs !== undefined) metaParts.push(`${meta.elapsedMs}ms`);
  if (meta.extractMs !== undefined && meta.extractMs > 0) metaParts.push(`parse: ${meta.extractMs}ms`);
  lines.push(metaParts.join(" | "));

  if (page.description) {
    lines.push(`> ${page.description}`);
  }

  if (page.challengeDetected) {
    lines.push(
      "",
      "⚠️ **Human Verification / Anti-Bot Check Detected**",
      "This site presented a CAPTCHA or browser verification page. Veil never bypasses anti-bot checks.",
      `To continue, call \`window\` with \`action: "show"\` and \`url: "${meta.url}"\` so you can complete the check manually in Chrome; Veil will automatically save your session cookies afterward.`,
    );
    return lines.join("\n");
  }

  if (opts?.includeHeadings && page.headings.length > 0) {
    lines.push("", "## Headings");
    for (const h of page.headings.slice(0, 30)) {
      lines.push(`${"  ".repeat(Math.max(0, h.level - 1))}- ${h.text}`);
    }
  }

  lines.push("", page.markdown || "(No visible text extracted)");
  if (page.truncated) {
    lines.push("", `_(Content truncated at ${page.textLength} chars — increase max_chars if needed.)_`);
  }

  if (opts?.includeCode !== false && page.codeBlocks.length > 0) {
    lines.push("", `## Code Blocks (${page.codeBlocks.length})`);
    for (const block of page.codeBlocks.slice(0, 12)) {
      const lang = block.language === "unknown" ? "" : block.language;
      lines.push(`\`\`\`${lang}\n${block.code}\n\`\`\``);
    }
  }

  if (opts?.includeLinks && page.links.length > 0) {
    lines.push("", `## Links (${page.links.length})`);
    for (const link of page.links) {
      lines.push(`- [${link.text}](${link.url})`);
    }
  }

  if (opts?.includeImages && page.images.length > 0) {
    lines.push("", `## Images (${page.images.length})`);
    for (const img of page.images) {
      lines.push(`- ${img.alt ? `${img.alt}: ` : ""}${img.url}`);
    }
  }

  return lines.join("\n");
}

export function formatFetchResult(result: FetchPageResult, opts?: FormatOptions): string {
  return formatExtractedPage(
    result.page,
    {
      url: result.finalUrl,
      status: result.status,
      tier: result.tier,
      elapsedMs: result.elapsedMs,
      extractMs: result.extractMs,
    },
    opts,
  );
}
