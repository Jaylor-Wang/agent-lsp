const fs = require('node:fs');
const path = require('node:path');

const { IS_WIN, safeFileURLToPath, uriKey } = require('./utils');

function detectEol(content) {
  const idx = content.indexOf('\n');
  if (idx > 0 && content[idx - 1] === '\r') return '\r\n';
  return '\n';
}

function extractWorkspaceEdits(editResult, isWin = IS_WIN) {
  const edits = [];
  const unsupportedOps = [];

  if (!editResult || typeof editResult !== 'object') {
    return { edits, unsupportedOps };
  }

  if (Array.isArray(editResult.documentChanges)) {
    for (const change of editResult.documentChanges) {
      if (!change || typeof change !== 'object') continue;
      if (change.kind === 'create' || change.kind === 'rename' || change.kind === 'delete') {
        unsupportedOps.push(change);
        continue;
      }
      if (change.textDocument?.uri && Array.isArray(change.edits)) {
        const filePath = safeFileURLToPath(change.textDocument.uri);
        if (!filePath) continue;
        for (const e of change.edits) {
          edits.push({
            filePath,
            uri: change.textDocument.uri,
            fileKey: uriKey(change.textDocument.uri, isWin),
            range: e.range,
            newText: e.newText,
          });
        }
      }
    }
  } else if (editResult.changes && typeof editResult.changes === 'object') {
    for (const [docUri, textEdits] of Object.entries(editResult.changes)) {
      const filePath = safeFileURLToPath(docUri);
      if (!filePath || !Array.isArray(textEdits)) continue;
      for (const e of textEdits) {
        edits.push({
          filePath,
          uri: docUri,
          fileKey: uriKey(docUri, isWin),
          range: e.range,
          newText: e.newText,
        });
      }
    }
  }

  return { edits, unsupportedOps };
}

function applyTextEditsToContent(content, textEdits) {
  const eol = detectEol(content);
  const lines = content.split(/\r?\n/);

  const sorted = [...textEdits].sort((a, b) => {
    if (b.range.start.line !== a.range.start.line) {
      return b.range.start.line - a.range.start.line;
    }
    if (b.range.start.character !== a.range.start.character) {
      return b.range.start.character - a.range.start.character;
    }
    if (b.range.end.line !== a.range.end.line) {
      return b.range.end.line - a.range.end.line;
    }
    return b.range.end.character - a.range.end.character;
  });

  for (const e of sorted) {
    const { start, end } = e.range;
    const replacement =
      eol === '\r\n' ? String(e.newText).replace(/\r?\n/g, '\r\n') : String(e.newText);
    if (start.line === end.line) {
      const lineText = lines[start.line] ?? '';
      lines[start.line] =
        lineText.slice(0, start.character) + replacement + lineText.slice(end.character);
    } else {
      const startLine = lines[start.line] ?? '';
      const endLine = lines[end.line] ?? '';
      const combined =
        startLine.slice(0, start.character) + replacement + endLine.slice(end.character);
      lines.splice(start.line, end.line - start.line + 1, combined);
    }
  }

  return lines.join(eol);
}

function writeFileAtomic(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.agent-lsp.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function applyWorkspaceEditsToDisk(edits, isWin = IS_WIN) {
  const byFile = new Map();
  for (const e of edits) {
    const key = e.fileKey || uriKey(e.uri, isWin);
    let bucket = byFile.get(key);
    if (!bucket) {
      bucket = { filePath: e.filePath, edits: [] };
      byFile.set(key, bucket);
    }
    bucket.edits.push(e);
  }

  // Pre-flight: read and compute all updated file contents in memory before touching disk.
  const prepared = [];
  for (const bucket of byFile.values()) {
    const stat = fs.statSync(bucket.filePath);
    const original = fs.readFileSync(bucket.filePath, 'utf-8');
    const updated = applyTextEditsToContent(original, bucket.edits);
    prepared.push({ filePath: bucket.filePath, updated, mode: stat.mode });
  }

  for (const item of prepared) {
    writeFileAtomic(item.filePath, item.updated, item.mode);
  }

  return { fileCount: prepared.length, editCount: edits.length };
}

module.exports = {
  applyTextEditsToContent,
  applyWorkspaceEditsToDisk,
  detectEol,
  extractWorkspaceEdits,
};
