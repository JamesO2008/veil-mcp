import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  fetchBinaryInBrowser,
  getDownloadsDir,
  withInteractiveTab,
} from "../browser-engine.js";
import { buildCookieHeaderForUrl } from "../session-store.js";
import { validateUrl } from "../url-safety.js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "vendor", "dist", "build", "target", "bin", "obj", "__pycache__", ".vs",
]);

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".toml", ".yaml", ".yml", ".ini", ".cfg", ".xml", ".csv",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cxx", ".cs", ".rs", ".go", ".py", ".js", ".ts",
  ".tsx", ".jsx", ".lua", ".luau", ".sh", ".ps1", ".bat", ".sql", ".html", ".css", ".cmake",
]);

export function sanitizeDownloadFilename(raw: string, fallback = `download-${Date.now()}.bin`): string {
  const base = path.basename(raw.replace(/\\/g, "/")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  if (!base || base === "." || base === "..") return fallback;
  return base.slice(0, 140);
}

export function extractFilenameFromHeaders(disposition: string, finalUrl: string): string {
  const starMatch = disposition.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (starMatch) {
    try {
      return sanitizeDownloadFilename(decodeURIComponent(starMatch[1].replace(/^["']|["']$/g, "")));
    } catch {}
  }
  const plainMatch = disposition.match(/filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i);
  if (plainMatch) {
    return sanitizeDownloadFilename(plainMatch[1] ?? plainMatch[2] ?? plainMatch[3] ?? "");
  }
  try {
    const pathname = new URL(finalUrl).pathname;
    const tail = pathname.split("/").filter(Boolean).pop();
    if (tail && tail.includes(".")) return sanitizeDownloadFilename(decodeURIComponent(tail));
  } catch {}
  return sanitizeDownloadFilename(`download-${Date.now()}.bin`);
}

function isLikelyHtmlWall(contentType: string, disposition: string, url: string, bytes: Uint8Array): boolean {
  if (/attachment/i.test(disposition)) return false;
  if (/\.(?:html?|xhtml)(?:$|[?#])/i.test(url)) return false;
  if (!contentType.toLowerCase().includes("text/html")) return false;
  const head = Buffer.from(bytes.subarray(0, 512)).toString("utf8").toLowerCase();
  return head.includes("<!doctype html") || head.includes("<html") || head.includes("just a moment");
}

async function tryExtractArchive(filePath: string, extractDir: string): Promise<{ extracted: boolean; note: string }> {
  const lower = filePath.toLowerCase();
  mkdirSync(extractDir, { recursive: true });

  const runCmd = (cmd: string[]): { ok: boolean; stderr: string } => {
    try {
      const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
      return { ok: proc.exitCode === 0, stderr: proc.stderr.toString("utf8").trim() };
    } catch (err) {
      return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
    }
  };

  if (lower.endsWith(".zip") || lower.endsWith(".tar") || lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const res = runCmd(["tar", "-xf", filePath, "-C", extractDir]);
    if (res.ok) return { extracted: true, note: `Extracted with tar into ${extractDir}` };
    const seven = runCmd(["7z", "x", "-y", `-o${extractDir}`, filePath]);
    if (seven.ok) return { extracted: true, note: `Extracted with 7z into ${extractDir}` };
    return { extracted: false, note: `Archive extraction failed: ${res.stderr || seven.stderr}` };
  }
  if (lower.endsWith(".7z") || lower.endsWith(".rar")) {
    const seven = runCmd(["7z", "x", "-y", `-o${extractDir}`, filePath]);
    if (seven.ok) return { extracted: true, note: `Extracted with 7z into ${extractDir}` };
    if (lower.endsWith(".rar")) {
      const unrar = runCmd(["unrar", "x", "-o+", filePath, extractDir]);
      if (unrar.ok) return { extracted: true, note: `Extracted with unrar into ${extractDir}` };
    }
    return { extracted: false, note: `Install 7z or unrar to extract ${path.extname(filePath)} archives automatically.` };
  }
  return { extracted: false, note: "" };
}

function listAndPreviewDirectory(rootDir: string, maxFiles = 60, maxPreviewBudget = 12_000): string {
  const files: Array<{ rel: string; full: string; size: number }> = [];

  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || files.length >= maxFiles) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        const size = statSync(full).size;
        files.push({ rel: path.relative(rootDir, full).replace(/\\/g, "/"), full, size });
      }
    }
  };
  walk(rootDir, 0);

  const lines: string[] = [`Extracted files (${files.length}):`];
  for (const f of files) {
    lines.push(`- ${f.rel} (${(f.size / 1024).toFixed(1)} KB)`);
  }

  let budget = maxPreviewBudget;
  for (const f of files) {
    if (budget <= 400) break;
    const ext = path.extname(f.rel).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext) || f.size === 0 || f.size > 128_000) continue;
    try {
      const raw = readFileSync(f.full, "utf8");
      const slice = raw.slice(0, Math.min(2500, budget));
      budget -= slice.length;
      lines.push(`\n### ${f.rel}\n\`\`\`\n${slice}${raw.length > slice.length ? "\n... (truncated)" : ""}\n\`\`\``);
    } catch {}
  }

  return lines.join("\n");
}

async function waitForChromeDownloadFile(
  downloadDir: string,
  beforeFiles: Set<string>,
  timeoutMs = 45_000,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 350));
    const current = readdirSync(downloadDir);
    const inProgress = current.some((f) => f.endsWith(".crdownload") || f.endsWith(".tmp"));
    const added = current.filter(
      (f) => !beforeFiles.has(f) && !f.endsWith(".crdownload") && !f.endsWith(".tmp"),
    );
    if (added.length > 0 && !inProgress) {
      return path.join(downloadDir, added[0]);
    }
  }
  return null;
}

export function registerDownloadTool(server: McpServer): void {
  server.tool(
    "download",
    "Download any file using your saved multi-site logins (YouTube, GitHub, UnknownCheats, etc.) with zero 'Keep / Discard' prompts. Uses direct cookie-backed HTTP -> in-browser fetch (<=25 MB) -> CDP browser download fallback, with optional archive extraction and text preview.",
    {
      url: z.string().min(1).describe("Direct URL of the file or attachment to download"),
      filename: z.string().optional().describe("Optional custom filename to save as"),
      extract: z.boolean().default(true).describe("Automatically extract .zip/.tar.gz/.7z/.rar archives"),
      preview_files: z.boolean().default(true).describe("List and preview text/source files after download or extraction"),
    },
    async (args) => {
      const validated = validateUrl(args.url).toString();
      const downloadDir = getDownloadsDir();
      mkdirSync(downloadDir, { recursive: true });

      let savedPath = "";
      let method = "";
      let finalUrl = validated;
      let sizeBytes = 0;

      // Stage 1: Direct Bun HTTP/2 fetch with saved RFC 6265 cookies (fastest, no browser required)
      const cookieHeader = await buildCookieHeaderForUrl(validated);
      const headers: Record<string, string> = { "User-Agent": DEFAULT_UA };
      if (cookieHeader) headers.Cookie = cookieHeader;

      let needsBrowserFallback = false;
      try {
        const resp = await fetch(validated, { headers, redirect: "follow" });
        finalUrl = resp.url || validated;
        validateUrl(finalUrl);
        if (resp.ok) {
          const contentType = resp.headers.get("content-type") ?? "";
          const disposition = resp.headers.get("content-disposition") ?? "";
          const bytes = new Uint8Array(await resp.arrayBuffer());
          if (isLikelyHtmlWall(contentType, disposition, finalUrl, bytes)) {
            needsBrowserFallback = true;
          } else {
            const name = args.filename
              ? sanitizeDownloadFilename(args.filename)
              : extractFilenameFromHeaders(disposition, finalUrl);
            savedPath = path.join(downloadDir, name);
            writeFileSync(savedPath, bytes);
            sizeBytes = bytes.byteLength;
            method = "tier1-http-direct";
          }
        } else {
          needsBrowserFallback = true;
        }
      } catch {
        needsBrowserFallback = true;
      }

      // Stage 2: Direct authenticated in-browser fetch() (<=25 MB, bypasses Chrome download bar completely)
      if (needsBrowserFallback) {
        const res = await fetchBinaryInBrowser(validated, 25 * 1024 * 1024);
        finalUrl = res.finalUrl || validated;
        if (res.ok && res.bytes && !isLikelyHtmlWall(res.contentType, res.contentDisposition, finalUrl, res.bytes)) {
          const name = args.filename
            ? sanitizeDownloadFilename(args.filename)
            : extractFilenameFromHeaders(res.contentDisposition, finalUrl);
          savedPath = path.join(downloadDir, name);
          writeFileSync(savedPath, res.bytes);
          sizeBytes = res.bytes.byteLength;
          method = "tier2-browser-fetch";
        } else if (res.tooLarge) {
          // Stage 3: Native CDP Browser.setDownloadBehavior download for large files (>25 MB)
          const before = new Set(existsSync(downloadDir) ? readdirSync(downloadDir) : []);
          await withInteractiveTab({}, async (tab) => {
            await tab.page.goto(validated, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
          });
          const landed = await waitForChromeDownloadFile(downloadDir, before, 45_000);
          if (!landed) {
            return {
              content: [{ type: "text" as const, text: `Large download timed out waiting for file in ${downloadDir}.` }],
              isError: true,
            };
          }
          savedPath = landed;
          sizeBytes = statSync(savedPath).size;
          method = "tier3-cdp-download";
        } else {
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  `Download did not return a binary file (HTTP ${res.status}, content-type: ${res.contentType || "unknown"}).`,
                  `Final URL: ${finalUrl}`,
                  "If this site requires login or a human check, call `window` with `action: \"show\"` to sign in once, then retry `download`.",
                ].join("\n"),
              },
            ],
            isError: true,
          };
        }
      }

      const output: string[] = [
        `Downloaded successfully (${method}).`,
        `File: ${savedPath}`,
        `Size: ${(sizeBytes / 1024).toFixed(1)} KB (${sizeBytes} bytes)`,
        `Source: ${finalUrl}`,
      ];

      if (args.extract) {
        const stem = path.basename(savedPath, path.extname(savedPath));
        const extractDir = path.join(downloadDir, `${stem}_extracted`);
        const extRes = await tryExtractArchive(savedPath, extractDir);
        if (extRes.note) output.push(extRes.note);
        if (extRes.extracted && args.preview_files) {
          output.push("", listAndPreviewDirectory(extractDir));
        }
      }

      if (args.preview_files && TEXT_EXTENSIONS.has(path.extname(savedPath).toLowerCase()) && sizeBytes <= 128_000) {
        try {
          const text = readFileSync(savedPath, "utf8");
          const slice = text.slice(0, 6000);
          output.push("", "### File Preview", "```", slice + (text.length > slice.length ? "\n... (truncated)" : ""), "```");
        } catch {}
      }

      return { content: [{ type: "text" as const, text: output.join("\n") }] };
    },
  );
}
