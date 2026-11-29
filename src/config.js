const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pkg = require('../package.json');
const defaultConfigFile = require('../config/lsp.default.json');

const VERSION = pkg.version;

const DEFAULT_CONFIG = {
  daemon: defaultConfigFile.daemon || { enabled: true, idleTimeout: 300000 },
  servers: defaultConfigFile.servers || {},
  diagnostics: defaultConfigFile.diagnostics || {},
};

// Fallback languageId table (server.languageIds wins)
const DEFAULT_LANGUAGE_IDS = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.css': 'css',
  '.rs': 'rust',
  '.py': 'python',
  '.pyi': 'python',
};

const SEVERITY_LABEL = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

const SYMBOL_KIND_NAMES = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enum-member',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'type-parameter',
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergePlainNested(baseObj, overrideObj) {
  if (!isPlainObject(baseObj)) return isPlainObject(overrideObj) ? { ...overrideObj } : overrideObj;
  if (!isPlainObject(overrideObj)) return overrideObj;
  const out = { ...baseObj };
  for (const [k, v] of Object.entries(overrideObj)) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = mergePlainNested(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const NESTED_SERVER_OBJECT_KEYS = new Set(['settings', 'timeouts', 'languageIds', 'initOptions']);

function mergeServerEntry(baseServer, overrideServer) {
  if (!isPlainObject(baseServer))
    return isPlainObject(overrideServer) ? { ...overrideServer } : overrideServer;
  if (!isPlainObject(overrideServer)) return overrideServer;
  const out = { ...baseServer };
  for (const [key, value] of Object.entries(overrideServer)) {
    if (NESTED_SERVER_OBJECT_KEYS.has(key) && isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = mergePlainNested(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function mergeConfig(base, override) {
  const merged = {
    daemon: mergePlainNested(base?.daemon || {}, override?.daemon || {}),
    servers: {},
    diagnostics: {},
  };

  for (const [name, server] of Object.entries(base?.servers || {})) {
    merged.servers[name] = mergeServerEntry({}, server);
  }
  for (const [name, server] of Object.entries(override?.servers || {})) {
    merged.servers[name] = mergeServerEntry(merged.servers[name], server);
  }

  for (const [name, entry] of Object.entries(base?.diagnostics || {})) {
    merged.diagnostics[name] = isPlainObject(entry) ? { ...entry } : entry;
  }
  for (const [name, entry] of Object.entries(override?.diagnostics || {})) {
    merged.diagnostics[name] = isPlainObject(entry)
      ? { ...(merged.diagnostics[name] || {}), ...entry }
      : entry;
  }

  return merged;
}

function configCandidates(explicit) {
  const out = [];
  if (explicit) out.push(explicit);
  if (process.env.AGENT_LSP_CONFIG) out.push(process.env.AGENT_LSP_CONFIG);
  if (process.env.DSH_LSP_CONFIG) out.push(process.env.DSH_LSP_CONFIG);
  out.push(path.join(process.cwd(), '.lsp.json'));
  out.push(path.join(os.homedir(), '.dsh', 'lsp.json'));
  out.push(path.join(os.homedir(), '.omp', 'agent', 'lsp.json'));
  out.push(path.join(os.homedir(), '.config', 'agent-lsp', 'lsp.json'));
  out.push(path.join(os.homedir(), '.local', 'bin', 'lsp.json'));
  out.push(path.join(__dirname, '..', 'config', 'lsp.default.json'));
  return out;
}

function loadConfig(explicitPath) {
  for (const candidate of configCandidates(explicitPath)) {
    if (!candidate) continue;
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
      return mergeConfig(DEFAULT_CONFIG, parsed);
    } catch (err) {
      console.error(`Warning: failed to load ${candidate}: ${err.message}`);
    }
  }
  return mergeConfig(DEFAULT_CONFIG, {});
}

function languageIdFor(server, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const overrides = server?.languageIds || {};
  if (overrides[ext]) return overrides[ext];
  return DEFAULT_LANGUAGE_IDS[ext] || 'plaintext';
}

// Servers matching this file, in config order.
function serversForFile(config, filePath, { linterOnly = false, navigationOnly = false } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  const matches = [];
  for (const [name, server] of Object.entries(config?.servers || {})) {
    if (!server || server.disabled) continue;
    if (!server.command) continue;
    if (!(server.fileTypes || []).includes(ext)) continue;
    if (linterOnly && !server.isLinter) continue;
    if (navigationOnly && server.isLinter) continue;
    matches.push({ name, ...server });
  }
  return matches;
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_LANGUAGE_IDS,
  SEVERITY_LABEL,
  SYMBOL_KIND_NAMES,
  VERSION,
  configCandidates,
  languageIdFor,
  loadConfig,
  mergeConfig,
  serversForFile,
};
