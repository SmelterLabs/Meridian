import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpTransportError, TransportUnavailableError } from "../transport/types";
import {
  OWNER_EVENT,
  VIEWER_PROTOCOL_VERSION,
  claimFailureKind,
  claimFailureReason,
  claimOwnership,
  clearViewerIdForTesting,
  fetchOwner,
  getViewerId,
  isLegacyServerError,
  isOwnerConflictError,
  isVersionMismatchError,
  ownerStateFromPayload,
  releaseOwnership,
  roleFor,
  setViewerIdForTesting,
  type OwnerState,
} from "./viewerOwnership";

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  } as Storage;
}

function mockTransport(impl: (name: string, args?: Record<string, unknown>) => unknown) {
  return {
    call: vi.fn(async (name: string, args?: Record<string, unknown>) => impl(name, args)),
    subscribe: vi.fn(async () => () => {}),
    assetUrl: (path: string) => path,
  };
}

describe("viewerOwnership", () => {
  beforeEach(() => {
    clearViewerIdForTesting();
    Object.defineProperty(globalThis, "sessionStorage", {
      value: fakeStorage(),
      configurable: true,
    });
  });

  afterEach(() => {
    clearViewerIdForTesting();
    vi.unstubAllGlobals();
    // @ts-expect-error removing the test double
    delete globalThis.sessionStorage;
  });

  it("hands every live document a stable id that is immune to cloned sessionStorage", () => {
    const first = getViewerId();
    expect(first).toMatch(/^[0-9a-f-]{8,}$/);
    expect(getViewerId()).toBe(first);

    // Simulate browser cloning opener tab's sessionStorage into a duplicate tab / window.open
    globalThis.sessionStorage.setItem("meridian.viewer.id", first);

    // A fresh document context (e.g. new tab or reset) must mint its own identity
    // and NEVER adopt authority from cloned sessionStorage.
    clearViewerIdForTesting();
    const second = getViewerId();
    expect(second).not.toBe(first);
    expect(getViewerId()).toBe(second);
  });

  it("distinguishes separate live document objects in memory", () => {
    const docA = {} as Document;
    const docB = {} as Document;

    vi.stubGlobal("document", docA);
    const idA = getViewerId();
    expect(idA.length).toBeGreaterThan(0);
    expect(getViewerId()).toBe(idA);

    vi.stubGlobal("document", docB);
    const idB = getViewerId();
    expect(idB.length).toBeGreaterThan(0);
    expect(idB).not.toBe(idA);
    expect(getViewerId()).toBe(idB);

    // Returning to document A returns document A's stable identity
    vi.stubGlobal("document", docA);
    expect(getViewerId()).toBe(idA);
  });

  it("mints strong UUID v4 when crypto.randomUUID is available", () => {
    clearViewerIdForTesting();
    const id = getViewerId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("mints strong RFC 4122 v4 UUID when crypto.getRandomValues is available without randomUUID", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
        const u8 = array as unknown as Uint8Array;
        for (let i = 0; i < u8.length; i++) {
          u8[i] = (i * 17 + 5) & 0xff;
        }
        return array;
      },
    });

    clearViewerIdForTesting();
    const id = getViewerId();
    // Must match RFC 4122 format with version 4 (13th hex char is '4') and variant 10 ('8','9','a','b')
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(getViewerId()).toBe(id);
  });

  it("falls back safely when crypto is completely absent", () => {
    vi.stubGlobal("crypto", undefined);
    clearViewerIdForTesting();

    const first = getViewerId();
    expect(first.length).toBeGreaterThan(0);
    expect(first).toMatch(/^viewer-/);
    expect(getViewerId()).toBe(first);

    clearViewerIdForTesting();
    const second = getViewerId();
    expect(second).not.toBe(first);
  });

  it("still mints a stable id when sessionStorage is missing", () => {
    // @ts-expect-error removing the test double
    delete globalThis.sessionStorage;
    const first = getViewerId();
    expect(first.length).toBeGreaterThan(0);
    expect(getViewerId()).toBe(first);
  });

  it("exposes the ownership broadcast topic and protocol version", () => {
    expect(OWNER_EVENT).toBe("pty:owner");
    expect(VIEWER_PROTOCOL_VERSION).toBe(1);
  });

  it("resolves the viewer role from the owner snapshot", () => {
    const owned: OwnerState = { owner: "viewer-a", epoch: 1, version: 1 };
    expect(roleFor(owned, "viewer-a")).toBe("owner");
    expect(roleFor(owned, "viewer-b")).toBe("observer");
    expect(roleFor({ owner: null, epoch: 0, version: 1 }, "viewer-a")).toBe("unknown");
    expect(roleFor(null, "viewer-a")).toBe("unknown");
  });

  it("recognizes the 409 ownership conflict and nothing else", () => {
    expect(
      isOwnerConflictError(new HttpTransportError("owned", 409, { code: "owner_conflict" })),
    ).toBe(true);
    expect(isOwnerConflictError(new HttpTransportError("gone", 404, {}))).toBe(false);
    expect(
      isOwnerConflictError(new HttpTransportError("denied", 409, { code: "other" })),
    ).toBe(false);
    expect(isOwnerConflictError(new Error("owner_conflict"))).toBe(false);
    expect(isOwnerConflictError(null)).toBe(false);
  });

  it("recognizes a pre-ownership server from the claim failure", () => {
    expect(isLegacyServerError(new HttpTransportError("missing", 404, {}))).toBe(true);
    expect(isLegacyServerError(new TransportUnavailableError("pty_claim"))).toBe(false);
    expect(
      isLegacyServerError(new HttpTransportError("owned", 409, { code: "owner_conflict" })),
    ).toBe(false);
  });

  it("parses owner payloads defensively", () => {
    expect(ownerStateFromPayload({ owner: "viewer-a", epoch: 3 })).toEqual({
      owner: "viewer-a",
      epoch: 3,
      version: VIEWER_PROTOCOL_VERSION,
    });
    expect(ownerStateFromPayload({ owner: null, epoch: 0, version: 1 })).toEqual({
      owner: null,
      epoch: 0,
      version: 1,
    });
    expect(ownerStateFromPayload(null)).toBeNull();
    expect(ownerStateFromPayload({})).toBeNull();
    expect(ownerStateFromPayload({ owner: 42, epoch: "x" })).toBeNull();
  });

  it("claims with the viewer identity, version and takeover flag", async () => {
    setViewerIdForTesting("viewer-a");
    const transport = mockTransport(async (name, args) => {
      expect(name).toBe("pty_claim");
      expect(args).toEqual({ id: "tile-1", viewer: "viewer-a", version: 1, takeover: false });
      return { ok: true, owner: "viewer-a", epoch: 1, version: 1 };
    });
    const state = await claimOwnership(transport, "tile-1", "viewer-a");
    expect(state).toEqual({ owner: "viewer-a", epoch: 1, version: 1 });

    const takeover = mockTransport(async (_name, args) => {
      expect(args).toMatchObject({ takeover: true });
      return { ok: true, owner: "viewer-a", epoch: 2, version: 1 };
    });
    const taken = await claimOwnership(takeover, "tile-1", "viewer-a", {
      takeover: true,
    });
    expect(taken.epoch).toBe(2);
  });

  it("fetches the owner snapshot for one terminal", async () => {
    const transport = mockTransport(async (name, args) => {
      expect(name).toBe("pty_owner");
      expect(args).toEqual({ id: "tile-1" });
      return { owner: "viewer-b", epoch: 4, version: 1 };
    });
    await expect(fetchOwner(transport, "tile-1")).resolves.toEqual({
      owner: "viewer-b",
      epoch: 4,
      version: 1,
    });
  });

  it("recognizes the 400 version mismatch and nothing else", () => {
    expect(
      isVersionMismatchError(
        new HttpTransportError("unsupported version 9", 400, { code: "version_mismatch" }),
      ),
    ).toBe(true);
    expect(isVersionMismatchError(new HttpTransportError("bad", 400, {}))).toBe(false);
    expect(
      isVersionMismatchError(new HttpTransportError("owned", 409, { code: "owner_conflict" })),
    ).toBe(false);
  });

  it("sorts every claim failure into conflict, legacy, or blocked", () => {
    expect(
      claimFailureKind(new HttpTransportError("owned", 409, { code: "owner_conflict" })),
    ).toBe("conflict");
    expect(claimFailureKind(new HttpTransportError("missing", 404, {}))).toBe("legacy");
    expect(claimFailureKind(new TransportUnavailableError("pty_claim"))).toBe("blocked");
    // Everything else blocks the tile read-only: mismatch, overload,
    // transport failure, unparsable payloads.
    expect(
      claimFailureKind(new HttpTransportError("v9", 400, { code: "version_mismatch" })),
    ).toBe("blocked");
    expect(claimFailureKind(new HttpTransportError("busy", 503, {}))).toBe("blocked");
    expect(claimFailureKind(new TypeError("fetch failed"))).toBe("blocked");
    expect(claimFailureKind(new Error("unparsable owner snapshot"))).toBe("blocked");
    // A 404 that names the missing terminal is a NEW server: blocked, not legacy.
    expect(
      claimFailureKind(new HttpTransportError("gone", 404, { code: "no_such_session" })),
    ).toBe("blocked");
  });

  it("explains a blocked claim with the server reason when there is one", () => {
    expect(
      claimFailureReason(
        new HttpTransportError("unsupported viewer protocol version 9; this runtime speaks version 1", 400, {
          code: "version_mismatch",
        }),
      ),
    ).toContain("version 1");
    expect(claimFailureReason(new HttpTransportError("busy", 503, {}))).toContain("busy");
    expect(claimFailureReason(new TypeError("fetch failed"))).toContain("fetch failed");
    expect(claimFailureReason(null)).toContain("Unknown");
  });

  it("releases best-effort and never throws on teardown", async () => {
    const transport = mockTransport(async (name, args) => {
      expect(name).toBe("pty_release");
      expect(args).toEqual({ id: "tile-1", viewer: "viewer-a" });
      return undefined;
    });
    await expect(releaseOwnership(transport, "tile-1", "viewer-a")).resolves.toBeUndefined();

    const failing = mockTransport(async () => {
      throw new Error("socket gone");
    });
    await expect(releaseOwnership(failing, "tile-1", "viewer-a")).resolves.toBeUndefined();
  });
});
