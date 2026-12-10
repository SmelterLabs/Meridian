import { expectBridgeRetry } from "./auth.fixture";
import { describe, expect, it, vi } from "vitest";
import {
  CliUpdateInProgressError,
  EffortNotSupportedError,
  MODEL_FLEET_HARNESSES,
  ModelNotSelectableError,
  getModelFleet,
  parseModelFleetSnapshot,
  putModelDefault,
  refreshModelFleet,
  type ModelDefaultsHarness,
  type ModelFleetSnapshot,
} from "./modelFleet";

function snapshot(): ModelFleetSnapshot {
  const harnesses = {} as ModelFleetSnapshot["harnesses"];
  const defaults = {} as ModelFleetSnapshot["defaults"];
  for (const harness of ["muse", ...MODEL_FLEET_HARNESSES.filter((id) => id !== "muse")] as ModelDefaultsHarness[]) {
    harnesses[harness] = {
      source: harness === "codex" || harness === "grok" || harness === "antigravity" ? "live" : "static",
      models: [{ id: `${harness}-model`, label: `${harness} model`, efforts: harness === "muse" ? null : ["high"] }],
      error: harness === "grok" ? "grok models failed" : null,
    };
    defaults[harness] = { model: `${harness}-model`, effort: harness === "muse" ? "n/a" : "high" };
  }
  return {
    schema: "meridian-model-fleet/v1",
    refreshedAt: null,
    harnesses,
    defaults,
    lastChanges: [{
      harness: "codex", from: "gpt-6.1-sol", to: "gpt-6.2-sol", reason: "superseded", profiles: 1, workers: 9, at: "2026-11-18T15:04:00.000Z",
    }],
  };
}

describe("model fleet transport", () => {
  it.each([
    [{ hostname: "meridian.example", origin: "https://meridian.example", pathname: "/chat/" }, "https://meridian.example/chat"],
    [{ hostname: "meridian.example", origin: "https://meridian.example", pathname: "/" }, "https://meridian.example"],
    [{ hostname: "localhost", origin: "http://localhost:5173", pathname: "/" }, "http://127.0.0.1:8740"],
    [{ hostname: "127.0.0.1", origin: "http://127.0.0.1:5173", pathname: "/chat/" }, "http://127.0.0.1:8740/chat"],
  ])("uses the Bridge mount and authenticated methods for %j", async (location, base) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snapshot())));
    const controller = new AbortController();
    const options = { fetchImpl, token: "fixture-token", location, signal: controller.signal };
    await getModelFleet(options);
    await refreshModelFleet(options);
    await putModelDefault({ harness: "codex", model: "gpt-6.2-sol", effort: "medium" }, options);
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [`${base}/models/inventory`, "GET", undefined],
      [`${base}/models/inventory/refresh`, "POST", "{}"],
      [`${base}/models/defaults`, "PUT", '{"harness":"codex","model":"gpt-6.2-sol","effort":"medium"}'],
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.headers).toMatchObject({ Authorization: "Bearer fixture-token" });
      expect(init?.signal).toBe(controller.signal);
    }
    expect(fetchImpl.mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer fixture-token" });
    expect(fetchImpl.mock.calls[1][1]?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(fetchImpl.mock.calls[2][1]?.headers).toMatchObject({ "Content-Type": "application/json" });
  });

  it("respects an explicit base and omits an absent token", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(snapshot())));
    await getModelFleet({ fetchImpl, baseUrl: "http://fixture:9999/chat/", token: "" });
    expect(fetchImpl).toHaveBeenCalledWith("http://fixture:9999/chat/models/inventory", expect.objectContaining({ headers: {} }));
  });

  it("does not retry a lost request", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("network"));
    await expect(refreshModelFleet({ fetchImpl, token: "" })).rejects.toThrow("Couldn't reach the model fleet service.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("renders a 404 as not available on this Bridge yet", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("missing", { status: 404 }));
    await expect(getModelFleet({ fetchImpl, token: "" })).rejects.toThrow("not available on this Bridge yet");
  });

  it("maps the three contract errors and leaves other statuses plain", async () => {
    const respond = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
    await expect(refreshModelFleet({ fetchImpl: respond(409, { code: "cli_update_in_progress", error: "Busy" }), token: "" })).rejects.toBeInstanceOf(CliUpdateInProgressError);
    await expect(putModelDefault({ harness: "codex", model: "nope", effort: "high" }, { fetchImpl: respond(400, { code: "model_not_selectable" }), token: "" })).rejects.toBeInstanceOf(ModelNotSelectableError);
    await expect(putModelDefault({ harness: "codex", model: "gpt-6.2-sol", effort: "nope" }, { fetchImpl: respond(400, { code: "effort_not_supported", error: "No such effort" }), token: "" })).rejects.toMatchObject({ name: "EffortNotSupportedError", message: "No such effort" });
    await expect(putModelDefault({ harness: "codex", model: "gpt-6.2-sol", effort: "high" }, { fetchImpl: respond(400, { code: "bad_request", error: "Bad" }), token: "" })).rejects.toThrow("Bad");
    await expect(refreshModelFleet({ fetchImpl: respond(409, { code: "busy", error: "Other" }), token: "" })).rejects.toThrow("Other");
    const plain = putModelDefault({ harness: "codex", model: "gpt-6.2-sol", effort: "high" }, { fetchImpl: respond(400, { code: "bad_request" }), token: "" });
    await expect(plain).rejects.not.toBeInstanceOf(ModelNotSelectableError);
    await expect(plain).rejects.not.toBeInstanceOf(EffortNotSupportedError);
  });

  it("rejects invalid JSON and an invalid snapshot", async () => {
    await expect(getModelFleet({ fetchImpl: async () => new Response("broken"), token: "" })).rejects.toThrow("invalid JSON");
    await expect(getModelFleet({ fetchImpl: async () => new Response(JSON.stringify({ schema: "nope" })), token: "" })).rejects.toThrow("invalid response");
  });

  it("rejects a default change before any request when the selection is not usable", () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() => putModelDefault({ harness: "nope", model: "x", effort: "y" } as never, { fetchImpl })).toThrow("supported harness");
    expect(() => putModelDefault({ harness: "codex", model: "", effort: "high" }, { fetchImpl })).toThrow("supported harness");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a snapshot and keeps its harness order", () => {
    const data = snapshot();
    expect(parseModelFleetSnapshot(data)).toBe(data);
    expect(Object.keys(data.harnesses)[0]).toBe("muse");
  });

  it.each(["schema", "refreshedAt", "harnesses", "defaults", "lastChanges"])("requires snapshot field %s", (field) => {
    const data: Record<string, unknown> = { ...snapshot() };
    delete data[field];
    expect(() => parseModelFleetSnapshot(data)).toThrow("invalid response");
  });

  it("rejects a missing harness, a bad inventory, and an unbounded change list", () => {
    const data = snapshot();
    const withoutMuse = Object.fromEntries(Object.entries(data.harnesses).filter(([id]) => id !== "muse"));
    expect(() => parseModelFleetSnapshot({ ...data, harnesses: withoutMuse })).toThrow("invalid response");
    expect(() => parseModelFleetSnapshot({ ...data, harnesses: { ...data.harnesses, extra: data.harnesses.muse } })).toThrow("invalid response");
    expect(() => parseModelFleetSnapshot({
      ...data,
      harnesses: { ...data.harnesses, codex: { ...data.harnesses.codex, source: "cache" } },
    })).toThrow("invalid response");
    const duplicate = data.harnesses.codex.models[0];
    expect(() => parseModelFleetSnapshot({
      ...data,
      harnesses: { ...data.harnesses, codex: { ...data.harnesses.codex, models: [duplicate, duplicate] } },
    })).toThrow("invalid response");
    expect(() => parseModelFleetSnapshot({
      ...data,
      harnesses: { ...data.harnesses, codex: { ...data.harnesses.codex, models: [{ id: "m", label: "M", efforts: ["high", "high"] }] } },
    })).toThrow("invalid response");
    expect(() => parseModelFleetSnapshot({ ...data, lastChanges: Array.from({ length: 51 }, () => data.lastChanges[0]) })).toThrow("invalid response");
    for (const patch of [{ profiles: -1 }, { profiles: 1.5 }, { workers: NaN }, { reason: "other" }, { harness: "nope" }, { at: 1 }]) {
      expect(() => parseModelFleetSnapshot({ ...data, lastChanges: [{ ...data.lastChanges[0], ...patch }] })).toThrow("invalid response");
    }
  });
});

it("retries modelFleet with the refreshed browser token", async () => {
  await expectBridgeRetry(snapshot(), getModelFleet);
});
