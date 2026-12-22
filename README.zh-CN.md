<div align="center">

<img src="./assets/logo.svg" alt="agy-ctx-ring logo" width="64" height="64" />

# agy-ctx-ring（上下文胶囊）

**零侵入的 Antigravity 输入框底栏 HUD 与点击浮窗插件——实时展示会话统计、Token 用量与原生上下文 5 项精确构成。**

[![Release](https://img.shields.io/badge/release-v1.5.0-d97706?style=flat-square)](https://github.com/XMT-CN/agy-ctx-ring/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-16a34a?style=flat-square)](#工作原理与隐私说明)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-52525b?style=flat-square)](#一键安装)

[English](./README.md) | **简体中文**

</div>

---

## 效果示意

直接挂载在 Antigravity 输入框底栏 `Turbo` 权限按钮左侧——无边框、响应式自动缩写，字体（Google Sans Flex）与亮/暗主题颜色完全跟随原生界面：

<p align="center">
  <img src="./docs/images/preview-bar.png" alt="亮色与暗色主题下的输入框三段底栏" width="900" />
</p>

点击任意分段即可在输入框上方弹出详情卡片：

<p align="center">
  <img src="./docs/images/preview-popovers.png" alt="会话统计、Token 用量与上下文窗口浮窗展示" width="900" />
</p>

- **会话统计**：轮次、步数、模型耗时、工具调用壁钟耗时（区间合并去重）、平均首字延迟（TTFT）、纯流式输出速度（`tok/s`，严格不含 TTFT，自动剔除 `<0.8s` 缓冲冲高与网络卡死离群噪点，切模型后自动区分「当前模型速度」与「全会话均速」）。
- **Token 用量**：主会话 + 全部派生子代理 / Swarm Worker 的递归汇总总用量（自动对 Fork 克隆行去重）、全局缓存命中率（底栏始终保留 `1.5M tok · 缓存 88%`）、未缓存输入、缓存读取与输出明细（存在子代理时额外显示「主会话 / 子代理」拆分行）；仅在满足**高水位防噪门禁**（上下文 `>= 35%` 且 `>= 150K`，非运行中且非刚压缩）并触发**按模型真实缓存衰减拐点**（**Claude `>= 5m`**、**GPT / o3 / o4 `>= 10m`**、**Gemini / 默认 `>= 30m`**，基于 `gen_metadata` 的 `last_step_index` 精准 LLM 完成时间戳 `lastLlmActivityMs` 计时）或连续缓存未命中（`>= 2` 步）时，在底栏末尾追加无边框色点短标（`· ● 冷 35m` / `· ● 连失×3`）；若低水位闲置超时，底栏零打扰静默，仅在展开 Token 浮窗底部展示一行低饱和事实信息（`距上次请求`）。
- **上下文窗口**：进度圆环与占用分级（`正常` / `占用偏高` / `接近上限`）、压缩状态徽标（`已压缩`）、多开窄屏降级 `5px` 语义微圆点（仅在中间 Token 段折叠时于圆环旁出现，零增宽）、**Quiet Precision 克制精致浮窗**（1px 细分隔线、4px 比例条、无边框悬停列表、2px 左竖线单行事实提示条、去除冗余灰框与 Emoji、`tabular-nums` 等宽对齐）、已用 / 剩余 / 窗口上限、本次缓存（含切模型冷启动提示）、直接解析自 Antigravity 原生 `gen_metadata` 的 **5 项构成明细**（系统提示与规则 · 子智能体与系统消息 · 工具调用与输出 · 模型思考与回复 · 用户输入）、**Top 3 高耗步骤点击直达高亮**，以及**唯一归口**于上下文浮窗底部的一键原生 `/compact` 压缩（基于本地 Language Server ConnectRPC）。

---

## 核心特性

- **不改 `app.asar`，版本升级不丢失**：绝不修改 `Antigravity.app` 或 `~/.gemini/config/config.json`，完全安装于标准插件目录 `~/.gemini/config/plugins/agy-ctx-ring/`，Antigravity 自动更新后无需重打补丁。
- **API 实测上下文用量 + 原生 5 项精确构成**：已用上下文优先取服务端返回的真实输入（未缓存输入 + 缓存读取，严格对齐 Antigravity 真实触发自动压缩的红线），结合原生 `gen_metadata` `ctx[3]` 统计树将**子智能体回传 / 计划交接 (`SYSTEM_MESSAGE`)** 从静态规则中独立拆出，避免误导（历史无 `ctx[3]` 会话兜底直读完整 `transcript_full.jsonl` 并按真实字符密度校准）。执行 `/compact` 后会立即刷新上下文占用百分比与 5 项构成：在后续轮次尚未写入新 `gen_metadata` 时即时检测 `CHECKPOINT` 步并估算压缩后上下文，同时在压缩后早期轮次清理过期的压缩前 `ctx[3]` 快照，且不影响累计总 Token 统计。
- **子代理 / Swarm 全链路 Token 聚合**：通过 `conversation_summaries.db`（`parent_conversation_id` 与 `conversation_parents`）递归遍历所有派生子会话，汇总主会话与全部子代理的累计 Token 用量与全局缓存命中率，按 `sha256` `blobHash` 剔除 Fork `/btw` 克隆的重复调用记录，同时保持主会话上下文窗口占用独立不污染。
- **全页面多开与多窗口支持**：支持分屏多网格与多窗口同时展示——每个可见聊天面板独立挂载 `.agy-ctx-ring-bar`、独立从各自 React Fiber 树解析 `conversationId`/`cascadeId` 防止串台、按各底栏宽度独立响应式折叠，顶部面板打开浮窗时空间不足会自动向下翻转防裁切。
- **会话切换零延迟**：
  - 连接后后台自动预加载最近 40 个会话的指标到前端内存缓存；
  - 结合 Chromium `window.navigation`（`currententrychange`）、`popstate` 与 `queueMicrotask` 监听，切换会话**同帧秒出**；
  - 通过 CDP `Runtime.addBinding` 反向唤醒 sidecar，切换后约 5–15 ms 即同步最新 SQLite 状态。
- **新会话瞬时归零**：进入新会话（`/`）或 `.db` 尚未生成时立刻显示 `0 轮 0 步 · 0 tok · 0%`，不会串读上一条历史会话。
- **高耗步骤 Top 3 直达、按模型衰减拐点提醒与一键 `/compact`**：自动分析上次压缩（`CHECKPOINT`）之后最占上下文的 Top 3 步骤（将工具输出与触发它的 `PLANNER_RESPONSE` 工具调用配对命名），点击即可平滑滚动并高亮闪烁定位；当满足高水位门禁（`>= 35%` 且 `>= 150K`）并检测到连续 `>= 2` 次缓存未命中或达到对应模型真实衰减拐点（**Claude `5m` / GPT `10m` / Gemini `30m`**，精准扣除工具本地耗时）时给出无框克制提示；点击上下文浮窗底部「立即压缩上下文 `/compact`」直接通过本地 `127.0.0.1` Language Server ConnectRPC（结构化 `slashCommand`，带 DOM 输入框回退）触发原生压缩。
- **纯无头后台服务（`has_web_ui: false`）**：不在右上角或侧边栏产生多余 Tab，直接使用 Antigravity 内置 Node 24 运行时，零第三方 npm 依赖。
- **Windows 11 深度兼容与自诊断**：
  - 彻底绕过系统代理（Clash / v2rayN / `HTTP_PROXY`）——CDP 探测与 WebSocket 通信均走原生 `node:http` 回环直连（`127.0.0.1` / `[::1]`），杜绝 Win11 下 `localhost` IPv6 错配与代理拦截；
  - 自动多路径扫描 Windows `DevToolsActivePort`（覆盖 `%APPDATA%`、`%LOCALAPPDATA%`、`User Data`、`Google\Antigravity`、Insiders 等变体并按最新修改时间选活，支持 `AGY_CTX_RING_CDP_PORT` / `AGY_CTX_RING_DEVTOOLS_PORT_FILE` 环境变量覆盖）；
  - SQLite 只读连接内置 `busy_timeout`（防 Win11 NTFS WAL 并发锁表），Sidecar 运行状态实时落盘至 `plugin_data/agy-ctx-ring/status.json`（零敏感信息）；
  - `install.ps1` 支持原位热覆盖（不删占用目录）、5 级精确查找真实 `Antigravity.exe`（避开 `antigravity.cmd` 黑框陷阱）、自动创建桌面与开始菜单快捷方式并检测后台残余实例；内置一键诊断与修复脚本 `doctor.ps1`。

---

## 一键安装

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/XMT-CN/agy-ctx-ring/main/scripts/install.sh | bash
```

### Windows 11 (PowerShell)

```powershell
irm https://raw.githubusercontent.com/XMT-CN/agy-ctx-ring/main/scripts/install.ps1 | iex
```

> 若 Antigravity 当前正以普通方式在后台运行，可安装后执行一键诊断与干净重启：
> ```powershell
> powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\doctor.ps1" -Fix
> ```

### 手动安装（`git clone`）

```bash
git clone --depth 1 https://github.com/XMT-CN/agy-ctx-ring.git ~/.gemini/config/plugins/agy-ctx-ring
bash ~/.gemini/config/plugins/agy-ctx-ring/scripts/install.sh
```

### 安装后启用步骤

1. 若 Antigravity 当前正以普通方式运行，请先**完全退出** Antigravity（`Cmd + Q` / 托盘退出）。
2. 使用脚本生成的 **`Antigravity (HUD)`** 启动 Antigravity：
   - **macOS**：打开 `~/Applications/Antigravity (HUD).app`（可直接固定到程序坞），或手动运行：
     ```bash
     open -a "Antigravity" --args --remote-debugging-port=0
     ```
   - **Linux**：从应用菜单启动 `Antigravity (HUD)`，或运行：
     ```bash
     antigravity --remote-debugging-port=0
     ```
   - **Windows 11**：先确认任务栏托盘与任务管理器中**没有残余 `Antigravity.exe`**，再双击桌面或开始菜单中的 `Antigravity (HUD)` 快捷方式（或直接运行 `doctor.ps1 -Fix` 一键干净重启）。
3. 打开 Antigravity 的 **Customizations → Plugins**，确认 **上下文胶囊 (`agy-ctx-ring`)** 处于开启状态。

---

## 工作原理与隐私说明

```mermaid
flowchart LR
  A["~/.gemini/antigravity/conversations/*.db<br/>（SQLite 只读）"] --> B["无头 Sidecar 服务<br/>（Antigravity 内置 Node 24）"]
  B -->|"127.0.0.1 本地 DevToolsActivePort (CDP)"| C["Antigravity 输入框底栏与浮窗"]
  C -->|"Runtime.addBinding 即时唤醒与动作回传"| B
  B -->|"127.0.0.1 本地 LS ConnectRPC (/compact)"| D["Antigravity Language Server<br/>(~/.gemini/antigravity/daemon/*.json)"]
```

- **100% 本地无侵入**：使用 `{ readOnly: true }` 打开本地会话 `.db`，仅在本地读取 `gen_metadata`、`steps` 与会话 transcript；仅在用户主动点击「压缩上下文」时向本地 `127.0.0.1` Language Server 发送原生 `/compact` 请求，**不修改任何数据库或 `config.json`，无任何外部联网或统计上报**。
- **零外部依赖**：直接利用 Antigravity 自带 Node 24 的 `node:sqlite` 与 `node:http` 原生回环通信（不经过系统代理），无需安装任何依赖或编译原生模块。

---

## 升级与卸载

### 升级

重新执行对应系统的一键安装命令，或在使用 `git` 安装时执行：

```bash
git -C ~/.gemini/config/plugins/agy-ctx-ring pull --ff-only
```

之后在 **Customizations → Plugins** 重新开关一次插件（或重启 Antigravity）即可生效。

### 卸载

**macOS / Linux：**

```bash
bash ~/.gemini/config/plugins/agy-ctx-ring/scripts/uninstall.sh
```

**Windows (PowerShell)：**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\uninstall.ps1"
```

> 卸载不会触碰 `Antigravity.app` 或 `~/.gemini/config/config.json`。

---

## 常见问题

<details>
<summary><strong>为什么需要用 <code>--remote-debugging-port=0</code> 启动器？</strong></summary>

为了做到零侵入且在 Antigravity 每次官方更新后不失效，插件不修改应用包内的 `app.asar`，而是通过本地仅回环监听的 `127.0.0.1` DevTools 端口（`DevToolsActivePort`）在运行时挂载 UI。使用 `Antigravity (HUD)` 启动器只是帮你自动带上 `--remote-debugging-port=0` 启动参数。

</details>

<details>
<summary><strong>为什么“窗口上限”显示 <code>512K</code> 或 <code>256K</code>，而不是模型的理论 <code>1M</code>？</strong></summary>

插件读取的是 Antigravity 下发给当前会话的原生上限字段（`ctx[4]`），即 Antigravity 实际用来触发上下文压缩（Compact）的红线（目前 Gemini 4 系列为 `512K`，部分 Flash 型号为 `256K`），与实际压缩时机严格一致。

</details>

<details>
<summary><strong>开启插件后输入框底栏没有显示数据条怎么办？</strong></summary>

请检查是否**完全退出**了旧进程，并通过 `Antigravity (HUD)`（或带 `--remote-debugging-port=0` 参数）启动；普通方式启动时 Chromium 不会创建 `DevToolsActivePort`，注入通道无法连接。
- **macOS**：推荐直接把 `~/Applications/Antigravity (HUD).app` 拖到程序坞长期使用。
- **Windows 11**：Windows 下关闭窗口后 `Antigravity.exe` 常残留在后台/系统托盘，此时双击 `Antigravity (HUD)` 会被单实例锁吞掉 `--remote-debugging-port=0`。请直接运行诊断脚本定位并一键修复：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\agy-ctx-ring\scripts\doctor.ps1" -Fix
  ```

</details>

---

## 目录结构

```text
agy-ctx-ring/
├── plugin.json                # Antigravity 插件清单
├── assets/
│   └── logo.svg               # 插件图标
├── docs/
│   └── images/                # README 效果预览截图
├── sidecars/
│   └── ctx_ring/
│       ├── sidecar.json       # 无头 Sidecar 配置 (has_web_ui: false)
│       ├── main.mjs           # 守护进程入口
│       ├── ls_client.mjs      # 本地 Antigravity Language Server 发现与 ConnectRPC 客户端
│       ├── telemetry.mjs      # 只读 SQLite、原生 ctx[3] 解析与 Top 3 高耗步骤分析
│       ├── cdp_injector.mjs   # 本地 CDP 注入器 + Runtime.addBinding + 40 会话预加载
│       └── ui_shared.mjs      # 原生风格三段底栏与点击浮窗 UI
└── scripts/
    ├── install.sh             # macOS / Linux 一键安装与启动器脚本
    ├── uninstall.sh           # macOS / Linux 一键清理卸载脚本
    ├── install.ps1            # Windows 11 安装、5 级查找 Antigravity.exe 与快捷方式脚本
    ├── doctor.ps1             # Windows 11 一键环境诊断与干净重启修复脚本
    └── uninstall.ps1          # Windows 11 一键清理卸载脚本
```

## 开源协议

基于 [MIT License](./LICENSE) 开源。
