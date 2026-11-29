#!/usr/bin/env node
/**
 * agent-lsp: lightweight, zero-dependency, config-driven LSP client & compiler diagnostics CLI.
 *
 * Programmatic entry point & executable facade. Requiring this module has no side effects.
 */

const cli = require('./cli');
const commands = require('./commands');
const config = require('./config');
const daemonClient = require('./daemon-client');
const daemonProtocol = require('./daemon-protocol');
const edits = require('./edits');
const connection = require('./lsp-connection');
const utils = require('./utils');

if (require.main === module) {
  cli.runCli();
}

module.exports = {
  ...utils,
  ...config,
  ...daemonProtocol,
  ...daemonClient,
  ...edits,
  ...connection,
  ...commands,
  ...cli,
};
