import { type ProjectEntry } from "../../registry-writer.js";
import { type WorkerSetupDeps } from "../../registry-setup.js";
import { vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */
export const SEED_JSON = '{"schema":"https://opencode.ai/config.json"}';

export function baseEntry(overrides?: Partial<ProjectEntry>): ProjectEntry {
  return {
    name: "Test Project",
    folder: "C:\\dev\\test-project",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-01-01T00:00:00Z",
    layout: "sibling",
    workers: [],
    next_worker_number: {},
    seat_eligibility: [],
    ...overrides,
  };
}

export function makeDeps(overrides?: Partial<WorkerSetupDeps>): WorkerSetupDeps {
  return {
    git: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    spawn: vi.fn(() => ({
      pid: 42,
      kill: vi.fn(),
      on: vi.fn(),
      stdout: null,
      stderr: null,
    })),
    fs: {
      exists: vi.fn(async () => false),
      readFile: vi.fn(async () => '{"schema":"https://opencode.ai/config.json"}'),
      writeFile: vi.fn(async () => {}),
      unlink: vi.fn(async () => {}),
    },
    now: vi.fn(() => Date.now()),
    activity: {
      ensureIdle: vi.fn(async () => {}),
    },
    platform: "win32",
    ...overrides,
  };
}

export function gitRefExistsMock(refs: Record<string, boolean>) {
  return vi.fn(async (args: string[]) => {
    if (args[0] === "symbolic-ref") {
      return { stdout: "", stderr: "", exitCode: 1 };
    }
    if (args[0] === "rev-parse" && args[3]) {
      const ref = args[3];
      if (refs[ref]) return { stdout: "abc123", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 1 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}

export function gitWithRemoteHead(head: string, refs: Record<string, boolean> = {}) {
  return vi.fn(async (args: string[]) => {
    if (args[0] === "symbolic-ref") {
      return { stdout: head, stderr: "", exitCode: 0 };
    }
    if (args[0] === "rev-parse" && args[3]) {
      const ref = args[3];
      if (refs[ref]) return { stdout: "abc123", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 1 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}

export async function makeDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "registry-setup-test-"));
}

export function makeRegistryEntry(
  overrides?: Partial<ProjectEntry>,
): ProjectEntry {
  return {
    key: "test-project",
    name: "Test Project",
    folder: "C:\\dev\\test-project",
    created_at: "2026-01-01T00:00:00Z",
    last_active_at: "2026-01-01T00:00:00Z",
    layout: "sibling",
    workers: [],
    next_worker_number: {},
    seat_eligibility: [],
    ...overrides,
  };
}
