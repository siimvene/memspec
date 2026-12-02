/**
 * FTS5-backed full-text search index for memspec.
 *
 * Builds an SQLite database with FTS5 virtual table from loaded items. The
 * default is an in-memory database; passing `cachePath` persists the index
 * on disk so subsequent searches reuse it (rebuilt only when any source
 * file's mtime is newer than the cache).
 *
 * BM25 ranking, porter-stemmer tokenization. Canonical truth is still the
 * markdown files — the cache is a derived artifact.
 */

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { withFileLock } from './lock.js';
import { SCOPE_UNIVERSAL } from './scope.js';
import type { MemoryItem } from './types.js';

export interface FtsSearchOptions {
  limit?: number;
  types?: string[];
  /**
   * Active scope. When set, the candidate set is constrained inside SQL to
   * records that are unscoped, `universal`, or scoped to this name. This has
   * to happen before LIMIT, not after: a scope holding three records can't
   * compete for a twenty-row page against three hundred out-of-scope records
   * that match the same terms.
   */
  scope?: string;
  ranking?: {
    relevance?: number;
    confidence?: number;
    recency?: number;
  };
}

/**
 * How a hit matched the query. 1 = every query term (the AND pass, exact or
 * prefix); 2 = only some terms (the OR top-up). Every rerank downstream
 * (store scoring, layer fusion) sorts by tier first, so a partial match can
 * fill a short result set but never outranks a full one.
 */
export type MatchTier = 1 | 2;

export interface FtsScoredResult {
  id: string;
  bm25Score: number;
  tier: MatchTier;
  /** Matched only through the prefix pass; ranks after the exact matches of its tier. */
  prefix?: true;
}

export class FtsIndex {
  private db: InstanceType<typeof Database>;
  /** Whether the schema needs to be created (true for in-memory or rebuilt cache). */
  readonly fresh: boolean;

  constructor(cachePath?: string, options: { readOnly?: boolean } = {}) {
    if (cachePath) {
      this.db = new Database(cachePath, options.readOnly ? { readonly: true } : undefined);
      const hasSchema = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='items'")
        .get() !== undefined;
      // A cache written by an older memspec has the right tables but not the
      // right columns. In readOnly mode (cache probe before acquiring the
      // rebuild lock) never mutate the live file — just report fresh=true so
      // openOrBuild triggers a locked atomic temp-file rebuild.
      const staleSchema = hasSchema && !this.hasCurrentSchema();
      if (staleSchema && !options.readOnly) {
        this.db.exec('DROP TABLE IF EXISTS items_fts; DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS meta;');
      }
      this.fresh = !hasSchema || staleSchema;
    } else {
      this.db = new Database(':memory:');
      this.fresh = true;
    }

    if (this.fresh && !options.readOnly) {
      // Cache metadata table (active-set fingerprint so deletes/archives invalidate
      // even when no remaining file's mtime moved forward).
      this.db.exec(`
        CREATE TABLE meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);

      // Item metadata table for type/recency/scope filtering
      this.db.exec(`
        CREATE TABLE items (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          created TEXT NOT NULL,
          scope TEXT
        );
      `);

      // FTS5 virtual table with porter stemmer for stemming support
      this.db.exec(`
        CREATE VIRTUAL TABLE items_fts USING fts5(
          id UNINDEXED,
          title,
          tags,
          body,
          tokenize = 'porter unicode61'
        );
      `);
    }
  }

  /** Does the on-disk `items` table carry every column this version queries? */
  private hasCurrentSchema(): boolean {
    try {
      const hasMeta = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'")
        .get() !== undefined;
      if (!hasMeta) return false;
      const columns = this.db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>;
      const names = new Set(columns.map((c) => c.name));
      return names.has('scope');
    } catch {
      return false;
    }
  }

  /** Fingerprint of the active item id set stored in `meta` (catches deletions/archives). */
  private readFingerprint(): string | null {
    try {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get() as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  private writeFingerprint(fingerprint: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('fingerprint', ?)").run(fingerprint);
  }

  /**
   * Open an on-disk FTS cache if it's still valid (cache mtime newer than every
   * source file mtime, schema matching this version, AND active-id fingerprint
   * matching `items` so deletions/archives never linger in `.fts.db`).
   *
   * Rebuilds write into a temp file under a store-local lock and atomically
   * `renameSync` over `cachePath`, so concurrent readers keep reading their
   * open inode cleanly without ever observing a half-built or unlinked DB.
   */
  static openOrBuild(cachePath: string, sources: string[] | number, items: MemoryItem[]): FtsIndex {
    const fingerprint = activeSetFingerprint(items);
    const tryOpenValid = (): FtsIndex | null => {
      if (!existsSync(cachePath) || !isCacheFresh(cachePath, sources)) return null;
      let cached: FtsIndex | undefined;
      try {
        cached = new FtsIndex(cachePath, { readOnly: true });
        if (!cached.fresh && cached.readFingerprint() === fingerprint) return cached;
        cached.close();
        return null;
      } catch {
        try { cached?.close(); } catch { /* ignore */ }
        return null;
      }
    };

    const existing = tryOpenValid();
    if (existing) return existing;

    const storeRoot = dirname(cachePath);
    // Never conjure a phantom `.memspec/` directory on a read path: if the
    // store directory does not exist on disk yet, serve from an in-memory index.
    if (!existsSync(storeRoot)) {
      const mem = new FtsIndex();
      mem.populate(items);
      return mem;
    }

    const rebuild = (): void => {
      // Another process may have finished rebuilding while we waited on the lock.
      const raced = tryOpenValid();
      if (raced) {
        raced.close();
        return;
      }
      const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      let built: FtsIndex | undefined;
      try {
        built = new FtsIndex(tmpPath);
        built.populate(items);
        built.writeFingerprint(fingerprint);
        built.close();
        built = undefined;
        renameSync(tmpPath, cachePath);
      } catch (err) {
        try { built?.close(); } catch { /* ignore */ }
        try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        throw err;
      }
    };

    try {
      withFileLock(storeRoot, 'fts-rebuild', rebuild, { waitMs: 10_000 });
      return new FtsIndex(cachePath, { readOnly: true });
    } catch (err) {
      // Only fall back to an in-memory index when the store directory itself
      // is read-only (POSIX EROFS/EACCES/EPERM or SQLite CANTOPEN/READONLY on a
      // non-directory cache path); surface real cache corruption / EISDIR errors
      // so callers fail closed.
      const code = (err as { code?: string })?.code;
      const cacheIsDir = (() => { try { return existsSync(cachePath) && statSync(cachePath).isDirectory(); } catch { return false; } })();
      if (!cacheIsDir && (code === 'EROFS' || code === 'EACCES' || code === 'EPERM' || code === 'SQLITE_CANTOPEN' || code === 'SQLITE_READONLY')) {
        const mem = new FtsIndex();
        mem.populate(items);
        return mem;
      }
      throw err;
    }
  }

  /**
   * Populate the index from a set of memory items.
   */
  populate(items: MemoryItem[]): void {
    const insertItem = this.db.prepare(
      'INSERT OR REPLACE INTO items (id, type, created, scope) VALUES (?, ?, ?, ?)',
    );
    const insertFts = this.db.prepare(
      'INSERT INTO items_fts (id, title, tags, body) VALUES (?, ?, ?, ?)',
    );

    const batch = this.db.transaction((items: MemoryItem[]) => {
      for (const item of items) {
        // observations have no type; bucket them as 'observation' so type filters work uniformly
        // scope absent stays NULL — "visible from everywhere", distinct from
        // the explicit 'universal' value the filter also lets through.
        insertItem.run(item.id, item.type ?? 'observation', item.created, item.scope ?? null);
        insertFts.run(item.id, item.title, item.tags.join(' '), item.body);
      }
    });

    batch(items);
  }

  /**
   * Search using FTS5 with BM25 ranking.
   *
   * Full-term pass: exact-AND, else prefix-AND (tier 1). When that leaves the
   * page short of `limit`, it is topped up with partial matches: exact-OR,
   * else prefix-OR, minus the rows already returned (tier 2). Topping up only
   * on ZERO full-term rows used to drop the target of a natural query with
   * one term the target lacks: AND returned one to three other records and
   * the OR pass never ran. Tier-1 rows always come first.
   *
   * A multi-term query whose exact-AND page is short also runs prefix-AND
   * before the partial top-up, so a record carrying every term only by prefix
   * (`kube config` → `Kubernetes configuration`) stays a tier-1 full match
   * instead of being demoted to, or crowded out of, the partial tier. A
   * single-term query has no partial tier to lose it to and keeps exact-only.
   */
  search(query: string, options: FtsSearchOptions = {}): FtsScoredResult[] {
    const {
      limit = 10,
      types,
      scope,
    } = options;

    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];

    let results = this.runFtsQuery(terms, false, 'AND', types, scope, limit);
    if (results.length === 0 || (results.length < limit && terms.length > 1)) {
      const exact = new Set(results.map((r) => r.id));
      // Over-fetch by the exact count: those rows match the prefix pass too.
      const prefixed = this.runFtsQuery(terms, true, 'AND', types, scope, limit + exact.size)
        .filter((r) => !exact.has(r.id))
        .slice(0, limit - results.length)
        .map((r) => ({ ...r, prefix: true as const }));
      results = [...results, ...prefixed];
    }
    if (results.length < limit && terms.length > 1) {
      const full = new Set(results.map((r) => r.id));
      // Over-fetch by the full-term count: those rows match OR too and are dropped here.
      const partialOf = (prefix: boolean) => this.runFtsQuery(terms, prefix, 'OR', types, scope, limit + full.size)
        .filter((r) => !full.has(r.id));
      let partial = partialOf(false);
      if (partial.length === 0) partial = partialOf(true);
      results = [...results, ...partial.slice(0, limit - results.length).map((r) => ({ ...r, tier: 2 as const }))];
    }

    return results;
  }

  private runFtsQuery(
    terms: string[],
    prefix: boolean,
    operator: 'AND' | 'OR',
    types: string[] | undefined,
    scope: string | undefined,
    limit: number,
  ): FtsScoredResult[] {
    const ftsTerms = terms.map((t) => {
      // Escape double quotes in terms
      const base = prefix ? toPrefixStem(t) : t;
      const escaped = base.replace(/"/g, '""');
      return prefix ? `"${escaped}"*` : `"${escaped}"`;
    });
    const matchExpr = ftsTerms.join(` ${operator} `);

    // BM25 weights: title(10), tags(5), body(1)
    let sql = `
      SELECT items_fts.id, bm25(items_fts, 10.0, 5.0, 1.0) as rank
      FROM items_fts
      JOIN items ON items.id = items_fts.id
      WHERE items_fts MATCH ?
    `;
    const params: unknown[] = [matchExpr];

    if (types && types.length > 0) {
      sql += ` AND items.type IN (${types.map(() => '?').join(',')})`;
      params.push(...types);
    }

    // Scope predicate sits inside the same WHERE clause as MATCH, so LIMIT is
    // applied to the in-scope candidate set. Filtering the returned page
    // instead would starve small scopes out of existence.
    if (scope) {
      sql += ' AND (items.scope IS NULL OR items.scope = ? OR items.scope = ?)';
      params.push(SCOPE_UNIVERSAL, scope);
    }

    // bm25() returns negative values (lower = better match)
    sql += ' ORDER BY rank LIMIT ?';
    params.push(limit);

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{ id: string; rank: number }>;
      return rows.map((r) => ({ id: r.id, bm25Score: r.rank, tier: 1 }));
    } catch {
      // If FTS5 query syntax fails, return empty
      return [];
    }
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Tokenise texts exactly the way the index does (`porter unicode61`: same
 * separators, case folding, diacritic handling and stemmer), by running them
 * through a throwaway FTS5 table and reading the tokens back via `fts5vocab`.
 * Returns one ordered token list per input (duplicates preserved). The
 * search-coverage classifier uses this so its whole-token term test agrees
 * with what FTS5 actually matched — a JS approximation of the tokenizer
 * disagreed on punctuation (`remootio,`), quotes and inflections.
 */
export function tokenizeLikeIndex(texts: string[]): string[][] {
  const out: string[][] = texts.map(() => []);
  if (texts.length === 0) return out;
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE VIRTUAL TABLE tok USING fts5(text, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE tok_vocab USING fts5vocab(tok, 'instance');
    `);
    const insert = db.prepare('INSERT INTO tok (rowid, text) VALUES (?, ?)');
    db.transaction(() => {
      texts.forEach((text, i) => insert.run(i + 1, text));
    })();
    const rows = db.prepare('SELECT doc, term FROM tok_vocab ORDER BY doc, "offset"').all() as Array<{ doc: number; term: string }>;
    for (const row of rows) out[row.doc - 1].push(row.term);
    return out;
  } finally {
    db.close();
  }
}

/**
 * `tokenizeLikeIndex` for the coverage classifier, which only ever asks
 * whether a QUERY token occurs in a hit: the query words come back as full
 * ordered token lists, each text only as the set of query tokens it contains.
 * Same tokenizer, same answers to `has(queryToken)`, but the hit bodies are
 * never read back token by token — on long bodies that readback, not the
 * indexing, was most of a query's coverage cost.
 */
export function queryTokenPresence(queryWords: string[], texts: string[]): { queryTokens: string[][]; present: Set<string>[] } {
  const queryTokens: string[][] = queryWords.map(() => []);
  const present: Set<string>[] = texts.map(() => new Set<string>());
  if (queryWords.length === 0) return { queryTokens, present };
  const db = new Database(':memory:');
  try {
    // Two tables, so reading the query's tokens never walks the texts' instances.
    db.exec(`
      CREATE VIRTUAL TABLE q USING fts5(text, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE q_vocab USING fts5vocab(q, 'instance');
      CREATE VIRTUAL TABLE tok USING fts5(text, tokenize = 'porter unicode61');
      CREATE VIRTUAL TABLE tok_vocab USING fts5vocab(tok, 'instance');
    `);
    const insertQuery = db.prepare('INSERT INTO q (rowid, text) VALUES (?, ?)');
    const insertText = db.prepare('INSERT INTO tok (rowid, text) VALUES (?, ?)');
    db.transaction(() => {
      queryWords.forEach((text, i) => insertQuery.run(i + 1, text));
      texts.forEach((text, i) => insertText.run(i + 1, text));
    })();
    const rows = db.prepare('SELECT doc, term FROM q_vocab ORDER BY doc, "offset"').all() as Array<{ doc: number; term: string }>;
    for (const row of rows) queryTokens[row.doc - 1].push(row.term);
    if (texts.length > 0) {
      const docsWith = db.prepare('SELECT DISTINCT doc FROM tok_vocab WHERE term = ?');
      for (const term of new Set(rows.map((r) => r.term))) {
        for (const { doc } of docsWith.all(term) as Array<{ doc: number }>) present[doc - 1].add(term);
      }
    }
    return { queryTokens, present };
  } finally {
    db.close();
  }
}

/** Deterministic hash of the active indexed fields (count, id, filePath, scope, title, tags, body) so deletions, tier-winner changes, and same-tick updates all invalidate `.fts.db`. */
function activeSetFingerprint(items: MemoryItem[]): string {
  const hash = createHash('sha256');
  hash.update(`${items.length}\n`);
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const i of sorted) {
    hash.update(`${i.id}\0${i.filePath ?? ''}\0${i.scope ?? ''}\0${i.title}\0${i.tags.join(',')}\0${i.body}\n`);
  }
  return hash.digest('hex');
}

/** Cache is fresh iff every source file mtime <= cache mtime. */
function isCacheFresh(cachePath: string, sources: string[] | number): boolean {
  try {
    const cacheMtime = statSync(cachePath).mtimeMs;
    if (typeof sources === 'number') return sources <= cacheMtime;
    for (const file of sources) {
      if (!existsSync(file)) continue;
      const mtime = statSync(file).mtimeMs;
      if (mtime > cacheMtime) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function toPrefixStem(term: string): string {
  const lower = term.toLowerCase();
  const stripped = lower
    .replace(/(?:ation|ition|ment|ness|ingly|edly|ingly|edly)$/u, '')
    .replace(/(?:ing|edly|edly|ed|es|s)$/u, '');

  return stripped.length >= 4 ? stripped : lower;
}
