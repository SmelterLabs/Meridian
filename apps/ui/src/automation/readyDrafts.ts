import { DRAFT_READY_LABEL, draftStart } from "../../../../shared/draft-start.js";
import { listChatSessions } from "../chat/chatClient";
import { meridianPath } from "../appPath";
import { requestBridge } from "../transport/http";

/** How many drafts are ready and waiting for the person now, in one project or in all of them. Turning
 *  "Start waiting drafts automatically" on starts none of these, so the settings say how many stay. */
export async function countReadyDrafts(project?: string): Promise<number> {
  let keys = [project];
  if (project === undefined) {
    const listed: unknown = await (await requestBridge(meridianPath("/projects"), { method: "GET" })).json();
    if (!Array.isArray(listed)) throw new Error("Invalid project list");
    keys = listed.map((row: { key?: unknown } | null) => row?.key).filter((key): key is string => typeof key === "string");
  }
  const lists = await Promise.all(keys.map((key) => listChatSessions(key!)));
  return lists.flat().filter((row) => draftStart(row)?.label === DRAFT_READY_LABEL).length;
}

/** What turning the setting on says about them. `null`: they could not be counted. */
export function readyDraftsText(count: number | null): string {
  const now = count === null ? "" : count === 0 ? " There are none now." : count === 1 ? " There is 1 now." : ` There are ${count} now.`;
  return `Drafts that are already ready stay for you to start.${now}`;
}
