/**
 * Types for `model-display.js` (hand-written; plain JavaScript ES module so
 * Bridge tsc and UI Vite both import it with no build step).
 */

export interface ModelDisplayTableEntry {
  readonly id: string;
  readonly label: string;
  readonly aliases?: readonly string[];
}

export interface ModelDisplayHarnessTable {
  readonly models: readonly ModelDisplayTableEntry[];
  readonly legacy?: Readonly<Record<string, string>>;
}

export interface ModelDisplayTable {
  readonly harnesses: Readonly<Record<string, ModelDisplayHarnessTable>>;
}

export interface FormatModelOptions {
  readonly provider?: string | null | undefined;
  readonly preferredLabel?: string | null | undefined;
  readonly includeFamilyPrefix?: boolean | undefined;
}

export declare const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>>;

export declare function isWordToken(token: string): boolean;

export declare function modelSegment(id: string): string;

export declare function modelTokens(id: string): string[];

export declare function humaniseToken(token: string): string;

export declare function parseCanonicalModelId(
  raw: string | null | undefined,
): { provider: string | null; modelId: string };

export declare function providerDisplayName(
  providerOrModelId: string | null | undefined,
  fallback?: string,
): string;

export declare function humanizeModelId(
  id: string | null | undefined,
  options?: { readonly provider?: string | null | undefined },
): string | null;

export declare function lookupSharedModel(
  modelsTable: ModelDisplayTable | null | undefined,
  provider: string | null | undefined,
  rawModelId: string,
): { harness: string; id: string; label: string; exact: boolean } | null;

export declare function formatModelDisplayName(
  modelsTable: ModelDisplayTable | null | undefined,
  rawId: string | null | undefined,
  options?: FormatModelOptions,
): string;

export declare function formatProviderModelLabel(
  modelsTable: ModelDisplayTable | null | undefined,
  rawId: string | null | undefined,
  options?: Omit<FormatModelOptions, "includeFamilyPrefix">,
): string;
