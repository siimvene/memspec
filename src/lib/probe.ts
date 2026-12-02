import { createHash, randomBytes } from 'node:crypto';
import { execSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { canonicalize } from './anchors.js';
import { LOCK_STALE_MS } from './lock.js';
import type { MemoryItem, ProbeWitness } from './types.js';

export interface ProbeRunResult {
  hash: string;   // sha256 of the command stdout
  stdout: string; // captured stdout (trailing whitespace trimmed)
}

export type ProbeCheckStatus = 'match' | 'drifted' | 'error';

export interface ProbeCheck extends Partial<ProbeRunResult> {
  status: ProbeCheckStatus;
  cmd: string;
  expected: string; // baselined hash
  error?: string;   // populated when status === 'error'
}

/**
 * sha256 (hex) of a command's stdout. Trailing whitespace is trimmed so a
 * probe is not marked drifted purely by a trailing-newline difference.
 *
 * Execution policy: probe commands run ONLY from the explicit `memspec probe`
 * CLI entry point, and a stored command must be trusted on this machine first
 * (see trustfile below). verify never executes probes; no read path does.
 */
export function hashProbeOutput(stdout: string): string {
  return createHash('sha256').update(stdout.replace(/\s+$/, '')).digest('hex');
}

/**
 * Execute a probe command and hash its stdout. This spawns a shell — callers
 * MUST only reach it from an explicit user/agent action (`memspec probe`,
 * `memspec verify`), never from a read path. Runs from `cwd` (the project
 * root) so relative paths in the command resolve as the author intended.
 */
export function runProbeCommand(cmd: string, cwd: string, timeoutMs = 30_000): ProbeRunResult {
  const raw = execSync(cmd, { cwd, timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = raw.replace(/\s+$/, '');
  return { hash: hashProbeOutput(raw), stdout };
}

/**
 * Re-run a record's probe and compare against its stored hash. Non-mutating:
 * returns a status, never touches the record. A non-zero exit or spawn failure
 * is reported as `error` (not silently treated as a match).
 */
export function checkProbe(probe: ProbeWitness, cwd: string, timeoutMs = 30_000): ProbeCheck {
  try {
    const { hash, stdout } = runProbeCommand(probe.cmd, cwd, timeoutMs);
    return {
      status: hash === probe.hash ? 'match' : 'drifted',
      cmd: probe.cmd,
      expected: probe.hash,
      hash,
      stdout,
    };
  } catch (err) {
    return {
      status: 'error',
      cmd: probe.cmd,
      expected: probe.hash,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Read a record's probe leniently — undefined when absent or malformed. */
export function getProbe(item: MemoryItem): ProbeWitness | undefined {
  const probe = item.probe;
  if (probe && typeof probe.cmd === 'string' && typeof probe.hash === 'string') return probe;
  return undefined;
}

// ---------------------------------------------------------------------------
// Probe trust — machine-local consent for stored commands.
//
// Records travel (git sync, MCP writes), so a stored `probe.cmd` is untrusted
// content: executing it on the strength of the record alone would let a synced
// record run arbitrary shell on this machine. The trustfile MUST live outside
// the git-synced store: an in-store file (even gitignored) can be force-added
// (`git add -f`) into a malicious repo and silently authorize arbitrary shell
// execution on clone. Entries are keyed by sha256(canonicalStoreRoot + "\0" +
// cmd), so trusting a command in one store never authorizes it in another, and
// any edit to the command string revokes trust.
// ---------------------------------------------------------------------------

/** Machine-local trustfile path, outside any git-synced store (must be absolute). */
export function probeTrustfilePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env.MEMSPEC_PROBE_TRUST_FILE?.trim();
  if (override && isAbsolute(override)) return override;
  const xdg = env.XDG_STATE_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, '.local', 'state');
  return join(base, 'memspec', 'probe-trust.json');
}

function trustPathInsideStore(trustPath: string, storeRoot: string): boolean {
  const canonStore = canonicalize(storeRoot);
  const canonTrust = canonicalize(trustPath);
  return canonTrust === canonStore || canonTrust.startsWith(canonStore + sep);
}

export function hashProbeCommand(cmd: string, storeRoot?: string): string {
  const payload = storeRoot ? `${canonicalize(storeRoot)}\0${cmd}` : cmd;
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Verify a file or directory is non-symlink, owned by the current user (on
 * POSIX), and not group/world-writable. Fail closed when any check fails so
 * another local user on a shared host cannot plant or alter probe-trust.json.
 */
function isOwnedPrivateEntry(target: string, kind: 'file' | 'dir'): boolean {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return false;
    if (kind === 'file' && !st.isFile()) return false;
    if (kind === 'dir' && !st.isDirectory()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false; // group- or world-writable
    return true;
  } catch {
    return false;
  }
}

function readTrustfile(trustPath: string): string[] {
  if (!existsSync(trustPath)) return [];
  if (!isOwnedPrivateEntry(dirname(trustPath), 'dir') || !isOwnedPrivateEntry(trustPath, 'file')) {
    return []; // untrusted ownership/permissions/symlink; fail closed
  }
  try {
    const parsed = JSON.parse(readFileSync(trustPath, 'utf8'));
    return Array.isArray(parsed?.trusted) ? parsed.trusted.filter((h: unknown) => typeof h === 'string') : [];
  } catch {
    return []; // unreadable trustfile = nothing trusted; fail closed
  }
}

export function isProbeTrusted(storeRoot: string, cmd: string): boolean {
  const trustPath = probeTrustfilePath();
  if (trustPathInsideStore(trustPath, storeRoot)) return false;
  return readTrustfile(trustPath).includes(hashProbeCommand(cmd, storeRoot));
}

const TRUST_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function withTrustfileLock<T>(trustPath: string, fn: () => T): T {
  const lockPath = `${trustPath}.lock`;
  const deadline = Date.now() + 10_000;
  const acquire = (): number | null => {
    try {
      return openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw err;
    }
  };
  let fd = acquire();
  while (fd === null) {
    let age = Number.POSITIVE_INFINITY;
    try { age = Date.now() - statSync(lockPath).mtimeMs; } catch { /* released */ }
    if (age >= LOCK_STALE_MS) {
      const guardPath = `${lockPath}.reclaim-guard`;
      let guardFd: number | null = null;
      try { guardFd = openSync(guardPath, 'wx', 0o600); } catch { /* another waiter reclaiming */ }
      if (guardFd !== null) {
        try {
          closeSync(guardFd);
          let curAge = 0;
          try { curAge = Date.now() - statSync(lockPath).mtimeMs; } catch { curAge = 0; }
          if (curAge >= LOCK_STALE_MS) {
            const reclaim = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
            try {
              renameSync(lockPath, reclaim);
              rmSync(reclaim, { force: true });
            } catch { /* reclaimed concurrently */ }
          }
        } finally {
          rmSync(guardPath, { force: true });
        }
      } else {
        try {
          if (Date.now() - statSync(guardPath).mtimeMs >= LOCK_STALE_MS) rmSync(guardPath, { force: true });
        } catch { /* ignore */ }
        if (Date.now() < deadline) Atomics.wait(TRUST_SLEEP, 0, 0, Math.min(25, Math.max(1, deadline - Date.now())));
      }
    } else if (Date.now() >= deadline) {
      throw new Error(`another memspec process holds ${lockPath}; retry in a moment`);
    } else {
      Atomics.wait(TRUST_SLEEP, 0, 0, Math.min(25, Math.max(1, deadline - Date.now())));
    }
    fd = acquire();
    if (fd === null && age >= LOCK_STALE_MS && Date.now() >= deadline) {
      throw new Error(`another memspec process holds ${lockPath}; retry in a moment`);
    }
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
    try {
      if (readFileSync(lockPath, 'utf8') === token) {
        rmSync(lockPath, { force: true });
      }
    } catch { /* already gone */ }
  }
}

/**
 * Record this machine's consent to run `cmd` for `storeRoot` in the
 * machine-local trustfile outside the store. Serialized with a sibling lock
 * file and written atomically via temp file + rename so concurrent probe
 * approvals never overwrite each other.
 */
export function trustProbeCommand(storeRoot: string, cmd: string): void {
  const trustPath = probeTrustfilePath();
  if (trustPathInsideStore(trustPath, storeRoot)) {
    throw new Error(`refusing to store probe trustfile inside git-synced store (${trustPath})`);
  }
  const dir = dirname(trustPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isOwnedPrivateEntry(dir, 'dir')) {
    throw new Error(`refusing to write probe trustfile in untrusted directory ${dir} (must be user-owned, non-symlink, not group/world-writable)`);
  }
  withTrustfileLock(trustPath, () => {
    const trusted = new Set(readTrustfile(trustPath));
    trusted.add(hashProbeCommand(cmd, storeRoot));
    const tmpPath = `${trustPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmpPath, JSON.stringify({ trusted: [...trusted] }, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmpPath, trustPath);
    } catch (err) {
      try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  });
}
