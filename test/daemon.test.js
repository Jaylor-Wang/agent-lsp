const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { acquireDaemonClient, getDaemonStatus, stopDaemon } = require('../src/daemon-client');
const {
  computeSessionKey,
  resolveIdleTimeout,
  shouldUseDaemon,
} = require('../src/daemon-protocol');
const { LspDaemonServer } = require('../src/daemon-server');
const { IS_WIN, sleep } = require('../src/utils');

const BIN = path.join(__dirname, '..', 'bin', 'lsp.js');
const MOCK_SERVER = path.join(__dirname, 'fixtures', 'mock-lsp-server.js');

function uniqueSocket(tag) {
  const id = crypto.randomBytes(6).toString('hex');
  if (IS_WIN) return `\\\\.\\pipe\\agent-lsp-test-${tag}-${id}`;
  return path.join(os.tmpdir(), `agent-lsp-test-${tag}-${id}.sock`);
}

function runBin(args, cwd = process.cwd()) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf-8',
    windowsHide: true,
  });
}

test('computeSessionKey is deterministic per (server, rootDir, settings) and isolates changes', () => {
  const s1 = { name: 'vtsls', command: 'vtsls', args: ['--stdio'], settings: { a: 1, b: 2 } };
  const s2 = { name: 'vtsls', command: 'vtsls', args: ['--stdio'], settings: { b: 2, a: 1 } };
  const s3 = { name: 'vtsls', command: 'vtsls', args: ['--stdio'], settings: { a: 99, b: 2 } };

  const k1 = computeSessionKey(s1, 'C:\\Repo\\App', true);
  const k2 = computeSessionKey(s2, 'c:\\repo\\app', true);
  const k3 = computeSessionKey(s3, 'C:\\Repo\\App', true);
  const k4 = computeSessionKey(s1, 'C:\\Repo\\Other', true);

  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test('resolveIdleTimeout and shouldUseDaemon honor CLI flags and config', () => {
  assert.equal(resolveIdleTimeout({ idleTimeout: 12000 }), 12000);
  assert.equal(resolveIdleTimeout({ config: { daemon: { idleTimeout: 90000 } } }), 90000);
  assert.equal(shouldUseDaemon({ noDaemon: true }), false);
  assert.equal(shouldUseDaemon({ config: { daemon: { enabled: false } } }), false);
  assert.equal(shouldUseDaemon({ config: { daemon: { enabled: true } } }), true);
});

test('in-process LspDaemonServer deduplicates concurrent acquires, syncs edited/deleted files, and auto-expires on idle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-daemon-unit-'));
  const endpoint = uniqueSocket('unit');
  const fileA = path.join(tmp, 'a.ts');
  const fileB = path.join(tmp, 'b.ts');
  fs.writeFileSync(fileA, 'export function oldSym() {}\n', 'utf-8');
  fs.writeFileSync(fileB, 'export const temp = 1;\n', 'utf-8');

  const daemon = new LspDaemonServer({
    endpoint,
    defaultIdleTimeoutMs: 400,
    emptyGraceMs: 300,
  });

  const server = {
    name: 'mock',
    command: process.execPath,
    args: [MOCK_SERVER],
    fileTypes: ['.ts'],
    readyTimeout: 1500,
    timeouts: { initialize: 5000, request: 5000 },
  };

  await daemon.start();
  try {
    // 1. Concurrent acquire shares ONE underlying LSP child process PID
    const [c1, c2] = await Promise.all([
      acquireDaemonClient(server, tmp, { daemonSocket: endpoint, idleTimeout: 400 }),
      acquireDaemonClient(server, tmp, { daemonSocket: endpoint, idleTimeout: 400 }),
    ]);
    assert.equal(c1.sessionKey, c2.sessionKey);
    assert.ok(c1.pid > 0);
    assert.equal(c1.pid, c2.pid);

    const sA1 = await c1.syncDocument(fileA);
    assert.equal(sA1.changed, true);
    assert.equal(sA1.version, 1);
    await c1.settle(1000, 50);

    // Sync second file too
    const sB1 = await c1.syncDocument(fileB);
    assert.equal(sB1.opened, true);

    // Unchanged file skips didChange
    const sA2 = await c2.syncDocument(fileA);
    assert.equal(sA2.changed, false);
    assert.equal(sA2.version, 1);

    // Edit fileA on disk + delete fileB on disk -> refreshOpenDocuments & syncDocument detect both
    fs.writeFileSync(fileA, 'export function updatedSym() {} // CLEAN_FILE\n', 'utf-8');
    fs.unlinkSync(fileB);

    const refreshed = await c2.refreshOpenDocuments();
    assert.ok(refreshed >= 1);
    const sA3 = await c2.syncDocument(fileA);
    assert.equal(sA3.version, 2);

    const hover = await c2.request('textDocument/hover', {
      textDocument: { uri: sA3.uri },
      position: { line: 0, character: 16 },
    });
    assert.match(hover.contents.value, new RegExp(`pid=${c1.pid}`));
    assert.match(hover.contents.value, /ver=2/);
    assert.match(hover.contents.value, /closed=1/);
    assert.match(hover.contents.value, /updatedSym/);

    // Release one client normally, abruptly destroy the other socket -> daemon must release leaked lease!
    await c1.close();
    c2.channel.socket.destroy();

    // Wait for idle auto-expiration of session (400ms) + daemon empty grace (300ms)
    const deadline = Date.now() + 3000;
    let status;
    while (Date.now() < deadline) {
      status = await getDaemonStatus({ daemonSocket: endpoint });
      if (!status.running) break;
      await sleep(80);
    }
    assert.equal(status.running, false, 'daemon should auto-exit after session idle expiry');
  } finally {
    await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detached background daemon CLI workflow: reuses warm PID, syncs edits, supports status/stop', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-daemon-e2e-'));
  const endpoint = uniqueSocket('e2e');
  const sampleFile = path.join(tmp, 'sample.ts');
  const cfgPath = path.join(tmp, 'mock-lsp.json');

  fs.writeFileSync(sampleFile, 'export function alpha() {}\n', 'utf-8');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      daemon: { enabled: true, idleTimeout: 60000 },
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

  try {
    // 1. First CLI invocation spawns detached daemon and warms LSP session
    const h1 = runBin(
      ['hover', `${sampleFile}:1`, '--config', cfgPath, '--daemon-socket', endpoint, '--json'],
      tmp,
    );
    assert.equal(h1.status, 0, h1.stderr);
    const h1Json = JSON.parse(h1.stdout);
    const pidMatch1 = h1Json.contents.match(/pid=(\d+)/);
    assert.ok(pidMatch1, `expected pid in hover: ${h1Json.contents}`);
    assert.match(h1Json.contents, /ver=1/);

    // 2. daemon status reports running daemon + 1 warm session with matching PID
    const st = runBin(['daemon', 'status', '--daemon-socket', endpoint, '--json'], tmp);
    assert.equal(st.status, 0);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.running, true);
    assert.equal(stJson.sessions.length, 1);
    assert.equal(stJson.sessions[0].warmed, true);
    assert.equal(String(stJson.sessions[0].pid), pidMatch1[1]);

    // 3. Edit file on disk -> 2nd invocation reuses SAME PID, sends didChange (ver=2), clears diagnostics!
    fs.writeFileSync(sampleFile, 'export function beta() {} // CLEAN_FILE\n', 'utf-8');

    const h2 = runBin(
      ['hover', `${sampleFile}:1`, '--config', cfgPath, '--daemon-socket', endpoint, '--json'],
      tmp,
    );
    assert.equal(h2.status, 0, h2.stderr);
    const h2Json = JSON.parse(h2.stdout);
    const pidMatch2 = h2Json.contents.match(/pid=(\d+)/);
    assert.equal(pidMatch2[1], pidMatch1[1], 'second invocation must reuse the same warm LSP PID');
    assert.match(h2Json.contents, /ver=2/);
    assert.match(h2Json.contents, /beta/);

    const diagClean = runBin(
      ['diag', sampleFile, '--config', cfgPath, '--daemon-socket', endpoint, '--json'],
      tmp,
    );
    assert.equal(diagClean.status, 0);
    const diagJson = JSON.parse(diagClean.stdout);
    assert.equal(diagJson.total, 0);
    assert.equal(diagJson.errors, 0);

    // 4. daemon stop cleanly terminates daemon & child LSP server
    const stopRes = runBin(['daemon', 'stop', '--daemon-socket', endpoint, '--json'], tmp);
    assert.equal(stopRes.status, 0);
    const stopJson = JSON.parse(stopRes.stdout);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.sessionsClosed, 1);

    const stAfter = runBin(['daemon', 'status', '--daemon-socket', endpoint, '--json'], tmp);
    assert.equal(stAfter.status, 0);
    assert.equal(JSON.parse(stAfter.stdout).running, false);
  } finally {
    stopDaemon({ daemonSocket: endpoint }).catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LspDaemonServer serializes biome lsp-proxy startups across distinct rootDirs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-daemon-serial-'));
  const d1 = path.join(tmp, 'd1');
  const d2 = path.join(tmp, 'd2');
  const logFile = path.join(tmp, 'events.log');
  fs.mkdirSync(d1, { recursive: true });
  fs.mkdirSync(d2, { recursive: true });
  const endpoint = uniqueSocket('serial');

  const daemon = new LspDaemonServer({ endpoint, defaultIdleTimeoutMs: 5000, emptyGraceMs: 200 });
  const server = {
    name: 'biome',
    command: process.execPath,
    args: [MOCK_SERVER, 'lsp-proxy', '--init-delay=120', `--log-file=${logFile}`],
    fileTypes: ['.json'],
    timeouts: { initialize: 5000, request: 5000 },
  };

  await daemon.start();
  try {
    const [c1, c2] = await Promise.all([
      acquireDaemonClient(server, d1, { daemonSocket: endpoint }),
      acquireDaemonClient(server, d2, { daemonSocket: endpoint }),
    ]);
    await Promise.all([c1.close(), c2.close()]);

    const events = fs
      .readFileSync(logFile, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((e) => e.event),
      ['init-start', 'init-end', 'init-start', 'init-end'],
    );
    assert.equal(daemon.startQueues.size, 0);
  } finally {
    await daemon.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
