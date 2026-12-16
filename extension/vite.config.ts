import { defineConfig, loadEnv, type Plugin } from 'vite';
import { resolve } from 'node:path';

// Three builds into the same dist/ (see package.json "build"):
//   pages      - popup.html + rate.html + manifest.json + public/ (empties dist)
//   background - service worker, one ES module
//   content    - content script, one IIFE file (content scripts can't load ES modules)

function manifestPlugin(apiUrl: string): Plugin {
  const apiOrigin = new URL(apiUrl).origin;
  return {
    name: 'lumen-manifest',
    generateBundle() {
      const manifest = {
        manifest_version: 3,
        name: 'LUMEN — movie tracker',
        version: '0.1.0',
        description:
          'Notices when you watch a movie on any site and offers to track it in LUMEN.',
        icons: { '128': 'icon.png' },
        action: { default_popup: 'popup.html', default_icon: { '128': 'icon.png' } },
        background: { service_worker: 'background.js', type: 'module' },
        permissions: ['storage', 'alarms', 'notifications', 'activeTab'],
        // Only the LUMEN backend- the content script runs everywhere, but
        // never talks to any server itself.
        host_permissions: [`${apiOrigin}/*`],
        content_scripts: [
          {
            matches: ['<all_urls>'],
            js: ['content.js'],
            all_frames: true,
            run_at: 'document_idle',
          },
        ],
      };
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: JSON.stringify(manifest, null, 2),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiUrl = env.VITE_API_URL || 'http://localhost:3000';

  if (mode === 'content' || mode === 'background') {
    return {
      define: { 'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl) },
      publicDir: false,
      build: {
        outDir: 'dist',
        emptyOutDir: false,
        lib: {
          entry: resolve(
            import.meta.dirname,
            mode === 'content' ? 'src/content/index.ts' : 'src/background.ts',
          ),
          formats: [mode === 'content' ? 'iife' : 'es'],
          name: 'LumenContent',
          fileName: () => `${mode}.js`,
        },
      },
    };
  }

  return {
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl) },
    plugins: [manifestPlugin(apiUrl)],
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: {
          popup: resolve(import.meta.dirname, 'popup.html'),
          rate: resolve(import.meta.dirname, 'rate.html'),
        },
      },
    },
  };
});
