import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { VEIL_DATA_DIR } from "./history-index.js";
import { getRegistrableDomain } from "./url-safety.js";

export function getSessionStatePath(): string {
  return process.env.VEIL_SESSION_PATH ?? path.join(VEIL_DATA_DIR, "session-state.json");
}

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface OriginStorage {
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface VeilSessionState {
  version: 1;
  updatedAt: string;
  cookies: StoredCookie[];
  origins: Record<string, OriginStorage>;
}

const sessionCache = new Map<string, VeilSessionState>();

export function resetSessionCache(): void {
  sessionCache.clear();
}

export async function loadSessionState(filePath = getSessionStatePath()): Promise<VeilSessionState> {
  const cached = sessionCache.get(filePath);
  if (cached) return cached;
  try {
    if (existsSync(filePath)) {
      const parsed = (await Bun.file(filePath).json()) as VeilSessionState;
      if (parsed && Array.isArray(parsed.cookies)) {
        const state: VeilSessionState = {
          version: 1,
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
          cookies: parsed.cookies,
          origins: parsed.origins ?? {},
        };
        sessionCache.set(filePath, state);
        return state;
      }
    }
  } catch (err) {
    console.error("[veil] Failed to read session state (starting fresh):", err);
  }
  const empty: VeilSessionState = { version: 1, updatedAt: new Date().toISOString(), cookies: [], origins: {} };
  sessionCache.set(filePath, empty);
  return empty;
}

export async function saveSessionState(state: VeilSessionState, filePath = getSessionStatePath()): Promise<void> {
  mkdirSync(path.dirname(filePath), { recursive: true });
  state.updatedAt = new Date().toISOString();
  sessionCache.set(filePath, state);
  await Bun.write(filePath, JSON.stringify(state, null, 2));
}

function cookieKey(c: StoredCookie): string {
  return `${c.domain.toLowerCase()}\0${c.path || "/"}\0${c.name}`;
}

export async function mergeSessionSnapshot(
  cookies: StoredCookie[],
  origins: Record<string, OriginStorage>,
  filePath = getSessionStatePath(),
): Promise<VeilSessionState> {
  const current = await loadSessionState(filePath);
  const nowSec = Date.now() / 1000;
  const byKey = new Map<string, StoredCookie>();

  for (const existing of current.cookies) {
    if (typeof existing.expires === "number" && existing.expires > 0 && existing.expires < nowSec) continue;
    byKey.set(cookieKey(existing), existing);
  }
  for (const incoming of cookies) {
    if (!incoming.name || !incoming.domain) continue;
    if (typeof incoming.expires === "number" && incoming.expires > 0 && incoming.expires < nowSec) {
      byKey.delete(cookieKey(incoming));
      continue;
    }
    byKey.set(cookieKey(incoming), incoming);
  }

  const mergedOrigins: Record<string, OriginStorage> = { ...current.origins };
  for (const [origin, storage] of Object.entries(origins)) {
    const prev = mergedOrigins[origin] ?? { localStorage: {}, sessionStorage: {} };
    mergedOrigins[origin] = {
      localStorage: { ...prev.localStorage, ...storage.localStorage },
      sessionStorage: { ...prev.sessionStorage, ...storage.sessionStorage },
    };
  }

  const next: VeilSessionState = {
    version: 1,
    updatedAt: new Date().toISOString(),
    cookies: [...byKey.values()],
    origins: mergedOrigins,
  };
  await saveSessionState(next, filePath);
  return next;
}

export function cookieMatchesUrl(cookie: StoredCookie, url: URL, nowSec = Date.now() / 1000): boolean {
  if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires < nowSec) {
    return false;
  }
  if (cookie.secure && url.protocol !== "https:") return false;

  const host = url.hostname.toLowerCase();
  const cDomain = cookie.domain.toLowerCase();
  const bare = cDomain.startsWith(".") ? cDomain.slice(1) : cDomain;
  // RFC 6265: leading dot (domain cookie) matches bare host and subdomains; host-only matches exact host
  const domainMatch = cDomain.startsWith(".")
    ? host === bare || host.endsWith(`.${bare}`)
    : host === bare;
  if (!domainMatch) return false;

  const cPath = cookie.path || "/";
  if (url.pathname === cPath) return true;
  if (!url.pathname.startsWith(cPath)) return false;
  return cPath.endsWith("/") || url.pathname.charAt(cPath.length) === "/";
}

// Build an RFC 6265 Cookie header from Veil's saved Chrome cookies for Tier-1 fast HTTP/2 fetches.
export async function buildCookieHeaderForUrl(
  targetUrl: string,
  filePath = getSessionStatePath(),
): Promise<string | undefined> {
  const state = await loadSessionState(filePath);
  if (state.cookies.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }
  const nowSec = Date.now() / 1000;
  const matched = state.cookies.filter((c) => cookieMatchesUrl(c, parsed, nowSec));
  if (matched.length === 0) return undefined;
  // Most-specific path first
  matched.sort((a, b) => (b.path?.length ?? 1) - (a.path?.length ?? 1));
  const seen = new Set<string>();
  const pairs: string[] = [];
  for (const c of matched) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    pairs.push(`${c.name}=${c.value}`);
  }
  return pairs.join("; ");
}

export interface DomainSessionSummary {
  domain: string;
  cookieCount: number;
  httpOnlyCookies: number;
  persistentCookies: number;
  hasStorage: boolean;
}

// Safe summary of saved logins/sessions: returns domain counts ONLY (never leaks secret values).
export async function summarizeSessions(filePath = getSessionStatePath()): Promise<{
  updatedAt: string;
  totalCookies: number;
  totalDomains: number;
  domains: DomainSessionSummary[];
}> {
  const state = await loadSessionState(filePath);
  const nowSec = Date.now() / 1000;
  const map = new Map<string, DomainSessionSummary>();

  for (const c of state.cookies) {
    if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) continue;
    const domain = getRegistrableDomain(c.domain.replace(/^\./, ""));
    const entry = map.get(domain) ?? {
      domain,
      cookieCount: 0,
      httpOnlyCookies: 0,
      persistentCookies: 0,
      hasStorage: false,
    };
    entry.cookieCount++;
    if (c.httpOnly) entry.httpOnlyCookies++;
    if (typeof c.expires === "number" && c.expires > 0) entry.persistentCookies++;
    map.set(domain, entry);
  }

  for (const origin of Object.keys(state.origins)) {
    try {
      const domain = getRegistrableDomain(new URL(origin).hostname);
      const entry = map.get(domain) ?? {
        domain,
        cookieCount: 0,
        httpOnlyCookies: 0,
        persistentCookies: 0,
        hasStorage: false,
      };
      const st = state.origins[origin];
      if (Object.keys(st.localStorage).length > 0 || Object.keys(st.sessionStorage).length > 0) {
        entry.hasStorage = true;
      }
      map.set(domain, entry);
    } catch {
      // ignore malformed origin keys
    }
  }

  const domains = [...map.values()].sort((a, b) => b.cookieCount - a.cookieCount);
  return {
    updatedAt: state.updatedAt,
    totalCookies: domains.reduce((sum, d) => sum + d.cookieCount, 0),
    totalDomains: domains.length,
    domains,
  };
}

export async function clearDomainFromSession(
  domain: string,
  filePath = getSessionStatePath(),
): Promise<number> {
  const target = getRegistrableDomain(domain.replace(/^https?:\/\//i, "").split("/")[0]);
  const state = await loadSessionState(filePath);
  const before = state.cookies.length;
  state.cookies = state.cookies.filter(
    (c) => getRegistrableDomain(c.domain.replace(/^\./, "")) !== target,
  );
  for (const origin of Object.keys(state.origins)) {
    try {
      if (getRegistrableDomain(new URL(origin).hostname) === target) {
        delete state.origins[origin];
      }
    } catch {
      // ignore
    }
  }
  await saveSessionState(state, filePath);
  return before - state.cookies.length;
}
