/**
 * Where OpenCode is looked for. It is installed in different places on different computers, so no
 * single folder is assumed. The order, shared by chats, tasks and the CLI updater, and mirrored by
 * the Runtime for terminals (`opencode_search` in apps/runtime/src/harness/mod.rs):
 *
 * 1. npm's global folder for the user (`%APPDATA%\npm`), where `npm install -g opencode-ai` puts it;
 * 2. every folder on `PATH`, as an npm prefix and as a folder holding the program itself;
 * 3. OpenCode's own installer folder (`%USERPROFILE%\.opencode\bin`);
 * 4. a Node tree under `%LOCALAPPDATA%` that earlier setups installed OpenCode into, kept last so
 *    those installs keep starting and updating.
 *
 * `OPENCODE_BIN`, when it names a file, wins over all of them.
 */
import { existsSync } from "node:fs";
import { delimiter, posix, win32 } from "node:path";

const pathStyle = (p: string) => (/^(?:[a-z]:[\\/]|\\\\)/i.test(p) || p.includes("\\") ? win32 : posix);
const join = (first: string, ...rest: string[]) => pathStyle(first).join(first, ...rest);

type Env = Readonly<Record<string, string | undefined>>;

/** The npm packages OpenCode ships as, newest generation first, each with its program inside. */
const PACKAGE_PROGRAMS: readonly (readonly string[])[] = [
  ["@opencode", "cli", "bin", "opencode.exe"],
  ["opencode-ai", "bin", "opencode.exe"],
  ["opencode-windows-x64", "bin", "opencode.exe"],
];

function pathFolders(env: Env): string[] {
  const raw = env.PATH ?? env.Path ?? "";
  const sep = raw.includes(";") || /[a-z]:[\\/]/i.test(raw) ? ";" : delimiter;
  return raw.split(sep).map((dir) => dir.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

function unique(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = path.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** npm prefixes that may hold OpenCode, after the user's own global npm folder. */
export function openCodeExtraPrefixes(env: Env): string[] {
  const earlier = env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "hermes", "node")] : [];
  return unique([...pathFolders(env), ...earlier]);
}

/** Every npm prefix that may hold OpenCode, in search order. */
export function openCodePrefixes(env: Env): string[] {
  const standard = env.APPDATA ? [join(env.APPDATA, "npm")] : [];
  return unique([...standard, ...openCodeExtraPrefixes(env)]);
}

/**
 * The OpenCode program to start, or null when none is installed. A `.cmd` shim is never returned:
 * a chat starts the program without a shell, which cannot run one, so the shim's own package is
 * found under its folder instead.
 */
export function findOpenCodeProgram(env: Env, exists: (path: string) => boolean = existsSync): string | null {
  const override = env.OPENCODE_BIN?.trim();
  if (override && exists(override)) return override;
  for (const prefix of openCodePrefixes(env)) {
    for (const parts of PACKAGE_PROGRAMS) {
      const program = join(prefix, "node_modules", ...parts);
      if (exists(program)) return program;
    }
  }
  const installer = env.USERPROFILE ? [join(env.USERPROFILE, ".opencode", "bin")] : [];
  for (const dir of [...pathFolders(env), ...installer]) {
    const program = join(dir, "opencode.exe");
    if (exists(program)) return program;
  }
  return null;
}
