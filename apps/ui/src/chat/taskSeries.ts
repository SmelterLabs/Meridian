import { isProjectChatSession, type ChatSessionSummary } from "./chatClient";

export function parseTaskStep(title: string) {
  const match = /^(.+?)\s+((\d+)([a-z]?)\/\d+):\s+(.+)$/i.exec(title.trim());
  if (!match) return null;
  return {
    name: match[1]!, label: match[2]!, number: Number(match[3]), letter: match[4]!.toLowerCase(),
    description: match[5]!,
  };
}

type Step = NonNullable<ReturnType<typeof parseTaskStep>>;
export type SeriesMember = { row: ChatSessionSummary; step: Step };

function compareSteps(a: Step, b: Step) {
  return a.number - b.number || a.letter.localeCompare(b.letter);
}

/** Index the full session list before search, filters and folds hide any siblings. */
export function indexTaskSeries(projects: Record<string, ChatSessionSummary[]>) {
  const index = new Map<ChatSessionSummary, { step: Step; series: SeriesMember[] }>();
  for (const rows of Object.values(projects)) {
    const byName = new Map<string, SeriesMember[]>();
    for (const row of rows) {
      if (isProjectChatSession(row)) continue;
      const step = parseTaskStep(row.title);
      if (!step) continue;
      const series = byName.get(step.name) ?? [];
      series.push({ row, step });
      byName.set(step.name, series);
      index.set(row, { step, series });
    }
    for (const series of byName.values()) series.sort((a, b) => compareSteps(a.step, b.step));
  }
  return index;
}

/** Keep the existing ordering, replacing the most recently active member with its whole visible series. */
export function groupTaskSeries<T>(
  items: readonly T[],
  rowOf: (item: T) => ChatSessionSummary,
  index: ReturnType<typeof indexTaskSeries>,
  activity: (row: ChatSessionSummary) => number,
): T[] {
  const visible = new Map<ChatSessionSummary, T>();
  const anchors = new Map<SeriesMember[], ChatSessionSummary>();
  for (const item of items) {
    const row = rowOf(item);
    const entry = index.get(row);
    if (!entry) continue;
    visible.set(row, item);
    const anchor = anchors.get(entry.series);
    if (!anchor || activity(row) > activity(anchor)) anchors.set(entry.series, row);
  }
  return items.flatMap((item) => {
    const row = rowOf(item);
    const entry = index.get(row);
    if (!entry) return [item];
    if (anchors.get(entry.series) !== row) return [];
    return entry.series.filter((member) => visible.has(member.row)).map((member) => visible.get(member.row)!);
  });
}
