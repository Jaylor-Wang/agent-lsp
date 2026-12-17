const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  findRootByMarkers,
  hasAnyMarker,
  normalizeUserPath,
  parseTarget,
  resolveLocalBin,
  resolveTargetPositionInLine,
  safeFileURLToPath,
  spawnPlan,
  uriKey,
  winQuote,
} = require('../src/utils');

test('resolveTargetPositionInLine: col 1 snaps past top-level declaration keywords', () => {
  const line1 = 'export async function getStoredProxy(cfg) {';
  assert.deepEqual(resolveTargetPositionInLine(line1, 10, 1, false, null), {
    line: 10,
    col: line1.indexOf('getStoredProxy') + 1,
  });

  const line2 = 'async function runNavigation(action, targetStr, opts) {';
  assert.deepEqual(resolveTargetPositionInLine(line2, 836, 1, false, null), {
    line: 836,
    col: line2.indexOf('runNavigation') + 1,
  });

  const line3 = '  const foo = bar;';
  assert.deepEqual(resolveTargetPositionInLine(line3, 5, 1, false, null), {
    line: 5,
    col: line3.indexOf('foo') + 1,
  });

  const line4 = 'pub async fn handle_req() {}';
  assert.deepEqual(resolveTargetPositionInLine(line4, 2, 1, false, null), {
    line: 2,
    col: line4.indexOf('handle_req') + 1,
  });
});

test('resolveTargetPositionInLine: preserves non-keyword col 1 and explicit col > 1', () => {
  assert.deepEqual(resolveTargetPositionInLine('foo(bar);', 3, 1, false, null), {
    line: 3,
    col: 1,
  });
  assert.deepEqual(resolveTargetPositionInLine('export const alpha = 1;', 3, 8, true, null), {
    line: 3,
    col: 8,
  });
});

test('resolveTargetPositionInLine: -s prefers whole-word match over substring and escapes regex chars', () => {
  const line = 'const validId = id + 1;';
  assert.deepEqual(resolveTargetPositionInLine(line, 12, 1, false, 'id'), {
    line: 12,
    col: line.indexOf('= id') + 3,
  });

  const dollarLine = 'const my$store = $store.get();';
  assert.deepEqual(resolveTargetPositionInLine(dollarLine, 4, 1, false, '$store'), {
    line: 4,
    col: dollarLine.indexOf('= $store') + 3,
  });

  const metaLine = 'const x = arr[0].foo(a+b);';
  assert.deepEqual(resolveTargetPositionInLine(metaLine, 7, 1, false, 'arr[0].foo'), {
    line: 7,
    col: metaLine.indexOf('arr[0].foo') + 1,
  });
});

test('findRootByMarkers walks up past "." fallback to locate project root', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-root-'));
  try {
    const nested = path.join(tmp, 'packages', 'app', 'src', 'deep');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'packages', 'app', 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(nested, 'index.ts'), 'export const x = 1;\n');

    const root = findRootByMarkers(nested, ['tsconfig.json', 'package.json', '.git', '.']);
    assert.equal(root, path.join(tmp, 'packages', 'app'));

    // Glob markers work as expected during upward walk
    fs.writeFileSync(path.join(tmp, 'vite.config.ts'), 'export default {};\n');
    const viteRoot = findRootByMarkers(nested, ['vite.config.*', '.']);
    assert.equal(viteRoot, tmp);

    // Falls back to startDir when nothing matches
    const fallback = findRootByMarkers(nested, ['Cargo.toml', '.']);
    assert.equal(fallback, nested);

    // Returns null when allowFallback is false and no marker matches
    assert.equal(findRootByMarkers(nested, ['Cargo.toml'], { allowFallback: false }), null);
    assert.equal(findRootByMarkers(nested, [], { allowFallback: false }), null);
    assert.equal(
      findRootByMarkers(nested, ['tsconfig.json'], { allowFallback: false }),
      path.join(tmp, 'packages', 'app'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hasAnyMarker supports exact names, *, ? and ignores "."', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-marker-'));
  try {
    fs.writeFileSync(path.join(tmp, 'tsconfig.app.json'), '{}');
    assert.equal(hasAnyMarker(tmp, ['.']), false);
    assert.equal(hasAnyMarker(tmp, ['tsconfig.*.json']), true);
    assert.equal(hasAnyMarker(tmp, ['tsconfig.???.json']), true);
    assert.equal(hasAnyMarker(tmp, ['tsconfig.?.json']), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('normalizeUserPath handles Windows MSYS/WSL paths and does not corrupt POSIX paths', () => {
  assert.equal(normalizeUserPath('/c/Users/dev/app.ts', true), 'C:\\Users\\dev\\app.ts');
  assert.equal(normalizeUserPath('/mnt/d/work/main.rs', true), 'D:\\work\\main.rs');
  assert.equal(normalizeUserPath('/mnt/', true), '');
  assert.equal(normalizeUserPath('/c/opt/app.ts', false), '/c/opt/app.ts');
  assert.equal(normalizeUserPath('/mnt/c/opt/app.ts', false), '/mnt/c/opt/app.ts');
});

test('parseTarget handles file, file:line, file:line:col and Windows drive paths', () => {
  const t1 = parseTarget('C:\\proj\\a.ts:42:7', true);
  assert.equal(t1.line, 42);
  assert.equal(t1.col, 7);
  assert.equal(t1.colProvided, true);
  assert.equal(t1.filePath, 'C:\\proj\\a.ts');

  const t2 = parseTarget('C:\\proj\\a.ts:0', true);
  assert.equal(t2.line, 1);
  assert.equal(t2.col, 1);
  assert.equal(t2.colProvided, false);
});

test('winQuote and spawnPlan protect cmd.exe metacharacters', () => {
  assert.equal(winQuote('simple'), 'simple');
  assert.equal(winQuote('a b'), '"a b"');
  assert.equal(winQuote('foo&calc'), '"foo&calc"');
  assert.equal(winQuote(''), '""');

  const cmdPlan = spawnPlan('C:\\tools\\vtsls.cmd', ['--stdio', 'a&b'], true);
  assert.equal(cmdPlan.verbatim, true);
  assert.equal(cmdPlan.viaShell, true);
  assert.match(cmdPlan.argv[3], /"a&b"/);

  const exePlan = spawnPlan('C:\\tools\\ruff.exe', ['server'], true);
  assert.equal(exePlan.verbatim, false);
  assert.equal(exePlan.viaShell, false);
});

test('uriKey and safeFileURLToPath handle casing and non-file URIs safely', () => {
  assert.equal(safeFileURLToPath('untitled:doc-1'), null);
  assert.equal(safeFileURLToPath('vscode-notebook-cell://abc/1'), null);
  assert.equal(uriKey('untitled:doc-1'), 'untitled:doc-1');
  assert.equal(
    uriKey('file:///C:/Users/Test/A.ts', true),
    uriKey('file:///c%3A/users/test/a.ts', true),
  );
});

test('resolveLocalBin detects extensionless typescript/bin/tsc as viaNode', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-localbin-'));
  try {
    const tsBinDir = path.join(tmp, 'node_modules', 'typescript', 'bin');
    fs.mkdirSync(tsBinDir, { recursive: true });
    const tscPath = path.join(tsBinDir, 'tsc');
    fs.writeFileSync(tscPath, '#!/usr/bin/env node\n');

    const resolved = resolveLocalBin(tmp, 'tsc', true);
    assert.deepEqual(resolved, { exe: tscPath, viaNode: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
