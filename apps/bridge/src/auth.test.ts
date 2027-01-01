import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  authorizeApiOrigin,
  authorizeBearer,
  authorizeRequest,
  authorizeTokenBootstrap,
  isHttpsRequest,
  loadDaemonToken,
  safeEqualString,
} from "./auth.js";

describe("request admission", () => {
  const seen: string[] = [];
  const sessions = { find: (cookie: string | undefined) => (cookie === "good" ? "s1" : null), seen: (id: string) => { seen.push(id); } };
  const request = {
    peerAddress: "127.0.0.1", host: "127.0.0.1:8740", origin: undefined, headerNames: [],
    allowedOrigins: ["http://127.0.0.1:8740"], servedOrigin: "https://cockpit.example", authorization: undefined, cookie: undefined,
  };
  const ask = (given: object) => {
    const answer = authorizeRequest({ ...request, ...given }, "token", sessions);
    return answer.ok ? answer.sessionId ?? "daemon" : answer.status;
  };

  it("takes a session cookie or the daemon token, then checks where the page comes from", () => {
    expect(ask({})).toBe(401);
    expect(ask({ cookie: "bad", authorization: "Bearer wrong" })).toBe(401);
    expect(ask({ authorization: "Bearer token" })).toBe("daemon");
    expect(seen).toEqual([]);
    expect(ask({ cookie: "good" })).toBe("s1");
    expect(ask({ cookie: "good", authorization: "Bearer wrong" })).toBe("s1");
    expect(seen.splice(0)).toEqual(["s1", "s1"]);
    for (const [who, credential] of [["s1", { cookie: "good" }], ["daemon", { authorization: "Bearer token" }]] as const) {
      expect(ask({ ...credential, origin: "http://127.0.0.1:8740" })).toBe(who);
      expect(ask({ ...credential, origin: "http://127.0.0.1:3000" })).toBe(403);
      expect(ask({ ...credential, host: "evil.example" })).toBe(403);
      expect(ask({ ...credential, host: "cockpit.example", origin: "https://cockpit.example" })).toBe(who);
    }
    // A refused request is no use of the session.
    expect(seen.splice(0)).toEqual(["s1", "s1"]);
  });

  it("refuses a cookie that another page on this computer made the browser send", () => {
    for (const secFetchSite of ["same-site", "cross-site"]) {
      expect(ask({ cookie: "good", secFetchSite })).toBe(403);
      expect(ask({ authorization: "Bearer token", secFetchSite })).toBe("daemon");
    }
    for (const secFetchSite of ["same-origin", "none", undefined]) expect(ask({ cookie: "good", secFetchSite })).toBe("s1");
  });

  it("calls only the served origin HTTPS", () => {
    expect(isHttpsRequest({ ...request, host: "cockpit.example" })).toBe(true);
    expect(isHttpsRequest({ ...request, headerNames: ["x-forwarded-proto"] })).toBe(false);
    expect(isHttpsRequest({ ...request, host: "cockpit.example", servedOrigin: "http://cockpit.example" })).toBe(false);
    expect(isHttpsRequest({ ...request, servedOrigin: undefined })).toBe(false);
  });
});

describe("auth", () => {
  it("loads trimmed token from file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meridian-phone-auth-"));
    const path = join(dir, "daemon-token");
    await writeFile(path, "  secret-token-value\n", "utf8");
    await expect(loadDaemonToken(path)).resolves.toBe("secret-token-value");
  });

  it("rejects missing or wrong bearer even when presented", () => {
    const token = "correct-token-abc";
    expect(authorizeBearer(undefined, token)).toBe(false);
    expect(authorizeBearer("", token)).toBe(false);
    expect(authorizeBearer("Basic x", token)).toBe(false);
    expect(authorizeBearer("Bearer wrong", token)).toBe(false);
    expect(authorizeBearer("Bearer correct-token-abc", token)).toBe(true);
    expect(authorizeBearer("bearer correct-token-abc", token)).toBe(true);
  });

  it("safeEqualString is length-safe", () => {
    expect(safeEqualString("abc", "abc")).toBe(true);
    expect(safeEqualString("abc", "abd")).toBe(false);
    expect(safeEqualString("abc", "ab")).toBe(false);
  });

  it("allows token bootstrap only when every request gate passes", () => {
    const allowedOrigins = [
      "http://127.0.0.1:8730",
      "http://localhost:1420",
    ];
    const allowed = {
      peerAddress: "127.0.0.1",
      host: "127.0.0.1:8740",
      origin: "http://127.0.0.1:8730",
      headerNames: [],
      allowedOrigins,
    };

    expect(authorizeTokenBootstrap(allowed)).toBe(true);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        peerAddress: "::1",
        host: "LOCALHOST:8740",
        origin: "http://localhost:1420",
      }),
    ).toBe(true);
    // Missing Origin is denied — browsers always send it; omitting was the bypass.
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        origin: undefined,
      }),
    ).toBe(false);

    expect(
      authorizeTokenBootstrap({ ...allowed, peerAddress: "100.64.0.10" }),
    ).toBe(false);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        peerAddress: undefined,
      }),
    ).toBe(false);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        host: "cockpit.example.ts.net",
      }),
    ).toBe(false);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        headerNames: ["tailscale-user-login"],
      }),
    ).toBe(false);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        headerNames: ["Tailscale-User-Profile-Pic"],
      }),
    ).toBe(false);
    expect(
      authorizeTokenBootstrap({
        ...allowed,
        origin: "https://cockpit.example.ts.net",
      }),
    ).toBe(false);
  });

  it("allows the Bridge's own same-origin page via Sec-Fetch-Site without Origin", () => {
    const allowedOrigins = [
      "http://127.0.0.1:8730",
      "http://localhost:1420",
    ];
    const base = {
      peerAddress: "127.0.0.1",
      host: "127.0.0.1:8740",
      headerNames: [] as string[],
      allowedOrigins,
    };

    // Same-origin browser fetch: no Origin header, only the marker → allowed.
    expect(
      authorizeTokenBootstrap({
        ...base,
        origin: undefined,
        secFetchSite: "same-origin",
      }),
    ).toBe(true);

    // Scripted caller: no Origin and no marker → still denied.
    expect(
      authorizeTokenBootstrap({ ...base, origin: undefined }),
    ).toBe(false);

    // Marker present but non-loopback host → denied.
    expect(
      authorizeTokenBootstrap({
        ...base,
        host: "cockpit.example.ts.net",
        origin: undefined,
        secFetchSite: "same-origin",
      }),
    ).toBe(false);

    // Marker present but non-loopback peer → denied.
    expect(
      authorizeTokenBootstrap({
        ...base,
        peerAddress: "100.64.0.10",
        origin: undefined,
        secFetchSite: "same-origin",
      }),
    ).toBe(false);

    // Marker present alongside a Tailscale identity header → denied.
    expect(
      authorizeTokenBootstrap({
        ...base,
        origin: undefined,
        secFetchSite: "same-origin",
        headerNames: ["tailscale-user-login"],
      }),
    ).toBe(false);

    // Any other fetch-site mode without Origin → denied.
    for (const mode of ["cross-site", "same-site", "none"]) {
      expect(
        authorizeTokenBootstrap({
          ...base,
          origin: undefined,
          secFetchSite: mode,
        }),
      ).toBe(false);
    }

    // Marker does not rescue a disallowed explicit Origin.
        expect(
          authorizeTokenBootstrap({
            ...base,
            origin: "https://cockpit.example.ts.net",
            secFetchSite: "same-origin",
          }),
        ).toBe(false);
      });

      it("admits token bootstrap over the configured served cockpit origin (Tailnet)", () => {
              const allowedOrigins = ["http://127.0.0.1:8730"];
              const tailnet = {
                peerAddress: "127.0.0.1",
                host: "cockpit.example.ts.net",
                origin: "https://cockpit.example.ts.net",
                headerNames: [] as string[],
                allowedOrigins,
                servedOrigin: "https://cockpit.example.ts.net",
              };

              // Exact Host+Origin match, loopback peer → allowed.
              expect(authorizeTokenBootstrap(tailnet)).toBe(true);
              // Host with an explicit :443 port is the same served host → allowed.
              expect(
                authorizeTokenBootstrap({
                  ...tailnet,
                  host: "cockpit.example.ts.net:443",
                }),
              ).toBe(true);
              // A same-origin fetch from the served cockpit page sends no Origin,
              // only Sec-Fetch-Site: same-origin with the served Host → allowed.
              expect(
                authorizeTokenBootstrap({
                  ...tailnet,
                  origin: undefined,
                  secFetchSite: "same-origin",
                }),
              ).toBe(true);
              // A same-origin fetch with only the loopback Host also stays allowed.
              expect(
                authorizeTokenBootstrap({
                  ...tailnet,
                  host: "127.0.0.1:8740",
                  origin: undefined,
                  secFetchSite: "same-origin",
                }),
              ).toBe(true);
              // Tailnet identity headers are server-set by Tailnet Serve on the served
              // cockpit path (the authenticated-host signal) — allowed here, but still
              // a spoof signal on the direct-loopback path (covered by the strict test).
              expect(
                authorizeTokenBootstrap({
                  ...tailnet,
                  headerNames: ["tailscale-user-login", "tailscale-user-name"],
                }),
              ).toBe(true);

              // Loopback peer is still required — a remote tailnet address is denied.
              expect(
                authorizeTokenBootstrap({ ...tailnet, peerAddress: "100.64.0.10" }),
              ).toBe(false);
              // A different Host cannot present the served origin.
              expect(
                authorizeTokenBootstrap({ ...tailnet, host: "evil.example.com" }),
              ).toBe(false);
              // A different Origin cannot ride the served host.
              expect(
                authorizeTokenBootstrap({ ...tailnet, origin: "https://evil.example.com" }),
              ).toBe(false);
              // Without servedOrigin configured the served host is still denied.
              expect(
                authorizeTokenBootstrap({ ...tailnet, servedOrigin: undefined }),
              ).toBe(false);
            });
          });

describe("served-origin admission", () => {
  const SERVED = "https://cockpit.example.ts.net";
  const served = {
    peerAddress: "127.0.0.1",
    host: "cockpit.example.ts.net",
    origin: SERVED as string | undefined,
    headerNames: ["tailscale-user-login"] as string[],
    allowedOrigins: ["http://127.0.0.1:8740"],
    servedOrigin: SERVED,
  };

  it("never treats a non-loopback peer as the served proxy", () => {
    for (const peerAddress of ["100.64.0.10", "192.168.1.20", "::ffff:100.64.0.10", undefined]) {
      expect(authorizeApiOrigin({ ...served, peerAddress }), String(peerAddress)).toBe(false);
      expect(authorizeTokenBootstrap({ ...served, peerAddress }), String(peerAddress)).toBe(false);
    }
    expect(authorizeApiOrigin({ ...served, peerAddress: "::ffff:127.0.0.1" })).toBe(true);
    expect(authorizeApiOrigin({ ...served, peerAddress: "::1" })).toBe(true);
  });

  it("requires the exact served host and port", () => {
    for (const host of [
      "cockpit.example.ts.net:8443",
      "cockpit.example.ts.net.evil.example",
      "evil.cockpit.example.ts.net",
      "cockpit.example.ts.net/x",
      "user@cockpit.example.ts.net",
      "cockpit.example.ts.net:99999",
      "",
      undefined,
    ]) {
      expect(authorizeApiOrigin({ ...served, host }), String(host)).toBe(false);
      expect(authorizeTokenBootstrap({ ...served, host }), String(host)).toBe(false);
    }
    expect(authorizeApiOrigin({ ...served, host: "cockpit.example.ts.net:443" })).toBe(true);
    // A served origin on a non-default port matches only that port.
    const custom = { ...served, servedOrigin: "https://cockpit.example.ts.net:8443", origin: "https://cockpit.example.ts.net:8443" };
    expect(authorizeApiOrigin({ ...custom, host: "cockpit.example.ts.net:8443" })).toBe(true);
    expect(authorizeApiOrigin({ ...custom, host: "cockpit.example.ts.net" })).toBe(false);
  });

  it("admits only the served Origin or a same-origin request without one", () => {
    expect(authorizeApiOrigin(served)).toBe(true);
    expect(authorizeApiOrigin({ ...served, origin: undefined })).toBe(true);
    for (const origin of ["https://evil.example", "http://cockpit.example.ts.net", "null", "http://127.0.0.1:8740"]) {
      expect(authorizeApiOrigin({ ...served, origin }), origin).toBe(false);
      expect(authorizeTokenBootstrap({ ...served, origin, secFetchSite: "same-origin" }), origin).toBe(false);
    }
    // Bootstrap without Origin needs the browser's same-origin marker.
    expect(authorizeTokenBootstrap({ ...served, origin: undefined })).toBe(false);
    expect(authorizeTokenBootstrap({ ...served, origin: undefined, secFetchSite: "same-site" })).toBe(false);
    expect(authorizeTokenBootstrap({ ...served, origin: undefined, secFetchSite: "same-origin" })).toBe(true);
    // Identity headers are not required (tagged nodes get none).
    expect(authorizeTokenBootstrap({ ...served, headerNames: [] })).toBe(true);
  });

  it("denies Funnel requests and an unconfigured or malformed served origin", () => {
    const funnel = ["tailscale-funnel-request"];
    expect(authorizeApiOrigin({ ...served, headerNames: funnel })).toBe(false);
    expect(authorizeTokenBootstrap({ ...served, headerNames: funnel })).toBe(false);
    expect(authorizeApiOrigin({ ...served, peerAddress: "127.0.0.1", host: "127.0.0.1:8740", origin: undefined, headerNames: funnel })).toBe(false);
    for (const servedOrigin of [undefined, "", "not a url"]) {
      expect(authorizeApiOrigin({ ...served, servedOrigin }), String(servedOrigin)).toBe(false);
      expect(authorizeTokenBootstrap({ ...served, servedOrigin }), String(servedOrigin)).toBe(false);
    }
  });

  it("keeps the direct loopback API contract", () => {
    const direct = { ...served, host: "127.0.0.1:8740", headerNames: [] as string[] };
    expect(authorizeApiOrigin({ ...direct, origin: undefined })).toBe(true);
    expect(authorizeApiOrigin({ ...direct, origin: "http://127.0.0.1:8740" })).toBe(true);
    // The served Origin is not a loopback origin.
    expect(authorizeApiOrigin({ ...direct, origin: SERVED })).toBe(false);
    expect(authorizeApiOrigin({ ...direct, origin: "https://evil.example" })).toBe(false);
    expect(authorizeApiOrigin({ ...direct, host: "evil.example", origin: undefined })).toBe(false);
  });
});
