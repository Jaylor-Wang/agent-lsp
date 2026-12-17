const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  DaemonTransportError,
  createNdjsonReader,
  getDaemonEndpoint,
  resolveIdleTimeout,
  writeNdjson,
} = require('./daemon-protocol');
const { debug, sleep } = require('./utils');

const DAEMON_ENTRY = path.join(__dirname, 'daemon-server.js');

class DaemonSocketChannel {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;

    const reader = createNdjsonReader((msg) => this.onMessage(msg));
    socket.on('data', reader);
    socket.on('error', (err) => this.failAll(new DaemonTransportError(err.message, err)));
    socket.on('close', () => {
      this.closed = true;
      this.failAll(new DaemonTransportError('daemon connection closed'));
    });
  }

  onMessage(msg) {
    if (msg.id === undefined || !this.pending.has(msg.id)) return;
    const entry = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || 'daemon RPC error'));
    } else {
      entry.resolve(msg.result);
    }
  }

  failAll(err) {
    for (const [, entry] of this.pending) entry.reject(err);
    this.pending.clear();
  }

  call(method, params = {}, timeoutMs = 30000) {
    if (this.closed) {
      return Promise.reject(new DaemonTransportError('daemon connection closed'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`daemon RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      const sent = writeNdjson(this.socket, { id, method, params });
      if (!sent) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new DaemonTransportError('failed to write to daemon socket'));
      }
    });
  }

  close() {
    this.closed = true;
    this.failAll(new DaemonTransportError('daemon channel closed'));
    if (!this.socket.destroyed) this.socket.end();
  }
}

function connectSocket(endpoint, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new DaemonTransportError(`timed out connecting to daemon at ${endpoint}`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(new DaemonSocketChannel(socket));
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(new DaemonTransportError(err.message, err));
    });
  });
}

function spawnDetachedDaemon(endpoint, idleTimeoutMs) {
  const args = [DAEMON_ENTRY, '--socket', endpoint, '--idle-timeout', String(idleTimeoutMs)];
  const child = spawn(process.execPath, args, {
    cwd: os.tmpdir(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

async function connectOrStartDaemon(opts = {}) {
  const endpoint = getDaemonEndpoint(opts.daemonSocket);
  const idleTimeoutMs = resolveIdleTimeout(opts);

  try {
    return await connectSocket(endpoint, 500);
  } catch {
    // Daemon not yet running — spawn detached background instance and wait for listen.
  }

  debug(`starting background daemon at ${endpoint} (idle=${idleTimeoutMs}ms)`);
  try {
    spawnDetachedDaemon(endpoint, idleTimeoutMs);
  } catch (err) {
    throw new DaemonTransportError(`failed to spawn daemon: ${err.message}`, err);
  }

  const deadline = Date.now() + 3000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      return await connectSocket(endpoint, 300);
    } catch (err) {
      lastErr = err;
      await sleep(30);
    }
  }
  throw new DaemonTransportError(
    `daemon did not become ready at ${endpoint}: ${lastErr?.message || 'timeout'}`,
    lastErr,
  );
}

class RemoteLspClient {
  constructor(channel, sessionInfo, server = {}, opts = {}) {
    this.channel = channel;
    this.sessionKey = sessionInfo.sessionKey;
    this.leaseId = sessionInfo.leaseId;
    this.capabilities = sessionInfo.capabilities || {};
    this.warmed = Boolean(sessionInfo.warmed);
    this.pid = sessionInfo.pid || null;
    this.defaultRequestTimeout = opts.timeout || server.timeouts?.request || 30000;
    this.logLines = [];
    this.stderrTail = '';
    this.released = false;
  }

  isWarm() {
    return this.warmed;
  }

  async syncDocument(filePath) {
    return this.channel.call('session/syncDocument', {
      sessionKey: this.sessionKey,
      filePath,
    });
  }

  async openDocument(filePath) {
    const res = await this.syncDocument(filePath);
    return res.uri;
  }

  async refreshOpenDocuments() {
    const res = await this.channel.call('session/refreshOpenDocuments', {
      sessionKey: this.sessionKey,
    });
    return res.changed;
  }

  async settle(maxMs, minMs = 250) {
    const res = await this.channel.call(
      'session/settle',
      { sessionKey: this.sessionKey, maxMs, minMs },
      (maxMs || 15000) + 5000,
    );
    this.warmed = Boolean(res.warmed);
    return Boolean(res.settled);
  }

  async request(method, params, timeoutMs) {
    const rpcTimeout = Math.max(timeoutMs || 0, this.defaultRequestTimeout) + 5000;
    return this.channel.call(
      'session/request',
      { sessionKey: this.sessionKey, method, params, timeoutMs },
      rpcTimeout,
    );
  }

  async waitForDiagnostics(uri, maxMs = 6000, options = {}) {
    return this.channel.call(
      'session/waitForDiagnostics',
      { sessionKey: this.sessionKey, uri, maxMs, options },
      maxMs + 5000,
    );
  }

  async getCachedDiagnostics(uri) {
    return this.channel.call('session/getCachedDiagnostics', {
      sessionKey: this.sessionKey,
      uri,
    });
  }

  async close() {
    if (this.released) return;
    this.released = true;
    try {
      const res = await this.channel.call(
        'session/release',
        { sessionKey: this.sessionKey, leaseId: this.leaseId },
        2000,
      );
      if (Array.isArray(res?.logLines)) this.logLines = res.logLines;
      if (typeof res?.stderrTail === 'string') this.stderrTail = res.stderrTail;
    } catch {
      // socket close automatically releases lease on daemon side
    } finally {
      this.channel.close();
    }
  }
}

async function acquireDaemonClient(server, rootDir, opts = {}) {
  const channel = await connectOrStartDaemon(opts);
  const idleTimeout = resolveIdleTimeout(opts);
  const acquireTimeout = (opts.timeout || server.timeouts?.initialize || 25000) + 5000;
  try {
    const info = await channel.call(
      'session/acquire',
      {
        server,
        rootDir,
        timeout: opts.timeout || 0,
        readyTimeout: opts.readyTimeout || 0,
        idleTimeout,
      },
      acquireTimeout,
    );
    return new RemoteLspClient(channel, info, server, opts);
  } catch (err) {
    channel.close();
    throw err;
  }
}

async function getDaemonStatus(opts = {}) {
  const endpoint = getDaemonEndpoint(opts.daemonSocket);
  let channel;
  try {
    channel = await connectSocket(endpoint, 400);
  } catch {
    return {
      running: false,
      pid: null,
      endpoint,
      sessions: [],
    };
  }
  try {
    return await channel.call('daemon/status', {}, 3000);
  } finally {
    channel.close();
  }
}

async function stopDaemon(opts = {}) {
  const endpoint = getDaemonEndpoint(opts.daemonSocket);
  let channel;
  try {
    channel = await connectSocket(endpoint, 400);
  } catch {
    return { stopped: false, wasRunning: false, endpoint };
  }
  try {
    const res = await channel.call('daemon/stop', {}, 5000);
    channel.close();
    // Wait briefly until endpoint stops accepting connections
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const probe = await connectSocket(endpoint, 150);
        probe.close();
        await sleep(40);
      } catch {
        break;
      }
    }
    return { stopped: true, wasRunning: true, endpoint, sessionsClosed: res.sessions?.length || 0 };
  } finally {
    channel.close();
  }
}

module.exports = {
  DaemonSocketChannel,
  RemoteLspClient,
  acquireDaemonClient,
  connectOrStartDaemon,
  connectSocket,
  getDaemonStatus,
  stopDaemon,
};
