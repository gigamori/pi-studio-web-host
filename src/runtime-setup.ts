// runtime-setup.ts — the start-up the extension does in activate(), for both starts of the host:
// the global TUI theme extensions draw with (dark: the page is dark), the bundled OAuth flows and
// the Bedrock loader (dist/bedrock.cjs, which this package's build writes next to web-host.cjs).

import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { registerBundledBedrockProvider } from "pi-studio/src/bedrock/loader.ts";
import { setUiThemeKind, uiTheme } from "pi-studio/src/tui-theme.ts";

export function setUpRuntime(): void {
  const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");
  const globalScope = globalThis as Record<symbol, unknown>;
  if (!globalScope[themeKey]) globalScope[themeKey] = uiTheme;
  setUiThemeKind("dark");
  registerBunOAuthFlows();
  registerBundledBedrockProvider();
}
