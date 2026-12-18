export const LOCAL_KIND_PROVIDER_SLUGS: Readonly<{ ollama: "ollama"; lmstudio: "lmstudio"; llamacpp: "llamacpp" }>;
export const LOCAL_KIND_PROVIDER_NAMES: Readonly<Record<string, string>>;
export const LOCAL_ROW_PROVIDER_PREFIX: "local-";
export function isLocalProviderSlug(slug: string): boolean;
export function splitLocalModelId(modelId: string): { readonly slug: string; readonly model: string } | null;
export function isLocalModelId(harness: string, model: string): boolean;
export function isLocalCanonicalModel(fullId: string): boolean;
