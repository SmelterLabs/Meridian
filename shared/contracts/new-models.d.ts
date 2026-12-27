/** A model a coding CLI lists that nobody has marked seen on this install. */
export interface NewModel {
  readonly provider: "claude" | "codex" | "grok" | "antigravity" | "opencode" | "muse";
  /** The CLI's own id for the model. */
  readonly id: string;
  /** The CLI's own name for the model. */
  readonly label: string;
}

/** `GET /models/new`, and the answer to `POST /models/new/seen`: the models still new, in the CLIs' own order. */
export interface NewModelsAnswer {
  readonly models: readonly NewModel[];
}

/** `POST /models/new/seen`: the models to stop announcing, on every device that opens this install. */
export interface NewModelsSeenRequest {
  readonly models: readonly { readonly provider: NewModel["provider"]; readonly id: string }[];
}
