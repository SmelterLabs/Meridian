import { expect, it } from "vitest";
import type { ChatSessionSummary } from "./chatClient";
import { groupTaskSeries, indexTaskSeries, parseTaskStep } from "./taskSeries";

it("extracts the work name, numeric step, optional letter and full description", () => {
  expect(parseTaskStep("Data move 3B/12: Update: reports")).toEqual({
    name: "Data move", label: "3B/12", number: 3, letter: "b", description: "Update: reports",
  });
  expect(parseTaskStep("Data move 10/12: Verify")?.letter).toBe("");
  for (const title of ["Plain title", "1/2: No name", "Work 1/2:", "Work 1ab/2: Extra", "Work 1/2a: Extra",
    "Work 1/2 missing colon", "Work1/2: Joined", "Work 1/: Missing total"]) {
    expect(parseTaskStep(title)).toBeNull();
  }
});

it("uses the newest visible step's slot even when the chosen sort places another step earlier", () => {
  const task = (title: string, hour: number): ChatSessionSummary => ({
    title, id: title, kind: "task", model: "codex:gpt", provider: "codex", running: false, commits: 0,
    branch: null, folder: null, pr: null, landed: false, createdAt: null, updatedAt: null,
    lastTurnAt: `2026-12-01T${String(hour).padStart(2, "0")}:00:00Z`,
  });
  const first = task("Work 1/10: Begin", 1);
  const last = task("Work 10/10: Finish", 8);
  const hidden = task("Work 2/10: Hidden", 12);
  const other = task("Independent", 3);
  const second = task("Work 3a/10: Test", 4);
  const index = indexTaskSeries({ project: [first, last, hidden, other, second] });
  const items = [first, other, last, second];
  expect(groupTaskSeries(items, (row) => row, index, (row) => Date.parse(row.lastTurnAt!)))
    .toEqual([other, first, second, last]);
});
