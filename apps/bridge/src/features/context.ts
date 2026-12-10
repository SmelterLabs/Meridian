import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestOriginInput } from "../auth.js";
import type { BridgeServerOptions } from "../server.js";

/**
 * Existing dispatch order (checked before moving the handlers):
 *
 * Admission: CORS preflight, health, bounded JSON ingress, token bootstrap.
 * Native: accounts → models/profiles → usage → projects → worker activity →
 * seat changes/diagnostics → Insights → overlaps → CLI updates → Line →
 * previews → jobs → seat open/launch preferences.
 * Runtime namespaces: authenticate, registry handlers, PTY start/OpenCode models,
 * activity invalidation on submit, then the Runtime proxy.
 * Finally: static UI for GET, then 404.
 */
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
  readonly originInput: (req: IncomingMessage) => RequestOriginInput;
  readonly isClosing: () => boolean;
}
