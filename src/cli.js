const fs = require('node:fs');

const {
  listServers,
  runCodeAction,
  runDaemon,
  runFileDiagnostics,
  runNavigation,
  runProjectDiagnostics,
  runRename,
  runSymbols,
} = require('./commands');
const { VERSION, loadConfig } = require('./config');
const { CliError, isDebug, normalizeUserPath, setDebug } = require('./utils');

function printUsage() {
  console.log(`agent-lsp v${VERSION}: config-driven LSP navigation, symbols & diagnostics

Usage:
  lsp def     <file:line[:col]> [-s <symbol>]   Find definition (auto-locates column)
  lsp ref     <file:line[:col]> [-s <symbol>]   Find all references (--no-decl to drop decl)
  lsp hover   <file:line[:col]> [-s <symbol>]   Show type signature & docs
  lsp symbols <file|query>                      Document symbol outline (file) or Workspace symbol search (query)
  lsp rename  <file:line[:col]> <newName> [--apply] [-s <symbol>]  Semantic rename (preview or apply)
  lsp action  <file:line[:col]> [-s <symbol>]   List available code actions & quick-fixes
  lsp diag    [file|dir]                        file => LSP diagnostics; dir/default => project compilers
  lsp servers                                   List configured language servers
  lsp daemon  [status|stop|restart]             Inspect or manage background LSP daemon sessions

Options:
  -s, --symbol <name>     Auto-locate column of symbol on target line
  -q, --query <text>      Workspace symbol query string
  --apply                 Apply changes to disk (for rename; default is dry-run preview)
  -e, --errors-only       (diag/action) Only report errors / error quick-fixes
  --json                  Output structured JSON
  --config <path>         Use an explicit lsp.json registry
  --limit <n>             Cap emitted results (default 200)
  --no-decl               (ref) exclude the declaration itself
  --no-daemon             Run one-shot LSP process without background daemon reuse
  --idle-timeout <ms>     Background session idle auto-exit timeout (default 300000 = 5m)
  --daemon-socket <path>  Override daemon IPC pipe/socket path
  --timeout <ms>          Override LSP request timeout (e.g. 30000 for slow indexers)
  --ready-timeout <ms>    Override server settle timeout (default per server config)
  --diag-timeout <ms>     Override file diagnostics wait timeout (default 6000)
  --verbose               Print debug traces, server log messages, and stderr on failure
  -v, --version           Show CLI version
  -h, --help              Show this help message

Examples:
  lsp def     src/index.ts:35 -s getStoredProxy
  lsp symbols src/index.ts
  lsp symbols -q "Config"
  lsp rename  src/index.ts:34 applyPlugin
  lsp rename  src/index.ts:34 applyPlugin --apply
  lsp diag    src/app.tsx -e --json
`);
}

function parseNonNegativeInt(raw, flagName) {
  if (raw === undefined || raw === null || !/^\d+$/.test(String(raw))) {
    throw new CliError(`Error: invalid value for ${flagName}: expected non-negative integer.`, 2);
  }
  return Number.parseInt(String(raw), 10);
}

function requireOptionValue(argv, index, inlineValue, flagName, { allowEmpty = false } = {}) {
  if (inlineValue !== undefined) {
    if (!allowEmpty && inlineValue === '') {
      throw new CliError(`Error: missing value for ${flagName}.`, 2);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    throw new CliError(`Error: missing value for ${flagName}.`, 2);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseArgs(argv) {
  const opts = {
    limit: 200,
    includeDecl: true,
    config: null,
    verbose: false,
    diagTimeout: 6000,
    timeout: 0,
    readyTimeout: 0,
    symbol: null,
    apply: false,
    errorsOnly: false,
    json: false,
    query: null,
    noDaemon: false,
    idleTimeout: 0,
    daemonSocket: null,
    help: false,
    version: false,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    if (rawArg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    let arg = rawArg;
    let inlineValue;
    if (rawArg.startsWith('--') && rawArg.includes('=')) {
      const eq = rawArg.indexOf('=');
      arg = rawArg.slice(0, eq);
      inlineValue = rawArg.slice(eq + 1);
    }

    if (arg === '--no-decl') {
      opts.includeDecl = false;
    } else if (arg === '--verbose') {
      opts.verbose = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--limit') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.limit = parseNonNegativeInt(res.value, arg);
    } else if (arg === '--config') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.config = res.value;
    } else if (arg === '--timeout') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.timeout = parseNonNegativeInt(res.value, arg);
    } else if (arg === '--ready-timeout') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.readyTimeout = parseNonNegativeInt(res.value, arg);
    } else if (arg === '--diag-timeout') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.diagTimeout = parseNonNegativeInt(res.value, arg);
    } else if (arg === '-s' || arg === '--symbol') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.symbol = res.value;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '-e' || arg === '--errors-only') {
      opts.errorsOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-daemon') {
      opts.noDaemon = true;
    } else if (arg === '--idle-timeout') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      const ms = parseNonNegativeInt(res.value, arg);
      if (ms <= 0) {
        throw new CliError(`Error: invalid value for ${arg}: expected positive integer.`, 2);
      }
      opts.idleTimeout = ms;
    } else if (arg === '--daemon-socket') {
      const res = requireOptionValue(argv, i, inlineValue, arg);
      i = res.nextIndex;
      opts.daemonSocket = res.value;
    } else if (arg === '-q' || arg === '--query') {
      const res = requireOptionValue(argv, i, inlineValue, arg, { allowEmpty: true });
      i = res.nextIndex;
      opts.query = res.value;
    } else if (arg === '-h' || arg === '--help' || arg === 'help') {
      opts.help = true;
    } else {
      positional.push(rawArg);
    }
  }
  return { opts, positional };
}

async function main(argv = process.argv.slice(2)) {
  const { opts, positional } = parseArgs(argv);

  if (opts.version) {
    console.log(`agent-lsp v${VERSION}`);
    return 0;
  }

  if (opts.help || positional.length === 0) {
    printUsage();
    return 0;
  }

  const prevDebug = isDebug();
  if (opts.verbose) setDebug(true);

  try {
    opts.config = loadConfig(opts.config);
    const [cmd, ...args] = positional;

    switch (cmd) {
      case 'def':
      case 'definition':
        return await runNavigation('def', args[0], opts);
      case 'ref':
      case 'references':
        return await runNavigation('ref', args[0], opts);
      case 'hover':
      case 'type':
        return await runNavigation('hover', args[0], opts);
      case 'sym':
      case 'symbol':
      case 'symbols':
        return await runSymbols(args[0], opts);
      case 'rename':
        return await runRename(args[0], args[1], opts);
      case 'action':
      case 'actions':
      case 'code-action':
        return await runCodeAction(args[0], opts);
      case 'diag':
      case 'diagnostics':
      case 'check': {
        const targetArg = args[0];
        if (targetArg) {
          const abs = normalizeUserPath(targetArg);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            return await runFileDiagnostics(targetArg, opts);
          }
        }
        return runProjectDiagnostics(targetArg, opts);
      }
      case 'servers':
        return listServers(opts);
      case 'daemon':
        return await runDaemon(args[0], opts);
      case 'version':
        console.log(`agent-lsp v${VERSION}`);
        return 0;
      default:
        printUsage();
        throw new CliError(`Unknown command: ${cmd}`, 2);
    }
  } finally {
    setDebug(prevDebug);
  }
}

function runCli(argv = process.argv.slice(2)) {
  return main(argv)
    .then((code) => {
      if (typeof code === 'number' && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      if (err instanceof CliError) {
        console.error(err.message);
        process.exitCode = err.exitCode;
        return;
      }
      console.error(`agent-lsp failed: ${err?.message || err}`);
      process.exitCode = 1;
    });
}

module.exports = {
  main,
  parseArgs,
  printUsage,
  runCli,
};
