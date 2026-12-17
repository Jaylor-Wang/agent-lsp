const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { VERSION, languageIdFor } = require('./config');
const { acquireDaemonClient } = require('./daemon-client');
const { DaemonTransportError, shouldUseDaemon } = require('./daemon-protocol');
const {
  IS_WIN,
  debug,
  isDebug,
  resolveExecutable,
  safeFileURLToPath,
  sleep,
  spawnPlan,
  uriKey,
} = require('./utils');

const MAX_OPEN_DOCS = 100;

function isBiomeLspProxy(server) {
  const name = String(server?.name || '').toLowerCase();
  const cmd = path.basename(String(server?.command || '')).toLowerCase();
  const args = Array.isArray(server?.args) ? server.args : [];
  const isBiome = name === 'biome' || cmd === 'biome' || cmd === 'biome.exe' || cmd === 'biome.cmd';
  return isBiome && args.includes('lsp-proxy');
}

function hashContent(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

class LspConnection {
  constructor(server, rootDir, clientOpts = {}) {
    this.server = server;
    this.rootDir = rootDir;
    this.clientOpts = clientOpts;
    this.rootUri = pathToFileURL(rootDir).toString();
    this.msgId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.settings = server.settings || {};
    this.diagnostics = new Map();
    this.publishedAt = new Map();
    this.openDocs = new Map();
    this.progressActive = new Set();
    // Only meaningful events (progress, diagnostics, status) count as "still working";
    // chatty window/logMessage traffic must not keep the client waiting.
    this.activityAt = Date.now();
    this.quiescent = false;
    this.warmed = false;
    this.capabilities = {};
    this.stderrTail = '';
    this.logLines = [];
    this.exited = null;
    this.spawnedViaShell = false;
    this.proc = null;
  }

  isWarm() {
    return Boolean(this.warmed);
  }

  async start() {
    const exe = resolveExecutable(this.server.command);
    if (!exe) {
      throw new Error(
        `${this.server.command} is not installed or not on PATH. ` +
          'Install it, or configure a different server in .lsp.json or ~/.config/agent-lsp/lsp.json.',
      );
    }
    const plan = spawnPlan(exe, this.server.args || []);
    this.spawnedViaShell = Boolean(plan.viaShell);
    // Biome's lsp-proxy shares a detached __run_server that reads rootUri/workspaceFolders;
    // spawning it from rootDir pins the workspace CWD on Windows and blocks deletion.
    const spawnCwd = isBiomeLspProxy(this.server) ? os.tmpdir() : this.rootDir;
    this.proc = spawn(plan.cmd, plan.argv, {
      cwd: spawnCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: plan.verbatim,
    });

    this.proc.on('error', (err) => this.failAll(err));
    this.proc.on('exit', (code, signal) => {
      this.exited = { code, signal };
      this.failAll(
        new Error(`server exited (code=${code} signal=${signal}) ${this.stderrTail.trim()}`.trim()),
      );
    });
    this.proc.stdin.on('error', () => {});
    this.proc.stdout.on('data', (chunk) => this.onData(chunk));
    this.proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf-8')).slice(-4000);
    });
  }

  failAll(err) {
    for (const [, entry] of this.pending) entry.reject(err);
    this.pending.clear();
  }

  onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number.parseInt(match[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + length;
      if (this.buffer.length < bodyEnd) break;

      const body = this.buffer.subarray(bodyStart, bodyEnd);
      this.buffer = this.buffer.subarray(bodyEnd);

      let msg;
      try {
        msg = JSON.parse(body.toString('utf-8'));
      } catch {
        continue;
      }
      this.dispatch(msg);
    }
  }

  dispatch(msg) {
    // Server-initiated request: MUST answer, otherwise the server stalls forever.
    if (msg.method !== undefined) {
      if (msg.id !== undefined) this.answerServerRequest(msg);
      else this.onServerNotification(msg);
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      this.activityAt = Date.now();
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    }
  }

  answerServerRequest(msg) {
    const reply = (result) => this.send({ jsonrpc: '2.0', id: msg.id, result });

    switch (msg.method) {
      case 'workspace/configuration': {
        const items = msg.params?.items || [];
        reply(items.map((item) => this.sectionConfig(item?.section)));
        return;
      }
      case 'workspace/workspaceFolders':
        reply([{ uri: this.rootUri, name: path.basename(this.rootDir) || 'root' }]);
        return;
      case 'workspace/applyEdit':
        reply({
          applied: false,
          failureReason: 'agent-lsp is read-only for server-initiated edits',
        });
        return;
      case 'window/showMessageRequest':
        reply(null);
        return;
      case 'window/workDoneProgress/create':
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'workspace/codeLens/refresh':
        reply(null);
        return;
      default:
        // Unknown requests must still get an answer to unblock the server.
        reply(null);
    }
  }

  // Resolve dotted "a.b.c" settings into either a leaf value or nested object for section.
  sectionConfig(section) {
    if (!section) return {};
    const out = {};
    let hasNested = false;
    let exactFound = false;
    let exactValue;

    for (const [key, value] of Object.entries(this.settings)) {
      if (key === section) {
        exactFound = true;
        exactValue = value;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          Object.assign(out, value);
          hasNested = true;
        }
        continue;
      }
      if (!key.startsWith(`${section}.`)) continue;
      hasNested = true;
      const rest = key.slice(section.length + 1).split('.');
      let node = out;
      for (let i = 0; i < rest.length - 1; i++) {
        if (typeof node[rest[i]] !== 'object' || node[rest[i]] === null) node[rest[i]] = {};
        node = node[rest[i]];
      }
      node[rest[rest.length - 1]] = value;
    }

    if (exactFound && !hasNested) return exactValue;
    return out;
  }

  onServerNotification(msg) {
    const params = msg.params || {};
    switch (msg.method) {
      case '$/progress': {
        const value = params.value || {};
        if (value.kind === 'begin') this.progressActive.add(String(params.token));
        else if (value.kind === 'end') this.progressActive.delete(String(params.token));
        this.activityAt = Date.now();
        return;
      }
      case 'textDocument/publishDiagnostics': {
        if (!params.uri) return;
        const key = uriKey(params.uri);
        this.diagnostics.set(key, params.diagnostics || []);
        this.publishedAt.set(key, Date.now());
        this.activityAt = Date.now();
        if (isDebug()) {
          const localPath = safeFileURLToPath(params.uri);
          const label = localPath ? path.basename(localPath) : String(params.uri);
          const count = Array.isArray(params.diagnostics) ? params.diagnostics.length : 0;
          debug(`${this.server.command}: publishDiagnostics ${count} for ${label}`);
        }
        return;
      }
      case 'experimental/serverStatus': {
        if (params.quiescent) this.quiescent = true;
        this.activityAt = Date.now();
        return;
      }
      case 'window/logMessage':
      case 'window/showMessage': {
        if (params.message) {
          this.logLines.push(params.message);
          if (this.logLines.length > 200) this.logLines.shift();
        }
        return;
      }
      default:
    }
  }

  send(msg) {
    if (!this.proc || this.proc.killed || this.exited) return;
    const json = JSON.stringify(msg);
    try {
      const header = Buffer.from(
        `Content-Length: ${Buffer.byteLength(json, 'utf-8')}\r\n\r\n`,
        'ascii',
      );
      this.proc.stdin.write(Buffer.concat([header, Buffer.from(json, 'utf-8')]));
    } catch {
      // stdin closed: pending requests will fail or time out cleanly
    }
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method, params, timeoutMs) {
    if (this.exited) {
      return Promise.reject(
        new Error(`server already exited (code=${this.exited.code} signal=${this.exited.signal})`),
      );
    }
    const id = this.msgId++;
    const timeout = timeoutMs || this.clientOpts?.timeout || this.server.timeouts?.request || 8000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const tail = this.stderrTail.trim().split('\n').slice(-3).join(' | ');
        reject(
          new Error(
            `${method} timed out after ${timeout}ms${tail ? ` (server stderr: ${tail})` : ''}`,
          ),
        );
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async initialize() {
    const timeout = this.clientOpts?.timeout || this.server.timeouts?.initialize || 15000;
    const result = await this.request(
      'initialize',
      {
        processId: process.pid,
        clientInfo: { name: 'agent-lsp', version: VERSION },
        rootUri: this.rootUri,
        workspaceFolders: [{ uri: this.rootUri, name: path.basename(this.rootDir) || 'root' }],
        capabilities: {
          workspace: {
            configuration: true,
            workspaceFolders: true,
            didChangeConfiguration: { dynamicRegistration: true },
            symbol: { dynamicRegistration: false },
            applyEdit: false,
          },
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true },
            definition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ['markdown', 'plaintext'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            rename: { dynamicRegistration: false, prepareSupport: true },
            codeAction: {
              dynamicRegistration: false,
              codeActionLiteralSupport: {
                codeActionKind: {
                  valueSet: [
                    '',
                    'quickfix',
                    'refactor',
                    'refactor.extract',
                    'refactor.inline',
                    'refactor.rewrite',
                    'source',
                    'source.organizeImports',
                  ],
                },
              },
            },
            // vtsls gates its diagnostic publishing on this capability; without it
            // the server silently reports nothing (no error, no diagnostics).
            publishDiagnostics: { versionSupport: false, relatedInformation: true },
            diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
          },
          window: { workDoneProgress: true, showMessage: {} },
        },
        initializationOptions: this.server.initOptions || {},
      },
      timeout,
    );
    this.capabilities = result?.capabilities || {};
    this.notify('initialized', {});
    if (Object.keys(this.settings).length > 0) {
      this.notify('workspace/didChangeConfiguration', { settings: this.settings });
    }
    return result;
  }

  evictOpenDocsIfNeeded() {
    if (this.openDocs.size <= MAX_OPEN_DOCS) return;
    const sorted = [...this.openDocs.entries()].sort(
      (a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt,
    );
    while (this.openDocs.size > MAX_OPEN_DOCS && sorted.length > 0) {
      const [evictKey, entry] = sorted.shift();
      this.notify('textDocument/didClose', { textDocument: { uri: entry.uri } });
      this.openDocs.delete(evictKey);
      this.diagnostics.delete(evictKey);
      this.publishedAt.delete(evictKey);
    }
  }

  syncDocument(filePath) {
    const uri = pathToFileURL(filePath).toString();
    const key = uriKey(uri);
    const stat = fs.statSync(filePath);
    const text = fs.readFileSync(filePath, 'utf-8');
    const hash = hashContent(text);
    const now = Date.now();
    const prev = this.openDocs.get(key);

    if (!prev) {
      this.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: languageIdFor(this.server, filePath),
          version: 1,
          text,
        },
      });
      this.openDocs.set(key, {
        uri,
        filePath,
        version: 1,
        hash,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastAccessedAt: now,
      });
      this.evictOpenDocsIfNeeded();
      return { uri, changed: true, opened: true, version: 1 };
    }

    if (prev.hash === hash) {
      prev.mtimeMs = stat.mtimeMs;
      prev.size = stat.size;
      prev.lastAccessedAt = now;
      return { uri: prev.uri, changed: false, opened: false, version: prev.version };
    }

    const nextVersion = prev.version + 1;
    this.diagnostics.delete(key);
    this.publishedAt.delete(key);
    this.notify('textDocument/didChange', {
      textDocument: { uri: prev.uri, version: nextVersion },
      contentChanges: [{ text }],
    });
    this.notify('textDocument/didSave', {
      textDocument: { uri: prev.uri },
      text,
    });
    this.activityAt = now;
    prev.version = nextVersion;
    prev.hash = hash;
    prev.mtimeMs = stat.mtimeMs;
    prev.size = stat.size;
    prev.lastAccessedAt = now;
    return { uri: prev.uri, changed: true, opened: false, version: nextVersion };
  }

  openDocument(filePath) {
    return this.syncDocument(filePath).uri;
  }

  // Re-sync any previously opened documents modified or deleted on disk since last access.
  refreshOpenDocuments() {
    let changed = 0;
    for (const [key, entry] of [...this.openDocs.entries()]) {
      let stat;
      try {
        stat = fs.statSync(entry.filePath);
      } catch {
        this.notify('textDocument/didClose', { textDocument: { uri: entry.uri } });
        this.openDocs.delete(key);
        this.diagnostics.delete(key);
        this.publishedAt.delete(key);
        changed++;
        continue;
      }
      if (stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) {
        const res = this.syncDocument(entry.filePath);
        if (res.changed) changed++;
      }
    }
    return changed;
  }

  getCachedDiagnostics(uri) {
    const key = uriKey(uri);
    if (!this.publishedAt.has(key)) return null;
    return this.diagnostics.get(key) || [];
  }

  // Wait until the server stops doing background work (project load / indexing).
  async settle(maxMs, minMs = 250) {
    if (this.exited) return false;
    if (minMs === 0 && this.warmed && this.progressActive.size === 0) {
      return true;
    }
    const budget = maxMs || this.clientOpts?.readyTimeout || this.server.readyTimeout || 6000;
    const started = Date.now();
    const deadline = started + budget;
    while (Date.now() < deadline) {
      if (this.exited) return false;
      const elapsed = Date.now() - started;
      const idle = Date.now() - this.activityAt;
      if (this.quiescent && elapsed >= minMs) {
        this.warmed = true;
        return true;
      }
      if (this.progressActive.size === 0 && idle >= (minMs === 0 ? 120 : 350) && elapsed >= minMs) {
        this.warmed = true;
        return true;
      }
      await sleep(minMs === 0 ? 40 : 80);
    }
    return false;
  }

  async waitForDiagnostics(uri, maxMs = 6000, { allowCached = false } = {}) {
    const key = uriKey(uri);
    if (allowCached && this.publishedAt.has(key)) {
      return this.diagnostics.get(key) || [];
    }
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (this.exited) break;
      const current = this.diagnostics.get(key);
      if (current && current.length > 0) return current;
      const publishedAt = this.publishedAt.get(key);
      if (publishedAt !== undefined && Date.now() - publishedAt > 1500) {
        return this.diagnostics.get(key) || [];
      }
      await sleep(100);
    }
    return this.diagnostics.get(key) || [];
  }

  async close() {
    const proc = this.proc;
    try {
      if (proc && !proc.killed && !this.exited) {
        await Promise.race([this.request('shutdown', null, 800).catch(() => {}), sleep(300)]);
        this.notify('exit', null);
        for (let i = 0; i < 4 && !this.exited; i++) {
          await sleep(50);
        }
        if (!this.exited && !proc.killed) {
          if (IS_WIN && this.spawnedViaShell && proc.pid) {
            spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
          } else {
            proc.kill();
          }
        }
      }
    } catch {
      // process already gone
    } finally {
      if (proc) {
        // Detach stdio streams so orphaned grandchildren holding inherited pipes cannot hang exit.
        proc.stdin?.destroy();
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        proc.unref?.();
      }
      this.failAll(new Error('connection closed'));
    }
  }
}

async function runWithDirectClient(server, rootDir, opts, fn) {
  const client = new LspConnection(server, rootDir, opts);
  let failed = false;
  try {
    await client.start();
    await client.initialize();
    return await fn(client);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (opts?.verbose) {
      for (const line of client.logLines) {
        console.error(`[lsp:server:${server.name || server.command}] ${line}`);
      }
      if (failed && client.stderrTail.trim()) {
        console.error(`[lsp:stderr:${server.name || server.command}] ${client.stderrTail.trim()}`);
      }
    }
    await client.close();
  }
}

async function withLspClient(server, rootDir, opts, fn) {
  if (shouldUseDaemon(opts)) {
    let remote = null;
    try {
      remote = await acquireDaemonClient(server, rootDir, opts);
    } catch (err) {
      if (!(err instanceof DaemonTransportError)) throw err;
      debug(`daemon unavailable (${err.message}); falling back to direct LSP process`);
    }
    if (remote) {
      let failed = false;
      try {
        return await fn(remote);
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        await remote.close();
        if (opts?.verbose) {
          for (const line of remote.logLines) {
            console.error(`[lsp:server:${server.name || server.command}] ${line}`);
          }
          if (failed && remote.stderrTail.trim()) {
            console.error(
              `[lsp:stderr:${server.name || server.command}] ${remote.stderrTail.trim()}`,
            );
          }
        }
      }
    }
  }
  return runWithDirectClient(server, rootDir, opts, fn);
}

module.exports = {
  LspConnection,
  isBiomeLspProxy,
  runWithDirectClient,
  withLspClient,
};
