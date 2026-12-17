#!/usr/bin/env node
const fs = require('node:fs');
const crashAfterOpen = process.argv.includes('--crash-after-open');
const initDelayArg = process.argv.find((a) => a.startsWith('--init-delay='));
const initDelayMs = initDelayArg ? Number.parseInt(initDelayArg.split('=')[1], 10) || 0 : 0;
const logFileArg = process.argv.find((a) => a.startsWith('--log-file='));
const logFile = logFileArg ? logFileArg.slice('--log-file='.length) : null;

function logEvent(event) {
  if (!logFile) return;
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), event })}\n`,
  );
}

let buffer = Buffer.alloc(0);
let nextServerId = 1000;
const openedDocs = new Map();
const docVersions = new Map();
let closedCount = 0;
let lastConfigReply = null;

function diagnosticsForText(text) {
  if (text.includes('CLEAN_FILE')) {
    return [];
  }
  return [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
      severity: 1,
      code: 'MOCK_ERR',
      message: 'mock hard error',
    },
    {
      range: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } },
      severity: 2,
      code: 'MOCK_WARN',
      message: 'mock warning',
    },
  ];
}

function send(msg) {
  const json = JSON.stringify(msg);
  const header = Buffer.from(
    `Content-Length: ${Buffer.byteLength(json, 'utf-8')}\r\n\r\n`,
    'ascii',
  );
  process.stdout.write(Buffer.concat([header, Buffer.from(json, 'utf-8')]));
}

function handleMessage(msg) {
  if (msg.method === undefined) {
    if (msg.id >= 1000) lastConfigReply = msg.result;
    return;
  }

  switch (msg.method) {
    case 'initialize': {
      logEvent('init-start');
      const reply = () => {
        logEvent('init-end');
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            capabilities: {
              definitionProvider: true,
              referencesProvider: true,
              hoverProvider: true,
              documentSymbolProvider: true,
              workspaceSymbolProvider: true,
              renameProvider: { prepareProvider: true },
              codeActionProvider: true,
              diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false },
            },
          },
        });
      };
      if (initDelayMs > 0) setTimeout(reply, initDelayMs);
      else reply();
      return;
    }
    case 'initialized': {
      send({
        jsonrpc: '2.0',
        id: nextServerId++,
        method: 'workspace/configuration',
        params: {
          items: [{ section: 'typescript' }, { section: 'vtsls.autoUseWorkspaceTsdk' }],
        },
      });
      return;
    }
    case 'textDocument/didOpen': {
      const td = msg.params.textDocument;
      openedDocs.set(td.uri, td.text);
      docVersions.set(td.uri, td.version);
      if (crashAfterOpen) {
        process.exit(1);
      }
      // Emit a non-file URI diagnostic notification to ensure client does not crash.
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: 'untitled:virtual-doc',
          diagnostics: [],
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: td.uri,
          diagnostics: diagnosticsForText(td.text),
        },
      });
      return;
    }
    case 'textDocument/didChange': {
      const td = msg.params.textDocument;
      const changes = msg.params.contentChanges || [];
      const text = changes.length > 0 ? changes[changes.length - 1].text : '';
      openedDocs.set(td.uri, text);
      docVersions.set(td.uri, td.version);
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: td.uri,
          diagnostics: diagnosticsForText(text),
        },
      });
      return;
    }
    case 'textDocument/didClose': {
      const uri = msg.params?.textDocument?.uri;
      if (uri) {
        openedDocs.delete(uri);
        docVersions.delete(uri);
        closedCount++;
      }
      return;
    }
    case 'textDocument/diagnostic': {
      const uri = msg.params?.textDocument?.uri;
      const text = openedDocs.get(uri) || '';
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          kind: 'full',
          items: diagnosticsForText(text),
        },
      });
      return;
    }
    case 'textDocument/definition': {
      const { textDocument, position } = msg.params;
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          {
            uri: textDocument.uri,
            range: {
              start: { line: position.line, character: position.character },
              end: { line: position.line, character: position.character + 5 },
            },
          },
        ],
      });
      return;
    }
    case 'textDocument/hover': {
      const uri = msg.params?.textDocument?.uri;
      const ver = docVersions.get(uri) || 0;
      const firstLine = (openedDocs.get(uri) || '').split(/\r?\n/)[0] || '';
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          contents: {
            kind: 'markdown',
            value: `mock hover pid=${process.pid} ver=${ver} closed=${closedCount} line0=${firstLine} config=${JSON.stringify(lastConfigReply)}`,
          },
        },
      });
      return;
    }
    case 'textDocument/codeAction': {
      const diags = msg.params?.context?.diagnostics || [];
      const only = msg.params?.context?.only || [];
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          {
            title: `Fix (${diags.length} diags, only=${only.join(',')})`,
            kind: 'quickfix',
            isPreferred: true,
          },
        ],
      });
      return;
    }
    case 'textDocument/prepareRename': {
      const text = openedDocs.get(msg.params.textDocument.uri) || '';
      if (text.includes('UNRENAMEABLE_TOKEN')) {
        send({ jsonrpc: '2.0', id: msg.id, result: null });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          start: msg.params.position,
          end: { line: msg.params.position.line, character: msg.params.position.character + 6 },
        },
      });
      return;
    }
    case 'textDocument/rename': {
      const { textDocument, position, newName } = msg.params;
      if (newName === 'UNSUPPORTED_OP') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            documentChanges: [
              { kind: 'create', uri: `${textDocument.uri}.new` },
              {
                textDocument: { uri: textDocument.uri, version: 1 },
                edits: [
                  {
                    range: {
                      start: position,
                      end: { line: position.line, character: position.character + 6 },
                    },
                    newText: newName,
                  },
                ],
              },
            ],
          },
        });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          changes: {
            [textDocument.uri]: [
              {
                range: {
                  start: { line: 0, character: 16 },
                  end: { line: 0, character: 22 },
                },
                newText: newName,
              },
              {
                range: {
                  start: { line: 1, character: 7 },
                  end: { line: 1, character: 13 },
                },
                newText: newName,
              },
            ],
          },
        },
      });
      return;
    }
    case 'shutdown': {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
      return;
    }
    case 'exit': {
      process.exit(0);
      return;
    }
    default: {
      if (msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) break;
    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const match = header.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      buffer = buffer.subarray(headerEnd + 4);
      continue;
    }
    const len = Number.parseInt(match[1], 10);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + len;
    if (buffer.length < bodyEnd) break;
    const body = buffer.subarray(bodyStart, bodyEnd);
    buffer = buffer.subarray(bodyEnd);
    handleMessage(JSON.parse(body.toString('utf-8')));
  }
});
