import type { IncomingMessage, ServerResponse } from "node:http";
import type { BridgeServerOptions } from "../server.js";

export interface FeatureRoute {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
}

export type FeatureHandler = (req: IncomingMessage, res: ServerResponse, route: FeatureRoute) => Promise<boolean>;

export interface FeatureContext {
  readonly options: BridgeServerOptions;
  readonly config: BridgeServerOptions["config"];
  readonly token: string;
  readonly termhostOrigin: string;
  readonly log: (message: string) => void;
  readonly requireAuth: (req: IncomingMessage, res: ServerResponse) => boolean;
  readonly isClosing: () => boolean;
  /** What the Bridge is running on each coding CLI, and the hold a CLI update puts on new turns. */
  readonly cliUse?: import("../cli-use.js").CliUseRegistry | undefined;
}
