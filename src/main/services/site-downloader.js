// Orbit Site İndirici (wexon.dev): bir web sitesini tüm sayfaları ve dosyalarıyla indirir,
// bağlantıları yerel dosyalara çevirir, klasör + zip olarak kaydeder.
//
// - Sayfalar yalnızca başlangıç alan adında gezilir (sayfa / derinlik sınırı); dosyalar (CSS, JS, görsel,
//   yazı tipi) CDN'den de gelebilir ve _harici/<alan adı>/ altına konur.
// - İstekler arasında kısa gecikme uygulanır; dosya ve toplam boyut sınırı vardır.
// - İndirilmeyen sayfalara giden bağlantılar çevrim içi adresine çevrilir: kırık bağlantı kalmaz.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { app } = require('electron');
const log = require('./log');
const { Renderer, renderOffline, similarity } = require('./site-render');
const { convertToNextjs } = require('./site-nextjs');

// İçerik türü → uzantı (uzantısız adreslerdeki dosyalar yerelde doğru açılsın: /_next/image?url=… gibi)
const TYPE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/avif': '.avif', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico', 'font/woff2': '.woff2', 'font/woff': '.woff', 'font/ttf': '.ttf', 'font/otf': '.otf', 'application/font-woff2': '.woff2', 'application/font-woff': '.woff', 'text/css': '.css', 'text/javascript': '.js', 'application/javascript': '.js', 'application/json': '.json', 'video/mp4': '.mp4', 'video/webm': '.webm' };

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MAX_FILE = 100 * 1024 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;
const PAGE_EXT = /\.(html?|php|aspx?|jsp|cfm)$/i;
const ASSET_EXT = /\.(css|js|mjs|json|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|ogg|mp3|wav|pdf|txt|xml|webmanifest|map|lottie)$/i;
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Saf yardımcılar (test edilir) */
const H = {
  /** www. olan ve olmayan adres aynı sitedir */
  sameSite(a, b) { const n = (x) => String(x).toLowerCase().replace(/^www\./, ''); return n(a) === n(b); },
  /** HTML'deki tüm kaynak başvuruları: { raw, kind: 'page'|'asset' } */
  htmlRefs(html) {
    const out = [];
    const add = (raw, kind) => { raw = H.unent(String(raw || '').trim()); if (raw && !/^(#|data:|blob:|mailto:|tel:|javascript:|about:)/i.test(raw)) out.push({ raw, kind }); };
    for (const m of html.matchAll(/<(a|area)\b[^>]*?\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) add(m[3] ?? m[4] ?? m[5], 'page');
    for (const m of html.matchAll(/<link\b[^>]*?\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const tag = m[0]; const v = m[2] ?? m[3] ?? m[4];
      add(v, /rel\s*=\s*["']?[^"'>]*\b(alternate|canonical|next|prev)\b/i.test(tag) && !/stylesheet/i.test(tag) ? 'page' : 'asset');
    }
    for (const m of html.matchAll(/<iframe\b[^>]*?(?<![-\w])src\s*=\s*("([^"]*)"|'([^']*)')/gi)) add(m[2] ?? m[3], 'page');
    for (const m of html.matchAll(/<(?!iframe\b)[a-z][a-z0-9:-]*\b[^>]*?(?<![-\w])src\s*=\s*("([^"]*)"|'([^']*)')/gi)) add(m[2] ?? m[3], 'asset');
    for (const m of html.matchAll(/(?<![-\w])(?:poster|data-src|data-original|data-lazy-src|data-src-retina|data-hi-res-src|data-bg|data-background|data-background-image)\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
      const val = m[2] ?? m[3];
      if (!/^url\s*\(/i.test(val.trim())) add(val, 'asset');
    }
    for (const m of html.matchAll(/(?<![-\w])(?:srcset|data-srcset)\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
      for (const part of H.srcsetUrls(m[2] ?? m[3])) add(part, 'asset');
    }
    for (const m of html.matchAll(/<(?:image|use)\b[^>]*?(?<![-\w])(?:xlink:href|href)\s*=\s*("([^"]*)"|'([^']*)')/gi)) add(m[2] ?? m[3], 'asset');
    for (const m of html.matchAll(/<object\b[^>]*?(?<![-\w])data\s*=\s*("([^"]*)"|'([^']*)')/gi)) add(m[2] ?? m[3], 'asset');
    for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0];
      if (!/\b(?:property|name)\s*=\s*["'](?:og:image|twitter:image|msapplication-TileImage)["']/i.test(tag)) continue;
      const c = tag.match(/\bcontent\s*=\s*("([^"]+)"|'([^']+)')/i);
      if (c) add(c[2] ?? c[3], 'asset');
    }
    for (const r of H.cssRefs(html.replace(/&quot;/g, "'").replace(/&#39;|&apos;/g, "'"))) out.push(r); // <style>, style="", data-bg="url(...)" içi
    return out;
  },
  /** HTML özniteliğindeki karakter varlıklarını çözer (ör. "b&amp;C.webp" → "b&C.webp") */
  unent(s) {
    return String(s).replace(/&(amp|quot|apos|#39|#38|#x26);/gi, (m, e) => ({ amp: '&', quot: '"', apos: "'", '#39': "'", '#38': '&', '#x26': '&' })[e.toLowerCase()]);
  },
  /** srcset adresleri: adaylar ", " ile ayrılır; data: adresindeki virgüller bölünmez */
  srcsetUrls(v) {
    return String(v).trim().split(/,\s+(?=\S)/).map((p) => p.trim().split(/\s+/)[0]).filter((u) => u && !/^data:/i.test(u));
  },
  /** CSS'teki url(...) ve @import başvuruları */
  cssRefs(css) {
    const out = [];
    for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) if (!/^(data:|#|about:)/i.test(m[2].trim())) out.push({ raw: m[2].trim(), kind: 'asset' });
    for (const m of css.matchAll(/@import\s+(['"])([^'"]+)\1/gi)) out.push({ raw: m[2].trim(), kind: 'asset' });
    return out;
  },
  /** Mutlak adresi yerel dosya yoluna çevirir (site köküne göre, '/' ayırıcılı) */
  localPath(u, rootHost, isPage) {
    const ext = (p) => path.posix.extname(p);
    let p = decodeURIComponent(u.pathname).replace(/\/{2,}/g, '/');
    if (isPage) {
      if (p.endsWith('/')) p += 'index.html';
      else if (!ext(p)) p += '/index.html';
      else if (!/\.html?$/i.test(p)) p += '.html';
    } else if (p.endsWith('/') || !ext(p)) p += (p.endsWith('/') ? '' : '/') + 'index';
    if (u.search) {
      const h = crypto.createHash('sha1').update(u.search).digest('hex').slice(0, 8);
      const e = ext(p); p = p.slice(0, p.length - e.length) + '_' + h + e;
    }
    p = p.split('/').map((seg) => seg.replace(/[<>:"\\|?*\x00-\x1f]/g, '_').slice(0, 120)).join('/');
    const base = H.sameSite(u.host, rootHost) ? '' : `_harici/${u.host.replace(/[:]/g, '_')}`;
    return (base + p).replace(/^\/+/, '');
  },
  /** from dosyasından to dosyasına göreli bağlantı */
  rel(from, to, hash = '') {
    let r = path.posix.relative(path.posix.dirname(from), to);
    if (!r.startsWith('.')) r = './' + r;
    return r + hash;
  },
  /** Statik klon: betikler, betik ön yüklemeleri ve <noscript> (sayfa zaten çizildi) kaldırılır; JSON-LD kalır */
  stripScripts(html) {
    return html
      .replace(/<script\b(?![^>]*application\/ld\+json)[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
      .replace(/<link\b[^>]*\brel\s*=\s*["']?(modulepreload|prefetch)["']?[^>]*>/gi, '')
      .replace(/<link\b[^>]*\bas\s*=\s*["']?(script|fetch)["']?[^>]*>/gi, '');
  },
  extFor(local, type) {
    if (path.posix.extname(local.replace(/_[0-9a-f]{8}$/, ''))) return local;
    const e = TYPE_EXT[String(type).split(';')[0].trim().toLowerCase()];
    return e ? local + e : local;
  },
  isPageLike(u) { return !ASSET_EXT.test(u.pathname) && (PAGE_EXT.test(u.pathname) || !path.posix.extname(u.pathname)); },
  detectChallenge(html) {
    const src = String(html || '');
    const title = (src.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
    const marker = /cdn-cgi\/challenge-platform|cf-turnstile|cf-chl-|hcaptcha\.com|recaptcha\/api|datadome|perimeterx/i.test(src);
    if (/^(just a moment|attention required|verify you are human|access denied|checking your browser)/i.test(title) && marker) {
      return 'Hedef site bot koruması / doğrulama ekranı (ör. Cloudflare) döndürdüğü için gerçek içerik alınamadı. Bu tür koruma ekranları atlatılamaz.';
    }
    const text = src
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length < 600 && /(verify you are human|enable javascript and cookies to continue|checking if the site connection is secure|attention required!\s*\|\s*cloudflare)/i.test(text)) {
      return 'Hedef site bot koruması / doğrulama ekranı (ör. Cloudflare) döndürdüğü için gerçek içerik alınamadı. Bu tür koruma ekranları atlatılamaz.';
    }
    return null;
  },
  detectWrapperIframe(html, baseUrl) {
    const src = String(html || '');
    const base = typeof baseUrl === 'string' ? new URL(baseUrl) : baseUrl;
    const iframes = [];
    for (const m of src.matchAll(/<iframe\b[^>]*?(?<![-\w])src\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
      const raw = H.unent((m[2] ?? m[3] ?? '').trim());
      if (!raw) continue;
      let abs;
      try { abs = new URL(raw, base); } catch { continue; }
      if (!/^https?:$/.test(abs.protocol) || H.sameSite(abs.host, base.host)) continue;
      if (/(youtube\.com|youtu\.be|vimeo\.com|google\.com\/maps|doubleclick\.net|googletagmanager\.com)/i.test(abs.host + abs.pathname)) continue;
      iframes.push({ tag: m[0], href: abs.href });
    }
    if (!iframes.length) return null;
    if (iframes.some((x) => /full-screen-preview|preview-frame|demo-frame/i.test(x.tag))) return iframes[0].href;
    let sameLinks = 0;
    for (const m of src.matchAll(/<a\b[^>]*?\bhref\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
      const raw = H.unent((m[2] ?? m[3] ?? '').trim());
      if (!raw || raw.startsWith('#')) continue;
      try { const u = new URL(raw, base); if (/^https?:$/.test(u.protocol) && H.sameSite(u.host, base.host)) sameLinks++; } catch {}
    }
    return sameLinks <= 3 ? iframes[0].href : null;
  },
};

class SiteDownloader extends EventEmitter {
  constructor() { super(); this.job = null; }

  status() { return this.job ? this.snapshot() : null; }
  snapshot() {
    const j = this.job;
    return {
      id: j.id, url: j.start, host: j.host, state: j.state, dir: j.dir, zip: j.zip || null,
      pages: j.pagesDone, pageLimit: j.opts.maxPages, queued: j.pageQueue.length, assets: j.assetsDone,
      bytes: j.bytes, errors: j.errors.length, errorList: j.errors.slice(-20), current: j.current, startedAt: j.startedAt, endedAt: j.endedAt || null,
      mode: j.opts.render ? 'render' : 'fast', scripts: j.opts.scripts,
      phase: j.phase, similarity: j.similarity || null, nextjs: j.nextjs || null, startPage: j.startPage || null, warning: j.warning || null, failReason: j.failReason || null,
    };
  }
  emitStatus() { const now = Date.now(); if (now - (this.lastEmit || 0) > 250 || this.job.state !== 'running') { this.lastEmit = now; this.emit('status', this.snapshot()); } }

  cancel() { if (this.job && this.job.state === 'running') { this.job.cancelled = true; return true; } return false; }

  async start(url, o = {}) {
    if (this.job?.state === 'running') throw new Error('Zaten bir indirme sürüyor');
    let u;
    try { u = new URL(String(url).trim().match(/^https?:\/\//i) ? String(url).trim() : 'https://' + String(url).trim()); } catch { throw new Error('Geçersiz adres'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Yalnızca http / https adresleri');
    u.hash = '';
    const opts = {
      maxPages: Math.min(1000, Math.max(1, +o.maxPages || 60)),
      maxDepth: Math.min(10, Math.max(0, o.maxDepth ?? 3)),
      zip: o.zip !== false,
      delayMs: 150,
      render: o.render !== false,                       // tarayıcıda çiz (JS ile oluşan siteler birebir)
      scripts: o.scripts === 'keep' ? 'keep' : 'strip', // statik klon varsayılan: betikler kaldırılır
      verify: o.verify !== false,                       // klonu orijinalle karşılaştır
      nextjs: o.nextjs !== false,                       // klon sonrası Node.js / Next.js projesi kur
    };
    // Birebir kopya yalnızca sahibi olunan ya da izin alınan siteler için (telif / kimlik taklidi riski)
    if (o.authorized !== true) throw new Error('Klonlamadan önce bu sitenin sana ait olduğunu ya da sahibinden izin aldığını onaylamalısın');
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{4})$/, '$1-$2');
    const root = path.join(app.getPath('documents'), 'Orbit Siteler');
    const dir = path.join(root, `${u.host.replace(/[:]/g, '_')}_${stamp}`);
    fs.mkdirSync(dir, { recursive: true });
    this.job = {
      id: crypto.randomUUID(), start: u.href, host: u.host, dir, opts, state: 'running', startedAt: Date.now(),
      pageQueue: [{ u, depth: 0 }], seenPages: new Set([u.href]), seenAssets: new Set(), assetQueue: [],
      pages: new Map(), pageAliases: new Map(), cssFiles: new Map(), pagesDone: 0, assetsDone: 0, bytes: 0, errors: [], current: u.href,
      cancelled: false, phase: 'pages',
      assetPaths: new Map(), assetReferers: new Map(), shots: new Map(), similarity: null, nextjs: null, startPage: null, warning: null,
    };
    log.info(`Site indirme başladı: ${u.href} (en çok ${opts.maxPages} sayfa, derinlik ${opts.maxDepth})`);
    this.run().catch((e) => { this.job.state = 'error'; this.job.errors.push({ url: this.job.current, error: e.message }); this.job.endedAt = Date.now(); this.emitStatus(); log.warn('Site indirme hatası', e); });
    return this.snapshot();
  }

  async fetchBuf(url, accept, referer) {
    const j = this.job;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const delays = [400, 1000];
    const ref = referer || j?.start;
    const doFetch = async () => {
      if (j?.renderer) {
        try {
          return await j.renderer.fetchAsset(url, accept, ref);
        } catch (e) {
          if (e?.name === 'AbortError' || /timeout/i.test(e?.message)) throw e;
        }
      }
      return fetch(url, {
        headers: {
          'user-agent': UA,
          accept: accept || '*/*',
          'accept-language': 'tr-TR,tr;q=0.9,en;q=0.8',
          ...(ref ? { referer: ref } : {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(25000),
      });
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await doFetch();
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        const len = +res.headers.get('content-length') || 0;
        if (len > MAX_FILE) throw new Error(`Dosya çok büyük (${(len / 1048576).toFixed(0)} MB)`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > MAX_FILE) throw new Error('Dosya çok büyük');
        j.bytes += buf.length;
        if (j.bytes > MAX_TOTAL) throw new Error('Toplam 2 GB sınırına ulaşıldı');
        return { buf, type: res.headers.get('content-type') || '', finalUrl: new URL(res.url || url) };
      } catch (e) {
        const retryable = e.status ? RETRY_STATUS.has(e.status) : !/Dosya çok büyük|Toplam .* sınırına/.test(e.message);
        if (attempt < 2 && retryable) {
          await sleep(delays[attempt]);
          continue;
        }
        throw e;
      }
    }
  }

  write(rel, data) {
    const full = path.join(this.job.dir, ...rel.split('/'));
    if (!full.startsWith(this.job.dir)) throw new Error('Geçersiz yol');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
  }

  queueAsset(abs, referer = '') {
    const j = this.job;
    if (!/^https?:$/.test(abs.protocol)) return;
    const key = abs.href.replace(/#.*$/, '');
    if (referer && !j.assetReferers.has(key)) j.assetReferers.set(key, referer);
    if (j.seenAssets.has(key)) return;
    j.seenAssets.add(key);
    j.assetQueue.push(new URL(key));
  }

  async run() {
    const j = this.job;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      // 1) Sayfalar (aynı alan adı, BFS)
      while (j.pageQueue.length && j.pagesDone < j.opts.maxPages && !j.cancelled) {
        const { u, depth } = j.pageQueue.shift();
        j.current = u.href; this.emitStatus();
        try {
          let buf, type, finalUrl, rendered = null;
          if (j.opts.render) {
            if (!j.renderer) j.renderer = new Renderer(j.id, UA, (host) => H.sameSite(host, j.host) || j.pages.size === 0);
            rendered = await j.renderer.render(u.href);
            ({ finalUrl } = rendered); buf = Buffer.from(rendered.html); type = 'text/html';
            j.bytes += buf.length;
          } else ({ buf, type, finalUrl } = await this.fetchBuf(u.href, 'text/html,application/xhtml+xml,*/*', j.start));
          // Başlangıç adresi yönlendirirse (ör. wexon.dev → www.wexon.dev) sitenin adresi son adres olur
          if (j.pagesDone === 0 && !j.pages.size && finalUrl.host !== j.host) { log.info(`Site adresi yönlendirildi: ${j.host} → ${finalUrl.host}`); j.host = finalUrl.host; }
          if (!H.sameSite(finalUrl.host, j.host)) throw new Error('Başka bir alan adına yönlendirdi');
          if (!/html/i.test(type)) { // sayfa sandığımız şey aslında dosya
            this.write(H.localPath(finalUrl, j.host, false), buf); j.assetsDone++; j.pagesDone++; continue;
          }
          let html = buf.toString('utf8');
          const renderedHtml = rendered ? rendered.html : null;
          // Betikler korunacaksa çizilmiş DOM değil sunucunun özgün HTML'i saklanır: betikler çevrimdışı açılışta
          // sayfayı baştan kurar (çizilmiş DOM'a ikinci kez uygulanınca yazı efektleri, kaydırıcılar ikilenir).
          // Dosyalar yine tarayıcının çizerken yüklediklerinden toplanır.
          if (rendered && j.opts.scripts === 'keep') {
            try { const raw = await this.fetchBuf(finalUrl.href, 'text/html,application/xhtml+xml,*/*', finalUrl.href); if (/html/i.test(raw.type)) html = raw.buf.toString('utf8'); } catch {}
          }
          j.seenPages.add(finalUrl.href);
          const origLocal = H.localPath(u, j.host, true);
          const local = H.localPath(finalUrl, j.host, true);
          if (origLocal !== local) j.pageAliases.set(origLocal, local);
          if (!j.startPage) j.startPage = local;
          j.pages.set(local, { url: finalUrl, html });
          if (rendered) {
            j.shots.set(local, rendered.shot);
            // Tarayıcının gerçekten yüklediği her dosya (CSS içinden gelen yazı tipleri, sonradan yüklenen görseller)
            for (const r of rendered.resources) { try { this.queueAsset(new URL(r), finalUrl.href); } catch {} }
          }
          const refSources = renderedHtml && html !== renderedHtml ? [renderedHtml, html] : [html];
          for (const srcHtml of refSources) {
            for (const r of H.htmlRefs(srcHtml)) {
              let abs; try { abs = new URL(r.raw, finalUrl); } catch { continue; }
              abs.hash = '';
              if (r.kind === 'page' && H.sameSite(abs.host, j.host) && /^https?:$/.test(abs.protocol) && H.isPageLike(abs)) {
                if (!j.seenPages.has(abs.href) && depth < j.opts.maxDepth) { j.seenPages.add(abs.href); j.pageQueue.push({ u: abs, depth: depth + 1 }); }
              } else if (r.kind === 'asset' || (r.kind === 'page' && H.sameSite(abs.host, j.host) && ASSET_EXT.test(abs.pathname))) {
                this.queueAsset(abs, finalUrl.href);
              }
            }
          }
          j.pagesDone++;
        } catch (e) { j.errors.push({ url: u.href, error: e.message }); }
        this.emitStatus();
        await sleep(j.opts.delayMs);
      }

      if (j.startPage && j.pages.has(j.startPage)) {
        const startRec = j.pages.get(j.startPage);
        const challengeMsg = H.detectChallenge(startRec.html);
        if (challengeMsg) {
          j.warning = challengeMsg;
        } else if (j.pagesDone === 1) {
          const iframeUrl = H.detectWrapperIframe(startRec.html, startRec.url);
          if (iframeUrl) {
            j.warning = `Bu sayfa başka bir adresi tam ekran çerçeve (iframe) içinde gösteriyor: ${iframeUrl} — Site sana aitse veya iznin varsa doğrudan bu adresi klonla.`;
          }
        }
      }

      // 2) Dosyalar (CSS içindekiler de kuyruğa girer), 6 paralel
      const worker = async () => {
        while (j.assetQueue.length && !j.cancelled) {
          const a = j.assetQueue.shift();
          j.current = a.href; this.emitStatus();
          try {
            const { buf, type } = await this.fetchBuf(a.href, '*/*', j.assetReferers.get(a.href));
            const local = H.extFor(H.localPath(a, j.host, false), type);
            j.assetPaths.set(a.href, local);
            if (/\.css$/i.test(a.pathname) || /text\/css/i.test(type)) {
              const css = buf.toString('utf8');
              j.cssFiles.set(local, { url: a, css });
              for (const r of H.cssRefs(css)) { try { this.queueAsset(new URL(r.raw, a), a.href); } catch {} }
            } else this.write(local, buf);
            j.assetsDone++;
          } catch (e) { j.errors.push({ url: a.href, error: e.message }); }
        }
      };
      j.phase = 'assets';
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      j.phase = 'write';

      // 3) Bağlantıları yerel dosyalara çevir ve yaz
      const downloadedPages = new Set(j.pages.keys());
      const mapRef = (raw, base, fromLocal, kind) => {
        let abs; try { abs = new URL(H.unent(raw), base); } catch { return null; }
        if (!/^https?:$/.test(abs.protocol)) return null;
        const hash = abs.hash; abs.hash = '';
        if (kind === 'page' && H.sameSite(abs.host, j.host) && H.isPageLike(abs)) {
          const rawLp = H.localPath(abs, j.host, true);
          const lp = j.pageAliases.get(rawLp) || rawLp;
          return downloadedPages.has(lp) ? H.rel(fromLocal, lp, hash) : abs.href + hash; // indirilmediyse çevrim içi
        }
        if (kind === 'page' && !H.sameSite(abs.host, j.host)) return null; // dış site bağlantısı olduğu gibi kalır
        const lp = j.assetPaths.get(abs.href);
        return lp ? H.rel(fromLocal, lp, hash) : null;
      };
      const rewriteCss = (css, base, fromLocal) => css
        .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, raw) => { const r = mapRef(raw.trim(), base, fromLocal, 'asset'); return r ? `url(${q}${r}${q})` : m; })
        .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, raw) => { const r = mapRef(raw.trim(), base, fromLocal, 'asset'); return r ? `@import ${q}${r}${q}` : m; });

      for (const [local, { url, css }] of j.cssFiles) this.write(local, rewriteCss(css, url, local));
      for (const [local, { url, html }] of j.pages) {
        let out = (j.opts.scripts === 'strip' && j.opts.render ? H.stripScripts(html) : html)
          .replace(/<base\b[^>]*>/gi, '')
          .replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
          .replace(/\s(integrity|crossorigin)\s*=\s*("[^"]*"|'[^']*')/gi, '')
          .replace(/(<(?:a|area)\b[^>]*?\bhref\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, 'page'); return r ? `${pre}"${r}"` : m; })
          .replace(/(<iframe\b[^>]*?(?<![-\w])src\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, 'page'); return r ? `${pre}"${r}"` : m; })
          .replace(/(<link\b[^>]*?\bhref\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, /stylesheet|icon|preload|manifest|apple-touch-icon|mask-icon/i.test(m) ? 'asset' : 'page'); return r ? `${pre}"${r}"` : m; })
          .replace(/(<(?:image|use)\b[^>]*?(?<![-\w])(?:xlink:href|href)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, 'asset'); return r ? `${pre}"${r}"` : m; })
          .replace(/(<object\b[^>]*?(?<![-\w])data\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, 'asset'); return r ? `${pre}"${r}"` : m; })
          .replace(/(<(?!iframe\b)[a-z][a-z0-9:-]*\b[^>]*?(?<![-\w])src\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => { const r = mapRef(d ?? s, url, local, 'asset'); return r ? `${pre}"${r}"` : m; })
          .replace(/((?<![-\w])(?:poster|data-src|data-original|data-lazy-src|data-src-retina|data-hi-res-src|data-bg|data-background|data-background-image)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => {
            const val = d ?? s;
            if (/^url\s*\(/i.test(val.trim())) {
              const rw = rewriteCss(val.replace(/&quot;/g, "'").replace(/&#39;|&apos;/g, "'"), url, local).replace(/"/g, '&quot;');
              return `${pre}"${rw}"`;
            }
            const r = mapRef(val, url, local, 'asset');
            return r ? `${pre}"${r}"` : m;
          })
          .replace(/((?<![-\w])(?:srcset|data-srcset)\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => `${pre}"${(d ?? s).trim().split(/,\s+(?=\S)/).map((part) => { const [u0, ...rest] = part.trim().split(/\s+/); const r = /^data:/i.test(u0) ? null : mapRef(u0, url, local, 'asset'); return [r || u0, ...rest].join(' '); }).join(', ')}"`)
          .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, b) => a + rewriteCss(css, url, local) + b)
          .replace(/(\sstyle\s*=\s*)("([^"]*)"|'([^']*)')/gi, (m, pre, all, d, s) => {
            const css = (d ?? s).replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
            const rw = rewriteCss(css, url, local);
            return d !== undefined
              ? `${pre}"${rw.replace(/"/g, '&quot;')}"`
              : `${pre}'${rw.replace(/'/g, '&#39;')}'`;
          });
        this.write(local, out);
      }

      // 4) Doğrulama: klonu internetsiz aç, orijinal ekranla karşılaştır
      if (j.opts.render && j.opts.verify && !j.cancelled && j.shots.size) {
        j.phase = 'verify';
        const rows = []; let blocked = 0;
        fs.mkdirSync(path.join(j.dir, '_orbit'), { recursive: true });
        let n = 0;
        for (const [local, orig] of [...j.shots].slice(0, 10)) {
          j.current = `Karşılaştırılıyor: ${local}`; this.emitStatus();
          try {
            const r = await renderOffline(path.join(j.dir, ...local.split('/')), j.id);
            blocked += r.blocked;
            const score = similarity(orig, r.shot);
            n++;
            fs.writeFileSync(path.join(j.dir, '_orbit', `${n}-orijinal.png`), orig);
            fs.writeFileSync(path.join(j.dir, '_orbit', `${n}-klon.png`), r.shot);
            rows.push({ page: local, score, original: path.join(j.dir, '_orbit', `${n}-orijinal.png`), clone: path.join(j.dir, '_orbit', `${n}-klon.png`) });
          } catch (e) { j.errors.push({ url: local, error: 'Karşılaştırma: ' + e.message }); }
        }
        const avg = rows.length ? +(rows.reduce((t, r) => t + r.score, 0) / rows.length).toFixed(1) : null;
        j.similarity = { avg, blocked, pages: rows };
        log.info(`Klon benzerliği: ortalama %${avg} (${rows.length} sayfa), çevrimdışı açılışta ${blocked} internet isteği engellendi`);
      }

      // 5) Next.js (Node.js) projesi kur
      if (j.opts.nextjs && j.pagesDone > 0 && !j.cancelled) {
        j.phase = 'nextjs';
        j.current = 'Next.js projesi oluşturuluyor…';
        this.emitStatus();
        try {
          j.nextjs = await convertToNextjs(j.dir, {
            host: j.host,
            startPage: j.startPage,
            install: true,
            onProgress: (msg) => { j.current = msg; this.emitStatus(); },
          });
          if (j.nextjs?.installError) j.errors.push({ url: 'nextjs-npm', error: j.nextjs.installError });
        } catch (e) {
          j.errors.push({ url: 'nextjs', error: e.message });
        }
      }

      // 6) Özet ve zip
      const summary = { kaynak: j.start, indirilme: new Date().toISOString(), sayfa: j.pagesDone, dosya: j.assetsDone, boyutMB: +(j.bytes / 1048576).toFixed(1), hatalar: j.errors, yontem: j.opts.render ? 'tarayıcıda çizim' : 'yalnızca HTML', betikler: j.opts.scripts, benzerlik: j.similarity, nextjs: j.nextjs, baslangicSayfa: j.startPage, uyari: j.warning, arac: 'Orbit Site Klonlayıcı · wexon.dev' };
      fs.writeFileSync(path.join(j.dir, '_orbit-ozet.json'), JSON.stringify(summary, null, 2));
      if (j.cancelled) { j.state = 'cancelled'; }
      else if (!j.pagesDone) {
        // Hiç sayfa inmediyse "bitti" denmez: sebep açıkça gösterilir
        j.state = 'error';
        j.failReason = `Hiçbir sayfa indirilemedi: ${j.errors[0]?.error || 'site yanıt vermedi'}`;
        log.warn('Site indirme başarısız: ' + j.failReason);
      } else {
        if (j.opts.zip) {
          j.current = 'Zip oluşturuluyor…'; this.emitStatus();
          const zip = j.dir + '.zip';
          await new Promise((res) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `Compress-Archive -LiteralPath '${j.dir.replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -Force`], { windowsHide: true, timeout: 10 * 60 * 1000 }, (e) => { if (!e) j.zip = zip; else j.errors.push({ url: 'zip', error: e.message }); res(); }));
        }
        j.state = 'done';
      }
      j.current = ''; j.endedAt = Date.now(); j.phase = 'done';
      log.info(`Site indirme bitti (${j.state}): ${j.pagesDone} sayfa, ${j.assetsDone} dosya, ${(j.bytes / 1048576).toFixed(1)} MB, ${j.errors.length} hata`);
      this.emitStatus();
      this.emit('done', this.snapshot());
    } finally {
      j.renderer?.dispose?.();
      j.renderer = null;
    }
  }
}

module.exports = new SiteDownloader();
module.exports.H = H;
