export function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** How long ago something was, in the largest unit that fits: "just now", "1 minute ago", "3 days ago". */
export function timeAgo(then: number, now: number): string {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${countLabel(minutes, "minute", "minutes")} ago`;
  if (minutes < 1440) return `${countLabel(Math.floor(minutes / 60), "hour", "hours")} ago`;
  return `${countLabel(Math.floor(minutes / 1440), "day", "days")} ago`;
}
