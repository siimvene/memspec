import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/** A lock older than this is a crashed writer's, and is reclaimed. Every locked section takes well under a second. */
export const LOCK_STALE_MS = 30_000;

export interface FileLockOptions {
  /**
   * How long to wait for a held lock before giving up, in ms. 0 (the default)
   * refuses at once. Waiting is a blocking sleep: memspec commands are
   * synchronous and one process runs one command at a time.
   */
  waitMs?: number;
  /** Error message used when the lock stays held. */
  busyMessage?: (path: string) => string;
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleep(ms: number): void {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

/** File-name-safe form of a lock key. */
function lockName(key: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(key) ? key : createHash('sha1').update(key).digest('hex');
}

/**
 * Run `fn` holding an exclusive lock file in the store's machine-local subtree
 * (`local/locks/<key>.lock`, created with the `wx` flag, removed in
 * `finally`). Exclusive create is the only atomic primitive the store needs:
 * a check-then-write section (read a record or the claim index, decide,
 * write) run under the same key by two processes is serialized. A lock older
 * than `LOCK_STALE_MS` was left by a crashed writer and is reclaimed. Not
 * reentrant: a locked section must not take the same key again.
 */
export function withFileLock<T>(storeRoot: string, key: string, fn: () => T, options: FileLockOptions = {}): T {
  const dir = join(storeRoot, 'local', 'locks');
  const path = join(dir, `${lockName(key)}.lock`);
  mkdirSync(dir, { recursive: true });
  const busy = () => new Error(
    options.busyMessage?.(path) ??
      `another memspec write holds ${path}; retry in a moment, or delete the lock file if no memspec process is running`,
  );
  const acquire = (): number | null => {
    try {
      return openSync(path, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw err;
    }
  };
  // MEMSPEC_LOCK_WAIT_MS overrides a waiting lock's patience (slow disks, tests);
  // a lock that refuses at once (waitMs 0) keeps refusing at once.
  const envWait = process.env.MEMSPEC_LOCK_WAIT_MS?.trim() ? Number(process.env.MEMSPEC_LOCK_WAIT_MS) : Number.NaN;
  const waitMs = (options.waitMs ?? 0) > 0 && Number.isFinite(envWait) && envWait >= 0 ? envWait : options.waitMs ?? 0;
  const deadline = Date.now() + waitMs;
  let fd = acquire();
  while (fd === null) {
    let age = Number.POSITIVE_INFINITY;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      // Released between our open and stat: retry below.
    }
    if (age >= LOCK_STALE_MS) {
      // Serialize stale reclaim with a sibling guard lock and re-verify mtime
      // inside the guard so two waiters observing the same stale lock can
      // never unlink a successor's fresh lock.
      const guardPath = `${path}.reclaim-guard`;
      let guardFd: number | null = null;
      try {
        guardFd = openSync(guardPath, 'wx');
      } catch {
        // Another waiter is already reclaiming; wait briefly and retry.
      }
      if (guardFd !== null) {
        try {
          closeSync(guardFd);
          let curAge = 0;
          try { curAge = Date.now() - statSync(path).mtimeMs; } catch { curAge = 0; }
          if (curAge >= LOCK_STALE_MS) {
            const reclaimPath = `${path}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
            try {
              renameSync(path, reclaimPath);
              rmSync(reclaimPath, { force: true });
            } catch { /* released concurrently */ }
          }
        } finally {
          rmSync(guardPath, { force: true });
        }
      } else {
        // Clean up a crashed guard if itself stale.
        try {
          if (Date.now() - statSync(guardPath).mtimeMs >= LOCK_STALE_MS) rmSync(guardPath, { force: true });
        } catch { /* ignore */ }
        if (Date.now() < deadline) sleep(Math.min(25, Math.max(1, deadline - Date.now())));
      }
    } else if (Date.now() >= deadline) {
      throw busy();
    } else {
      sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }
    fd = acquire();
    if (fd === null && age >= LOCK_STALE_MS && Date.now() >= deadline) throw busy();
  }
  const token = `${process.pid}:${randomBytes(8).toString('hex')}\n`;
  try {
    writeSync(fd, token);
  } finally {
    closeSync(fd);
  }
  try {
    return fn();
  } finally {
    // Only unlink if the lock file still carries our own token — never delete
    // a successor's lock if another writer reclaimed an expired lock.
    try {
      if (readFileSync(path, 'utf8') === token) {
        rmSync(path, { force: true });
      }
    } catch {
      // Already removed or unreadable; leave alone.
    }
  }
}

/**
 * Acquire several lock keys in sorted canonical order (deduped) sharing one
 * total wait budget so multi-record writers (`relate` cross-record exclusion,
 * `supersede` collapsing N ids) serialize cleanly with single-record writers
 * without deadlocking or stretching lock hold time past LOCK_STALE_MS.
 */
export function withFileLocks<T>(storeRoot: string, keys: readonly string[], fn: () => T, options: FileLockOptions = {}): T {
  return withStoreLocks(keys.map((key) => ({ storeRoot, key })), fn, options);
}

/**
 * Acquire locks across one or more store roots in canonical `(storeRoot, key)`
 * order, sharing a single wait deadline across all acquisitions.
 */
export function withStoreLocks<T>(
  targets: ReadonlyArray<{ storeRoot: string; key: string }>,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  const unique = new Map<string, { storeRoot: string; key: string }>();
  for (const t of targets) unique.set(`${t.storeRoot}\0${t.key}`, t);
  const ordered = [...unique.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, t]) => t);
  const totalWait = options.waitMs ?? 0;
  const deadline = totalWait > 0 ? Date.now() + totalWait : 0;
  const run = (index: number): T => {
    if (index >= ordered.length) return fn();
    const { storeRoot, key } = ordered[index];
    const remaining = deadline > 0 ? Math.max(0, deadline - Date.now()) : 0;
    return withFileLock(storeRoot, key, () => run(index + 1), { ...options, waitMs: remaining });
  };
  return run(0);
}
