import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Gentic Browser AI',
    minimum_chrome_version: '142',
    permissions: ['sidePanel', 'debugger', 'storage', 'tabs'],
    host_permissions: ['https://ai-gateway.vercel.sh/*'],
    action: { default_title: 'Open agent sidebar' },
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
    },
  },
});
