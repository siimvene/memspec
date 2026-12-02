#!/usr/bin/env node
// Memspec Consolidation Hook — PostToolUse on Bash (git commit/push)
//
// When the agent commits code, this hook checks if the project has a
// .memspec/ store and injects a consolidation prompt. The agent still
// has full conversation context at this point, so it can write meaningful
// memories about what it just committed and why.
//
// Triggers once per session to avoid nagging on every commit.
// Configurable via .memspec/config.yaml consolidation.trigger and .frequency.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = path.join(os.homedir(), '.local', 'state', 'memspec', 'hooks');

function isTrustedDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false; // group- or world-writable
    return true;
  } catch {
    return false;
  }
}

function isTrustedPointer(filePath) {
  try {
    const dir = path.dirname(filePath);
    if (!isTrustedDir(dir)) return false;
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

function findMemspecDir(startDir) {
  const noWalk = process.env.MEMSPEC_NO_WALK === '1';
  const home = path.resolve(os.homedir());
  let dir = path.resolve(startDir);
  const startedInsideHome = dir === home || dir.startsWith(home + path.sep);
  for (;;) {
    const candidate = path.join(dir, '.memspec');
    if (fs.existsSync(candidate)) return candidate;
    const pointer = path.join(dir, '.memspec.yaml');
    if (fs.existsSync(pointer) && isTrustedPointer(pointer)) return pointer;
    if (noWalk) return null;
    if (startedInsideHome && dir === home) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
const CONSOLIDATION_PROMPT = `## Memspec Consolidation

You just committed code. Before continuing, review what you learned this session and update project memory:

1. **Reconcile**: Run \`memspec reconcile\` — it lists anchored memories whose files your commit touched. For each candidate: \`memspec verify <id> --evidence "..."\` (still true), \`memspec supersede <id> --reason "..." --body "..."\` (now wrong), or \`memspec anchor <id> <files...>\` (still true, re-baseline).
2. **New knowledge**: Did you discover facts, make decisions, or establish procedures? Write them with \`memspec remember {fact|decision|procedure} "title" --source agent\`. Anchor code-state claims to their files with \`--anchor <files...>\` in the same call.
3. **Stale memories**: Did your work invalidate any existing memories? Supersede them with \`memspec supersede <id> --reason "..." [--body "..."]\`. Use \`--merge-from <ids>\` to collapse duplicates into one survivor.
4. **Quick check**: Run \`memspec status\` for current store health (counts, witness, stale, drift, conflicts).

Be selective — only write memories that would help a future agent starting cold. Don't dump session transcripts.`;

let input = '';
const stdinTimeout = setTimeout(() => process.exit(0), 10000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  clearTimeout(stdinTimeout);
  try {
    const data = JSON.parse(input);
    const cwd = data.cwd || process.cwd();
    const sessionId = data.session_id;

    // Only trigger on git commit or git push
    const toolInput = data.tool_input || {};
    const command = toolInput.command || '';
    if (!command.match(/git\s+(commit|push)/)) {
      process.exit(0);
    }

    // Walk upward for .memspec/ or .memspec.yaml (matches session-start resolution)
    const found = findMemspecDir(cwd);
    if (!found) {
      process.exit(0);
    }

    // Check config for consolidation settings (for a .memspec.yaml pointer,
    // also resolve its first declared store path's config.yaml if present).
    let trigger = 'commit';
    let frequency = 'once';
    const candidateConfigs = [];
    if (found.endsWith('.memspec.yaml')) {
      candidateConfigs.push(found);
      try {
        const pointerText = fs.readFileSync(found, 'utf8');
        // Parse layer blocks so priority descending (and writable layers first)
        // governs config lookup instead of raw YAML file order.
        const layers = [];
        let current = null;
        for (const rawLine of pointerText.split(/\r?\n/)) {
          if (/^\s*-\s+/.test(rawLine)) {
            if (current && current.path) layers.push(current);
            current = { priority: 0, writable: true, path: null };
          }
          if (!current) continue;
          const pm = rawLine.match(/^\s*(?:-\s+)?path:\s*['"]?([^'"#\n]+?)['"]?(?:\s+#.*)?$/);
          if (pm) current.path = pm[1].trim();
          const prm = rawLine.match(/^\s*(?:-\s+)?priority:\s*(-?\d+)/);
          if (prm) current.priority = Number(prm[1]);
          const wm = rawLine.match(/^\s*(?:-\s+)?writable:\s*(true|false)/);
          if (wm) current.writable = wm[1] === 'true';
        }
        if (current && current.path) layers.push(current);
        layers.sort((a, b) => Number(b.writable) - Number(a.writable) || b.priority - a.priority);
        for (const layer of layers) {
          const rawP = layer.path;
          const resolvedP = rawP.startsWith('~/') ? path.join(os.homedir(), rawP.slice(2)) : path.resolve(path.dirname(found), rawP);
          const cfgP = resolvedP.endsWith('.memspec') ? path.join(resolvedP, 'config.yaml') : path.join(resolvedP, '.memspec', 'config.yaml');
          candidateConfigs.push(cfgP);
        }
      } catch { /* ignore */ }
    } else {
      candidateConfigs.push(path.join(found, 'config.yaml'));
    }
    for (const configPath of candidateConfigs) {
      if (!fs.existsSync(configPath)) continue;
      const configText = fs.readFileSync(configPath, 'utf8');
      const triggerMatch = configText.match(/^\s*trigger:\s*(\w+)/m);
      const freqMatch = configText.match(/^\s*frequency:\s*(\w+)/m);
      if (triggerMatch) trigger = triggerMatch[1];
      if (freqMatch) frequency = freqMatch[1];
      if (triggerMatch || freqMatch) break;
    }

    // Respect config
    if (trigger === 'none' || trigger === 'manual') {
      process.exit(0);
    }

    // Frequency check: "once" means once per session
    if (frequency === 'once' && sessionId) {
      if (!fs.existsSync(STATE_DIR)) {
        fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      }
      if (!isTrustedDir(STATE_DIR)) {
        process.exit(0);
      }
      const safeSessionId = crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
      const stateFile = path.join(STATE_DIR, `${safeSessionId}.json`);
      if (fs.existsSync(stateFile)) {
        // Already triggered this session
        process.exit(0);
      }
      // Mark as triggered (exclusive-create so we never follow a planted symlink)
      try {
        fs.writeFileSync(stateFile, JSON.stringify({ triggered: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e && e.code === 'EEXIST') process.exit(0);
        throw e;
      }
    }

    // Inject consolidation prompt
    const result = {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: CONSOLIDATION_PROMPT
      }
    };
    process.stdout.write(JSON.stringify(result));
    process.exit(0);

  } catch (e) {
    // Fail silently — never block the agent
    process.exit(0);
  }
});
