const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { LspConnection, isBiomeLspProxy, withLspClient } = require('../src/lsp-connection');
const { isDebug, setDebug } = require('../src/utils');

const MOCK_SERVER = path.join(__dirname, 'fixtures', 'mock-lsp-server.js');

function frame(obj) {
  const json = JSON.stringify(obj);
  const header = Buffer.from(
    `Content-Length: ${Buffer.byteLength(json, 'utf-8')}\r\n\r\n`,
    'ascii',
  );
  return Buffer.concat([header, Buffer.from(json, 'utf-8')]);
}

test('LspConnection.onData parses split headers, multibyte UTF-8 payloads, and multiple messages', () => {
  const conn = new LspConnection({ command: 'mock' }, process.cwd());
  const received = [];
  conn.dispatch = (msg) => received.push(msg);

  const m1 = { jsonrpc: '2.0', id: 1, result: { text: '你好世界 🚀' } };
  const m2 = { jsonrpc: '2.0', method: 'window/logMessage', params: { message: 'ok' } };
  const combined = Buffer.concat([
    Buffer.from('Malformed-Header: nope\r\n\r\n', 'ascii'),
    frame(m1),
    frame(m2),
  ]);

  // Feed byte-by-byte / tiny chunks to stress framing boundaries
  for (let i = 0; i < combined.length; i += 3) {
    conn.onData(combined.subarray(i, i + 3));
  }

  assert.deepEqual(received, [m1, m2]);
});

test('LspConnection.sectionConfig resolves both nested objects and scalar leaves', () => {
  const conn = new LspConnection(
    {
      command: 'vtsls',
      settings: {
        'typescript.tsserver.maxTsServerMemory': 3072,
        'typescript.preferences.includePackageJsonAutoImports': 'on',
        'vtsls.autoUseWorkspaceTsdk': true,
      },
    },
    process.cwd(),
  );

  assert.deepEqual(conn.sectionConfig('typescript'), {
    tsserver: { maxTsServerMemory: 3072 },
    preferences: { includePackageJsonAutoImports: 'on' },
  });
  assert.equal(conn.sectionConfig('vtsls.autoUseWorkspaceTsdk'), true);
  assert.deepEqual(conn.sectionConfig('vtsls'), { autoUseWorkspaceTsdk: true });
  assert.deepEqual(conn.sectionConfig('unknown'), {});
});

test('LspConnection.onServerNotification does not throw on non-file URIs even when DEBUG is on', () => {
  const conn = new LspConnection({ command: 'mock' }, process.cwd());
  const prev = isDebug();
  setDebug(true);
  try {
    assert.doesNotThrow(() => {
      conn.onServerNotification({
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: 'untitled:Untitled-1',
          diagnostics: [{ message: 'hello' }],
        },
      });
    });
    assert.equal(conn.diagnostics.get('untitled:Untitled-1').length, 1);
  } finally {
    setDebug(prev);
  }
});

test('withLspClient completes handshake, answers workspace/configuration, and closes cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-conn-'));
  const filePath = path.join(tmp, 'sample.ts');
  fs.writeFileSync(filePath, 'export function oldSym() {}\nreturn oldSym;\n', 'utf-8');

  const server = {
    name: 'mock',
    command: process.execPath,
    args: [MOCK_SERVER],
    fileTypes: ['.ts'],
    settings: {
      'typescript.tsserver.maxTsServerMemory': 2048,
      'vtsls.autoUseWorkspaceTsdk': true,
    },
    readyTimeout: 2000,
    timeouts: { initialize: 5000, request: 5000 },
  };

  try {
    const hover = await withLspClient(server, tmp, { noDaemon: true }, async (client) => {
      const uri = client.openDocument(filePath);
      await client.settle(1500, 100);
      return client.request('textDocument/hover', {
        textDocument: { uri },
        position: { line: 0, character: 16 },
      });
    });

    assert.match(hover.contents.value, /"maxTsServerMemory":2048/);
    assert.match(hover.contents.value, /,true\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LspConnection.settle aborts promptly if server crashes instead of waiting full timeout', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-crash-'));
  const filePath = path.join(tmp, 'sample.ts');
  fs.writeFileSync(filePath, 'export const x = 1;\n', 'utf-8');

  const server = {
    name: 'mock-crash',
    command: process.execPath,
    args: [MOCK_SERVER, '--crash-after-open'],
    fileTypes: ['.ts'],
    readyTimeout: 8000,
    timeouts: { initialize: 5000, request: 5000 },
  };

  try {
    const started = Date.now();
    await withLspClient(server, tmp, { noDaemon: true }, async (client) => {
      client.openDocument(filePath);
      const settled = await client.settle(8000, 100);
      assert.equal(settled, false);
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `expected fast abort on crash, got ${elapsed}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('isBiomeLspProxy matches biome lsp-proxy only and spawns from os.tmpdir() with stdio cleaned on close', async () => {
  assert.equal(isBiomeLspProxy({ name: 'biome', command: 'biome', args: ['lsp-proxy'] }), true);
  assert.equal(isBiomeLspProxy({ command: 'C:\\bin\\biome.cmd', args: ['lsp-proxy'] }), true);
  assert.equal(isBiomeLspProxy({ name: 'biome', command: 'biome', args: ['check'] }), false);
  assert.equal(isBiomeLspProxy({ name: 'vtsls', command: 'vtsls', args: ['lsp-proxy'] }), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-biome-cwd-'));
  const workDir = path.join(tmp, 'proj');
  const logFile = path.join(tmp, 'events.log');
  fs.mkdirSync(workDir, { recursive: true });

  const conn = new LspConnection(
    {
      name: 'biome',
      command: process.execPath,
      args: [MOCK_SERVER, 'lsp-proxy', `--log-file=${logFile}`],
      timeouts: { initialize: 5000, request: 5000 },
    },
    workDir,
  );

  try {
    await conn.start();
    await conn.initialize();
    const events = fs
      .readFileSync(logFile, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(fs.realpathSync(events[0].cwd), fs.realpathSync(os.tmpdir()));
    // Project directory must remain removable while biome lsp-proxy is running.
    fs.rmdirSync(workDir);
    assert.equal(fs.existsSync(workDir), false);
    await conn.close();
    assert.equal(conn.proc.stdin.destroyed, true);
    assert.equal(conn.proc.stdout.destroyed, true);
    assert.equal(conn.proc.stderr.destroyed, true);
  } finally {
    await conn.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
