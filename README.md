# Meridian

Give each coding task a branch, a conversation and a working copy of its own. Plan in **Project Chat**, run tasks side by side, and ask another model to review the actual changes before you decide what to merge. Open **Terminals** when you want to run a command yourself, in the project or right inside a task.

Meridian is a browser workspace backed by programs on your own computer. It drives Claude Code, Codex, Antigravity, Grok, OpenCode and Muse through their installed command-line tools. You supply the tools and accounts; their data policies, permissions and usage charges still apply. A working copy isolates files, not system access. Use only trusted projects and keep the workspace private.

**[Meridian v0.3.3](https://github.com/SmelterLabs/Meridian/releases/tag/v0.3.3)** adds isolated context and solution planning to [Quick Task](USER-GUIDE.md#quick-task) across providers, auto-resumes tasks and Grouped Plan Runs cut off by a restart, guards PR and review actions on incomplete plans and improves review verdict recovery.

## Start from source on Windows

Use a Git checkout, not a source archive: updates and task branches need Git history. Install Git with a working commit identity, Node.js 22 or newer, pnpm, Python 3 and a Rust toolchain with Cargo and the Windows build tools. Use a current Node 22 release or a newer supported LTS. Sign in to at least one supported coding tool on this computer. For repository discovery, publishing and pull requests, install GitHub CLI and check `gh auth status`.

In PowerShell:

```powershell
git clone https://github.com/SmelterLabs/Meridian.git
cd Meridian
git switch --detach v0.3.3
pnpm install --frozen-lockfile
pnpm build
cargo build --locked --release --manifest-path apps/runtime/Cargo.toml
```

On a **new account only**, initialize an empty project list before first launch. A missing list can produce “Couldn’t load projects” instead of the empty workspace. If you expect existing projects, check the OS user and restore the original registry instead. This PowerShell snippet never replaces an existing list:

```powershell
$registry = Join-Path $HOME '.meridian/projects.json'
if (-not (Test-Path -LiteralPath $registry)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $registry) | Out-Null
    New-Item -ItemType File -Path $registry -Value '[]' -ErrorAction Stop | Out-Null
}
```

Start the Runtime first. It creates the local credential the Bridge needs.

```powershell
.\apps\runtime\target\release\meridian-runtime.exe
```

Leave it running. In a second terminal in the same checkout, under the same OS user:

```powershell
pnpm --filter @meridian/bridge start
```

Open [Meridian on this computer](http://127.0.0.1:8740/). If this is an existing installation, use its running services rather than starting a second pair. See [configuration and first run](TECHNICAL-GUIDE.md#configuration-and-first-run) for directories, service checks and private remote access.

## Try a first task

1. In **Tasks**, select **Project** on the empty screen or **Add project** below the project list. Use a new project or a disposable checkout first: registering a folder can add project files and create a commit.
2. Choose **New task**, check the project and model, and describe one change. **Start task** creates the working copy; **Save as draft** saves text for later without starting a process.
3. Read the reply and inspect **Details → Pull Request**. Once there is a commit, choose **Run Review** in **Review**. You don't need to open a pull request to request a review.
4. Review the evidence and run the project's checks. **Open PR** publishes the branch for discussion. **Ship & Merge** also attempts to merge it. Neither a successful reply nor a review is proof that the changes are live.

## Find your way around

- [User guide](USER-GUIDE.md) — work with projects, chat, reviews, terminals and updates.
- [Feature map](FEATURE-MAP.md) — find a capability and the components behind it.
- [Technical guide](TECHNICAL-GUIDE.md) — build, test, operate and extend Meridian.
- [Changelog](CHANGELOG.md) — release history.

For Meridian itself, **Settings → Updates** offers **Stable** (tagged releases, the default) and **Main** (the development branch). Choose **Check now**, then follow the [update instructions](USER-GUIDE.md#update-meridian-itself) to review and apply an available update. CLI versions and model lists are managed separately.
