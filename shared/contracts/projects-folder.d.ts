/** `GET /projects/folder`, and the answer to `PUT /projects/folder`. */
export interface ProjectsFolderSetting {
  /** The folder new projects are created in. */
  readonly folder: string;
  /** The folder used when none is saved. Null when the Bridge found no home folder. */
  readonly defaultFolder: string | null;
  /** True when `folder` is a saved choice, false when it is the default. */
  readonly saved: boolean;
}

/** `PUT /projects/folder`: a full folder path, or null to go back to the default. */
export interface ProjectsFolderUpdate {
  readonly folder: string | null;
}
