const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const {
  applyTextEditsToContent,
  applyWorkspaceEditsToDisk,
  detectEol,
  extractWorkspaceEdits,
} = require('../src/edits');

test('detectEol distinguishes CRLF and LF', () => {
  assert.equal(detectEol('a\r\nb\r\n'), '\r\n');
  assert.equal(detectEol('a\nb\n'), '\n');
  assert.equal(detectEol('single-line'), '\n');
});

test('applyTextEditsToContent preserves CRLF and handles multi-edit & multi-line ranges', () => {
  const crlfOriginal = 'const foo = 1;\r\nconst x = foo + foo;\r\n';
  const updated = applyTextEditsToContent(crlfOriginal, [
    {
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
      newText: 'renamed',
    },
    {
      range: { start: { line: 1, character: 10 }, end: { line: 1, character: 13 } },
      newText: 'renamed',
    },
    {
      range: { start: { line: 1, character: 16 }, end: { line: 1, character: 19 } },
      newText: 'renamed',
    },
  ]);
  assert.equal(updated, 'const renamed = 1;\r\nconst x = renamed + renamed;\r\n');

  const multiLineUpdated = applyTextEditsToContent('a\r\nb\r\nc\r\n', [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } },
      newText: 'x\ny',
    },
  ]);
  assert.equal(multiLineUpdated, 'x\r\ny\r\nc\r\n');
});

test('extractWorkspaceEdits reports unsupported resource operations and normalizes Windows URI keys', () => {
  const { edits, unsupportedOps } = extractWorkspaceEdits(
    {
      documentChanges: [
        { kind: 'rename', oldUri: 'file:///C:/a.ts', newUri: 'file:///C:/b.ts' },
        {
          textDocument: { uri: 'file:///C:/Demo/File.ts', version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: 'A',
            },
          ],
        },
        {
          textDocument: { uri: 'file:///c%3A/demo/file.ts', version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } },
              newText: 'B',
            },
          ],
        },
      ],
    },
    true,
  );

  assert.equal(unsupportedOps.length, 1);
  assert.equal(unsupportedOps[0].kind, 'rename');
  assert.equal(edits.length, 2);
  assert.equal(edits[0].fileKey, edits[1].fileKey);
});

test('applyWorkspaceEditsToDisk preserves per-file EOL atomically and aborts cleanly on missing file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-edits-'));
  try {
    const crlfFile = path.join(tmp, 'win.ts');
    const lfFile = path.join(tmp, 'unix.ts');
    fs.writeFileSync(crlfFile, 'export const oldSym = 1;\r\nconsole.log(oldSym);\r\n', 'utf-8');
    fs.writeFileSync(lfFile, 'import { oldSym } from "./win";\nconsole.log(oldSym);\n', 'utf-8');

    const edits = [
      {
        filePath: crlfFile,
        uri: pathToFileURL(crlfFile).toString(),
        range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } },
        newText: 'newSym',
      },
      {
        filePath: crlfFile,
        uri: pathToFileURL(crlfFile).toString(),
        range: { start: { line: 1, character: 12 }, end: { line: 1, character: 18 } },
        newText: 'newSym',
      },
      {
        filePath: lfFile,
        uri: pathToFileURL(lfFile).toString(),
        range: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
        newText: 'newSym',
      },
    ];

    const summary = applyWorkspaceEditsToDisk(edits);
    assert.deepEqual(summary, { fileCount: 2, editCount: 3 });
    assert.equal(
      fs.readFileSync(crlfFile, 'utf-8'),
      'export const newSym = 1;\r\nconsole.log(newSym);\r\n',
    );
    assert.equal(
      fs.readFileSync(lfFile, 'utf-8'),
      'import { newSym } from "./win";\nconsole.log(oldSym);\n',
    );

    // No temp files left behind
    const leftovers = fs.readdirSync(tmp).filter((f) => f.includes('.agent-lsp.'));
    assert.deepEqual(leftovers, []);

    // Pre-flight failure leaves existing files untouched
    assert.throws(() =>
      applyWorkspaceEditsToDisk([
        {
          filePath: lfFile,
          uri: pathToFileURL(lfFile).toString(),
          range: { start: { line: 0, character: 9 }, end: { line: 0, character: 15 } },
          newText: 'shouldNotWrite',
        },
        {
          filePath: path.join(tmp, 'does-not-exist.ts'),
          uri: pathToFileURL(path.join(tmp, 'does-not-exist.ts')).toString(),
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          newText: 'x',
        },
      ]),
    );
    assert.equal(
      fs.readFileSync(lfFile, 'utf-8'),
      'import { newSym } from "./win";\nconsole.log(oldSym);\n',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
