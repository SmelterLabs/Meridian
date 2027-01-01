import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatSessionSummary } from "./chatClient";

/** Sends one message to the open task. Resolves to `null` once it is sent, or to why it was not. */
export type SendMessage = (text: string) => Promise<string | null>;

export const CONVERSATION_NOT_READY = "The conversation is not connected right now, so nothing was sent. Try again in a moment.";

/** How long a sent message may take to show as the task working before the button is offered again. */
export const ASK_SETTLE_MS = 15_000;

/** A step that is one message to the task: the button's name and what it sends. `send` stands in for the
 *  conversation when the Bridge writes the message itself. */
export interface AskStep { readonly label: string; readonly message: string; readonly send?: (() => Promise<void>) | undefined }

type Ask =
  | { readonly state: "asking"; readonly label: string; readonly lastTurnAt: string | null }
  | { readonly state: "failed"; readonly label: string; readonly error: string };

/** "Ask the task to finish" while it is being done: "Asking the task to finish…". */
const askingWords = (label: string) => `${label.replace(/^Ask\b/, "Asking").replace(/^Send\b/, "Sending").replace(/^Try\b/, "Trying")}…`;

/**
 * The one press that sends a task its step's message. `busy` is set by the press itself, so the card changes at
 * once, and it stays until the task is seen working: between the Bridge taking the message and the row saying so
 * the old answer would still stand, and pressing it again would send the message twice. `error` is why the last
 * press of this same step sent nothing.
 */
export function useAskTask({ sessionKey, task, step, send, onSettled }: {
  sessionKey: string;
  task: Pick<ChatSessionSummary, "running" | "lastTurnAt"> | undefined;
  step: AskStep | null;
  send: SendMessage | undefined;
  /** Nothing was seen to come of a sent message: the task is worth reading again. */
  onSettled: () => void;
}): { press: (() => void) | null; busy: string | null; error: string | null } {
  const [asks, setAsks] = useState<Record<string, Ask>>({});
  /** The tasks being asked, and the timer that gives up on one. Held outside the state so that two presses in
   *  the same moment, before anything is drawn, are told apart. */
  const held = useRef(new Map<string, ReturnType<typeof setTimeout> | null>());
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const settle = useCallback((key: string, failed?: Ask) => {
    const timer = held.current.get(key);
    if (timer) clearTimeout(timer);
    held.current.delete(key);
    setAsks((prev) => {
      const { [key]: _done, ...rest } = prev;
      return failed ? { ...rest, [key]: failed } : rest;
    });
  }, []);
  useEffect(() => () => {
    for (const timer of held.current.values()) if (timer) clearTimeout(timer);
    held.current.clear();
  }, []);

  const ask = asks[sessionKey];
  const running = Boolean(task?.running);
  const lastTurnAt = task?.lastTurnAt ?? null;
  useEffect(() => {
    // The turn the message started, or has already ended when it was a short one.
    if (ask && (running || (ask.state === "asking" && lastTurnAt !== ask.lastTurnAt))) settle(sessionKey);
  }, [ask, running, lastTurnAt, sessionKey, settle]);

  const own = step?.send;
  const deliver = own ? () => own().then(() => null) : send && step ? () => send(step.message) : null;
  const press = step && deliver ? () => {
    const key = sessionKey;
    if (held.current.has(key)) return;
    held.current.set(key, null);
    setAsks((prev) => ({ ...prev, [key]: { state: "asking", label: step.label, lastTurnAt } }));
    void deliver()
      .catch((failure: unknown) => failure instanceof Error && failure.message ? failure.message : "Couldn’t send the message. Try again.")
      .then((refused) => {
        // Already settled: the task was seen working, or Details is closed.
        if (!held.current.has(key)) return;
        if (refused !== null) return settle(key, { state: "failed", label: step.label, error: refused });
        held.current.set(key, setTimeout(() => { settle(key); onSettledRef.current(); }, ASK_SETTLE_MS));
      });
  } : null;

  return {
    press,
    busy: ask?.state === "asking" ? askingWords(ask.label) : null,
    error: ask?.state === "failed" && ask.label === step?.label ? ask.error : null,
  };
}
