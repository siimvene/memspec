import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installClaudeCodeHooks } from '../src/commands/init.js';
import { MemspecStore } from '../src/lib/store.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK_PATH = join(REPO_ROOT, 'hooks', 'memspec-session-start.js');
const require = createRequire(import.meta.url);
const hookMod = require(HOOK_PATH) as {
  resolveCliScript: (opts?: Record<string, unknown>) => string | null;
  spawnMemspec: (
    args: string[],
    options: Record<string, unknown>,
    deps?: Record<string, unknown>,
  ) => { error?: NodeJS.ErrnoException; status: number | null; stdout: string; stderr: string };
};

test('resolveCliScript (win32): resolves via Path entry containing memspec.cmd and ignores relative PATH segments', () => {
  const files = new Set([
    'C:\\Users\\alice\\npm-global\\memspec.cmd',
    'C:\\Users\\alice\\npm-global\\node_modules\\memspec\\dist\\cli.js',
    '.\\memspec.cmd',
    '.\\node_modules\\memspec\\dist\\cli.js',
  ]);
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '.;"C:\\Users\\alice\\npm-global"' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: null,
    isFile: (p: string) => files.has(p),
  });
  assert.equal(resolved, 'C:\\Users\\alice\\npm-global\\node_modules\\memspec\\dist\\cli.js');
});

test('resolveCliScript (win32): resolves sibling node_modules next to node.exe', () => {
  const target = 'C:\\Program Files\\nodejs\\node_modules\\memspec\\dist\\cli.js';
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: null,
    isFile: (p: string) => p === target,
  });
  assert.equal(resolved, target);
});

test('resolveCliScript (win32): resolves default %APPDATA%\\npm prefix (case-insensitive env key)', () => {
  const target = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\memspec\\dist\\cli.js';
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '', AppData: 'C:\\Users\\alice\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: null,
    isFile: (p: string) => p === target,
  });
  assert.equal(resolved, target);
});

test('resolveCliScript (win32): falls back to stamped installedCliPath when PATH and prefixes miss', () => {
  const stamped = 'C:\\Users\\alice\\.volta\\tools\\image\\packages\\memspec\\node_modules\\memspec\\dist\\cli.js';
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '' },
    execPath: 'C:\\Users\\alice\\.volta\\tools\\image\\node\\24.0.0\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: stamped,
    isFile: (p: string) => p === stamped,
  });
  assert.equal(resolved, stamped);
});

test('resolveCliScript (win32): prefers stamped installedCliPath over older global execPath/%APPDATA% installs', () => {
  const stamped = 'C:\\Users\\alice\\.volta\\tools\\image\\packages\\memspec\\node_modules\\memspec\\dist\\cli.js';
  const oldExec = 'C:\\Program Files\\nodejs\\node_modules\\memspec\\dist\\cli.js';
  const oldAppData = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\memspec\\dist\\cli.js';
  const files = new Set([stamped, oldExec, oldAppData]);
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '', APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: stamped,
    isFile: (p: string) => files.has(p),
  });
  assert.equal(resolved, stamped);
});

test('resolveCliScript (win32): parses pnpm memspec.cmd shim target when stamped path was pruned on upgrade', () => {
  const shim = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\memspec.cmd';
  const target = 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\node_modules\\memspec\\dist\\cli.js';
  const files = new Set([shim, target]);
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: 'C:\\Users\\alice\\AppData\\Local\\pnpm' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\memspec@0.14.0\\node_modules\\memspec\\dist\\cli.js',
    isFile: (p: string) => files.has(p),
    readFile: (p: string) => (p === shim ? '@echo off\r\n"%dp0%\\global\\5\\node_modules\\memspec\\dist\\cli.js" %*\r\n' : null),
  });
  assert.equal(resolved, target);
});

test('resolveCliScript (win32): resolves known local paths without probing disconnected PATH drives', () => {
  const probed: string[] = [];
  const stamped = 'C:\\Users\\alice\\.volta\\tools\\image\\packages\\memspec\\node_modules\\memspec\\dist\\cli.js';
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { PATH: 'Z:\\disconnected-share\\bin;C:\\other' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: stamped,
    isFile: (p: string) => {
      probed.push(p);
      return p === stamped;
    },
  });
  assert.equal(resolved, stamped);
  assert.equal(
    probed.some((p) => p.startsWith('Z:\\')),
    false,
    `must not probe Z:\\ on PATH before known local candidates: ${probed.join(', ')}`,
  );
});

test('spawnMemspec (win32): invokes node directly with resolved cli.js and never uses shell or bare memspec', () => {
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
  const res = hookMod.spawnMemspec(
    ['context', '--format', 'markdown'],
    { encoding: 'utf8', env: {} },
    {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      resolveCliScript: () => 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\memspec\\dist\\cli.js',
      spawnSync: (cmd: string, args: string[], opts: Record<string, unknown>) => {
        calls.push({ cmd, args, opts });
        return { status: 0, stdout: 'ok', stderr: '' };
      },
    },
  );
  assert.equal(res.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(calls[0].args, [
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\memspec\\dist\\cli.js',
    'context',
    '--format',
    'markdown',
  ]);
  assert.equal(calls[0].opts.shell, undefined);
});

test('spawnMemspec (win32): returns ENOENT cleanly when no cli.js can be resolved', () => {
  let spawned = false;
  const res = hookMod.spawnMemspec(
    ['context'],
    { encoding: 'utf8', env: {} },
    {
      platform: 'win32',
      resolveCliScript: () => null,
      spawnSync: () => {
        spawned = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.equal(spawned, false);
  assert.equal(res.error?.code, 'ENOENT');
});

test('spawnMemspec (posix): tries memspec first, falls back to node+cli.js only on ENOENT', () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const res = hookMod.spawnMemspec(
    ['context'],
    { encoding: 'utf8', env: {} },
    {
      platform: 'darwin',
      execPath: '/usr/local/bin/node',
      resolveCliScript: () => '/usr/local/lib/node_modules/memspec/dist/cli.js',
      spawnSync: (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === 'memspec') {
          return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' };
        }
        return { status: 0, stdout: 'fallback-ok', stderr: '' };
      },
    },
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'fallback-ok');
  assert.deepEqual(calls, [
    { cmd: 'memspec', args: ['context'] },
    { cmd: '/usr/local/bin/node', args: ['/usr/local/lib/node_modules/memspec/dist/cli.js', 'context'] },
  ]);

  // Non-ENOENT failure must not double-spawn.
  const calls2: string[] = [];
  const res2 = hookMod.spawnMemspec(
    ['context'],
    { encoding: 'utf8', env: {} },
    {
      platform: 'linux',
      execPath: '/usr/bin/node',
      resolveCliScript: () => '/usr/lib/node_modules/memspec/dist/cli.js',
      spawnSync: (cmd: string) => {
        calls2.push(cmd);
        return { status: 2, stdout: '', stderr: 'bad args' };
      },
    },
  );
  assert.equal(res2.status, 2);
  assert.deepEqual(calls2, ['memspec']);
});

test('resolveCliScript (win32): skips UNC shares and root-relative PATH entries without statting them', () => {
  const probed: string[] = [];
  const target = 'C:\\Users\\alice\\npm-global\\node_modules\\memspec\\dist\\cli.js';
  const files = new Set(['C:\\Users\\alice\\npm-global\\memspec.cmd', target]);
  const resolved = hookMod.resolveCliScript({
    platform: 'win32',
    env: { Path: '\\\\slow-server\\share\\bin;\\root-rel;.;C:\\Users\\alice\\npm-global' },
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    hookDir: 'C:\\Users\\alice\\.claude\\hooks',
    installedCliPath: null,
    isFile: (p: string) => {
      probed.push(p);
      return files.has(p);
    },
  });
  assert.equal(resolved, target);
  assert.equal(
    probed.some((p) => p.startsWith('\\\\') || p.startsWith('\\root-rel') || p.startsWith('.')),
    false,
    `must not probe UNC or non-drive paths: ${probed.join(', ')}`,
  );
});

test('installClaudeCodeHooks stamps dist/cli.js and installed hook works with empty PATH (no pre-built dist required)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'memspec-hook-issue17-'));
  try {
    const home = join(dir, 'home');
    const claudeDir = join(home, '.claude');
    const projectDir = join(dir, 'project');
    const pkgDir = join(dir, 'pkg');
    const pkgHooksDir = join(pkgDir, 'hooks');
    const pkgDistDir = join(pkgDir, 'dist');
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(pkgHooksDir, { recursive: true });
    mkdirSync(pkgDistDir, { recursive: true });

    copyFileSync(HOOK_PATH, join(pkgHooksDir, 'memspec-session-start.js'));
    const stubCli = join(pkgDistDir, 'cli.js');
    writeFileSync(
      stubCli,
      "process.stdout.write('## Active project memory\\n- Issue 17 hook empty PATH verification marker\\n');\n",
      'utf8',
    );

    const store = new MemspecStore(join(projectDir, '.memspec'));
    store.init();

    installClaudeCodeHooks({}, home, pkgHooksDir);
    const installedHook = join(claudeDir, 'hooks', 'memspec-session-start.js');
    const hookSrc = readFileSync(installedHook, 'utf8');
    assert.ok(
      hookSrc.includes(`const INSTALLED_CLI_PATH = ${JSON.stringify(stubCli)};`),
      'installed hook should have stamped INSTALLED_CLI_PATH',
    );

    const out = execFileSync(process.execPath, [installedHook], {
      input: JSON.stringify({ cwd: projectDir }),
      encoding: 'utf8',
      env: {
        HOME: home,
        USERPROFILE: home,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        PATH: '',
        MEMSPEC_ROOT: join(projectDir, '.memspec'),
      },
    });
    const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
    const ctx = parsed.hookSpecificOutput?.additionalContext ?? '';
    assert.match(ctx, /Issue 17 hook empty PATH verification marker/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
