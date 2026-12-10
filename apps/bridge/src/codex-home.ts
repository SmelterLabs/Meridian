/**
 * Shared account-home path validation and filesystem lease primitives used by
 * both Claude and Codex account bindings. A lease freezes filesystem identity
 * (dev, ino, birthtime, realPath) so a swapped or re-created directory is
 * detected at every use.
 */
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";

export interface AccountHomeLease {
  readonly accountId: string;
  readonly home: string;
  readonly canonicalRoot: string;
  readonly leasedAt: number;
  readonly dev?: string | undefined;
  readonly ino?: string | undefined;
  readonly birthtimeMs?: number | undefined;
  readonly realPath?: string | undefined;
}

export interface CodexAccountLease extends AccountHomeLease {
  readonly codexHome: string;
}

export function isPathContained(target: string, parent: string): boolean {
  const normTarget = normalize(target);
  const normParent = normalize(parent);
  const t = process.platform === "win32" ? normTarget.toLowerCase() : normTarget;
  const p = process.platform === "win32" ? normParent.toLowerCase() : normParent;
  if (t === p) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const pWithSep = p.endsWith(sep) ? p : `${p}${sep}`;
  return t.startsWith(pWithSep);
}

function assertRealPathMatches(
  candidate: string,
  real: string,
  context: string,
): void {
  if (process.platform === "win32") {
    if (normalize(real).toLowerCase() !== normalize(candidate).toLowerCase()) {
      throw new Error(
        `${context}: "${candidate}" resolved to "${real}" (symlink/junction prohibited)`,
      );
    }
  } else if (normalize(real) !== normalize(candidate)) {
    throw new Error(
      `${context}: "${candidate}" resolved to "${real}" (symlink prohibited)`,
    );
  }
}

export function assertAncestorsNotSymlinks(startPath: string): void {
  let cur = normalize(startPath);
  while (cur && cur !== dirname(cur)) {
    if (existsSync(cur)) {
      const curStat = lstatSync(cur);
      if (curStat.isSymbolicLink()) {
        throw new Error(`ancestor "${cur}" is a symlink/junction`);
      }
      assertRealPathMatches(cur, realpathSync(cur), "ancestor");
    }
    cur = dirname(cur);
  }
}

export function validateAllowlistedRoot(root: string): string {
  if (typeof root !== "string" || root.trim().length === 0) {
    throw new Error("allowlisted root is missing");
  }
  const trimmed = root.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error("allowlisted root must be an absolute path");
  }
  const segments = trimmed.split(/[/\\]/);
  if (segments.includes("..") || segments.includes(".")) {
    throw new Error("allowlisted root contains relative traversal");
  }
  const normalized = normalize(trimmed);
  if (normalized.includes("..")) {
    throw new Error("allowlisted root contains relative traversal");
  }
  if (!existsSync(normalized)) {
    throw new Error(`allowlisted root "${normalized}" does not exist`);
  }
  const stat = lstatSync(normalized);
  if (stat.isSymbolicLink()) {
    throw new Error(`allowlisted root "${normalized}" cannot be a symlink/junction`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`allowlisted root "${normalized}" must be a directory`);
  }
  assertRealPathMatches(normalized, realpathSync(normalized), "allowlisted root");
  assertAncestorsNotSymlinks(dirname(normalized));
  return normalized;
}

export function validateAccountHomeWithRoot(
  home: string,
  allowlistedRoots: readonly string[],
): { validatedHome: string; matchingRoot: string } {
  if (typeof home !== "string" || home.trim().length === 0) {
    throw new Error("account home is missing");
  }
  const trimmed = home.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error("account home must be an absolute allowlisted path");
  }
  const segments = trimmed.split(/[/\\]/);
  if (segments.includes("..") || segments.includes(".")) {
    throw new Error("account home contains relative traversal");
  }
  const normalized = normalize(trimmed);
  if (normalized.includes("..")) {
    throw new Error("account home contains relative traversal");
  }
  const roots = allowlistedRoots.map((r) => normalize(r));
  if (!roots.some((root) => isPathContained(normalized, root))) {
    throw new Error("account home is outside allowlisted roots");
  }
  if (!existsSync(normalized)) {
    throw new Error("account home does not exist");
  }
  const stat = lstatSync(normalized);
  if (stat.isSymbolicLink()) {
    throw new Error("account home cannot be a symlink");
  }
  if (!stat.isDirectory()) {
    throw new Error("account home must be a directory");
  }
  const real = realpathSync(normalized);
  assertRealPathMatches(normalized, real, "account home");

  let matchingRoot: string | undefined;
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const realRoot = realpathSync(root);
    if (isPathContained(normalized, root) && isPathContained(real, realRoot)) {
      matchingRoot = root;
      break;
    }
  }
  if (!matchingRoot) {
    throw new Error("account home is outside allowlisted roots");
  }

  assertAncestorsNotSymlinks(dirname(normalized));
  return { validatedHome: normalized, matchingRoot };
}

/** Create an immutable account-home lease with frozen filesystem identity. */
export function createAccountHomeLease(options: {
  readonly accountId: string;
  readonly home: string;
  readonly allowlistedRoots: readonly string[];
}): AccountHomeLease {
  const accountId = options.accountId?.trim();
  if (!accountId) {
    throw new Error("createAccountHomeLease: accountId must be non-empty");
  }
  const { validatedHome, matchingRoot } = validateAccountHomeWithRoot(
    options.home,
    options.allowlistedRoots,
  );
  const stat = statSync(validatedHome, { bigint: true });
  return Object.freeze({
    accountId,
    home: validatedHome,
    canonicalRoot: matchingRoot,
    leasedAt: Date.now(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    birthtimeMs: Number(stat.birthtimeMs),
    realPath: realpathSync(validatedHome),
  });
}

/** Revalidate a lease at a filesystem boundary; fails closed on any discrepancy. */
export function assertAccountHomeLeaseValid(lease: AccountHomeLease): void {
  const root = lease.home;
  if (!existsSync(root)) {
    throw new Error(`assertAccountHomeLeaseValid: leased home "${root}" does not exist`);
  }
  const lstat = lstatSync(root);
  if (lstat.isSymbolicLink()) {
    throw new Error(
      `assertAccountHomeLeaseValid: leased home "${root}" was replaced with a symlink/junction`,
    );
  }
  if (!lstat.isDirectory()) {
    throw new Error(`assertAccountHomeLeaseValid: leased home "${root}" is not a directory`);
  }
  const real = realpathSync(root);
  assertRealPathMatches(root, real, "assertAccountHomeLeaseValid: leased home");

  if (lease.dev !== undefined || lease.ino !== undefined) {
    const stat = statSync(root, { bigint: true });
    if (lease.dev !== undefined && stat.dev.toString() !== lease.dev) {
      throw new Error(
        `assertAccountHomeLeaseValid: leased home "${root}" device changed from ${lease.dev} to ${stat.dev}`,
      );
    }
    if (lease.ino !== undefined && stat.ino.toString() !== lease.ino) {
      throw new Error(
        `assertAccountHomeLeaseValid: leased home "${root}" File ID/inode changed from ${lease.ino} to ${stat.ino} (replacement detected)`,
      );
    }
    if (lease.birthtimeMs !== undefined) {
      const currentBirth = Number(stat.birthtimeMs);
      if (Math.abs(currentBirth - lease.birthtimeMs) > 10) {
        throw new Error(
          `assertAccountHomeLeaseValid: leased home "${root}" creation timestamp changed (delete/recreate detected)`,
        );
      }
    }
  }

  if (lease.realPath !== undefined) {
    if (process.platform === "win32") {
      if (normalize(real).toLowerCase() !== normalize(lease.realPath).toLowerCase()) {
        throw new Error("assertAccountHomeLeaseValid: realPath mismatch");
      }
    } else if (normalize(real) !== normalize(lease.realPath)) {
      throw new Error("assertAccountHomeLeaseValid: realPath mismatch");
    }
  }

  if (!isPathContained(real, lease.canonicalRoot)) {
    throw new Error(
      `assertAccountHomeLeaseValid: leased home "${root}" escaped canonicalRoot "${lease.canonicalRoot}"`,
    );
  }

  assertAncestorsNotSymlinks(dirname(root));
}

export function createCodexAccountLease(options: {
  readonly accountId: string;
  readonly codexHome: string;
  readonly allowlistedRoots: readonly string[];
}): CodexAccountLease {
  const lease = createAccountHomeLease({
    accountId: options.accountId,
    home: options.codexHome,
    allowlistedRoots: options.allowlistedRoots,
  });
  return Object.freeze({ ...lease, codexHome: lease.home });
}

export function assertCodexAccountLeaseValid(lease: CodexAccountLease): void {
  assertAccountHomeLeaseValid(lease);
}
