import { resolve } from 'node:path';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  // `wxt build --mode e2e` builds a separate test bundle (exposes a test seam; spec §16).
  outDirTemplate: '{{browser}}-mv{{manifestVersion}}{{modeSuffix}}',
  hooks: {
    // Package fx's engine WASM; lib/engine/fx.ts passes its URL explicitly (spec §7.1, §12.4).
    'build:publicAssets': (_wxt, files) => {
      files.push({ absoluteSrc: resolve('node_modules/libfx/fx-core.wasm'), relativeDest: 'fx-core.wasm' });
    },
  },
  manifest: {
    name: 'Gentic Browser AI',
    minimum_chrome_version: '142',
    permissions: ['sidePanel', 'debugger', 'storage', 'tabs'],
    optional_permissions: ['notifications'],
    host_permissions: ['https://ai-gateway.vercel.sh/*'],
    action: { default_title: 'Open agent sidebar' },
    content_security_policy: {
      extension_pages:
        "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; connect-src 'self' https://ai-gateway.vercel.sh;",
    },
  },
});
