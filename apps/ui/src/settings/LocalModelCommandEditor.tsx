import { useState, type FormEvent } from "react";
import type { LocalModelCommand, LocalModelProgram } from "../../../../shared/contracts/local-models";
import { formatCommandArgs, parseCommandArgs } from "../../../../shared/command-args.js";

/**
 * The start and stop commands of one model on a server that runs one model per
 * process. Programs are a full path plus arguments, typed as a plain line
 * (quotes group, as in a terminal) or as a JSON array; they are passed to the
 * program exactly, never through a shell.
 */

export interface CommandDraft {
  readonly model: string;
  readonly startProgram: string;
  readonly startArgs: string;
  readonly stopProgram: string;
  readonly stopArgs: string;
  readonly group: string;
  readonly conflictPort: string;
}

export function draftFor(model: string, saved: LocalModelCommand | null): CommandDraft {
  return {
    model,
    startProgram: saved?.start?.executable ?? "",
    startArgs: saved?.start ? formatCommandArgs(saved.start.args) : "",
    stopProgram: saved?.stop?.executable ?? "",
    stopArgs: saved?.stop ? formatCommandArgs(saved.stop.args) : "",
    group: saved?.group ?? "",
    conflictPort: saved?.conflictPort ? String(saved.conflictPort) : "",
  };
}

/** The draft as the Bridge takes it. Throws with a sentence for the user when a field cannot be read. */
export function commandFromDraft(draft: CommandDraft): Omit<LocalModelCommand, "endpointId" | "model"> {
  const program = (path: string, args: string, what: string): LocalModelProgram | null => {
    const executable = path.trim();
    if (!executable) {
      if (args.trim()) throw new Error(`The ${what} command has arguments but no program.`);
      return null;
    }
    try {
      return { executable, args: parseCommandArgs(args) };
    } catch (error) {
      throw new Error(`${what === "start" ? "Start" : "Stop"} arguments: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const port = draft.conflictPort.trim();
  if (port && !/^\d+$/.test(port)) throw new Error("The conflict port must be a whole number from 1 to 65535.");
  return {
    start: program(draft.startProgram, draft.startArgs, "start"),
    stop: program(draft.stopProgram, draft.stopArgs, "stop"),
    group: draft.group.trim(),
    conflictPort: port ? Number(port) : null,
  };
}

export function LocalModelCommandEditor({
  serverName, initial, isNew, saved, editable, onSave, onRemove, onCancel,
}: {
  serverName: string;
  initial: CommandDraft;
  /** A model the server does not list yet: its id is typed in. */
  isNew: boolean;
  saved: boolean;
  /** False on a browser that is not on the computer Meridian runs on: everything is read-only. */
  editable: boolean;
  onSave: (model: string, command: Omit<LocalModelCommand, "endpointId" | "model">) => Promise<string | null>;
  onRemove: (model: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = (key: keyof CommandDraft) => ({
    value: draft[key],
    disabled: !editable || busy,
    onChange: (event: { currentTarget: { value: string } }) => setDraft({ ...draft, [key]: event.currentTarget.value }),
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    let command;
    try {
      if (!draft.model.trim()) throw new Error("Enter the model id the server reports once it is started.");
      command = commandFromDraft(draft);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      return;
    }
    setBusy(true);
    setError(await onSave(draft.model.trim(), command));
    setBusy(false);
  }

  async function remove() {
    setBusy(true);
    setError(await onRemove(draft.model.trim()));
    setBusy(false);
  }

  return (
    <form className="settings-local-form settings-local-commands" data-testid="local-command-form" onSubmit={(event) => void submit(event)}>
      <h3>Start/stop commands · {isNew ? serverName : draft.model}</h3>
      <p className="settings-local-form-note">
        For a server that runs one model per process: Meridian runs the stop command of the model running in the same group,
        waits for its port to close, runs the start command and waits until the server serves exactly this model.
        The program is run directly, with its arguments as written, never through a shell.
      </p>
      {!editable && (
        <p className="settings-local-error" role="note" data-testid="local-command-readonly">
          Commands can be changed only from a browser on the computer Meridian runs on. From here you can still pick the
          model, and Meridian runs the commands saved for it.
        </p>
      )}
      {isNew && (
        <label>
          <span>Model id</span>
          <input {...field("model")} required autoComplete="off" spellCheck={false} placeholder="The id the server reports" />
        </label>
      )}
      <fieldset>
        <legend>Start</legend>
        <label><span>Program</span>
          <input {...field("startProgram")} autoComplete="off" spellCheck={false} placeholder="Full path of the program" />
        </label>
        <label><span>Arguments</span>
          <input {...field("startArgs")} autoComplete="off" spellCheck={false} placeholder='-m "path with spaces" --port 8080' />
        </label>
      </fieldset>
      <fieldset>
        <legend>Stop</legend>
        <label><span>Program</span>
          <input {...field("stopProgram")} autoComplete="off" spellCheck={false} placeholder="Full path of the program" />
        </label>
        <label><span>Arguments</span>
          <input {...field("stopArgs")} autoComplete="off" spellCheck={false} placeholder='["--stop", "8080"]' />
        </label>
      </fieldset>
      <label>
        <span>Group</span>
        <input {...field("group")} required autoComplete="off" placeholder="gpu-0" />
        <small>Models in one group share hardware: only one of them runs at a time.</small>
      </label>
      <label>
        <span>Conflict port <small>(optional)</small></span>
        <input {...field("conflictPort")} inputMode="numeric" autoComplete="off" placeholder="A port another program uses" />
        <small>If something listens on this port, starting the model asks first.</small>
      </label>
      {error && <p className="settings-local-error" role="alert">{error}</p>}
      <div className="settings-local-form-actions">
        {editable && <button type="submit" className="settings-project-button" disabled={busy}>{busy ? "Saving…" : "Save"}</button>}
        {editable && saved && (
          <button type="button" className="settings-project-button" disabled={busy} onClick={() => void remove()}>Remove commands</button>
        )}
        <button type="button" className="settings-project-button" disabled={busy} onClick={onCancel}>{editable ? "Cancel" : "Close"}</button>
      </div>
    </form>
  );
}
