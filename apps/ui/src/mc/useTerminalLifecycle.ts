import { useEffect, useState } from "react";
import { getTransport } from "../transport";
import type { TermParams } from "./TerminalPanel";
import type { McSession } from "./railLabel";
import type { TerminalStageHandle } from "./TerminalStage";
import { resolveBuilderFleetSpawn } from "./launchDefaults";
import { closeTerminal, terminalCloseError, terminateTerminal } from "./terminalClose";

const transport = getTransport();

export function useTerminalLifecycle({
  stageHandle,
  onCloseError,
  enabled = true,
}: {
  stageHandle: React.RefObject<TerminalStageHandle | null>;
  onCloseError?: (message: string) => void;
  /** False subscribes to nothing, so the shared terminal socket is not opened for a stage that is not mounted. */
  enabled?: boolean;
}) {
  const [sessions, setSessions] = useState<McSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  const handleFocus = (id: string) => {
    stageHandle.current?.getApi()?.getPanel(id)?.api.setActive();
  };

  const handleClose = async (id: string) => {
    const stage = stageHandle.current;
    const panel = stage?.getApi()?.getPanel(id);
    if (!panel) return;
    try {
      await closeTerminal(panel, () => stage?.getApi()?.getPanel(id));
    } catch (error) {
      onCloseError?.(terminalCloseError(error));
    }
  };

  useEffect(() => {
    if (!enabled) return;
    const unlistenSpawn = transport.subscribe(
      "fleet:spawn",
      (payload) => {
        const { id, harness, folder, model, profileId } = payload as {
          id: string;
          harness: string;
          folder: string;
          model?: string;
          profileId?: string | null;
        };
        const launch = resolveBuilderFleetSpawn(harness, model);
        stageHandle.current?.addTerminal(harness, folder, launch.model, {
          ...launch.opts,
          sessionId: id,
          ...(profileId ? { profileId } : {}),
          autoClose: true,
        });
      },
    );
    const unlistenClose = transport.subscribe("fleet:close", (payload) => {
      const { id } = payload as { id: string };
      const api = stageHandle.current?.getApi();
      const panel = api?.panels.find(
        (p) => (p.params as TermParams | undefined)?.sessionId === id,
      );
      if (panel) void handleClose(panel.id);
      else void terminateTerminal(id).catch((error) => onCloseError?.(terminalCloseError(error)));
    });
    return () => {
      unlistenSpawn.then((un) => un());
      unlistenClose.then((un) => un());
    };
  }, [stageHandle, onCloseError, enabled]);

  return {
    sessions,
    setSessions,
    activeId,
    setActiveId,
    handleFocus,
    handleClose,
  };
}
