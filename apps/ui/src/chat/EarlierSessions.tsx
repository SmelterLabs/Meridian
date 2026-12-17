import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectChatEarlierSession, ProjectChatMessage } from "../../../../shared/contracts/project-chat";
import { fetchEarlierSession } from "./chatClient";
import { providerName } from "./ChatModelPicker";
import { IconChevron, type ShownImage } from "./chatShared";
import { MessageRow, ToolActivity, groupTranscript } from "./TranscriptView";

/**
 * The conversations New session set aside, above the current one: one folded divider each, oldest first, so
 * the page reads in the order things were said. Opening a divider reads that session from the Bridge and
 * draws it with the transcript's own rows. It is there to read: nothing in it can be sent, resumed or edited,
 * and the CLI's new session knows none of it.
 */

const noop = () => {};

/** "Dec 17, 3:42 PM", with the year when it is not this one. */
export function formatSessionEnd(endedAt: string, now = new Date()): string {
  const at = new Date(endedAt);
  if (Number.isNaN(at.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(at);
}

export function earlierSessionLabel(entry: ProjectChatEarlierSession, now = new Date()): string {
  const ended = formatSessionEnd(entry.endedAt, now);
  const count = `${entry.messageCount} ${entry.messageCount === 1 ? "message" : "messages"}`;
  return ["Earlier session", ended && `ended ${ended}`, count].filter(Boolean).join(" · ");
}

function EarlierSession({ projectKey, sessionId, entry, openImage, onLoaded }: {
  projectKey: string;
  sessionId: string;
  entry: ProjectChatEarlierSession;
  openImage: (image: ShownImage) => void;
  onLoaded?: ((messages: ProjectChatMessage[]) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ProjectChatMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const wanted = open && messages === null;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  // Read once, the first time it is opened; an earlier session never changes.
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    setError(null);
    fetchEarlierSession(projectKey, sessionId, entry.id, controller.signal).then(
      (loaded) => {
        if (controller.signal.aborted) return;
        setMessages(loaded);
        onLoadedRef.current?.(loaded);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Couldn’t load this earlier session.");
      },
    );
    return () => controller.abort();
  }, [wanted, attempt, projectKey, sessionId, entry.id]);

  const items = useMemo(() => groupTranscript(messages ?? []), [messages]);
  const label = earlierSessionLabel(entry);
  const fallbackProvider = entry.model ? providerName(entry.model) : "";

  return (
    <section className="project-chat-earlier-session" data-open={open ? "true" : undefined} aria-label={label}>
      <div className="project-chat-earlier-divider">
        <span className="project-chat-earlier-line" aria-hidden="true" />
        <button
          type="button"
          className="project-chat-earlier-toggle"
          aria-expanded={open}
          title={open ? "Hide this earlier session" : "Show this earlier session"}
          onClick={() => setOpen(!open)}
        >
          <span className="project-chat-earlier-chevron" aria-hidden="true"><IconChevron /></span>
          <span>{label}</span>
        </button>
        <span className="project-chat-earlier-line" aria-hidden="true" />
      </div>
      {open && (
        <div className="project-chat-earlier-body">
          {messages === null && !error && <p className="project-chat-earlier-note" role="status">Loading this earlier session…</p>}
          {error && (
            <p className="project-chat-earlier-note project-chat-earlier-error" role="alert">
              <span>{error}</span>
              <button type="button" className="project-chat-pill-btn" onClick={() => setAttempt(attempt + 1)}>Try again</button>
            </p>
          )}
          {messages !== null && items.length === 0 && (
            <p className="project-chat-earlier-note" role="status">Nothing was said in this session.</p>
          )}
          {items.map((item) => item.kind === "tools" ? (
            <ToolActivity key={item.id} tools={item.tools} />
          ) : (
            <MessageRow
              key={item.message.id}
              message={item.message}
              provider={item.message.role === "assistant"
                ? (item.message.model ? providerName(item.message.model) : fallbackProvider)
                : ""}
              showProvider={item.showProvider}
              streaming={null}
              reducedMotion
              scrollToTail={noop}
              openImage={openImage}
            />
          ))}
          {messages !== null && (
            <div className="project-chat-earlier-divider project-chat-earlier-end">
              <span className="project-chat-earlier-line" aria-hidden="true" />
              <button type="button" className="project-chat-earlier-toggle" onClick={() => setOpen(false)}>
                End of earlier session · Hide
              </button>
              <span className="project-chat-earlier-line" aria-hidden="true" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function EarlierSessions({ projectKey, sessionId, earlier, openImage, onLoaded }: {
  projectKey: string;
  sessionId: string;
  earlier: readonly ProjectChatEarlierSession[];
  openImage: (image: ShownImage) => void;
  /** Called with an earlier session's messages once they are read, so the conversation's right-click
   *  menu can copy one of them as it copies its own. */
  onLoaded?: ((messages: ProjectChatMessage[]) => void) | undefined;
}) {
  if (earlier.length === 0) return null;
  return (
    <div className="project-chat-earlier" role="group" aria-label="Earlier sessions">
      {earlier.map((entry) => (
        <EarlierSession key={entry.id} projectKey={projectKey} sessionId={sessionId} entry={entry} openImage={openImage} onLoaded={onLoaded} />
      ))}
    </div>
  );
}
