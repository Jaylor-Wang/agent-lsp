#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');

const { VERSION } = require('./config');
const {
  DEFAULT_IDLE_TIMEOUT_MS,
  computeSessionKey,
  createNdjsonReader,
  ensureSocketDir,
  getDaemonEndpoint,
  writeNdjson,
} = require('./daemon-protocol');
const { LspConnection, isBiomeLspProxy } = require('./lsp-connection');
const { IS_WIN, resolveExecutable } = require('./utils');

function startupLockKey(server) {
  if (!isBiomeLspProxy(server)) return null;
  const resolved = resolveExecutable(server.command) || server.command;
  return `biome-lsp-proxy:${IS_WIN ? String(resolved).toLowerCase() : String(resolved)}`;
}

class LspDaemonServer {
  constructor({
    endpoint = getDaemonEndpoint(),
    defaultIdleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    emptyGraceMs = 2000,
    onExit = null,
  } = {}) {
    this.endpoint = endpoint;
    this.defaultIdleTimeoutMs = defaultIdleTimeoutMs;
    this.emptyGraceMs = emptyGraceMs;
    this.onExit = onExit;
    this.startedAt = Date.now();
    this.server = null;
    this.sessions = new Map();
    this.startQueues = new Map();
    this.sockets = new Set();
    this.nextLeaseId = 1;
    this.emptyTimer = null;
    this.emptySince = Date.now();
    this.stopping = false;
  }

  async start() {
    ensureSocketDir(this.endpoint);

    if (!IS_WIN && !this.endpoint.startsWith('\\\\.\\pipe\\') && fs.existsSync(this.endpoint)) {
      const alive = await this.probeExistingEndpoint();
      if (alive) {
        const err = new Error('daemon already listening');
        err.code = 'EADDRINUSE';
        throw err;
      }
      try {
        fs.unlinkSync(this.endpoint);
      } catch {
        // ignore race
      }
    }

    await new Promise((resolve, reject) => {
      const srv = net.createServer((socket) => this.handleConnection(socket));
      this.server = srv;
      const onError = (err) => {
        srv.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        srv.removeListener('error', onError);
        if (!IS_WIN && !this.endpoint.startsWith('\\\\.\\pipe\\')) {
          try {
            fs.chmodSync(this.endpoint, 0o600);
          } catch {
            // ignore chmod failure
          }
        }
        resolve();
      };
      srv.once('error', onError);
      srv.once('listening', onListen);
      srv.listen(this.endpoint);
    });

    this.scheduleEmptyCheck(Math.max(3000, this.emptyGraceMs));
    return this;
  }

  probeExistingEndpoint() {
    return new Promise((resolve) => {
      const probe = net.connect(this.endpoint);
      const done = (result) => {
        probe.removeAllListeners();
        probe.destroy();
        resolve(result);
      };
      probe.once('connect', () => done(true));
      probe.once('error', () => done(false));
      probe.setTimeout(200, () => done(false));
    });
  }

  handleConnection(socket) {
    this.sockets.add(socket);
    this.clearEmptyTimer();
    const heldLeases = new Map(); // leaseId -> sessionKey

    const onMessage = async (msg) => {
      if (!msg || typeof msg.method !== 'string') return;
      const id = msg.id;
      try {
        const result = await this.dispatch(msg.method, msg.params || {}, heldLeases);
        if (id !== undefined) writeNdjson(socket, { id, result });
      } catch (err) {
        if (id !== undefined) {
          writeNdjson(socket, {
            id,
            error: {
              message: err?.message || String(err),
              code: err?.code || null,
            },
          });
        }
      }
    };

    const reader = createNdjsonReader(onMessage);
    socket.on('data', reader);
    socket.on('error', () => {});
    socket.on('close', () => {
      this.sockets.delete(socket);
      for (const [leaseId, sessionKey] of heldLeases) {
        this.releaseLease(sessionKey, leaseId);
      }
      heldLeases.clear();
      this.scheduleEmptyCheck();
    });
  }

  async dispatch(method, params, heldLeases) {
    switch (method) {
      case 'daemon/ping':
        return { ok: true, pid: process.pid, version: VERSION };
      case 'daemon/status':
        return this.getStatus();
      case 'daemon/stop': {
        const summary = this.getStatus();
        setImmediate(() => {
          this.stop().catch(() => {});
        });
        return { stopping: true, ...summary };
      }
      case 'session/acquire':
        return this.acquireSession(params, heldLeases);
      case 'session/release': {
        const sessionKey = params.sessionKey;
        const leaseId = params.leaseId;
        heldLeases.delete(leaseId);
        return this.releaseLease(sessionKey, leaseId);
      }
      case 'session/syncDocument': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        return session.client.syncDocument(params.filePath);
      }
      case 'session/refreshOpenDocuments': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        return { changed: session.client.refreshOpenDocuments() };
      }
      case 'session/settle': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        const settled = await session.client.settle(params.maxMs, params.minMs);
        if (settled) session.client.warmed = true;
        return { settled, warmed: session.client.warmed };
      }
      case 'session/request': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        return session.client.request(params.method, params.params, params.timeoutMs);
      }
      case 'session/waitForDiagnostics': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        return session.client.waitForDiagnostics(params.uri, params.maxMs, params.options || {});
      }
      case 'session/getCachedDiagnostics': {
        const session = this.requireReadySession(params.sessionKey);
        this.touchSession(session);
        return session.client.getCachedDiagnostics(params.uri);
      }
      default:
        throw new Error(`Unknown daemon method: ${method}`);
    }
  }

  requireReadySession(sessionKey) {
    const session = this.sessions.get(sessionKey);
    if (!session?.client || session.client.exited) {
      throw new Error(`LSP session "${sessionKey}" is no longer active.`);
    }
    return session;
  }

  touchSession(session) {
    session.lastUsedAt = Date.now();
  }

  runSerializedStart(key, fn) {
    if (!key) return fn();
    const prev = this.startQueues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => {
        if (this.startQueues.get(key) === tail) this.startQueues.delete(key);
      },
      () => {
        if (this.startQueues.get(key) === tail) this.startQueues.delete(key);
      },
    );
    this.startQueues.set(key, tail);
    return next;
  }

  async acquireSession(params, heldLeases) {
    const { server, rootDir, timeout, readyTimeout, idleTimeout } = params;
    const sessionKey = computeSessionKey(server, rootDir);
    const effectiveIdle =
      typeof idleTimeout === 'number' && idleTimeout > 0 ? idleTimeout : this.defaultIdleTimeoutMs;

    let session = this.sessions.get(sessionKey);
    if (session?.client?.exited) {
      this.cleanupSessionRecord(sessionKey, session);
      session = null;
    }

    if (!session) {
      const client = new LspConnection(server, rootDir, {
        timeout: timeout || 0,
        readyTimeout: readyTimeout || 0,
      });
      session = {
        key: sessionKey,
        server,
        rootDir,
        client,
        leases: new Set(),
        idleTimeoutMs: effectiveIdle,
        idleTimer: null,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        logCursor: 0,
        startPromise: null,
      };
      this.sessions.set(sessionKey, session);
      this.emptySince = null;
      this.clearEmptyTimer();

      session.startPromise = this.runSerializedStart(startupLockKey(server), async () => {
        try {
          if (this.stopping || this.sessions.get(sessionKey) !== session) {
            throw new Error('daemon stopping');
          }
          await client.start();
          if (client.proc) {
            client.proc.once('exit', () => {
              if (this.sessions.get(sessionKey) === session) {
                this.cleanupSessionRecord(sessionKey, session);
                this.scheduleEmptyCheck();
              }
            });
          }
          await client.initialize();
        } catch (err) {
          if (this.sessions.get(sessionKey) === session) {
            this.cleanupSessionRecord(sessionKey, session);
            this.scheduleEmptyCheck();
          }
          await client.close();
          throw err;
        }
      });
    } else if (
      effectiveIdle !== session.idleTimeoutMs &&
      typeof idleTimeout === 'number' &&
      idleTimeout > 0
    ) {
      session.idleTimeoutMs = effectiveIdle;
    }

    this.clearSessionIdleTimer(session);
    const leaseId = this.nextLeaseId++;
    session.leases.add(leaseId);
    heldLeases.set(leaseId, sessionKey);
    session.lastUsedAt = Date.now();

    try {
      await session.startPromise;
    } catch (err) {
      session.leases.delete(leaseId);
      heldLeases.delete(leaseId);
      throw err;
    }

    const logOffset = session.client.logLines.length;
    return {
      sessionKey,
      leaseId,
      capabilities: session.client.capabilities,
      warmed: Boolean(session.client.warmed),
      pid: session.client.proc?.pid || null,
      logOffset,
    };
  }

  releaseLease(sessionKey, leaseId) {
    const session = this.sessions.get(sessionKey);
    if (!session) return { released: false, logLines: [], stderrTail: '' };
    session.leases.delete(leaseId);
    session.lastUsedAt = Date.now();

    const newLogs = session.client.logLines.slice(session.logCursor);
    session.logCursor = session.client.logLines.length;
    const stderrTail = session.client.stderrTail;

    if (session.leases.size === 0) {
      this.scheduleSessionIdleTimer(session);
    }
    return { released: true, logLines: newLogs, stderrTail };
  }

  clearSessionIdleTimer(session) {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  scheduleSessionIdleTimer(session) {
    this.clearSessionIdleTimer(session);
    if (this.stopping) return;
    session.idleTimer = setTimeout(() => {
      if (session.leases.size > 0) return;
      this.expireSession(session.key, session).catch(() => {});
    }, session.idleTimeoutMs);
    if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
  }

  async expireSession(sessionKey, session) {
    if (this.sessions.get(sessionKey) !== session) return;
    this.cleanupSessionRecord(sessionKey, session);
    await session.client.close();
    this.scheduleEmptyCheck();
  }

  cleanupSessionRecord(sessionKey, session) {
    this.clearSessionIdleTimer(session);
    if (this.sessions.get(sessionKey) === session) {
      this.sessions.delete(sessionKey);
    }
    if (this.sessions.size === 0 && this.emptySince === null) {
      this.emptySince = Date.now();
    }
  }

  clearEmptyTimer() {
    if (this.emptyTimer) {
      clearTimeout(this.emptyTimer);
      this.emptyTimer = null;
    }
  }

  scheduleEmptyCheck(overrideGraceMs) {
    this.clearEmptyTimer();
    if (this.stopping) return;
    if (this.sessions.size > 0 || this.sockets.size > 0) return;
    if (this.emptySince === null) this.emptySince = Date.now();
    const grace =
      overrideGraceMs || Math.max(100, Math.min(this.emptyGraceMs, this.defaultIdleTimeoutMs));
    const elapsed = Date.now() - this.emptySince;
    const remaining = Math.max(0, grace - elapsed);
    this.emptyTimer = setTimeout(() => {
      if (this.sessions.size === 0 && this.sockets.size === 0 && !this.stopping) {
        this.stop().catch(() => {});
      }
    }, remaining);
    if (typeof this.emptyTimer.unref === 'function') this.emptyTimer.unref();
  }

  getStatus() {
    const now = Date.now();
    const sessions = [];
    for (const session of this.sessions.values()) {
      const idleMs = now - session.lastUsedAt;
      const idleRemainingMs =
        session.leases.size > 0
          ? session.idleTimeoutMs
          : Math.max(0, session.idleTimeoutMs - idleMs);
      sessions.push({
        key: session.key,
        server: session.server.name || session.server.command,
        command: session.server.command,
        rootDir: session.rootDir,
        pid: session.client.proc?.pid || null,
        warmed: Boolean(session.client.warmed),
        openDocs: session.client.openDocs.size,
        activeLeases: session.leases.size,
        uptimeMs: now - session.createdAt,
        idleTimeoutMs: session.idleTimeoutMs,
        idleRemainingMs,
      });
    }
    return {
      running: true,
      pid: process.pid,
      version: VERSION,
      endpoint: this.endpoint,
      uptimeMs: now - this.startedAt,
      defaultIdleTimeoutMs: this.defaultIdleTimeoutMs,
      sessions,
    };
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.clearEmptyTimer();

    const active = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of active) {
      this.clearSessionIdleTimer(session);
    }
    await Promise.allSettled(active.map((s) => s.client.close()));

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (this.server) {
      await new Promise((resolve) => {
        this.server.close(() => resolve());
      });
      this.server = null;
    }

    if (!IS_WIN && !this.endpoint.startsWith('\\\\.\\pipe\\')) {
      try {
        if (fs.existsSync(this.endpoint)) fs.unlinkSync(this.endpoint);
      } catch {
        // ignore cleanup error
      }
    }

    if (typeof this.onExit === 'function') {
      this.onExit();
    }
  }
}

function parseDaemonArgs(argv) {
  let endpoint = getDaemonEndpoint();
  let defaultIdleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
  let emptyGraceMs = 2000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--socket' && argv[i + 1]) endpoint = argv[++i];
    else if (argv[i] === '--idle-timeout' && argv[i + 1]) {
      defaultIdleTimeoutMs = Number.parseInt(argv[++i], 10) || DEFAULT_IDLE_TIMEOUT_MS;
    } else if (argv[i] === '--empty-grace' && argv[i + 1]) {
      emptyGraceMs = Number.parseInt(argv[++i], 10) || 2000;
    }
  }
  return { endpoint, defaultIdleTimeoutMs, emptyGraceMs };
}

async function runDaemonMain(argv = process.argv.slice(2)) {
  const opts = parseDaemonArgs(argv);
  const daemon = new LspDaemonServer({
    ...opts,
    onExit: () => {
      process.exit(0);
    },
  });

  const handleSignal = () => {
    daemon.stop().catch(() => process.exit(0));
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    await daemon.start();
  } catch (err) {
    // Another daemon beat us to bind the same endpoint — exit cleanly.
    if (err && err.code === 'EADDRINUSE') {
      process.exit(0);
    }
    process.exit(1);
  }
}

if (require.main === module) {
  runDaemonMain();
}

module.exports = {
  LspDaemonServer,
  parseDaemonArgs,
  runDaemonMain,
};
