// Orbit Site Klonlayıcı — Klonlanan statik siteyi Next.js (App Router, Node.js) projesine çevirir,
// bağımlılıklarını kurar ve yerel geliştirme sunucusunu yönetir.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');
const log = require('./log');

const SKIP_DIRS = new Set(['_orbit', 'node_modules', '.next']);
const SKIP_FILES = new Set(['_orbit-ozet.json']);
const RESERVED_SEGMENTS = new Set(['api', '_next']);
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const decodeEnt = (s) => String(s || '')
  .replace(/&(amp|quot|apos|#39|#38|#x26|lt|gt|nbsp);/gi, (_m, e) => ({
    amp: '&', quot: '"', apos: "'", '#39': "'", '#38': '&', '#x26': '&', lt: '<', gt: '>', nbsp: ' ',
  })[e.toLowerCase()]);

/** Saf yardımcılar (birim testleriyle doğrulanır) */
const NH = {
  /** Alan adından geçerli npm paket adı üretir */
  sanitizePkgName(host) {
    let n = String(host || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!n || /^[0-9.]/.test(n)) n = 'site-' + n;
    return n.replace(/-+$/, '').slice(0, 60) || 'orbit-site';
  },

  /** Yerel HTML yolundan tekil Next.js App Router rotası üretir */
  routeFor(localHtmlPath, usedRoutes = new Set()) {
    let p = String(localHtmlPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (p.toLowerCase() === 'index.html' || p.toLowerCase() === 'index.htm') {
      usedRoutes.add('/');
      return '/';
    }
    p = p.replace(/\/index\.html?$/i, '').replace(/\.html?$/i, '');
    const rawSegs = p.split('/').filter(Boolean);
    const segs = rawSegs.map((seg, idx) => {
      let clean = seg.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'sayfa';
      if (idx === 0 && RESERVED_SEGMENTS.has(clean.toLowerCase())) clean = 'p-' + clean;
      return clean;
    });
    const base = segs.length ? '/' + segs.join('/') : '/';
    let route = base;
    let i = 2;
    while (usedRoutes.has(route)) {
      route = base === '/' ? `/sayfa-${i++}` : `${base}-${i++}`;
    }
    usedRoutes.add(route);
    return route;
  },

  /** Satır içi CSS metnini React `style` nesnesine çevirir */
  cssTextToReactStyle(cssText) {
    const out = {};
    const parts = String(cssText || '').split(/;(?![^(]*\))/);
    for (const part of parts) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const rawKey = part.slice(0, idx).trim();
      const rawVal = part.slice(idx + 1).replace(/\s*!important\s*$/i, '').trim();
      if (!rawKey || !rawVal) continue;
      if (rawKey.startsWith('--')) {
        out[rawKey] = rawVal;
      } else {
        const key = rawKey.toLowerCase().replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
        out[key] = rawVal;
      }
    }
    return out;
  },

  /** Başlangıç etiketinden güvenli HTML/React özniteliklerini ayıklar */
  parseTagAttrs(openTag) {
    const out = {};
    if (!openTag) return out;
    const body = String(openTag).replace(/^<\w+\s*/i, '').replace(/\/?>$/, '');
    for (const m of body.matchAll(ATTR_RE)) {
      const name = m[1].toLowerCase();
      const val = decodeEnt(m[2] ?? m[3] ?? m[4] ?? '');
      if (name === 'lang' || name === 'dir' || name === 'id') {
        if (val) out[name] = val;
      } else if (name === 'class') {
        if (val) out.className = val;
      } else if (name === 'style') {
        const st = NH.cssTextToReactStyle(val);
        if (Object.keys(st).length) out.style = st;
      } else if (/^data-[a-z0-9-]+$/.test(name)) {
        out[name] = val;
      }
    }
    return out;
  },

  /** HTML belgesinden layout/page meta verilerini, head stillerini ve gövde HTML'ini çıkarır */
  extractPage(html) {
    const src = String(html || '');
    const htmlTag = src.match(/<html\b[^>]*>/i)?.[0] || '';
    const bodyTag = src.match(/<body\b[^>]*>/i)?.[0] || '';
    const htmlAttrs = NH.parseTagAttrs(htmlTag);
    const bodyAttrs = NH.parseTagAttrs(bodyTag);

    const headMatch = src.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
    const head = headMatch ? headMatch[1] : '';

    const titleMatch = src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? decodeEnt(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';

    let description = '';
    for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/\bname\s*=\s*["']?description["']?(?=[\s/>])/i.test(tag)) continue;
      const c = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (c) { description = decodeEnt((c[1] ?? c[2]).trim()); break; }
    }

    let icon = '';
    for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/\brel\s*=\s*["'][^"']*\b(?:shortcut\s+)?icon\b[^"']*["']/i.test(tag)) continue;
      const hr = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (hr) { icon = decodeEnt((hr[1] ?? hr[2]).trim()); break; }
    }

    const stylesheets = [];
    for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/\brel\s*=\s*["'][^"']*\bstylesheet\b[^"']*["']/i.test(tag)) continue;
      const hr = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (hr) stylesheets.push(decodeEnt((hr[1] ?? hr[2]).trim()));
    }

    const styles = [];
    for (const m of head.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      const css = m[1].trim();
      if (css) styles.push(css);
    }

    const jsonLd = [];
    for (const m of head.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
      const ld = m[1].trim();
      if (ld) jsonLd.push(ld);
    }

    let bodyHtml = '';
    const bodyMatch = src.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      bodyHtml = bodyMatch[1].trim();
    } else {
      bodyHtml = src
        .replace(/<!doctype\b[^>]*>/gi, '')
        .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
        .replace(/<\/?(?:html|body)\b[^>]*>/gi, '')
        .trim();
    }

    return { htmlAttrs, bodyAttrs, title, description, icon, stylesheets, styles, jsonLd, bodyHtml };
  },

  /** Göreli klon bağlantısını Next.js rota veya `/assets/...` yoluna çözümler */
  resolveLocal(raw, fromLocal, pageRoutes, assetSet) {
    const trimmed = decodeEnt(String(raw || '').trim());
    if (!trimmed || /^(#|data:|blob:|mailto:|tel:|javascript:|about:|https?:|\/\/)/i.test(trimmed)) return null;

    let work = trimmed;
    let hash = '';
    const hashIdx = work.indexOf('#');
    if (hashIdx !== -1) { hash = work.slice(hashIdx); work = work.slice(0, hashIdx); }
    const qIdx = work.indexOf('?');
    if (qIdx !== -1) work = work.slice(0, qIdx);

    if (!work) return null;
    const fromDir = path.posix.dirname(String(fromLocal || 'index.html').replace(/\\/g, '/'));
    const joined = work.startsWith('/') ? work.slice(1) : path.posix.join(fromDir === '.' ? '' : fromDir, work);
    const norm = path.posix.normalize(joined).replace(/^\/+/, '');
    if (norm.startsWith('..')) return null;

    let decoded = norm;
    try { decoded = decodeURIComponent(norm); } catch {}

    const route = pageRoutes.get(norm) ?? pageRoutes.get(decoded);
    if (route) return route + hash;

    const matchedAsset = assetSet.has(norm) ? norm : assetSet.has(decoded) ? decoded : null;
    if (matchedAsset) {
      return '/assets/' + encodeURI(matchedAsset).replace(/#/g, '%23').replace(/\?/g, '%3F') + hash;
    }
    return null;
  },

  /** Satır içi CSS içindeki url() ve @import yollarını `/assets/...` olarak günceller */
  rewriteCssForNext(css, fromLocal, pageRoutes, assetSet) {
    return String(css || '')
      .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, raw) => {
        const r = NH.resolveLocal(raw.trim(), fromLocal, pageRoutes, assetSet);
        return r ? `url(${q}${r}${q})` : m;
      })
      .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, raw) => {
        const r = NH.resolveLocal(raw.trim(), fromLocal, pageRoutes, assetSet);
        return r ? `@import ${q}${r}${q}` : m;
      });
  },

  /** Klonlanmış HTML içindeki tüm yerel sayfa/dosya yollarını Next.js rotalarına ve `/assets/...` yollarına çevirir */
  rewriteHtmlForNext(html, fromLocal, pageRoutes, assetSet) {
    const mapAttr = (raw) => NH.resolveLocal(raw, fromLocal, pageRoutes, assetSet);
    return String(html || '')
      .replace(/(<(?:a|area)\b[^>]*?\bhref\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/(<iframe\b[^>]*?(?<![-\w])src\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/(<link\b[^>]*?\bhref\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/(<(?:image|use)\b[^>]*?(?<![-\w])(?:xlink:href|href)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/(<object\b[^>]*?(?<![-\w])data\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/(<(?!iframe\b)[a-z][a-z0-9:-]*\b[^>]*?(?<![-\w])src\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const r = mapAttr(d ?? s); return r ? `${pre}"${r}"` : m;
      })
      .replace(/((?<![-\w])(?:poster|data-src|data-original|data-lazy-src|data-src-retina|data-hi-res-src|data-bg|data-background|data-background-image)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => {
        const val = d ?? s;
        if (/^url\s*\(/i.test(val.trim())) {
          const rw = NH.rewriteCssForNext(val.replace(/&quot;/g, "'").replace(/&#39;|&apos;/g, "'"), fromLocal, pageRoutes, assetSet).replace(/"/g, '&quot;');
          return `${pre}"${rw}"`;
        }
        const r = mapAttr(val); return r ? `${pre}"${r}"` : m;
      })
      .replace(/((?<![-\w])(?:srcset|data-srcset)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, _a, d, s) => `${pre}"${(d ?? s).trim().split(/,\s+(?=\S)/).map((part) => {
        const [u0, ...rest] = part.trim().split(/\s+/);
        const r = /^data:/i.test(u0) ? null : mapAttr(u0);
        return [r || u0, ...rest].join(' ');
      }).join(', ')}"`)
      .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, a, css, b) => a + NH.rewriteCssForNext(css, fromLocal, pageRoutes, assetSet) + b)
      .replace(/(\sstyle\s*=\s*)("([^"]*)"|'([^']*)')/gi, (_m, pre, _a, d, s) => {
        const css = (d ?? s).replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
        const rw = NH.rewriteCssForNext(css, fromLocal, pageRoutes, assetSet);
        return d !== undefined ? `${pre}"${rw.replace(/"/g, '&quot;')}"` : `${pre}'${rw.replace(/'/g, '&#39;')}'`;
      });
  },
};

function walkCloneDir(rootDir, rel = '', out = { htmlFiles: [], assetFiles: [] }) {
  const fullDir = rel ? path.join(rootDir, ...rel.split('/')) : rootDir;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!rel && SKIP_DIRS.has(entry.name)) continue;
      walkCloneDir(rootDir, childRel, out);
    } else if (entry.isFile()) {
      if (!rel && SKIP_FILES.has(entry.name)) continue;
      const inExternal = childRel === '_harici' || childRel.startsWith('_harici/');
      if (!inExternal && /\.html?$/i.test(entry.name)) out.htmlFiles.push(childRel);
      else out.assetFiles.push(childRel);
    }
  }
  return out;
}

function runNpmInstall(targetDir) {
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const cmd = win ? 'cmd.exe' : 'npm';
    const args = win ? ['/d', '/s', '/c', 'npm install --no-audit --no-fund'] : ['install', '--no-audit', '--no-fund'];
    execFile(cmd, args, { cwd: targetDir, windowsHide: true, timeout: 5 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (!err) return resolve();
      const tail = String(stderr || err.message || '').trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 260);
      reject(new Error(tail || err.message));
    });
  });
}

function hostFromCloneDir(cloneDir) {
  const base = path.basename(cloneDir);
  return base.replace(/_\d{8}-\d{4}$/, '') || base;
}

const BODY_SYNC_SRC = `'use client';
import { useEffect } from 'react';

export default function BodySync({ bodyAttrs = {}, htmlAttrs = {} }) {
  useEffect(() => {
    if (htmlAttrs.className !== undefined) document.documentElement.className = htmlAttrs.className;
    if (bodyAttrs.className !== undefined) document.body.className = bodyAttrs.className;
    if (bodyAttrs.style) {
      for (const [k, v] of Object.entries(bodyAttrs.style)) {
        try {
          if (k.startsWith('--')) document.body.style.setProperty(k, v);
          else document.body.style[k] = v;
        } catch {}
      }
    }
  }, [bodyAttrs, htmlAttrs]);
  return null;
}
`;

const PAGE_VIEW_SRC = `import BodySync from './BodySync';

export default function PageView({ html, stylesheets = [], styles = [], jsonLd = [], bodyAttrs = {}, htmlAttrs = {} }) {
  return (
    <>
      <BodySync bodyAttrs={bodyAttrs} htmlAttrs={htmlAttrs} />
      {stylesheets.map((href, i) => (
        <link key={href + ':' + i} rel="stylesheet" href={href} precedence="default" />
      ))}
      {styles.map((css, i) => (
        <style key={i} dangerouslySetInnerHTML={{ __html: css }} />
      ))}
      {jsonLd.map((ld, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: ld }} />
      ))}
      <div data-orbit-page="" dangerouslySetInnerHTML={{ __html: html }} suppressHydrationWarning />
    </>
  );
}
`;

function renderLayoutFile(home) {
  const metadata = {
    title: home?.title || 'Orbit Site',
    ...(home?.description ? { description: home.description } : {}),
    ...(home?.icon ? { icons: { icon: home.icon } } : {}),
  };
  const htmlAttrs = { lang: home?.htmlAttrs?.lang || 'tr', ...(home?.htmlAttrs || {}) };
  const bodyAttrs = home?.bodyAttrs || {};
  return `import './globals.css';

export const metadata = ${JSON.stringify(metadata, null, 2)};

export default function RootLayout({ children }) {
  return (
    <html {...${JSON.stringify(htmlAttrs)}} suppressHydrationWarning>
      <body {...${JSON.stringify(bodyAttrs)}} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
`;
}

function renderPageFile({ title, description, contentFile, stylesheets, styles, jsonLd, bodyAttrs, htmlAttrs }) {
  const meta = {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
  const metaExport = Object.keys(meta).length ? `export const metadata = ${JSON.stringify(meta, null, 2)};\n\n` : '';
  return `import fs from 'node:fs';
import path from 'node:path';
import PageView from '@/components/PageView';

${metaExport}export default function Page() {
  const html = fs.readFileSync(path.join(process.cwd(), 'src', 'content', ${JSON.stringify(contentFile)}), 'utf8');
  return (
    <PageView
      html={html}
      stylesheets={${JSON.stringify(stylesheets)}}
      styles={${JSON.stringify(styles)}}
      jsonLd={${JSON.stringify(jsonLd)}}
      bodyAttrs={${JSON.stringify(bodyAttrs)}}
      htmlAttrs={${JSON.stringify(htmlAttrs)}}
    />
  );
}
`;
}

/**
 * Klonlanan statik site klasöründen çalışır bir Next.js (App Router, Node.js) projesi üretir.
 */
async function convertToNextjs(cloneDir, opts = {}) {
  if (!cloneDir || !fs.existsSync(cloneDir)) throw new Error('Klon klasörü bulunamadı');
  const targetDir = opts.targetDir || `${cloneDir}-nextjs`;
  const install = opts.install !== false;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  onProgress('Next.js (Node.js) dosyaları hazırlanıyor…');
  const { htmlFiles, assetFiles } = walkCloneDir(cloneDir);
  if (!htmlFiles.length) throw new Error('Klon klasöründe HTML sayfası bulunamadı');

  let startPage = opts.startPage ? String(opts.startPage).replace(/\\/g, '/').replace(/^\/+/, '') : null;
  if (!startPage) {
    try {
      const ozet = JSON.parse(fs.readFileSync(path.join(cloneDir, '_orbit-ozet.json'), 'utf8'));
      if (ozet?.baslangicSayfa) startPage = String(ozet.baslangicSayfa).replace(/\\/g, '/').replace(/^\/+/, '');
    } catch {}
  }

  const isRootIdx = (p) => p.toLowerCase() === 'index.html' || p.toLowerCase() === 'index.htm';
  htmlFiles.sort((a, b) => {
    const aRoot = isRootIdx(a);
    const bRoot = isRootIdx(b);
    if (aRoot !== bRoot) return aRoot ? -1 : 1;
    const aStart = startPage && a === startPage;
    const bStart = startPage && b === startPage;
    if (aStart !== bStart) return aStart ? -1 : 1;
    const depthDiff = a.split('/').length - b.split('/').length;
    if (depthDiff !== 0) return depthDiff;
    return a.localeCompare(b);
  });

  const usedRoutes = new Set();
  const pageRoutes = new Map();
  if (!isRootIdx(htmlFiles[0])) {
    usedRoutes.add('/');
    pageRoutes.set(htmlFiles[0], '/');
  }
  for (const rel of htmlFiles) {
    if (!pageRoutes.has(rel)) pageRoutes.set(rel, NH.routeFor(rel, usedRoutes));
  }
  const assetSet = new Set(assetFiles);

  fs.mkdirSync(targetDir, { recursive: true });
  fs.rmSync(path.join(targetDir, 'src', 'app'), { recursive: true, force: true });
  fs.rmSync(path.join(targetDir, 'src', 'content'), { recursive: true, force: true });
  fs.mkdirSync(path.join(targetDir, 'src', 'app'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'src', 'content'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'src', 'components'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'public', 'assets'), { recursive: true });

  for (const rel of assetFiles) {
    const src = path.join(cloneDir, ...rel.split('/'));
    const dest = path.join(targetDir, 'public', 'assets', ...rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }

  let homeMeta = null;
  const usedContent = new Set();
  for (const rel of htmlFiles) {
    const route = pageRoutes.get(rel);
    const rawHtml = fs.readFileSync(path.join(cloneDir, ...rel.split('/')), 'utf8');
    const rewritten = NH.rewriteHtmlForNext(rawHtml, rel, pageRoutes, assetSet);
    const parsed = NH.extractPage(rewritten);
    if (route === '/' || !homeMeta) homeMeta = parsed;

    const baseContent = route === '/' ? 'index' : route.slice(1).split('/').join('__');
    let contentName = baseContent + '.html';
    let idx = 2;
    while (usedContent.has(contentName)) contentName = `${baseContent}-${idx++}.html`;
    usedContent.add(contentName);

    fs.writeFileSync(path.join(targetDir, 'src', 'content', contentName), parsed.bodyHtml);
    const appDir = route === '/'
      ? path.join(targetDir, 'src', 'app')
      : path.join(targetDir, 'src', 'app', ...route.slice(1).split('/'));
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'page.jsx'), renderPageFile({ ...parsed, contentFile: contentName }));
  }

  const host = opts.host || hostFromCloneDir(cloneDir);
  const pkg = {
    name: NH.sanitizePkgName(host),
    version: '0.1.0',
    private: true,
    scripts: { dev: 'next dev', build: 'next build', start: 'next start' },
    dependencies: { next: '^15.3.0', react: '^19.0.0', 'react-dom': '^19.0.0' },
  };
  fs.writeFileSync(path.join(targetDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(path.join(targetDir, 'next.config.mjs'), 'const nextConfig = { images: { unoptimized: true } };\nexport default nextConfig;\n');
  fs.writeFileSync(path.join(targetDir, 'jsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }, null, 2) + '\n');
  fs.writeFileSync(path.join(targetDir, '.gitignore'), 'node_modules\n.next\nout\n.env*.local\n');
  fs.writeFileSync(path.join(targetDir, 'README.md'),
    `# ${host} — Next.js Klonu\n\nOrbit Site Klonlayıcı tarafından üretilmiş Node.js / Next.js (App Router) projesidir.\n\n` +
    `## Çalıştırma\n\`\`\`bash\nnpm install\nnpm run dev\n\`\`\`\n\n` +
    `- Sayfa HTML içerikleri: \`src/content/\`\n- Sayfa rotaları: \`src/app/\`\n- Statik dosyalar (CSS, görsel, font): \`public/assets/\`\n`);
  fs.writeFileSync(path.join(targetDir, 'src', 'app', 'globals.css'), '/* Orbit Site Klonlayıcı — özel stillerini buraya ekleyebilirsin */\n');
  fs.writeFileSync(path.join(targetDir, 'src', 'app', 'layout.jsx'), renderLayoutFile(homeMeta));
  fs.writeFileSync(path.join(targetDir, 'src', 'components', 'BodySync.jsx'), BODY_SYNC_SRC);
  fs.writeFileSync(path.join(targetDir, 'src', 'components', 'PageView.jsx'), PAGE_VIEW_SRC);

  let installed = fs.existsSync(path.join(targetDir, 'node_modules', 'next'));
  let installError = null;
  if (install) {
    onProgress('Next.js bağımlılıkları kuruluyor (npm install)…');
    try {
      await runNpmInstall(targetDir);
      installed = true;
    } catch (e) {
      installed = false;
      installError = e.message;
      log.warn('Next.js npm install başarısız', e);
    }
  }

  return { dir: targetDir, pages: htmlFiles.length, assets: assetFiles.length, routes: [...pageRoutes.values()], installed, installError };
}

function findFreePort(start = 3000) {
  const tryPort = (port) => new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen(port, '127.0.0.1', () => {
      const addr = srv.address();
      const chosen = typeof addr === 'object' && addr ? addr.port : port;
      srv.close(() => resolve(chosen));
    });
  });
  return (async () => {
    for (let p = start; p <= start + 25; p++) {
      const ok = await tryPort(p);
      if (ok) return ok;
    }
    return (await tryPort(0)) || start;
  })();
}

function probeHttp(url) {
  return fetch(url, { signal: AbortSignal.timeout(1500) }).then(() => true).catch(() => false);
}

class NextDevManager extends EventEmitter {
  constructor() {
    super();
    this.active = null; // { proc, dir, port, url, state, error }
  }

  status() {
    if (!this.active) return { running: false, dir: null, port: null, url: null, state: 'idle', error: null };
    return {
      running: this.active.state === 'running' || this.active.state === 'starting',
      dir: this.active.dir,
      port: this.active.port,
      url: this.active.url,
      state: this.active.state,
      error: this.active.error || null,
    };
  }

  emitStatus() { this.emit('status', this.status()); }

  async stop() {
    const cur = this.active;
    if (!cur?.proc) { this.active = null; this.emitStatus(); return false; }
    const pid = cur.proc.pid;
    this.active = null;
    if (process.platform === 'win32' && pid) {
      await new Promise((r) => execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => r()));
    } else {
      try { cur.proc.kill('SIGTERM'); } catch {}
    }
    this.emitStatus();
    return true;
  }

  async start(dir) {
    if (!dir || !fs.existsSync(path.join(dir, 'package.json'))) throw new Error('Next.js projesi bulunamadı');
    await this.stop();
    if (!fs.existsSync(path.join(dir, 'node_modules', 'next'))) {
      await runNpmInstall(dir);
    }
    const port = Number(await findFreePort(3000));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Uygun port bulunamadı');
    const url = `http://localhost:${port}`;

    const win = process.platform === 'win32';
    const proc = win
      ? spawn('cmd.exe', ['/d', '/s', '/c', `npx next dev -p ${port}`], { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('npx', ['next', 'dev', '-p', String(port)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });

    const stateObj = { proc, dir, port, url, state: 'starting', error: null };
    this.active = stateObj;
    this.emitStatus();

    let outTail = '';
    const onData = (chunk) => { outTail = (outTail + chunk.toString()).slice(-1500); };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      if (this.active === stateObj) {
        this.active = null;
        if (stateObj.state !== 'running') stateObj.error = `Next.js kapandı (kod ${code})`;
        this.emitStatus();
      }
    });

    const t0 = Date.now();
    while (Date.now() - t0 < 35000) {
      if (this.active !== stateObj) {
        throw new Error(outTail.trim().split(/\r?\n/).slice(-2).join(' ') || 'Next.js başlatılamadı');
      }
      if (/Ready in|Local:\s*http/i.test(outTail) && await probeHttp(`http://127.0.0.1:${port}/`)) {
        stateObj.state = 'running';
        this.emitStatus();
        return this.status();
      }
      if (await probeHttp(`http://127.0.0.1:${port}/`)) {
        stateObj.state = 'running';
        this.emitStatus();
        return this.status();
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    await this.stop();
    throw new Error('Next.js sunucusu 35 sn içinde yanıt vermedi');
  }
}

const devManager = new NextDevManager();

module.exports = {
  convertToNextjs,
  startDev: (dir) => devManager.start(dir),
  stopDev: () => devManager.stop(),
  devStatus: () => devManager.status(),
  on: (ev, fn) => devManager.on(ev, fn),
  NH,
};
