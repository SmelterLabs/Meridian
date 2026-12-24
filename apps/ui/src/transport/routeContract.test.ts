/**
 * Route contract guard — every `HTTP_ROUTES` path must exist in the daemon's dispatcher.
 *
 * The class of bug this stops: a route is renamed on ONE side of the process
 * boundary. `cargo test` passes (Rust tests use the new name), `tsc` passes
 * (it's a string literal), `http.test.ts` passes (it mocks fetch, so it asserts
 * the map against itself), and `parity.test.ts` passes (it only checks a command
 * HAS an entry, never that the path is real). The browser cockpit then 404s
 * forever, silently, because callers swallow the failure by design — the exact
 * shape of the 21-hour dashboard freeze.
 *
 * Like `parity.test.ts`, this reads the OTHER side as source text: no running
 * daemon, no process boundary crossed at test time, passes offline and in CI.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { httpRouteTable } from "./http";
import { BRIDGE_NATIVE_ROUTES, isTermhostProxyDenied, isTermhostProxyPath, termhostProxyMethod } from "../../../bridge/src/routes-table";

const FLEET_BUS_RS = fileURLToPath(
  new URL("../../../runtime/src/fleet_bus/mod.rs", import.meta.url),
);

/**
 * Floor for discovered daemon routes. The synthetic case below proves the
 * ASSERTION fires; nothing would prove the PARSER still sees the dispatcher —
 * a regex that silently stops matching makes this whole gate vacuous.
 * The floor covers both sides: Runtime dispatcher arms plus the Bridge's declared route
 * table. On 2026-11-21 that was 30 + 29 = 59, after 25 caller-less Runtime routes were
 * deleted (plan 2026-11-21-factory-line, slice S0-F). Only ever lower this for a deletion
 * you can name.
 */
const MIN_DAEMON_ROUTES = 55;

export interface DaemonRoute {
  method: "GET" | "POST" | "PUT";
  /** Exact path, or the prefix when `prefix` is true. */
  path: string;
  /** true = the arm matches with `starts_with`, so it serves everything beneath. */
  prefix: boolean;
}

/**
 * Exact dispatcher arms: `(&Method::POST, "/projects/delete") => {`
 * and gated twins `(&Method::GET, "/some/path") if some_flag => {`.
 * Anchored to line start with the `=>` tail so the test module's own
 * `route(&Method::GET, "/tiles", …)` calls — which take `&Method` and have no
 * fat arrow — can never be mistaken for served routes.
 */
const EXACT_ARM_RE =
  /^[ \t]*\(&Method::(GET|POST),\s*"([^"]+)"\)\s*(?:if\s+[A-Za-z_][A-Za-z0-9_]*\s*)?=>/gm;

/**
 * Prefix arms: `(&Method::GET, p) if p.starts_with("/artifacts/") => {`.
 * None exist in the dispatcher today; supported so one appearing later is
 * recorded as a prefix instead of vanishing from the scan.
 */
const PREFIX_ARM_RE =
  /^[ \t]*\(&Method::(GET|POST),\s*(\w+)\)\s*if\s+\2\s*\.\s*starts_with\(\s*"([^"]+)"\s*\)\s*=>/gm;

/** Pure parser: Rust dispatcher source text → the set of routes it serves. */
export function parseDaemonRoutes(src: string): DaemonRoute[] {
  const routes: DaemonRoute[] = [];
  for (const m of src.matchAll(EXACT_ARM_RE)) {
    routes.push({ method: m[1].toUpperCase() as "GET" | "POST", path: m[2], prefix: false });
  }
  for (const m of src.matchAll(PREFIX_ARM_RE)) {
    routes.push({ method: m[1].toUpperCase() as "GET" | "POST", path: m[3], prefix: true });
  }
  return routes;
}

/**
 * Compare on the PATH only. The daemon splits `?query` off before matching
 * (`url.split_once('?')`), and the frontend appends its query string in
 * `buildUrl()` after the route path — so a route's identity is the path alone.
 */
function pathOf(url: string): string {
  return url.split("?")[0];
}

function isServed(routes: DaemonRoute[], method: string, path: string): boolean {
  return routes.some(
    (r) =>
      r.method === method &&
      (r.prefix ? path.startsWith(r.path) : r.path === path),
  );
}

/** Longest shared prefix, for a useful "did you mean" in the failure message. */
function sharedPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

function nearest(routes: DaemonRoute[], method: string, path: string): string {
  const candidates = routes.filter((r) => r.method === method);
  if (candidates.length === 0) return `(the daemon serves no ${method} routes at all)`;
  const best = [...candidates]
    .sort((a, b) => sharedPrefixLength(b.path, path) - sharedPrefixLength(a.path, path))
    .slice(0, 3)
    .map((r) => `${r.method} ${r.path}${r.prefix ? "*" : ""}`);
  return best.join(", ");
}

/** The assertion under test, factored out so the synthetic case can exercise it. */
function unservedRoutes(
  table: ReadonlyMap<string, { method: string; path: string }>,
  routes: DaemonRoute[],
): string[] {
  const offenders: string[] = [];
  for (const [command, spec] of table) {
    const path = pathOf(spec.path);
    if (isServed(routes, spec.method, path)) continue;
    offenders.push(
      `${command} → ${spec.method} ${path}  (daemon has no such route; closest: ${nearest(routes, spec.method, path)})`,
    );
  }
  return offenders;
}

describe("route contract — HTTP_ROUTES matches the daemon dispatcher", () => {
  const table = httpRouteTable();

  const dispatcherSrc = readFileSync(FLEET_BUS_RS, "utf8");
  const routes = parseDaemonRoutes(dispatcherSrc);
  // The Bridge's own routes come from its declared route table (the real module, not a source scan).
  for (const spec of BRIDGE_NATIVE_ROUTES) {
    for (const method of spec.methods) {
      if (method === "GET" || method === "POST" || method === "PUT") routes.push({ method, path: spec.path, prefix: spec.prefix === true });
    }
  }

  describe("against the in-repo Bridge and native dispatchers", () => {
    it("the dispatcher scan is not vacuous", () => {
      expect(
        routes.length,
        `Parsed ${routes.length} routes out of fleet_bus.rs, below the ${MIN_DAEMON_ROUTES} floor. ` +
          "A parser that stops matching makes this gate pass while every route is unchecked — " +
          "fix the regex, do not lower the floor.",
      ).toBeGreaterThanOrEqual(MIN_DAEMON_ROUTES);
      // Pin a couple of arms by hand so a regex that matches the wrong thing fails here.
      expect(isServed(routes, "POST", "/projects/delete")).toBe(true);
      expect(isServed(routes, "POST", "/pty/start")).toBe(true);
    });

    it("every HTTP_ROUTES entry resolves to a real daemon route", () => {
      const offenders = unservedRoutes(table, routes);
      expect(
        offenders,
        offenders.length
          ? "These frontend routes do not exist on the daemon — the browser cockpit 404s silently on each:\n" +
              offenders.join("\n")
          : undefined,
      ).toEqual([]);
    });

    // The page talks to the Bridge only. A route the Runtime serves is of no use to it unless the Bridge
    // forwards it: unforwarded, the page is answered with itself and the caller reads that as nothing.
    it("the Bridge answers or forwards every HTTP_ROUTES entry", () => {
      const native = (method: string, path: string) => BRIDGE_NATIVE_ROUTES.some((spec) =>
        (spec.methods as readonly string[]).includes(method) && (spec.path === path || (spec.prefix === true && path.startsWith(spec.path + "/"))));
      const forwarded = (method: string, path: string) =>
        isTermhostProxyPath(path) && !isTermhostProxyDenied(path) && (termhostProxyMethod(path) ?? method) === method;
      const unreachable = [...table].flatMap(([command, spec]) => {
        const path = pathOf(spec.path);
        return native(spec.method, path) || forwarded(spec.method, path) ? [] : [`${command} → ${spec.method} ${path}`];
      });
      expect(unreachable, "The Bridge neither serves nor forwards these, so the page never reaches them:\n" + unreachable.join("\n")).toEqual([]);
      expect(forwarded("GET", "/fleet/manifest")).toBe(true);
      expect(forwarded("POST", "/fleet/manifest")).toBe(false);
      expect(forwarded("GET", "/daemon/shutdown")).toBe(false);
    });

    it("method mismatches are caught, not just missing paths", () => {
      // `/projects` is served as GET only; asking for it as POST must fail.
      expect(isServed(routes, "GET", "/projects")).toBe(true);
      expect(isServed(routes, "POST", "/projects")).toBe(false);
    });

    it("query strings never affect route identity", () => {
      expect(pathOf("/pty/size?id=abc&max_bytes=10")).toBe("/pty/size");
      expect(isServed(routes, "GET", pathOf("/pty/size?id=abc"))).toBe(true);
    });
  });

  it("fails on a fabricated route (the checker actually fires)", () => {
    const fake = new Map([
      ["__probe_real__", { method: "GET", path: "/projects" }],
      ["__probe_fake__", { method: "GET", path: "/definitely/not/a/real/route" }],
    ]);
    const served: DaemonRoute[] = [{ method: "GET", path: "/projects", prefix: false }];
    const offenders = unservedRoutes(fake, served);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toContain("__probe_fake__");
    expect(offenders[0]).toContain("/definitely/not/a/real/route");
  });

  it("a prefix arm satisfies every route beneath it", () => {
    const withPrefix: DaemonRoute[] = [{ method: "GET", path: "/artifacts/", prefix: true }];
    expect(isServed(withPrefix, "GET", "/artifacts/abc/body")).toBe(true);
    expect(isServed(withPrefix, "POST", "/artifacts/abc/body")).toBe(false);
    expect(isServed(withPrefix, "GET", "/other/abc")).toBe(false);
  });
});
