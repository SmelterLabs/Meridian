import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";


vi.mock("../transport/profiles", () => ({
  getProfiles: vi.fn(async () => ({ profiles: [] })),
}));

let stateCursor = 0;
let states: unknown[] = [];
let effectCursor = 0;
let effectDeps: unknown[][] = [];
let refCursor = 0;
let refs: unknown[] = [];

vi.mock("react", async (importOriginal) => {
  const original = await importOriginal<typeof import("react")>();
  return {
    ...original,
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      const index = effectCursor++;
      const prevDeps = effectDeps[index];
      const changed =
        !prevDeps ||
        !deps ||
        deps.length !== prevDeps.length ||
        deps.some((d, i) => !Object.is(d, prevDeps[i]));
      if (changed) {
        effectDeps[index] = deps ? [...deps] : [];
        effect();
      }
    },
    useState: (initial: unknown) => {
      const index = stateCursor++;
      if (states.length <= index) {
        states[index] =
          typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const setState = (next: unknown) => {
        states[index] =
          typeof next === "function"
            ? (next as (previous: unknown) => unknown)(states[index])
            : next;
      };
      return [states[index], setState];
    },
    useRef: (initial: unknown) => {
      const index = refCursor++;
      if (refs.length <= index) refs[index] = { current: initial };
      return refs[index];
    },
  };
});

import {
  boundedSetupTail,
  harnessChoiceLabel,
  harnessChoices,
  parseWorkerServiceFailure,
  workerPreviewFromRegistry,
  WorkerRosterDialog,
} from "./WorkerRosterDialog";
import { CHAT_HARNESSES, CHAT_HARNESS_IDS } from "../settings/harnessTypes";
import { HttpTransportError } from "../transport/types";
import {
  publishSeatRoster,
  resetSeatRosterForTesting,
} from "./seatPresentation";
import { readSeatAccountId } from "./accountChoice";
import { ProviderModelPicker } from "../models/ProviderModelPicker";
import {
  opencodeStaticOptions,
  resolveOpencodeSeedProfile,
} from "./WorkerRosterDialog";

function resetHooks() {
  stateCursor = 0;
  states = [];
  effectCursor = 0;
  effectDeps = [];
  refCursor = 0;
  refs = [];
}

function walk(node: ReactNode, visit: (node: any) => void) {
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (!node || typeof node !== "object") return;
  visit(node);
  const children = (node as any).props?.children;
  if (Array.isArray(children)) children.forEach((child) => walk(child, visit));
  else walk(children, visit);
}

function findNode(tree: ReactNode, predicate: (node: any) => boolean) {
  let found: any;
  walk(tree, (node) => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

function textContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (!node || typeof node !== "object") return "";
  const children = (node as any).props?.children;
  if (Array.isArray(children)) return children.map(textContent).join("");
  return textContent(children);
}

function byTestId(tree: ReactNode, id: string) {
  return findNode(tree, (node: any) => node.props?.["data-testid"] === id);
}

const noopEvent = { stopPropagation() {}, preventDefault() {} };

/**
 * Retirement is no longer a bare row button — it lives behind the row's labeled
 * overflow menu. Open the menu, pick the item, re-render, and hand back the
 * tree the caller would have had from the old inline click.
 */
function openRosterRetire(render: () => ReactNode, seatId: string): ReactNode {
  const menuId = `mc-roster-actions-${seatId}`;
  let tree = render();
  const trigger = byTestId(tree, `${menuId}-trigger`);
  expect(trigger).toBeTruthy();
  expect(trigger.props["aria-haspopup"]).toBe("menu");
  trigger.props.onClick(noopEvent);

  stateCursor = 0;
  tree = render();
  const retire = byTestId(tree, `${menuId}-retire`);
  expect(retire).toBeTruthy();
  retire.props.onClick(noopEvent);

  stateCursor = 0;
  return render();
}

const project = {
  key: "nova",
  name: "Nova",
  folder: "D:\\work\\Nova",
  layout: "sibling",
  createdAt: "",
  lastActiveAt: "",
  next_worker_number: { claude: 2 },
  workers: [
    {
      id: "nova-claude",
      harness: "claude",
      folder: "D:\\work\\Nova-claude",
      label: "Nova Claude",
    },
  ],
} as any;

// One worker profile per harness except OpenCode, which has the two-model shape
// the picker has to handle (Qwen on llama.cpp plus a hosted model). OpenCode is
// on standby for dispatch and must still be pickable by hand.
const PROFILES = [
  { id: "grok", label: "Grok 4.7", harness: "grok", model: "grok-4.7" },
  {
    id: "claude",
    label: "Claude Opus 5",
    harness: "claude",
    model: "opus[1m]",
  },
  {
    id: "opencode",
    label: "Local Qwen 3.8",
    harness: "opencode",
    model: "llama.cpp/qwen3.8-27b",
    standby: true,
  },
  {
    id: "opencode-muse",
    label: "Muse Spark",
    harness: "opencode",
    model: "opencode/muse-spark-1.3-contributor-free",
    standby: true,
  },
];

function findButton(tree: ReactNode, text: string) {
  return findNode(
    tree,
    (node) => node.type === "button" && textContent(node) === text,
  );
}

function findSelect(tree: ReactNode, name: string) {
  return findNode(
    tree,
    (node) => node.type === "select" && node.props?.name === name,
  );
}

function optionsOf(select: any): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [];
  walk(select, (node) => {
    if (node.type === "option") {
      options.push({ value: node.props.value, label: textContent(node) });
    }
  });
  return options;
}

const ACCOUNTS = [
  { id: "codex_personal", label: "Codex Personal", provider: "codex" },
  { id: "codex_work_1", label: "Codex Work 1", provider: "codex" },
  { id: "claude_personal", label: "Claude Personal", provider: "claude" },
  { id: "claude_personal_2", label: "Claude Personal 2", provider: "claude" },
  { id: "claude_work", label: "Claude Work", provider: "claude" },
];

function rerender(
  services: unknown,
  onClose: () => void = vi.fn(),
  accounts?: typeof ACCOUNTS,
  projectOverride: unknown = project,
) {
  stateCursor = 0;
  return WorkerRosterDialog({ project: projectOverride, onClose, services, accounts } as any);
}

/** First render plus the microtasks the profile load needs before the picker
 *  has anything to offer. */
async function renderLoaded(services: unknown, accounts?: typeof ACCOUNTS, projectOverride: unknown = project) {
  WorkerRosterDialog({ project: projectOverride, onClose: vi.fn(), services, accounts } as any);
  await Promise.resolve();
  await Promise.resolve();
  return rerender(services, undefined, accounts, projectOverride);
}

function pickerServices(
  call: (command: string, args: Record<string, unknown>) => unknown,
) {
  return {
    call: vi.fn(call),
    reloadBridge: vi.fn(),
    refreshProjects: vi.fn(),
    openWorker: vi.fn(),
    workerRemoved: vi.fn(),
    accountChanged: vi.fn() as ReturnType<typeof vi.fn>,
    listProfiles: vi.fn(async () => ({ profiles: PROFILES })),
  };
}

describe("WorkerRosterDialog", () => {
  beforeEach(() => {
    resetHooks();
    resetSeatRosterForTesting();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("no network in WorkerRosterDialog tests");
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the backend-derived next label, folder, and branch before confirmation", () => {
    const tree = WorkerRosterDialog({ project, onClose: vi.fn() });
    const copy = textContent(tree);

    expect(copy).toContain("Worker 2");
    expect(copy).toContain("D:\\work\\Nova-w2");
    expect(copy).toContain("slot/w2");
    expect(copy).not.toContain("C:\\dev\\Atlas");
    expect(
      findNode(
        tree,
        (node) => node.type === "button" && textContent(node) === "Add worker",
      ),
    ).toBeTruthy();
  });

  it("offers optional maintained model choices without rewriting their ids", () => {
    const tree = WorkerRosterDialog({ project, onClose: vi.fn() });
    expect(
      findNode(
        tree,
        (node) => node.type === "select" && node.props?.name === "worker-model",
      ),
    ).toBeUndefined();
    expect(textContent(tree)).toContain("Worker 2");
  });

  it("merges the verified Z.AI choices with OpenCode profiles and uses the first profile as the seed fallback", () => {
    const options = opencodeStaticOptions([PROFILES[2]]);
    expect(options.map((option) => option.id)).toEqual([
      "llama.cpp/qwen3.8-27b",
      "zai/glm-5.3",
      "zai/glm-5.3-flash",
    ]);
    expect(options.find((option) => option.id === "zai/glm-5.3")).toMatchObject({
      label: "GLM 5.3",
      group: "zai-coding-plan",
    });
    expect(resolveOpencodeSeedProfile([PROFILES[2]], "zai/glm-5.3")).toBe(PROFILES[2]);
  });

  it("refuses to add until a harness is picked — no default, and the click is inert", async () => {
    const services = pickerServices((command) => {
      throw new Error(`unexpected ${command}`);
    });
    let tree = await renderLoaded(services);

    // Distinct harnesses of the worker profiles, in the order /profiles listed
    // them, with nothing preselected.
    expect(optionsOf(findSelect(tree, "add-harness"))).toEqual([
      { value: "", label: "Select harness" },
      { value: "grok", label: "Grok" },
      { value: "claude", label: "Claude" },
      { value: "opencode", label: "Opencode" },
    ]);
    expect(findSelect(tree, "add-harness").props.value).toBe("");
    expect(findButton(tree, "Add worker").props.disabled).toBe(true);

    await findButton(tree, "Add worker").props.onClick();
    expect(services.call).not.toHaveBeenCalled();

    // A harness with exactly one profile needs no second pick.
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    expect(findSelect(tree, "add-account")).toBeUndefined();
    expect(findButton(tree, "Add worker").props.disabled).toBe(false);
    expect(textContent(tree)).toContain("Worker 2 · Grok");
    expect(textContent(tree)).not.toContain("Model");
  });




  it("blocks Add if a free model disappears or becomes paid during the dialog", async () => {
    const services = pickerServices((command) => {
      throw new Error(`unexpected ${command}`);
    });
    const modelId = "opencode/muse-spark-1.3-contributor-free";
    const provider = (free: boolean, paid: boolean) => ({
      id: "opencode", label: "OpenCode Zen", status: "live", fetchedAt: "2026-09-25T12:00:00Z",
      free: free ? [{ id: modelId, label: "Muse Spark" }] : [],
      paid: paid ? [{ id: modelId, label: "Muse Spark" }] : [],
    });
    let current = { fetchedAt: "2026-09-25T12:00:00Z", providers: [provider(true, false)] };
    const draw = () => {
      stateCursor = 0;
      return WorkerRosterDialog({ project, onClose: vi.fn(), services, catalog: current } as any);
    };
    draw();
    await Promise.resolve();
    await Promise.resolve();
    let tree = draw();
    findSelect(tree, "add-harness").props.onChange({ target: { value: "opencode" } });
    tree = draw();
    findNode(tree, (node) => node.type === ProviderModelPicker).props.onChange(modelId);
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(false);

    current = { ...current, providers: [provider(false, false)] };
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(true);
    expect(textContent(tree)).toContain("no longer listed");
    await findButton(tree, "Add worker").props.onClick();
    expect(services.call).not.toHaveBeenCalled();

    current = { ...current, providers: [provider(false, true)] };
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(true);
    expect(textContent(tree)).toContain("became paid");
    // A saved free suffix picked during a stale response must not silently
    // become paid when the provider recovers.
    current = { ...current, providers: [{ ...provider(false, false), status: "stale" }] };
    tree = draw();
    findNode(tree, (node) => node.type === ProviderModelPicker).props.onChange(modelId);
    current = { ...current, providers: [provider(false, true)] };
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(true);
    findNode(tree, (node) => node.type === ProviderModelPicker).props.onChange(modelId);
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(false);
  });

  it("sends the selected Z.AI model id unchanged while catalog fallback seeds the OpenCode profile", async () => {
    const worker = {
      id: "nova-w2",
      folder: "D:\\work\\Nova-w2",
      label: "Worker 2",
      number: 2,
    };
    const seen: Array<{ command: string; args: Record<string, unknown> }> = [];
    const services = pickerServices(async (command, args) => {
      seen.push({ command, args });
      if (command === "add_worker") {
        return {
          worker,
          folder: worker.folder,
          branch: "slot/w2",
          adopted: false,
          setup: { status: "succeeded", completed: ["worktree"] },
        };
      }
      if (command === "prepare_worker") return { ok: true };
      if (command === "list_workers") return { workers: [project.workers[0], worker] };
      throw new Error(`unexpected ${command}`);
    });
    const draw = () => {
      stateCursor = 0;
      return WorkerRosterDialog({
        project,
        onClose: vi.fn(),
        services,
        catalog: null,
      } as any);
    };

    draw();
    await Promise.resolve();
    await Promise.resolve();
    let tree = draw();
    findSelect(tree, "add-harness").props.onChange({ target: { value: "opencode" } });
    tree = draw();
    const picker = findNode(tree, (node) => node.type === ProviderModelPicker);
    expect(picker.props.staticOptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "zai/glm-5.3", group: "zai-coding-plan" }),
      ]),
    );
    picker.props.onChange("zai/glm-5.3");
    tree = draw();
    expect(findButton(tree, "Add worker").props.disabled).toBe(false);

    await findButton(tree, "Add worker").props.onClick();

    expect(seen.find((call) => call.command === "add_worker")?.args).toMatchObject({
      harness: "opencode",
      model: "zai/glm-5.3",
    });
    expect(seen.find((call) => call.command === "prepare_worker")?.args).toMatchObject({
      profileId: "opencode",
    });
    expect(services.openWorker).toHaveBeenCalledWith(
      expect.objectContaining({ harness: "opencode", model: "zai/glm-5.3" }),
    );
  });

  it("adds, seeds, and opens in one click with the picked profile on every body", async () => {
    const order: string[] = [];
    const worker = {
      id: "nova-w2",
      folder: "D:\\work\\Nova-w2",
      label: "Worker 2",
      number: 2,
    };
    const services = pickerServices(async (command, args) => {
      if (command === "add_worker") {
        order.push("add");
        expect(args).toEqual({
          operationId: expect.any(String),
          projectFolder: project.folder,
          harness: "grok",
          model: "grok-4.7",
        });
        return {
          worker,
          workers: [project.workers[0], worker],
          folder: worker.folder,
          branch: "slot/w2",
          adopted: false,
          setup: { status: "succeeded", completed: ["worktree"] },
        };
      }
      if (command === "prepare_worker") {
        order.push("prepare");
        expect(args).toEqual({
          projectFolder: project.folder,
          seatId: "nova-w2",
          profileId: "grok",
        });
        return { ok: true, report: { copied: [".env"] } };
      }
      if (command === "list_workers") {
        order.push("list");
        return { workers: [project.workers[0], worker] };
      }
      throw new Error(`unexpected ${command}`);
    });
    services.reloadBridge = vi.fn(async () => {
      order.push("reload");
    });
    services.refreshProjects = vi.fn(async () => {
      order.push("refresh");
    });
    services.openWorker = vi.fn(() => {
      order.push("open");
    });

    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    await findButton(tree, "Add worker").props.onClick();

    expect(order).toEqual(["add", "prepare", "reload", "list", "refresh", "open"]);
    expect(services.openWorker).toHaveBeenCalledWith({
      ...worker,
      lastProfileId: "grok",
      harness: "grok",
      model: "grok-4.7",
    });
    tree = rerender(services);
    expect(textContent(tree)).toContain("Added Worker 2 · Grok");
  });

  it("keeps the setup indicator active while the worker profile is still preparing", async () => {
    let finishPreparation!: () => void;
    const worker = { id: "nova-w2", folder: "D:\\work\\Nova-w2", label: "Worker 2", number: 2 };
    const services = pickerServices((command) => {
      if (command === "add_worker") return {
        worker, folder: worker.folder, branch: "slot/w2", adopted: false,
        setup: { status: "succeeded", completed: ["worktree"] },
      };
      if (command === "prepare_worker") return new Promise((resolve) => {
        finishPreparation = () => resolve({ ok: true });
      });
      if (command === "list_workers") return { workers: [project.workers[0], worker] };
      throw new Error(`unexpected ${command}`);
    });
    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    const pending = findButton(tree, "Add worker").props.onClick();
    await Promise.resolve(); // add_worker has returned; prepare_worker is still pending
    tree = rerender(services);
    expect(findNode(tree, (node) => node.props?.className === "mc-worker-setup-mark")).toBeTruthy();
    expect(textContent(tree)).toContain("Preparing profile and opening worker tile");
    finishPreparation();
    await pending;
    tree = rerender(services);
    expect(findNode(tree, (node) => node.props?.className === "mc-worker-setup-mark")).toBeUndefined();
    expect(textContent(tree)).toContain("Setup: succeeded");
  });

  it("offers an Account (never a Model) for claude, remembers it by seat folder, and adds on the harness default profile", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const worker = { id: "nova-w2", folder: "D:\\work\\Nova-w2", label: "Worker 2", number: 2 };
    const seen: Array<{ command: string; args: Record<string, unknown> }> = [];
    const services = pickerServices(async (command, args) => {
      seen.push({ command, args: args as Record<string, unknown> });
      if (command === "add_worker") {
        return {
          worker,
          workers: [project.workers[0], worker],
          folder: worker.folder,
          branch: "slot/w2",
          adopted: false,
          setup: { status: "succeeded", completed: ["worktree"] },
        };
      }
      if (command === "prepare_worker") return { ok: true, report: {} };
      if (command === "list_workers") return { workers: [project.workers[0], worker] };
      throw new Error(`unexpected ${command}`);
    });
    let tree = await renderLoaded(services, ACCOUNTS);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "claude" } });
    tree = rerender(services, undefined, ACCOUNTS);
    const account = findSelect(tree, "add-account");
    expect(account).toBeTruthy();
    expect(account.props.value).toBe("claude_personal");
    expect(optionsOf(account).map((o) => o.label)).toEqual(["Claude Personal", "Claude Personal 2", "Claude Work"]);
    expect(textContent(tree)).toContain("Account");
    expect(textContent(tree)).not.toContain("Model");
    expect(textContent(tree)).toContain("Worker 2 · Claude · Claude Personal");

    account.props.onChange({ target: { value: "claude_work" } });
    tree = rerender(services, undefined, ACCOUNTS);
    expect(findSelect(tree, "add-account").props.value).toBe("claude_work");
    await findButton(tree, "Add worker").props.onClick();

    // The harness default profile (id === harness) supplies the model.
    expect(seen.find((c) => c.command === "add_worker")?.args).toMatchObject({ harness: "claude", model: "opus[1m]" });
    expect(seen.find((c) => c.command === "prepare_worker")?.args).toMatchObject({ profileId: "claude" });
    expect(readSeatAccountId("D:\\work\\Nova-w2")).toBe("claude_work");
    expect(services.openWorker).toHaveBeenCalled();
    tree = rerender(services, undefined, ACCOUNTS);
    expect(textContent(tree)).toContain("Added Worker 2 · Claude · Claude Work");
  });

  it("a roster row on claude gets an Account select whose change is remembered and announced; opencode gets none", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    const ocSeat = {
      id: "nova-oc",
      folder: "D:\\work\\Nova-oc",
      label: "Worker 2",
      number: 2,
      harness: "opencode",
      model: "llama.cpp/qwen3.8-27b",
      lastProfileId: "opencode",
    };
    const services = pickerServices(async () => ({ workers: [project.workers[0], ocSeat] }));
    services.accountChanged = vi.fn();
    const rowProject = { ...project, workers: [project.workers[0], ocSeat] };
    let tree = await renderLoaded(services, ACCOUNTS, rowProject);
    expect(findSelect(tree, "seat-account-nova-oc")).toBeUndefined();
    const row = findSelect(tree, "seat-account-nova-claude");
    expect(row).toBeTruthy();
    expect(row.props.value).toBe("claude_personal");
    expect(findNode(tree, (node) => node.type === "button" && textContent(node) === "Set profile")).toBeUndefined();
    expect(textContent(tree)).not.toContain("Profile");

    row.props.onChange({ target: { value: "claude_work" } });
    expect(readSeatAccountId("D:\\work\\Nova-claude")).toBe("claude_work");
    expect(services.accountChanged).toHaveBeenCalledWith(expect.objectContaining({ id: "nova-claude" }), "claude_work");
    tree = rerender(services, undefined, ACCOUNTS, rowProject);
    expect(findSelect(tree, "seat-account-nova-claude").props.value).toBe("claude_work");

    // A value the store does not offer is ignored.
    services.accountChanged.mockClear();
    row.props.onChange({ target: { value: "codex_personal" } });
    expect(services.accountChanged).not.toHaveBeenCalled();
  });

  it("keeps the row and stays shut when seeding the new seat fails", async () => {
    const worker = {
      id: "nova-w2",
      folder: "D:\\work\\Nova-w2",
      label: "Worker 2",
      number: 2,
    };
    const services = pickerServices(async (command) => {
      if (command === "add_worker") {
        return {
          worker,
          workers: [project.workers[0], worker],
          folder: worker.folder,
          branch: "slot/w2",
          adopted: false,
          setup: { status: "succeeded", completed: ["worktree"] },
        };
      }
      if (command === "prepare_worker") {
        throw new Error(
          JSON.stringify({
            ok: false,
            error: {
              code: "seat_seed_failed",
              message: "llama.cpp is not reachable at http://127.0.0.1:8080",
            },
          }),
        );
      }
      if (command === "list_workers") {
        return { workers: [project.workers[0], worker] };
      }
      throw new Error(`unexpected ${command}`);
    });

    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    await findButton(tree, "Add worker").props.onClick();

    tree = rerender(services);
    expect(
      textContent(findNode(tree, (node) => node.props?.role === "alert")),
    ).toContain("llama.cpp is not reachable");
    expect(services.openWorker).not.toHaveBeenCalled();
    // The seat exists; it just has no profile yet, so the roster still shows it.
    expect(
      textContent(findNode(tree, (node) => node.props?.["aria-label"] === "Current workers")),
    ).toContain("Worker 2");
  });


  it("does not open or claim success when Phone Bridge reload fails", async () => {
    const services = pickerServices(async (command, args) => {
      if (command === "add_worker") {
        expect(args.operationId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        return {
          worker: {
            id: "nova-w2",
            folder: "D:\\work\\Nova-w2",
            label: "Worker 2",
          },
          workers: [],
          folder: "D:\\work\\Nova-w2",
          branch: "slot/w2",
          adopted: false,
          setup: {
            status: "succeeded",
            completed: ["worktree", "dependencies"],
            stdoutTail: "",
            stderrTail: "",
          },
        };
      }
      if (command === "prepare_worker") return { ok: true };
      return { workers: [] };
    });
    services.reloadBridge = vi.fn(async () => {
      throw new Error("Phone Bridge reload failed (503)");
    });

    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    const add = findButton(tree, "Add worker");
    expect(typeof add.props.onClick).toBe("function");
    await add.props.onClick();

    tree = rerender(services);
    const alert = findNode(tree, (node) => node.props?.role === "alert");
    expect(textContent(alert)).toMatch(/Phone Bridge reload failed \(503\)/);
    expect(services.openWorker).not.toHaveBeenCalled();
    expect(services.call).toHaveBeenCalledWith("list_workers", {
      projectFolder: project.folder,
    });
    expect(services.refreshProjects).toHaveBeenCalledOnce();
  });

  it("previews the LOWEST free number and ignores next_worker_number (a retired seat's number is recycled)", () => {
    const seat = (number: number) => ({
      id: `nova-w${number}`,
      harness: "w",
      folder: `D:\\work\\Nova-w${number}`,
      label: `Worker ${number}`,
      number,
    });
    // Zero seats with a high-water counter of 12 (Meridian after the fleet
    // reset) — the preview used to say Worker 12; the Bridge allocates 1.
    expect(
      workerPreviewFromRegistry({ ...project, next_worker_number: 12, workers: [] }),
    ).toMatchObject({ id: "nova-w1", label: "Worker 1", branch: "slot/w1", folder: "D:\\work\\Nova-w1" });
    // Gap fill: 1, 3, 4 taken → 2.
    expect(
      workerPreviewFromRegistry({
        ...project,
        next_worker_number: 5,
        workers: [seat(1), seat(3), seat(4)],
      }),
    ).toMatchObject({ id: "nova-w2", label: "Worker 2", branch: "slot/w2" });
    // No gap: 1, 2 taken → 3 (the counter is irrelevant either way).
    expect(
      workerPreviewFromRegistry({ ...project, next_worker_number: 1, workers: [seat(1), seat(2)] }),
    ).toMatchObject({ id: "nova-w3", label: "Worker 3", branch: "slot/w3" });
    // A row holding the derived id without a number still blocks that number.
    expect(
      workerPreviewFromRegistry({
        ...project,
        next_worker_number: 1,
        workers: [{ id: "nova-w1", harness: "w", folder: "D:\\work\\Nova-w1", label: "Worker 1" }],
      }),
    ).toMatchObject({ id: "nova-w2", label: "Worker 2" });
  });

  it("keeps structured setup failures visible with bounded output tails", () => {
    const setup = {
      status: "failed",
      completed: ["worktree"],
      failed: "dependencies",
      stdoutTail: "x".repeat(5_000),
      stderrTail: "secret-free diagnostic",
    };
    const failure = parseWorkerServiceFailure(
      new Error(
        JSON.stringify({
          ok: false,
          error: {
            code: "setup_failed",
            message: "Dependency setup failed",
            folder: "D:\\work\\Nova-claude2",
            setup,
          },
        }),
      ),
    );

    expect(failure).toMatchObject({
      code: "setup_failed",
      message: "Dependency setup failed",
      folder: "D:\\work\\Nova-claude2",
      setup,
    });
    expect(boundedSetupTail(failure.setup?.stdoutTail)).toHaveLength(4_001);
    expect(boundedSetupTail(failure.setup?.stdoutTail)).toMatch(/^…x+$/);
  });

  // The HTTP transport's message is the Bridge's SENTENCE, not JSON — the
  // envelope rides on HttpTransportError.body. The parser must recover
  // code/message/branch from there so the keep-folder escape hatch can render.
  it("recovers the refusal envelope from an HttpTransportError's body, not its message", () => {
    const envelope = {
      ok: false,
      error: {
        code: "worker_unmerged_commits",
        message:
          "2 commits on this seat's branch are not yet in main — nothing was deleted",
        branch: "slice/20260920-sampleapp-fix",
      },
    };
    const failure = parseWorkerServiceFailure(
      new HttpTransportError(envelope.error.message, 409, envelope),
    );

    expect(failure).toEqual({
      code: "worker_unmerged_commits",
      message: envelope.error.message,
      branch: "slice/20260920-sampleapp-fix",
    });
  });

  it("shows the Meridian compass while a worker is being added and stops it on failure", async () => {
    let rejectAdd!: (error: Error) => void;
    const services = pickerServices((command) => {
      if (command === "add_worker") return new Promise((_resolve, reject) => { rejectAdd = reject; });
      if (command === "list_workers") return { workers: [] };
      throw new Error(`unexpected ${command}`);
    });
    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    const pending = findButton(tree, "Add worker").props.onClick();
    tree = rerender(services);
    const mark = findNode(tree, (node) => node.type === "img" && node.props.className === "mc-worker-setup-mark");
    expect(mark?.props).toMatchObject({ src: "/meridian-192.png", alt: "" });
    expect(findNode(findButton(tree, "Cancel setup"), (node) => node === mark)).toBe(mark);
    expect(findNode(tree, (node) => node.props?.className === "mc-worker-setup")?.props.role).toBe("status");
    expect(textContent(tree)).toContain("Creating worktree and preparing dependencies");
    rejectAdd(new Error("setup failed"));
    await pending;
    tree = rerender(services);
    expect(findNode(tree, (node) => node.props?.className === "mc-worker-setup-mark")).toBeUndefined();
    expect(textContent(tree)).toContain("Setup: failed");
  });

  it("cancels the exact in-flight add operation", async () => {
    let rejectAdd!: (error: Error) => void;
    let operationId = "";
    const services = pickerServices((command, args) => {
      if (command === "add_worker") {
        operationId = String(args.operationId);
        return new Promise((_resolve, reject) => {
          rejectAdd = reject;
        });
      }
      if (command === "cancel_worker") {
        expect(args).toEqual({ operationId });
        return Promise.resolve({ cancelled: true });
      }
      if (command === "list_workers") return Promise.resolve({ workers: [] });
      throw new Error(`unexpected ${command}`);
    });
    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "grok" } });
    tree = rerender(services);
    const pending = findButton(tree, "Add worker").props.onClick();

    tree = rerender(services);
    const cancel = findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Cancel setup",
    );
    expect(typeof cancel?.props.onClick).toBe("function");
    await cancel.props.onClick();

    rejectAdd(new Error("setup_cancelled"));
    await pending;
    expect(services.call).toHaveBeenCalledWith("cancel_worker", { operationId });
  });

  it("clean-removes a worker: deletes the folder, recycles the number, and reports it", async () => {
    const removed = project.workers[0];
    const services = {
      call: vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === "pty_list_sessions") return [];
        if (command === "remove_worker") {
          // Default clean-remove sends exactly { projectFolder, workerId } — no flag.
          expect(args).toEqual({
            projectFolder: project.folder,
            workerId: removed.id,
          });
          return {
            removed,
            folder: removed.folder,
            folderDeleted: true,
            recycledNumber: 1,
          };
        }
        if (command === "list_workers") return { workers: [] };
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, removed.id);
    expect(textContent(tree)).toContain("its worktree folder is deleted");
    const confirm = findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    );
    await confirm.props.onClick();

    expect(services.workerRemoved).toHaveBeenCalledWith(removed);
    expect(services.refreshProjects).toHaveBeenCalledOnce();
    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    expect(textContent(tree)).toContain(
      `Folder deleted and number 1 recycled: ${removed.folder}`,
    );
  });

  it("shows the clean-check refusal and offers the keep-folder escape hatch", async () => {
    const removed = project.workers[0];
    const calls: Array<Record<string, unknown>> = [];
    const services = {
      call: vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === "pty_list_sessions") return [];
        if (command === "remove_worker") {
          calls.push(args);
          if (!args.keepFolder) {
            throw new Error(
              JSON.stringify({
                ok: false,
                error: {
                  code: "worker_worktree_dirty",
                  message:
                    "2 uncommitted or untracked files in the seat folder — nothing was deleted",
                },
              }),
            );
          }
          return { removed, folder: removed.folder, folderDeleted: false };
        }
        if (command === "list_workers") return { workers: [] };
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, removed.id);
    expect(tree).toBeTruthy();

    // Confirm the default (delete) path — the backend refuses with the dirty count.
    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();

    // The refusal count is shown and the keep-folder button appears.
    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    expect(
      textContent(findNode(tree, (node) => node.props?.role === "alert")),
    ).toContain("2 uncommitted or untracked files");
    const keepFolder = findNode(
      tree,
      (node) =>
        node.type === "button" && textContent(node) === "Remove row, keep folder",
    );
    expect(keepFolder).toBeTruthy();
    await keepFolder.props.onClick();

    expect(calls[calls.length - 1]).toEqual({
      projectFolder: project.folder,
      workerId: removed.id,
      keepFolder: true,
    });
    expect(services.workerRemoved).toHaveBeenCalledWith(removed);
    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    expect(textContent(tree)).toContain(`Folder retained: ${removed.folder}`);
  });

  // The transport throws HttpTransportError (message = the Bridge's sentence,
  // body = the envelope). The retire path must surface code/branch/folder from
  // the body and render the keep-folder escape hatch for a clean-check refusal.
  it("renders an HttpTransportError refusal with its code, branch, and the keep-folder escape hatch", async () => {
    const removed = project.workers[0];
    const envelope = {
      ok: false,
      error: {
        code: "worker_unmerged_commits",
        message:
          "2 commits on this seat's branch are not yet in main — nothing was deleted",
        branch: "slice/20260920-sampleapp-fix",
        folder: removed.folder,
      },
    };
    const services = {
      call: vi.fn(async (command: string) => {
        if (command === "pty_list_sessions") return [];
        if (command === "remove_worker") {
          throw new HttpTransportError(envelope.error.message, 409, envelope);
        }
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, removed.id);

    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();

    stateCursor = 0;
    tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    const alert = findNode(tree, (node) => node.props?.role === "alert");
    expect(textContent(alert)).toContain(
      "worker_unmerged_commits: 2 commits on this seat's branch",
    );
    expect(textContent(alert)).toContain(`Branch: ${envelope.error.branch}`);
    expect(textContent(alert)).toContain(`Worktree retained: ${removed.folder}`);
    // Refused: nothing was removed.
    expect(services.workerRemoved).not.toHaveBeenCalled();
    expect(services.refreshProjects).not.toHaveBeenCalled();
    // The code arrived, so the escape hatch renders.
    expect(
      findNode(
        tree,
        (node) =>
          node.type === "button" && textContent(node) === "Remove row, keep folder",
      ),
    ).toBeTruthy();
  });

  it.each(["worker_active", "worker_retiring"])(
    "surfaces %s removal refusal without removing the tile",
    async (code) => {
      const services = {
        call: vi.fn(async (command: string) => {
          if (command === "pty_list_sessions") return [];
          if (command === "remove_worker") {
            throw new Error(
              JSON.stringify({
                ok: false,
                error: { code, message: `Cannot remove: ${code}` },
              }),
            );
          }
          throw new Error(`unexpected ${command}`);
        }),
        reloadBridge: vi.fn(),
        refreshProjects: vi.fn(),
        openWorker: vi.fn(),
        workerRemoved: vi.fn(),
      };
      const render = () =>
        WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
      let tree = openRosterRetire(render, project.workers[0].id);
      expect(tree).toBeTruthy();
      await findNode(
        tree,
        (node) => node.type === "button" && textContent(node) === "Confirm remove",
      ).props.onClick();

      stateCursor = 0;
      tree = WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
      expect(textContent(findNode(tree, (node) => node.props?.role === "alert"))).toContain(
        code,
      );
      expect(services.workerRemoved).not.toHaveBeenCalled();
    },
  );

  it("keeps retirement out of the row and behind a labeled overflow menu", () => {
    stateCursor = 0;
    const services = {
      call: vi.fn(),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = render();

    // Nothing destructive sits inline on the row any more.
    expect(
      findNode(
        tree,
        (node) => node.type === "button" && textContent(node) === "Remove worker",
      ),
    ).toBeFalsy();

    // The trigger is named, not a bare glyph.
    const trigger = byTestId(tree, `mc-roster-actions-${project.workers[0].id}-trigger`);
    expect(textContent(trigger)).toContain("More actions");
    expect(trigger.props["aria-label"]).toBe("More actions for Nova Claude");
    expect(trigger.props["aria-expanded"]).toBe(false);

    // Closed menu renders no destructive item at all.
    expect(byTestId(tree, `mc-roster-actions-${project.workers[0].id}-retire`)).toBeFalsy();

    trigger.props.onClick(noopEvent);
    stateCursor = 0;
    tree = render();

    const retire = byTestId(tree, `mc-roster-actions-${project.workers[0].id}-retire`);
    expect(retire.props.role).toBe("menuitem");
    expect(textContent(retire)).toContain("Retire worker — deletes the seat");
    expect(textContent(retire)).toContain("deletes its worktree folder");
    expect(services.call).not.toHaveBeenCalled();
  });

  it("refuses to arm retirement while a non-chat terminal is working", () => {
    publishSeatRoster({
      workers: [{ id: "nova-claude", folder: "D:\\work\\Nova-claude" }],
      profiles: [],
      railRows: [
        {
          id: "term-1",
          folder: "D:\\work\\Nova-claude",
          status: "working",
        },
      ],
    });
    const services = {
      call: vi.fn(),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = render();
    byTestId(tree, "mc-roster-actions-nova-claude-trigger").props.onClick(noopEvent);
    stateCursor = 0;
    tree = render();
    const retire = byTestId(tree, "mc-roster-actions-nova-claude-retire");
    expect(retire.props["aria-disabled"]).toBe(true);
    retire.props.onClick(noopEvent);
    expect(services.call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
  });

  it("refuses to arm retirement when the rail has no row but the daemon has a live PTY", () => {
    publishSeatRoster({
      workers: [{ id: "nova-claude", folder: "D:\\work\\Nova-claude" }],
      profiles: [],
      railRows: [],
      ptySessions: [{ folder: "D:\\work\\Nova-claude" }],
    });
    const services = {
      call: vi.fn(),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = render();
    byTestId(tree, "mc-roster-actions-nova-claude-trigger").props.onClick(noopEvent);
    stateCursor = 0;
    tree = render();
    const retire = byTestId(tree, "mc-roster-actions-nova-claude-retire");
    expect(retire.props["aria-disabled"]).toBe(true);
    retire.props.onClick(noopEvent);
    expect(services.call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
  });

  it("a PTY that appears after the retire modal is armed prevents remove_worker", async () => {
    const ptyBox: { current: unknown[] } = { current: [] };
    const services = {
      call: vi.fn(async (command: string) => {
        if (command === "pty_list_sessions") return ptyBox.current;
        if (command === "remove_worker") {
          throw new Error("remove_worker must not run");
        }
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, "nova-claude");
    ptyBox.current = [{ id: "pty-late", folder: "D:\\work\\Nova-claude" }];
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();
    expect(services.call).toHaveBeenCalledWith("pty_list_sessions");
    expect(services.call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(services.workerRemoved).not.toHaveBeenCalled();
    stateCursor = 0;
    tree = render();
    expect(textContent(findNode(tree, (node) => node.props?.role === "alert"))).toContain(
      "still has a live terminal",
    );
    expect(findNode(tree, (node) => node.props?.["aria-label"] === "Confirm removal")).toBeTruthy();
  });

  it("PTY-read failure at confirm refuses remove_worker", async () => {
    const services = {
      call: vi.fn(async (command: string) => {
        if (command === "pty_list_sessions") throw new Error("pty down");
        if (command === "remove_worker") {
          throw new Error("remove_worker must not run");
        }
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, "nova-claude");
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();
    expect(services.call).not.toHaveBeenCalledWith("remove_worker", expect.anything());
    expect(services.workerRemoved).not.toHaveBeenCalled();
    stateCursor = 0;
    tree = render();
    expect(textContent(findNode(tree, (node) => node.props?.role === "alert"))).toContain(
      "Could not confirm live terminals",
    );
    expect(textContent(findNode(tree, (node) => node.props?.role === "alert"))).toContain(
      "Retry retirement",
    );
    expect(findNode(tree, (node) => node.props?.["aria-label"] === "Confirm removal")).toBeTruthy();
  });

  it("keep-folder confirm re-checks live PTY and refuses without remove_worker", async () => {
    const removed = project.workers[0];
    const ptyBox: { current: unknown[] } = { current: [] };
    const services = {
      call: vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === "pty_list_sessions") return ptyBox.current;
        if (command === "remove_worker") {
          if (!args.keepFolder) {
            throw new Error(
              JSON.stringify({
                ok: false,
                error: {
                  code: "worker_worktree_dirty",
                  message:
                    "2 uncommitted or untracked files in the seat folder — nothing was deleted",
                },
              }),
            );
          }
          return { removed, folder: removed.folder, folderDeleted: false };
        }
        if (command === "list_workers") return { workers: [] };
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, removed.id);
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();
    stateCursor = 0;
    tree = render();
    ptyBox.current = [{ id: "pty-late", folder: "D:\\work\\Nova-claude" }];
    const keepFolder = findNode(
      tree,
      (node) =>
        node.type === "button" && textContent(node) === "Remove row, keep folder",
    );
    expect(keepFolder).toBeTruthy();
    await keepFolder.props.onClick();
    expect(services.call).not.toHaveBeenCalledWith(
      "remove_worker",
      expect.objectContaining({ keepFolder: true }),
    );
    expect(services.workerRemoved).not.toHaveBeenCalled();
  });

  it("keep-folder confirm fails closed when the PTY re-check cannot be read", async () => {
    const removed = project.workers[0];
    let ptyCalls = 0;
    const services = {
      call: vi.fn(async (command: string, args: Record<string, unknown>) => {
        if (command === "pty_list_sessions") {
          ptyCalls += 1;
          if (ptyCalls > 1) throw new Error("pty down");
          return [];
        }
        if (command === "remove_worker") {
          if (!args.keepFolder) {
            throw new Error(
              JSON.stringify({
                ok: false,
                error: {
                  code: "worker_worktree_dirty",
                  message:
                    "2 uncommitted or untracked files in the seat folder — nothing was deleted",
                },
              }),
            );
          }
          return { removed, folder: removed.folder, folderDeleted: false };
        }
        if (command === "list_workers") return { workers: [] };
        throw new Error(`unexpected ${command}`);
      }),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const render = () =>
      WorkerRosterDialog({ project, onClose: vi.fn(), services } as any);
    let tree = openRosterRetire(render, removed.id);
    await findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Confirm remove",
    ).props.onClick();
    stateCursor = 0;
    tree = render();
    const keepFolder = findNode(
      tree,
      (node) =>
        node.type === "button" && textContent(node) === "Remove row, keep folder",
    );
    expect(keepFolder).toBeTruthy();
    await keepFolder.props.onClick();
    expect(services.call).not.toHaveBeenCalledWith(
      "remove_worker",
      expect.objectContaining({ keepFolder: true }),
    );
    expect(services.workerRemoved).not.toHaveBeenCalled();
    stateCursor = 0;
    tree = render();
    expect(textContent(findNode(tree, (node) => node.props?.role === "alert"))).toContain(
      "Could not confirm live terminals",
    );
    expect(findNode(tree, (node) => node.props?.["aria-label"] === "Confirm removal")).toBeTruthy();
  });

  it("an idle roster row shows the CONFIGURED identity — never lastProfileId, never a raw model id (86akm8td9)", async () => {
    resetHooks();
    const grokProject = {
      ...project,
      workers: [
        {
          id: "nova-w6",
          number: 6,
          harness: "grok",
          folder: "D:\\work\\Nova-w6",
          label: "Worker 6",
          model: "grok-4.7",
          lastProfileId: "claude",
        },
      ],
    };
    const services = {
      call: vi.fn(),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
      listProfiles: vi.fn(async () => ({ profiles: PROFILES })),
    };
    WorkerRosterDialog({
      project: grokProject,
      onClose: vi.fn(),
      services,
    } as any);
    await Promise.resolve();
    await Promise.resolve();
    stateCursor = 0;
    const tree = WorkerRosterDialog({
      project: grokProject,
      onClose: vi.fn(),
      services,
    } as any);
    const roster = findNode(tree, (node) => node.props?.className === "mc-worker-roster");
    const text = textContent(roster);
    expect(text).toContain("Worker 6");
    expect(text).toContain("Idle");
    // The configured row (Grok) names the seat; lastProfileId (Claude) does
    // not, and the raw model id never renders.
    expect(text).toContain("Grok 4.7");
    expect(text).not.toContain("grok-4.7");
    expect(text.toLowerCase()).not.toContain("claude");
  });

  it("reopens an existing registered worker without calling add_worker", () => {
    stateCursor = 0;
    const onClose = vi.fn();
    const services = {
      call: vi.fn(),
      reloadBridge: vi.fn(),
      refreshProjects: vi.fn(),
      openWorker: vi.fn(),
      workerRemoved: vi.fn(),
    };
    const tree = WorkerRosterDialog({ project, onClose, services } as any);
    const reopenButton = findNode(
      tree,
      (node) => node.type === "button" && textContent(node) === "Reopen",
    );
    expect(reopenButton).toBeTruthy();
    reopenButton.props.onClick();

    expect(services.openWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "nova-claude",
        folder: "D:\\work\\Nova-claude",
      }),
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(services.call).not.toHaveBeenCalledWith("add_worker", expect.anything());
  });
});

describe("harnessChoiceLabel (86akkupvu)", () => {
  it("names every canonical harness, and never renames an unknown one to Claude", () => {
    // This was a local `NAMED_HARNESSES` set that never gained `muse` — it only
    // looked right because the title-case fallback happened to spell "Muse" the
    // same way. It now delegates to `harnessDisplayName`, which reads the
    // canonical registry, so the two can no longer answer differently.
    for (const id of CHAT_HARNESS_IDS) {
      expect(harnessChoiceLabel(id)).toBe(CHAT_HARNESSES[id].label);
    }
    expect(harnessChoiceLabel("muse")).toBe("Muse");
    expect(harnessChoiceLabel("opencode")).toBe("Opencode");
    expect(harnessChoiceLabel("some-future-harness")).toBe("Some-future-harness");
    expect(harnessChoiceLabel("")).toBe("");
    expect(harnessChoiceLabel("   ")).toBe("");
  });
});

/**
 * 86akke6y6 — `+ Add worker` offers native Muse.
 *
 * The fix is entirely at the profile layer: `harnessChoices()` derives the
 * picker's options from the distinct harnesses of the worker profiles
 * `GET /profiles` returns, so once the bridge's baseline + backfill put a
 * `harness: "muse"` worker profile in the store, Muse appears here with NO
 * edit to WorkerRosterDialog.tsx. These tests feed exactly the profile list a
 * backfilled store serves and assert the whole add → prepare → open path.
 */
const BACKFILLED_PROFILES = [
  { id: "antigravity", label: "Antigravity", harness: "antigravity", model: "gemini-3.8-flash-high", effort: "high", rank: 1 },
  { id: "claude", label: "Claude", harness: "claude", model: "opus[1m]", effort: "high", rank: 2 },
  { id: "grok", label: "Grok", harness: "grok", model: "grok-4.7", effort: "high", rank: 3 },
  { id: "codex", label: "Codex", harness: "codex", model: "gpt-5.3-codex-spark", effort: "high", rank: 4 },
  { id: "opencode", label: "Opencode", harness: "opencode", model: "llama.cpp/qwen3.8-27b", effort: "n/a", rank: 5 },
  // The three rows the backfill appends nothing to, kept so the fixture is the
  // real revision-5 shape and not a convenient subset.
  { id: "codex-terra-medium", label: "Codex Terra (medium)", harness: "codex", model: "gpt-5.6-terra", effort: "medium", rank: 1, standby: true },
  { id: "muse-spark-1-3-contributor-free", label: "opencode/muse-spark-1.3-contributor-free", harness: "opencode", model: "opencode/muse-spark-1.3-contributor-free", effort: "n/a", rank: 6 },
  // ...and the one the backfill adds.
  { id: "muse", label: "Muse", harness: "muse", model: "subscription-default", effort: "n/a", rank: 9 },
];

describe("native Muse in + Add worker (86akke6y6)", () => {
  beforeEach(() => {
    resetHooks();
    resetSeatRosterForTesting();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("no network in WorkerRosterDialog tests");
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("harnessChoices() offers muse once a muse worker profile exists — no dialog change needed", () => {
    const workers = BACKFILLED_PROFILES;
    expect(harnessChoices(workers as any)).toEqual([
      "antigravity",
      "claude",
      "grok",
      "codex",
      "opencode",
      "muse",
    ]);
    expect(harnessChoiceLabel("muse")).toBe("Muse");
  });

  it("offers nothing for muse before the profile exists — this was the bug", () => {
    const preMuse = BACKFILLED_PROFILES.filter((p) => p.harness !== "muse");
    expect(harnessChoices(preMuse as any)).not.toContain("muse");
  });

  it("renders Muse in the new-worker harness select alongside every existing harness", async () => {
    const services = pickerServices(async () => ({ workers: [] }));
    services.listProfiles = vi.fn(async () => ({ profiles: BACKFILLED_PROFILES })) as any;
    const tree = await renderLoaded(services);
    const options = optionsOf(findSelect(tree, "add-harness"));
    expect(options.map((o) => o.value)).toEqual([
      "",
      "antigravity",
      "claude",
      "grok",
      "codex",
      "opencode",
      "muse",
    ]);
    expect(options.find((o) => o.value === "muse")?.label).toBe("Muse");
  });

  it("adds, prepares and opens a Muse seat on the subscription model", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const services = pickerServices(async (command, args) => {
      calls.push({ command, args });
      if (command === "add_worker") {
        return {
          worker: { id: "nova-w2", folder: "D:\\work\\Nova-w2", label: "Worker 2" },
          workers: [],
          folder: "D:\\work\\Nova-w2",
          branch: "slot/w2",
          adopted: false,
          setup: { status: "succeeded", completed: ["worktree"], stdoutTail: "", stderrTail: "" },
        };
      }
      if (command === "prepare_worker") return { ok: true, report: { copied: [], linked: [], ran: [] } };
      return { workers: [] };
    });
    services.listProfiles = vi.fn(async () => ({ profiles: BACKFILLED_PROFILES })) as any;

    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "muse" } });
    tree = rerender(services);
    await findButton(tree, "Add worker").props.onClick();

    expect(calls.find((c) => c.command === "add_worker")?.args).toMatchObject({
      projectFolder: project.folder,
      harness: "muse",
      // The subscription sentinel, not a billable model id.
      model: "subscription-default",
    });
    expect(calls.find((c) => c.command === "prepare_worker")?.args).toMatchObject({
      projectFolder: project.folder,
      seatId: "nova-w2",
      profileId: "muse",
    });
    expect(services.reloadBridge).toHaveBeenCalled();
    expect(services.openWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "nova-w2",
        harness: "muse",
        model: "subscription-default",
        lastProfileId: "muse",
      }),
    );
  });

  it("needs no second pick for Muse — one profile, so Add is armed straight away", async () => {
    const services = pickerServices(async () => ({ workers: [] }));
    services.listProfiles = vi.fn(async () => ({ profiles: BACKFILLED_PROFILES })) as any;
    let tree = await renderLoaded(services);
    findSelect(tree, "add-harness").props.onChange({ target: { value: "muse" } });
    tree = rerender(services);
    expect(typeof findButton(tree, "Add worker").props.onClick).toBe("function");
    expect(findButton(tree, "Add worker").props.disabled).toBeFalsy();
  });
});
