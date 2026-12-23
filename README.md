# DeepSeek Harness for T3 Code

**English** | [简体中文](README.zh.md) · [Install](#install-or-upgrade) · [Download the theme](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.3/dsh-clawd.json) · [What's new in 2.0.3](CHANGELOG.md#203)

[![npm](https://img.shields.io/npm/v/deepseekharness-acp-interactive)](https://www.npmjs.com/package/deepseekharness-acp-interactive)
[![CI](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml/badge.svg)](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Choose a DeepSeek model and reasoning level, review a plan, invoke project skills, and follow tool calls and subtasks in **T3 Code**. The `dsh-acp-interactive` launcher connects DeepSeek Harness to T3's built-in `acpRegistry` driver. T3 provides the interface. Harness runs tools, handles approvals, and saves sessions on the machine running the agent.

**2.0.0** makes T3 Code the primary client and includes **DSH Clawd**, an optional theme with particle effects. The launcher comes with the Harness plugins and Cordis configuration it needs. No Harness source checkout is required. This independent community project is unaffiliated with DeepSeek or T3 Code.

## Install or upgrade

Use Node.js 22.x from `22.19.0` onward, or Node.js `24` or later. Install on the machine that runs the agent. For a remote workspace, run these commands on the remote machine.

```sh
npm install --global deepseekharness-acp-interactive@2.0.3
dsh-acp-interactive install-t3
dsh-acp-interactive --setup
```

On first use, enter your DeepSeek API key at the prompt. The input stays hidden and the Harness credential service stores the key. Skip `--setup` if the agent process can already read `DEEPSEEK_API_KEY`.

Upgrading from 1.x keeps the same executable, credentials, and session directory. Restart the agent process in T3 to pick up the new version.

## Use with T3 Code

Run the one-click installer to register `dsh-acp-interactive` in T3 Code automatically:

```sh
dsh-acp-interactive install-t3
```

The command checks whether T3 Code is installed on this machine (reporting clearly if T3 Code is not installed without creating files), resolves the right launch command for macOS, Linux, or Windows, and atomically registers `providerInstances["dsh-acp-interactive"]` in `$T3CODE_HOME/userdata/settings.json` while keeping your other providers and active theme untouched. Optional flags: `--t3-home <dir>`, `--instance-id <id>`, and `--name <label>`.

### Manual setup

These menu names follow T3 Code `0.1.15`+.

1. Open **Settings → Providers → Add provider → Show more → Use local command**.
2. Run the commands below in a terminal on the agent machine. Paste the resulting absolute paths into T3.
3. Set **Instance ID** to `dsh-acp-interactive` so the theme can recognize this instance. Save it, start a thread, and choose the instance and model in the picker.

| Platform | Find the executable | Find the argument |
| --- | --- | --- |
| macOS / Linux | `command -v dsh-acp-interactive` | Leave empty |
| Windows PowerShell | `(Get-Command node.exe).Source` | `Join-Path (npm root -g) 'deepseekharness-acp-interactive/lib/bin.js'` |

On Windows, launch `node.exe` directly and pass the full path to `lib/bin.js` as **one argument**, even if it contains spaces. T3's local command field rejects `.cmd` and `.bat` launchers. Keep `--setup` out of the launch arguments. It runs the credential setup prompt.

## Work through a task in one thread

Try switching to Plan mode and asking, “Find the slowest test suite in this repository and propose a way to speed it up.” You can type revisions directly into the review card. Harness leaves plan mode on explicit approval. The existing permission policy still governs file writes and command execution.

| Task | What happens in T3 |
| --- | --- |
| Change models or reasoning levels | Models keep their original display names and switch by unique route ID. `Default` uses the provider default. `Off` appears only on models that support it. Your choice takes effect on the next model request. |
| Answer a question | A single-choice card includes a custom answer field. Multiple-choice questions keep a separate field for extra text. |
| Invoke a skill | Pick `$name` from **Skills**. Harness checks the current workspace and session before invocation. A command takes priority over a skill with the same name. |
| Follow tools and subtasks | Inspect file diffs, terminal results, and the source of session MCP calls. Nested tasks share the parent card and stop when you cancel the parent. |
| Continue a long task | Use `/compact` to reduce context and refresh the usage gauge. Long log previews show the tail. The session log and model input retain the full tool output. |

You can also use `/plan`, `/permission`, `/goal`, and `/feedback`. The Harness `Permission` setting controls its sandbox and approval policy independently of T3's own permissions.

## Bundled T3 theme

[Download DSH Clawd](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.3/dsh-clawd.json) · [Theme source](integrations/t3/dsh-clawd.json) · [SHA-256 checksums](https://github.com/ClickPM/dsh-acp-interactive/releases/download/v2.0.3/SHA256SUMS.txt)

On the device where you use the T3 interface, open **Settings → Themes**, import `dsh-clawd.json`, and select it. The global npm package includes the same file at `deepseekharness-acp-interactive/integrations/t3/dsh-clawd.json` under the directory printed by `npm root -g`.

- **The whale replaces only this project's generic ACP icon.** The model picker matches the exact instance ID `dsh-acp-interactive`. Existing icons, account badges, the composer icon, and other instances stay unchanged.
- Light and dark palettes, compact layout, the reasoning slider, and particle effects apply across the theme. The model determines the available levels. Reduced motion disables particle animation.
- Installing or updating the package leaves your active theme alone. Import the new JSON again to update an older copy.

## Configuration and data

The default data directory is `~/.dsh`. Set `DSH_HOME` to change it. To give T3 instances separate model catalogs or credentials, assign a different `DSH_HOME` to each agent process.

| Path | Purpose |
| --- | --- |
| `cordis.patch.yml` | Custom model providers and MCP servers. The launcher falls back to legacy `settings.yaml` when this file is missing or empty. |
| `.credentials.yaml` | Harness-managed credentials. Match each custom provider's `apiKeyEnv` to the corresponding credential reference. |
| `acp-sessions/` | JSONL sessions grouped by working directory. Override this location with `DSH_ACP_SESSIONS_ROOT`. |

T3 discovery probes without MCP servers can switch models and reasoning levels without leaving empty sessions. Session MCP supports stdio and Streamable HTTP. A server supplied by the current session takes precedence over a global server of the same name for that session only.

## Troubleshooting

- **Missing a model or reasoning level?** T3 Code `0.1.15` lists up to 256 models and filters out encoded route IDs longer than 128 characters. Discovery may probe models individually when the default model has no reasoning levels.
- **Image rejected?** Choose a model that advertises image support. Custom models need `inputModalities: [text, image]` in their catalog entry.
- **Showing a skill name as text?** T3 sends skills as plain text. A standalone typed `$name` can also invoke an available skill. Wrap examples in backticks to keep them literal. Harness history replay shows the normalized `/name` form.

## Documentation and development

[Behavior reference](docs/reference.en.md) · [T3 integration and verification notes (Chinese)](docs/agent-notes/2026-12-11-t3-code.md) · [Roadmap](docs/roadmap.en.md) · [Changelog](CHANGELOG.md)

This release uses DeepSeek Harness `0.3.0-rc.5` and ACP SDK `1.4.0`. The same launcher continues to support [Zed and other ACP v1 clients](docs/compatibility.en.md).

### Verification and ACP Registry

[CI](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/ci.yml) builds and tests on Linux, macOS, and Windows and installs the packed artifact outside the repository. The [Registry auth check](https://github.com/ClickPM/dsh-acp-interactive/actions/workflows/registry-auth.yml) uses ACP Registry scripts to verify the [manifest](registry/agent.json), [icon](icon.svg), and authentication handshake of the published npm package. To run local checks, use the following commands.

```sh
npm ci
npm run typecheck
npm test
npm run check:profile
npm run check:registry
npm run verify:packed
```

For `npm run test:harness`, set `DSH_HARNESS_ROOT` to a read-only checkout of the official repository. The default is `../deepseek-harness`. Compatibility tests use the [pinned baseline](config/upstream-baseline.json).

[MIT license](LICENSE)
