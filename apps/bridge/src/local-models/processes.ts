/**
 * Runs a saved start or stop command, and checks whether a port is in use.
 *
 * A command is the executable and its arguments, handed to the operating
 * system as they are: no shell reads them, so no character in an argument can
 * start another program. It gets no standard input or output and, on Windows,
 * no console window. A started server may go on running after its command
 * would have returned, so the process is not tied to the Bridge's own life.
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";

import type { LocalModelProgram } from "../../../../shared/contracts/local-models.js";
import { killProcessTreeAndWait, scrubChildEnv } from "../bounded-spawn.js";

export interface RunningCommand {
  /** Settles when the process ends, with its exit code (null when a signal ended it). Never rejects. */
  readonly exited: Promise<{ readonly code: number | null }>;
  /** Ends the process and everything it started. */
  kill(): Promise<void>;
}

/** Starts a program. Throws with a sentence for the user when it cannot be started at all. */
export type CommandRunner = (program: LocalModelProgram) => RunningCommand;

export const runCommand: CommandRunner = (program) => {
  const child = spawn(program.executable, [...program.args], {
    shell: false,
    stdio: "ignore",
    windowsHide: true,
    // A server started this way outlives a Bridge restart; it is stopped by its own stop command.
    detached: true,
    env: scrubChildEnv(process.env, { stripHarnessNesting: true }),
  });
  const exited = new Promise<{ code: number | null }>((resolve) => {
    child.once("error", () => resolve({ code: -1 }));
    child.once("exit", (code) => resolve({ code }));
  });
  child.unref();
  return {
    exited,
    kill: () => (child.pid ? killProcessTreeAndWait(child.pid) : Promise.resolve()),
  };
};

/** Something accepts connections on `port` on this computer: true, false, or null when it cannot be told. */
export type PortProbe = (port: number) => Promise<boolean | null>;

function tryConnect(host: string, port: number, timeoutMs: number): Promise<boolean | null> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answer: boolean | null): void => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.once("connect", () => done(true));
    socket.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED" ? false : null));
  });
}

/** Asks `127.0.0.1` and `::1`: a program may listen on either. */
export const portInUse: PortProbe = async (port) => {
  const [v4, v6] = await Promise.all([tryConnect("127.0.0.1", port, 1000), tryConnect("::1", port, 1000)]);
  if (v4 === true || v6 === true) return true;
  // `::1` is refused outright on a computer without IPv6 loopback; that is not in use either.
  if (v4 === false && (v6 === false || v6 === null)) return false;
  return null;
};
