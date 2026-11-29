---
name: lsp
description: MUST USE when navigating code symbols (definitions, references, hover, document/workspace symbols), performing semantic renames, checking code actions, inspecting warm daemon sessions, or running compiler diagnostics across projects using `lsp` CLI (`vtsls`, `tsc`, `biome`, `ruff`, `ty`, `rust-analyzer`, `cargo check`).
---

# LSP Code Intelligence, Symbols & Diagnostics Skill (v2.5+)

Use this skill for **symbol-level semantic navigation**, **project-wide symbol search**, **safe 2-phase semantic refactoring**, and **compiler/linter diagnostics gates** via the config-driven `lsp` CLI (`@jaylor-wang/agent-lsp`).

Configuration resolves in priority order: `--config <path>` → `$AGENT_LSP_CONFIG` → `$DSH_LSP_CONFIG` → `./.lsp.json` → `~/.dsh/lsp.json` → `~/.omp/agent/lsp.json` → `~/.config/agent-lsp/lsp.json` → bundled `config/lsp.default.json`.

---

## 1. Reality Check: Language Support & Warm Daemon Reuse

Run `lsp servers` (or `lsp servers --json`) to inspect local server availability:

| Language | Backend Engines | Reliability | Practical Guidance |
|---|---|---|---|
| **TypeScript / JavaScript** (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) | `vtsls` + `biome` + local `tsc` | **Tier A (Primary)** | Cross-file `def`/`ref`/`hover`/`symbols`/`rename`/`action`/`diag`, plus project-pinned `tsc` checks. |
| **Python** (`.py`, `.pyi`) | `ty` + `ruff` | **Tier B (Fast)** | Type navigation/hover via `ty` and fast lint diagnostics via `ruff`. |
| **Rust** (`.rs`) | `rust-analyzer` + `cargo check` | **Tier B (Warm Reuse)** | First cold crate load can take **10–60s** (pass `--timeout 40000` on first hit); subsequent calls reuse the warm background session in ~100–300ms. |

### Persistent Local Daemon (Automatic)
- `lsp` automatically pools warm LSP sessions per `(server, rootDir, settings)` over local IPC (Windows Named Pipe / POSIX Unix socket) with **5-minute idle auto-exit** (`daemon.idleTimeout: 300000`).
- **No manual refresh needed after edits**: every command hashes open files and automatically sends `textDocument/didChange` + `didSave` (or `didClose` for deleted files) before querying.
- Repeated `def`, `hover`, `ref`, `symbols`, and `diag` calls drop from multi-second cold starts to **~100–200ms**.

```bash
lsp daemon status             # Inspect active warm (server, rootDir) sessions & idle TTL
lsp daemon status --json      # Structured session status
lsp daemon stop               # Gracefully shut down all warm LSP sessions
lsp daemon restart            # Reset stuck language servers cleanly
lsp hover src/app.ts:42 --no-daemon          # Bypass daemon (one-shot process)
lsp def src/lib.rs:10 --idle-timeout 600000  # Override session idle TTL (ms)
```

---

## 2. Smart Targeting: Avoiding Column Positioning Failures

Never waste turns counting characters on a line. `lsp` resolves target positions automatically:

1. **Target by Symbol Name (`-s, --symbol <name>`)** — prefers whole-word boundary matches (so `-s id` skips `validId` and hits `id`), falling back to substring match:
   ```bash
   lsp def src/client.ts:35 -s createClient
   lsp ref src/utils.ts:12 -s id --no-decl
   ```
2. **Column 1 / Omitted Column Auto-Snap** — when `:col` is omitted or `1`, `lsp` skips leading whitespace and declaration keywords (`export`, `default`, `declare`, `async`, `function`, `class`, `interface`, `type`, `const`, `let`, `pub`, `fn`, `struct`, `trait`, `impl`, `def`, etc.) on both indented and top-level lines:
   ```bash
   lsp def src/client.ts:35       # Top-level `export async function createClient(...)` -> snaps to `createClient`
   lsp hover src/service.rs:18    # Top-level `pub async fn handle_req(...)` -> snaps to `handle_req`
   ```

---

## 3. High-Leverage Trio: Locate $\to$ Refactor $\to$ Gate

Follow this loop for exploration, refactoring, and verification:

```
[Step 1: Explore & Enumerate]
     lsp symbols <file> / lsp symbols -q <query>   (Outline or workspace search)
     lsp ref <file:line> -s <symbol> --no-decl     (Enumerate all call sites)
     │
     ▼
[Step 2: Safe Semantic Refactor / AST Rewrite]
     lsp rename <file:line> <newName> [-s <symbol>]          (Dry-run preview)
     lsp rename <file:line> <newName> --apply [-s <symbol>]  (Atomic apply)
     OR
     ast-grep run -p 'PATTERN' -r 'REPLACEMENT' -U           (Structural transform)
     │
     ▼
[Step 3: Quality Gate Verification]
     lsp diag <file> -e   /   lsp diag [dir]
     │ (Exit 0 = clean/warnings-only; Exit 1 = hard errors)
```

---

## 4. Symbol Discovery (`lsp symbols`)

### 4.1 Document Symbol Outline
Extracts the hierarchical symbol tree (classes, interfaces, functions, methods, variables) with 1-based line/column positions:
```bash
lsp symbols src/client.ts
lsp symbols src/client.ts --json
```

### 4.2 Workspace Symbol Search
Automatically selects the matching navigation server from workspace root markers (`tsconfig.json`, `Cargo.toml`, `pyproject.toml`, or custom servers in `.lsp.json`):
```bash
lsp symbols -q "AuthConfig"             # Explicit -q avoids filename collisions
lsp symbols -q "Client" --limit 30
lsp symbols -q "Handler" --json
```

---

## 5. Semantic Rename (`lsp rename`) with 2-Phase Safety Commit

Uses the language server's type graph and `textDocument/prepareRename` (when supported) to update definitions and all references across files simultaneously.

### Phase 1: Preview / Dry-Run (Default)
```bash
lsp rename src/models.ts:12 UserProfile -s OldProfile
lsp rename src/models.ts:12 UserProfile -s OldProfile --json
```
Lists every proposed edit and current source line. **Disk remains untouched.**

### Phase 2: Atomic Apply (`--apply`)
Append `--apply` only after verifying Phase 1 output:
```bash
lsp rename src/models.ts:12 UserProfile -s OldProfile --apply
```
- Preserves each file's original line endings (`CRLF` vs `LF`) and file mode.
- Pre-computes all edits in memory and writes via same-directory temp file + atomic rename.
- Refuses `--apply` (exit `1`) if the server emits unsupported file-level `create`/`rename`/`delete` operations instead of leaving a half-applied refactor.
- Immediately refreshes warm daemon buffers after writing to disk.

---

## 6. Semantic Navigation & Code Actions Reference

Input format: `<file>:<line>[:<col>]` (1-based). All commands below support `--json`.

- **Go to Definition (`lsp def`)**:
  ```bash
  lsp def src/index.ts:35 -s createClient
  lsp def src/auth-service.ts:98:24 --json
  ```
- **Find References (`lsp ref`)**:
  ```bash
  lsp ref src/index.ts:34 -s apply --no-decl   # Excludes declaration itself
  lsp ref src/types.ts:42:10 --limit 50        # Caps output (default 200)
  ```
- **Type Hover & Documentation (`lsp hover`)**:
  ```bash
  lsp hover src/index.ts:35 -s config
  ```
- **Code Actions & Quick-Fixes (`lsp action`)**:
  Automatically collects diagnostics overlapping the target line and sends them in `context.diagnostics`:
  ```bash
  lsp action src/app.ts:35:10                  # All actions & refactorings
  lsp action src/app.ts:35:10 -e               # Error diagnostics + quickfix actions only
  lsp action src/app.ts:35:10 -e --json
  ```

---

## 7. Diagnostics & Quality Gate (`lsp diag`)

`lsp diag` is an **exit-code verification gate**:
- **Exit `0`**: Clean or warnings-only. Safe to proceed.
- **Exit `1`**: Hard errors detected (or check failed). Fix before concluding.
- **Exit `2`**: Usage error, invalid option value, missing file, or unconfigured server.

### 7.1 Single-File Diagnostics
Queries all matching language servers and linters for the file **concurrently**:
```bash
lsp diag src/auth-service.ts
lsp diag src/auth-service.ts -e              # Errors only (omit warnings/info/hints)
lsp diag src/auth-service.ts -e --json       # Structured JSON report
```

### 7.2 Project-Wide Compilation Gate
Detects project roots (walking upward when given a subdirectory such as `src/`) and prioritizes **project-pinned binaries** (e.g. `./node_modules/.bin/tsc` or `typescript/bin/tsc`) over global installations:
```bash
lsp diag                 # Current working directory
lsp diag src/            # Walks up to nearest project root marker
lsp diag packages/core --json
```

---

## 8. Troubleshooting & Useful Flags

| Flag | Purpose |
|---|---|
| `--json` | Machine-readable JSON output (supported by all commands). |
| `--verbose` | Print debug traces, server `window/logMessage` entries, and server `stderr` on failure. |
| `--timeout <ms>` | Override LSP request/initialize timeout (e.g. `40000` for cold `rust-analyzer`). |
| `--ready-timeout <ms>` | Override server settle budget. |
| `--diag-timeout <ms>` | Override push/pull diagnostics wait timeout (default `6000`). |
| `--no-daemon` | Force one-shot LSP process without background daemon reuse. |
| `--idle-timeout <ms>` | Override background session idle auto-exit timeout (default `300000`). |
| `-v, --version` | Print installed `agent-lsp` version. |
