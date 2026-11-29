const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { VERSION } = require('./config');
const { IS_WIN, resolveExecutable } = require('./utils');

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

class DaemonTransportError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'DaemonTransportError';
    if (cause) this.cause = cause;
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function computeSessionKey(server, rootDir, isWin = IS_WIN) {
  const normalizedRoot = isWin ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const resolvedCommand = resolveExecutable(server.command) || server.command;
  const payload = {
    name: server.name || server.command,
    command: isWin ? String(resolvedCommand).toLowerCase() : String(resolvedCommand),
    args: server.args || [],
    rootDir: normalizedRoot,
    initOptions: server.initOptions || {},
    settings: server.settings || {},
    languageIds: server.languageIds || {},
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex').slice(0, 16);
}

function getDaemonEndpoint(explicitSocket) {
  if (explicitSocket) return explicitSocket;
  if (process.env.AGENT_LSP_DAEMON_SOCKET) return process.env.AGENT_LSP_DAEMON_SOCKET;

  let userTag = 'default';
  try {
    const info = os.userInfo();
    userTag = info.uid >= 0 ? String(info.uid) : info.username || 'default';
  } catch {
    userTag = process.env.USER || process.env.USERNAME || 'default';
  }
  const userHash = crypto.createHash('sha256').update(userTag).digest('hex').slice(0, 12);
  const safeVer = VERSION.replace(/[^a-zA-Z0-9._-]/g, '_');

  if (IS_WIN) {
    return `\\\\.\\pipe\\agent-lsp-${userHash}-v${safeVer}`;
  }
  const runtimeDir = path.join(os.tmpdir(), `agent-lsp-${userHash}`);
  return path.join(runtimeDir, `daemon-v${safeVer}.sock`);
}

function ensureSocketDir(endpoint) {
  if (IS_WIN || endpoint.startsWith('\\\\.\\pipe\\')) return;
  const dir = path.dirname(endpoint);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function resolveIdleTimeout(opts = {}) {
  if (typeof opts.idleTimeout === 'number' && opts.idleTimeout > 0) return opts.idleTimeout;
  const envVal = process.env.AGENT_LSP_IDLE_TIMEOUT;
  if (envVal && /^\d+$/.test(envVal)) {
    const parsed = Number.parseInt(envVal, 10);
    if (parsed > 0) return parsed;
  }
  const cfgVal = opts.config?.daemon?.idleTimeout;
  if (typeof cfgVal === 'number' && cfgVal > 0) return cfgVal;
  return DEFAULT_IDLE_TIMEOUT_MS;
}

function shouldUseDaemon(opts = {}) {
  if (opts.noDaemon) return false;
  if (process.env.AGENT_LSP_NO_DAEMON === '1' || process.env.AGENT_LSP_NO_DAEMON === 'true') {
    return false;
  }
  if (opts.config?.daemon?.enabled === false) return false;
  return true;
}

function writeNdjson(socket, message) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  socket.write(`${JSON.stringify(message)}\n`);
  return true;
}

function createNdjsonReader(onMessage) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) break;
      const line = buffer.subarray(0, nl).toString('utf-8').trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch {
        // ignore malformed NDJSON frame
      }
    }
  };
}

module.exports = {
  DEFAULT_IDLE_TIMEOUT_MS,
  DaemonTransportError,
  computeSessionKey,
  createNdjsonReader,
  ensureSocketDir,
  getDaemonEndpoint,
  resolveIdleTimeout,
  shouldUseDaemon,
  stableStringify,
  writeNdjson,
};
