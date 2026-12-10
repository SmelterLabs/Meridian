/** Bridge-owned settings and result of a Runtime restart restore pass. */
export interface SeatRestoreSettings {
  readonly enabled: boolean;
}

export interface SeatRestoreEntry {
  readonly manifestId: string;
  readonly projectFolder?: string;
  readonly seatId?: string;
  readonly outcome: "pending" | "restored" | "skipped" | "failed";
  readonly reason?: string;
  readonly sessionId?: string;
}

export interface SeatRestoreRecord {
  readonly runtimeId: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly entries: readonly SeatRestoreEntry[];
}

export interface SeatRestoreStatus {
  readonly settings: SeatRestoreSettings;
  readonly lastRestore: SeatRestoreRecord | null;
}
