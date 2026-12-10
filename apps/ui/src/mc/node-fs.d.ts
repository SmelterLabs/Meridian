/** Minimal node:fs / path / url typing for TESTS ONLY (@types/node is not a dependency).
 *  Vitest runs in node so the real module backs this at runtime; app code must
 *  never import node:fs — it has no browser/webview implementation. Tests read
 *  CSS via fs because Vitest stubs .css imports to empty strings even with the
 *  ?raw query, so the fixtures.d.ts ?raw route can't carry CSS. The transport
 *  parity test also walks the source tree with readdir/stat. */
declare module "node:fs" {
  export function readFileSync(path: string | URL, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
  export function statSync(path: string): { isDirectory(): boolean; isFile(): boolean };
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function relative(from: string, to: string): string;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}
