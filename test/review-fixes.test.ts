import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runAnchor } from '../src/commands/anchor.js';
import { redactSecrets, runReduce } from '../src/commands/distill.js';
import { runProbe } from '../src/commands/probe.js';
import { runReconcile } from '../src/commands/reconcile.js';
import { runRemember } from '../src/commands/remember.js';
import { runSupersede } from '../src/commands/supersede.js';
import { runSweep } from '../src/commands/sweep.js';
import { runVerify } from '../src/commands/verify.js';
import { findSecretMarker } from '../src/lib/evidence.js';
import { CompositeStore } from '../src/lib/composite-store.js';
import { MemspecStore } from '../src/lib/store.js';
import { makeTempProject, REPO_ROOT } from './helpers.js';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
    stdio: 'ignore',
  });
}

test('#2 FTS5 cache invalidates when active records are archived/deleted (no LIMIT starvation)', async () => {
  const dir = await makeTempProject();
  const store = new MemspecStore(dir);
  store.init();

  // Seed 12 matching records, prime .fts.db via search, then retract 11 of them.
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const r = runRemember('fact', `Zirconia widget ${i} setting`, {
      cwd: dir,
      body: `Distinct detail ${i} for zirconia widget cache test.`,
      source: 'agent',
      tags: `tag${i}`,
    });
    ids.push(r.id);
  }
  const before = store.search('zirconia widget', { limit: 2 });
  assert.equal(before.length, 2);

  // Archive the first 11 without touching the 12th (so activeSourceMaxMtimeMs does not increase).
  for (let i = 0; i < 11; i++) {
    const item = store.findById(ids[i])!;
    store.moveToArchive(item, 'retired');
  }

  // With the old mtime-only check, .fts.db still returned the archived IDs inside LIMIT*2,
  // starving the single surviving active record.
  const after = store.search('zirconia widget', { limit: 2 });
  assert.equal(after.length, 1);
  assert.equal(after[0].id, ids[11]);
});

test('#3 reduce skips read-only layers and does not clobber same-day digests on --force', async () => {
  const base = await makeTempProject();
  const personal = join(base, 'personal');
  const team = join(base, 'team');
  mkdirSync(personal, { recursive: true });
  mkdirSync(team, { recursive: true });

  const pStore = new MemspecStore(personal);
  pStore.init();
  const tStore = new MemspecStore(team);
  tStore.init();

  writeFileSync(
    tStore.configPath,
    'claims:\n  - ~/git/team-repo\n',
  );
  writeFileSync(
    pStore.configPath,
    [
      'claims:',
      '  - ~/git/my-repo',
      'stores:',
      '  - name: team',
      `    path: ${team}/.memspec`,
      '    priority: 10',
      '    writable: false',
      '  - name: personal',
      `    path: ${personal}/.memspec`,
      '    priority: 0',
      '    writable: true',
      '',
    ].join('\n'),
  );

  // Two local session digests: one for the read-only team claim, one for personal.
  const digDir = join(pStore.root, 'local', 'digests', 'claude-code');
  mkdirSync(digDir, { recursive: true });
  writeFileSync(
    join(digDir, 's1.md'),
    '---\nsession: s1\nsource: claude-code\ncwd: ~/git/team-repo\nended: 2026-12-01T01:00:00Z\n---\n\nTeam work.\n',
  );
  writeFileSync(
    join(digDir, 's2.md'),
    '---\nsession: s2\nsource: claude-code\ncwd: ~/git/my-repo\nended: 2026-12-01T02:00:00Z\n---\n\nPersonal work 1.\n',
  );

  runReduce({ cwd: personal, force: true });
  // Read-only team store must NEVER receive a digest.
  assert.equal(existsSync(join(tStore.root, 'digests')), false, 'read-only layer must not be written by reduce');

  // Add a second personal digest on the same day and run --force again:
  // must write a suffixed file instead of clobbering the first digest.
  writeFileSync(
    join(digDir, 's3.md'),
    '---\nsession: s3\nsource: claude-code\ncwd: ~/git/my-repo\nended: 2026-12-01T03:00:00Z\n---\n\nPersonal work 2.\n',
  );
  runReduce({ cwd: personal, force: true });
  const digestFiles = execFileSync('ls', [join(pStore.root, 'digests')], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.equal(digestFiles.length, 2, 'second same-day reduce must not overwrite the first digest');
  const contents = digestFiles.map((f) => readFileSync(join(pStore.root, 'digests', f), 'utf8')).join('\n');
  assert.match(contents, /Personal work 1/);
  assert.match(contents, /Personal work 2/);
});

test('#4 reconcile --repair-renames --apply and sweep never bake computed stale: true onto disk', async () => {
  const dir = await makeTempProject();
  git(dir, ['init']);
  const store = new MemspecStore(dir);
  store.init();

  writeFileSync(join(dir, 'old.txt'), 'hello world\n');
  git(dir, ['add', 'old.txt']);
  git(dir, ['commit', '-m', 'init']);

  // Create an anchored record whose check_by is already in the past (read-time stale: true).
  const rec = runRemember('fact', 'Anchored old file', {
    cwd: dir,
    body: 'Describes old.txt',
    source: 'agent',
    anchors: ['old.txt'],
    checkBy: '2020-01-01T00:00:00.000Z',
  });

  // Rename with identical content.
  git(dir, ['mv', 'old.txt', 'new.txt']);
  git(dir, ['commit', '-m', 'rename']);

  runReconcile({ cwd: dir, repairRenames: true, apply: true });
  const rawAfterReconcile = readFileSync(join(store.root, 'memory', 'facts', `${rec.id}.md`), 'utf8');
  assert.match(rawAfterReconcile, /file: new\.txt/);
  assert.equal(/^stale:\s*true/m.test(rawAfterReconcile), false, 'reconcile must not persist computed stale: true');

  // Sweep the stale item: archived file must also not persist computed stale: true.
  const answersPath = join(dir, 'answers.txt');
  writeFileSync(answersPath, `${rec.id} y\n`);
  await runSweep({ cwd: dir, answers: answersPath });
  const rawArchived = readFileSync(join(store.root, 'archive', `${rec.id}.md`), 'utf8');
  assert.equal(/^stale:\s*true/m.test(rawArchived), false, 'sweep must not persist computed stale: true');
});

test('#6 session-start hook ignores _Reviewed: FAILED dream passes', async () => {
  const dir = await makeTempProject();
  const dreamDir = join(dir, '.memspec', 'dream');
  mkdirSync(dreamDir, { recursive: true });

  writeFileSync(
    join(dreamDir, '2026-10-28.md'),
    '# Memspec Dream Pass — 2026-10-28\n_Reviewed: 2026-12-02 — transient spend limit_\n_Status: FAILED — spend limit_\n',
  );
  // Load the hook in a child process pointing HOME at `dir`.
  const out = execFileSync(process.execPath, [join(REPO_ROOT, 'hooks', 'memspec-session-start.js')], {
    input: JSON.stringify({ cwd: dir }),
    env: { ...process.env, HOME: dir },
    encoding: 'utf8',
  });
  assert.equal(out.includes('Dream pass FAILED'), false, 'reviewed FAILED passes must not alert');

  // An UNREVIEWED FAILED pass must still alert.
  writeFileSync(
    join(dreamDir, '2026-12-01.md'),
    '# Memspec Dream Pass — 2026-12-01\n_Status: FAILED — OAuth expired_\n',
  );
  const out2 = execFileSync(process.execPath, [join(REPO_ROOT, 'hooks', 'memspec-session-start.js')], {
    input: JSON.stringify({ cwd: dir }),
    env: { ...process.env, HOME: dir },
    encoding: 'utf8',
  });
  assert.match(out2, /Dream pass FAILED/);
  assert.equal(out2.includes('older FAILED'), false, 'reviewed failure must not be counted as older unresolved');
});

test('#8 cross-layer supersede archives an orphaned local duplicate of the read-only target', async () => {
  const base = await makeTempProject();
  const personal = join(base, 'personal');
  const team = join(base, 'team');
  mkdirSync(personal, { recursive: true });
  mkdirSync(team, { recursive: true });

  const tStore = new MemspecStore(team);
  tStore.init();
  const pStore = new MemspecStore(personal);
  pStore.init();
  writeFileSync(
    pStore.configPath,
    [
      'stores:',
      '  - name: team',
      `    path: ${team}/.memspec`,
      '    priority: 10',
      '    writable: false',
      '  - name: personal',
      `    path: ${personal}/.memspec`,
      '    priority: 0',
      '    writable: true',
      '',
    ].join('\n'),
  );

  // Create a record in the team store and plant an identical active duplicate in personal.
  const rec = runRemember('fact', 'Staging deploy uses old propose-staging bot', {
    cwd: team,
    body: 'Old bot opens staging PRs.',
    source: 'agent',
  });
  const teamFile = join(tStore.root, 'memory', 'facts', `${rec.id}.md`);
  const personalFile = join(pStore.root, 'memory', 'facts', `${rec.id}.md`);
  mkdirSync(dirname(personalFile), { recursive: true });
  writeFileSync(personalFile, readFileSync(teamFile, 'utf8'));

  // Supersede from personal: writes local replacement AND archives the orphaned local duplicate.
  const sup = runSupersede(rec.id, {
    cwd: personal,
    reason: 'OCI tags replaced propose-staging',
    body: 'Staging now deploys via OCI tag promotion.',
    source: 'agent',
  });
  assert.ok(sup.pending_promotion);
  assert.equal(existsSync(personalFile), false, 'orphaned active local duplicate must be archived');
  assert.equal(existsSync(join(pStore.root, 'archive', `${rec.id}.md`)), true);
  assert.equal(existsSync(teamFile), true, 'read-only layer file stays untouched');
  assert.equal(CompositeStore.forCwd(personal).pendingPromotions().get(rec.id)?.id, sup.survivor_id);
});

test('#10 store-local anchor (--anchor-root <storeRoot>) verifies cleanly without repo_unavailable', async () => {
  const home = await makeTempProject();
  const store = new MemspecStore(home);
  store.init();
  git(store.root, ['init']);
  mkdirSync(join(store.root, 'bin'), { recursive: true });
  writeFileSync(join(store.root, 'bin', 'helper.sh'), '#!/bin/sh\necho ok\n');
  git(store.root, ['add', 'bin/helper.sh']);
  git(store.root, ['commit', '-m', 'add helper']);

  const rec = runRemember('procedure', 'Helper script procedure', {
    cwd: home,
    body: 'Runs bin/helper.sh',
    source: 'agent',
  });
  const anchored = runAnchor(rec.id, ['bin/helper.sh'], {
    cwd: home,
    anchorRoot: store.root,
    source: 'agent',
  });
  assert.equal(anchored.warnings.length, 0, `unexpected anchor warnings: ${anchored.warnings.join('; ')}`);

  const verified = runVerify(rec.id, { cwd: home, source: 'agent' });
  assert.equal(verified.status, 'verified');
});

test('#11 consolidate hook walks upward to find .memspec/ from subdirectories', async () => {
  const home = await makeTempProject();
  const dir = join(home, 'repo');
  const sub = join(dir, 'packages', 'sub');
  mkdirSync(sub, { recursive: true });
  new MemspecStore(dir).init();

  const out = execFileSync(process.execPath, [join(REPO_ROOT, 'hooks', 'memspec-consolidate.js')], {
    input: JSON.stringify({
      cwd: sub,
      session_id: '../traversal-check-' + Date.now(),
      tool_input: { command: 'git commit -m "feat: x"' },
    }),
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  assert.match(out, /Memspec Consolidation/);
});

test('#12 probe drifted hint shell-quotes unsafe command strings', async () => {
  const dir = await makeTempProject();
  const trustDir = await makeTempProject();
  process.env.MEMSPEC_PROBE_TRUST_FILE = join(trustDir, 'trust.json');
  try {
    new MemspecStore(dir).init();
    writeFileSync(join(dir, 'val.txt'), 'one\n');
    const rec = runRemember('fact', 'Quoted probe test', { cwd: dir, body: 'Body', source: 'agent' });
    const cmd = 'cat "val.txt"';
    runProbe(rec.id, { cwd: dir, set: cmd });
    writeFileSync(join(dir, 'val.txt'), 'two\n');
    const res = runProbe(rec.id, { cwd: dir });
    assert.equal(res.status, 'drifted');
    assert.match(res.message, /--set 'cat "val\.txt"'/);
  } finally {
    delete process.env.MEMSPEC_PROBE_TRUST_FILE;
  }
});

test('#13 shared secret patterns catch github_pat_ in evidence and npm_/glpat-/xoxs- in distill', () => {
  assert.equal(findSecretMarker(Buffer.from('token=github_pat_11ABCDEF1234567890abcdef')), 'GitHub fine-grained token');
  assert.equal(redactSecrets('npm_1234567890abcdefghijklmnopqrstuvwxyz'), '[REDACTED]');
  assert.equal(redactSecrets('glpat-1234567890abcdefghij'), '[REDACTED]');
  assert.equal(redactSecrets('xoxs-1234567890-abcdefghijklmnop'), '[REDACTED]');
});

test('Codex regression: reduce holds digests local when ONLY a read-only layer declares claims', async () => {
  const base = await makeTempProject();
  const personal = join(base, 'personal');
  const team = join(base, 'team');
  mkdirSync(personal, { recursive: true });
  mkdirSync(team, { recursive: true });

  const pStore = new MemspecStore(personal);
  pStore.init();
  const tStore = new MemspecStore(team);
  tStore.init();

  writeFileSync(tStore.configPath, 'claims:\n  - ~/git/team-only-repo\n');
  writeFileSync(
    pStore.configPath,
    [
      'stores:',
      '  - name: team',
      `    path: ${team}/.memspec`,
      '    priority: 10',
      '    writable: false',
      '  - name: personal',
      `    path: ${personal}/.memspec`,
      '    priority: 0',
      '    writable: true',
      '',
    ].join('\n'),
  );

  const digDir = join(pStore.root, 'local', 'digests', 'claude-code');
  mkdirSync(digDir, { recursive: true });
  writeFileSync(
    join(digDir, 's1.md'),
    '---\nsession: s1\nsource: claude-code\ncwd: ~/git/team-only-repo\nended: 2026-12-01T01:00:00Z\n---\n\nConfidential team work.\n',
  );

  runReduce({ cwd: personal, force: true });
  assert.equal(existsSync(join(tStore.root, 'digests')), false, 'read-only team store must not be written');
  assert.equal(existsSync(join(pStore.root, 'digests')), false, 'team-claimed digest must stay local, not leak to personal');
});

test('Codex regression: cross-layer MCP supersede refuses when local duplicate is operator-sourced', async () => {
  const base = await makeTempProject();
  const personal = join(base, 'personal');
  const team = join(base, 'team');
  mkdirSync(personal, { recursive: true });
  mkdirSync(team, { recursive: true });

  const tStore = new MemspecStore(team);
  tStore.init();
  const pStore = new MemspecStore(personal);
  pStore.init();
  writeFileSync(
    pStore.configPath,
    [
      'stores:',
      '  - name: team',
      `    path: ${team}/.memspec`,
      '    priority: 10',
      '    writable: false',
      '  - name: personal',
      `    path: ${personal}/.memspec`,
      '    priority: 0',
      '    writable: true',
      '',
    ].join('\n'),
  );

  const teamRec = runRemember('fact', 'Shared ID test record', { cwd: team, body: 'Team agent body.', source: 'agent' });
  // Plant an operator-sourced local record with the same ID.
  const opDir = join(pStore.root, 'memory', 'operator', 'facts');
  mkdirSync(opDir, { recursive: true });
  const teamRaw = readFileSync(join(tStore.root, 'memory', 'facts', `${teamRec.id}.md`), 'utf8');
  const opRaw = teamRaw.replace(/^source: agent$/m, 'source: siim').replace(/^source_kind: agent$/m, 'source_kind: operator');
  const opFile = join(opDir, `${teamRec.id}.md`);
  writeFileSync(opFile, opRaw);

  assert.throws(
    () => runSupersede(teamRec.id, {
      cwd: personal,
      reason: 'try overwriting via MCP',
      body: 'New agent replacement.',
      source: 'agent',
      channel: 'mcp',
    }),
    /operator-sourced/,
  );
  assert.equal(existsSync(opFile), true, 'operator local record must stay untouched after MCP refusal');
});

test('Codex regression: sweep skips a record that was verified while awaiting input', async () => {
  const dir = await makeTempProject();
  const store = new MemspecStore(dir);
  store.init();
  const rec = runRemember('fact', 'Freshly verified record', {
    cwd: dir,
    body: 'Was stale, then verified.',
    source: 'agent',
    checkBy: '2020-01-01T00:00:00.000Z',
  });
  // Verify it before sweep retires it.
  runVerify(rec.id, { cwd: dir, evidence: 'checked live', source: 'agent' });
  const answersPath = join(dir, 'answers.txt');
  writeFileSync(answersPath, `${rec.id} y\n`);
  const out = await runSweep({ cwd: dir, answers: answersPath });
  assert.match(out, /No stale items to sweep/);
  assert.equal(store.findById(rec.id)?.state, 'active');
});

test('Codex R2 regression: world/group-writable probe trustfile is rejected (fails closed)', async () => {
  const { chmodSync } = await import('node:fs');
  const dir = await makeTempProject();
  const trustDir = await makeTempProject();
  const trustfile = join(trustDir, 'trust.json');
  process.env.MEMSPEC_PROBE_TRUST_FILE = trustfile;
  try {
    new MemspecStore(dir).init();
    writeFileSync(join(dir, 'val.txt'), 'ok\n');
    const rec = runRemember('fact', 'Perm check probe', { cwd: dir, body: 'Body', source: 'agent' });
    runProbe(rec.id, { cwd: dir, set: 'cat val.txt' });
    assert.equal(runProbe(rec.id, { cwd: dir }).status, 'ok');
    chmodSync(trustfile, 0o666);
    const untrusted = runProbe(rec.id, { cwd: dir });
    assert.equal(untrusted.status, 'untrusted');
  } finally {
    delete process.env.MEMSPEC_PROBE_TRUST_FILE;
  }
});

test('Panel regression: truncated PEM private key body is scrubbed from distilled digests', () => {
  const truncated = 'log:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAz9x1234567890abcdef\n9876543210fedcbaMIIEpAIBAAKCAQEAz9x\n\nnext line safe';
  const redacted = redactSecrets(truncated);
  assert.equal(redacted.includes('MIIEpAIBAAKCAQEAz9x'), false, 'base64 key body must be scrubbed');
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /next line safe/);
});

test('Panel regression: searching an uninitialized directory never conjures a phantom .memspec/', async () => {
  const dir = await makeTempProject();
  const store = new MemspecStore(dir);
  assert.equal(existsSync(store.root), false);
  const hits = store.search('anything', {});
  assert.deepEqual(hits, []);
  assert.equal(existsSync(store.root), false, 'read path must never create .memspec/');
});

test('Panel regression: active local orphan can be retracted even after its read-only twin moved to archive', async () => {
  const base = await makeTempProject();
  const personal = join(base, 'personal');
  const team = join(base, 'team');
  mkdirSync(personal, { recursive: true });
  mkdirSync(team, { recursive: true });

  const tStore = new MemspecStore(team);
  tStore.init();
  const pStore = new MemspecStore(personal);
  pStore.init();
  writeFileSync(
    pStore.configPath,
    [
      'stores:',
      '  - name: team',
      `    path: ${team}/.memspec`,
      '    priority: 10',
      '    writable: false',
      '  - name: personal',
      `    path: ${personal}/.memspec`,
      '    priority: 0',
      '    writable: true',
      '',
    ].join('\n'),
  );

  const rec = runRemember('fact', 'Promoted then archived in team', { cwd: team, body: 'Team fact.', source: 'agent' });
  const teamFile = join(tStore.root, 'memory', 'facts', `${rec.id}.md`);
  const personalFile = join(pStore.root, 'memory', 'facts', `${rec.id}.md`);
  mkdirSync(dirname(personalFile), { recursive: true });
  writeFileSync(personalFile, readFileSync(teamFile, 'utf8'));

  // Team retracts its copy into team/.memspec/archive/.
  runSupersede(rec.id, { cwd: team, reason: 'retired upstream', source: 'agent' });
  assert.equal(existsSync(join(tStore.root, 'archive', `${rec.id}.md`)), true);

  // Personal can still retract its orphaned active local copy.
  runSupersede(rec.id, { cwd: personal, reason: 'clean up local orphan', source: 'agent' });
  assert.equal(existsSync(personalFile), false);
  assert.equal(existsSync(join(pStore.root, 'archive', `${rec.id}.md`)), true);
});
