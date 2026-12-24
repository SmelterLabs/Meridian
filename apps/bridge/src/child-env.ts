/**
 * Child-process environment helpers shared by account leasing and the identity
 * probe, plus the OpenCode private home path the model catalog reads. Extracted
 * from the legacy CLI launcher; nothing here spawns a harness.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

/* ------------------------------------------------------------------ */
/*  Credential-shaped env names                                        */
/* ------------------------------------------------------------------ */

/** Explicit auth env-var names that must always be stripped from a child environment. */
export const ALWAYS_STRIP_AUTH_NAMES: readonly string[] = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CODEX_ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_API_KEY_CODEX",
  "OPENAI_KEY",
  "OPENAIKEY",
  "GITHUB_TOKEN",
  "GITHUB_PAT",
  "SSH_PRIVATE_KEY",
];

export const NON_AUTH_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
]);

const MAX_ENV_NAME_LENGTH = 512;

const PROVIDER_STEMS: ReadonlySet<string> = new Set([
  "OPENAI", "ANTHROPIC", "CLAUDE", "GEMINI", "GROK", "COHERE", "MISTRAL", "DEEPSEEK",
  "AWS", "AZURE", "GITHUB", "GITLAB", "BITBUCKET", "SSH", "GOOGLE", "NPM", "GH",
  "SLACK", "DB", "PG",
]);

const QUALIFYING_AUTH_STEMS: ReadonlySet<string> = new Set([
  "ACCESS", "REFRESH", "OAUTH", "SESSION", "BEARER", "AUTH", "AUTHORIZATION",
  "AUTHENTICATION", "COOKIE", "API", "PRIVATE", "PAT", "ID",
]);

const SECRET_VALUE_STEMS: ReadonlySet<string> = new Set([
  "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL",
]);

const INHERENT_CREDENTIAL_STEMS: ReadonlySet<string> = new Set([
  "BEARER", "PAT", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "COOKIE",
]);

const DESCRIPTOR_STEMS: ReadonlySet<string> = new Set([
  "TYPE", "FORMAT", "KIND", "SIZE", "INDEX", "WINDOW", "BUCKET", "COUNT", "LIMIT",
  "RATE", "PARSER", "JAR", "HEADER", "NAME", "DOMAIN", "PATH", "FILE", "FILENAME",
  "FILEPATH", "DIR", "DIRECTORY", "ADDR", "ADDRESS", "URL", "URI", "HOST", "PORT",
  "TTL", "AGE", "EXPIRY", "EXPIRATION", "TIMEOUT", "ENABLED", "ENABLE", "DISABLED",
  "DISABLE", "ALLOWED", "ALLOW", "SECURE", "SAMESITE", "HTTPONLY", "USE", "METHOD",
  "LEVEL", "SCHEME", "MODE", "VERSION", "ALGORITHM", "POLICY", "COMPLEXITY", "RULE",
  "REQUIREMENT", "MIN", "MAX", "LENGTH", "DESC", "DESCRIPTION", "AUDIENCE", "CLIENT",
  "TEMPLATE", "PARALLELISM", "CONFIG", "COMPAT", "STAMP", "SETTING", "LESS", "NO",
]);

const FILLER_STEMS: ReadonlySet<string> = new Set(["MY", "DEFAULT"]);
const PAYLOAD_STEMS: ReadonlySet<string> = new Set(["VALUE", "DATA"]);
const SUBJECT_STEMS: ReadonlySet<string> = new Set(["CLIENT", "CONSUMER", "APP", "APPLICATION"]);
const PROTOCOL_STEMS: ReadonlySet<string> = new Set(["OIDC"]);

const PLURAL_TO_SINGULAR: Readonly<Record<string, string>> = {
  TOKENS: "TOKEN", SECRETS: "SECRET", CREDENTIALS: "CREDENTIAL", COOKIES: "COOKIE",
  KEYS: "KEY", TYPES: "TYPE", FORMATS: "FORMAT", KINDS: "KIND", BUCKETS: "BUCKET",
  COUNTS: "COUNT", LIMITS: "LIMIT", RATES: "RATE", HEADERS: "HEADER", NAMES: "NAME",
  DOMAINS: "DOMAIN", PATHS: "PATH", FILES: "FILE", DIRS: "DIR", DIRECTORIES: "DIRECTORY",
  METHODS: "METHOD", LEVELS: "LEVEL", SCHEMES: "SCHEME", MODES: "MODE",
  AUDIENCES: "AUDIENCE", TEMPLATES: "TEMPLATE", POLICIES: "POLICY", RULES: "RULE",
  REQUIREMENTS: "REQUIREMENT", SETTINGS: "SETTING",
};

const DP_STEMS: readonly string[] = Array.from(
  new Set<string>([
    ...PROVIDER_STEMS, ...QUALIFYING_AUTH_STEMS, ...SECRET_VALUE_STEMS, ...DESCRIPTOR_STEMS,
    ...SUBJECT_STEMS, ...PROTOCOL_STEMS, ...FILLER_STEMS, ...PAYLOAD_STEMS,
    ...Object.keys(PLURAL_TO_SINGULAR), "KEY",
  ]),
).sort((a, b) => b.length - a.length || a.localeCompare(b));

function canonicalStem(stem: string): string {
  return PLURAL_TO_SINGULAR[stem] ?? stem;
}
function isQualifying(stem: string): boolean {
  return QUALIFYING_AUTH_STEMS.has(stem) || PROVIDER_STEMS.has(stem);
}
function isSecretValue(stem: string): boolean {
  return SECRET_VALUE_STEMS.has(stem);
}
function isDescriptor(stem: string): boolean {
  return DESCRIPTOR_STEMS.has(stem);
}
function isFiller(stem: string): boolean {
  return FILLER_STEMS.has(stem);
}
function isSubject(stem: string): boolean {
  return SUBJECT_STEMS.has(stem);
}

function tokenizeCompact(compact: string): string[] | null {
  const n = compact.length;
  if (n === 0) return null;
  const reach = new Array<boolean>(n + 1).fill(false);
  const via = new Array<number>(n + 1).fill(-1);
  reach[0] = true;
  for (let i = 0; i < n; i++) {
    if (!reach[i]) continue;
    for (const stem of DP_STEMS) {
      const j = i + stem.length;
      if (j > n || reach[j]) continue;
      if (compact.startsWith(stem, i)) {
        reach[j] = true;
        via[j] = i;
      }
    }
  }
  if (!reach[n]) return null;
  const stems: string[] = [];
  for (let j = n; j > 0; j = via[j]!) {
    const i = via[j]!;
    stems.push(compact.slice(i, j));
  }
  stems.reverse();
  return stems;
}

function longestSuffixStem(compact: string): { stem: string; prefix: string } | null {
  for (const stem of DP_STEMS) {
    if (compact.length >= stem.length && compact.endsWith(stem)) {
      return { stem, prefix: compact.slice(0, -stem.length) };
    }
  }
  return null;
}

function classifyTokens(
  tokens: readonly string[],
  origin: "delimited" | "compact",
  opaquePrefix: boolean,
): boolean {
  if (tokens.length === 0) return false;
  const canon = tokens.map(canonicalStem);

  if (canon.some((t) => t === "BEARER" || t === "PAT")) return true;

  const hasQual = canon.some(isQualifying);
  const hasSecret = canon.some(isSecretValue);
  const hasKey = canon.includes("KEY");
  const hasCookie = canon.includes("COOKIE");
  const hasDescriptor = canon.some(isDescriptor);
  const hasSubject = canon.some(isSubject);
  const meaningful = canon.filter((t) => !isFiller(t));

  if (meaningful.length === 1 && INHERENT_CREDENTIAL_STEMS.has(meaningful[0]!)) {
    return true;
  }
  if (hasKey && (hasQual || hasSecret || hasSubject)) return true;
  if (hasSecret && hasQual) return true;
  if (
    hasCookie &&
    canon.some(
      (t) =>
        t === "AUTH" || t === "SESSION" || t === "AUTHORIZATION" || t === "AUTHENTICATION",
    )
  ) {
    return true;
  }
  if (hasSecret && hasSubject) return true;

  const last = canon[canon.length - 1]!;
  if (isSecretValue(last)) {
    const others = canon.slice(0, -1).filter((t) => !isFiller(t));
    if (others.length === 0) return true;
    if (others.every(isDescriptor) && !others.some(isQualifying)) return false;
    return true;
  }

  const first = canon[0]!;
  if (isSecretValue(first) && hasDescriptor && !hasQual && !hasKey) return false;
  if (isSecretValue(first) && !hasDescriptor) return true;

  const qualAuthCount = canon.filter((t) => QUALIFYING_AUTH_STEMS.has(t)).length;
  if (qualAuthCount >= 2) {
    if (hasSubject && canon.includes("ID") && !hasSecret && !hasKey) return false;
    return true;
  }

  if (hasCookie && !hasDescriptor) {
    if (origin === "delimited") return true;
    if (origin === "compact" && !opaquePrefix) return true;
  }

  return false;
}

function classifyCompact(compact: string): boolean {
  const full = tokenizeCompact(compact);
  if (full) return classifyTokens(full, "compact", false);

  const suffix = longestSuffixStem(compact);
  if (!suffix || suffix.prefix.length === 0) {
    return false;
  }
  const prefixTokens = tokenizeCompact(suffix.prefix);
  const tokens = [...(prefixTokens ?? [suffix.prefix]), suffix.stem];
  return classifyTokens(tokens, "compact", prefixTokens === null);
}

function expandDelimitedSegments(segments: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const segment of segments) {
    const parts = tokenizeCompact(segment);
    if (parts && parts.length > 0) tokens.push(...parts);
    else tokens.push(segment);
  }
  return tokens;
}

/**
 * True when an env-var NAME is credential-shaped and not explicitly allowed.
 * Structural grammar over ASCII names: qualifying auth/provider stems paired
 * with secret-value stems, subject stems paired with KEY/secret stems, a
 * trailing secret-value stem, and explicit auth-cookie compounds strip;
 * descriptor-only companions (TOKEN_COUNT, SECRET_FILE, CLIENT_ID) keep.
 */
export function isAuthEnvName(name: string): boolean {
  if (!name || typeof name !== "string") return false;
  if (NON_AUTH_ALLOWLIST.has(name)) return false;
  if (name.length > MAX_ENV_NAME_LENGTH) return true;
  if (ALWAYS_STRIP_AUTH_NAMES.includes(name)) return true;

  const upper = name.toUpperCase();
  const normalized = upper.replace(/[-.:/\\ ]+/g, "_");
  const segments = normalized.split("_").filter(Boolean);
  const compact = upper.replace(/[^A-Z0-9]/g, "");
  if (compact.length === 0) return false;

  if (segments.length > 1) {
    return classifyTokens(expandDelimitedSegments(segments), "delimited", false);
  }
  return classifyCompact(compact);
}

/* ------------------------------------------------------------------ */
/*  PATH augmentation and secret stripping                             */
/* ------------------------------------------------------------------ */

/** Augment PATH for Task Scheduler / stripped-parent environments. */
export function childPathEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const userProfile = base.USERPROFILE || base.HOME || "";
  const appData = base.APPDATA || "";
  const localAppData = base.LOCALAPPDATA || "";
  const programFiles = base.ProgramFiles || (process.platform === "win32" ? "C:\\Program Files" : "");
  const extras = [
    appData ? join(appData, "npm") : "",
    userProfile ? join(userProfile, ".grok", "bin") : "",
    localAppData ? join(localAppData, "agy", "bin") : "",
    programFiles ? join(programFiles, "nodejs") : "",
  ].filter((entry) => entry.length > 0);

  const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = base[pathKey] ?? base.PATH ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const merged = [...extras, current].filter(Boolean).join(sep);
  return {
    ...base,
    PATH: merged,
    Path: merged,
    // Windows cp1252 / Python locale otherwise emit mojibake for curly quotes.
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
}

/**
 * Env keys a child is allowed to keep even when they match the secret-name
 * filter. CLAUDE_CODE_OAUTH_TOKEN is the Claude Code subscription credential.
 */
export const CHILD_ENV_KEEP_KEYS = new Set(["CLAUDE_CODE_OAUTH_TOKEN"]);

/**
 * Drop named API keys and anything that looks like a secret from a process env.
 */
export function stripSecretEnvironment(
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const drop = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENAI_API_KEY_CODEX",
    "XAI_API_KEY",
    "GROK_API_KEY",
    // BILLING GUARD: a META_API_KEY in the CLI environment would silently move
    // the CLI from the browser-signed-in subscription to pay-as-you-go.
    "META_API_KEY",
  ];
  for (const key of drop) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (CHILD_ENV_KEEP_KEYS.has(key)) continue;
    if (/api[_-]?key|auth[_-]?token|bearer|secret|password|credential/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

/** True for a name `stripSecretEnvironment` or the credential-name grammar would remove. */
function isRemovedSecretName(name: string): boolean {
  return /api[_-]?key|auth[_-]?token|bearer|secret|password|credential/i.test(name) || isAuthEnvName(name);
}

/**
 * The "pass API keys" setting, switched on: put back the keys and tokens that were removed from a
 * tool's environment, with the values the Bridge itself was started with. A name the environment
 * already has is left alone, so an account's own credential keeps the value its sign-in chose.
 * Never passed, whatever the setting: Meridian's own variables (`MERIDIAN_*`) and
 * `CLAUDE_CODE_OAUTH_TOKEN`, which belongs to the Claude account a session runs under and is set
 * from that account, not from the environment.
 */
export function passApiKeyEnvironment(
  env: NodeJS.ProcessEnv,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const present = new Set(Object.keys(next).map((name) => name.toUpperCase()));
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (value === undefined || present.has(upper)) continue;
    if (upper.startsWith("MERIDIAN_") || upper === "CLAUDE_CODE_OAUTH_TOKEN") continue;
    if (isRemovedSecretName(name)) next[name] = value;
  }
  return next;
}

/* ------------------------------------------------------------------ */
/*  Optional sccache detection for Rust builds                         */
/* ------------------------------------------------------------------ */

let cachedSccacheWrapper: string | null | undefined = undefined;
let sccacheDetectorOverride: (() => boolean) | null = null;

function findSccacheInDir(dir: string): string | null {
  const names = process.platform === "win32"
    ? ["sccache.exe", "sccache.cmd", "sccache"]
    : ["sccache"];
  for (const name of names) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // Ignore unreadable PATH entries.
    }
  }
  return null;
}

/**
 * Resolves `sccache` without spawning a subprocess (never blocks the event loop).
 * Returns `"sccache"` when present on `env.PATH`, the full `~/.cargo/bin/sccache(.exe)`
 * path when only installed there (so Cargo can execute it without altering `PATH`),
 * or `null` when not installed.
 */
function probeSccacheWrapper(env: NodeJS.ProcessEnv): string | null {
  const sep = process.platform === "win32" ? ";" : ":";
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const pathEntries = (env[pathKey] ?? env.PATH ?? "").split(sep).map((entry) => entry.trim()).filter(Boolean);
  for (const dir of pathEntries) {
    if (findSccacheInDir(dir)) return "sccache";
  }
  const userProfile = env.USERPROFILE || env.HOME || "";
  if (userProfile) {
    const cargoHit = findSccacheInDir(join(userProfile, ".cargo", "bin"));
    if (cargoHit) return cargoHit;
  }
  return null;
}

/**
 * Opt-in gate for `RUSTC_WRAPPER=sccache` injection (`MERIDIAN_USE_SCCACHE=1` or `true`).
 * Kept opt-in so an unconfigured or broken `sccache` daemon never breaks default
 * Cargo builds on hosts that happen to have `sccache` on `PATH`.
 */
export function isSccacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MERIDIAN_USE_SCCACHE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Cached host lookup returning the `RUSTC_WRAPPER` value (`"sccache"` or full
 * `~/.cargo/bin/sccache` path), or `null` when `sccache` is not installed.
 */
export function resolveSccacheWrapper(base: NodeJS.ProcessEnv = process.env): string | null {
  if (sccacheDetectorOverride !== null) return sccacheDetectorOverride() ? "sccache" : null;
  if (cachedSccacheWrapper === undefined) {
    cachedSccacheWrapper = probeSccacheWrapper(childPathEnv(base));
  }
  return cachedSccacheWrapper;
}

/**
 * Cached host check for `sccache`. When opted in via `MERIDIAN_USE_SCCACHE=1`
 * and installed, Rust worktrees share a lock-free compiled artifact cache via
 * `RUSTC_WRAPPER` instead of rebuilding from scratch after `target/` is pruned.
 * Never sets a shared `CARGO_TARGET_DIR`, as concurrent Cargo builds lock and
 * block each other.
 */
export function isSccacheAvailable(base: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSccacheWrapper(base) !== null;
}

/** Test seam: override or clear the cached sccache detector. */
export function setSccacheDetectorForTests(detector: (() => boolean) | null): void {
  sccacheDetectorOverride = detector;
  cachedSccacheWrapper = undefined;
}

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, targetName: string): boolean {
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/** Strip API keys, tokens and every other credential-shaped name from a CLI child env
 *  (Claude Code keeps `CLAUDE_CODE_OAUTH_TOKEN`, its sign-in; no other tool gets it), and inject
 *  `RUSTC_WRAPPER` when opted in (`MERIDIAN_USE_SCCACHE=1`), sccache is
 *  installed, and no wrapper is already set. */
export function cliChildEnvironment(base: NodeJS.ProcessEnv = process.env, forClaude = false): NodeJS.ProcessEnv {
  const env = stripSecretEnvironment(childPathEnv(base));
  // Wider than what `stripSecretEnvironment` removes for previews, model servers and CLI updates: this is
  // the environment a model can read.
  for (const name of Object.keys(env)) if (isRemovedSecretName(name) && !(forClaude && CHILD_ENV_KEEP_KEYS.has(name))) delete env[name];
  if (isSccacheEnabled(env) && !hasNonEmptyEnv(env, "RUSTC_WRAPPER")) {
    const wrapper = resolveSccacheWrapper(env);
    if (wrapper) env.RUSTC_WRAPPER = wrapper;
  }
  return env;
}

/* ------------------------------------------------------------------ */
/*  OpenCode private home (the model catalog reads its models.dev cache)  */
/* ------------------------------------------------------------------ */

/**
 * Dedicated OpenCode home keyed by the project worktree. The Runtime starts an OpenCode terminal in the home
 * it names itself (`folder_key` in apps/runtime/src/harness/opencode.rs), so the two must give the same
 * name: one `_` for each character that is not a letter, a digit, `.` or `-`. A character, not a half of
 * one: an emoji is one character and two units of a JavaScript string. Both sides are tested against
 * shared/opencode-folder-names.json.
 */
export function opencodeHome(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const userHome = (env.USERPROFILE || env.HOME || "").trim();
  if (userHome.length === 0) {
    throw new Error("OpenCode isolation requires USERPROFILE or HOME.");
  }
  const folderKey =
    Array.from(projectDir)
      .map((character) =>
        /[A-Za-z0-9.-]/.test(character) ? character : "_",
      )
      .join("") || "default";
  return join(userHome, ".meridian", "opencode-homes", folderKey);
}
