import { getTransport } from "../transport";

/** The Home Base desk: optional pinned workspace configured at runtime. */
export const HOME_BASE_FOLDER = "C:\\Projects\\HomeBase";
export const HOME_BASE_MODEL = "opus[1m]";
export const HOME_BASE_EFFORT = "medium";
export const HOME_BASE_PERMISSION_MODE = "bypassPermissions";

/** The Home Base desk tile renders larger text than fleet tiles for readability. */
export const HOME_BASE_FONT_SIZE = 16;

function normPath(p: string): string {
  return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** Font size for a tile rooted at `folder`: the HB desk gets larger text, every other tile keeps the base size. */
export function terminalFontSize(folder: string, base: number, seatRole?: string): number {
  if (seatRole === "router") return base;
  if (HOME_BASE_FOLDER && normPath(folder) === normPath(HOME_BASE_FOLDER)) return HOME_BASE_FONT_SIZE;
  return base;
}

export type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const transportInvoke: InvokeFn = (cmd, args) => getTransport().call(cmd, args);

export async function resolveHomeBaseDeskResume(invokeFn: InvokeFn = transportInvoke): Promise<string> {
  try {
    const resumeId = await invokeFn("seats_get_resume", {
      folder: HOME_BASE_FOLDER,
      role: "desk",
    });
    return typeof resumeId === "string" && resumeId.length > 0 ? resumeId : "";
  } catch {
    return "";
  }
}

export async function resolveHomeBaseRouterResume(invokeFn: InvokeFn = transportInvoke): Promise<string | undefined> {
  try {
    const resumeId = await invokeFn("seats_get_resume", {
      folder: HOME_BASE_FOLDER,
      role: "router",
    });
    return typeof resumeId === "string" && resumeId.length > 0 ? resumeId : undefined;
  } catch {
    return undefined;
  }
}
