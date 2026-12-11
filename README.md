<div align="center">

# Meridian

### The Multi-Agent Coding Cockpit

Run parallel AI coding sessions in isolated git worktrees, review every PR automatically with a second model, and ship straight to `main` — all from one fast browser workspace.

[![Release](https://img.shields.io/github/v/release/SmelterLabs/Meridian?display_name=tag&style=flat-square&color=2563eb)](https://github.com/SmelterLabs/Meridian/releases/latest)
[![Node](https://img.shields.io/badge/Node-%3E%3D22-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Rust](https://img.shields.io/badge/Runtime-Rust%20PTY-f97316?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org)
[![TypeScript](https://img.shields.io/badge/UI%20%26%20Bridge-TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org)

</div>

---

## Why Meridian?

Modern AI coding CLIs are great one-at-a-time — until you want to run three tasks in parallel, keep branches isolated, compare models across providers, and review every diff before it lands.

**Meridian** gives your existing CLIs (**Claude Code**, **Codex**, **OpenCode**, **Grok**, **Antigravity**, and **Muse**) a dedicated mission control:

- **Parallel Task Sessions in Isolated Worktrees:** Every task spins up its own git worktree and `task/*` branch automatically. Every agent turn auto-commits your work in progress, so nothing is ever lost and parallel tasks never collide.
- **Project Chat + Task Spawning:** Talk to a project-level PM chat directly in your repo to plan, diagnose, or rapid-fire isolated coding tasks — and switch providers/models mid-conversation without losing your transcript.
- **Automated Cross-Model PR Reviewer:** Let a different model review each task's PR in strict read-only mode, complete with:
  - **Standard vs. Deep** review effort modes
  - **Per-repo custom review rules**
  - **Guided PR tour** & **nit filtering**
  - **One-shot send-back** to the task agent to fix blockers and re-verify
  - Optional **live UI verification** (headless or visible browser)
- **One-Click Ship & Merge:** Syncs your task branch with `main`, surfaces merge conflicts with exact conflicting files, squash-merges via GitHub CLI, removes the worktree and remote branch, and fast-forwards your local repo automatically.
- **Live Terminal Grid (Dockview + xterm.js):** Drop into a multi-tile Rust PTY terminal grid whenever you want direct hands-on seats alongside Tasks & Chat.
- **Built-In App Updater (`Stable` / `Main`):** One-click self-updates right from the top bar or **Settings → Updates** — defaults to tagged **Stable** releases, with a one-click switch to **Main** for bleeding-edge commits, completely separate from CLI & model updates.
- **Three Polished Themes:** Dark Obsidian, Dusk Glass, and Celestial Light.

---

## Architecture

Meridian is a lightweight local stack with zero external cloud lock-in — it drives the AI CLIs you already have installed on your machine:

| Layer | Tech | Role |
|---|---|---|
| **`apps/runtime`** | Rust (Tokio, `portable-pty`, `tiny_http`, WebSocket) | Native PTY terminal engine, seat registry, and WebSocket terminal streaming (`:8850` / `:8750`) |
| **`apps/bridge`** | Node 22 + TypeScript | Serves the web UI (`:8740`), runs Project Chat & Task CLI drivers, automated PR reviewer, account/model fleet, and self-updater |
| **`apps/ui`** | React 19, Vite, Dockview, xterm.js | Tasks & Chat workspace, terminal grid, PR & Review drawer, Insights, and Settings |

State lives cleanly outside the repository (`~/.meridian/projects.json` and your OS app-data directory), keeping your checkouts clean.

---

## Quick Start

### Prerequisites

- **Node.js 22+** and **pnpm**
- **Rust toolchain** (`cargo`) for `apps/runtime`
- **Git** and **GitHub CLI (`gh`)** signed in (`gh auth status`)
- At least one supported coding CLI installed (**Claude Code**, **Codex**, **OpenCode**, **Grok**, **Antigravity**, or **Muse**)

### Install & Build

```bash
git clone https://github.com/SmelterLabs/Meridian.git
cd Meridian
pnpm install
pnpm build
cargo build --release --manifest-path apps/runtime/Cargo.toml
```

### Run

Start the Rust runtime and the Node bridge, then open **`http://127.0.0.1:8740`**:

```bash
# Terminal 1 — Rust PTY runtime
./apps/runtime/target/release/meridian-runtime

# Terminal 2 — Bridge + Web UI
pnpm --filter @meridian/bridge start
```

> **Windows users:** You can also start and restart both services cleanly with `scripts/restart-service.ps1`.

---

## Use on Your Phone or Tablet (PWA)

Meridian's web UI is a responsive **Progressive Web App (PWA)** — you can use it full-screen from your phone or tablet with no separate mobile app to install or update.

1. **Connect your devices with [Tailscale](https://tailscale.com)** (free for personal use) on both your computer and your phone/tablet.
2. **Expose Meridian privately to your tailnet** with one command on your computer:
   ```bash
   tailscale serve --bg http://127.0.0.1:8740
   ```
   Then set `MERIDIAN_BRIDGE_SERVED_ORIGIN` to the HTTPS URL Tailscale prints (for example `https://my-laptop.tailnet.ts.net`) and restart the Bridge so it trusts your private HTTPS origin.
3. **Add to your Home Screen:**
   - **Android (Chrome):** Open your Tailscale URL → tap **⋮ → Add to Home screen → Install**.
   - **iPhone / iPad (Safari):** Open your Tailscale URL → tap **Share → Add to Home Screen**.

Meridian opens as its own full-screen app in either orientation, and stays light in the background: the worker terminals are loaded only when you tap **Terminals**.

Because the phone/tablet app loads straight from your computer's Bridge, it **updates automatically** every time you update Meridian on your computer. The one exception is the install itself: a device reads the app's install settings only when it is added. **If you added Meridian to your home screen before this version, remove it and add it again** to pick up the new behaviour (your chats and tasks live on your computer and are not affected).

**It picks up where you left off.** Switch to another app and come back, and the chat reconnects by itself and catches up on everything that happened while you were away — the work keeps running on your computer the whole time. If your phone closed Meridian in the background, it reopens on the same project and task, with the message you were typing still in the box.

---

## Staying Up to Date

Open **Settings → Updates** to choose your update channel:

- **Stable (Recommended, default):** Tracks official tagged GitHub Releases (`v0.2.0`, `v0.2.1`, …).
- **Main (Latest commits):** Tracks `origin/main` directly for contributors and early adopters.

Whichever channel you pick, Settings shows exactly where your build stands against both: the release it is built on and how many commits past it you are (`Meridian v0.2.0+9 · 53ad2b14`), and how far you are from `main`. When your channel has something newer, a quiet **Update available** button appears in the title bar; clicking it shows running → target, release notes, what will rebuild and restart, and any work in flight before anything changes. An update never moves Meridian backwards: a build that is already ahead of the latest release is simply up to date.

Updating your installed AI CLIs and provider model lists is handled separately under **CLI & Model Updates**.

---

## Development & Verification

```bash
pnpm gate          # Full local verification: typecheck, UI & Bridge tests, PM tests, private-terms check, and Rust tests/clippy when runtime changes
pnpm gate --quick  # Fast typecheck + PM + private-terms check
```

See [CHANGELOG.md](CHANGELOG.md) for release history and [TECHNICAL-GUIDE.md](TECHNICAL-GUIDE.md) for architecture and engineering notes.
