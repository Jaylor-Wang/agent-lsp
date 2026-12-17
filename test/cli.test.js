const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const pkg = require('../package.json');
const api = require('../src/lsp-cli');

const BIN = path.join(__dirname, '..', 'bin', 'lsp.js');
const MOCK_SERVER = path.join(__dirname, 'fixtures', 'mock-lsp-server.js');

function runBin(args, cwd = process.cwd()) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    windowsHide: true,
  });
}

test('requiring src/lsp-cli.js has no side effects and exposes public API', () => {
  assert.equal(api.VERSION, pkg.version);
  assert.equal(typeof api.parseArgs, 'function');
  assert.equal(typeof api.main, 'function');
  assert.equal(typeof api.LspConnection, 'function');
});

test('parseArgs separates -v (version) from --verbose and validates numeric options', () => {
  const ver = api.parseArgs(['-v']);
  assert.equal(ver.opts.version, true);
  assert.equal(ver.opts.verbose, false);

  const verb = api.parseArgs(['--verbose', 'diag', 'a.ts', '-e', '--json', '--limit=25']);
  assert.equal(verb.opts.verbose, true);
  assert.equal(verb.opts.version, false);
  assert.equal(verb.opts.errorsOnly, true);
  assert.equal(verb.opts.json, true);
  assert.equal(verb.opts.limit, 25);
  assert.deepEqual(verb.positional, ['diag', 'a.ts']);

  assert.throws(() => api.parseArgs(['--limit', 'abc']), /invalid value for --limit/);
  assert.throws(() => api.parseArgs(['--timeout', '-5']), /invalid value for --timeout/);
  assert.throws(() => api.parseArgs(['-s']), /missing value for -s/);
});

test('CLI -v and --version both print version; servers --json emits valid JSON', () => {
  const r1 = runBin(['-v']);
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout.trim(), `agent-lsp v${pkg.version}`);

  const r2 = runBin(['--version']);
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout.trim(), `agent-lsp v${pkg.version}`);

  const r3 = runBin(['servers', '--json']);
  assert.equal(r3.status, 0);
  const parsed = JSON.parse(r3.stdout);
  assert.ok(Array.isArray(parsed));
  assert.ok(parsed.some((s) => s.name === 'vtsls'));
});

test('CLI end-to-end contracts with mock LSP server: diag (-e/--json), def col-1 snap, action -e, rename CRLF & guard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-e2e-'));
  try {
    const sampleFile = path.join(tmp, 'sample.ts');
    fs.writeFileSync(sampleFile, 'export function oldSym() {}\r\nreturn oldSym;\r\n', 'utf-8');

    const cfgPath = path.join(tmp, 'mock-lsp.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        servers: {
          biome: { disabled: true },
          vtsls: { disabled: true },
          mock: {
            command: process.execPath,
            args: [MOCK_SERVER],
            fileTypes: ['.ts'],
            rootMarkers: ['.'],
            readyTimeout: 1500,
            timeouts: { initialize: 5000, request: 5000 },
          },
        },
      }),
      'utf-8',
    );

    // 1. diag --json returns both error & warning and exits 1 (direct one-shot mode via --no-daemon)
    const diagAll = runBin(['diag', sampleFile, '--config', cfgPath, '--no-daemon', '--json'], tmp);
    assert.equal(diagAll.status, 1);
    const diagAllJson = JSON.parse(diagAll.stdout);
    assert.equal(diagAllJson.total, 2);
    assert.equal(diagAllJson.errors, 1);

    // 2. diag -e --json filters strictly to errors only
    const diagErr = runBin(
      ['diag', sampleFile, '--config', cfgPath, '--no-daemon', '-e', '--json'],
      tmp,
    );
    assert.equal(diagErr.status, 1);
    const diagErrJson = JSON.parse(diagErr.stdout);
    assert.equal(diagErrJson.total, 1);
    assert.equal(diagErrJson.errors, 1);
    assert.equal(diagErrJson.diagnostics[0].severity, 'error');

    // 3. def at line 1 without column auto-snaps past "export function" to "oldSym" (col 17)
    const defRes = runBin(
      ['def', `${sampleFile}:1`, '--config', cfgPath, '--no-daemon', '--json'],
      tmp,
    );
    assert.equal(defRes.status, 0);
    const defJson = JSON.parse(defRes.stdout);
    assert.equal(defJson.length, 1);
    assert.equal(defJson[0].col, 17);

    // 4. action -e passes error diagnostics context + quickfix filter
    const actRes = runBin(
      ['action', `${sampleFile}:1`, '--config', cfgPath, '--no-daemon', '-e', '--json'],
      tmp,
    );
    assert.equal(actRes.status, 0);
    const actJson = JSON.parse(actRes.stdout);
    assert.equal(actJson.diagnostics, 1);
    assert.match(actJson.actions[0].title, /1 diags, only=quickfix/);

    // 5. rename dry-run leaves file untouched
    const dryRes = runBin(
      ['rename', `${sampleFile}:1`, 'newSym', '--config', cfgPath, '--no-daemon', '--json'],
      tmp,
    );
    assert.equal(dryRes.status, 0);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.applied, false);
    assert.equal(dryJson.editCount, 2);
    assert.equal(
      fs.readFileSync(sampleFile, 'utf-8'),
      'export function oldSym() {}\r\nreturn oldSym;\r\n',
    );

    // 6. rename --apply with unsupported CreateFile op refuses to mutate disk
    const badApply = runBin(
      [
        'rename',
        `${sampleFile}:1`,
        'UNSUPPORTED_OP',
        '--apply',
        '--config',
        cfgPath,
        '--no-daemon',
      ],
      tmp,
    );
    assert.equal(badApply.status, 1);
    assert.match(badApply.stderr, /unsupported file operation/i);
    assert.equal(
      fs.readFileSync(sampleFile, 'utf-8'),
      'export function oldSym() {}\r\nreturn oldSym;\r\n',
    );

    // 7. rename --apply writes atomically and preserves CRLF
    const applyRes = runBin(
      [
        'rename',
        `${sampleFile}:1`,
        'newSym',
        '--apply',
        '--config',
        cfgPath,
        '--no-daemon',
        '--json',
      ],
      tmp,
    );
    assert.equal(applyRes.status, 0);
    const applyJson = JSON.parse(applyRes.stdout);
    assert.equal(applyJson.applied, true);
    assert.equal(applyJson.editCount, 2);
    assert.equal(
      fs.readFileSync(sampleFile, 'utf-8'),
      'export function newSym() {}\r\nreturn newSym;\r\n',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('diag skips servers whose rootMarkers omit "." when no marker matches', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-skip-'));
  try {
    const jsonFile = path.join(tmp, 'data.json');
    fs.writeFileSync(jsonFile, '{"a": 1}\n', 'utf-8');

    const cfgPath = path.join(tmp, 'lsp.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        servers: {
          biome: {
            command: 'definitely-not-a-real-binary-should-not-run',
            args: ['lsp-proxy'],
            isLinter: true,
            fileTypes: ['.json'],
            rootMarkers: ['biome.json', 'package.json'],
          },
          vtsls: { disabled: true },
        },
      }),
      'utf-8',
    );

    const res = runBin(['diag', jsonFile, '--config', cfgPath, '--no-daemon', '--json'], tmp);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.total, 0);
    assert.equal(parsed.errors, 0);
    assert.deepEqual(parsed.servers, [
      { name: 'biome', status: 'skipped', count: 0, error: 'no matching root marker' },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
