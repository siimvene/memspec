import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { makeTempProject, REPO_ROOT, runCli } from './helpers.js';
import { McpSession } from './mcp-session.js';
import { buildStatusReport } from '../src/commands/status.js';
import { MemspecStore } from '../src/lib/store.js';
import { computeUsageStats, computeUsageStatsAcross } from '../src/lib/usage-stats.js';
import type { MemoryFrontmatter } from '../src/lib/types.js';

/**
 * F1 — usage receipts with outcomes. Covers:
 *  - extended usage.jsonl row shape (query, session, rank, surface)
 *  - `memspec outcome` CLI + `memspec_outcome` MCP tool
 *  - `supersede` auto-emitting a `corrected` outcome for every id it collapses
 *  - Cold / Promotion-candidates derivation over a hand-written usage/outcomes fixture
 */

async function firstId(stdout: string): Promise<string> {
  const match = stdout.match(/Created \w+ memory (ms_[0-9A-Z]+)/);
  if (!match) throw new Error(`could not find created id in: ${stdout}`);
  return match[1];
}

function seedItem(project: string, opts: {
  title: string;
  createdDaysAgo: number;
  kind?: 'claim' | 'observation';
  type?: 'fact' | 'decision' | 'procedure';
  verified_with?: MemoryFrontmatter['verified_with'];
}): string {
  const store = new MemspecStore(project);
  const id = `ms_${ulid()}`;
  const created = new Date(Date.now() - opts.createdDaysAgo * 24 * 60 * 60 * 1000).toISOString();
  const kind = opts.kind ?? 'claim';
  store.writeItem({
    id,
    kind,
    state: 'active',
    created,
    source: 'test',
    tags: [],
    check_by: 'never',
    ...(kind === 'claim' ? { type: opts.type ?? 'fact' } : {}),
    ...(opts.verified_with ? { verified_with: opts.verified_with } : {}),
    title: opts.title,
    body: 'body text',
  });
  return id;
}

test('search logs usage rows with query, session, rank, and surface', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  await runCli(['remember', 'fact', 'Auth uses JWT', '--cwd', target, '--source', 'test']);

  await runCli(['search', 'JWT', '--cwd', target], undefined, { MEMSPEC_SESSION_ID: 'sess-usage-1' });

  const raw = await readFile(join(target, '.memspec', 'usage.jsonl'), 'utf8');
  const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].query, 'JWT');
  assert.equal(rows[0].session, 'sess-usage-1');
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[0].surface, 'cli');
  assert.ok(typeof rows[0].retrieved_at === 'string');
});

test('MCP search stamps surface "mcp" on its usage rows', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  await runCli(['remember', 'fact', 'Postgres is the datastore', '--cwd', target, '--source', 'test']);

  const session = new McpSession([join(REPO_ROOT, 'src/mcp.ts'), '--cwd', target]);
  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'memspec-test', version: '0.0.0' },
    });
    session.notify('notifications/initialized', {});
    const res = await session.request('tools/call', { name: 'memspec_search', arguments: { query: 'Postgres' } });
    assert.equal(res.error, undefined);
  } finally {
    await session.close();
  }

  const raw = await readFile(join(target, '.memspec', 'usage.jsonl'), 'utf8');
  const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].surface, 'mcp');
});

test('outcome command appends a row and rejects an unknown outcome / unknown id', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  const created = await runCli(['remember', 'fact', 'Some fact', '--cwd', target, '--source', 'test']);
  const id = await firstId(created.stdout);

  const result = await runCli(['outcome', id, 'useful', '--cwd', target, '--note', 'helped a lot', '--source', 'tester']);
  assert.match(result.stdout, /Recorded outcome "useful"/);

  const raw = await readFile(join(target, '.memspec', 'outcomes.jsonl'), 'utf8');
  const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].outcome, 'useful');
  assert.equal(rows[0].note, 'helped a lot');
  assert.equal(rows[0].source, 'tester');
  assert.ok(typeof rows[0].at === 'string');

  await assert.rejects(() => runCli(['outcome', id, 'bogus-outcome', '--cwd', target]));
  await assert.rejects(() => runCli(['outcome', 'ms_00000000000000000000000000', 'useful', '--cwd', target]));
});

test('MCP memspec_outcome records an outcome without mutating the memory file', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  const created = await runCli(['remember', 'fact', 'Some other fact', '--cwd', target, '--source', 'test']);
  const id = await firstId(created.stdout);
  const factsDir = join(target, '.memspec', 'memory', 'facts');
  const before = await readFile(join(factsDir, `${id}.md`), 'utf8');

  const session = new McpSession([join(REPO_ROOT, 'src/mcp.ts'), '--cwd', target]);
  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'memspec-test', version: '0.0.0' },
    });
    session.notify('notifications/initialized', {});
    const res = await session.request('tools/call', { name: 'memspec_outcome', arguments: { id, outcome: 'dead_end', note: 'wrong answer' } });
    assert.equal(res.error, undefined);
  } finally {
    await session.close();
  }

  const raw = await readFile(join(target, '.memspec', 'outcomes.jsonl'), 'utf8');
  const rows = raw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].outcome, 'dead_end');

  const after = await readFile(join(factsDir, `${id}.md`), 'utf8');
  assert.equal(after, before, 'recording an outcome must never mutate the memory record');
});

test('supersede records a "corrected" outcome for every id it collapses (replace, retract, and merge branches)', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);

  const retractId = await firstId((await runCli(['remember', 'fact', 'Retract me', '--cwd', target, '--source', 'test'])).stdout);
  await runCli(['supersede', retractId, '--cwd', target, '--reason', 'no longer true']);

  const replaceId = await firstId((await runCli(['remember', 'fact', 'Replace me', '--cwd', target, '--source', 'test'])).stdout);
  await runCli(['supersede', replaceId, '--cwd', target, '--reason', 'stale', '--body', 'Replacement body']);

  const survivorId = await firstId((await runCli(['remember', 'fact', 'Survivor', '--cwd', target, '--source', 'test'])).stdout);
  const mergeId = await firstId((await runCli(['remember', 'fact', 'Duplicate', '--cwd', target, '--source', 'test'])).stdout);
  await runCli(['supersede', survivorId, '--cwd', target, '--reason', 'dup', '--merge-from', mergeId]);

  const raw = await readFile(join(target, '.memspec', 'outcomes.jsonl'), 'utf8');
  const rows = raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const byId = new Map(rows.map((r) => [r.id, r]));

  for (const id of [retractId, replaceId, mergeId]) {
    assert.ok(byId.has(id), `expected a corrected outcome for ${id}`);
    assert.equal(byId.get(id).outcome, 'corrected');
  }
  assert.ok(!byId.has(survivorId), 'the survivor itself is not superseded and gets no outcome row');
});

// --- Panel remediation: #26, #27 -------------------------------------------

test('#26: a CLI search with no session env carries no session (no per-process id), so two invocations never read as two sessions', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  const id = await firstId((await runCli(['remember', 'fact', 'Session-less fact', '--cwd', target, '--source', 'test'])).stdout);
  const noSession = { MEMSPEC_SESSION_ID: '', CLAUDE_SESSION_ID: '' };

  await runCli(['search', 'Session-less', '--cwd', target], undefined, noSession);
  await runCli(['search', 'Session-less', '--cwd', target], undefined, noSession);
  const rows = (await readFile(join(target, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.session, undefined);
    assert.equal(row.surface, 'cli');
  }
  assert.equal(computeUsageStats(join(target, '.memspec')).get(id)?.sessions, 0);

  // A real harness id is honoured, and so is the outcome log's session.
  await runCli(['search', 'Session-less', '--cwd', target], undefined, { MEMSPEC_SESSION_ID: '', CLAUDE_SESSION_ID: 'harness-1' });
  await runCli(['outcome', id, 'useful', '--cwd', target], undefined, noSession);
  const usage = (await readFile(join(target, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(usage[2].session, 'harness-1');
  const outcomes = (await readFile(join(target, '.memspec', 'outcomes.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(outcomes[0].session, undefined);

  // The status text says what a session is.
  const status = await runCli(['status', '--cwd', target]);
  assert.match(status.stdout, /counts distinct real session ids .*CLI searches without one carry no session and never count/);
});

test('#26: the MCP server labels its rows mcp:<pid> — one session per server process, not per call', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  await runCli(['remember', 'fact', 'Server-side fact', '--cwd', target, '--source', 'test']);

  const session = new McpSession([join(REPO_ROOT, 'src/mcp.ts'), '--cwd', target], { MEMSPEC_SESSION_ID: '', CLAUDE_SESSION_ID: '' });
  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'memspec-test', version: '0.0.0' },
    });
    session.notify('notifications/initialized', {});
    await session.request('tools/call', { name: 'memspec_search', arguments: { query: 'Server-side' } });
    await session.request('tools/call', { name: 'memspec_search', arguments: { query: 'Server-side' } });
  } finally {
    await session.close();
  }
  const rows = (await readFile(join(target, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.match(rows[0].session, /^mcp:\d+$/);
  assert.equal(rows[0].session, rows[1].session, 'same server process, same session');
});

test('#27: context logs surfaced records with surface "context", into the layer that owns each record', async () => {
  const base = await makeTempProject();
  const home = join(base, 'home');
  const team = join(base, 'team');
  await runCli(['init', '--cwd', home]);
  await runCli(['init', '--cwd', team]);
  const personalId = await firstId((await runCli(['remember', 'fact', 'Personal boot fact', '--cwd', home, '--source', 'test'])).stdout);
  const teamId = await firstId((await runCli(['remember', 'fact', 'Team boot fact', '--cwd', team, '--source', 'test'])).stdout);
  await writeFile(join(home, '.memspec', 'config.yaml'), [
    'stores:',
    '  - name: personal', '    path: ~/.memspec', '    priority: 10', '    writable: true',
    '  - name: team', `    path: ${join(team, '.memspec')}`, '    priority: 0', '    writable: false',
    '',
  ].join('\n'));

  const out = await runCli(['context', '--cwd', home], undefined, { HOME: home, MEMSPEC_SESSION_ID: 'boot-1' });
  assert.match(out.stdout, /Personal boot fact/);
  assert.match(out.stdout, /Team boot fact/);

  const personalRows = (await readFile(join(home, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const teamRows = (await readFile(join(team, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(personalRows.map((r) => r.id), [personalId]);
  assert.deepEqual(teamRows.map((r) => r.id), [teamId], 'the team record is logged into the team store, not the primary');
  for (const row of [...personalRows, ...teamRows]) {
    assert.equal(row.surface, 'context');
    assert.equal(row.session, 'boot-1');
    assert.equal(row.query, undefined);
  }

  // status against the team store now sees the retrieval.
  const teamStats = computeUsageStats(join(team, '.memspec')).get(teamId);
  assert.ok(teamStats?.last_referenced, 'team store has a receipt for its own record');
  assert.equal(teamStats?.sessions, 1);
});

test('status Cold and Promotion candidates derive from a hand-written usage.jsonl/outcomes.jsonl', async () => {
  const target = await makeTempProject();
  await runCli(['init', '--cwd', target]);
  const storeRoot = join(target, '.memspec');

  const daysAgoIso = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

  const coldNeverRetrieved = seedItem(target, { title: 'Cold never retrieved', createdDaysAgo: 40 });
  const coldStaleRef = seedItem(target, { title: 'Cold stale reference', createdDaysAgo: 90 });
  const freshFact = seedItem(target, { title: 'Fresh fact', createdDaysAgo: 5 });
  const recentlyReferencedOld = seedItem(target, { title: 'Old but recently referenced', createdDaysAgo: 100 });

  const promoObservation = seedItem(target, { title: 'Promo observation', createdDaysAgo: 3, kind: 'observation' });
  const promoYoungAssertionFact = seedItem(target, { title: 'Promo young assertion fact', createdDaysAgo: 5, verified_with: 'assertion' });
  const oneSessionFact = seedItem(target, { title: 'Only one session', createdDaysAgo: 5, verified_with: 'assertion' });
  const deadEndFact = seedItem(target, { title: 'Has a dead end', createdDaysAgo: 5, verified_with: 'assertion' });
  const oldAssertionFact = seedItem(target, { title: 'Too old for promotion', createdDaysAgo: 20, verified_with: 'assertion' });
  const anchoredFact = seedItem(target, { title: 'Anchored, not assertion', createdDaysAgo: 5, verified_with: 'anchor' });

  const usageLines = [
    { id: coldStaleRef, retrieved_at: daysAgoIso(70), session: 's1' },
    { id: recentlyReferencedOld, retrieved_at: daysAgoIso(10), session: 's1' },
    { id: promoObservation, retrieved_at: daysAgoIso(2), session: 'sA' },
    { id: promoObservation, retrieved_at: daysAgoIso(1), session: 'sB' },
    { id: promoYoungAssertionFact, retrieved_at: daysAgoIso(2), session: 'sA' },
    { id: promoYoungAssertionFact, retrieved_at: daysAgoIso(1), session: 'sB' },
    { id: oneSessionFact, retrieved_at: daysAgoIso(1), session: 'sA' },
    { id: deadEndFact, retrieved_at: daysAgoIso(2), session: 'sA' },
    { id: deadEndFact, retrieved_at: daysAgoIso(1), session: 'sB' },
    { id: oldAssertionFact, retrieved_at: daysAgoIso(2), session: 'sA' },
    { id: oldAssertionFact, retrieved_at: daysAgoIso(1), session: 'sB' },
    { id: anchoredFact, retrieved_at: daysAgoIso(2), session: 'sA' },
    { id: anchoredFact, retrieved_at: daysAgoIso(1), session: 'sB' },
  ];
  await writeFile(join(storeRoot, 'usage.jsonl'), `${usageLines.map((l) => JSON.stringify(l)).join('\n')}\n`);

  const outcomeLines = [
    { id: deadEndFact, outcome: 'dead_end', at: daysAgoIso(1) },
  ];
  await writeFile(join(storeRoot, 'outcomes.jsonl'), `${outcomeLines.map((l) => JSON.stringify(l)).join('\n')}\n`);

  const { report } = buildStatusReport({ cwd: target });
  const coldIds = report.cold.map((c) => c.id);
  const promoIds = report.promotion_candidates.map((c) => c.id);

  assert.ok(coldIds.includes(coldNeverRetrieved), 'never retrieved + created > 30d ago => cold');
  assert.ok(coldIds.includes(coldStaleRef), 'last referenced 70 days ago => cold');
  assert.ok(!coldIds.includes(freshFact), 'created only 5 days ago => not cold regardless of retrieval');
  assert.ok(!coldIds.includes(recentlyReferencedOld), 'referenced 10 days ago => not cold despite being old');

  assert.ok(promoIds.includes(promoObservation), 'active observation, 2 sessions, no dead_end => candidate');
  assert.ok(promoIds.includes(promoYoungAssertionFact), 'young assertion fact, 2 sessions, no dead_end => candidate');
  assert.ok(!promoIds.includes(oneSessionFact), 'only 1 distinct session => not a candidate');
  assert.ok(!promoIds.includes(deadEndFact), 'has a dead_end outcome => not a candidate');
  assert.ok(!promoIds.includes(oldAssertionFact), 'created 20 days ago => outside the 14-day window');
  assert.ok(!promoIds.includes(anchoredFact), 'witness is anchor, not assertion => not a candidate');

  const text = await runCli(['status', '--cwd', target]);
  assert.match(text.stdout, /## Cold/);
  assert.match(text.stdout, /## Promotion candidates/);
  assert.match(text.stdout, /candidates only, nothing auto-promoted/);
});

test('#27: search logs a team-layer hit into the team store usage.jsonl, not the primary', async () => {
  const base = await makeTempProject();
  const home = join(base, 'home');
  const team = join(base, 'team');
  await runCli(['init', '--cwd', home]);
  await runCli(['init', '--cwd', team]);
  const personalId = await firstId((await runCli(['remember', 'fact', 'Personal search fact about widgets', '--cwd', home, '--source', 'test'])).stdout);
  const teamId = await firstId((await runCli(['remember', 'fact', 'Team search fact about widgets', '--cwd', team, '--source', 'test'])).stdout);
  await writeFile(join(home, '.memspec', 'config.yaml'), [
    'stores:',
    '  - name: personal', '    path: ~/.memspec', '    priority: 10', '    writable: true',
    '  - name: team', `    path: ${join(team, '.memspec')}`, '    priority: 0', '    writable: false',
    '',
  ].join('\n'));

  await runCli(['search', 'widgets', '--cwd', home], undefined, { HOME: home, MEMSPEC_SESSION_ID: 'search-layer-1' });

  const personalRows = (await readFile(join(home, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  const teamRows = (await readFile(join(team, '.memspec', 'usage.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));

  assert.ok(personalRows.some((r) => r.id === personalId), 'personal hit logged in the personal store');
  assert.ok(!personalRows.some((r) => r.id === teamId), 'team hit must NOT be logged in the personal store');
  assert.ok(teamRows.some((r) => r.id === teamId), 'team hit logged in the team store, not the primary');
  for (const row of [...personalRows, ...teamRows]) {
    assert.equal(row.query, 'widgets');
    assert.equal(row.surface, 'cli');
    assert.equal(row.session, 'search-layer-1');
  }
});

// BACKLOG #4 — the receipts #27 moved into the owning layer were still read
// from the primary alone, so a team-layer record never showed them.

/** A personal store layered over a read-only team store, as the #27 tests build it. */
async function makeLayeredView(): Promise<{ home: string; team: string }> {
  const base = await makeTempProject();
  const home = join(base, 'home');
  const team = join(base, 'team');
  await runCli(['init', '--cwd', home]);
  await runCli(['init', '--cwd', team]);
  await writeFile(join(home, '.memspec', 'config.yaml'), [
    'stores:',
    '  - name: personal', '    path: ~/.memspec', '    priority: 10', '    writable: true',
    '  - name: team', `    path: ${join(team, '.memspec')}`, '    priority: 0', '    writable: false',
    '',
  ].join('\n'));
  return { home, team };
}

test('BACKLOG #4: a team-layer hit carries last_referenced and sessions on the next search through the view', async () => {
  const { home, team } = await makeLayeredView();
  const teamId = await firstId((await runCli(['remember', 'fact', 'Team fact about gaskets', '--cwd', team, '--source', 'test'])).stdout);

  await runCli(['search', 'gaskets', '--cwd', home], undefined, { HOME: home, MEMSPEC_SESSION_ID: 'layer-read-1' });
  const second = await runCli(['search', 'gaskets', '--cwd', home, '--json'], undefined, { HOME: home, MEMSPEC_SESSION_ID: 'layer-read-2' });

  const rows = (JSON.parse(second.stdout) as { results: Array<{ id: string; last_referenced?: string; sessions?: number }> }).results;
  const row = rows.find((r) => r.id === teamId);
  assert.ok(row, 'the team record is a hit through the layered view');
  assert.ok(row.last_referenced, 'the receipt written into the team store is read back');
  assert.equal(row.sessions, 1, 'the first search is the one session on record when the second one reads');
});

test('BACKLOG #4: memspec_get reports the receipts of a team-layer record', async () => {
  const { home, team } = await makeLayeredView();
  const teamId = await firstId((await runCli(['remember', 'fact', 'Team fact about flanges', '--cwd', team, '--source', 'test'])).stdout);
  await runCli(['search', 'flanges', '--cwd', home], undefined, { HOME: home, MEMSPEC_SESSION_ID: 'layer-get-1' });

  const session = new McpSession([join(REPO_ROOT, 'src/mcp.ts'), '--cwd', home], { HOME: home });
  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memspec-layered-usage-test', version: '0.0.0' },
    });
    session.notify('notifications/initialized', {});
    const call = await session.request('tools/call', { name: 'memspec_get', arguments: { id: teamId } });
    assert.equal(call.error, undefined);
    const parsed = JSON.parse((call.result as { content: Array<{ text: string }> }).content[0].text) as {
      id: string; last_referenced?: string; sessions?: number;
    };
    assert.equal(parsed.id, teamId);
    assert.ok(parsed.last_referenced, 'the receipt in the team store reaches memspec_get');
    assert.equal(parsed.sessions, 1);
  } finally {
    await session.close();
  }
});

test('BACKLOG #4: the boot list ranks a team-layer record by the receipts in its own layer', async () => {
  const { home, team } = await makeLayeredView();
  const oftenUsed = seedItem(team, { title: 'Team fact retrieved often', createdDaysAgo: 10 });
  seedItem(team, { title: 'Team fact nobody retrieves', createdDaysAgo: 1 });
  const order = (stdout: string): [number, number] =>
    [stdout.indexOf('Team fact retrieved often'), stdout.indexOf('Team fact nobody retrieves')];

  // Same type, no receipts: the record witnessed nine days later ranks first.
  const [oldBefore, freshBefore] = order((await runCli(['context', '--cwd', home], undefined, { HOME: home })).stdout);
  assert.ok(oldBefore >= 0 && freshBefore >= 0, 'both team records are in the boot list');
  assert.ok(freshBefore < oldBefore, 'without receipts freshness decides');

  // Fifteen retrievals in the window double a score (usage_boost 2.0); nine
  // days of a 45-day half-life cost 13%. The receipts sit in the TEAM store.
  const at = new Date().toISOString();
  await writeFile(
    join(team, '.memspec', 'usage.jsonl'),
    Array.from({ length: 15 }, () => JSON.stringify({ id: oftenUsed, retrieved_at: at })).join('\n') + '\n',
  );
  const [oldAfter, freshAfter] = order((await runCli(['context', '--cwd', home], undefined, { HOME: home })).stdout);
  assert.ok(oldAfter >= 0 && freshAfter >= 0);
  assert.ok(oldAfter < freshAfter, 'the receipts in the team store lift the record the team keeps retrieving');
});

test('BACKLOG #4: computeUsageStatsAcross joins the logs — a session in two of them counts once, a store named twice is read once', async () => {
  const base = await makeTempProject();
  const owner = join(base, 'owner', '.memspec');
  const primary = join(base, 'primary', '.memspec');
  await mkdir(owner, { recursive: true });
  await mkdir(primary, { recursive: true });
  const id = `ms_${ulid()}`;
  const row = (retrieved_at: string, session: string): string => JSON.stringify({ id, retrieved_at, session });
  // The owning layer holds the receipts written since 0.11; the primary holds
  // an older row for the same record (before #27 every hit was logged there)
  // and the outcome, which is still written into the primary.
  await writeFile(join(owner, 'usage.jsonl'), [row('2026-11-02T10:00:00.000Z', 's1'), row('2026-11-03T10:00:00.000Z', 's2')].join('\n') + '\n');
  await writeFile(join(primary, 'usage.jsonl'), row('2026-10-01T10:00:00.000Z', 's1') + '\n');
  await writeFile(join(primary, 'outcomes.jsonl'), JSON.stringify({ id, outcome: 'dead_end', at: '2026-11-03T11:00:00.000Z' }) + '\n');

  const joined = computeUsageStatsAcross([primary, owner, primary]).get(id);
  assert.equal(joined?.last_referenced, '2026-11-03T10:00:00.000Z', 'the latest receipt of any log');
  assert.equal(joined?.sessions, 2, 's1 appears in both logs and is one session');
  assert.equal(joined?.dead_end, 1, 'named twice, the primary still contributes its outcome once');

  // One store on its own reads exactly as before.
  const alone = computeUsageStats(primary).get(id);
  assert.equal(alone?.last_referenced, '2026-10-01T10:00:00.000Z');
  assert.equal(alone?.sessions, 1);
  assert.equal(alone?.dead_end, 1);
  assert.equal(computeUsageStats(owner).get(id)?.dead_end, 0);
});
