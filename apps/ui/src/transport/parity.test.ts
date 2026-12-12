/**
 * Transport parity guard — every frontend `call("…")` must have a browser path.
 *
 * The class of bug this stops: a command is wired in a widget, compiles, typechecks,
 * and does nothing in the browser because `HTTP_ROUTES` has no entry and the caller
 * swallows `TransportUnavailableError`. A hand-maintained allowlist of "all commands"
 * would rot the same way the missing routes did; this test *discovers* call sites from
 * source so a new `call("something_new")` fails the gate until it gets a route or an
 * explicit BROWSER_NATIVE entry with a why-comment.
 *
 * Discovery parses each file with the TypeScript compiler. A word match would also
 * count comments, strings, and `hasOwnProperty.call`, which is how an earlier scanner
 * both missed real calls and could be satisfied by text that never runs.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { httpRoutedCommands } from "./http";

const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Commands deliberately without a daemon HTTP twin. Every entry needs a why —
 * silent allowlist growth is how the original bug class reappears.
 *
 * Categories:
 *  - browser-native: the browser itself handles it (window.open, etc.)
 *  - transport special-case: HttpTransport.call short-circuits before route lookup
 *  - desktop-only: Tauri surface with no browser equivalent by design
 *  - deferred: known missing HTTP twin parked so the guard can ship; remove when
 *    the twin lands (current-work "second wave")
 */
const BROWSER_NATIVE: ReadonlyMap<string, string> = new Map([
  // ── browser-native (parallel slice owns the window.open impl) ──────────
  ["open_dashboard_popout", "browser popout is window.open, not a daemon call"],

  // ── special-cased inside HttpTransport.call before route lookup ────────
  ["pty_ack", "special-cased in HttpTransport.call — WS flow-control frame, not HTTP"],
  ["termhost_mode", "special-cased in HttpTransport.call — browser is always daemon-hosted"],

  // ── desktop-only Tauri surfaces (no browser twin by design) ────────────
  ["set_cockpit_zoom", "desktop WebView2 RasterizationScale — no browser equivalent"],

]);

/** Floor for distinct discovered commands. The non-vacuity test below proves
 * the ASSERTION works; nothing proved the SCANNER still saw the codebase, which
 * is exactly how the two blind spots above went unnoticed. 58 is the count
 * after the Meridian extraction (was 66 — the mail/tauri/dashboard/kanban/
 * relay/Home-Base call sites stayed in Atlas or were never extracted, and the
 * Relay/Home-Base seed commands left with their deleted modules).
 * Re-baselined to the new true count — only ever lower this for a deletion
 * you can name. */
// Rebased after retiring dashboard/mail/Slack/board transport mappings and
// their test-only call sites; no live Meridian call site was removed.
// 2026-09-23: mc_redock_terminal left with the tile header's redock button (44 → 43).
// 2026-09-23: the pop-out prune removed mc_open_secondary_window,
// mc_send_terminal_to_window and mc_take_terminal_popout_seed (43 → 40).
// Stage 0 UI-3: the 23 caller-less HTTP_ROUTES rows and their test-only call
// sites were deleted (40 → 29); every remaining name is a live call.
// The rail and Settings screens removed with the terminal-only cockpit took
// their commands with them (29 → 22, the count in non-test source).
const MIN_DISCOVERED_COMMANDS = 22;

/** Tauri plugins that only work over desktop IPC. Imported anywhere outside the
 * transport seam, they are a control that looks alive and silently throws in the
 * browser cockpit (which is production). */
const IPC_ONLY_PLUGINS = ["opener", "dialog", "clipboard-manager"] as const;

/** Call sites that exist TODAY, each owed a migration into the transport seam.
 * The guard's job is to stop NEW ones appearing — these are grandfathered with
 * their reason, and the list may only ever shrink.
 *
 * Empty in Meridian: the Bridge-era entries (the ProjectsRail folder picker,
 * TerminalTile clipboard) all migrated to browser primitives
 * in the extraction, and the dashboard/kanban entries never came over. */
const PLUGIN_IMPORT_ALLOWED: ReadonlyMap<string, string> = new Map([]);

interface CallSite {
  command: string;
  file: string;
  line: number;
}

function isSourceFile(name: string): boolean {
  return (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.endsWith(".d.ts");
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    // Skip the parity test itself so its illustrative strings never count as call sites.
    if (entry === "parity.test.ts") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walkSourceFiles(full, out);
    } else if (st.isFile() && isSourceFile(entry)) {
      out.push(full);
    }
  }
  return out;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split(/\r?\n/).length;
}

function parseSource(fileName: string, text: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
}

// Bounded to this slice's ownership. The API callers outside transport/ need
// to move onto requestBridge with their owners. The bundle probe reads public HTML.
const FETCH_SITES = {
  "InsightsWorkspace.tsx": 2,
  "Titlebar.tsx": 1, // The Bridge build identity read.
  "diagnostics/diagnosticsStore.ts": 1, // The sanitized export read; moved here from the title bar with the store.
  "models/catalogClient.ts": 1,
  "models/codexModelsClient.ts": 1,
  "settings/accountClient.ts": 1,
  "staleBundle.ts": 1,
  "transport/http.ts": 2, // Token bootstrap and requestBridge.
};

function directFetchSites(file: string, text: string): number {
  const source = parseSource(file, text);
  let count = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const target = unwrap(node.expression);
      const name = ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)
        ? (ts.isPropertyAccessExpression(target) ? target.name.text : target.argumentExpression.getText(source).replace(/["']/g, ""))
        : ts.isIdentifier(target) ? target.text : "";
      if (["fetch", "fetchFn", "fetchImpl"].includes(name) ||
          (file === "transport/http.ts" && name === "fn")) count++;
      else if (ts.isBinaryExpression(target) && /\b(?:globalThis|window)\.fetch\b/.test(target.getText(source))) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

it("keeps direct fetch call sites at the Bridge seam and the known ownership exceptions", () => {
  const discovered = Object.fromEntries(walkSourceFiles(SRC_ROOT)
    .filter((file) => !/\.(?:test|fixture|spec)\.tsx?$/.test(file))
    .map((file) => {
      const name = relative(SRC_ROOT, file).replace(/\\/g, "/");
      return [name, directFetchSites(name, readFileSync(file, "utf8"))] as const;
    })
    .filter(([, count]) => count > 0));
  expect(discovered).toEqual(FETCH_SITES);
  expect(directFetchSites("example.ts", `// fetch("ignored");
    globalThis.fetch("/one");
    (options.fetchImpl ?? globalThis.fetch)("/two");
    window["fetch"]("/three");`)).toBe(3);
});

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

/** A real `<receiver>.call("name")`, including optional chaining and a type
 * argument. The first argument has to be a string the program will send. */
function callCommand(node: ts.CallExpression): string | null {
  const callee = unwrap(node.expression);
  if (!ts.isPropertyAccessExpression(callee) && !ts.isPropertyAccessChain(callee)) return null;
  if (!ts.isIdentifier(callee.name) || callee.name.text !== "call") return null;
  const first = node.arguments[0];
  if (!first) return null;
  if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) return first.text;
  return null;
}

function callsInSource(fileName: string, text: string): CallSite[] {
  const source = parseSource(fileName, text);
  const sites: CallSite[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const command = callCommand(node);
      if (command) {
        sites.push({ command, file: fileName, line: lineOf(text, node.getStart(source)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

function pluginName(specifier: string): string | null {
  for (const name of IPC_ONLY_PLUGINS) {
    if (specifier === `@tauri-apps/plugin-${name}`) return specifier;
  }
  return null;
}

interface PluginImport {
  plugin: string;
  file: string;
  line: number;
}

function pluginImportsInSource(fileName: string, text: string): PluginImport[] {
  const source = parseSource(fileName, text);
  const found: PluginImport[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const plugin = pluginName(node.moduleSpecifier.text);
      if (plugin) found.push({ plugin, file: fileName, line: lineOf(text, node.getStart(source)) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function discoverCallSites(): CallSite[] {
  const sites: CallSite[] = [];
  for (const file of walkSourceFiles(SRC_ROOT)) {
    const text = readFileSync(file, "utf8");
    const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
    for (const site of callsInSource(file, text)) {
      sites.push({ ...site, file: rel });
    }
  }
  return sites;
}

function discoverPluginImports(): PluginImport[] {
  const found: PluginImport[] = [];
  for (const file of walkSourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
    if (rel.startsWith("transport/")) continue; // the seam itself is where these belong
    const text = readFileSync(file, "utf8");
    for (const site of pluginImportsInSource(file, text)) {
      found.push({ ...site, file: rel });
    }
  }
  return found;
}

describe("transport parity — every call() has a browser path", () => {
  const sites = discoverCallSites();
  const routed = httpRoutedCommands();

  it("discovers a non-empty set of call sites including known commands", () => {
    // A scan that matches nothing would pass the coverage assertion vacuously —
    // pin the scanner to reality with commands every dashboard loads.
    expect(sites.length).toBeGreaterThan(0);
    const names = new Set(sites.map((s) => s.command));
    expect(names.has("projects_list")).toBe(true);
    expect(names.has("pty_start")).toBe(true);
    expect(names.has("pick_folder")).toBe(true);
  });

  it("the scanner still sees the whole codebase (no silent narrowing)", () => {
    const names = new Set(sites.map((s) => s.command));
    expect(
      names.size,
      `The command scan found ${names.size} distinct commands, below the ${MIN_DISCOVERED_COMMANDS} floor. ` +
        "A narrowed scan makes this whole gate pass vacuously — fix the syntax walker, do not lower the floor.",
    ).toBeGreaterThanOrEqual(MIN_DISCOVERED_COMMANDS);
    // The two shapes the previous scanner was blind to, pinned by name so a
    // regression to the narrow pattern fails loudly rather than quietly.
    expect(names.has("pty_start")).toBe(true); // call-expression receiver: transport().call(…)
    const fixture = callsInSource(
      "fixture.ts",
      [
        'export const probe = transport.call<Record<string, Row>>("nested_probe");',
        "transport()",
        '  .call("wrapped_probe");',
        'receiver?.call("optional_probe");',
        'transport.call(`plain_probe`);',
        "transport.call(`nested_${name}`);",
        '// transport.call("comment_probe")',
        'const note = "transport.call(\\"string_probe\\")";',
        'Object.prototype.hasOwnProperty.call(record, "key");',
        'receiver["call"]("computed_probe");',
      ].join("\n"),
    );
    expect(fixture.map((site) => site.command)).toEqual([
      "nested_probe",
      "wrapped_probe",
      "optional_probe",
      "plain_probe",
    ]);
  });

  it("every discovered command is in HTTP_ROUTES or BROWSER_NATIVE", () => {
    const offenders: string[] = [];
    for (const site of sites) {
      if (routed.has(site.command)) continue;
      if (BROWSER_NATIVE.has(site.command)) continue;
      offenders.push(`${site.command}  ←  ${site.file}:${site.line}`);
    }
    expect(
      offenders,
      offenders.length
        ? `Browser has no path for these commands (add HTTP_ROUTES entry or BROWSER_NATIVE with a why-comment):\n${offenders.join("\n")}`
        : undefined,
    ).toEqual([]);
  });

  it("every BROWSER_NATIVE exemption has a real frontend caller", () => {
    const discovered = new Set(sites.map((site) => site.command));
    expect([...BROWSER_NATIVE.keys()].filter((command) => !discovered.has(command))).toEqual([]);
  });

  it("fails when a new unrouted call is introduced (guard is not vacuous)", () => {
    // Prove the assertion would catch a brand-new command: a synthetic site
    // that is neither routed nor allowlisted must surface in the offender list.
    const synthetic = { command: "__parity_probe_unrouted__", file: "probe.ts", line: 1 };
    const offenders: string[] = [];
    for (const site of [...sites, synthetic]) {
      if (routed.has(site.command)) continue;
      if (BROWSER_NATIVE.has(site.command)) continue;
      offenders.push(site.command);
    }
    expect(offenders).toContain("__parity_probe_unrouted__");
  });
});

describe("transport parity — IPC-only Tauri plugins stay inside the seam", () => {
  const imports = discoverPluginImports();

  it("no NEW file outside src/transport/ imports an IPC-only plugin", () => {
    const offenders = imports
      .filter((i) => !PLUGIN_IMPORT_ALLOWED.has(i.file))
      .map((i) => `${i.plugin}  ←  ${i.file}:${i.line}`);
    expect(
      offenders,
      offenders.length
        ? "These imports only work over desktop Tauri IPC, so the control silently does nothing in the browser " +
            "cockpit. Route through src/transport/open.ts (or add a seam helper) instead of adding an allowlist " +
            `entry:\n${offenders.join("\n")}`
        : undefined,
    ).toEqual([]);
  });

  it("the allowlist only ever shrinks — every entry still has an import", () => {
    const importing = new Set(imports.map((i) => i.file));
    const stale = [...PLUGIN_IMPORT_ALLOWED.keys()].filter((f) => !importing.has(f));
    expect(
      stale,
      stale.length ? `Migrated already — delete these allowlist entries:\n${stale.join("\n")}` : undefined,
    ).toEqual([]);
  });

  it("the plugin scan is not vacuous", () => {
    // A string that merely mentions an import must not count, and a real
    // import must. An empty production tree cannot prove the walker still works.
    const sample = pluginImportsInSource(
      "widget.tsx",
      [
        'import { open } from "@tauri-apps/plugin-opener";',
        'const note = "import { ask } from \\"@tauri-apps/plugin-dialog\\"";',
      ].join("\n"),
    );
    expect(sample.map((item) => item.plugin)).toEqual(["@tauri-apps/plugin-opener"]);
    expect(imports.length).toBeGreaterThanOrEqual(PLUGIN_IMPORT_ALLOWED.size);
  });
});
