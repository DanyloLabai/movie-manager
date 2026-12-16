import { defineConfig, loadEnv, type Plugin } from 'vite';
import { resolve } from 'node:path';

// Three builds per browser into the same output dir (see package.json):
//   pages      - popup.html + rate.html + manifest.json + public/ (empties the dir)
//   background - background script, one ES module
//   content    - content script, one IIFE file (content scripts can't load ES modules)
// The mode is "<part>" for Chrome (dist/) or "<part>-firefox" for Firefox (dist-firefox/).

type Target = 'chrome' | 'firefox';

// Permanent add-on ID on addons.mozilla.org- it can't change after the first upload.
const DEFAULT_GECKO_ID = 'lumen@movietracker.ink';

function buildManifest(target: Target, apiOrigin: string, geckoId: string) {
  const base = {
    manifest_version: 3,
    name: 'LUMEN — movie tracker',
    version: '0.1.0',
    description:
      'Notices when you watch a movie on any site and offers to track it in LUMEN.',
    icons: {
      '16': 'icon-16.png',
      '48': 'icon-48.png',
      '96': 'icon-96.png',
      '128': 'icon-128.png',
    },
    action: {
      default_popup: 'popup.html',
      default_icon: { '16': 'icon-16.png', '32': 'icon-32.png' },
    },
    permissions: ['storage', 'alarms', 'notifications', 'activeTab'],
    // Only the LUMEN backend- the content script runs everywhere, but never
    // talks to any server itself.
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

  if (target === 'chrome') {
    return {
      ...base,
      background: { service_worker: 'background.js', type: 'module' },
    };
  }

  return {
    ...base,
    // Firefox runs MV3 backgrounds as (non-persistent) scripts, not service workers.
    background: { scripts: ['background.js'], type: 'module' },
    browser_specific_settings: {
      gecko: {
        id: geckoId,
        strict_min_version: '142.0',
        // Data that leaves the browser: login credentials, the page title
        // (website content) and the site's hostname (browsing activity).
        data_collection_permissions: {
          required: ['authenticationInfo', 'websiteContent', 'browsingActivity'],
        },
      },
    },
  };
}

function manifestPlugin(target: Target, apiUrl: string, geckoId: string): Plugin {
  return {
    name: 'lumen-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: JSON.stringify(
          buildManifest(target, new URL(apiUrl).origin, geckoId),
          null,
          2,
        ),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const [part, targetSuffix] = mode.split('-');
  const target: Target = targetSuffix === 'firefox' ? 'firefox' : 'chrome';
  const outDir = target === 'firefox' ? 'dist-firefox' : 'dist';
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiUrl = env.VITE_API_URL || 'http://localhost:3000';
  const geckoId = env.VITE_GECKO_ID || DEFAULT_GECKO_ID;
  const define = { 'import.meta.env.VITE_API_URL': JSON.stringify(apiUrl) };

  if (part === 'content' || part === 'background') {
    return {
      define,
      publicDir: false,
      build: {
        outDir,
        emptyOutDir: false,
        lib: {
          entry: resolve(
            import.meta.dirname,
            part === 'content' ? 'src/content/index.ts' : 'src/background.ts',
          ),
          formats: [part === 'content' ? 'iife' : 'es'],
          name: 'LumenContent',
          fileName: () => `${part}.js`,
        },
      },
    };
  }

  return {
    define,
    plugins: [manifestPlugin(target, apiUrl, geckoId)],
    build: {
      outDir,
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
