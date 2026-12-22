import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { ensureIcons } from './generate-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const firefoxDistDir = path.join(rootDir, 'dist-firefox');
const publicIconsDir = path.join(rootDir, 'public', 'icons');

function createBaseManifest() {
  return {
    manifest_version: 3,
    name: 'Qwen Chinese-to-English Translator',
    short_name: 'Qwen Translator',
    version: '1.0.0',
    description:
      'Cross-platform local Chinese-to-English document & webpage translator powered by Qwen2.5-7B-Instruct (Ollama / llama.cpp).',
    icons: {
      16: 'icons/icon-16.png',
      32: 'icons/icon-32.png',
      48: 'icons/icon-48.png',
      128: 'icons/icon-128.png'
    },
    action: {
      default_popup: 'popup.html',
      default_title: 'Qwen Chinese-to-English Translator',
      default_icon: {
        16: 'icons/icon-16.png',
        32: 'icons/icon-32.png',
        48: 'icons/icon-48.png',
        128: 'icons/icon-128.png'
      }
    },
    host_permissions: ['http://*/*', 'https://*/*'],
    content_scripts: [
      {
        matches: ['<all_urls>'],
        js: ['content.js'],
        run_at: 'document_idle'
      }
    ]
  };
}

function writeChromiumManifest(targetDir) {
  const manifest = {
    ...createBaseManifest(),
    permissions: ['storage', 'activeTab', 'contextMenus', 'sidePanel', 'scripting'],
    side_panel: {
      default_path: 'sidepanel.html'
    },
    background: {
      service_worker: 'background.js'
    }
  };
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

function writeFirefoxManifest(targetDir) {
  const manifest = {
    ...createBaseManifest(),
    permissions: ['storage', 'activeTab', 'contextMenus', 'scripting'],
    sidebar_action: {
      default_panel: 'sidepanel.html',
      default_title: 'Qwen Translator',
      default_icon: {
        32: 'icons/icon-32.png',
        48: 'icons/icon-48.png'
      }
    },
    background: {
      scripts: ['background.js']
    },
    browser_specific_settings: {
      gecko: {
        id: 'qwen-zh-en-translator@local.dev',
        strict_min_version: '121.0'
      },
      gecko_android: {
        strict_min_version: '121.0'
      }
    }
  };
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

async function runBuild() {
  ensureIcons(publicIconsDir);

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.rmSync(firefoxDistDir, { recursive: true, force: true });

  // 1. Build popup.html & sidepanel.html (React + Tailwind CSS)
  await build({
    root: rootDir,
    configFile: false,
    base: './',
    plugins: [react(), tailwindcss()],
    build: {
      outDir: distDir,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          popup: path.join(rootDir, 'popup.html'),
          sidepanel: path.join(rootDir, 'sidepanel.html')
        }
      }
    }
  });

  // 2. Build MV3 background service worker / event page as self-contained IIFE
  await build({
    root: rootDir,
    configFile: false,
    plugins: [],
    publicDir: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production')
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(rootDir, 'src', 'background', 'index.ts'),
        name: 'QwenTranslatorBackground',
        formats: ['iife'],
        fileName: () => 'background.js'
      }
    }
  });

  // 3. Build content script (Shadow DOM + React overlay + DOM extractor) as self-contained IIFE
  await build({
    root: rootDir,
    configFile: false,
    plugins: [react()],
    publicDir: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production')
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(rootDir, 'src', 'content', 'index.tsx'),
        name: 'QwenTranslatorContent',
        formats: ['iife'],
        fileName: () => 'content.js'
      }
    }
  });

  // 4. Emit Chromium MV3 manifest in dist/
  writeChromiumManifest(distDir);

  // 5. Copy bundle and emit Firefox Desktop + Android MV3 manifest in dist-firefox/
  fs.cpSync(distDir, firefoxDistDir, { recursive: true });
  writeFirefoxManifest(firefoxDistDir);

  console.log('Extension built cleanly -> dist/ (Chromium/Edge/Brave/Kiwi) and dist-firefox/ (Firefox/Android)');
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
