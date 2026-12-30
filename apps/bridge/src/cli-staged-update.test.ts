/**
 * Staging and swapping against a stand-in tool whose program file is really running on Windows: a small
 * program built for the test, installed the way the npm tools are (a wrapper package, a platform package
 * inside it, the program linked into `bin` by the package's own install step, and a command shim).
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawnBoundedProcess, type ProcessRunner } from "./bounded-spawn.js";
import { LEFTOVER_RE, listTree } from "./cli-swap.js";
import {
  UPDATE_FOLDER,
  journalPath,
  readSignatures,
  stageUpdate,
  startedVersion,
  swapStaged,
  tidyUpdateFolder,
  type FileSignature,
  type SignatureReader,
  type StagedUpdateDeps,
} from "./cli-staged-update.js";
import type { StagedUpdateSpec, UpdateCommandSpec } from "./cli-update-providers.js";

const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const compiler = join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

const SOURCE = `
using System;
class Tool {
  static int Main(string[] args) {
    if (args.Length > 0 && args[0] == "--version") { Console.WriteLine("standin VERSION"); return 0; }
    if (args.Length > 0 && args[0] == "--hold") {
      Console.WriteLine("holding VERSION"); Console.Out.Flush(); Console.In.ReadLine(); return 0;
    }
    return 2;
  }
}`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const temp: string[] = [];
const children: ChildProcess[] = [];
let builds = "";

beforeAll(async () => {
  if (!existsSync(compiler)) throw new Error(`C# compiler not found at ${compiler}`);
  builds = mkdtempSync(join(tmpdir(), "meridian-standin-build-"));
  for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
    const source = join(builds, `tool-${version}.cs`);
    writeFileSync(source, SOURCE.replace(/VERSION/g, version));
    const built = await spawnBoundedProcess(compiler, ["/nologo", `/out:${join(builds, `tool-${version}.exe`)}`, source], { cwd: builds, timeoutMs: 60_000 });
    if (built.exitCode !== 0) throw new Error(`The stand-in tool could not be built: ${built.stdout}${built.stderr}`);
  }
}, 120_000);

afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  await pause(150);
  while (temp.length) rmSync(temp.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
afterAll(() => {
  if (builds) rmSync(builds, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** One version of the stand-in as npm delivers it, before its install step has run. */
function deliver(root: string, version: string, options: { program?: string; extra?: Record<string, string> } = {}): void {
  const pkg = join(root, "node_modules", "standin");
  const platform = join(pkg, "node_modules", "standin-win");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "lib"), { recursive: true });
  mkdirSync(platform, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "standin", version, scripts: { postinstall: "node install.js" } }));
  writeFileSync(join(pkg, "bin", "tool.exe"), "placeholder until the install step runs");
  writeFileSync(join(pkg, "lib", "notes.txt"), `notes for ${version}`);
  writeFileSync(join(pkg, "lib", "same.txt"), "the same in every version");
  writeFileSync(join(pkg, "lib", version === "1.0.0" ? "old-only.txt" : "new-only.txt"), version);
  writeFileSync(join(platform, "package.json"), JSON.stringify({ name: "standin-win", version }));
  copyFileSync(options.program ?? join(builds, `tool-${version}.exe`), join(platform, "tool.exe"));
  for (const [rel, text] of Object.entries(options.extra ?? {})) writeFileSync(join(pkg, rel), text);
  writeFileSync(join(root, "standin.cmd"), `@"%~dp0\\node_modules\\standin\\bin\\tool.exe" %* & rem ${version === "1.0.0" ? "one" : "later"}`);
}

/** The package's own install step: the platform's program is linked into `bin`. */
function installStep(pkg: string): void {
  rmSync(join(pkg, "bin", "tool.exe"), { force: true });
  linkSync(join(pkg, "node_modules", "standin-win", "tool.exe"), join(pkg, "bin", "tool.exe"));
}

interface Standin {
  readonly prefix: string;
  readonly pkg: string;
  readonly exe: string;
  readonly spec: StagedUpdateSpec;
  readonly deps: StagedUpdateDeps;
  /** What the stand-in npm delivers for the next install, when not simply the version asked for. */
  delivers: { version?: string; program?: string; manifestVersion?: string; extra?: Record<string, string> } | null;
  /** Makes the next start of the tool from its real place fail. */
  failNextLiveStart: boolean;
  signatures: (file: string) => FileSignature;
  readonly npmCalls: string[][];
}

function standin(): Standin {
  const base = mkdtempSync(join(tmpdir(), "meridian-standin-"));
  temp.push(base);
  const prefix = join(base, "npm");
  deliver(prefix, "1.0.0");
  const pkg = join(prefix, "node_modules", "standin");
  installStep(pkg);
  const npm = (args: readonly string[], cwd: string = prefix): UpdateCommandSpec =>
    ({ executable: "stand-in-npm", args, cwd, env: {}, timeoutMs: 60_000 });
  const self: Standin = {
    prefix,
    pkg,
    exe: join(pkg, "bin", "tool.exe"),
    spec: { packageName: "standin", prefix, packageDir: ["standin"], launchSubpath: ["bin", "tool.exe"], nodePath: process.execPath, npm, whileInUse: true },
    deps: undefined as unknown as StagedUpdateDeps,
    delivers: null,
    failNextLiveStart: false,
    signatures: () => ({ status: "unsigned", signer: null }),
    npmCalls: [],
  };
  const done = { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false };
  const runner: ProcessRunner = async (executable, args, options) => {
    if (executable !== "stand-in-npm") {
      if (self.failNextLiveStart && executable === self.exe) {
        self.failNextLiveStart = false;
        return { ...done, exitCode: 1 };
      }
      return spawnBoundedProcess(executable, args, options);
    }
    self.npmCalls.push([...args]);
    const at = args[args.indexOf("--prefix") + 1]!;
    if (args[0] === "install") {
      const asked = args.find((arg) => arg.startsWith("standin@"))!.slice("standin@".length);
      const version = self.delivers?.version ?? asked;
      deliver(at, version, {
        ...(self.delivers?.program ? { program: self.delivers.program } : {}),
        ...(self.delivers?.extra ? { extra: self.delivers.extra } : {}),
      });
      if (self.delivers?.manifestVersion) {
        writeFileSync(join(at, "node_modules", "standin", "package.json"),
          JSON.stringify({ name: "standin", version: self.delivers.manifestVersion, scripts: { postinstall: "node install.js" } }));
      }
      return done;
    }
    if (args[0] === "run-script") installStep(at);
    return done;
  };
  const reader: SignatureReader = async (files) => new Map(files.map((file) => [file, self.signatures(file)]));
  (self as { deps: StagedUpdateDeps }).deps = { runner, env: process.env, readSignatures: reader };
  return self;
}

async function hold(exe: string): Promise<ChildProcess> {
  const child = spawn(exe, ["--hold"], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("error", reject);
    child.once("exit", () => reject(new Error("the stand-in ended before it held")));
  });
  return child;
}

const version = (s: Standin) => startedVersion(s.spec, s.prefix, s.deps);
const manifest = (s: Standin) => (JSON.parse(readFileSync(join(s.pkg, "package.json"), "utf8")) as { version: string }).version;
const leftovers = (s: Standin) => readdirSync(s.pkg, { recursive: true }).map(String).filter((name) => LEFTOVER_RE.test(name));

async function update(s: Standin, to = "2.0.0") {
  const staged = await stageUpdate("claude", s.spec, to, "1.0.0", s.deps);
  if (!staged.ok) return staged;
  return swapStaged(staged.staged, s.deps);
}

/** The installation is exactly as version 1.0.0 left it, and nothing of an update is beside it. */
async function expectUntouched(s: Standin): Promise<void> {
  expect(await version(s)).toBe("1.0.0");
  expect(manifest(s)).toBe("1.0.0");
  expect(listTree(s.pkg)).toContain("lib/old-only.txt");
  expect(leftovers(s)).toEqual([]);
  expect(existsSync(join(s.prefix, UPDATE_FOLDER, "claude", "staging"))).toBe(false);
  expect(readFileSync(join(s.prefix, "standin.cmd"), "utf8")).toContain("rem one");
}

describe("updating a tool whose program file is running", () => {
  it("swaps the new version in while a session runs and short-lived starts go on, and none of them fails", async () => {
    const s = standin();
    const session = await hold(s.exe);

    // Something starts the tool for a moment, again and again, before, during and after the update.
    const starts: { ok: boolean; said: string }[] = [];
    let stop = false;
    const starting = (async () => {
      while (!stop) {
        const run = await spawnBoundedProcess(s.exe, ["--version"], { timeoutMs: 20_000 });
        starts.push({ ok: run.exitCode === 0, said: run.stdout.trim() });
      }
    })();
    while (starts.length < 3) await pause(10);

    const result = await update(s);
    const startsAtSwap = starts.length;
    while (starts.length < startsAtSwap + 3) await pause(10);
    stop = true;
    await starting;

    expect(result).toEqual({ ok: true, version: "2.0.0" });
    // Every start worked, and each got a whole version: the old one, then the new one, never back.
    expect(starts.filter((start) => !start.ok)).toEqual([]);
    const said = starts.map((start) => start.said);
    expect(new Set(said)).toEqual(new Set(["standin 1.0.0", "standin 2.0.0"]));
    expect(said.lastIndexOf("standin 1.0.0")).toBeLessThan(said.indexOf("standin 2.0.0"));

    // The installation is the new version, for npm and for Meridian (package.json) and for a start.
    expect(manifest(s)).toBe("2.0.0");
    expect(await version(s)).toBe("2.0.0");
    const files = listTree(s.pkg);
    expect(files).toContain("lib/new-only.txt");
    expect(files).not.toContain("lib/old-only.txt");
    expect(readFileSync(join(s.pkg, "lib", "notes.txt"), "utf8")).toBe("notes for 2.0.0");
    expect(readFileSync(join(s.prefix, "standin.cmd"), "utf8")).toContain("rem later");
    expect(JSON.parse(readFileSync(join(s.pkg, "node_modules", "standin-win", "package.json"), "utf8"))).toMatchObject({ version: "2.0.0" });
    // The tool's own install step ran in the staging folder, never in the live one.
    expect(s.npmCalls.map((call) => call[0])).toEqual(["install", "run-script"]);
    expect(s.npmCalls.every((call) => call.join(" ").includes(join(UPDATE_FOLDER, "claude", "staging")))).toBe(true);
    expect(existsSync(join(s.prefix, UPDATE_FOLDER))).toBe(false);

    // The session that was running was not touched: it still runs the old program, and ends by itself.
    expect(session.exitCode).toBeNull();
    // Its file is still there under its set-aside name, because it is in use; nothing failed over it.
    expect(leftovers(s).length).toBe(1);
    expect(tidyUpdateFolder(s.prefix, "claude", [s.pkg]).repaired).toBeNull();
    expect(leftovers(s).length).toBe(1);

    const ended = new Promise<number | null>((resolve) => session.once("exit", resolve));
    session.stdin!.write("\n");
    expect(await ended).toBe(0);
    await pause(200);
    // Free now: the next update or Bridge start removes it.
    tidyUpdateFolder(s.prefix, "claude", [s.pkg]);
    expect(leftovers(s)).toEqual([]);
    expect(await version(s)).toBe("2.0.0");
  }, 60_000);

  it("stops before the swap when npm delivers another version than the one asked for", async () => {
    const s = standin();
    s.delivers = { version: "3.0.0" };
    const result = await update(s);
    expect(result).toEqual({ ok: false, reason: "npm did not install version 2.0.0 of standin. Nothing was changed." });
    await expectUntouched(s);
  });

  it("stops before the swap when the downloaded program reports another version than its package says", async () => {
    const s = standin();
    s.delivers = { program: join(builds, "tool-3.0.0.exe") };
    const result = await update(s);
    expect(result).toEqual({ ok: false, reason: "The downloaded copy reports version 3.0.0, not 2.0.0. Nothing was changed." });
    await expectUntouched(s);
  });

  it("stops before the swap when the downloaded program is damaged and does not start", async () => {
    const s = standin();
    const damaged = join(dirname(s.prefix), "damaged.exe");
    writeFileSync(damaged, readFileSync(join(builds, "tool-2.0.0.exe")).subarray(0, 700));
    s.delivers = { program: damaged };
    const result = await update(s);
    expect(result).toEqual({ ok: false, reason: "The downloaded copy did not start and report version 2.0.0. Nothing was changed." });
    await expectUntouched(s);
  });

  it.each([
    ["a different publisher", { status: "valid", signer: "CN=Someone Else" }, /signed by a different publisher than the installed one/],
    ["no signature where the installed one has one", { status: "unsigned", signer: null }, /is signed by its publisher and the downloaded one is not/],
    ["a signature that does not hold", { status: "invalid", signer: "CN=Publisher" }, /has a signature that is not valid/],
  ] as const)("stops before the swap on %s", async (_what, fresh, reason) => {
    const s = standin();
    s.signatures = (file) => file.includes(UPDATE_FOLDER) ? fresh : { status: "valid", signer: "CN=Publisher" };
    const result = await update(s);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toMatch(reason);
    expect((result as { reason: string }).reason).toMatch(/Nothing was changed\.$/);
    await expectUntouched(s);
  });

  it("checks a program the old version did not have: a broken signature stops the swap, none does not", async () => {
    const broken = standin();
    broken.delivers = { extra: { "bin/helper.dll": "a new library", "bin/extra.exe": "a new program" } };
    const asked: string[] = [];
    broken.signatures = (file) => {
      asked.push(file);
      return file.endsWith("helper.dll") ? { status: "invalid", signer: "CN=Publisher" } : { status: "valid", signer: "CN=Publisher" };
    };
    const result = await update(broken);
    expect(result).toEqual({ ok: false, reason: "The downloaded helper.dll has a signature that is not valid. Nothing was changed." });
    // Both new files were read, from the staging folder only: there is no installed copy of them.
    expect(asked.filter((file) => /helper\.dll$|extra\.exe$/.test(file)).every((file) => file.includes(UPDATE_FOLDER))).toBe(true);
    expect(asked.some((file) => file.endsWith("extra.exe"))).toBe(true);
    await expectUntouched(broken);

    // A new program with no signature at all is not held against a publisher it never had.
    const unsigned = standin();
    unsigned.delivers = { extra: { "bin/helper.dll": "a new library" } };
    unsigned.signatures = (file) => file.endsWith("helper.dll") ? { status: "unsigned", signer: null } : { status: "valid", signer: "CN=Publisher" };
    expect(await update(unsigned)).toEqual({ ok: true, version: "2.0.0" });
    expect(listTree(unsigned.pkg)).toContain("bin/helper.dll");
  });

  it("stops when the signature cannot be checked, and goes ahead when both are signed by the same publisher", async () => {

    const unchecked = standin();
    (unchecked.deps as { readSignatures: SignatureReader }).readSignatures = async () => null;
    expect(await update(unchecked)).toEqual({
      ok: false, reason: "The publisher's signature on the downloaded program could not be checked. Nothing was changed.",
    });
    await expectUntouched(unchecked);

    const signed = standin();
    signed.signatures = () => ({ status: "valid", signer: "CN=Publisher" });
    expect(await update(signed)).toEqual({ ok: true, version: "2.0.0" });
  });

  it("reads a real signature with Windows' own check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-signature-"));
    temp.push(dir);
    const signed = join(systemRoot, "System32", "cmd.exe");
    const changed = join(dir, "changed.exe");
    writeFileSync(changed, Buffer.concat([readFileSync(signed), Buffer.from("changed")]));
    // As when the Bridge was started from PowerShell 7: the variable names a folder whose signature command
    // Windows PowerShell finds and cannot load, and Windows gives the name in capitals.
    const module = join(dir, "Microsoft.PowerShell.Security");
    mkdirSync(module);
    writeFileSync(join(module, "Microsoft.PowerShell.Security.psd1"),
      "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.0'; CmdletsToExport = 'Get-AuthenticodeSignature' }");
    const env: Record<string, string | undefined> = { ...process.env, PSMODULEPATH: dir };
    delete env.PSModulePath;
    const read = await readSignatures([signed, changed], { runner: spawnBoundedProcess, env });
    expect(read).not.toBeNull();
    expect(read!.get(signed)).toMatchObject({ status: "valid" });
    expect(read!.get(signed)!.signer).toMatch(/Microsoft/);
    // One byte more and Windows no longer vouches for it.
    expect(read!.get(changed)!.status).not.toBe("valid");
  }, 60_000);

  it("puts the old version back, file by file, when the new one does not start from its real place", async () => {
    const s = standin();
    const session = await hold(s.exe);
    const staged = await stageUpdate("claude", s.spec, "2.0.0", "1.0.0", s.deps);
    if (!staged.ok) throw new Error(staged.reason);
    s.failNextLiveStart = true;
    const result = await swapStaged(staged.staged, s.deps);
    expect(result).toEqual({ ok: false, reason: "The new version did not start from its place. The previous version was put back." });

    expect(await version(s)).toBe("1.0.0");
    expect(manifest(s)).toBe("1.0.0");
    const files = listTree(s.pkg);
    expect(files).toContain("lib/old-only.txt");
    expect(files).not.toContain("lib/new-only.txt");
    expect(readFileSync(join(s.pkg, "lib", "notes.txt"), "utf8")).toBe("notes for 1.0.0");
    expect(readFileSync(join(s.prefix, "standin.cmd"), "utf8")).toContain("rem one");
    expect(existsSync(journalPath(s.prefix, "claude"))).toBe(false);
    expect(session.exitCode).toBeNull();
    // And the next attempt goes through.
    expect(await update(s)).toEqual({ ok: true, version: "2.0.0" });
  }, 60_000);

  it("repairs, at the next start, a swap that stopped between the two renames of a running program", async () => {
    const s = standin();
    const session = await hold(s.exe);
    // As a Bridge killed mid-swap leaves it: the journal written, the running program renamed aside,
    // and nothing at its name yet.
    const staged = await stageUpdate("claude", s.spec, "2.0.0", "1.0.0", s.deps);
    if (!staged.ok) throw new Error(staged.reason);
    const { entries, time } = staged.staged;
    const journal = journalPath(s.prefix, "claude");
    mkdirSync(dirname(journal), { recursive: true });
    writeFileSync(journal, JSON.stringify({
      schema: "meridian-cli-swap/v1", cli: "claude", fromVersion: "1.0.0", toVersion: "2.0.0", time, state: "swapping", entries,
    }));
    const program = entries.find((entry) => entry.target === s.exe)!;
    renameSync(program.target, program.aside!);
    expect(existsSync(s.exe)).toBe(false);
    expect(await version(s)).toBeNull();

    expect(tidyUpdateFolder(s.prefix, "claude", [s.pkg])).toEqual({ repaired: "restored", toVersion: "2.0.0" });
    await expectUntouched(s);
    expect(session.exitCode).toBeNull();
    expect(existsSync(join(s.prefix, UPDATE_FOLDER))).toBe(false);
  }, 60_000);

  it("creates nothing beside an installation that is not there", async () => {
    const s = standin();
    const elsewhere = { ...s.spec, prefix: join(dirname(s.prefix), "no-such-prefix") };
    expect(await stageUpdate("claude", elsewhere, "2.0.0", "1.0.0", s.deps)).toEqual({
      ok: false, reason: "The installation was not found. Nothing was changed.",
    });
    expect(existsSync(elsewhere.prefix)).toBe(false);
  });
});
