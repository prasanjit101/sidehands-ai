import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  // `wxt build --mode e2e` builds a separate test bundle (exposes a test seam; spec §16).
  outDirTemplate: '{{browser}}-mv{{manifestVersion}}{{modeSuffix}}',
  hooks: {
    // No global panel (spec §12.3): WXT adds side_panel.default_path for the sidepanel entrypoint, which would make the
    // panel exist for every tab until the worker's setOptions({enabled:false}) runs. The panel exists only through the
    // per-tab setOptions on the action click.
    'build:manifestGenerated': (_wxt, manifest) => {
      delete manifest.side_panel;
    },
  },
  manifest: {
    name: 'Sidehands AI',
    // Kept under Chrome's 132-character manifest description limit; the store listing has its own, longer text.
    description:
      'An AI agent in a sidebar bound to one tab. It inspects and operates that tab while you work in others. Bring your own key.',
    homepage_url: 'https://github.com/prasanjit101/sidehands-ai',
    minimum_chrome_version: '142',
    permissions: ['sidePanel', 'debugger', 'storage', 'tabs', 'tabGroups'],
    // Attention notifications are opt-in from Settings (spec §10, §12.1); the toggle requests this permission.
    optional_permissions: ['notifications'],
    // The model providers (spec §7.2, §13); lib/engine/gateway-fetch.ts limits each conversation to its own one.
    host_permissions: ['https://ai-gateway.vercel.sh/*', 'https://openrouter.ai/*', 'https://opencode.ai/*'],
    action: { default_title: 'Open agent sidebar' },
    content_security_policy: {
      extension_pages:
        "script-src 'self'; object-src 'self'; connect-src 'self' https://ai-gateway.vercel.sh https://openrouter.ai https://opencode.ai;",
    },
  },
});
