import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { renderAppearanceBootstrapScript } from './src/appearance/theme.ts';
import { PHONE_MEDIA_QUERY } from './src/lib/phone.ts';

const configRoot = dirname(fileURLToPath(import.meta.url));
const packagesRoot = resolve(configRoot, '../packages');

function pdfResources(): Plugin {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('pdfjs-dist/package.json');
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
  const base = `assets/pdfjs-${version}/`;
  const directories = ['cmaps', 'standard_fonts', 'iccs', 'wasm'];
  const files = new Map<string, string>();
  for (const directory of directories) {
    const dir = join(dirname(manifest), directory);
    for (const name of readdirSync(dir)) {
      // Keep upstream notices with each resource. Helvetica uses Chromium's
      // system fallback in place of the legacy GPL Liberation font bundle.
      if (name.startsWith('Liberation') || name === 'LICENSE_LIBERATION' || /quickjs/i.test(name)) continue;
      files.set(`${base}${directory}/${name}`, join(dir, name));
    }
  }
  return {
    name: 'outpost-pdf-resources',
    config: () => ({ define: { __PDF_RESOURCE_BASE__: JSON.stringify('/' + base) } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = request.url?.slice(1) ?? '';
        const file = files.get(asset);
        if (!file) return next();
        response.setHeader('Content-Type', asset.endsWith('.wasm') ? 'application/wasm' :
          asset.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        response.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
      }
    },
  };
}

function collectLocalCssImports(cssFile: string, webRoot: string, seen = new Set<string>()): string[] {
  const abs = resolve(cssFile);
  if (seen.has(abs) || !existsSync(abs)) return [];
  seen.add(abs);
  const stripped = readFileSync(abs, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const results: string[] = [];
  const importRe = /@import\s+(?:url\(\s*(?:(['"])([^'"]+)\1|([^)\s'"]+))\s*\)|(['"])([^'"]+)\4)/g;
  for (const match of stripped.matchAll(importRe)) {
    const specifier = match[2] ?? match[3] ?? match[5];
    if (!specifier) continue;
    let target: string;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      target = resolve(dirname(abs), specifier);
    } else if (specifier.startsWith('/src/')) {
      target = resolve(webRoot, specifier.slice(1));
    } else {
      continue;
    }
    if (!existsSync(target)) continue;
    const relTarget = relative(webRoot, target).replaceAll('\\', '/');
    if (relTarget.startsWith('..')) continue;
    results.push(relTarget);
    results.push(...collectLocalCssImports(target, webRoot, seen));
  }
  return results;
}

function normalizeModuleId(id: string, webRoot: string): string | null {
  if (id.startsWith('\0')) return null;
  const clean = id.split('?')[0] ?? '';
  if (!clean) return null;
  return relative(webRoot, clean).replaceAll('\\', '/');
}

function bundleModules(): Plugin {
  let webRoot = process.cwd();
  return {
    name: 'outpost-bundle-modules',
    apply: 'build',
    configResolved(config) {
      webRoot = config.root;
    },
    generateBundle(_options, bundle) {
      const chunks: Record<string, { moduleIds: string[]; imports: string[]; css: string[] }> = {};
      for (const fileName of Object.keys(bundle).sort()) {
        const item = bundle[fileName];
        if (!item || item.type !== 'chunk') continue;
        const moduleIds = new Set<string>();
        for (const rawId of item.moduleIds) {
          const rel = normalizeModuleId(rawId, webRoot);
          if (!rel) continue;
          moduleIds.add(rel);
          if (rel.startsWith('src/') && rel.endsWith('.css')) {
            const cleanPath = rawId.split('?')[0] ?? '';
            for (const cssImp of collectLocalCssImports(cleanPath, webRoot)) {
              moduleIds.add(cssImp);
            }
          }
        }
        chunks[fileName] = {
          moduleIds: [...moduleIds].sort(),
          imports: [...item.imports].sort(),
          css: [...(item.viteMetadata?.importedCss ?? [])].sort(),
        };
      }

      const modules: Record<string, { importedIds: string[] }> = {};
      for (const rawId of [...this.getModuleIds()].sort()) {
        const rel = normalizeModuleId(rawId, webRoot);
        if (!rel || (!rel.startsWith('src/') && !rel.startsWith('../packages/'))) continue;
        const info = this.getModuleInfo(rawId);
        const importedIds = new Set<string>();
        for (const rawImp of info?.importedIds ?? []) {
          const impRel = normalizeModuleId(rawImp, webRoot);
          if (impRel && impRel !== rel) importedIds.add(impRel);
        }
        if (rel.endsWith('.css')) {
          const cleanPath = rawId.split('?')[0] ?? '';
          for (const cssImp of collectLocalCssImports(cleanPath, webRoot)) {
            if (cssImp !== rel) importedIds.add(cssImp);
          }
        }
        modules[rel] = { importedIds: [...importedIds].sort() };
      }

      this.emitFile({
        type: 'asset',
        fileName: '.vite/bundle-modules.json',
        source: JSON.stringify({ chunks, modules }, null, 2) + '\n',
      });
    },
  };
}

const devBackend = process.env.OUTPOST_DEV_BACKEND ?? 'http://127.0.0.1:8080';
const devHost = process.env.OUTPOST_DEV_HOST ?? '';
const devHostName = /[a-z]/i.test(devHost) && devHost !== 'auto' && devHost !== 'localhost' ? devHost : '';
// `make dev` serves HTTPS with a certificate its runner keeps. Without these,
// `npm run dev` answers plain HTTP.
const devTLSCert = process.env.OUTPOST_DEV_TLS_CERT;
const devTLSKey = process.env.OUTPOST_DEV_TLS_KEY;
const backendPaths = ['/api', '/dav', '/.well-known/caldav', '/.well-known/carddav', '/healthz', '/readyz'];

// The backend behind Vite is plain HTTP on loopback. These headers tell it how
// each request reached Vite, so a page opened at any name the certificate
// covers passes the origin check. They are set here, never passed on from the
// browser, and a backend reads them only from a proxy it is told to trust
// (`OUTPOST_TRUSTED_PROXIES`, which `make dev` sets).
const forwardClient: ProxyOptions['configure'] = (proxy) => {
  proxy.on('proxyReq', (proxyReq, req) => {
    proxyReq.setHeader('X-Forwarded-Proto', devTLSCert && devTLSKey ? 'https' : 'http');
    proxyReq.removeHeader('X-Forwarded-Host');
    if (req.socket.remoteAddress) {
      proxyReq.setHeader('X-Forwarded-For', req.socket.remoteAddress);
    } else {
      proxyReq.removeHeader('X-Forwarded-For');
    }
  });
  // Strip HSTS on proxied responses so `make dev` never pins HTTPS on a Mac's LAN hostname.
  proxy.on('proxyRes', (proxyRes) => {
    delete proxyRes.headers['strict-transport-security'];
  });
};

function appearanceBootstrap(): Plugin {
  const renderScript = () => renderAppearanceBootstrapScript(PHONE_MEDIA_QUERY);
  const devPath = '/appearance-bootstrap.js';
  let isBuild = false;
  let buildFileName = '';
  let buildSource = '';

  return {
    name: 'outpost-appearance-bootstrap',
    configResolved(config) {
      isBuild = config.command === 'build';
      if (isBuild) {
        buildSource = renderScript();
        const hash = createHash('sha256').update(buildSource).digest('hex').slice(0, 8);
        buildFileName = `assets/appearance-bootstrap-${hash}.js`;
      }
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const urlPath = request.url?.split('?')[0];
        if (urlPath !== devPath) return next();
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        response.setHeader('Cache-Control', 'no-cache');
        response.end(renderScript());
      });
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const src = isBuild ? `/${buildFileName}` : devPath;
        return html.replace('<!-- appearance-bootstrap -->', `<script src="${src}"></script>`);
      },
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: buildFileName,
        source: buildSource,
      });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    pdfResources(),
    bundleModules(),
    appearanceBootstrap(),
  ],
  resolve: {
    alias: [
      {
        find: /^emojibase-data\/(.*)$/,
        replacement: resolve(configRoot, 'node_modules/emojibase-data/$1'),
      },
    ],
    dedupe: [
      '@codemirror/autocomplete',
      '@codemirror/commands',
      '@codemirror/lang-markdown',
      '@codemirror/lang-yaml',
      '@codemirror/language',
      '@codemirror/search',
      '@codemirror/state',
      '@codemirror/view',
      '@lezer/common',
      '@lezer/highlight',
      '@lezer/lr',
      '@lezer/markdown',
      '@tanstack/react-query',
      '@tiptap/core',
      '@tiptap/pm',
      '@tiptap/react',
      '@tiptap/starter-kit',
      'openapi-fetch',
      'unicode-case-folding',
    ],
  },
  optimizeDeps: {
    exclude: [
      '@outpost/api-client',
      '@outpost/mail-composer-core',
      '@outpost/notes-editor-core',
      '@outpost/tasks-quick-add',
    ],
  },
  build: {
    outDir: 'build',
    manifest: true,
    assetsInlineLimit: 0,
    license: { fileName: 'third-party-licenses.md' },
  },
  server: {
    fs: {
      allow: [configRoot, packagesRoot],
    },
    https: devTLSCert && devTLSKey ? { cert: readFileSync(devTLSCert), key: readFileSync(devTLSKey) } : undefined,
    // Vite answers IP addresses and localhost by default. A dev address with a
    // name (`OUTPOST_DEV_HOST`, set by `make dev`) has to be allowed here.
    allowedHosts: devHostName ? [devHostName] : undefined,
    // Everything the Go server answers outside the SPA goes to the backend, so
    // CalDAV and CardDAV clients and health checks work at the dev address.
    // The Host header is passed on unchanged: the backend compares it with the
    // absolute URLs that CalDAV and CardDAV clients send.
    proxy: Object.fromEntries(
      backendPaths.map((path) => [path, { target: devBackend, changeOrigin: false, configure: forwardClient }]),
    ),
  },
});
