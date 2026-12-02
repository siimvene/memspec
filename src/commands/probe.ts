import { projectRootForStore } from '../lib/anchors.js';
import { shellQuote } from '../lib/claude-config.js';
import { CompositeStore } from '../lib/composite-store.js';
import { withFileLock } from '../lib/lock.js';
import { checkProbe, getProbe, isProbeTrusted, runProbeCommand, trustProbeCommand } from '../lib/probe.js';
import { MemspecStore } from '../lib/store.js';

export interface ProbeOptions {
  cwd?: string;
  /** When set, (re)baseline the probe to this command and store its output hash. */
  set?: string;
  /** Approve the record's stored command for execution on this machine. */
  trust?: boolean;
  /** Seconds before the probe command is killed (default 30). */
  timeout?: number;
}

export interface ProbeResult {
  id: string;
  status: 'ok' | 'drifted' | 'error' | 'set' | 'absent' | 'untrusted';
  message: string;
}

/**
 * Explicit probe entry point. Two modes:
 * - `--set <cmd>`: run the command, store `{cmd, hash}` on the record (mutating).
 * - no `--set`: re-run the record's stored probe and compare (non-mutating).
 *
 * Probes execute shell commands, so this runs ONLY on explicit invocation.
 * Nothing on a read path (search/status/context/loadAll) ever reaches here.
 */
export function runProbe(id: string, options: ProbeOptions): ProbeResult {
  const composite = CompositeStore.forCwd(options.cwd);
  const owner = composite.assertWritableLayerForId(id);
  const store = owner ? owner.store : new MemspecStore(options.cwd);
  const initial = store.findById(id);
  if (!initial) throw new Error(`Memory not found: ${id}`);

  const projectRoot = projectRootForStore(store.root);
  const timeoutMs = (options.timeout ?? 30) * 1000;

  if (options.set !== undefined) {
    const cmd = options.set.trim();
    if (!cmd) throw new Error('--set requires a non-empty command');
    if (initial.state !== 'active') {
      throw new Error(`Cannot set a probe on a ${initial.state} memory (only active memories)`);
    }
    const { hash } = runProbeCommand(cmd, projectRoot, timeoutMs);
    // The user typed this command — that IS the consent. Trust it on this
    // machine so subsequent re-checks run without a second approval.
    trustProbeCommand(store.root, cmd);
    withFileLock(store.root, `record-${id}`, () => {
      const fresh = store.findById(id);
      if (!fresh) throw new Error(`Memory not found: ${id}`);
      if (fresh.state !== 'active') {
        throw new Error(`Cannot set a probe on a ${fresh.state} memory (only active memories)`);
      }
      store.updateItem({
        ...fresh,
        probe: { cmd, hash },
        last_verified: new Date().toISOString(),
        verified_with: 'probe',
        stale: undefined,
      });
    }, { waitMs: 10_000 });
    return {
      id,
      status: 'set',
      message: `Probe set on ${id}: \`${cmd}\` @ ${hash.substring(0, 12)} (command trusted on this machine)`,
    };
  }

  const probe = getProbe(initial);
  if (!probe) {
    return {
      id,
      status: 'absent',
      message: `${id} has no probe. Baseline one with: memspec probe ${id} --set "<command>"`,
    };
  }

  // Trust gate: a stored command is untrusted content (records sync via git
  // and arrive through MCP writes). Execute only after this machine approved
  // this exact command string — via a prior --set here, or an explicit
  // --trust after seeing the command below.
  if (!isProbeTrusted(store.root, probe.cmd)) {
    if (!options.trust) {
      return {
        id,
        status: 'untrusted',
        message: `PROBE UNTRUSTED ${id} — this machine has not approved the stored command:\n` +
          `  \`${probe.cmd}\`\n` +
          `Probes execute shell commands from record content. If this command is safe to run here:\n` +
          `  memspec probe ${id} --trust`,
      };
    }
    trustProbeCommand(store.root, probe.cmd);
  }

  const result = checkProbe(probe, projectRoot, timeoutMs);
  if (result.status === 'match') {
    // The probe actually ran and the world still matches the baseline — that
    // is a real mechanical witness; refresh recency only if the record's probe
    // was not replaced concurrently while this command was executing.
    let staleProbe = false;
    let inactiveRecord = false;
    withFileLock(store.root, `record-${id}`, () => {
      const fresh = store.findById(id);
      if (!fresh || fresh.state !== 'active') {
        inactiveRecord = true;
        return;
      }
      const currentProbe = getProbe(fresh);
      if (!currentProbe || currentProbe.cmd !== probe.cmd || currentProbe.hash !== probe.hash) {
        staleProbe = true;
        return;
      }
      store.updateItem({ ...fresh, last_verified: new Date().toISOString(), verified_with: 'probe', stale: undefined });
    }, { waitMs: 10_000 });
    if (inactiveRecord) {
      return {
        id,
        status: 'error',
        message: `PROBE ERROR ${id} — record was superseded or retired while \`${probe.cmd}\` was running.`,
      };
    }
    if (staleProbe) {
      return {
        id,
        status: 'drifted',
        message: `PROBE CHANGED ${id} — the record's probe was replaced concurrently while \`${probe.cmd}\` was running; re-run \`memspec probe ${id}\`.`,
      };
    }
    return { id, status: 'ok', message: `PROBE OK ${id} — \`${probe.cmd}\` output unchanged (${probe.hash.substring(0, 12)})` };
  }
  const latest = store.findById(id);
  const latestProbe = latest && latest.state === 'active' ? getProbe(latest) : undefined;
  if (!latest || latest.state !== 'active') {
    return {
      id,
      status: 'error',
      message: `PROBE ERROR ${id} — record was superseded or retired while \`${probe.cmd}\` was running.`,
    };
  }
  if (!latestProbe || latestProbe.cmd !== probe.cmd || latestProbe.hash !== probe.hash) {
    return {
      id,
      status: 'drifted',
      message: `PROBE CHANGED ${id} — the record's probe was replaced concurrently while \`${probe.cmd}\` was running; re-run \`memspec probe ${id}\`.`,
    };
  }
  if (result.status === 'drifted') {
    return {
      id,
      status: 'drifted',
      message: `PROBE DRIFTED ${id} — \`${probe.cmd}\`\n  stored:  ${probe.hash.substring(0, 12)}\n  current: ${result.hash?.substring(0, 12)}\n` +
        `Review, then either: memspec supersede ${id} --reason "..." --body "..." (now wrong), ` +
        `or memspec probe ${id} --set ${shellQuote(probe.cmd)} (re-baseline if still true).`,
    };
  }
  return {
    id,
    status: 'error',
    message: `PROBE ERROR ${id} — \`${probe.cmd}\` could not run: ${result.error}`,
  };
}
