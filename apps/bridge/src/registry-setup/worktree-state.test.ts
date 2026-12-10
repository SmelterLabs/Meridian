import { describe, it, vi, expect } from "vitest";
import { makeDeps, gitWithRemoteHead, gitRefExistsMock, baseEntry } from "./tests/test-helpers.js";
import { resolveWorkerBase, inspectSeatCleanliness, type WorkerSetupDeps } from "../registry-setup.js";

/* ------------------------------------------------------------------ */
/*  resolveWorkerBase                                                 */
/* ------------------------------------------------------------------ */
describe("resolveWorkerBase", () => {
  it("uses project mainline field first", async () => {
    const deps = makeDeps({
      git: vi.fn(async () => ({
        stdout: "develop",
        stderr: "",
        exitCode: 0,
      })),
    });
    const result = await resolveWorkerBase("C:\\dev\\proj", deps);
    expect(result).toBe("develop");
  });

  it("falls back to origin/HEAD when mainline is absent", async () => {
    const deps = makeDeps({
      git: gitWithRemoteHead("origin/main", { main: true }),
    });
    const result = await resolveWorkerBase("C:\\dev\\proj", deps);
    expect(result).toBe("main");
  });

  it("falls back to main then master", async () => {
    const deps = makeDeps({
      git: gitRefExistsMock({ master: true }),
    });
    const result = await resolveWorkerBase("C:\\dev\\proj", deps);
    expect(result).toBe("master");
  });

  it("throws git_unavailable when git fails to start", async () => {
    const deps = makeDeps({
      git: vi.fn(async () => {
        throw new Error("ENOENT");
      }),
    });
    await expect(
      resolveWorkerBase("C:\\dev\\proj", deps),
    ).rejects.toThrow();
  });

  it("throws worker_base_unavailable when no base found", async () => {
    const deps = makeDeps({
      git: vi.fn(async () => ({
        stdout: "",
        stderr: "",
        exitCode: 1,
      })),
    });
    await expect(
      resolveWorkerBase("C:\\dev\\proj", deps),
    ).rejects.toThrow("no unambiguous");
  });
});

/* ------------------------------------------------------------------ */
/*  inspectSeatCleanliness                                            */
/* ------------------------------------------------------------------ */
describe("inspectSeatCleanliness", () => {
  it("clean when folder missing", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
    });
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\missing",
      "claude",
      deps,
    );
    expect(result).toEqual({
      dirtyEntries: 0,
      unmergedCommits: 0,
      generated: {
        untrackedSeeded: [],
        dirtyLines: [],
      },
    });
  });

  it("tolerates exactly ?? opencode.json for opencode harness", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        // the only file inspectSeatCleanliness reads is `.seatinclude`
        readFile: vi.fn(async () => "opencode.json\n"),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: "?? opencode.json", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "0", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "opencode",
      deps,
    );
    expect(result.dirtyEntries).toBe(0);
  });

  it("counts modified opencode.json as dirt", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: "M opencode.json", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "0", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "opencode",
      deps,
    );
    expect(result.dirtyEntries).toBe(1);
  });

  it("counts unmerged commits", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") {
          return { stdout: "3", stderr: "", exitCode: 0 };
        }
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          if (args[3] === "main") return { stdout: "abc", stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "claude",
      deps,
    );
    expect(result.unmergedCommits).toBe(3);
  });
});

describe("inspectSeatCleanliness approves the seeded opencode.json on any seat", () => {
  it("a generic seat (no harness) with only ?? opencode.json is clean", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => "opencode.json\n"),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") return { stdout: "?? opencode.json", stderr: "", exitCode: 0 };
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
        if (args[0] === "rev-parse" && args[3]) {
          return args[3] === "main"
            ? { stdout: "abc", stderr: "", exitCode: 0 }
            : { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
    const result = await inspectSeatCleanliness(baseEntry(), "C:\\dev\\seat", "", deps);
    expect(result.dirtyEntries).toBe(0);
  });

  it("any other untracked file still counts as dirt", async () => {
    const deps = makeDeps({
      fs: {
        exists: vi.fn(async () => true),
        readFile: vi.fn(async () => "opencode.json\n"),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") return { stdout: "?? opencode.json\n?? nul", stderr: "", exitCode: 0 };
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
        if (args[0] === "rev-parse" && args[3]) {
          return args[3] === "main"
            ? { stdout: "abc", stderr: "", exitCode: 0 }
            : { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
    const result = await inspectSeatCleanliness(baseEntry(), "C:\\dev\\seat", "", deps);
    expect(result.dirtyEntries).toBe(1);
  });
});

describe("inspectSeatCleanliness derives its exemptions from .seatinclude", () => {
  const REPO_SEATINCLUDE = [
    "# Seat seeding: files copied from the main checkout into every new seat.",
    ".env",
    "opencode.json",
    ".codex/config.toml",
    ".claude/settings.local.json",
    "",
  ].join("\n");

  const SEEDED_PORCELAIN = [
    "?? .env",
    "?? opencode.json",
    "?? .codex/config.toml",
    "?? .claude/settings.local.json",
  ].join("\n");

  /**
   * `seatInclude === null` means the project has no `.seatinclude` at all;
   * every other path the seat inspection touches still exists.
   */
  function cleanlinessDeps(
    porcelain: string,
    seatInclude: string | null,
  ): WorkerSetupDeps {
    return makeDeps({
      fs: {
        exists: vi.fn(async (path: string) =>
          path.endsWith(".seatinclude") ? seatInclude !== null : true,
        ),
        readFile: vi.fn(async (path: string) => {
          if (!path.endsWith(".seatinclude")) return "";
          if (seatInclude === null) throw new Error("ENOENT");
          return seatInclude;
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") return { stdout: porcelain, stderr: "", exitCode: 0 };
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") return { stdout: "origin/main", stderr: "", exitCode: 0 };
        if (args[0] === "rev-parse" && args[3]) {
          return args[3] === "main"
            ? { stdout: "abc", stderr: "", exitCode: 0 }
            : { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
  }

  it("every .seatinclude path is exempt when untracked", async () => {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      cleanlinessDeps(SEEDED_PORCELAIN, REPO_SEATINCLUDE),
    );
    expect(result.dirtyEntries).toBe(0);
  });

  it("exempting the seeded set does not blunt real-dirt detection", async () => {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      cleanlinessDeps(`${SEEDED_PORCELAIN}\n?? src/scratch.ts`, REPO_SEATINCLUDE),
    );
    expect(result.dirtyEntries).toBe(1);
  });

  it("a tracked modification of a seeded path still counts", async () => {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      cleanlinessDeps(" M opencode.json", REPO_SEATINCLUDE),
    );
    expect(result.dirtyEntries).toBe(1);
  });

  it("a .seatinclude without opencode.json makes ?? opencode.json dirt", async () => {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      // Sole porcelain line is the one the old rule hard-coded as exempt; a
      // `.seatinclude` that seeds only `.env` must now call it dirt.
      cleanlinessDeps("?? opencode.json", ".env\n"),
    );
    expect(result.dirtyEntries).toBe(1);
  });

  it("a missing .seatinclude exempts nothing", async () => {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      cleanlinessDeps(SEEDED_PORCELAIN, null),
    );
    expect(result.dirtyEntries).toBe(4);
  });
});

/* ------------------------------------------------------------------ */
/*  inspectSeatCleanliness enumerates untracked files individually     */
/* ------------------------------------------------------------------ */
describe("inspectSeatCleanliness enumerates every untracked file", () => {
  const REPO_SEATINCLUDE = [
    "# Seat seeding: files copied from the main checkout into every new seat.",
    ".env",
    "opencode.json",
    ".codex/config.toml",
    ".claude/settings.local.json",
    "",
  ].join("\n");

  /** A seat's worktree as git would see it, not as porcelain prints it. */
  interface FakeWorktree {
    /** Files git already tracks; only whether a directory holds one matters. */
    tracked: string[];
    /** Files present on disk that git does not track. */
    untracked: string[];
    /** Tracked files with an unstaged modification. */
    modified?: string[];
  }

  /**
   * Derives porcelain from the worktree the way git does, including the one
   * behaviour this card turns on: plain `--porcelain` collapses a directory
   * holding no tracked file into a single `?? dir/` line, while
   * `--untracked-files=all` prints each file inside it. Verified against a
   * scratch repo:
   *
   *   $ git status --porcelain      $ git status --porcelain -uall
   *    M zzz.txt                     M zzz.txt
   *   ?? .codex/                    ?? .codex/config.toml
   *   ?? .env                       ?? .codex/other.toml
   *   ?? opencode.json              ?? .env
   *                                 ?? opencode.json
   *
   * Feeding the stub files rather than lines is the point: a test handed
   * already-expanded porcelain passes no matter which flag production sends.
   */
  function porcelainFor(worktree: FakeWorktree, args: string[]): string {
    const listAll =
      args.includes("--untracked-files=all") || args.includes("-uall");
    const trackedDirs = new Set<string>();
    for (const file of worktree.tracked) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        trackedDirs.add(parts.slice(0, i).join("/"));
      }
    }

    const untracked = new Set<string>();
    for (const file of worktree.untracked) {
      let entry = file;
      if (!listAll) {
        // git names the shallowest ancestor directory that holds no tracked
        // file, and names it only once however many files sit under it.
        const parts = file.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          const dir = parts.slice(0, i).join("/");
          if (!trackedDirs.has(dir)) {
            entry = `${dir}/`;
            break;
          }
        }
      }
      untracked.add(entry);
    }

    // git prints changed tracked entries first, then untracked paths sorted.
    return [
      ...(worktree.modified ?? []).map((file) => ` M ${file}`),
      ...[...untracked].sort().map((entry) => `?? ${entry}`),
    ].join("\n");
  }

  function seatDeps(
    worktree: FakeWorktree,
    seatInclude: string | null,
  ): WorkerSetupDeps {
    return makeDeps({
      fs: {
        exists: vi.fn(async (path: string) =>
          path.endsWith(".seatinclude") ? seatInclude !== null : true,
        ),
        readFile: vi.fn(async (path: string) => {
          if (!path.endsWith(".seatinclude")) return "";
          if (seatInclude === null) throw new Error("ENOENT");
          return seatInclude;
        }),
        writeFile: vi.fn(async () => {}),
        unlink: vi.fn(async () => {}),
      },
      git: vi.fn(async (args: string[]) => {
        if (args[0] === "status") {
          return { stdout: porcelainFor(worktree, args), stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-list") return { stdout: "0", stderr: "", exitCode: 0 };
        if (args[0] === "symbolic-ref") {
          return { stdout: "origin/main", stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[3]) {
          return args[3] === "main"
            ? { stdout: "abc", stderr: "", exitCode: 0 }
            : { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "abc", stderr: "", exitCode: 0 };
      }),
    });
  }

  /**
   * A freshly seeded seat: `.claude/` holds a tracked file so git names
   * `.claude/settings.local.json` outright, `.codex/` holds none so plain
   * porcelain collapses it to `?? .codex/`.
   */
  const SEEDED_SEAT: FakeWorktree = {
    tracked: [".claude/settings.json", "src/index.ts"],
    untracked: [
      ".env",
      "opencode.json",
      ".codex/config.toml",
      ".claude/settings.local.json",
    ],
  };

  async function dirtOf(
    worktree: FakeWorktree,
    seatInclude: string | null = REPO_SEATINCLUDE,
  ): Promise<number> {
    const result = await inspectSeatCleanliness(
      baseEntry(),
      "C:\\dev\\seat",
      "",
      seatDeps(worktree, seatInclude),
    );
    return result.dirtyEntries;
  }

  it("the stub collapses untracked directories exactly as git does", () => {
    const worktree: FakeWorktree = {
      ...SEEDED_SEAT,
      untracked: [...SEEDED_SEAT.untracked, ".codex/other.toml"],
    };
    expect(porcelainFor(worktree, ["status", "--porcelain"]).split("\n")).toEqual([
      "?? .claude/settings.local.json",
      "?? .codex/",
      "?? .env",
      "?? opencode.json",
    ]);
    expect(
      porcelainFor(worktree, ["status", "--porcelain", "--untracked-files=all"])
        .split("\n"),
    ).toEqual([
      "?? .claude/settings.local.json",
      "?? .codex/config.toml",
      "?? .codex/other.toml",
      "?? .env",
      "?? opencode.json",
    ]);
  });

  it("a seat holding only seeded files is clean, nested ones included", async () => {
    // Fails on plain `--porcelain`: the seeded `.codex/config.toml` arrives as
    // `?? .codex/`, matches no `.seatinclude` entry, and scores dirt 1.
    expect(await dirtOf(SEEDED_SEAT)).toBe(0);
  });

  it("an unseeded sibling of a seeded file still counts", async () => {
    // `.codex/other.toml` is nobody's generated output. Exempting the `.codex/`
    // prefix instead of the exact seeded path would have hidden it.
    expect(
      await dirtOf({
        ...SEEDED_SEAT,
        untracked: [...SEEDED_SEAT.untracked, ".codex/other.toml"],
      }),
    ).toBe(1);
  });

  it("a tracked modification of a seeded path still counts", async () => {
    expect(
      await dirtOf({
        tracked: ["opencode.json"],
        untracked: [],
        modified: ["opencode.json"],
      }),
    ).toBe(1);
  });

  it("real work alongside the seeded set is still exactly one entry", async () => {
    expect(
      await dirtOf({
        ...SEEDED_SEAT,
        untracked: [...SEEDED_SEAT.untracked, "src/scratch.ts"],
      }),
    ).toBe(1);
  });

  it("a missing .seatinclude exempts nothing, nested files included", async () => {
    expect(await dirtOf(SEEDED_SEAT, null)).toBe(4);
  });
});
