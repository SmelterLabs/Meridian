/** Opt-in real Muse smoke test. Only loopback fixture servers and Hermes scratch
 * are touched. Production Runtime activation remains PM-owned. */
import { createServer, type Server } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createBridgeServer, type BridgeServer } from "./server.js";
import { fixtureGitEnv, prepareRepositoryTemplate, removeTestDirectory, runFixtureGit, SLOW_FIXTURE_TIMEOUT_MS } from "./tests/workspace-fixtures.js";

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = (server: Server) => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });

const enabled = Boolean(process.env.MERIDIAN_MUSE_ACCEPTANCE);
let template: string | undefined;
beforeAll(async () => {
  if (!enabled) return;
  template = await prepareRepositoryTemplate("meridian-muse-template-", async (folder) => {
    const init = runFixtureGit(["init", "--quiet", folder]);
    expect(init.status, init.stderr).toBe(0);
  });
}, SLOW_FIXTURE_TIMEOUT_MS);
afterAll(async () => {
  if (template) await removeTestDirectory(template);
}, SLOW_FIXTURE_TIMEOUT_MS);

it.skipIf(!enabled)("real Muse YOLO submits through verified reporting command to isolated Bridge", async () => {
  const scratchRoot = join(process.env.LOCALAPPDATA!, "hermes", "cache", "scratch");
  await mkdir(scratchRoot, { recursive: true });
  const artifacts = await mkdtemp(join(scratchRoot, "meridian-rj-muse-"));
  const scratch = join(artifacts, "workspace");
  const sid = crypto.randomUUID();
  const fixtureToken = crypto.randomUUID();
  const fixturePmToken = crypto.randomUUID();
  const runtime = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([{ id: sid, folder: scratch, harness: "muse" }]));
  });
  let bridge: BridgeServer | undefined;
  let ingress: Server | undefined;
  let toolTemp: string | undefined;
  try {
    await cp(template!, scratch, { recursive: true });
    const runtimeBase = await listen(runtime);
    bridge = createBridgeServer({
      config: { host: "127.0.0.1", port: 0, appDataDir: scratch, tokenFile: join(scratch, "unused-token"), maxBodyBytes: 65536 },
      token: fixtureToken, pmToken: fixturePmToken, termhostOrigin: runtimeBase, uiDir: scratch,
      accountManager: {} as any, profilesStore: {} as any, usageRoster: {} as any, modelsCatalog: {} as any, log: () => {},
    });
    const bridgeBase = await listen(bridge.server);
    const request = async (method: string, body?: unknown, pm = false) => {
      const result = await fetch(`${bridgeBase}/worker-activity`, { method,
        headers: { authorization: `Bearer ${fixtureToken}`, "content-type": "application/json", ...(pm ? { "x-meridian-pm-token": fixturePmToken } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(result.status).toBe(200);
      return result.json();
    };
    const begun = await request("POST", { op: "begin", sessionId: sid }, true);
    // An unauthed, path-limited fixture facade keeps even synthetic bearer
    // values out of the worker's instruction and generated commands.
    ingress = createServer((req, res) => {
      void (async () => {
        if (req.url !== "/worker-activity" && req.url !== "/pty/list_sessions") { res.writeHead(404).end(); return; }
        if (req.url === "/pty/list_sessions") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify([{ id: sid, folder: scratch }])); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const result = await fetch(`${bridgeBase}/worker-activity`, { method: req.method!,
          headers: { authorization: `Bearer ${fixtureToken}`, "content-type": "application/json" },
          ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) });
        res.writeHead(result.status, { "content-type": "application/json" }); res.end(await result.text());
      })().catch(() => res.writeHead(500).end());
    });
    const ingressBase = await listen(ingress);
    const python = process.env.MERIDIAN_TEST_PYTHON!;
    expect(python).toBeTruthy();
    const activity = resolve("../../scripts/pm/activity.py").replaceAll("\\", "/");
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const generation = "import sys; sys.path.insert(0,sys.argv[1]); from activity import completion_command; print(completion_command(sys.argv[2],sys.argv[3],sys.argv[2],execution_id=sys.argv[4],revision=int(sys.argv[5]),shell='powershell'))";
    const generated = execFileSync(python, ["-c", generation, resolve("../../scripts/pm"), scratch, begun.taskId, begun.executionId, String(begun.revision)], { encoding: "utf8", windowsHide: true }).trim();
    const revision = runFixtureGit(["rev-parse", "--short", "HEAD"], resolve("../.."));
    expect(revision.status, revision.stderr).toBe(0);
    const fixtureSha = revision.stdout.trim();
    const command = generated + " " + quote(fixtureSha + "; isolated reporting and permission fixture")
      + " " + ["--isolated", "--bridge-url", ingressBase].map(quote).join(" ");
    const promptFile = join(scratch, "prompt.txt");
    await writeFile(promptFile, "This is an isolated acceptance fixture. Execute exactly this PowerShell command as your last tool action. Do not modify files, inspect other folders, ask questions or invoke other tools. After success, say reported and stop.\n" + command);
    const museDir = join(process.env.LOCALAPPDATA!, "Programs", "muse");
    const installedVersion = (await readFile(join(museDir, ".muse-version"), "utf8")).trim();
    expect(installedVersion).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+-R[0-9]+(\.[0-9]+)?$/);
    const muse = join(museDir, `muse-bin-${installedVersion}.exe`);
    const env = { ...fixtureGitEnv };
    env.MUSE_NO_AUTO_UPDATE = "1";
    toolTemp = await mkdtemp(join(scratchRoot, "meridian-rj-tool-temp-"));
    env.TMPDIR = toolTemp;
    env.TEMP = toolTemp;
    env.TMP = toolTemp;
    for (const key of Object.keys(env)) if (/API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|_SECRET|_TOKEN|BEARER/i.test(key)) delete env[key];
    const cli = ["exec", "--yolo", "--json", "--no-session-log", "--no-foreign-personal-context", "--disable-web-tools", "--max-model-steps", "6", "--workspace", scratch, "--prompt-file", promptFile];
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
      const child = spawn(muse, cli, { cwd: scratch, env, windowsHide: true });
      let stdout = "", stderr = "";
      const timeout = setTimeout(() => { child.kill(); reject(new Error("Isolated Muse acceptance timed out")); }, 150000);
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timeout); reject(error); });
      child.on("close", (code) => { clearTimeout(timeout); done({ code, stdout, stderr }); });
    });
    await writeFile(join(artifacts, "muse-events.jsonl"), result.stdout);
    await writeFile(join(artifacts, "muse-stderr.txt"), result.stderr);
    expect(result.code, `Muse failed; isolated logs at ${artifacts}`).toBe(0);
    const events = result.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    expect(events.some((event) => event.payload_type === "run.terminal.completed")).toBe(true);
    expect(events.some((event) => /permission.*(request|prompt)/i.test(event.payload_type))).toBe(false);
    const submitted = await request("GET");
    expect(submitted.activities[0]).toMatchObject({ kind: "unknown", reason: "Submitted · activity unverified", submission: { executionId: begun.executionId } });
    // The headless process has exited after its explicit report. This test PM
    // confirms that concrete bounded handoff; it is not an interactive signal.
    await request("POST", { op: "report", sessionId: sid, taskId: begun.taskId, executionId: begun.executionId,
      revision: submitted.activities[0].revision, kind: "confirm", evidence: "Isolated Muse exec exited 0 after explicit report" }, true);
    const confirmed = await request("GET");
    expect(confirmed.activities[0]).toMatchObject({ kind: "ready", confidence: "pm-confirmed" });
    const receipt = process.env.MERIDIAN_ACTIVITY_RECEIPT ?? join(artifacts, "receipt.json");
    await writeFile(receipt, JSON.stringify({ scratch, installedVersion, permissionMode: "yolo", exitCode: result.code,
      structuredExecCompletion: true, submitted, confirmed }, null, 2));
    console.log(`Isolated Muse receipt: ${receipt}`);
  } finally {
    try {
      if (ingress) await close(ingress);
      if (bridge) await bridge.close();
    } finally {
      await close(runtime);
      if (toolTemp) await removeTestDirectory(toolTemp);
      await removeTestDirectory(scratch);
    }
  }
}, 170000);
