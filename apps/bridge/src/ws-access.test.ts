import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { DAEMON_OWNER, WS_TICKET_CAPACITY, WS_TICKET_TTL_MS, WsAccess } from "./ws-access.js";

let now = 0;
const open = () => { now = 1_000; return new WsAccess({ now: () => now, servedOrigin: "https://cockpit.example" }); };
function ask(access: WsAccess, ticket: string | null, headers: Record<string, string> = {}): string {
  const req = { socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:8740", ...headers } } as unknown as IncomingMessage;
  const url = new URL(ticket === null ? "/live-ws" : `/live-ws?ticket=${ticket}`, "http://127.0.0.1");
  const answer = access.admit(req, url);
  return "owner" in answer ? answer.owner : answer.refusal.slice(0, 3);
}

describe("WebSocket tickets", () => {
  it("admits one socket each, and says whose it is", () => {
    const access = open();
    const [first, second, daemon] = [access.mint("s1"), access.mint("s2"), access.mint(DAEMON_OWNER)];
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set([first, second, daemon]).size).toBe(3);
    expect(ask(access, second)).toBe("s2");
    expect(ask(access, first)).toBe("s1");
    expect(ask(access, daemon)).toBe("daemon");
    for (const used of [first, second, daemon]) expect(ask(access, used)).toBe("401");
    for (const wrong of [null, "", "x", `${access.mint("s1")}x`]) expect(ask(access, wrong)).toBe("401");
  });

  it("expire after 30 seconds", () => {
    const access = open();
    expect(WS_TICKET_TTL_MS).toBe(30_000);
    const [inTime, late] = [access.mint("s1"), access.mint("s1")];
    now += WS_TICKET_TTL_MS - 1;
    expect(ask(access, inTime)).toBe("s1");
    now += 1;
    expect(ask(access, late)).toBe("401");
  });

  it("are used up by a page that is then refused for where it comes from", () => {
    const access = open();
    for (const headers of [{ origin: "https://evil.example" }, { host: "evil.example" }, { "tailscale-funnel-request": "?1" }]) {
      const ticket = access.mint("s1");
      expect(ask(access, ticket, headers as Record<string, string>)).toBe("403");
      expect(ask(access, ticket)).toBe("401");
    }
    expect(ask(access, access.mint("s1"), { host: "cockpit.example", origin: "https://cockpit.example" })).toBe("s1");
    // No ticket: a page from elsewhere learns nothing about origins.
    expect(ask(access, null, { origin: "https://evil.example" })).toBe("401");
  });

  it("are kept in bounded number: expired ones go first, then the oldest", () => {
    const access = open();
    const kept = () => (access as unknown as { tickets: Map<string, unknown> }).tickets.size;
    const oldest = access.mint("s1");
    const second = access.mint("s1");
    for (let i = 2; i < WS_TICKET_CAPACITY; i++) access.mint("s1");
    expect(kept()).toBe(WS_TICKET_CAPACITY);
    const newest = access.mint("s1");
    expect(kept()).toBe(WS_TICKET_CAPACITY);
    expect(ask(access, oldest)).toBe("401");
    expect(ask(access, second)).toBe("s1");
    expect(ask(access, newest)).toBe("s1");
    now += WS_TICKET_TTL_MS;
    access.mint("s1");
    expect(kept()).toBe(1);
  });
});

describe("what ends with a session", () => {
  it("is its unused tickets and its open connections, and nobody else's", () => {
    const access = open();
    const ended: string[] = [];
    const hold = (owner: string, name: string) => {
      const connection = new EventEmitter();
      access.hold(owner, connection, () => { ended.push(name); connection.emit("close"); });
      return connection;
    };
    hold("s1", "s1 a"); hold("s1", "s1 b"); hold("s2", "s2"); hold(DAEMON_OWNER, "daemon");
    hold("s1", "s1 gone").emit("close");
    const [lost, kept] = [access.mint("s1"), access.mint("s2")];
    access.endSession("s1");
    expect(ended).toEqual(["s1 a", "s1 b"]);
    expect(ask(access, lost)).toBe("401");
    expect(ask(access, kept)).toBe("s2");
    access.endSession("s1");
    expect(ended).toHaveLength(2);
  });
});
