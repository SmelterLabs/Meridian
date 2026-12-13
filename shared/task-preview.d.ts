export const DRAFT_READY: string;
export function taskPreview(prompt: string, fallback: string): string;
export function parseTaskStep(title: string): {
  name: string; label: string; number: number; letter: string; description: string;
} | null;
