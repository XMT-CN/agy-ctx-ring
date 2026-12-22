<div align="center">

<img src="./assets/logo.svg" alt="agy-ctx-ring logo" width="64" height="64" />

# agy-ctx-ring

**Zero-patch native composer HUD & click popovers for Antigravity — session stats, token usage, and native context breakdown.**

[![Release](https://img.shields.io/badge/release-v1.5.0-d97706?style=flat-square)](https://github.com/XMT-CN/agy-ctx-ring/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-16a34a?style=flat-square)](#architecture--privacy)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-52525b?style=flat-square)](#quick-start)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Preview

Mounted directly inside Antigravity's composer footer to the left of the `Turbo` trigger — borderless, responsive, and automatically inheriting Light/Dark CSS tokens and Google Sans Flex typography:

<p align="center">
  <img src="./docs/images/preview-bar.png" alt="Inline 3-segment HUD bar in Light and Dark Antigravity themes" width="900" />
</p>

Clicking any of the three segments opens a compact floating popover right above the composer:

<p align="center">
  <img src="./docs/images/preview-popovers.png" alt="Session Stats, Token Usage, and Context Window click popovers" width="900" />
</p>

- **Session Stats (`会话统计`)**: turns, steps, model wall time, deduplicated tool call wall time, average TTFT, and pure-streaming Clean Decode TPS (`tok/s`, strictly excluding TTFT, denoised against `<0.8s` buffered flush spikes and network stalls, with automatic active-model vs session-overall split on model switches).
- **Token Usage (`Token 用量`)**: cumulative total tokens (recursively aggregated across the main conversation and all spawned subagents / Swarm workers with Fork deduplication), global cache hit rate (always preserved in the bar as `1.5M tok · 缓存 88%`), uncached input, cache read, output tokens, and main/subagent split rows when subagents exist. When high-watermark gates (`>= 35%` & `>= 150K`, idle & not just compacted) meet **model-aware cache decay inflection points** (**Claude `>= 5m`**, **GPT / o3 / o4 `>= 10m`**, **Gemini / default `>= 30m`**, timed from the exact LLM completion step `lastLlmActivityMs`) or consecutive cache misses (`>= 2`), appends a quiet frameless inline cue (`· ● 冷 35m` / `· ● 连失×3`) with zero pill chrome; below the high watermark, stays completely silent on the bar and reveals a single muted `距上次请求` row inside the Tokens popover.
- **Context Window (`上下文窗口`)**: ring progress (`正常` / `占用偏高` / `接近上限`), compaction indicator (`已压缩`), narrow-pane `5px` semantic dot beside the ring (only when the Tokens segment hides in split-pane views), Quiet Precision popover styling (1px hairline dividers, 4px segmented bar, frameless hover rows, 2px left-accent factual notices, zero emojis/nested card boxes, `tabular-nums`), used / remaining / window cap, per-request cache hit (with model-switch cold-start indicator), the **5-category breakdown** decoded from Antigravity's native `gen_metadata` (`系统提示与规则` · `子智能体与系统消息` · `工具调用与输出` · `模型思考与回复` · `用户输入`), **Top 3 high-consumption steps** with click-to-scroll & highlight flash, and the sole **one-click `/compact`** action powered by Antigravity's local Language Server ConnectRPC.

---

## Features

- **Zero-Patch Upgrade Survival**: Never modifies `Antigravity.app`, `app.asar`, or `~/.gemini/config/config.json`. Installed cleanly under `~/.gemini/config/plugins/agy-ctx-ring/` so official Antigravity updates never wipe your HUD.
- **API Ground-Truth Prompt Usage & Native Breakdown**: Tracks server-returned prompt tokens (`uncached input + cache read`, aligned with Antigravity's actual compaction trigger) and scales the 5-category breakdown from Antigravity's native `gen_metadata` context tree (`ctx[3]`), isolating subagent / plan handoff `SYSTEM_MESSAGE` payloads from static system rules (with full-transcript `transcript_full.jsonl` fallback). Running `/compact` refreshes the context percentage and 5-category breakdown immediately—detecting `CHECKPOINT` steps right after compaction (before a follow-up turn writes new `gen_metadata`) and clearing stale pre-compaction `ctx[3]` snapshots on early post-compact turns while preserving cumulative token totals.
- **Subagent & Swarm Token Aggregation**: Recursively discovers descendant conversations via `conversation_summaries.db` (`parent_conversation_id` & `conversation_parents`), aggregates cumulative token usage and cache hit rate across main + all subagent/Swarm runs, deduplicates cloned Fork `/btw` `gen_metadata` rows via `sha256` `blobHash`, and keeps the main context window percentage unpolluted.
- **Multi-Pane & Multi-Window HUD**: Supports split-grid multi-pane views and multiple workbench windows simultaneously; mounts an independent `.agy-ctx-ring-bar` per visible pane, resolves each pane's `conversationId`/`cascadeId` directly from its React Fiber tree to prevent cross-talk, adapts compact widths independently per footer, and flips click popovers downward automatically when top panes lack space above.
- **Zero-Latency Session Switching**:
  - Preloads the 40 most recent conversations into browser memory on attach;
  - Hooks Chromium `window.navigation` (`currententrychange`), `popstate`, and a `queueMicrotask` `MutationObserver` to re-render in the same paint frame (~0 ms);
  - Registers a CDP `Runtime.addBinding` wakeup channel so fresh SQLite metrics sync in ~5–15 ms without waiting for polling intervals.
- **Instant New-Chat Reset**: Resets cleanly to `0 轮 0 步 · 0 tok · 0%` on `/` or before a conversation `.db` exists (no stale data leaked from previous chats).
- **High-Consumption Step Diagnostics, Model-Aware Cache Alerts & One-Click `/compact`**: Identifies the Top 3 post-checkpoint context consumers (pairing tool outputs with their triggering `PLANNER_RESPONSE` tool calls for crisp labels), jumps & flashes the exact step in the conversation on click, warns conservatively on consecutive cache misses (`>= 2`) or model-specific idle cache expiry (**Claude `5m` / GPT `10m` / Gemini `30m`**, gated by `>= 35%` & `>= 150K` and exact LLM step timestamps `lastLlmActivityMs`), and triggers native `/compact` from the Context popover via Antigravity's local `127.0.0.1` Language Server daemon (`SendUserCascadeMessage` structured `slashCommand`, with DOM composer fallback).
- **Headless Sidecar (`has_web_ui: false`)**: Adds zero extra sidebar tabs or Auxiliary Pane clutter, and runs directly on Antigravity's bundled Node 24 runtime with zero npm dependencies.
- **First-Class Windows 11 Compatibility & Diagnostics**:
  - **Proxy-immune direct loopback CDP**: Uses raw `node:http` GET + RFC 6455 Upgrade straight to `127.0.0.1` / `[::1]` so Windows system proxies (Clash / v2rayN / `HTTP_PROXY`) and IPv6 `localhost` mismatches never block attachment;
  - **Multi-path `DevToolsActivePort` discovery**: Scans `%APPDATA%`, `%LOCALAPPDATA%`, `User Data`, `Google\Antigravity`, and Insiders variants sorted by newest mtime (with `AGY_CTX_RING_CDP_PORT` / `AGY_CTX_RING_DEVTOOLS_PORT_FILE` env overrides and UTF-8 BOM handling);
  - **NTFS WAL-safe SQLite & live status file**: Uses read-only `busy_timeout` to prevent transient Windows WAL locks and writes a secret-free runtime status file (`plugin_data/agy-ctx-ring/status.json`);
  - **Hardened PowerShell toolchain**: Pure-ASCII `install.ps1` (safe in Windows PowerShell 5.1, in-place upgrade without removing locked sidecar dirs, 5-tier `Antigravity.exe` lookup avoiding `antigravity.cmd`, Desktop + Start Menu shortcuts, single-instance warning) plus `doctor.ps1` (`-Fix` clean relaunch) and `uninstall.ps1`.

---

## Quick Start

### macOS / Linux (One-Liner)

```bash
curl -fsSL https://raw.githubusercontent.com/XMT-CN/agy-ctx-ring/main/scripts/install.sh | bash
```

### Windows 11 (PowerShell)

```powershell
irm https://raw.githubusercontent.com/XMT-CN/agy-ctx-ring/main/scripts/install.ps1 | iex
```

> If Antigravity is already running without `--remote-debugging-port=0`, run the built-in diagnostic & clean relaunch helper:
> ```powershell
> powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\doctor.ps1" -Fix
> ```

### Manual Installation (`git clone`)

```bash
git clone --depth 1 https://github.com/XMT-CN/agy-ctx-ring.git ~/.gemini/config/plugins/agy-ctx-ring
bash ~/.gemini/config/plugins/agy-ctx-ring/scripts/install.sh
```

### After Installing

1. **Quit Antigravity completely** if it is currently running without `--remote-debugging-port=0`.
2. **Launch Antigravity via `Antigravity (HUD)`**:
   - **macOS**: Open `~/Applications/Antigravity (HUD).app` (pin it to your Dock), or run:
     ```bash
     open -a "Antigravity" --args --remote-debugging-port=0
     ```
   - **Linux**: Use the `Antigravity (HUD)` application entry, or run:
     ```bash
     antigravity --remote-debugging-port=0
     ```
   - **Windows 11**: Make sure no lingering `Antigravity.exe` stays in the system tray / Task Manager, then launch via the Desktop or Start Menu `Antigravity (HUD)` shortcut (or run `doctor.ps1 -Fix`).
3. Verify **上下文胶囊 (`agy-ctx-ring`)** is enabled under **Customizations → Plugins**.

---

## Architecture & Privacy

```mermaid
flowchart LR
  A["~/.gemini/antigravity/conversations/*.db<br/>(SQLite readOnly)"] --> B["Headless Sidecar<br/>Antigravity Node 24"]
  B -->|"127.0.0.1 DevToolsActivePort (CDP)"| C["Antigravity Workbench<br/>Composer Footer & Popovers"]
  C -->|"Runtime.addBinding wakeup & actions"| B
  B -->|"127.0.0.1 local LS ConnectRPC (/compact)"| D["Antigravity Language Server<br/>(~/.gemini/antigravity/daemon/*.json)"]
```

- **100% Local & Non-Invasive**: Opens conversation SQLite files with `{ readOnly: true }`, reads `gen_metadata`, `steps`, and local transcripts strictly locally, calls only the loopback `127.0.0.1` Antigravity Language Server on explicit user click (for `/compact`), makes **zero** outbound network requests, and never writes to Antigravity's database or `config.json`.
- **Zero External Dependencies**: Uses Antigravity's built-in `node:sqlite` and direct loopback `node:http` (bypassing system proxies) — nothing to compile or `npm install`.

---

## Update & Uninstall

### Update

Re-run the one-line installer for your OS, or pull directly if installed via `git`:

```bash
git -C ~/.gemini/config/plugins/agy-ctx-ring pull --ff-only
```

Then toggle the plugin off/on in **Customizations → Plugins** (or restart Antigravity).

### Uninstall

**macOS / Linux:**

```bash
bash ~/.gemini/config/plugins/agy-ctx-ring/scripts/uninstall.sh
```

**Windows (PowerShell):**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\uninstall.ps1"
```

> Both uninstall paths leave `Antigravity.app` and `~/.gemini/config/config.json` untouched.

---

## FAQ

<details>
<summary><strong>Why is the <code>--remote-debugging-port=0</code> launcher needed?</strong></summary>

To keep the plugin completely non-invasive and immune to Antigravity auto-updates, `agy-ctx-ring` never patches `app.asar`. Instead, it injects the composer HUD at runtime over Antigravity's loopback-only `127.0.0.1` CDP port (`DevToolsActivePort`). Launching via `Antigravity (HUD)` simply passes `--remote-debugging-port=0` cleanly for you.

</details>

<details>
<summary><strong>Why does Context Limit show <code>512K</code> or <code>256K</code> instead of <code>1M</code>?</strong></summary>

The plugin reads Antigravity's own per-conversation context ceiling field (`ctx[4]`), which is the actual compaction threshold Antigravity enforces (currently `512K` for Gemini 4 models and `256K` for Gemini 3.8 Flash), matching when Antigravity prompts you to compact.

</details>

<details>
<summary><strong>The HUD bar didn't appear after enabling the plugin — what should I check?</strong></summary>

Make sure you fully quit any pre-existing Antigravity instance and launched via `Antigravity (HUD)` (with `--remote-debugging-port=0`). If launched normally without that flag, Chromium does not create `DevToolsActivePort` and runtime injection cannot attach. On Windows 11, lingering background/tray `Antigravity.exe` processes cause Electron's single-instance lock to ignore `--remote-debugging-port=0`; run the built-in doctor script to diagnose and cleanly relaunch:

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\doctor.ps1" -Fix
```

</details>

---

## Project Structure

```text
agy-ctx-ring/
├── plugin.json                # Antigravity plugin manifest
├── assets/
│   └── logo.svg               # Plugin icon
├── docs/
│   └── images/                # README preview screenshots
├── sidecars/
│   └── ctx_ring/
│       ├── sidecar.json       # Headless sidecar configuration (has_web_ui: false)
│       ├── main.mjs           # Daemon entrypoint
│       ├── ls_client.mjs      # Local Antigravity Language Server discovery & ConnectRPC client
│       ├── telemetry.mjs      # Read-only SQLite, native ctx[3] decoder & Top-3 step analyzer
│       ├── cdp_injector.mjs   # Loopback CDP injector + Runtime.addBinding + 40-conv preload
│       └── ui_shared.mjs      # Native-themed 3-segment composer bar & click popovers
└── scripts/
    ├── install.sh             # macOS / Linux installer + launcher setup
    ├── uninstall.sh           # macOS / Linux clean uninstaller
    ├── install.ps1            # Windows 11 installer + 5-tier Antigravity.exe discovery + shortcuts
    ├── doctor.ps1             # Windows 11 diagnostics & clean -Fix relauncher
    └── uninstall.ps1          # Windows 11 clean uninstaller
```

## License

Released under the [MIT License](./LICENSE).
