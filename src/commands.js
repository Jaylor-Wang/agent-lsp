const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { SEVERITY_LABEL, SYMBOL_KIND_NAMES, serversForFile } = require('./config');
const { connectOrStartDaemon, getDaemonStatus, stopDaemon } = require('./daemon-client');
const { applyWorkspaceEditsToDisk, extractWorkspaceEdits } = require('./edits');
const { withLspClient } = require('./lsp-connection');
const {
  CliError,
  createLineReader,
  debug,
  displayPath,
  findRootByMarkers,
  hasAnyMarker,
  normalizeUserPath,
  parseTarget,
  resolveExecutable,
  resolveLocalBin,
  resolveTargetPosition,
  safeFileURLToPath,
  sleep,
  spawnPlan,
  uriKey,
} = require('./utils');

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function flattenHover(contents) {
  if (!contents) return '';
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents.map((c) => (typeof c === 'string' ? c : c?.value || '')).join('\n\n');
  }
  if (typeof contents === 'object') {
    if (typeof contents.value === 'string') return contents.value;
    if (contents.language !== undefined) return contents.value || '';
  }
  return '';
}

function stripLoading(text) {
  return text.replace(/\(loading\.\.\.\)\s*/g, '');
}

function buildLocationRecord(uri, range, rootDir, readLineFn) {
  const localPath = safeFileURLToPath(uri);
  if (!localPath || !range?.start) return null;
  const line = range.start.line + 1;
  const col = range.start.character + 1;
  const endLine = range.end ? range.end.line + 1 : line;
  const endCol = range.end ? range.end.character + 1 : col;
  const snippet = readLineFn(localPath, range.start.line);
  return {
    path: displayPath(localPath, rootDir),
    uri,
    line,
    col,
    endLine,
    endCol,
    snippet,
  };
}

function emitLocation(uri, range, note, rootDir, readLineFn) {
  const rec = buildLocationRecord(uri, range, rootDir, readLineFn);
  if (!rec) return;
  console.log(
    `${rec.path}:${rec.line}:${rec.col}${rec.snippet ? `  ${rec.snippet}` : ''}${note ? `  ${note}` : ''}`,
  );
}

// A definition that resolves back to an `import` line means module resolution failed.
function definitionLooksUnresolved(result, sourceUri, readLineFn) {
  if (!result) return true;
  const locations = Array.isArray(result) ? result : [result];
  if (locations.length === 0) return true;
  const sourceKey = uriKey(sourceUri);
  return locations.every((loc) => {
    const uri = loc.uri || loc.targetUri;
    const range = loc.range || loc.targetSelectionRange || loc.targetRange;
    if (!uri || !range?.start) return true;
    if (uriKey(uri) !== sourceKey) return false;
    const localPath = safeFileURLToPath(uri);
    if (!localPath) return false;
    return /^\s*import\b/.test(readLineFn(localPath, range.start.line));
  });
}

// ---------------------------------------------------------------------------
// Navigation commands
// ---------------------------------------------------------------------------

function requireFileTarget(targetStr, label = '<file>:<line>[:<col>]') {
  const target = parseTarget(targetStr);
  if (!target?.filePath) {
    throw new CliError(`Error: missing target. Expected ${label}.`, 2);
  }
  if (!fs.existsSync(target.filePath) || !fs.statSync(target.filePath).isFile()) {
    throw new CliError(`Error: file not found: ${target.filePath}`, 2);
  }
  return target;
}

function requireNavServer(config, filePath) {
  const navServers = serversForFile(config, filePath, { navigationOnly: true });
  if (navServers.length === 0) {
    const ext = path.extname(filePath);
    throw new CliError(
      `Error: no navigation server configured for "${ext}" files (only linters match).`,
      2,
    );
  }
  return navServers[0];
}

async function syncAndSettle(client, filePath, server, opts) {
  const refreshed = await client.refreshOpenDocuments();
  const sync = await client.syncDocument(filePath);
  const readyBudget = opts.readyTimeout || server.readyTimeout;
  const needsFullSettle = !client.isWarm();
  const changed = sync.changed || refreshed > 0;
  let settled;
  if (needsFullSettle) {
    settled = await client.settle(readyBudget, 250);
  } else if (changed) {
    settled = await client.settle(Math.min(readyBudget || 4000, 3000), 80);
  } else {
    settled = await client.settle(Math.min(readyBudget || 2000, 1500), 0);
  }
  return { uri: sync.uri, changed, settled, warmHit: !needsFullSettle && !changed };
}

async function runNavigation(action, targetStr, opts) {
  const target = requireFileTarget(targetStr);
  const server = requireNavServer(opts.config, target.filePath);

  const pos = resolveTargetPosition(
    target.filePath,
    target.line,
    target.col,
    target.colProvided,
    opts.symbol,
  );
  target.line = pos.line;
  target.col = pos.col;

  const root = findRootByMarkers(path.dirname(target.filePath), server.rootMarkers);
  const readLineFn = createLineReader();

  return withLspClient(server, root, opts, async (client) => {
    const { uri } = await syncAndSettle(client, target.filePath, server, opts);

    const position = { line: target.line - 1, character: target.col - 1 };

    if (action === 'def') {
      let result = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        result = await client.request('textDocument/definition', {
          textDocument: { uri },
          position,
        });
        if (!definitionLooksUnresolved(result, uri, readLineFn)) break;
        await sleep(400);
        await client.settle(2000, 100);
      }
      const locations = !result ? [] : Array.isArray(result) ? result : [result];
      const unresolved = locations.length > 0 && definitionLooksUnresolved(result, uri, readLineFn);

      if (opts.json) {
        const records = [];
        for (const loc of locations) {
          const locUri = loc.uri || loc.targetUri;
          const range = loc.range || loc.targetSelectionRange || loc.targetRange;
          if (!locUri || !range) continue;
          const rec = buildLocationRecord(locUri, range, root, readLineFn);
          if (rec) records.push({ ...rec, unresolved });
        }
        console.log(JSON.stringify(records, null, 2));
        return 0;
      }

      if (locations.length === 0) {
        console.log('No definition found.');
      } else {
        for (const loc of locations) {
          const locUri = loc.uri || loc.targetUri;
          const range = loc.range || loc.targetSelectionRange || loc.targetRange;
          if (locUri && range) {
            emitLocation(locUri, range, unresolved ? '(unresolved import)' : '', root, readLineFn);
          }
        }
      }
      return 0;
    }

    if (action === 'ref') {
      const result = await client.request('textDocument/references', {
        textDocument: { uri },
        position,
        context: { includeDeclaration: opts.includeDecl },
      });
      const locations = Array.isArray(result) ? result : [];
      const limit = opts.limit;
      const sliced = locations.slice(0, limit);

      if (opts.json) {
        const records = sliced
          .map((loc) => buildLocationRecord(loc.uri, loc.range, root, readLineFn))
          .filter(Boolean);
        console.log(JSON.stringify(records, null, 2));
        return 0;
      }

      if (locations.length === 0) {
        console.log('No references found.');
        return 0;
      }
      for (const loc of sliced) emitLocation(loc.uri, loc.range, '', root, readLineFn);
      if (locations.length > limit) {
        console.log(`... ${locations.length - limit} more (raise with --limit)`);
      }
      return 0;
    }

    if (action === 'hover') {
      let result = null;
      let text = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        result = await client.request('textDocument/hover', { textDocument: { uri }, position });
        text = stripLoading(flattenHover(result?.contents)).trim();
        if (text && !/^\(loading/.test(text)) break;
        await sleep(400);
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              path: displayPath(target.filePath, root),
              line: target.line,
              col: target.col,
              contents: text || null,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      if (!text) {
        console.log('No hover information available (is the cursor on an identifier?).');
        return 0;
      }
      console.log(text);
      return 0;
    }

    return 0;
  });
}

// ---------------------------------------------------------------------------
// Symbols, Rename & Code Actions
// ---------------------------------------------------------------------------

function formatDocumentSymbols(symbols, indent = '  ') {
  const lines = [];
  for (const sym of symbols) {
    const kind = SYMBOL_KIND_NAMES[sym.kind] || 'symbol';
    const range = sym.selectionRange || sym.range || sym.location?.range;
    const pos = range ? ` (line ${range.start.line + 1}:${range.start.character + 1})` : '';
    lines.push(`${indent}${kind.padEnd(12)} ${sym.name}${pos}`);
    if (sym.children && sym.children.length > 0) {
      lines.push(...formatDocumentSymbols(sym.children, `${indent}  `));
    }
  }
  return lines;
}

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.venv',
  'venv',
  '__pycache__',
]);

function findWarmupFileForServer(root, server) {
  const fileTypes = new Set((server.fileTypes || []).map((e) => e.toLowerCase()));
  if (fileTypes.size === 0) return null;

  const preferred = [
    'src/index.ts',
    'src/main.ts',
    'src/index.js',
    'src/main.js',
    'src/lib.rs',
    'src/main.rs',
    'index.ts',
    'index.js',
    'main.py',
    'app.py',
  ];
  for (const rel of preferred) {
    const full = path.join(root, rel);
    if (fileTypes.has(path.extname(rel).toLowerCase()) && fs.existsSync(full)) {
      return full;
    }
  }

  // Shallow scan of root and src/ for any file matching server.fileTypes
  const dirsToScan = [path.join(root, 'src'), root];
  for (const dir of dirsToScan) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && fileTypes.has(path.extname(entry.name).toLowerCase())) {
        return path.join(dir, entry.name);
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_SCAN_DIRS.has(entry.name)) continue;
      let nested;
      try {
        nested = fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of nested) {
        if (child.isFile() && fileTypes.has(path.extname(child.name).toLowerCase())) {
          return path.join(dir, entry.name, child.name);
        }
      }
    }
  }

  return null;
}

function selectWorkspaceServer(config, root, resolver = resolveExecutable) {
  const available = [];
  for (const [name, server] of Object.entries(config?.servers || {})) {
    if (!server || server.disabled || server.isLinter || !server.command) continue;
    if (!resolver(server.command)) continue;
    available.push({ name, ...server });
  }
  if (available.length === 0) return null;

  // Pass 1: specific project markers (excluding generic '.' and '.git')
  for (const server of available) {
    const specificMarkers = (server.rootMarkers || []).filter(
      (m) => m && m !== '.' && m !== '.git',
    );
    if (hasAnyMarker(root, specificMarkers)) return server;
  }

  // Pass 2: match by actual source files in root / src
  for (const server of available) {
    if (findWarmupFileForServer(root, server)) return server;
  }

  // Pass 3: fallback to first available navigation server
  return available[0];
}

async function runSymbols(targetStr, opts) {
  const config = opts.config;
  const resolvedTarget = targetStr ? normalizeUserPath(targetStr) : '';
  const isFile = Boolean(
    resolvedTarget && fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile(),
  );

  if (isFile) {
    const server = requireNavServer(config, resolvedTarget);
    const root = findRootByMarkers(path.dirname(resolvedTarget), server.rootMarkers);
    return withLspClient(server, root, opts, async (client) => {
      const { uri } = await syncAndSettle(client, resolvedTarget, server, opts);
      const result = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
      const symbols = Array.isArray(result) ? result : [];
      if (opts.json) {
        console.log(JSON.stringify(symbols, null, 2));
        return 0;
      }
      if (symbols.length === 0) {
        console.log(`[lsp symbols] No symbols found in ${displayPath(resolvedTarget, root)}.`);
        return 0;
      }
      console.log(
        `[lsp symbols] ${displayPath(resolvedTarget, root)} (${symbols.length} top-level symbols):`,
      );
      for (const line of formatDocumentSymbols(symbols)) {
        console.log(line);
      }
      return 0;
    });
  }

  // Workspace symbol search
  const query = opts.query ?? targetStr ?? '';
  const root = process.cwd();
  const chosenServer = selectWorkspaceServer(config, root);
  if (!chosenServer) {
    throw new CliError('Error: no available language server for workspace symbol search.', 2);
  }

  return withLspClient(chosenServer, root, opts, async (client) => {
    const refreshed = await client.refreshOpenDocuments();
    const warmupFile = findWarmupFileForServer(root, chosenServer);
    let openedOrChanged = refreshed > 0;
    if (warmupFile) {
      debug(`workspace/symbol warm-up syncDocument: ${warmupFile}`);
      const sync = await client.syncDocument(warmupFile);
      if (sync.changed) openedOrChanged = true;
    }
    const readyBudget = opts.readyTimeout || chosenServer.readyTimeout;
    if (!client.isWarm()) {
      await client.settle(readyBudget, 250);
    } else if (openedOrChanged) {
      await client.settle(Math.min(readyBudget || 4000, 3000), 80);
    } else {
      await client.settle(Math.min(readyBudget || 2000, 1500), 0);
    }
    const result = await client.request('workspace/symbol', { query });
    const symbols = Array.isArray(result) ? result : [];
    const limit = opts.limit;

    if (opts.json) {
      console.log(JSON.stringify(symbols.slice(0, limit), null, 2));
      return 0;
    }
    if (symbols.length === 0) {
      console.log(`[lsp symbols] No workspace symbols found matching "${query}".`);
      return 0;
    }
    console.log(`[lsp symbols] Workspace query "${query}" (${symbols.length} matches):`);
    for (const sym of symbols.slice(0, limit)) {
      const kind = SYMBOL_KIND_NAMES[sym.kind] || 'symbol';
      let locStr = '';
      if (sym.location?.uri && sym.location?.range?.start) {
        const locPath = safeFileURLToPath(sym.location.uri);
        if (locPath) {
          const line = sym.location.range.start.line + 1;
          const col = sym.location.range.start.character + 1;
          locStr = `${displayPath(locPath, root)}:${line}:${col}`;
        }
      }
      const container = sym.containerName ? ` (${sym.containerName})` : '';
      console.log(`  ${locStr.padEnd(35)} ${kind.padEnd(10)} ${sym.name}${container}`);
    }
    if (symbols.length > limit) {
      console.log(`  ... and ${symbols.length - limit} more (raise with --limit)`);
    }
    return 0;
  });
}

async function runRename(targetStr, newName, opts) {
  if (!newName) {
    throw new CliError(
      'Error: missing newName. Expected: lsp rename <file:line[:col]> <newName> [--apply]',
      2,
    );
  }
  const target = requireFileTarget(targetStr);
  const pos = resolveTargetPosition(
    target.filePath,
    target.line,
    target.col,
    target.colProvided,
    opts.symbol,
  );
  target.line = pos.line;
  target.col = pos.col;

  const server = requireNavServer(opts.config, target.filePath);
  const root = findRootByMarkers(path.dirname(target.filePath), server.rootMarkers);
  const readLineFn = createLineReader();

  return withLspClient(server, root, opts, async (client) => {
    const { uri } = await syncAndSettle(client, target.filePath, server, opts);

    const position = { line: target.line - 1, character: target.col - 1 };

    const renameProvider = client.capabilities?.renameProvider;
    if (renameProvider && typeof renameProvider === 'object' && renameProvider.prepareProvider) {
      try {
        const prepared = await client.request('textDocument/prepareRename', {
          textDocument: { uri },
          position,
        });
        if (prepared === null) {
          throw new CliError(
            'Error: symbol at target position cannot be renamed (prepareRename returned null).',
            1,
          );
        }
      } catch (err) {
        if (err instanceof CliError) throw err;
        debug(`prepareRename ignored error: ${err.message}`);
      }
    }

    const editResult = await client.request('textDocument/rename', {
      textDocument: { uri },
      position,
      newName,
    });

    const { edits, unsupportedOps } = extractWorkspaceEdits(editResult);
    const fileCount = new Set(edits.map((e) => e.fileKey)).size;

    if (edits.length === 0 && unsupportedOps.length === 0) {
      if (opts.json) {
        console.log(
          JSON.stringify({ applied: false, fileCount: 0, editCount: 0, edits: [] }, null, 2),
        );
      } else {
        console.log(
          'No rename edits returned by server (is the cursor on a renameable identifier?).',
        );
      }
      return 0;
    }

    if (!opts.apply) {
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              applied: false,
              fileCount,
              editCount: edits.length,
              unsupportedOps,
              edits: edits.map((e) => ({
                path: displayPath(e.filePath, root),
                line: e.range.start.line + 1,
                col: e.range.start.character + 1,
                endLine: e.range.end.line + 1,
                endCol: e.range.end.character + 1,
                newText: e.newText,
                current: readLineFn(e.filePath, e.range.start.line),
              })),
            },
            null,
            2,
          ),
        );
        return 0;
      }

      console.log('[lsp rename] Proposed changes (Dry-Run — pass --apply to execute):\n');
      for (const e of edits) {
        const line = e.range.start.line + 1;
        const col = e.range.start.character + 1;
        const origSnippet = readLineFn(e.filePath, e.range.start.line);
        console.log(
          `  ${displayPath(e.filePath, root)}:${line}:${col} -> replace with "${e.newText}"`,
        );
        if (origSnippet) console.log(`    current: ${origSnippet}`);
      }
      if (unsupportedOps.length > 0) {
        const kinds = unsupportedOps.map((op) => op.kind).join(', ');
        console.log(
          `\nWarning: server also returned ${unsupportedOps.length} unsupported file operation(s) (${kinds}).`,
        );
      }
      console.log(
        `\nTotal: ${edits.length} edit(s) across ${fileCount} file(s). Use --apply to write to disk.`,
      );
      return 0;
    }

    if (unsupportedOps.length > 0) {
      const kinds = unsupportedOps.map((op) => op.kind).join(', ');
      throw new CliError(
        `Error: refusing --apply because server returned ${unsupportedOps.length} unsupported file operation(s) (${kinds}).`,
        1,
      );
    }

    const summary = applyWorkspaceEditsToDisk(edits);
    await client.refreshOpenDocuments();
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            applied: true,
            fileCount: summary.fileCount,
            editCount: summary.editCount,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    console.log(
      `[lsp rename] Successfully applied ${summary.editCount} edit(s) across ${summary.fileCount} file(s).`,
    );
    return 0;
  });
}

async function collectDiagnosticsForAction(client, uri, maxMs, allowCached) {
  const supportsPull = Boolean(client.capabilities?.diagnosticProvider);
  if (supportsPull) {
    try {
      const report = await client.request(
        'textDocument/diagnostic',
        { textDocument: { uri } },
        maxMs,
      );
      if (report && Array.isArray(report.items)) return report.items;
    } catch (err) {
      debug(`action pull diagnostics failed: ${err.message}`);
    }
  }
  if (allowCached) {
    const existing = await client.getCachedDiagnostics(uri);
    if (existing !== null) return existing;
  }
  return client.waitForDiagnostics(uri, Math.min(maxMs, 2000), { allowCached });
}

async function runCodeAction(targetStr, opts) {
  const target = requireFileTarget(targetStr);
  const pos = resolveTargetPosition(
    target.filePath,
    target.line,
    target.col,
    target.colProvided,
    opts.symbol,
  );
  target.line = pos.line;
  target.col = pos.col;

  const server = requireNavServer(opts.config, target.filePath);
  const root = findRootByMarkers(path.dirname(target.filePath), server.rootMarkers);

  return withLspClient(server, root, opts, async (client) => {
    const { uri, changed } = await syncAndSettle(client, target.filePath, server, opts);

    const zeroLine = target.line - 1;
    const position = { line: zeroLine, character: target.col - 1 };

    const allDiags = await collectDiagnosticsForAction(
      client,
      uri,
      opts.diagTimeout || 4000,
      !changed,
    );
    const matchingDiags = allDiags.filter((d) => {
      if (!d?.range?.start || !d?.range?.end) return false;
      const overlapsLine = d.range.start.line <= zeroLine && d.range.end.line >= zeroLine;
      if (!overlapsLine) return false;
      if (opts.errorsOnly && d.severity !== 1) return false;
      return true;
    });

    const context = { diagnostics: matchingDiags };
    if (opts.errorsOnly) context.only = ['quickfix'];

    const result = await client.request('textDocument/codeAction', {
      textDocument: { uri },
      range: { start: position, end: position },
      context,
    });
    const actions = Array.isArray(result) ? result : [];

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            path: displayPath(target.filePath, root),
            line: target.line,
            col: target.col,
            diagnostics: matchingDiags.length,
            actions: actions.map((act) => ({
              title: act.title,
              kind: act.kind || null,
              isPreferred: Boolean(act.isPreferred),
            })),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (actions.length === 0) {
      console.log('No code actions available at this position.');
      return 0;
    }
    console.log(
      `[lsp action] Available code actions for ${displayPath(target.filePath, root)}:${target.line}:${target.col}:`,
    );
    actions.forEach((act, idx) => {
      const kind = act.kind ? ` [${act.kind}]` : '';
      console.log(`  ${idx + 1}.${kind} ${act.title}`);
    });
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

async function diagnosticsFromServer(server, filePath, root, maxMs, opts = {}) {
  const t0 = Date.now();
  return withLspClient(server, root, opts, async (client) => {
    const { uri, changed, settled, warmHit } = await syncAndSettle(client, filePath, server, opts);
    debug(
      `${server.name}: sync+settle ${Date.now() - t0}ms, settled=${settled}, changed=${changed}, warmHit=${warmHit}`,
    );

    const supportsPull = Boolean(client.capabilities?.diagnosticProvider);
    debug(`${server.name}: pullDiagnostics=${supportsPull}`);
    if (supportsPull && !server.forcePushDiagnostics) {
      const pullStart = Date.now();
      try {
        const report = await client.request(
          'textDocument/diagnostic',
          { textDocument: { uri } },
          maxMs,
        );
        debug(
          `${server.name}: pull answered in ${Date.now() - pullStart}ms, items=${report?.items ? report.items.length : 'n/a'}`,
        );
        if (report && Array.isArray(report.items)) return report.items;
      } catch (err) {
        debug(`${server.name}: pull failed after ${Date.now() - pullStart}ms: ${err.message}`);
      }
    }
    const pushStart = Date.now();
    const items = await client.waitForDiagnostics(uri, maxMs, { allowCached: !changed });
    debug(`${server.name}: push collected ${items.length} in ${Date.now() - pushStart}ms`);
    return items;
  });
}

async function runFileDiagnostics(filePath, opts) {
  const config = opts.config;
  const abs = normalizeUserPath(filePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new CliError(`Error: file not found: ${abs}`, 2);
  }
  const servers = serversForFile(config, abs, {});
  if (servers.length === 0) {
    throw new CliError(`Error: no language server configured for ${path.extname(abs)} files.`, 2);
  }

  // Query all matching servers concurrently while preserving deterministic output order.
  const serverResults = await Promise.all(
    servers.map(async (server) => {
      const allowFallback =
        !Array.isArray(server.rootMarkers) ||
        server.rootMarkers.length === 0 ||
        server.rootMarkers.includes('.');
      const root = findRootByMarkers(path.dirname(abs), server.rootMarkers, { allowFallback });
      if (!root) {
        return { server, status: 'skipped', items: [], error: 'no matching root marker' };
      }
      try {
        const rawItems = await diagnosticsFromServer(server, abs, root, opts.diagTimeout, opts);
        const filtered = opts.errorsOnly
          ? rawItems.filter((item) => item && item.severity === 1)
          : rawItems;
        return { server, status: 'ok', items: filtered, error: null };
      } catch (err) {
        return { server, status: 'unavailable', items: [], error: err.message.split('\n')[0] };
      }
    }),
  );

  let total = 0;
  let errors = 0;
  const allDiags = [];

  for (const res of serverResults) {
    if (res.status !== 'ok') continue;
    res.items.sort((a, b) => {
      const al = a?.range?.start?.line ?? 0;
      const bl = b?.range?.start?.line ?? 0;
      if (al !== bl) return al - bl;
      return (a?.range?.start?.character ?? 0) - (b?.range?.start?.character ?? 0);
    });
    for (const item of res.items) {
      const line = (item?.range?.start?.line ?? 0) + 1;
      const col = (item?.range?.start?.character ?? 0) + 1;
      const severity = SEVERITY_LABEL[item?.severity] || 'info';
      const message = String(item?.message ?? '').split('\n')[0];
      if (item?.severity === 1) errors++;
      total++;
      allDiags.push({
        file: displayPath(abs),
        line,
        col,
        severity,
        severityCode: item?.severity ?? 3,
        server: res.server.name,
        code: item?.code ?? null,
        message,
      });
    }
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          file: displayPath(abs),
          errorsOnly: Boolean(opts.errorsOnly),
          servers: serverResults.map((r) => ({
            name: r.server.name,
            status: r.status,
            count: r.items.length,
            error: r.error,
          })),
          diagnostics: allDiags,
          total,
          errors,
        },
        null,
        2,
      ),
    );
    return errors > 0 ? 1 : 0;
  }

  console.log(`[lsp diag] ${displayPath(abs)}`);
  for (const res of serverResults) {
    if (res.status === 'skipped') {
      console.log(`  ${res.server.name}: skipped (${res.error})`);
      continue;
    }
    if (res.status !== 'ok') {
      console.log(`  ${res.server.name}: unavailable (${res.error})`);
      continue;
    }
    if (res.items.length === 0) {
      console.log(`  ${res.server.name}: clean`);
      continue;
    }
    for (const item of res.items) {
      const line = (item?.range?.start?.line ?? 0) + 1;
      const col = (item?.range?.start?.character ?? 0) + 1;
      const severity = SEVERITY_LABEL[item?.severity] || 'info';
      const message = String(item?.message ?? '').split('\n')[0];
      console.log(
        `  ${displayPath(abs)}:${line}:${col}  ${severity}  [${res.server.name}] ${message}`,
      );
    }
  }

  console.log(
    `[lsp diag] ${total} problem${total === 1 ? '' : 's'} (${errors} error${errors === 1 ? '' : 's'})`,
  );
  return errors > 0 ? 1 : 0;
}

function runSync(plan, cwd, capture = false) {
  return spawnSync(plan.cmd, plan.argv, {
    cwd,
    stdio: capture ? 'pipe' : 'inherit',
    encoding: capture ? 'utf-8' : undefined,
    windowsHide: true,
    windowsVerbatimArguments: plan.verbatim,
  });
}

function findDiagnosticRoot(startDir, diagnosticsConfig) {
  const allMarkers = [];
  for (const entry of Object.values(diagnosticsConfig || {})) {
    for (const m of entry?.rootMarkers || []) {
      if (m && m !== '.') allMarkers.push(m);
    }
  }
  if (allMarkers.length === 0) return startDir;
  return findRootByMarkers(startDir, allMarkers);
}

function buildDiagnosticPlan(root, bin, args, localBinName) {
  const local = localBinName === bin ? resolveLocalBin(root, bin) : null;
  const label = local ? `${bin} (local)` : bin;

  if (local) {
    const plan = local.viaNode
      ? spawnPlan(process.execPath, [local.exe, ...args])
      : spawnPlan(local.exe, args);
    return { plan, label, skippedReason: null };
  }

  const exe = resolveExecutable(bin);
  if (!exe) {
    return { plan: null, label, skippedReason: `${bin} not installed` };
  }
  return { plan: spawnPlan(exe, args), label, skippedReason: null };
}

function runProjectDiagnostics(dirArg, opts) {
  const config = opts.config;
  const requestedDir = dirArg ? normalizeUserPath(dirArg) : process.cwd();
  if (!fs.existsSync(requestedDir)) {
    throw new CliError(`Error: path not found: ${requestedDir}`, 2);
  }
  const root = findDiagnosticRoot(requestedDir, config.diagnostics);
  if (!opts.json) {
    console.log(`[lsp diag] project: ${root}`);
  }

  let ran = 0;
  let failed = 0;
  const checks = [];

  for (const [id, entry] of Object.entries(config.diagnostics || {})) {
    if (!hasAnyMarker(root, entry?.rootMarkers)) continue;
    for (const command of entry.commands || []) {
      if (!command || command.length === 0) continue;
      const [bin, ...args] = command;
      const { plan, label, skippedReason } = buildDiagnosticPlan(root, bin, args, entry.localBin);
      if (!plan) {
        if (!opts.json) console.log(`--- ${id}: skipped (${skippedReason}) ---`);
        checks.push({ id, command: [bin, ...args], status: 'skipped', reason: skippedReason });
        continue;
      }

      if (!opts.json) console.log(`--- ${id}: ${label} ${args.join(' ')} ---`);
      ran++;
      const result = runSync(plan, root, Boolean(opts.json));
      const ok = !result.error && result.status === 0;
      if (!ok) {
        failed++;
        if (result.error && !opts.json) {
          console.error(`Error executing ${label}: ${result.error.message}`);
        }
      }
      checks.push({
        id,
        command: [label, ...args],
        status: ok ? 'passed' : 'failed',
        exitCode: result.status,
        error: result.error ? result.error.message : null,
        stdout: opts.json ? result.stdout || '' : undefined,
        stderr: opts.json ? result.stderr || '' : undefined,
      });
    }
  }

  if (ran === 0) {
    const tsEntry = config.diagnostics?.typescript;
    if (tsEntry) {
      const { plan, label } = buildDiagnosticPlan(root, 'tsc', ['--noEmit'], 'tsc');
      if (plan) {
        if (!opts.json) console.log(`--- typescript: ${label} --noEmit (fallback) ---`);
        const result = runSync(plan, root, Boolean(opts.json));
        const ok = !result.error && result.status === 0;
        if (!ok) {
          failed++;
          if (result.error && !opts.json) {
            console.error(`Error executing ${label}: ${result.error.message}`);
          }
        }
        ran++;
        checks.push({
          id: 'typescript',
          command: [label, '--noEmit'],
          fallback: true,
          status: ok ? 'passed' : 'failed',
          exitCode: result.status,
          error: result.error ? result.error.message : null,
          stdout: opts.json ? result.stdout || '' : undefined,
          stderr: opts.json ? result.stderr || '' : undefined,
        });
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ project: root, ran, failed, checks }, null, 2));
    return failed > 0 ? 1 : 0;
  }

  if (ran === 0) {
    console.log(
      'No configured diagnostics apply to this directory. Configure `diagnostics` in .lsp.json or ~/.config/agent-lsp/lsp.json.',
    );
    return 0;
  }
  console.log(
    failed === 0 ? '[lsp diag] all checks passed' : `[lsp diag] ${failed} check(s) failed`,
  );
  return failed > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// servers
// ---------------------------------------------------------------------------

function listServers(opts) {
  const config = opts.config;
  const entries = [];

  for (const [name, server] of Object.entries(config?.servers || {})) {
    if (!server?.command) {
      if (server?.disabled) {
        entries.push({
          name,
          disabled: true,
          kind: null,
          available: false,
          executable: null,
          fileTypes: [],
        });
      }
      continue;
    }
    const exe = resolveExecutable(server.command);
    entries.push({
      name,
      disabled: false,
      kind: server.isLinter ? 'linter' : 'nav',
      available: Boolean(exe),
      executable: exe,
      fileTypes: server.fileTypes || [],
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(entries, null, 2));
    return 0;
  }

  let rows = 0;
  for (const entry of entries) {
    if (entry.disabled) {
      console.log(`${entry.name.padEnd(18)} disabled`);
      continue;
    }
    const exts = entry.fileTypes.join(',');
    console.log(
      `${entry.name.padEnd(18)} ${entry.kind.padEnd(6)} ${entry.available ? 'ok   ' : 'MISSING'} ${exts}`,
    );
    if (entry.executable) console.log(`${''.padEnd(18)}        ${entry.executable}`);
    rows++;
  }
  if (rows === 0) console.log('No servers configured.');
  return 0;
}

// ---------------------------------------------------------------------------
// daemon management
// ---------------------------------------------------------------------------

function formatDurationMs(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}m` : `${min}m${rem}s`;
}

async function runDaemon(subcmd, opts) {
  const action = subcmd || 'status';

  if (action === 'status') {
    const status = await getDaemonStatus(opts);
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }
    if (!status.running) {
      console.log(`Daemon is not running (endpoint: ${status.endpoint}).`);
      return 0;
    }
    console.log(
      `[lsp daemon] running (pid=${status.pid}, uptime=${formatDurationMs(status.uptimeMs)}, idleTimeout=${formatDurationMs(status.defaultIdleTimeoutMs)})`,
    );
    console.log(`  endpoint: ${status.endpoint}`);
    if (!status.sessions || status.sessions.length === 0) {
      console.log('  sessions: none');
      return 0;
    }
    console.log(`  sessions (${status.sessions.length}):`);
    for (const s of status.sessions) {
      const state = s.warmed ? 'warm' : 'init';
      console.log(
        `    ${s.server.padEnd(15)} pid=${String(s.pid || '-').padEnd(7)} ${state.padEnd(5)} docs=${String(s.openDocs).padEnd(3)} idle-left=${formatDurationMs(s.idleRemainingMs).padEnd(6)} ${s.rootDir}`,
      );
    }
    return 0;
  }

  if (action === 'stop') {
    const res = await stopDaemon(opts);
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (!res.wasRunning) {
      console.log('Daemon is not running.');
    } else {
      console.log(`[lsp daemon] stopped (${res.sessionsClosed} active session(s) closed).`);
    }
    return 0;
  }

  if (action === 'restart') {
    await stopDaemon(opts);
    const channel = await connectOrStartDaemon(opts);
    const status = await channel.call('daemon/status', {}, 3000);
    channel.close();
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
      return 0;
    }
    console.log(`[lsp daemon] restarted (pid=${status.pid}, endpoint=${status.endpoint}).`);
    return 0;
  }

  throw new CliError(`Unknown daemon subcommand: ${action}. Expected status, stop, or restart.`, 2);
}

module.exports = {
  buildLocationRecord,
  definitionLooksUnresolved,
  diagnosticsFromServer,
  findDiagnosticRoot,
  findWarmupFileForServer,
  flattenHover,
  formatDocumentSymbols,
  listServers,
  runCodeAction,
  runDaemon,
  runFileDiagnostics,
  runNavigation,
  runProjectDiagnostics,
  runRename,
  runSymbols,
  selectWorkspaceServer,
  stripLoading,
};
