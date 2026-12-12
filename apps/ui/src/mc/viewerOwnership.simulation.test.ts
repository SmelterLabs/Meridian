import { describe, expect, it } from "vitest";
import { HttpTransportError } from "../transport/types";
import {
  OWNER_EVENT,
  VIEWER_PROTOCOL_VERSION,
  claimOwnership,
  fetchOwner,
  isOwnerConflictError,
  releaseOwnership,
  roleFor,
} from "./viewerOwnership";

/**
 * In-process simulation of the two-viewer story (slice F-E) — NOT a
 * two-browser acceptance. A desktop owner and a phone observer drive the
 * REAL client ownership functions against an in-memory server that mirrors
 * the runtime gate rules (pty/input.rs claim_owner/authorize_write: first claim
 * wins, takeover is explicit, epochs bump, every change broadcasts). No
 * live Runtime, no network, no production PTY, no second browser.
 *
 * The runtime half of each rule is pinned by the cargo ownership tests; this
 * file pins the client half against the simulated protocol.
 */

const TERMINAL = "terminal-1";

function conflict(holder: string, epoch: number): HttpTransportError {
  return new HttpTransportError(`owned by ${holder}`, 409, {
    code: "owner_conflict",
    owner: holder,
    epoch,
  });
}

class FakeOwnershipServer {
  owner: string | null = null;
  epoch = 0;
  ptySize = { cols: 100, rows: 30 };
  private listeners = new Set<(payload: unknown) => void>();

  private broadcast(): void {
    const payload = { id: TERMINAL, owner: this.owner, epoch: this.epoch };
    for (const cb of [...this.listeners]) cb(payload);
  }

  private claim(viewer: string, version: number | undefined, takeover: boolean) {
    if (version !== undefined && version !== VIEWER_PROTOCOL_VERSION) {
      throw new HttpTransportError(
        `unsupported viewer protocol version ${version}; this runtime speaks version ${VIEWER_PROTOCOL_VERSION}`,
        400,
        { code: "version_mismatch", owner: this.owner, epoch: this.epoch },
      );
    }
    if (!viewer) {
      throw new HttpTransportError("claim needs a non-empty viewer id", 400, {
        code: "missing_viewer",
        owner: this.owner,
        epoch: this.epoch,
      });
    }
    if (this.owner !== null && this.owner !== viewer && !takeover) {
      throw conflict(this.owner, this.epoch);
    }
    if (this.owner !== viewer) {
      this.owner = viewer;
      this.epoch += 1;
      this.broadcast();
    }
    return { ok: true, owner: this.owner, epoch: this.epoch, version: VIEWER_PROTOCOL_VERSION };
  }

  private release(viewer: string) {
    if (this.owner === viewer) {
      this.owner = null;
      this.broadcast();
    }
    return { ok: true, owner: this.owner, epoch: this.epoch };
  }

  private gate(viewer: string | undefined): void {
    // Mirrors authorize_write: untagged is refused, the first identified writer
    // adopts an unowned terminal, and any non-holder viewer conflicts.
    if (!viewer) {
      throw new HttpTransportError("viewer_required: writes need a viewer id", 409, {
        code: "viewer_required",
        owner: this.owner,
        epoch: this.epoch,
      });
    }
    if (this.owner === null) {
      this.owner = viewer;
      this.epoch += 1;
      this.broadcast();
      return;
    }
    if (this.owner !== viewer) throw conflict(this.owner, this.epoch);
  }

  asTransport() {
    const server = this;
    return {
      async call(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
        switch (name) {
          case "pty_claim":
            return server.claim(
              args.viewer as string,
              args.version as number | undefined,
              args.takeover === true,
            );
          case "pty_release":
            return server.release(args.viewer as string);
          case "pty_owner":
            return { owner: server.owner, epoch: server.epoch, version: VIEWER_PROTOCOL_VERSION };
          case "pty_write":
            server.gate(args.viewer as string | undefined);
            return undefined;
          case "pty_resize":
            server.gate(args.viewer as string | undefined);
            server.ptySize = { cols: args.cols as number, rows: args.rows as number };
            return undefined;
          default:
            throw new Error(`unexpected call ${name}`);
        }
      },
      async subscribe(topic: string, cb: (payload: unknown) => void): Promise<() => void> {
        if (topic !== OWNER_EVENT) return () => {};
        server.listeners.add(cb);
        return () => {
          server.listeners.delete(cb);
        };
      },
      assetUrl: (path: string) => path,
    };
  }
}

/** One browser tab's client-side ownership tracking. */
function trackViewer(viewer: string) {
  let holder: string | null = null;
  let epoch = 0;
  return {
    viewer,
    role: () => roleFor(holder === null && epoch === 0 ? null : { owner: holder, epoch, version: 1 }, viewer),
    onBroadcast: (payload: { owner: string | null; epoch: number }) => {
      holder = payload.owner;
      epoch = payload.epoch;
    },
    onSnapshot: (snapshot: { owner: string | null; epoch: number }) => {
      holder = snapshot.owner;
      epoch = snapshot.epoch;
    },
    /** The tile's send decision: observers neither type nor push sizes. */
    mayWrite: () => roleFor({ owner: holder, epoch, version: 1 }, viewer) !== "observer",
  };
}

describe("F-E two-viewer simulation (in-process, not two-browser)", () => {
  it("desktop owns, phone observes, rotation never touches the desktop size", async () => {
    const server = new FakeOwnershipServer();
    const bus = server.asTransport();
    const desktop = trackViewer("viewer-desktop");
    const phone = trackViewer("viewer-phone");
    await bus.subscribe(OWNER_EVENT, (p) => desktop.onBroadcast(p as never));
    await bus.subscribe(OWNER_EVENT, (p) => phone.onBroadcast(p as never));

    desktop.onSnapshot(await claimOwnership(bus, TERMINAL, desktop.viewer));
    expect(desktop.role()).toBe("owner");

    await expect(claimOwnership(bus, TERMINAL, phone.viewer)).rejects.toThrowError(
      expect.objectContaining({ message: expect.stringContaining("viewer-desktop") }),
    );
    phone.onSnapshot({ owner: "viewer-desktop", epoch: 1 });
    expect(phone.role()).toBe("observer");
    expect(phone.mayWrite()).toBe(false);

    // The phone rotates through three orientations. Its client suppresses
    // every push, and the server would refuse any that slipped through.
    const sizeBefore = { ...server.ptySize };
    for (const grid of [
      { cols: 40, rows: 80 },
      { cols: 80, rows: 40 },
      { cols: 50, rows: 90 },
    ]) {
      expect(phone.mayWrite()).toBe(false);
      await expect(bus.call("pty_resize", { id: TERMINAL, viewer: phone.viewer, ...grid })).rejects.toThrowError(
        expect.objectContaining({ status: 409 }),
      );
      await expect(
        bus.call("pty_write", { id: TERMINAL, viewer: phone.viewer, data: "x" }),
      ).rejects.toThrowError(expect.objectContaining({ status: 409 }));
    }
    expect(server.ptySize).toEqual(sizeBefore);

    // The owner still writes and resizes throughout.
    await bus.call("pty_write", { id: TERMINAL, viewer: desktop.viewer, data: "x" });
    await bus.call("pty_resize", { id: TERMINAL, viewer: desktop.viewer, cols: 120, rows: 40 });
    expect(server.ptySize).toEqual({ cols: 120, rows: 40 });
  });

  it("takeover is explicit: no silent steal, no dual writer, former owner rejected", async () => {
    const server = new FakeOwnershipServer();
    const bus = server.asTransport();
    const desktop = trackViewer("viewer-desktop");
    const phone = trackViewer("viewer-phone");
    await bus.subscribe(OWNER_EVENT, (p) => desktop.onBroadcast(p as never));
    await bus.subscribe(OWNER_EVENT, (p) => phone.onBroadcast(p as never));

    desktop.onSnapshot(await claimOwnership(bus, TERMINAL, desktop.viewer));
    const firstEpoch = (await fetchOwner(bus, TERMINAL)).epoch;

    // A plain claim never steals.
    await expect(claimOwnership(bus, TERMINAL, phone.viewer)).rejects.toSatisfy(isOwnerConflictError);

    // Explicit takeover transfers with a bumped epoch.
    phone.onSnapshot(await claimOwnership(bus, TERMINAL, phone.viewer, { takeover: true }));
    expect(phone.role()).toBe("owner");
    expect((await fetchOwner(bus, TERMINAL)).epoch).toBeGreaterThan(firstEpoch);

    // The desktop learns it from the broadcast and its late writes refuse.
    expect(desktop.role()).toBe("observer");
    await expect(
      bus.call("pty_write", { id: TERMINAL, viewer: desktop.viewer, data: "late" }),
    ).rejects.toSatisfy(isOwnerConflictError);
    await expect(
      bus.call("pty_resize", { id: TERMINAL, viewer: desktop.viewer, cols: 10, rows: 10 }),
    ).rejects.toSatisfy(isOwnerConflictError);
  });

  it("owner disconnect keeps the terminal; release frees it; reconnect reclaims", async () => {
    const server = new FakeOwnershipServer();
    const bus = server.asTransport();
    const desktop = trackViewer("viewer-desktop");
    const phone = trackViewer("viewer-phone");

    await claimOwnership(bus, TERMINAL, desktop.viewer);
    // Disconnect without release: the terminal stays owned, nobody else writes.
    await expect(claimOwnership(bus, TERMINAL, phone.viewer)).rejects.toSatisfy(isOwnerConflictError);
    // Same viewer reconnecting reclaims without a takeover.
    desktop.onSnapshot(await claimOwnership(bus, TERMINAL, desktop.viewer));
    expect(desktop.role()).toBe("owner");

    // Clean close releases; the waiting observer promotes on re-claim.
    await releaseOwnership(bus, TERMINAL, desktop.viewer);
    expect((await fetchOwner(bus, TERMINAL)).owner).toBeNull();
    phone.onSnapshot(await claimOwnership(bus, TERMINAL, phone.viewer));
    expect(phone.role()).toBe("owner");
  });

  it("non-holder and untagged writers are refused; version mismatch fails safe", async () => {
    const server = new FakeOwnershipServer();
    const bus = server.asTransport();
    await claimOwnership(bus, TERMINAL, "viewer-desktop");

    // Any non-holder viewer is refused, holder undisturbed.
    await expect(
      bus.call("pty_write", { id: TERMINAL, data: "other", viewer: "viewer-other" }),
    ).rejects.toSatisfy(isOwnerConflictError);
    await expect(
      bus.call("pty_resize", { id: TERMINAL, rows: 30, cols: 100, viewer: "viewer-other" }),
    ).rejects.toSatisfy(isOwnerConflictError);
    expect((await fetchOwner(bus, TERMINAL)).owner).toBe("viewer-desktop");

    // No viewer at all: refused, holder undisturbed.
    await expect(bus.call("pty_write", { id: TERMINAL, data: "x" })).rejects.toThrowError(
      expect.objectContaining({ status: 409 }),
    );
    expect((await fetchOwner(bus, TERMINAL)).owner).toBe("viewer-desktop");

    // An incompatible version fails safe with the supported version named.
    await expect(
      bus.call("pty_claim", { id: TERMINAL, viewer: "viewer-old", version: 99, takeover: false }),
    ).rejects.toThrowError(
      expect.objectContaining({ message: expect.stringContaining(String(VIEWER_PROTOCOL_VERSION)) }),
    );
    expect((await fetchOwner(bus, TERMINAL)).owner).toBe("viewer-desktop");
  });
});
