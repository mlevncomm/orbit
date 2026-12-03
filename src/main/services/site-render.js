// Site klonlayıcının tarayıcı katmanı: sayfayı gerçek bir tarayıcıda (gizli pencere) çizer,
// JavaScript'in oluşturduğu son HTML'i ve tarayıcının yüklediği tüm dosyaları toplar;
// klonu internetsiz açıp orijinalle piksel piksel karşılaştırır.
//
// Güvenlik: her iş kendi bellek içi oturumunda (çerez paylaşmaz) çalışır; pencerenin Node erişimi,
// ön yükleme betiği, izinleri, açılır pencereleri ve indirmeleri yoktur.
const { BrowserWindow, session, nativeImage } = require('electron');

const VIEW = { width: 1440, height: 900 };
const TAKE = new Set(['stylesheet', 'script', 'image', 'font', 'media', 'object', 'other']);
const FETCH_ASSET_RE = /\.(svg|json|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|css|js|mjs|mp4|webm|lottie)$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINISH_ANIM = `(async () => {
  // Giriş / kaydırma animasyonlarını son karelerine getir: klonda öğeler yarı saydam ya da gizli kalmasın
  const s = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let k = 0; k < 3; k++) {
    for (const a of document.getAnimations()) { try { if (a.effect?.getComputedTiming().iterations !== Infinity) a.finish(); } catch {} }
    await s(250);
  }
  return true;
})()`;
// Betikle çizilen içerik betikler kaldırılınca boş kalır: <canvas> o anki görüntüsüyle <img>'e çevrilir,
// oynayan videonun (ör. HLS) o anki karesi kapak resmi (poster) yapılır. Çapraz kaynaklı (tainted) olanlar atlanır.
const FREEZE_MEDIA = `(() => {
  let n = 0;
  for (const c of [...document.querySelectorAll('canvas')]) {
    try {
      if (!c.width || !c.height || c.width * c.height > 16e6) continue;
      const url = c.toDataURL('image/webp', 0.9);
      if (url.length < 1500) continue; // boş canvas
      const img = document.createElement('img');
      for (const a of ['class', 'style', 'id', 'width', 'height', 'aria-label']) if (c.hasAttribute(a)) img.setAttribute(a, c.getAttribute(a));
      if (!img.getAttribute('style')) img.setAttribute('style', 'width:' + c.clientWidth + 'px;height:' + c.clientHeight + 'px');
      img.alt = ''; img.src = url; img.dataset.orbit = 'canvas';
      c.replaceWith(img); n++;
    } catch {}
  }
  for (const v of document.querySelectorAll('video')) {
    // Betikle bağlanan video dosyası (ör. hls('...mp4')) HTML'e yazılır: klonlayıcı indirir, klonda kendi oynar
    if (!v.getAttribute('src') && !v.querySelector('source') && /^https?:/.test(v.currentSrc || '')) {
      v.setAttribute('src', v.currentSrc);
      if (v.loop || !v.paused || v.autoplay) { v.setAttribute('autoplay', ''); v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.removeAttribute('preload'); }
      n++;
    }
    try {
      if (v.readyState < 2 || !v.videoWidth) continue;
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      v.setAttribute('poster', c.toDataURL('image/jpeg', 0.85)); n++;
    } catch {}
  }
  return n;
})()`;

// CSS-in-JS / CSSOM kurallarını, adoptedStyleSheets'i, açık Shadow DOM'u ve geç yüklenen görselleri DOM'a işler;
// hesaplanmış arka plan görsellerinin adreslerini döndürür.
const MATERIALIZE_DOM = `(() => {
  const extra = new Set();
  const collectBg = (bg) => {
    if (!bg || bg === 'none') return;
    for (const m of bg.matchAll(/url\\(\\s*['"]?(https?:[^'")\\s]+)['"]?\\s*\\)/gi)) extra.add(m[1]);
  };
  for (const st of document.querySelectorAll('style')) {
    try {
      if (!st.textContent.trim() && st.sheet?.cssRules?.length) {
        st.textContent = [...st.sheet.cssRules].map((r) => r.cssText).join('\\n');
      }
    } catch {}
  }
  try {
    if (document.adoptedStyleSheets?.length) {
      const rules = [];
      for (const sh of document.adoptedStyleSheets) {
        try { rules.push(...[...sh.cssRules].map((r) => r.cssText)); } catch {}
      }
      if (rules.length) {
        const st = document.createElement('style');
        st.dataset.orbit = 'adopted';
        st.textContent = rules.join('\\n');
        (document.head || document.documentElement).appendChild(st);
      }
    }
  } catch {}
  const serializeShadows = (root, depth = 0) => {
    if (!root || depth >= 8) return;
    for (const el of root.querySelectorAll('*')) {
      const sr = el.shadowRoot;
      if (!sr) continue;
      serializeShadows(sr, depth + 1);
      if (el.querySelector(':scope > template[shadowrootmode]')) continue;
      try {
        const tpl = document.createElement('template');
        tpl.setAttribute('shadowrootmode', 'open');
        let adoptedCss = '';
        try {
          if (sr.adoptedStyleSheets?.length) {
            const r = [];
            for (const sh of sr.adoptedStyleSheets) {
              try { r.push(...[...sh.cssRules].map((x) => x.cssText)); } catch {}
            }
            if (r.length) adoptedCss = '<style data-orbit="shadow-adopted">' + r.join('\\n') + '</style>';
          }
        } catch {}
        tpl.innerHTML = adoptedCss + sr.innerHTML;
        el.prepend(tpl);
      } catch {}
    }
  };
  serializeShadows(document);
  for (const img of document.querySelectorAll('img')) {
    const src = (img.getAttribute('src') || '').trim();
    if (/^https?:/i.test(img.currentSrc || '') && (!src || /^(data:|blob:)/i.test(src))) {
      img.setAttribute('src', img.currentSrc);
    }
  }
  const els = document.querySelectorAll('*');
  const limit = Math.min(els.length, 4000);
  for (let i = 0; i < limit; i++) {
    const el = els[i];
    try {
      collectBg(getComputedStyle(el).backgroundImage);
      collectBg(getComputedStyle(el, '::before').backgroundImage);
      collectBg(getComputedStyle(el, '::after').backgroundImage);
    } catch {}
  }
  return [...extra];
})()`;


class Renderer {
  constructor(jobId, ua, sameSite) {
    this.ua = ua;
    this.ses = session.fromPartition(`orbit-clone-${jobId}`); // 'persist:' yok → yalnızca bellekte
    this.ses.setUserAgent(ua);
    this.ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    this.ses.on('will-download', (e) => e.preventDefault());
    this.inflight = new Map(); // webContents id → bekleyen istek sayısı
    this.found = new Map();    // webContents id → yüklenen dosya adresleri
    this.sameSite = sameSite;
    const wcId = (d) => d.webContentsId ?? d.webContents?.id;
    this.ses.webRequest.onBeforeRequest((d, cb) => {
      const id = wcId(d);
      if (id != null) this.inflight.set(id, (this.inflight.get(id) || 0) + 1);
      // Reklam / izleme istekleri sayfa görünümünü etkilemez ve klona girmemeli
      cb({ cancel: /google-analytics|googletagmanager|doubleclick|facebook\.net\/.*fbevents|hotjar|clarity\.ms/i.test(d.url) });
    });
    const done = (d, ok) => {
      const id = wcId(d);
      if (id != null) this.inflight.set(id, Math.max(0, (this.inflight.get(id) || 1) - 1));
      const statusOk = (d.statusCode >= 200 && d.statusCode < 300) || d.statusCode === 304;
      let take = TAKE.has(d.resourceType);
      if (!take && (d.resourceType === 'xhr' || d.resourceType === 'fetch')) {
        try { take = FETCH_ASSET_RE.test(new URL(d.url).pathname); } catch {}
      }
      if (ok && id != null && take && /^https?:/.test(d.url) && statusOk) {
        if (!this.found.has(id)) this.found.set(id, new Set());
        this.found.get(id).add(d.url.replace(/#.*$/, ''));
      }
    };
    this.ses.webRequest.onCompleted((d) => done(d, true));
    this.ses.webRequest.onErrorOccurred((d) => done(d, false));
  }

  async fetchAsset(url, accept, referer) {
    const headers = {
      accept: accept || '*/*',
      'accept-language': 'tr-TR,tr;q=0.9,en;q=0.8',
      ...(referer ? { referer } : {}),
    };
    const opts = { headers, redirect: 'follow', signal: AbortSignal.timeout(25000) };
    if (typeof this.ses?.fetch === 'function') return this.ses.fetch(url, opts);
    return fetch(url, { ...opts, headers: { 'user-agent': this.ua, ...headers } });
  }

  dispose() {
    this.found.clear();
    this.inflight.clear();
    if (this.ses?.webRequest) {
      this.ses.webRequest.onBeforeRequest(null);
      this.ses.webRequest.onCompleted(null);
      this.ses.webRequest.onErrorOccurred(null);
    }
  }

  async waitIdle(wc, quietMs = 700, maxMs = 15000) {
    const t0 = Date.now(); let quietSince = Date.now();
    while (Date.now() - t0 < maxMs) {
      if ((this.inflight.get(wc.id) || 0) > 0) quietSince = Date.now();
      else if (Date.now() - quietSince >= quietMs) return;
      await sleep(100);
    }
  }

  /** Sayfayı çizer: { html, finalUrl, resources[], shot (PNG Buffer) } */
  async render(url) {
    const win = new BrowserWindow({
      ...VIEW, show: false,
      // Ekran dışı çizim: gizli pencerede requestAnimationFrame durur ve JS animasyonları (ör. Framer Motion)
      // başlangıç karesinde (görünmez) kalır; offscreen modda sayfa gerçek ekrandaki gibi çizilir
      webPreferences: { session: this.ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true },
    });
    const wc = win.webContents;
    wc.setFrameRate(30);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Sayfanın kendi betikleri başka siteye yönlendirmesin
    wc.on('will-navigate', (e, to) => { try { if (!this.sameSite(new URL(to).host)) e.preventDefault(); } catch { e.preventDefault(); } });
    try {
      try {
        await Promise.race([
          wc.loadURL(url).catch((e) => { if (!/ERR_ABORTED/.test(e.message)) throw e; }),
          sleep(30000).then(() => { throw new Error('Sayfa 30 sn içinde açılmadı'); }),
        ]);
      } catch (e) {
        let ready = false;
        try {
          if (/^https?:/i.test(wc.getURL())) {
            const len = await wc.executeJavaScript('document.documentElement?.outerHTML?.length || 0', true);
            if (len > 500) { ready = true; wc.stop(); }
          }
        } catch {}
        if (!ready) throw e;
      }
      await this.waitIdle(wc);
      // Orijinal görünüm: kullanıcının ilk gördüğü hali (kaydırmadan önce, animasyonlar bitmiş)
      await sleep(1200);
      await wc.executeJavaScript(FINISH_ANIM, true).catch(() => {});
      const shot = (await wc.capturePage()).toPNG();
      await wc.executeJavaScript(`(() => {
        for (const el of document.querySelectorAll('img[loading="lazy"], iframe[loading="lazy"]')) el.setAttribute('loading', 'eager');
      })()`, true).catch(() => {});
      // Geç yüklenen görseller ve kaydırınca beliren bölümler için sayfanın sonuna kadar in
      await wc.executeJavaScript(`(async () => {
        const s = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 80; i++) {
          window.scrollBy(0, Math.round(innerHeight * 0.8)); await s(130);
          if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) break;
        }
        await s(400); window.scrollTo(0, 0); await s(300);
        try { await document.fonts.ready; } catch {}
        return true;
      })()`, true).catch(() => {});
      await this.waitIdle(wc, 700, 10000);
      await sleep(1200);
      await wc.executeJavaScript(FINISH_ANIM, true).catch(() => {});
      await wc.executeJavaScript(FREEZE_MEDIA, true).catch(() => {});
      const extraResources = await wc.executeJavaScript(MATERIALIZE_DOM, true).catch(() => []);
      const html = await wc.executeJavaScript(`(() => {
        const dt = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>' : '<!DOCTYPE html>';
        return dt + '\\n' + document.documentElement.outerHTML;
      })()`, true);
      const resources = new Set(this.found.get(wc.id) || []);
      if (Array.isArray(extraResources)) {
        for (const r of extraResources) if (/^https?:/i.test(r)) resources.add(r.replace(/#.*$/, ''));
      }
      return { html, finalUrl: new URL(wc.getURL()), resources: [...resources], shot };
    } finally {
      this.found.delete(wc.id); this.inflight.delete(wc.id);
      win.destroy();
    }
  }
}

/**
 * Klonu internetsiz açar ve ekran görüntüsünü alır. Dönüş: { shot, blocked } (blocked: engellenen internet isteği)
 */
async function renderOffline(file, jobId) {
  const ses = session.fromPartition(`orbit-clone-verify-${jobId}`);
  let blocked = 0;
  ses.webRequest.onBeforeRequest((d, cb) => { if (/^(https?|wss?):/i.test(d.url)) { blocked++; return cb({ cancel: true }); } cb({}); });
  const win = new BrowserWindow({ ...VIEW, show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  try {
    await win.loadFile(file).catch(() => {});
    await win.webContents.executeJavaScript('document.fonts ? document.fonts.ready.then(() => true) : true', true).catch(() => {});
    await sleep(1200);
    await win.webContents.executeJavaScript(FINISH_ANIM, true).catch(() => {});
    return { shot: (await win.webContents.capturePage()).toPNG(), blocked };
  } finally { win.destroy(); }
}

/** İki ekran görüntüsünün benzerliği (0-100): küçültülmüş görüntülerde ortalama renk farkı */
function similarity(pngA, pngB) {
  const W = 360, H = 225;
  const a = nativeImage.createFromBuffer(pngA).resize({ width: W, height: H, quality: 'good' }).toBitmap();
  const b = nativeImage.createFromBuffer(pngB).resize({ width: W, height: H, quality: 'good' }).toBitmap();
  if (!a.length || a.length !== b.length) return 0;
  let diff = 0;
  for (let i = 0; i < a.length; i += 4) diff += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return +(100 * (1 - diff / ((a.length / 4) * 3 * 255))).toFixed(1);
}

module.exports = { Renderer, renderOffline, similarity, VIEW };
