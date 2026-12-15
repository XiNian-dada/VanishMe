import { defineConfig } from 'vite';
import { build } from 'esbuild';
import { resolve } from 'path';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { readFileSync, writeFileSync } from 'node:fs';
import { buildManifest } from './scripts/build-manifest.mjs';

const TARGET_BROWSER = process.env.TARGET_BROWSER === 'firefox' ? 'firefox' : 'chrome';
const outDir = TARGET_BROWSER === 'firefox' ? 'dist-firefox' : 'dist';

export default defineConfig({
  plugins: [
    {
      name: 'standalone-content-scripts',
      async closeBundle() {
        writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(buildManifest(JSON.parse(readFileSync('manifest.json', 'utf8')), TARGET_BROWSER), null, 2));
        // Manifest content scripts require self-contained classic scripts.
        await build({
          entryPoints: ['src/content/content.ts', 'src/injected/injected.ts'],
          outdir: outDir, outbase: 'src', bundle: true, format: 'iife', target: 'es2020'
        });
      }
    },
    viteStaticCopy({
      targets: [
        {
          src: 'public/icons/*',
          dest: 'icons'
        },
        {
          src: 'src/popup/popup.html',
          dest: 'popup',
          rename: 'popup.html'
        },
        {
          src: 'src/options/options.html',
          dest: 'options',
          rename: 'options.html'
        },
        {
          src: 'src/leak-test/leak-test.html',
          dest: 'leak-test',
          rename: 'leak-test.html'
        },
        {
          src: 'test-geolocation.html',
          dest: '.'
        },
        {
          src: 'test-language.html',
          dest: '.'
        }
      ]
    })
  ],
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: {
      input: {
        'background/service-worker': resolve(__dirname, 'src/background/service-worker.ts'),
        'popup/popup': resolve(__dirname, 'src/popup/popup.ts'),
        'options/options': resolve(__dirname, 'src/options/options.ts'),
        'leak-test/leak-test': resolve(__dirname, 'src/leak-test/leak-test.ts'),
        'leak-test/native-snapshot': resolve(__dirname, 'src/leak-test/native-snapshot.ts')
      },
      output: {
        entryFileNames: '[name].js',
        assetFileNames: (assetInfo) => {
          const name = assetInfo.name || '';
          if (name.endsWith('.css')) {
            if (name.includes('popup')) return 'popup/popup.css';
            if (name.includes('options')) return 'options/options.css';
            if (name.includes('leak-test')) return 'leak-test/leak-test.css';
          }
          return 'assets/[name].[hash][extname]';
        }
      },
      // Prevent automatic code splitting by not sharing modules
      preserveEntrySignatures: 'strict'
    },
    target: 'esnext',
    minify: false,
    // Force Rollup to inline shared code instead of creating chunks
    commonjsOptions: {
      transformMixedEsModules: true
    }
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    }
  }
});
