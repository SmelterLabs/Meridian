export declare const LOCAL_MODEL_HARNESS: "opencode";
export declare const LOCAL_DEFAULT_PROVIDER_IDS: readonly string[];
export declare const LOCAL_ENDPOINT_PROVIDER_PREFIX: "local-";
export declare function localProviderIdForEndpoint(endpointId: string): string;
export declare function isLocalProviderId(providerId: string | null | undefined): boolean;
export declare function parseLocalModel(model: string | null | undefined): { providerId: string; modelId: string } | null;
export declare function isLocalModel(harness: string | null | undefined, model: string | null | undefined): boolean;
export declare function parseLocalModelId(canonicalId: string | null | undefined): { providerId: string; modelId: string } | null;
export declare function localModelId(providerId: string, modelId: string): string;
