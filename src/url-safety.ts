// URL safety & SSRF guard for Veil general-purpose browser MCP.
// Allows any public http/https website while blocking dangerous schemes and private/metadata hosts
// unless VEIL_ALLOW_LOCAL=1 is explicitly configured.

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

function isPrivateOrMetadataIp(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "::1" || clean === "::" || clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) {
    return true;
  }
  const v4Match = clean.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4Match) return false;
  const [a, b] = [Number(v4Match[1]), Number(v4Match[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // AWS/GCP/Azure metadata & link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("URL cannot be empty");
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;
  const parsed = new URL(withScheme);
  return parsed.toString();
}

export function validateUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(normalizeUrl(raw));
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Blocked URL scheme "${parsed.protocol}" — only http and https are allowed`);
  }
  const allowLocal = process.env.VEIL_ALLOW_LOCAL === "1";
  const host = parsed.hostname.toLowerCase();
  if (!allowLocal && (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".local") || isPrivateOrMetadataIp(host))) {
    throw new Error(`Blocked private/local host "${host}" (set VEIL_ALLOW_LOCAL=1 to allow local dev servers)`);
  }
  return parsed;
}

export function getRegistrableDomain(hostname: string): string {
  const parts = hostname.toLowerCase().replace(/^\.+|\.+$/g, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  const last2 = parts.slice(-2).join(".");
  if (["co.uk", "com.au", "co.jp", "org.uk", "com.br"].includes(last2) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return last2;
}
