/**
 * OpenRouter privacy routing for the managed OpenClaw runtime.
 *
 * Every provider-backed call the node makes (including `llm-task` mail
 * classification) goes through OpenRouter, which by default may route a
 * request to any upstream provider, including ones that retain or train on
 * prompts. OpenRouter exposes per-request provider routing preferences in the
 * `provider` field of the request body; this module renders that block from
 * the node's `openrouter.privacy` config.
 *
 * OpenClaw reads `agents.defaults.models["openrouter/<model>"].params`. For an
 * agent turn its OpenRouter plugin (2026.8: `wrapOpenRouterProviderStream`)
 * copies `params.provider` into the request body. `llm-task` takes another path
 * in 2026.8, on which the packaged plugin applies no params at all, so node
 * patches the runtime it installs (`runtime-patches.ts`) to cover it.
 * `compat.openRouterRouting` in the config is no substitute: OpenClaw honours it
 * only for a base URL other than OpenRouter's own.
 *
 * What is really sent is checked in CI against the installed gateway, for both
 * kinds of request (`scripts/ci/verify-openrouter-routing.sh`).
 *
 * The strict profile below is the DEFAULT; operators must opt out explicitly.
 */

export type OpenRouterDataCollection = "deny" | "allow";

export type OpenRouterPrivacyConfig = {
  /** Restrict to endpoints that honour OpenRouter's zero-data-retention policy. */
  zdr: boolean;
  /** Exclude providers that may collect / train on prompts. */
  dataCollection: OpenRouterDataCollection;
  /** Allow OpenRouter to fall back to providers outside the preferred/filtered set. */
  allowFallbacks: boolean;
  /** Optional provider allowlist (OpenRouter provider slugs, e.g. "together"). */
  only?: string[];
};

export type OpenRouterPrivacyInput = Partial<{
  zdr: unknown;
  dataCollection: unknown;
  allowFallbacks: unknown;
  only: unknown;
}>;

/** OpenRouter `provider` routing block as sent in the request body. */
export type OpenRouterProviderRouting = {
  data_collection: OpenRouterDataCollection;
  zdr: boolean;
  allow_fallbacks: boolean;
  only?: string[];
};

export const DEFAULT_OPENROUTER_PRIVACY: Readonly<OpenRouterPrivacyConfig> = Object.freeze({
  zdr: true,
  dataCollection: "deny",
  allowFallbacks: false,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeOnly = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const deduped = Array.from(new Set(entries));
  return deduped.length === 0 ? undefined : deduped;
};

/**
 * Resolve an `openrouter.privacy` block (install request or persisted node
 * config) into a fully-populated config. Unknown / malformed values fall back
 * to the strict defaults, so a corrupted config never silently weakens
 * routing.
 */
export const resolveOpenRouterPrivacy = (input: unknown): OpenRouterPrivacyConfig => {
  const raw: OpenRouterPrivacyInput = isRecord(input) ? input : {};
  const only = normalizeOnly(raw.only);
  return {
    zdr: typeof raw.zdr === "boolean" ? raw.zdr : DEFAULT_OPENROUTER_PRIVACY.zdr,
    dataCollection:
      raw.dataCollection === "allow" || raw.dataCollection === "deny"
        ? raw.dataCollection
        : DEFAULT_OPENROUTER_PRIVACY.dataCollection,
    allowFallbacks:
      typeof raw.allowFallbacks === "boolean"
        ? raw.allowFallbacks
        : DEFAULT_OPENROUTER_PRIVACY.allowFallbacks,
    ...(only === undefined ? {} : { only }),
  };
};

/**
 * Apply a post-install update onto the current block. Fields the update
 * omits keep their current value, so an allow-list survives a change to the
 * other fields; an empty `only` clears the allow-list.
 */
export const mergeOpenRouterPrivacy = (
  current: OpenRouterPrivacyConfig,
  update: OpenRouterPrivacyInput,
): OpenRouterPrivacyConfig =>
  resolveOpenRouterPrivacy({
    ...current,
    ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)),
  });

export const sameOpenRouterPrivacy = (
  left: OpenRouterPrivacyConfig,
  right: OpenRouterPrivacyConfig,
): boolean =>
  JSON.stringify(buildOpenRouterProviderRouting(left)) ===
  JSON.stringify(buildOpenRouterProviderRouting(right));

/** Render the OpenRouter request-body `provider` block. */
export const buildOpenRouterProviderRouting = (
  privacy: OpenRouterPrivacyConfig,
): OpenRouterProviderRouting => ({
  data_collection: privacy.dataCollection,
  zdr: privacy.zdr,
  allow_fallbacks: privacy.allowFallbacks,
  ...(privacy.only === undefined ? {} : { only: [...privacy.only] }),
});

/**
 * Render the `agents.defaults.models` entry OpenClaw needs so the routing
 * block reaches every request for the configured OpenRouter model
 * (`agents.defaults.models["openrouter/<model>"].params.provider`).
 */
export const buildOpenClawOpenRouterModelParams = (
  model: string,
  privacy: OpenRouterPrivacyConfig,
): Record<string, { params: { provider: OpenRouterProviderRouting } }> => {
  const bareModel = model.replace(/^openrouter\//i, "");
  return {
    [`openrouter/${bareModel}`]: {
      params: {
        provider: buildOpenRouterProviderRouting(privacy),
      },
    },
  };
};

/**
 * Render the full `agents.defaults.models` map for every model in use.
 *
 * OpenClaw looks the params up by the model a call actually runs on
 * (`resolveExtraParams()` keys on `<provider>/<model>`), so the default model
 * alone is not enough: an agent pinned to its own model (`agents.list[].model`)
 * would otherwise reach OpenRouter without the routing block. `modelRefs` are
 * the OpenClaw model refs in use (`agents.defaults.model` plus each
 * `agents.list[].model`). Every `openrouter/...` ref gets the routing block
 * once; other providers are left alone. Params already present on an entry
 * in `existing` (the previously rendered map) are kept; only `params.provider`
 * is replaced, since the node owns it through `openrouter.privacy`.
 */
export const buildOpenClawOpenRouterModelsParams = (
  modelRefs: readonly string[],
  privacy: OpenRouterPrivacyConfig,
  existing?: unknown,
): Record<string, Record<string, unknown>> => {
  const previous = isRecord(existing) ? existing : {};
  const models: Record<string, Record<string, unknown>> = {};
  for (const ref of modelRefs) {
    const isOpenRouter = /^openrouter\//i.test(ref);
    const key = isOpenRouter ? ref.replace(/^openrouter\//i, "openrouter/") : ref;
    const previousEntry = previous[key];
    const entry = isRecord(previousEntry) ? { ...previousEntry } : {};
    if (isOpenRouter) {
      entry.params = {
        ...(isRecord(entry.params) ? entry.params : {}),
        provider: buildOpenRouterProviderRouting(privacy),
      };
    }
    if (Object.keys(entry).length > 0) {
      models[key] = entry;
    }
  }
  return models;
};
