require('../helpers/stub-electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { convertToNextjs, NH } = require('../../src/main/services/site-nextjs');

test('NH yardımcıları: paket adı, rota üretimi ve CSS/tag çözümleme', () => {
  assert.equal(NH.sanitizePkgName('www.Wexon.dev:8443'), 'www-wexon-dev-8443');
  assert.equal(NH.sanitizePkgName('123.example.com'), 'site-123-example-com');

  const used = new Set();
  assert.equal(NH.routeFor('index.html', used), '/');
  assert.equal(NH.routeFor('hakkimizda/index.html', used), '/hakkimizda');
  assert.equal(NH.routeFor('blog/ilk-yazi/index.html', used), '/blog/ilk-yazi');
  assert.equal(NH.routeFor('iletisim.html', used), '/iletisim');
  assert.equal(NH.routeFor('urun.php.html', used), '/urun-php');
  assert.equal(NH.routeFor('api/index.html', used), '/p-api');
  assert.equal(NH.routeFor('_next/data/index.html', used), '/p-_next/data');
  assert.equal(NH.routeFor('hakkimizda.html', used), '/hakkimizda-2');

  assert.deepEqual(
    NH.cssTextToReactStyle('background-color: #111 !important; --brand-color: #f0f; font-size: 16px'),
    { backgroundColor: '#111', '--brand-color': '#f0f', fontSize: '16px' },
  );
  assert.deepEqual(
    NH.parseTagAttrs('<body class="home dark" style="color: #fff" data-theme="noir">'),
    { className: 'home dark', style: { color: '#fff' }, 'data-theme': 'noir' },
  );

  const page = NH.extractPage(`<!DOCTYPE html>
    <html lang="tr" class="dark"><head>
      <title>Ana &amp; Sayfa</title>
      <meta content="Kısa açıklama" name="description">
      <link rel="icon" href="/assets/favicon.ico">
      <link rel="stylesheet" href="/assets/app.css">
      <style>.hero{color:red}</style>
      <script type="application/ld+json">{"@type":"WebSite"}</script>
    </head><body class="main"><main>Merhaba</main></body></html>`);
  assert.equal(page.title, 'Ana & Sayfa');
  assert.equal(page.description, 'Kısa açıklama');
  assert.equal(page.icon, '/assets/favicon.ico');
  assert.deepEqual(page.stylesheets, ['/assets/app.css']);
  assert.deepEqual(page.styles, ['.hero{color:red}']);
  assert.deepEqual(page.jsonLd, ['{"@type":"WebSite"}']);
  assert.deepEqual(page.htmlAttrs, { lang: 'tr', className: 'dark' });
  assert.deepEqual(page.bodyAttrs, { className: 'main' });
  assert.equal(page.bodyHtml, '<main>Merhaba</main>');
});

test('convertToNextjs: çok sayfalı klonu App Router projesine dönüştürür ve /_next çakışmasını önler', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-nextjs-test-'));
  const cloneDir = path.join(tmp, 'ornek.com_20261203-1300');
  const nextDir = `${cloneDir}-nextjs`;
  try {
    fs.mkdirSync(path.join(cloneDir, 'hakkimizda'), { recursive: true });
    fs.mkdirSync(path.join(cloneDir, '_next', 'static', 'css'), { recursive: true });
    fs.mkdirSync(path.join(cloneDir, '_harici', 'cdn.x.com'), { recursive: true });
    fs.mkdirSync(path.join(cloneDir, 'img'), { recursive: true });
    fs.mkdirSync(path.join(cloneDir, '_orbit'), { recursive: true });

    fs.writeFileSync(path.join(cloneDir, '_next', 'static', 'css', 'app.css'), 'body{margin:0}');
    fs.writeFileSync(path.join(cloneDir, '_harici', 'cdn.x.com', 'hero.webp'), 'webp');
    fs.writeFileSync(path.join(cloneDir, 'img', 'a.png'), 'png1');
    fs.writeFileSync(path.join(cloneDir, 'img', 'a@2x.png'), 'png2');
    fs.writeFileSync(path.join(cloneDir, 'img', 'sprite.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(cloneDir, '_orbit', '1-orijinal.png'), 'skip');
    fs.writeFileSync(path.join(cloneDir, '_orbit-ozet.json'), '{}');

    fs.writeFileSync(path.join(cloneDir, 'index.html'), `<!DOCTYPE html>
      <html lang="tr" class="dark"><head>
        <title>Ana Sayfa</title>
        <link rel="stylesheet" href="./_next/static/css/app.css">
        <style>.bg{background:url('./img/a.png')}</style>
      </head><body class="home" style="background-color:#111">
        <nav><a href="./hakkimizda/index.html#ekip">Hakkımızda</a><a href="https://google.com">Dış</a></nav>
        <img src="./_harici/cdn.x.com/hero.webp" srcset="./img/a.png 1x, ./img/a@2x.png 2x">
        <svg><use xlink:href="./img/sprite.svg#star" /></svg>
      </body></html>`);

    fs.writeFileSync(path.join(cloneDir, 'hakkimizda', 'index.html'), `<!DOCTYPE html>
      <html><head><title>Hakkımızda</title></head><body>
        <a href="../index.html">Ana Sayfa</a>
        <img src="../img/a.png">
      </body></html>`);

    const res = await convertToNextjs(cloneDir, { install: false });
    assert.equal(res.dir, nextDir);
    assert.equal(res.pages, 2);
    assert.equal(res.assets, 5);
    assert.deepEqual(res.routes.sort(), ['/', '/hakkimizda'].sort());
    assert.equal(res.installed, false);

    const pkg = JSON.parse(fs.readFileSync(path.join(nextDir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'ornek-com');
    assert.ok(pkg.dependencies.next);
    assert.ok(pkg.scripts.dev.includes('next dev'));

    assert.ok(fs.existsSync(path.join(nextDir, 'next.config.mjs')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'app', 'layout.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'app', 'page.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'app', 'hakkimizda', 'page.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'components', 'PageView.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'components', 'BodySync.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'public', 'assets', '_next', 'static', 'css', 'app.css')));
    assert.ok(!fs.existsSync(path.join(nextDir, 'public', '_next')), 'public/_next olmamalı');
    assert.ok(!fs.existsSync(path.join(nextDir, 'public', 'assets', '_orbit')), '_orbit kopyalanmamalı');

    const rootPageJsx = fs.readFileSync(path.join(nextDir, 'src', 'app', 'page.jsx'), 'utf8');
    assert.match(rootPageJsx, /"\/assets\/_next\/static\/css\/app\.css"/);
    assert.match(rootPageJsx, /"\\\/img\\\/a\.png"|\/assets\/img\/a\.png/);

    const indexContent = fs.readFileSync(path.join(nextDir, 'src', 'content', 'index.html'), 'utf8');
    assert.match(indexContent, /href="\/hakkimizda#ekip"/);
    assert.match(indexContent, /href="https:\/\/google\.com"/);
    assert.match(indexContent, /src="\/assets\/_harici\/cdn\.x\.com\/hero\.webp"/);
    assert.match(indexContent, /\/assets\/img\/a\.png 1x, \/assets\/img\/a@2x\.png 2x/);
    assert.match(indexContent, /xlink:href="\/assets\/img\/sprite\.svg#star"/);

    const aboutContent = fs.readFileSync(path.join(nextDir, 'src', 'content', 'hakkimizda.html'), 'utf8');
    assert.match(aboutContent, /href="\/"/);
    assert.match(aboutContent, /src="\/assets\/img\/a\.png"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('convertToNextjs: kök index.html olmadan alt yol başlangıç sayfasını "/" rotasına bağlar', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-nextjs-subpath-'));
  const cloneDir = path.join(tmp, 'ornek.com_20261203-1320');
  const nextDir = `${cloneDir}-nextjs`;
  try {
    fs.mkdirSync(path.join(cloneDir, 'demo', 'v2'), { recursive: true });
    fs.mkdirSync(path.join(cloneDir, 'css'), { recursive: true });
    fs.writeFileSync(path.join(cloneDir, 'css', 'site.css'), 'body{color:#222}');
    fs.writeFileSync(path.join(cloneDir, '_orbit-ozet.json'), JSON.stringify({ baslangicSayfa: 'demo/v2/index.html' }));
    fs.writeFileSync(path.join(cloneDir, 'demo', 'v2', 'index.html'), `<!DOCTYPE html>
      <html><head><title>Demo V2</title><link rel="stylesheet" href="../../css/site.css"></head>
      <body><h1>Alt Yol Demo</h1><a href="./index.html">Yenile</a></body></html>`);

    const res = await convertToNextjs(cloneDir, { install: false });
    assert.deepEqual(res.routes, ['/']);
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'app', 'page.jsx')));
    assert.ok(fs.existsSync(path.join(nextDir, 'src', 'content', 'index.html')));

    const pageJsx = fs.readFileSync(path.join(nextDir, 'src', 'app', 'page.jsx'), 'utf8');
    assert.match(pageJsx, /"\/assets\/css\/site\.css"/);
    const content = fs.readFileSync(path.join(nextDir, 'src', 'content', 'index.html'), 'utf8');
    assert.match(content, /href="\/"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
