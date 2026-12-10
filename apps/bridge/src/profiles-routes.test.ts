import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { handleProfilesRoute } from "./profiles-routes.js";
import {
  PROFILES_FILENAME,
  PROFILES_INVALID_JSON_MESSAGE,
  PROFILES_MALFORMED_DOCUMENT_MESSAGE,
  ProfilesStore,
  type Profile,
} from "./profiles.js";

class FakeRes {
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  private headers: Record<string, string> = {};
  private readonly chunks: Buffer[] = [];

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  writeHead(status: number, headers?: Record<string, string | number>): void {
    this.headersSent = true;
    this.statusCode = status;
    for (const [k, v] of Object.entries(headers ?? {})) {
      this.headers[k.toLowerCase()] = String(v);
    }
  }

  write(chunk: Buffer | string): boolean {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  }

  end(chunk?: Buffer | string): boolean {
    this.writableEnded = true;
    if (chunk !== undefined) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return true;
  }

  get status(): number {
    return this.statusCode;
  }

  get jsonBody(): Record<string, unknown> {
    return JSON.parse(Buffer.concat(this.chunks).toString("utf8")) as Record<string, unknown>;
  }

  header(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }
}

function makeFakeReq(
  method: string,
  body: string = "",
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  const headers: Record<string, string> = {
    host: "127.0.0.1:8740",
    ...extraHeaders,
  };
  let bodyBuf = Buffer.from(body);
  let ended = false;

  const fake = {
    method,
    headers,
    socket: { remoteAddress: "127.0.0.1" },
    on(event: string, cb: (...args: unknown[]) => void) {
      if (event === "data" && bodyBuf.length > 0) {
        cb(bodyBuf);
        bodyBuf = Buffer.alloc(0);
      }
      if (event === "end" && !ended) {
        ended = true;
        cb();
      }
      return fake;
    },
    removeListener() {
      return fake;
    },
    resume() {
      return fake;
    },
    pipe() {
      return fake;
    },
  } as unknown as IncomingMessage;

  return fake;
}

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeStore(): Promise<ProfilesStore> {
  const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-routes-"));
  dirs.push(dir);
  return new ProfilesStore(dir, {
    loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
  });
}

describe("GET /profiles", () => {
  it("seeds the document on first read", async () => {
    const store = await makeStore();
    const res = new FakeRes();
    const handled = await handleProfilesRoute(
      makeFakeReq("GET"),
      res as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(200);
    const body = res.jsonBody;
    expect(body.revision).toBe(1);
    expect(Array.isArray(body.profiles)).toBe(true);
    expect(body.defaultFleet).toEqual([
      "claude",
      "grok",
      "codex",
      "antigravity",
      "opencode",
    ]);
    const ids = (body.profiles as Profile[]).map((p) => p.id);
    expect(ids).toContain("codex");
    expect(ids).not.toContain("codex-terra-medium");
  });
});

describe("PUT /profiles", () => {
  it("adds the model each flagless harness will really run", async () => {
    const store = await makeStore();
    const res = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq("GET"),
      res as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
      async () => ({ muse: "muse-wonder-1.0" }),
    );
    expect(res.status).toBe(200);
    expect(res.jsonBody.liveModels).toEqual({ muse: "muse-wonder-1.0" });

    const failing = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq("GET"),
      failing as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
      async () => { throw new Error("unreadable"); },
    );
    expect(failing.status).toBe(200);
    expect(failing.jsonBody.liveModels).toEqual({});
  });

  it("round-trips a matching revision", async () => {
    const store = await makeStore();
    const getRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq("GET"),
      getRes as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    const got = getRes.jsonBody as {
      revision: number;
      profiles: Profile[];
      defaultFleet: string[];
    };
    const putRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: got.revision, profiles: got.profiles }),
        { "content-type": "application/json" },
      ),
      putRes as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(putRes.status).toBe(200);
    expect(putRes.jsonBody.revision).toBe(2);
    expect(putRes.jsonBody.profiles).toEqual(got.profiles);
    expect(putRes.jsonBody.defaultFleet).toEqual(got.defaultFleet);
  });

  it("preserves defaultFleet when the PUT omits it", async () => {
    const store = await makeStore();
    const seeded = await store.getDocument();
    await store.save(seeded.profiles, seeded.revision, ["grok", "custom"]);
    const current = await store.getDocument();
    const res = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: current.revision, profiles: current.profiles }),
        { "content-type": "application/json" },
      ),
      res as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(res.status).toBe(200);
    expect(res.jsonBody.defaultFleet).toEqual(["grok", "custom"]);
  });

  it("replaces defaultFleet when the PUT includes it", async () => {
    const store = await makeStore();
    const current = await store.getDocument();
    const res = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({
          revision: current.revision,
          profiles: current.profiles,
          defaultFleet: ["antigravity", "grok", "antigravity"],
        }),
        { "content-type": "application/json" },
      ),
      res as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(res.status).toBe(200);
    expect(res.jsonBody.defaultFleet).toEqual(["antigravity", "grok"]);
  });

  it("derives and clears a model quota group on every profile write", async () => {
    const store = await makeStore();
    const first = await getDocument(store);
    const profileId = "opencode";
    const freeMimo = "opencode/mimo-v2.5-free";
    const freeDeepSeek = "opencode/deepseek-v4-flash-free";
    const localQwen = "llama.cpp/qwen3.8-27b";

    const setModel = (doc: PutBody, model: string, limits: Profile["limits"]): Profile[] =>
      doc.profiles.map((profile) =>
        profile.id === profileId
          ? { ...profile, model, effort: "n/a", limits }
          : profile,
      );

    const grouped = await put(store, {
      revision: first.revision,
      profiles: setModel(first, freeMimo, {}),
    });
    expect(grouped.status).toBe(200);
    const groupedDocument = grouped.jsonBody as unknown as PutBody;
    expect(groupedDocument.profiles.find((profile) => profile.id === profileId)?.limits).toEqual({
      sharedQuotaGroup: "opencode-zen-free",
    });

    const changedGroupedModel = await put(store, {
      revision: groupedDocument.revision,
      profiles: setModel(
        groupedDocument,
        freeDeepSeek,
        { sharedQuotaGroup: "caller-must-not-override" },
      ),
    });
    expect(changedGroupedModel.status).toBe(200);
    const changedGroupedDocument = changedGroupedModel.jsonBody as unknown as PutBody;
    expect(
      changedGroupedDocument.profiles.find((profile) => profile.id === profileId)?.limits,
    ).toEqual({ sharedQuotaGroup: "opencode-zen-free" });

    const ungrouped = await put(store, {
      revision: changedGroupedDocument.revision,
      profiles: setModel(
        changedGroupedDocument,
        localQwen,
        { sharedQuotaGroup: "opencode-zen-free" },
      ),
    });
    expect(ungrouped.status).toBe(200);
    expect(
      (ungrouped.jsonBody as unknown as PutBody).profiles.find(
        (profile) => profile.id === profileId,
      )?.limits,
    ).toEqual({});
  });

  it("returns 409 with the live document on revision mismatch", async () => {
    const store = await makeStore();
    const getRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq("GET"),
      getRes as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    const got = getRes.jsonBody as {
      revision: number;
      profiles: Profile[];
      defaultFleet: string[];
    };
    const putRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: 0, profiles: got.profiles }),
        { "content-type": "application/json" },
      ),
      putRes as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(putRes.status).toBe(409);
    expect(putRes.jsonBody.revision).toBe(1);
    expect(putRes.jsonBody.profiles).toEqual(got.profiles);
    expect(putRes.jsonBody.defaultFleet).toEqual(got.defaultFleet);
    expect(String(putRes.jsonBody.error)).toMatch(/revision/i);
  });

  it("returns 400 with a field path on validation failure", async () => {
    const store = await makeStore();
    const getRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq("GET"),
      getRes as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    const got = getRes.jsonBody as { revision: number; profiles: Profile[] };
    const bad = [{ ...got.profiles[0]!, id: "NOT A SLUG" }, ...got.profiles.slice(1)];
    const putRes = new FakeRes();
    await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: got.revision, profiles: bad }),
        { "content-type": "application/json" },
      ),
      putRes as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(putRes.status).toBe(400);
    expect(putRes.jsonBody.field).toBe("profiles[0].id");
  });
});

/* ------------------------------------------------------------------ */
/*  Audit trail                                                        */
/*                                                                     */
/*  PUT /profiles changes the harness, model and account a seat runs,  */
/*  so it is a lineup mutation and has to leave the same reconstructible*/
/*  record the five registry routes leave. It shipped without one.     */
/* ------------------------------------------------------------------ */

type PutBody = { revision: number; profiles: Profile[]; defaultFleet: string[] };

async function getDocument(store: ProfilesStore): Promise<PutBody> {
  const res = new FakeRes();
  await handleProfilesRoute(
    makeFakeReq("GET"),
    res as unknown as import("node:http").ServerResponse,
    { method: "GET", path: "/profiles" },
    store,
  );
  return res.jsonBody as unknown as PutBody;
}

async function put(store: ProfilesStore, body: unknown): Promise<FakeRes> {
  const res = new FakeRes();
  await handleProfilesRoute(
    makeFakeReq("PUT", JSON.stringify(body), { "content-type": "application/json" }),
    res as unknown as import("node:http").ServerResponse,
    { method: "PUT", path: "/profiles" },
    store,
  );
  return res;
}

describe("invalid document preservation on /profiles routes", () => {
  it("GET /profiles returns 500 and leaves invalid JSON byte-identical", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-routes-"));
    dirs.push(dir);
    const filePath = join(dir, PROFILES_FILENAME);
    const broken = "{\n  \"revision\": 5,\n  \"profiles\": [broken json\n";
    await writeFile(filePath, broken, "utf8");

    const store = new ProfilesStore(dir, {
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
    });
    const res = new FakeRes();
    const handled = await handleProfilesRoute(
      makeFakeReq("GET"),
      res as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(500);
    expect(res.jsonBody.error).toBe(PROFILES_INVALID_JSON_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(broken);
  });

  it("GET /profiles returns 500 and leaves schema-invalid profile file byte-identical", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-routes-"));
    dirs.push(dir);
    const filePath = join(dir, PROFILES_FILENAME);
    const malformed = JSON.stringify({
      revision: 12,
      profiles: [{ id: "custom", label: "My Profile" }],
    }, null, 2);
    await writeFile(filePath, malformed, "utf8");

    const store = new ProfilesStore(dir, {
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
    });
    const res = new FakeRes();
    const handled = await handleProfilesRoute(
      makeFakeReq("GET"),
      res as unknown as import("node:http").ServerResponse,
      { method: "GET", path: "/profiles" },
      store,
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(500);
    expect(res.jsonBody.error).toBe(PROFILES_MALFORMED_DOCUMENT_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(malformed);
  });

  it("PUT /profiles returns 500 and leaves invalid JSON byte-identical", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-routes-"));
    dirs.push(dir);
    const filePath = join(dir, PROFILES_FILENAME);
    const broken = "{\n  \"revision\": 5,\n  \"profiles\": [broken json\n";
    await writeFile(filePath, broken, "utf8");

    const store = new ProfilesStore(dir, {
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
    });
    const res = new FakeRes();
    const handled = await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: 5, profiles: [] }),
        { "content-type": "application/json" },
      ),
      res as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(500);
    expect(res.jsonBody.error).toBe(PROFILES_INVALID_JSON_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(broken);
  });

  it("PUT /profiles returns 500 and leaves schema-invalid profile file byte-identical", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atlas-profiles-routes-"));
    dirs.push(dir);
    const filePath = join(dir, PROFILES_FILENAME);
    const malformed = JSON.stringify({
      revision: 12,
      profiles: [{ id: "custom", label: "My Profile" }],
    }, null, 2);
    await writeFile(filePath, malformed, "utf8");

    const store = new ProfilesStore(dir, {
      loadRegistry: async () => ({ fleetOrder: [], seats: [] }),
    });
    const res = new FakeRes();
    const handled = await handleProfilesRoute(
      makeFakeReq(
        "PUT",
        JSON.stringify({ revision: 12, profiles: [] }),
        { "content-type": "application/json" },
      ),
      res as unknown as import("node:http").ServerResponse,
      { method: "PUT", path: "/profiles" },
      store,
    );
    expect(handled).toBe(true);
    expect(res.status).toBe(500);
    expect(res.jsonBody.error).toBe(PROFILES_MALFORMED_DOCUMENT_MESSAGE);
    expect(await readFile(filePath, "utf8")).toBe(malformed);
  });
});

