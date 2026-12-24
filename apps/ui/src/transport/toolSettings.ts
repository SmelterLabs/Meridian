import type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate } from "../../../../shared/contracts/tool-settings";
import { browserEndpoints, requestBridge } from "./http";

export type { ToolApprovalMode, ToolId, ToolSettings, ToolSettingsUpdate };

/** The tools, in the order Settings lists them. */
export const TOOL_IDS: readonly ToolId[] = ["claude", "codex", "antigravity", "grok", "opencode", "muse"];

function url(): string {
  return `${browserEndpoints().httpBase}/tools/settings`;
}

function parse(body: unknown): ToolSettings {
  const row = body as Partial<ToolSettings> | null;
  const approvals = (row?.approvals ?? null) as Partial<Record<ToolId, unknown>> | null;
  if (!row || !approvals || typeof approvals !== "object") throw new Error("The Bridge did not return the tool settings.");
  return {
    // Anything the Bridge did not say is shown as asking: the page never claims more approval than is saved.
    approvals: Object.fromEntries(TOOL_IDS.map((id) => [id, approvals[id] === "auto" ? "auto" : "ask"])) as Record<ToolId, ToolApprovalMode>,
    passApiKeys: row.passApiKeys === true,
  };
}

/** What Meridian decides for the person when it starts an AI tool. */
export async function getToolSettings(signal?: AbortSignal): Promise<ToolSettings> {
  const res = await requestBridge(url(), { method: "GET", ...(signal ? { signal } : {}) });
  return parse(await res.json());
}

/** Save one or more settings; the answer is everything as now saved. Rejects with the Bridge's own sentence. */
export async function saveToolSettings(update: ToolSettingsUpdate): Promise<ToolSettings> {
  const res = await requestBridge(url(), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  return parse(await res.json());
}

/** The one-time code another browser or phone signs in with. */
export async function getSignInCode(): Promise<string> {
  const res = await requestBridge(`${browserEndpoints().httpBase}/sign-in/code`, { method: "GET" });
  const code = (await res.json() as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code) throw new Error("Meridian did not return a code.");
  return code;
}
