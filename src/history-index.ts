import { Database, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRegistrableDomain } from "./url-safety.js";

export const VEIL_DATA_DIR = process.platform === "win32"
  ? path.join(process.env.LOCALAPPDATA ?? os.homedir(), "veil")
  : path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "veil");

const DEFAULT_HISTORY_PATH = path.join(VEIL_DATA_DIR, "history.sqlite");

export interface HistoryHit {
  url: string;
  domain: string;
  title: string;
  excerpt: string;
  tier: string;
  fetchedAt: string;
}

function ftsTerms(query: string): string {
  return (query.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .slice(0, 12)
    .map((term) => `"${term}"*`)
    .join(" AND ");
}

function toDomainTag(domain: string): string {
  return `dom_${domain.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

export class HistoryIndex {
  private readonly db: Database;
  private readonly qGetPage: Statement;
  private readonly qUpsertPage: Statement;
  private readonly qDeleteFts: Statement;
  private readonly qInsertFts: Statement;
  private readonly qSearchAll: Statement;
  private readonly qSearchDomain: Statement;
  private readonly qStats: Statement;

  constructor(filename = process.env.VEIL_HISTORY_PATH ?? DEFAULT_HISTORY_PATH) {
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new Database(filename, { create: true, strict: true });

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -64000;
      PRAGMA busy_timeout = 5000;
    `);
    if (process.platform !== "win32") {
      this.db.exec("PRAGMA mmap_size = 268435456;");
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL UNIQUE,
        domain TEXT NOT NULL,
        domain_tag TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        content TEXT NOT NULL,
        tier TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pages_domain ON pages(domain);
      CREATE INDEX IF NOT EXISTS pages_fetched ON pages(fetched_at DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
        title,
        description,
        content,
        domain_tag,
        content='pages',
        content_rowid='id'
      );
    `);

    this.qGetPage = this.db.query("SELECT id, title, description, content, domain_tag FROM pages WHERE url = ?");
    this.qUpsertPage = this.db.query(`
      INSERT INTO pages (url, domain, domain_tag, title, description, content, tier, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url) DO UPDATE SET
        domain=excluded.domain, domain_tag=excluded.domain_tag,
        title=excluded.title, description=excluded.description,
        content=excluded.content, tier=excluded.tier, fetched_at=excluded.fetched_at
      RETURNING id
    `);
    this.qDeleteFts = this.db.query(
      "INSERT INTO pages_fts(pages_fts, rowid, title, description, content, domain_tag) VALUES('delete', ?, ?, ?, ?, ?)"
    );
    this.qInsertFts = this.db.query(
      "INSERT INTO pages_fts(rowid, title, description, content, domain_tag) VALUES(?, ?, ?, ?, ?)"
    );

    this.qSearchAll = this.db.query(`
      WITH top_hits AS (
        SELECT rowid AS pid, bm25(pages_fts, 4.0, 2.0, 1.0, 0.0) AS score
        FROM pages_fts
        WHERE pages_fts MATCH ?
        ORDER BY score
        LIMIT ?
      )
      SELECT p.url, p.domain, p.title, substr(p.content, 1, 320) AS excerpt, p.tier, p.fetched_at AS fetchedAt
      FROM top_hits th
      JOIN pages p ON p.id = th.pid
      ORDER BY th.score
    `);

    this.qSearchDomain = this.db.query(`
      WITH top_hits AS (
        SELECT rowid AS pid, bm25(pages_fts, 4.0, 2.0, 1.0, 0.0) AS score
        FROM pages_fts
        WHERE pages_fts MATCH ?
        ORDER BY score
        LIMIT ?
      )
      SELECT p.url, p.domain, p.title, substr(p.content, 1, 320) AS excerpt, p.tier, p.fetched_at AS fetchedAt
      FROM top_hits th
      JOIN pages p ON p.id = th.pid
      WHERE p.domain = ?
      ORDER BY th.score
    `);

    this.qStats = this.db.query(`
      SELECT count(*) AS totalPages, count(DISTINCT domain) AS uniqueDomains, max(fetched_at) AS lastFetchedAt
      FROM pages
    `);
  }

  close(): void {
    for (const s of [
      this.qGetPage, this.qUpsertPage, this.qDeleteFts, this.qInsertFts,
      this.qSearchAll, this.qSearchDomain, this.qStats,
    ]) {
      s.finalize();
    }
    this.db.close();
  }

  recordPage(input: {
    url: string;
    title: string;
    description: string;
    content: string;
    tier: string;
    fetchedAt?: string;
  }): void {
    let hostname: string;
    try {
      hostname = new URL(input.url).hostname;
    } catch {
      return;
    }
    const domain = getRegistrableDomain(hostname);
    const domainTag = toDomainTag(domain);
    const fetchedAt = input.fetchedAt ?? new Date().toISOString();
    const trimmedContent = input.content.slice(0, 60_000);

    this.db.transaction(() => {
      const old = this.qGetPage.get(input.url) as {
        id: number; title: string; description: string; content: string; domain_tag: string;
      } | null;
      const inserted = this.qUpsertPage.get(
        input.url, domain, domainTag, input.title, input.description, trimmedContent, input.tier, fetchedAt,
      ) as { id: number };
      const id = old?.id ?? inserted.id;
      if (!old) {
        this.qInsertFts.run(id, input.title, input.description, trimmedContent, domainTag);
      } else if (old.title !== input.title || old.description !== input.description || old.content !== trimmedContent || old.domain_tag !== domainTag) {
        this.qDeleteFts.run(id, old.title, old.description, old.content, old.domain_tag);
        this.qInsertFts.run(id, input.title, input.description, trimmedContent, domainTag);
      }
    })();
  }

  search(query: string, domain?: string, limit = 20): HistoryHit[] {
    const terms = ftsTerms(query);
    if (!terms) return [];
    const safeLimit = Math.max(1, Math.min(limit, 100));
    if (domain) {
      const cleanDomain = getRegistrableDomain(domain.replace(/^https?:\/\//i, "").split("/")[0]);
      const expr = `({title description content} : (${terms})) AND domain_tag : "${toDomainTag(cleanDomain)}"`;
      return this.qSearchDomain.all(expr, safeLimit, cleanDomain) as HistoryHit[];
    }
    const expr = `{title description content} : (${terms})`;
    return this.qSearchAll.all(expr, safeLimit) as HistoryHit[];
  }

  stats() {
    return this.qStats.get() as { totalPages: number; uniqueDomains: number; lastFetchedAt: string | null };
  }
}

let sharedHistory: HistoryIndex | null = null;
export function getHistoryIndex(): HistoryIndex {
  sharedHistory ??= new HistoryIndex();
  return sharedHistory;
}
