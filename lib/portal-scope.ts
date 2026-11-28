declare const __BB_PLUGIN_ID__: string | undefined;

const FALLBACK_PLUGIN_ID = "floating-terminal";

export function resolvedPluginId(): string {
  return typeof __BB_PLUGIN_ID__ === "string" && __BB_PLUGIN_ID__ !== ""
    ? __BB_PLUGIN_ID__
    : FALLBACK_PLUGIN_ID;
}

/** Attributes required on any root element so plugin-scoped Tailwind CSS applies. */
export function rootScopeAttributes(): {
  "data-bb-plugin-root": "";
  "data-bb-plugin": string;
} {
  return {
    "data-bb-plugin-root": "",
    "data-bb-plugin": resolvedPluginId(),
  };
}

export function usePortalScopeProps(): {
  "data-bb-portaled-overlay": "";
  "data-bb-plugin-root": "";
  "data-bb-plugin": string;
} {
  return {
    "data-bb-portaled-overlay": "",
    ...rootScopeAttributes(),
  };
}
