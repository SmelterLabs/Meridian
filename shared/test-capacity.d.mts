export function capacityStatus(): { limit: number; waiting: string[]; running: string[] };
export function isWaiting(folder: string): boolean;
export function setCapacity(limit: number): void;
export function acquireCapacity(signal?: AbortSignal): Promise<() => void>;
export function insideSuite(): boolean;
export function runSuite(argv: string[]): Promise<number>;
