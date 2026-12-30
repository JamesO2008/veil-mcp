import { dlopen, FFIType, ptr, suffix, toArrayBuffer } from "bun:ffi";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ExtractedHeading {
  level: number;
  text: string;
}

export interface ExtractedLink {
  text: string;
  url: string;
}

export interface ExtractedImage {
  alt: string;
  url: string;
}

export interface ExtractedCodeBlock {
  language: string;
  code: string;
}

export interface ExtractedPage {
  title: string;
  description: string;
  canonicalUrl: string;
  markdown: string;
  textLength: number;
  truncated: boolean;
  isLikelySpaShell: boolean;
  challengeDetected: boolean;
  headings: ExtractedHeading[];
  links: ExtractedLink[];
  images: ExtractedImage[];
  codeBlocks: ExtractedCodeBlock[];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIB_FILENAME = process.platform === "win32" ? `veil_parser.${suffix}` : `libveil_parser.${suffix}`;
const CANDIDATE_PATHS = [
  path.join(__dirname, "..", "native", "veil-parser", "target", "release", LIB_FILENAME),
  path.join(__dirname, "..", "dist", LIB_FILENAME),
];

interface NativeSymbols {
  veil_extract_page(
    htmlPtr: ReturnType<typeof ptr>,
    htmlLen: bigint,
    urlPtr: ReturnType<typeof ptr>,
    urlLen: bigint,
    maxChars: number,
    maxLinks: number,
    outLen: ReturnType<typeof ptr>,
  ): ReturnType<typeof ptr> | null;
  veil_free_buf(bufPtr: ReturnType<typeof ptr>, len: bigint): void;
}

let nativeSyms: NativeSymbols | null | undefined;
const decoder = new TextDecoder();
const outLenBuf = new BigUint64Array(1);
const outLenPtr = ptr(outLenBuf);

function getNativeSymbols(): NativeSymbols | null {
  if (process.env.VEIL_NATIVE_PARSER === "0") return null;
  if (nativeSyms !== undefined) return nativeSyms;
  const libPath = CANDIDATE_PATHS.find((p) => existsSync(p));
  if (!libPath) {
    nativeSyms = null;
    return null;
  }
  try {
    const lib = dlopen(libPath, {
      veil_extract_page: {
        args: [FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.ptr,
      },
      veil_free_buf: {
        args: [FFIType.ptr, FFIType.u64],
        returns: FFIType.void,
      },
    });
    nativeSyms = lib.symbols as unknown as NativeSymbols;
  } catch (err) {
    console.error("[veil] Native Rust parser unavailable, using Zero-DOM TS fallback:", err);
    nativeSyms = null;
  }
  return nativeSyms;
}

export function isNativeExtractorActive(): boolean {
  return getNativeSymbols() !== null;
}

// ---------- Zero-DOM TypeScript fallback (exact parity with native Rust extractor) ----------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  copy: "\u00a9", reg: "\u00ae", trade: "\u2122", mdash: "\u2014", ndash: "\u2013",
  hellip: "\u2026", laquo: "\u00ab", raquo: "\u00bb", rsquo: "\u2019", lsquo: "\u2018",
  rdquo: "\u201d", ldquo: "\u201c", bull: "\u2022", middot: "\u00b7",
};

function decodeEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    if (body.charCodeAt(0) === 35) {
      const cp = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp); } catch { return full; }
      }
      return full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function resolveUrlTs(baseUrl: string, href: string): string | null {
  const h = href.trim();
  if (!h || h.startsWith("#") || /^(?:javascript|mailto|tel|data):/i.test(h)) return null;
  try {
    const resolved = new URL(h, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

function detectCodeLangTs(code: string, cls?: string): string {
  if (cls) {
    const l = cls.toLowerCase();
    for (const [needle, lang] of [
      ["typescript", "ts"], ["language-ts", "ts"],
      ["javascript", "js"], ["language-js", "js"],
      ["python", "python"], ["language-py", "python"],
      ["rust", "rust"], ["language-rs", "rust"],
      ["cpp", "cpp"], ["c++", "cpp"],
      ["csharp", "csharp"], ["c#", "csharp"],
      ["lua", "lua"], ["bash", "bash"], ["sh", "bash"],
      ["json", "json"], ["sql", "sql"], ["html", "html"], ["css", "css"],
    ] as const) {
      if (l.includes(needle)) return lang;
    }
  }
  if (code.includes("#include") || code.includes("std::") || code.includes("uintptr_t") || code.includes("constexpr")) return "cpp";
  if (code.includes("fn ") && (code.includes("let mut ") || code.includes("impl ") || code.includes("pub fn"))) return "rust";
  if (code.includes("def ") && (code.includes("import ") || code.includes("self."))) return "python";
  if (code.includes("function ") || (code.includes("const ") && code.includes("=>"))) return "js";
  return "unknown";
}

function extractPageTs(html: string, baseUrl: string, maxChars: number, maxLinks: number): ExtractedPage {
  const challengeDetected = /Just a moment|cf-browser-verification|Checking your browser/i.test(html);
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim() : "";

  const descMatch = html.match(/<meta\b[^>]*(?:name|property)\s*=\s*["'](?:og:)?description["'][^>]*content\s*=\s*["']([^"']*)["']/i)
    ?? html.match(/<meta\b[^>]*content\s*=\s*["']([^"']*)["'][^>]*(?:name|property)\s*=\s*["'](?:og:)?description["']/i);
  const description = descMatch ? decodeEntities(descMatch[1]).replace(/\s+/g, " ").trim() : "";

  const canonMatch = html.match(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*["']([^"']*)["']/i);
  const canonicalUrl = (canonMatch && resolveUrlTs(baseUrl, decodeEntities(canonMatch[1]))) || "";

  const scriptCount = (html.match(/<script\b/gi) ?? []).length;
  const hasSpaRoot = /<(?:ytd-app|shreddit-app)\b|<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt|react-root)["']/i.test(html);
  const hasNoscriptJs = /<noscript\b[^>]*>[\s\S]*?(?:javascript|enable js)[\s\S]*?<\/noscript>/i.test(html);

  // Strip non-content blocks first
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");

  const headings: ExtractedHeading[] = [];
  for (const m of stripped.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (text && headings.length < 60) headings.push({ level: Number(m[1]), text });
  }

  const links: ExtractedLink[] = [];
  const seenLinks = new Set<string>();
  for (const m of stripped.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi)) {
    if (links.length >= maxLinks) break;
    const resolved = resolveUrlTs(baseUrl, decodeEntities(m[1] ?? m[2] ?? ""));
    if (!resolved || seenLinks.has(resolved)) continue;
    seenLinks.add(resolved);
    const text = decodeEntities(m[3].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    links.push({ text: text || resolved, url: resolved });
  }

  const images: ExtractedImage[] = [];
  const seenImages = new Set<string>();
  for (const m of stripped.matchAll(/<img\b([^>]*)>/gi)) {
    if (images.length >= 40) break;
    const attrs = m[1];
    const srcM = attrs.match(/\b(?:src|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!srcM) continue;
    const resolved = resolveUrlTs(baseUrl, decodeEntities(srcM[1] ?? srcM[2] ?? ""));
    if (!resolved || /spacer|clear\.gif|1x1/i.test(resolved) || seenImages.has(resolved)) continue;
    seenImages.add(resolved);
    const altM = attrs.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const alt = altM ? decodeEntities(altM[1] ?? altM[2] ?? "").replace(/\s+/g, " ").trim() : "";
    images.push({ alt, url: resolved });
  }

  const codeBlocks: ExtractedCodeBlock[] = [];
  const seenCode = new Set<string>();
  for (const m of stripped.matchAll(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi)) {
    if (codeBlocks.length >= 30) break;
    const clsM = m[1].match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const code = decodeEntities(
      m[2].replace(/<br\s*\/?>/gi, "\n").replace(/<\/li>/gi, "\n").replace(/<[^>]+>/g, ""),
    ).trim();
    if (code.length >= 10 && !seenCode.has(code)) {
      seenCode.add(code);
      codeBlocks.push({ language: detectCodeLangTs(code, clsM?.[1] ?? clsM?.[2]), code });
    }
  }

  // Convert remaining stripped HTML into clean readable markdown
  let md = stripped
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, "")
    .replace(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
      const t = decodeEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      return t ? `\n\n${"#".repeat(Number(lvl))} ${t}\n\n` : "";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(?:p|div|section|article|tr|li|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  md = decodeEntities(md)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  const truncated = md.length > maxChars;
  const markdown = truncated ? md.slice(0, maxChars) : md;
  const textLength = markdown.length;
  const isLikelySpaShell = !challengeDetected && (
    (textLength < 240 && (hasSpaRoot || hasNoscriptJs || scriptCount >= 5)) ||
    (textLength < 80 && scriptCount >= 2)
  );

  return {
    title,
    description,
    canonicalUrl,
    markdown,
    textLength,
    truncated,
    isLikelySpaShell,
    challengeDetected,
    headings,
    links,
    images,
    codeBlocks,
  };
}

export function extractPage(
  html: string,
  baseUrl: string,
  options?: { maxChars?: number; maxLinks?: number },
): ExtractedPage {
  const maxChars = Math.max(500, Math.min(200_000, options?.maxChars ?? 25_000));
  const maxLinks = Math.max(0, Math.min(200, options?.maxLinks ?? 60));

  const syms = getNativeSymbols();
  if (syms && html.length > 0) {
    const htmlBuf = Buffer.from(html, "utf8");
    const urlBuf = Buffer.from(baseUrl, "utf8");
    const resPtr = syms.veil_extract_page(
      ptr(htmlBuf),
      BigInt(htmlBuf.length),
      ptr(urlBuf),
      BigInt(urlBuf.length),
      maxChars,
      maxLinks,
      outLenPtr,
    );
    if (resPtr) {
      const len = Number(outLenBuf[0]);
      try {
        return JSON.parse(decoder.decode(toArrayBuffer(resPtr, 0, len))) as ExtractedPage;
      } finally {
        syms.veil_free_buf(resPtr, BigInt(len));
      }
    }
  }
  return extractPageTs(html, baseUrl, maxChars, maxLinks);
}
