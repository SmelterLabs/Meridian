/** `GET /clock/settings`, and the answer to `PUT /clock/settings`. */
export interface ClockSettings {
  /**
   * Extra time zones the title bar shows beside the computer's own time, as IANA names
   * (`UTC`, `Europe/Paris`), in the order shown. Empty: local time only.
   */
  readonly zones: readonly string[];
}

/** `PUT /clock/settings`: the whole list of extra zones. */
export interface ClockSettingsUpdate {
  readonly zones: readonly string[];
}
