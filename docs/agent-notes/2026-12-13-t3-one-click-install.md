# One-Click T3 Code Registration (`dsh-acp-interactive install-t3`)

Date: 2026-12-13
Scope: `src/t3-install.ts`, `src/bin.ts`, `package.json`, `tests/t3-install.spec.ts`, `tests/bin-unit.spec.ts`
Reference client: T3 Code `0.1.16` (`packages/provider-acp-registry/src/settings.ts`, `packages/contracts/src/providerInstance.ts`, `apps/server/src/config.ts`, `apps/server/src/os-jank.ts`)

## Context

Previously, registering `dsh-acp-interactive` in T3 Code required manually copying platform-specific executable paths and arguments into **Settings → Providers → Add provider → Show more → Use local command** (including launching `node.exe` + `lib/bin.js` on Windows because T3 rejects `.cmd`/`.bat` shims) and setting Instance ID to `dsh-acp-interactive`.

## Decisions

1. **Standalone CLI subcommand without booting Cordis**:
   - `dsh-acp-interactive install-t3` (alias `--install-t3`, plus `npm run install:t3` in source checkouts) and `--help`/`-h` are handled in `src/bin.ts` before `boot(...)`.
   - All human-readable output and errors are written to `stderr`, preserving the invariant that `stdout` is strictly reserved for ACP JSON-RPC frames.
   - Supported options: `--t3-home` / `--base-dir <dir>` (overrides `T3CODE_HOME` and default `~/.t3`), `--instance-id <id>` (default `dsh-acp-interactive`, validated against T3's `ProviderInstanceId` regex), and `--name <label>` (default `DeepSeek Harness`, preserving any user-customized `displayName` on update).

2. **Strict T3 Code installation detection (no fabricated `~/.t3`)**:
   - `detectT3Installation` probes three sources in order without creating any directory or file:
     1. T3 data/runtime markers under `$T3CODE_HOME` (`userdata/settings.json`, `userdata/`, `runtime/`).
     2. T3 CLI shims/binaries in `T3CODE_INSTALL_BIN_DIR`, `~/.local/bin`, and `PATH` — verified by T3 markers (`T3 Code`, `T3CODE_`, or `.t3/runtime`) so an unrelated `t3` binary on `PATH` does not trigger a false positive.
     3. Standard desktop application locations on macOS (`T3 Code.app` / `T3 Code (Beta).app`), Windows (`%LOCALAPPDATA%\Programs\T3 Code*`, `%ProgramFiles%\T3 Code*`), and Linux (`t3-code.desktop`).
   - When T3 Code is not found, `install-t3` prints a clear message stating T3 Code is not installed (with `https://t3.codes` and `--t3-home` hints) and exits with status `1` without touching disk.

3. **Platform-safe launch command resolution and atomic `settings.json` merge**:
   - On Windows, `config.commandPath` is set to `process.execPath` (`node.exe`) and `config.commandArgs` to `[lib/bin.js]`, avoiding `.cmd`/`.bat` wrappers.
   - On macOS/Linux, a stable global `dsh-acp-interactive` launcher path (e.g., `/usr/local/bin/dsh-acp-interactive`) is written to `config.commandPath` with no `commandArgs`. If invoked from an ephemeral `npx` cache (`_npx`), it prefers a stable global launcher on `PATH` when available and otherwise warns the user to install globally for a permanent path.
   - `$T3CODE_HOME/userdata/settings.json` is updated atomically (temp sibling with `0o600` + `rename`, matching T3's `watchDirectoryReplacements`), preserving all unrelated settings, other `providerInstances`, and existing instance customizations (`displayName`, `accentColor`, `environment`, `usageAccess`, extra `config` fields). Malformed JSON fails loudly without overwriting.
   - Consistent with `docs/design.md`, `install-t3` never modifies the user's active T3 theme; it only prints the path to the optional bundled `integrations/t3/dsh-clawd.json`.

## Verification

- `tests/t3-install.spec.ts` and `tests/bin-unit.spec.ts`: unit and built-launcher (`lib/bin.js`) coverage for argument parsing, T3 detection (present/absent/false-positive filtering across macOS/Windows/Linux), launch-command resolution (POSIX, Windows, `_npx`), atomic merge/preservation, error paths, and empty `stdout`.
- 100% V8 statements, branches, functions, and lines coverage on `src/t3-install.ts` and `src/bin.ts`.
