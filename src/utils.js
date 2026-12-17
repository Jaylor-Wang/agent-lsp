const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const IS_WIN = process.platform === 'win32';

const SKIP_DECLARATION_KEYWORDS = new Set([
  'export',
  'default',
  'declare',
  'async',
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'const',
  'let',
  'var',
  'import',
  'from',
  'return',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'abstract',
  'override',
  'pub',
  'fn',
  'struct',
  'trait',
  'impl',
  'mod',
  'unsafe',
  'extern',
  'def',
  'await',
]);

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let debugEnabled = process.env.LSP_DEBUG === '1' || process.env.LSP_DEBUG === 'true';

function isDebug() {
  return debugEnabled;
}

function setDebug(enabled) {
  debugEnabled = Boolean(enabled);
}

function debug(...parts) {
  if (!debugEnabled) return;
  console.error(`[lsp:debug] ${parts.join(' ')}`);
}

function safeFileURLToPath(uri) {
  if (!uri || typeof uri !== 'string') return null;
  if (!uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

// Convert Git Bash / MSYS / WSL style paths to native Windows paths when running on Windows.
function normalizeUserPath(raw, isWin = IS_WIN) {
  if (!raw) return '';
  let p = String(raw)
    .trim()
    .replace(/^"(.*)"$/, '$1');
  if (!p) return '';

  const pathApi = isWin === IS_WIN ? path : isWin ? path.win32 : path.posix;

  if (p.startsWith('file://')) {
    const decoded = safeFileURLToPath(p);
    if (decoded !== null) p = decoded;
  }

  if (isWin) {
    if ((p.startsWith('/') || p.startsWith('\\')) && /^[a-zA-Z]:/.test(p.slice(1))) {
      p = p.slice(1);
    }
    if (/^[a-zA-Z]:[\\/]/.test(p)) return pathApi.resolve(p);

    let m = p.match(/^\/mnt\/([a-zA-Z])\/(.*)$/);
    if (m) return pathApi.resolve(`${m[1].toUpperCase()}:/${m[2]}`);
    if (p === '/mnt' || p === '/mnt/') return '';

    m = p.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
    if (m) return pathApi.resolve(`${m[1].toUpperCase()}:/${m[2] || ''}`);

    if (p === '/tmp' || p.startsWith('/tmp/')) {
      return pathApi.resolve(os.tmpdir(), p.slice(5));
    }
  }

  return pathApi.resolve(p);
}

// "path/to/file.ts:12:5" | "C:\\p\\file.ts:12" | "file.ts"
function parseTarget(input, isWin = IS_WIN) {
  if (!input) return null;
  const match = String(input).match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!match) {
    return { filePath: normalizeUserPath(input, isWin), line: 1, col: 1, colProvided: false };
  }
  return {
    filePath: normalizeUserPath(match[1], isWin),
    line: Math.max(1, Number.parseInt(match[2], 10)),
    col: Math.max(1, Number.parseInt(match[3] || '1', 10)),
    colProvided: match[3] !== undefined,
  };
}

function readRawLine(absPath, zeroBasedLine) {
  try {
    const lines = fs.readFileSync(absPath, 'utf-8').split(/\r?\n/);
    return lines[zeroBasedLine] !== undefined ? lines[zeroBasedLine] : null;
  } catch {
    return null;
  }
}

function readLine(absPath, zeroBasedLine) {
  const raw = readRawLine(absPath, zeroBasedLine);
  return raw === null ? '' : raw.trim();
}

function createLineReader() {
  const cache = new Map();
  return (absPath, zeroBasedLine) => {
    let lines = cache.get(absPath);
    if (lines === undefined) {
      try {
        lines = fs.readFileSync(absPath, 'utf-8').split(/\r?\n/);
      } catch {
        lines = null;
      }
      cache.set(absPath, lines);
    }
    if (!lines || lines[zeroBasedLine] === undefined) return '';
    return lines[zeroBasedLine].trim();
  };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveTargetPositionInLine(rawLine, line, col, colProvided, symbol) {
  if (rawLine === null || rawLine === undefined) return { line, col };

  if (symbol) {
    const escaped = escapeRegExp(symbol);
    const leftBound = /^\w/.test(symbol) ? '\\b' : '(?<![\\w$])';
    const rightBound = /\w$/.test(symbol) ? '\\b' : '(?![\\w$])';
    const wordRe = new RegExp(`${leftBound}${escaped}${rightBound}`);
    const wordMatch = rawLine.match(wordRe);
    if (wordMatch && wordMatch.index !== undefined) {
      debug(`[lsp] auto-located symbol "${symbol}" at column ${wordMatch.index + 1}`);
      return { line, col: wordMatch.index + 1 };
    }
    const idx = rawLine.indexOf(symbol);
    if (idx !== -1) {
      debug(`[lsp] auto-located symbol "${symbol}" (substring) at column ${idx + 1}`);
      return { line, col: idx + 1 };
    }
  }

  if (!colProvided || col === 1) {
    const charAt = rawLine[col - 1];
    const leadingIdent = rawLine.slice(col - 1).match(/^[a-zA-Z_$][a-zA-Z0-9_$]*/);
    const startsOnKeyword = Boolean(leadingIdent && SKIP_DECLARATION_KEYWORDS.has(leadingIdent[0]));
    if (!charAt || /\s/.test(charAt) || startsOnKeyword) {
      let firstIdentCol = null;
      for (const m of rawLine.matchAll(/[a-zA-Z_$][a-zA-Z0-9_$]*/g)) {
        if (m.index === undefined) continue;
        if (firstIdentCol === null) firstIdentCol = m.index + 1;
        if (!SKIP_DECLARATION_KEYWORDS.has(m[0])) {
          debug(`[lsp] auto-snapped column from ${col} to ${m.index + 1} ("${m[0]}")`);
          return { line, col: m.index + 1 };
        }
      }
      if (firstIdentCol !== null) {
        debug(`[lsp] auto-snapped column from ${col} to ${firstIdentCol}`);
        return { line, col: firstIdentCol };
      }
    }
  }

  return { line, col };
}

function resolveTargetPosition(filePath, line, col, colProvided, symbol) {
  const rawLine = readRawLine(filePath, line - 1);
  return resolveTargetPositionInLine(rawLine, line, col, colProvided, symbol);
}

function globToRegExp(pattern) {
  if (pattern === '.') return /.*/;
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

function hasAnyMarker(dir, markers) {
  let entries = null;
  for (const marker of markers || []) {
    if (!marker || marker === '.') continue;
    if (!marker.includes('*') && !marker.includes('?')) {
      try {
        if (fs.existsSync(path.join(dir, marker))) return true;
      } catch {
        // unreadable path: ignore
      }
      continue;
    }
    if (entries === null) {
      try {
        entries = fs.readdirSync(dir);
      } catch {
        entries = [];
      }
    }
    const re = globToRegExp(marker);
    if (entries.some((name) => re.test(name))) return true;
  }
  return false;
}

// Walk up from startDir until a real marker exists; falls back to startDir (or null when
// allowFallback is false).
function findRootByMarkers(startDir, markers, { allowFallback = true } = {}) {
  const realMarkers = (markers || []).filter((m) => m && m !== '.');
  if (realMarkers.length === 0) return allowFallback ? startDir : null;

  const compiled = realMarkers.map((marker) => ({
    marker,
    isGlob: marker.includes('*') || marker.includes('?'),
    re: marker.includes('*') || marker.includes('?') ? globToRegExp(marker) : null,
  }));

  let cur = startDir;
  while (cur) {
    let entries = null;
    for (const item of compiled) {
      if (!item.isGlob) {
        if (fs.existsSync(path.join(cur, item.marker))) return cur;
        continue;
      }
      if (entries === null) {
        try {
          entries = fs.readdirSync(cur);
        } catch {
          entries = [];
        }
      }
      if (entries.some((name) => item.re.test(name))) return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return allowFallback ? startDir : null;
}

function isExecutableFile(candidate, isWin) {
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return false;
    if (!isWin) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

// Resolve a bare command name to a concrete executable, Windows-aware.
function resolveExecutable(cmd, { isWin = IS_WIN, pathEnv = process.env.PATH || '' } = {}) {
  if (!cmd) return null;
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
    return isExecutableFile(cmd, isWin) ? cmd : null;
  }
  const delimiter = isWin ? ';' : ':';
  const dirs = String(pathEnv).split(delimiter).filter(Boolean);
  const suffixes = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, cmd + suffix);
      if (isExecutableFile(candidate, isWin)) return candidate;
    }
  }
  return null;
}

function winQuote(arg) {
  const s = String(arg);
  if (s === '' || /[\s"&|<>^()!]/.test(s)) {
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  return s;
}

// Spawn descriptor that works for .exe (direct) and .cmd/.bat (via cmd /c).
function spawnPlan(exe, args, isWin = IS_WIN) {
  if (isWin && /\.(cmd|bat)$/i.test(exe)) {
    const line = [exe, ...args].map(winQuote).join(' ');
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      argv: ['/d', '/s', '/c', `"${line}"`],
      verbatim: true,
      viaShell: true,
    };
  }
  return { cmd: exe, argv: args, verbatim: false, viaShell: false };
}

function resolveLocalBin(root, name, isWin = IS_WIN) {
  const candidates = isWin
    ? [
        path.join(root, 'node_modules', '.bin', `${name}.cmd`),
        path.join(root, 'node_modules', '.bin', `${name}.exe`),
        path.join(root, 'node_modules', '.bin', name),
      ]
    : [path.join(root, 'node_modules', '.bin', name)];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { exe: candidate, viaNode: candidate.endsWith('.js') };
      }
    } catch {
      // ignore unreadable candidate
    }
  }

  // Project-pinned TypeScript entry point fallback (invoked via Node directly)
  if (name === 'tsc') {
    const tsEntries = [
      path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      path.join(root, 'node_modules', 'typescript', 'lib', 'tsc.js'),
    ];
    for (const jsEntry of tsEntries) {
      try {
        if (fs.existsSync(jsEntry) && fs.statSync(jsEntry).isFile()) {
          return { exe: jsEntry, viaNode: true };
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

// Display path: relative when inside cwd, relative to rootDir if outside, absolute otherwise.
function displayPath(absPath, rootDir) {
  const relCwd = path.relative(process.cwd(), absPath);
  if (relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)) return relCwd;
  if (rootDir) {
    const relRoot = path.relative(rootDir, absPath);
    if (relRoot && !relRoot.startsWith('..') && !path.isAbsolute(relRoot)) return relRoot;
  }
  return absPath;
}

// Servers may echo a differently-encoded file URI (drive-letter case, %3A vs :).
// Key diagnostics and edits by normalized path instead of raw URI.
function uriKey(uri, isWin = IS_WIN) {
  const localPath = safeFileURLToPath(uri);
  if (localPath !== null) {
    const slashed = localPath.split(path.sep).join('/').replace(/\\/g, '/');
    return isWin ? slashed.toLowerCase() : slashed;
  }
  return String(uri);
}

module.exports = {
  CliError,
  IS_WIN,
  SKIP_DECLARATION_KEYWORDS,
  createLineReader,
  debug,
  displayPath,
  escapeRegExp,
  findRootByMarkers,
  globToRegExp,
  hasAnyMarker,
  isDebug,
  normalizeUserPath,
  parseTarget,
  readLine,
  readRawLine,
  resolveExecutable,
  resolveLocalBin,
  resolveTargetPosition,
  resolveTargetPositionInLine,
  safeFileURLToPath,
  setDebug,
  sleep,
  spawnPlan,
  uriKey,
  winQuote,
};
