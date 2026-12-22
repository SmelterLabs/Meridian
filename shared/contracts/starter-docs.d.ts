/** `GET /projects/starter-docs`, and the answer to `PUT /projects/starter-docs`. */
export interface StarterDocsSetting {
  /** Whether "Add starter documents" starts ticked when an existing folder is opened or cloned. */
  readonly existingFolders: boolean;
  /** The files an add would write when they are missing, by name. */
  readonly files: readonly string[];
  /** True when those files are the person's own set, not the built-in one. */
  readonly custom: boolean;
}

/** `PUT /projects/starter-docs`. */
export interface StarterDocsUpdate {
  readonly existingFolders: boolean;
}
