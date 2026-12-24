# Meridian

Give each coding task a branch, a conversation and a working copy of its own. Plan in **Project Chat**, run tasks side by side, and ask another model to review the actual changes before you decide what to merge. Open **Terminals** when you want to run a command yourself, in the project or right inside a task.

Meridian is a browser workspace backed by programs on your own computer. It drives Claude Code, Codex, Antigravity, Grok, OpenCode and Muse through their installed command-line tools. You supply the tools and accounts; their data policies, permissions and usage charges still apply. A working copy isolates files, not system access. Use only trusted projects and keep the workspace private.

**[Meridian v0.4.1](https://github.com/SmelterLabs/Meridian/releases/tag/v0.4.1)** can finish what you start: turn on automatic [review, fixes, conflict resolution and merging](USER-GUIDE.md#let-meridian-finish-a-task-for-you), one setting at a time and all off by default. It also runs [models on your own computer](USER-GUIDE.md#coding-on-a-local-model). In 0.4.1 a tool on **Ask me** really asks before it acts, a reviewer can only look, and a new browser [signs in with a code](USER-GUIDE.md#sign-a-browser-in). It is a security release, so update if you run an earlier version.

## Start from source on Windows

Use a Git checkout, not a source archive: updates and task branches need Git history. Install Git with a working commit identity, Node.js 22 or newer, pnpm, Python 3 and a Rust toolchain with Cargo and the Windows build tools. Use a current Node 22 release or a newer supported LTS. Sign in to at least one supported coding tool on this computer. For repository discovery, publishing and pull requests, install GitHub CLI and check `gh auth status`.

In PowerShell:

```powershell
git clone https://github.com/SmelterLabs/Meridian.git
cd Meridian
git switch --detach v0.4.1
pnpm install --frozen-lockfile
pnpm build
cargo build --locked --release --manifest-path apps/runtime/Cargo.toml
```

Node.js can be installed anywhere, including through a version manager: Meridian finds `node` on your `PATH`.

Start the Runtime first. It creates the local credential the Bridge needs.

```powershell
.\apps\runtime\target\release\meridian-runtime.exe
```

Leave it running. In a second terminal in the same checkout, under the same OS user:

```powershell
pnpm --filter @meridian/bridge start
```

Then, in the same checkout, open Meridian in your browser:

```powershell
pnpm sign-in
```

This signs the browser in with a one-time code, once. Afterwards [Meridian on this computer](http://127.0.0.1:8740/) opens by itself; for another browser or a phone see [signing a browser in](USER-GUIDE.md#sign-a-browser-in). A new installation opens on an empty workspace, ready for your first project. If this is an existing installation, use its running services rather than starting a second pair. See [configuration and first run](TECHNICAL-GUIDE.md#configuration-and-first-run) for directories, service checks and private remote access.

### Start Meridian when you sign in (optional)

Starting the two programs by hand is enough to use Meridian, and an update restarts them for you either way. To have Windows start them at sign-in and keep them running in the background, open PowerShell with **Run as administrator** in the checkout and run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1
```

This creates two scheduled tasks for your account, **Meridian Runtime** and **Meridian Bridge**. Nothing that is running is stopped; the tasks take over the next time you sign in. Add `-Remove` to the same command to delete them. See [starting at sign-in](USER-GUIDE.md#start-meridian-at-sign-in).

## What Meridian decides when it starts a tool

Meridian starts each coding tool for you, so two things about that start are settings, in **Settings → Permissions**:

- **Approval prompts.** On a new installation every tool asks before each command, file edit and access outside the project, and a project's own files cannot switch that off. Its questions appear in the chat or the terminal and wait for you. You can switch a tool to **Approve automatically**, which answers yes for you and starts the tool in its no-prompt mode. Do that only for projects you trust: the tool then runs commands and edits files on your computer without asking.
- **API keys and tokens are removed.** Before it starts a tool, Meridian takes environment variables that look like a key or token out of that tool's environment, so the tool uses the sign-in you gave it and nothing is billed to a key by surprise. Removed by name: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GROK_API_KEY`, `META_API_KEY` and every `XAI_…` variable. Removed by pattern: any name containing `API_KEY`, `APIKEY`, `AUTH_TOKEN`, `ACCESS_TOKEN`, `SECRET`, `_TOKEN`, `BEARER`, `PASSWORD` or `CREDENTIAL`, which includes `GITHUB_TOKEN`, `GH_TOKEN` and `AWS_SECRET_ACCESS_KEY`. So a tool you pay for by API key reports that it is not signed in, and a command that needs a token variable fails inside Meridian although it works in your own terminal. Turn on **Pass my API keys and tokens to the tools** to pass them through; a tool that finds a key may then use it in place of its sign-in. A plain shell terminal (PowerShell, Command Prompt) always keeps your environment as it is.

An installation updated from an earlier version keeps what that version did, as its saved settings: automatic approval for every tool. Change it in **Settings → Permissions**.

## Try a first task

1. In **Tasks**, select **Project** on the empty screen or **Add project** below the project list. Adding an existing folder leaves its files alone unless you tick **Add starter documents**.
2. Choose **New task**, check the project and model, and describe one change. **Start task** creates the working copy; **Save as draft** saves text for later without starting a process.
3. Read the reply and inspect **Details → Pull Request**. Once there is a commit, choose **Run Review** in **Review**. You don't need to open a pull request to request a review.
4. Review the evidence and run the project's checks. **Open PR** publishes the branch for discussion. **Ship & Merge** also attempts to merge it. Neither a successful reply nor a review is proof that the changes are live.

## Find your way around

- [User guide](USER-GUIDE.md) — work with projects, chat, reviews, terminals and updates.
- [Feature map](FEATURE-MAP.md) — find a capability and the components behind it.
- [Technical guide](TECHNICAL-GUIDE.md) — build, test, operate and extend Meridian.
- [Changelog](CHANGELOG.md) — release history.

For Meridian itself, **Settings → Updates** offers **Stable** (tagged releases, the default) and **Main** (the development branch). Choose **Check now**, then follow the [update instructions](USER-GUIDE.md#update-meridian-itself) to review and apply an available update. CLI versions and model lists are managed separately.

## Licence

Meridian is released under the [MIT licence](LICENSE).
