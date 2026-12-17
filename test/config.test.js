const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const pkg = require('../package.json');
const defaultJson = require('../config/lsp.default.json');
const { findWarmupFileForServer, selectWorkspaceServer } = require('../src/commands');
const { DEFAULT_CONFIG, VERSION, mergeConfig, serversForFile } = require('../src/config');

test('VERSION and DEFAULT_CONFIG stay synced with package.json and config/lsp.default.json', () => {
  assert.equal(VERSION, pkg.version);
  assert.deepEqual(DEFAULT_CONFIG.servers, defaultJson.servers);
  assert.deepEqual(DEFAULT_CONFIG.diagnostics, defaultJson.diagnostics);
});

test('default config rootMarkers contain no source-file catch-all globs', () => {
  const forbidden = new Set(['*.ts', '*.tsx', '*.js', '*.jsx', '*.rs', '*.py']);
  for (const [name, server] of Object.entries(DEFAULT_CONFIG.servers)) {
    for (const marker of server.rootMarkers || []) {
      assert.equal(
        forbidden.has(marker),
        false,
        `server "${name}" rootMarkers must not contain source glob "${marker}"`,
      );
    }
  }
  assert.equal(
    DEFAULT_CONFIG.servers.biome.rootMarkers.includes('.'),
    false,
    'biome rootMarkers must not fall back to "."',
  );
});

test('mergeConfig deep-merges nested server objects without wiping defaults', () => {
  const merged = mergeConfig(DEFAULT_CONFIG, {
    servers: {
      vtsls: {
        settings: {
          'typescript.tsserver.maxTsServerMemory': 4096,
        },
        timeouts: {
          request: 25000,
        },
      },
    },
  });

  assert.equal(merged.servers.vtsls.settings['typescript.tsserver.maxTsServerMemory'], 4096);
  assert.equal(merged.servers.vtsls.settings['vtsls.autoUseWorkspaceTsdk'], true);
  assert.equal(merged.servers.vtsls.timeouts.request, 25000);
  assert.equal(merged.servers.vtsls.timeouts.initialize, 25000);
});

test('serversForFile respects disabled, navigationOnly, and linterOnly', () => {
  const allTs = serversForFile(DEFAULT_CONFIG, 'app.ts');
  assert.deepEqual(
    allTs.map((s) => s.name),
    ['biome', 'vtsls'],
  );

  const navTs = serversForFile(DEFAULT_CONFIG, 'app.ts', { navigationOnly: true });
  assert.deepEqual(
    navTs.map((s) => s.name),
    ['vtsls'],
  );

  const lintTs = serversForFile(DEFAULT_CONFIG, 'app.ts', { linterOnly: true });
  assert.deepEqual(
    lintTs.map((s) => s.name),
    ['biome'],
  );
});

test('selectWorkspaceServer chooses language server matching project markers instead of hardcoded .ts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lsp-ws-'));
  try {
    const rustDir = path.join(tmp, 'rust-proj');
    fs.mkdirSync(path.join(rustDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    fs.writeFileSync(path.join(rustDir, 'src', 'custom.rs'), 'fn main() {}\n');

    const pyDir = path.join(tmp, 'py-proj');
    fs.mkdirSync(pyDir, { recursive: true });
    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n');

    const goDir = path.join(tmp, 'go-proj');
    fs.mkdirSync(goDir, { recursive: true });
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module demo\n');

    const customConfig = mergeConfig(DEFAULT_CONFIG, {
      servers: {
        gopls: {
          command: 'gopls',
          fileTypes: ['.go'],
          rootMarkers: ['go.mod', '.git', '.'],
        },
      },
    });

    const alwaysInstalled = (cmd) => `/bin/${cmd}`;

    const rustChosen = selectWorkspaceServer(customConfig, rustDir, alwaysInstalled);
    assert.equal(rustChosen.name, 'rust-analyzer');
    assert.equal(
      findWarmupFileForServer(rustDir, rustChosen),
      path.join(rustDir, 'src', 'custom.rs'),
    );

    const pyChosen = selectWorkspaceServer(customConfig, pyDir, alwaysInstalled);
    assert.equal(pyChosen.name, 'ty');

    const goChosen = selectWorkspaceServer(customConfig, goDir, alwaysInstalled);
    assert.equal(goChosen.name, 'gopls');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(
    DEFAULT_CONFIG.servers.biome.rootMarkers.includes('.'),
    false,
    'biome rootMarkers must not fall back to "."',
  );
});
