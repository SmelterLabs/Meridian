export interface TestComputerConfig {
  host: string;
  memoryGb: number;
  keepFreeMemoryGb: number;
  diskGb: number;
  minFreeDiskGb: number;
  jobMemoryGb: number;
}

export function capacityStatus(): { limit: number; waiting: string[]; running: string[] };
export function remoteStatus(): { waiting: string[]; running: string[] };
export function isWaiting(folder: string): boolean;
export function setCapacity(limit: number): void;
export function acquireCapacity(signal?: AbortSignal): Promise<() => void>;
export function insideSuite(): boolean;
export function runSuite(
  argv: string[],
  options?: {
    elsewhere?: boolean;
    cwd?: string;
    env?: Record<string, string>;
    onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
    signal?: AbortSignal;
    onFallback?: () => void;
  },
): Promise<number>;
export function resolveSshBin(env?: NodeJS.ProcessEnv): string;
export function readTestComputer(dir?: string): TestComputerConfig | null;
export function toLf(text: string): string;
export function standardImageTag(dockerfile?: string): string;
export function readTaskSetup(repoRoot: string): string[];
export const STANDARD_IMAGE_DOCKERFILE: string;
