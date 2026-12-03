/* Wexon sayfası — Site Klonlayıcı. app.js'deki S, I, h, $, toast, renderPage yardımcılarını kullanır. */
const W = {
  siteLoaded: false,
  site: {
    status: null, history: [], url: '', maxPages: 30, maxDepth: 3, zip: true, render: true, scripts: 'strip', authorized: false,
    nextjs: true, nextDev: { running: false, dir: null, url: null }, nextBusy: null,
  },
};
const fmtMB = (b) => (b / 1048576).toFixed(1) + ' MB';
const PHASE = {
  pages: 'Sayfalar tarayıcıda çiziliyor',
  assets: 'Dosyalar indiriliyor',
  write: 'Bağlantılar yerel dosyalara çevriliyor',
  verify: 'Klon orijinalle karşılaştırılıyor',
  nextjs: 'Next.js (Node.js) projesi kuruluyor',
  done: '',
};
const simClass = (v) => (v >= 97 ? 'ok' : v >= 85 ? 'warn' : 'old');

async function siteLoad() {
  W.site.status = await api.site.status().catch(() => null);
  W.site.history = await api.site.history().catch(() => []);
  W.site.nextDev = await api.site.nextjsStatus().catch(() => ({ running: false, dir: null, url: null }));
  if (S.page === 'wexon') renderPage();
}

PAGES.wexon = () => `
  <div class="page-head">
    <div><h1>Site Klonlayıcı</h1><p>wexon.dev web stüdyosu · bir siteyi birebir kopyala ve Next.js (Node.js) olarak kur</p></div>
  </div>
  ${siteView()}`;

PAGES.wexonAfter = () => {
  const sf = $('#wxSite');
  if (sf) sf.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(sf);
    W.site.url = fd.get('url'); W.site.maxPages = +fd.get('maxPages'); W.site.maxDepth = +fd.get('maxDepth');
    W.site.zip = !!fd.get('zip'); W.site.nextjs = !!fd.get('nextjs');
    W.site.render = fd.get('mode') !== 'fast'; W.site.scripts = fd.get('scripts') ? 'keep' : 'strip'; W.site.authorized = !!fd.get('authorized');
    if (!W.site.authorized) { toast('Önce sitenin sana ait olduğunu ya da izin aldığını onayla', true); return renderPage(); }
    try { W.site.status = await api.site.start(W.site.url, { maxPages: W.site.maxPages, maxDepth: W.site.maxDepth, zip: W.site.zip, render: W.site.render, scripts: W.site.scripts, nextjs: W.site.nextjs, authorized: true }); } catch (err) { toast(err.message, true); }
    renderPage();
  });
  if (!W.siteLoaded) { W.siteLoaded = true; siteLoad(); }
};

function nextButtons(cloneDir, nextjsDir) {
  const dev = W.site.nextDev;
  const busy = W.site.nextBusy;
  if (nextjsDir) {
    const active = dev?.running && dev.dir === nextjsDir;
    const isStarting = busy === nextjsDir;
    return `
      ${active
        ? `<button class="btn primary sm" type="button" data-next-open="1">${I('external', 14)}Aç (${h((dev.url || '').replace(/^https?:\/\//, ''))})</button>
           <button class="btn danger sm" type="button" data-next-stop="1">${I('stop', 14)}Durdur</button>`
        : `<button class="btn primary sm" type="button" data-next-dev="${h(nextjsDir)}" ${busy ? 'disabled' : ''}>${I('power', 14)}${isStarting ? 'Başlatılıyor…' : 'Next.js Başlat'}</button>`}
      <button class="btn sm" type="button" data-site-open="${h(nextjsDir)}" data-what="show">${I('folder', 14)}Next.js Klasörü</button>`;
  }
  if (!cloneDir) return '';
  const building = busy === cloneDir;
  return `<button class="btn sm" type="button" data-next-build="${h(cloneDir)}" ${busy ? 'disabled' : ''}>${I('package', 14)}${building ? 'Kuruluyor…' : 'Next.js Kur'}</button>`;
}

function siteView() {
  const st = W.site.status;
  const o = W.site;
  const running = st?.state === 'running';
  const pct = st ? Math.min(100, Math.round((st.pages / Math.max(1, Math.min(st.pageLimit, st.pages + st.queued))) * 100)) : 0;
  const sim = st?.similarity;
  const hist = (o.history || []).map((x) => `<div class="rec-item"><span class="wx-av">${I('globe', 16)}</span>
    <div class="txt"><b>${h(x.host)}</b><p>${x.pages} sayfa · ${x.assets} dosya · ${fmtMB(x.bytes)}${x.similarity != null ? ` · benzerlik %${x.similarity}` : ''}${x.nextjsDir ? ' · Next.js hazır' : ''}${x.errors ? ` · ${x.errors} hata` : ''} · ${new Date(x.at).toLocaleString('tr-TR')}${x.state === 'cancelled' ? ' · yarıda kesildi' : ''}</p></div>
    <button class="btn sm" data-site-open="${h(x.dir)}" data-what="index">${I('external', 14)}Aç</button>
    <button class="btn sm" data-site-open="${h(x.dir)}" data-what="show">${I('folder', 14)}Klasör</button>
    ${x.zip ? `<button class="btn sm" data-site-open="${h(x.zip)}" data-what="show">Zip</button>` : ''}
    ${x.state === 'done' || x.pages > 0 ? nextButtons(x.dir, x.nextjsDir) : ''}</div>`).join('');
  const phaseText = running ? (PHASE[st.phase] || '') + (st.current ? ' · ' + st.current : '') : st?.state === 'done' ? 'Tamamlandı' : st?.state === 'cancelled' ? 'Durduruldu' : 'Hata';
  const bar = running ? (st.phase === 'pages' ? pct : st.phase === 'nextjs' ? 97 : st.phase === 'verify' ? 90 : 80) : 100;
  return `
    <section class="page-banner mesh rose">
      <div><span class="kicker">wexon.dev · web stüdyosu</span><h2>Bir siteyi birebir klonla</h2>
        <p>Her sayfa gerçek bir tarayıcıda çizilir; JavaScript ile oluşan içerik, yazı tipleri ve sonradan yüklenen görseller dahil kopyalanır, internetsiz açılır ve istersen otomatik olarak çalışır bir Next.js (Node.js) projesine dönüştürülür.</p></div>
      ${sim ? `<div class="banner-stats"><div class="stat glass"><b>%${sim.avg}</b><span>ortalama benzerlik</span></div><div class="stat glass"><b>${sim.pages.length}</b><span>sayfa karşılaştırıldı</span></div><div class="stat glass"><b>${sim.blocked}</b><span>internet isteği (çevrimdışı)</span></div><div class="stat glass"><b>${st.assets}</b><span>dosya</span></div></div>` : ''}
    </section>
    <form class="card form" id="wxSite">
      <div class="row" style="flex-wrap:nowrap"><label class="search" style="box-shadow:none;background:var(--surface-2)">${I('globe')}<input name="url" placeholder="https://ornek.com" value="${h(o.url)}" required ${running ? 'disabled' : ''}></label>
        ${running ? `<button class="btn danger" type="button" data-wx="site-cancel">${I('stop')}Durdur</button>` : `<button class="btn primary" type="submit">${I('download')}Klonla</button>`}</div>
      <div class="row wx-site-opts">
        <div class="seg"><label class="${o.render ? 'active' : ''}"><input type="radio" name="mode" value="render" ${o.render ? 'checked' : ''} hidden>Birebir (tarayıcıda çiz)</label><label class="${o.render ? '' : 'active'}"><input type="radio" name="mode" value="fast" ${o.render ? '' : 'checked'} hidden>Hızlı (yalnızca HTML)</label></div>
        <label class="field"><span class="sub">En çok sayfa</span><input class="input sm" name="maxPages" type="number" min="1" max="1000" value="${o.maxPages}"></label>
        <label class="field"><span class="sub">Derinlik</span><input class="input sm" name="maxDepth" type="number" min="0" max="10" value="${o.maxDepth}"></label>
        <label class="switch compact"><input type="checkbox" name="scripts" ${o.scripts === 'keep' ? 'checked' : ''}><span>Betikleri koru<small>Kapalı: statik, birebir görünüm (önerilen)</small></span></label>
        <label class="switch compact"><input type="checkbox" name="nextjs" ${o.nextjs ? 'checked' : ''}><span>Next.js projesi kur<small>Node.js App Router + npm install</small></span></label>
        <label class="switch compact"><input type="checkbox" name="zip" ${o.zip ? 'checked' : ''}><span>Zip oluştur</span></label>
      </div>
      <label class="switch wx-auth"><input type="checkbox" name="authorized" ${o.authorized ? 'checked' : ''}><span>Bu site bana (ya da müşterime) ait veya sahibinden kopyalama izni aldım<small>Başkasının sitesini izinsiz kopyalamak telif hakkı ihlali olabilir; klonu başkasının adıyla yayınlamak dolandırıcılık sayılır.</small></span></label>
    </form>
    ${st ? `<div class="card" style="margin-top:14px"><div class="card-head"><div><h3>${h(st.host)}</h3><p class="sub">${h(phaseText)}</p></div>
        <div class="row" style="gap:6px">${!running && st.dir ? `<button class="btn primary sm" data-site-open="${h(st.dir)}" data-what="index">${I('external', 14)}Klonu aç</button><button class="btn sm" data-site-open="${h(st.dir)}" data-what="show">${I('folder', 14)}Klasör</button>${st.state === 'done' || st.pages > 0 ? nextButtons(st.dir, st.nextjs?.dir) : ''}` : ''}</div></div>
      <div class="upbar" style="margin-bottom:10px"><i style="width:${bar}%"></i></div>
      <div class="row">${[[`${st.pages}/${st.pageLimit}`, 'sayfa'], [st.assets, 'dosya'], [fmtMB(st.bytes), 'indirildi'], [st.errors, 'hata'], ...(st.nextjs?.pages ? [[`${st.nextjs.pages} rota`, st.nextjs.installed ? 'Next.js hazır' : 'Next.js (kurulum bekliyor)']] : [])].map(([n, l]) => `<span class="chip"><b>${n}</b> ${l}</span>`).join('')}</div>
      ${sim?.pages?.length ? `<div class="section-title" style="margin-top:18px">Orijinal ile klon karşılaştırması</div><div class="rec-list">${sim.pages.map((p) => `<div class="rec-item"><span class="age ${simClass(p.score)}">%${p.score}</span><div class="txt"><b>${h(p.page)}</b></div>
          <button class="btn sm" data-site-open="${h(p.original)}" data-what="file">Orijinal</button><button class="btn sm" data-site-open="${h(p.clone)}" data-what="file">Klon</button></div>`).join('')}</div>` : ''}
      ${st.warning && !running ? `<p class="note">${I('alert', 14)}<span>${h(st.warning)}</span></p>` : ''}
      ${st.failReason && !running ? `<p class="note">${I('alert', 14)}<span>${h(st.failReason)}</span></p>` : ''}
      ${st.errorList?.length && !running ? `<details style="margin-top:10px"><summary class="sub">Hatalar (${st.errors})</summary><div class="mono" style="margin-top:6px">${st.errorList.map((e) => `${h(e.url)} — ${h(e.error)}`).join('<br>')}</div></details>` : ''}</div>` : ''}
    <div class="card" style="margin-top:14px"><div class="card-head"><div><h3>Klonlar</h3><p class="sub">Belgeler › Orbit Siteler</p></div></div>
      <div class="rec-list">${hist || '<div class="empty small">Henüz site klonlanmadı.</div>'}</div></div>`;
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-site-open],[data-wx="site-cancel"],[data-next-build],[data-next-dev],[data-next-stop],[data-next-open]');
  if (!t || t.disabled) return;
  if (t.dataset.siteOpen) { try { await api.site.open(t.dataset.siteOpen, t.dataset.what); } catch (err) { toast(err.message, true); } return; }
  if (t.dataset.wx === 'site-cancel') { await api.site.cancel(); return; }
  if (t.dataset.nextOpen) { try { await api.site.nextjsOpen(); } catch (err) { toast(err.message, true); } return; }
  if (t.dataset.nextStop) { try { await api.site.nextjsStop(); toast('Next.js sunucusu durduruldu'); } catch (err) { toast(err.message, true); } return; }
  if (t.dataset.nextBuild) {
    W.site.nextBusy = t.dataset.nextBuild; renderPage();
    try {
      const r = await api.site.nextjsBuild(t.dataset.nextBuild);
      if (W.site.status?.dir === t.dataset.nextBuild) W.site.status.nextjs = r;
      toast(r.installed ? `Next.js projesi kuruldu (${r.pages} sayfa)` : `Next.js oluşturuldu (npm install uyarısı: ${r.installError || 'kontrol et'})`, !r.installed);
    } catch (err) { toast(err.message, true); }
    W.site.nextBusy = null;
    W.site.history = await api.site.history().catch(() => W.site.history);
    renderPage();
    return;
  }
  if (t.dataset.nextDev) {
    W.site.nextBusy = t.dataset.nextDev; renderPage();
    try {
      const r = await api.site.nextjsDev(t.dataset.nextDev);
      W.site.nextDev = r;
      toast(`Next.js çalışıyor: ${r.url}`);
    } catch (err) { toast(err.message, true); }
    W.site.nextBusy = null; renderPage();
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches('#wxSite input[name=mode]')) { W.site.render = t.value !== 'fast'; return renderPage(); }
  if (t.matches('#wxSite input[name=authorized]')) { W.site.authorized = t.checked; }
});

api.site.onStatus((st) => { W.site.status = st; if (S.page === 'wexon' && !document.activeElement?.matches('input')) renderPage(); });
api.site.onHistory((list) => { W.site.history = list; if (S.page === 'wexon') renderPage(); });
api.site.onNextjsStatus((st) => { W.site.nextDev = st; if (S.page === 'wexon') renderPage(); });
