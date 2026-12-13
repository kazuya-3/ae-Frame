/**
 * 実際のブラウザで通しに動かす検証。
 *
 *   npm run build && npm test
 *
 * 透過の良し悪しは目で見ないと分からない、と思われがちだけれど、
 * 「四隅が透明か」「囲まれた白が残っているか」「グローが階調で残っているか」は
 * 出力画素のアルファを読めば機械的に確かめられる。ここではそれをやっている。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from './fixtures.mjs';
import {
  checkDist,
  checkOgSource,
  checkTipCopy,
  checkRepoWords,
  checkRepoSecrets,
} from '../tools/check-dist.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const FIXTURES = build();
const PORT = Number(process.env.PORT ?? 4180);
const BASE = `http://127.0.0.1:${PORT}/`;
/*
  ここには「応援のリンクを設定した版」をもう1本ビルドする仕掛けがあった。

  応援（チップ）は、設定を空にすれば消える作りにしてあり、
  本番は空・臨時ビルドは入り、という二重の状態を検証していた。

  2026-08 の Stripe の審査を通したあと、決済まわりを丸ごと外した。
  設定そのものが無いので、二重に持つ状態も無い。配るものは1本だけになった。

  戻すときは、この仕掛けから作り直すことになる。
  そのとき何を満たす必要があるかは docs/stripe-compliance.md に書いてある。
*/

const failures = [];
let checks = 0;

function check(name, ok, extra = '') {
  checks++;
  console.log(
    `  ${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}  ${name}${extra ? '  ' + extra : ''}`,
  );
  if (!ok) failures.push(name);
}

/* ---------------- 静的サーバー ---------------- */

function serve(dir = 'dist', port = PORT) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
      const http=require('http'),fs=require('fs'),path=require('path');
      const root=${JSON.stringify(join(root, dir))};
      const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png',
        '.svg':'image/svg+xml','.wasm':'application/wasm','.webmanifest':'application/manifest+json'};
      http.createServer((req,res)=>{
        /*
          お試しリンクのような「枠の中で開かれた状態」を再現する。
          allow-downloads を渡さないのがこの再現の要で、
          このときブラウザは <a download> を例外も出さずに黙って捨てる。
        */
        if(req.url.split('?')[0]==='/__embed') {
          res.writeHead(200,{'Content-Type':'text/html'});
          return res.end('<!doctype html><meta charset=utf-8>'
            + '<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%}</style>'
            + '<iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="/"></iframe>');
        }
        let url=decodeURIComponent(req.url.split('?')[0]);
        let p=path.join(root, url);
        if(!p.startsWith(root)) { res.writeHead(403); return res.end(); }
        if(fs.existsSync(p)&&fs.statSync(p).isDirectory()) p=path.join(p,'index.html');
        if(!fs.existsSync(p)) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200,{'Content-Type':types[path.extname(p)]||'application/octet-stream'});
        fs.createReadStream(p).pipe(res);
      }).listen(${port});
      `,
    ],
    { stdio: 'ignore' },
  );
  return child;
}

/** 条件が立つまで待つ。立たなければ時間切れでそのまま返す（判定は呼び出し側で）。 */
async function waitFor(fn, timeout = 10000, interval = 150) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

/*
  つまみを、**見えている数字のほう**から決める。

  レールに直接 fill すると、レールの目盛りの取りかたに検証が縛られる。
  「大きさ」は等比の目盛りにしたので、レール上の 60 は 60% ではない。
  数字の欄はどちらでも実寸なので、こちらから入れれば目盛りを変えても
  検証は動かない。人が打つときに使うのも、こちらの欄。
*/
async function setSlider(page, name, value) {
  const box = page.getByLabel(new RegExp(`${name}（数字で入力）`));
  /*
    焦点を当てるのと打ちこむのを、分けておく。

    この欄は焦点が当たった瞬間に中身が「100%」から「100」に入れ替わる
    （単位を消して、そのまま打てるようにするため）。同じ動作の中で
    打ちこむと、入れ替わりと打ちこみが混ざって **100180** のような
    値になり、上限の 400% に丸められる。
    実際それで「大きさを変えたつもりで変わっていない」検証が3件通っていた。
    人が指で触るときは、押してから打つまでに間があるので起きない。
  */
  await box.click();
  await page.waitForTimeout(150);
  await box.fill(String(value));
  await box.press('Enter');
  await page.waitForTimeout(150);
}

/** つまみの、いま見えている数字（単位つきの文字列） */
async function sliderText(page, name) {
  return page.getByLabel(new RegExp(`${name}（数字で入力）`)).inputValue();
}

/*
  文字と地の明るさの比（WCAG のコントラスト比）。

  色の名前で見張ると、色を変えるたびに検証も直すことになり、
  そのうち「検証のほうを合わせる」になる。比で見張れば、
  選びかたを間違えたときだけ落ちる。

  地は、その要素自身が透明なら親をさかのぼって探す。
  文字側に透明度が付いていたら、地に重ねた見えかたの色に直してから測る。
*/
async function contrastOf(page, fgSel, bgSel) {
  return page.evaluate(
    ([fgSel, bgSel]) => {
      const parse = (s) => (s.match(/[\d.]+/g) || []).map(Number);

      /* 透明でない地に当たるまでさかのぼる */
      const solidBg = (el) => {
        for (let n = el; n; n = n.parentElement) {
          const c = parse(getComputedStyle(n).backgroundColor);
          if (c.length >= 3 && (c[3] === undefined || c[3] > 0.99)) return c.slice(0, 3);
        }
        return [255, 255, 255];
      };

      const lum = ([r, g, b]) => {
        const f = (v) => {
          const x = v / 255;
          return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };

      const fgEl = document.querySelector(fgSel);
      const bgEl = bgSel ? document.querySelector(bgSel) : fgEl;
      if (!fgEl || !bgEl) return 0;

      const bg = solidBg(bgEl);
      const fgRaw = parse(getComputedStyle(fgEl).color);
      const a = fgRaw[3] === undefined ? 1 : fgRaw[3];
      /* 文字が半透明なら、地に重ねた見えかたの色で測る */
      const fg = [0, 1, 2].map((i) => fgRaw[i] * a + bg[i] * (1 - a));

      const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    },
    [fgSel, bgSel],
  );
}

/* ---------------- 画面操作のヘルパー ---------------- */

const PHONE = { width: 390, height: 900 };

/*
  opts.context … 同じ端末として続きを開きたいときに渡す。
    browser.newPage() は毎回まっさらな入れ物を作るので、
    localStorage も IndexedDB も引き継がれない。
    「閉じてから開き直しても残っている」を確かめるには、入れ物のほうを共有する。
  opts.stopAt … 'frame' でフレームをえらぶ画面まで進めて止める。
*/
async function openFrame(browser, frameFile, photoFile = 'photo-color.png', opts = {}) {
  const origin = opts.origin ?? BASE;
  const page = opts.context
    ? await opts.context.newPage()
    : await browser.newPage({ viewport: PHONE });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  // AI モデルの取得は外部通信。検証では止めて、通信できない端末を再現する。
  let aiRequested = false;
  const blockAi = (r) => {
    aiRequested = true;
    r.abort();
  };
  await page.route('**huggingface.co/**', blockAi);
  await page.route('**cdn.jsdelivr.net/**', blockAi);

  await page.goto(origin, { waitUntil: 'networkidle' });
  await page
    .getByRole('button', { name: 'はじめる' })
    .click()
    .catch(() => {});
  await page.setInputFiles('input[type=file]', join(FIXTURES, photoFile));
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
  await page.waitForTimeout(250);
  if (opts.stopAt !== 'frame') {
    await page.setInputFiles('input[type=file]', join(FIXTURES, frameFile));
    await page.waitForTimeout(4000);
  }

  return { page, errors, aiRequested: () => aiRequested };
}

/** プレビュー上の相対座標(0..1)のアルファ */
const alphaAt = (page, fx, fy) =>
  page.evaluate(
    ([fx, fy]) => {
      const c = document.querySelector('.preview canvas');
      const d = c.getContext('2d');
      return d.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data[3];
    },
    [fx, fy],
  );

const alphaHistogram = (page) =>
  page.evaluate(() => {
    const c = document.querySelector('.preview canvas');
    const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let opaque = 0;
    let semi = 0;
    let clear = 0;
    for (let i = 3; i < px.length; i += 4) {
      const a = px[i];
      if (a > 240) opaque++;
      else if (a < 10) clear++;
      else semi++;
    }
    const n = c.width * c.height;
    return { opaque: opaque / n, semi: semi / n, clear: clear / n };
  });

/* ---------------- 本体 ---------------- */

const server = serve();
await new Promise((r) => setTimeout(r, 900));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });

try {
  console.log('\n■ 線画（白地に黒い線）');
  {
    const { page, errors } = await openFrame(browser, 'lineart.png');
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);
    check('線そのものは残る', (await alphaAt(page, 0.5, 0.08)) > 240);
    check('AIを使わずに済む', errors.length === 0);
    await page.close();
  }

  console.log('\n■ すでに透過ずみの PNG');
  {
    const { page, aiRequested } = await openFrame(browser, 'already-transparent.png');
    check('もとの透過をそのまま通す', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('絵は消さない', (await alphaAt(page, 0.5, 0.08)) > 240);
    check('まん中の穴は透明のまま', (await alphaAt(page, 0.5, 0.5)) < 10);
    check('よけいな処理をしない（AIを呼ばない）', !aiRequested());
    await page.close();
  }

  /*
    透過ずみ＋半透明グローは、いちばん壊しやすい入力。
    すでに正しいアルファが付いているので、色にもアルファにも
    さわらずに通さなければならない。
  */
  console.log('\n■ 透過ずみ＋半透明のグロー（さわってはいけない入力）');
  {
    const { page } = await openFrame(browser, 'transparent-glow.png');
    const probe = await page.evaluate(() => {
      const c = document.querySelector('.preview canvas');
      const d = c.getContext('2d');
      const at = (fx, fy) => [
        ...d.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data,
      ];
      // 中心から外へ走査し、アルファが中くらいの画素をひとつ拾う
      const cx = c.width >> 1;
      const row = d.getImageData(0, c.height >> 1, c.width, 1).data;
      let mid = null;
      for (let x = cx; x < c.width; x++) {
        const a = row[x * 4 + 3];
        if (a > 90 && a < 170) {
          mid = [row[x * 4], row[x * 4 + 1], row[x * 4 + 2], a];
          break;
        }
      }
      return { corner: at(0.01, 0.01), hole: at(0.5, 0.5), mid };
    });

    check('四隅は透明のまま', probe.corner[3] < 6, `alpha=${probe.corner[3]}`);
    check('まん中の穴は透明のまま', probe.hole[3] < 6, `alpha=${probe.hole[3]}`);
    check(
      '半透明のグローが残っている',
      probe.mid != null,
      probe.mid ? `alpha=${probe.mid[3]}` : '見つからない',
    );

    if (probe.mid) {
      // 元の色は水色 (34, 226, 226)。ここがずれていたら、
      // 付いていない背景色を引き算してしまっている。
      const [r, g, b] = probe.mid;
      const near = (v, t) => Math.abs(v - t) <= 12;
      check(
        '半透明部分の色が変わっていない',
        near(r, 34) && near(g, 226) && near(b, 226),
        `rgb=${r},${g},${b}（元 34,226,226）`,
      );
    }
    await page.close();
  }

  /*
    白い背景の上では、うすい光とうすい絵の具は同じ色になる。区別する手立ては無い。

    そこで既定は「消しすぎない」側に倒してある。光は階調ではなく色として残り、
    階調が欲しい人は「光のにじみを残す」を上げる。両方を確かめる。
  */
  console.log('\n■ ネオン（外周のグローが白地へにじむ）');
  {
    const { page } = await openFrame(browser, 'neon.png');
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);
    check('リング本体は完全に不透明', (await alphaAt(page, 0.5, 0.119)) > 240);
    // 既定では光を消さない。グローの明るいところが残っていること。
    check(
      '既定でグローの色が残る',
      (await alphaAt(page, 0.5, 0.075)) > 200,
      `alpha=${await alphaAt(page, 0.5, 0.075)}`,
    );

    // 逃げ道が本当に効くか。上げれば階調が戻る。
    await page.getByRole('button', { name: /うまく消えないときは/ }).click();
    await page.waitForTimeout(250);
    await page.getByRole('slider', { name: '光のにじみを残す' }).fill('30');
    await page.waitForTimeout(700);
    const h = await alphaHistogram(page);
    check(
      '「光のにじみを残す」を上げると階調が戻る',
      h.semi > 0.04,
      `半透明 ${(h.semi * 100).toFixed(1)}%`,
    );
    await page.close();
  }

  console.log('\n■ 祭（提灯の紙・狐面のような囲まれた白）');
  {
    const { page } = await openFrame(browser, 'festival.png');
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);
    for (const [label, ang] of [
      ['提灯の紙', -0.6],
      ['狐面の白', 2.4],
    ]) {
      const a = await alphaAt(page, 0.5 + 0.38 * Math.cos(ang), 0.5 + 0.38 * Math.sin(ang));
      check(`囲まれた白（${label}）に穴が開かない`, a > 240, `alpha=${a}`);
    }
    await page.close();
  }

  console.log('\n■ 金魚（うすい水色＋囲まれた白い泡）');
  {
    const { page } = await openFrame(browser, 'water.png');
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);
    const ring = await alphaAt(page, 0.5, 0.13);
    check('うすい色が半透明にならない', ring > 240, `alpha=${ring}`);
    const bubble = await alphaAt(page, 0.87, 0.5);
    check('囲まれた白い泡が残る', bubble > 240, `alpha=${bubble}`);
    await page.close();
  }

  console.log('\n■ クリスタル（白いガラスを白地に＝色では判別不能）');
  {
    const { page, aiRequested } = await openFrame(browser, 'glass.png');
    const offer = page.getByRole('button', { name: /AIできれいにする/ });
    await waitFor(async () => (await offer.count()) === 1, 15000);
    check('絵が消えたら AI をすすめる', (await offer.count()) === 1);
    check('すすめただけでは、まだ取りにいかない', !aiRequested());
    check(
      'AIが使えなくても次へ進める',
      await page.getByRole('button', { name: /これでOK/ }).isEnabled(),
    );
    await page.close();
  }

  console.log('\n■ ざらざらした背景（色キーでは抜けない）');
  {
    const { page, aiRequested } = await openFrame(browser, 'noisy-bg.png');
    const offer = page.getByRole('button', { name: /AIできれいにする/ });
    await waitFor(async () => (await offer.count()) === 1, 15000);
    check('背景が残ったら AI をすすめる', (await offer.count()) === 1);
    check('すすめただけでは、まだ取りにいかない', !aiRequested());
    check(
      'AIが使えなくても次へ進める',
      await page.getByRole('button', { name: /これでOK/ }).isEnabled(),
    );
    await page.close();
  }

  /*
    AI は数十MB。**押されるまで取りにいかない。**

    前は、色キーで抜けなかったら黙って AI に回していた。画面には
    「AIできれいにしています」としか出ないので、スマホの回線で数十MB落ちていることが
    利用者に分からない。しかも色キーの結果は画面に出ているので、
    数字や筆で直せば済んだ人まで巻き込んでいた。

    いまは、取ってあるかどうかで態度を変える。
      - 取っていない … すすめるだけで止まる。押されたら取りにいく
      - 取ってある   … 通信は起きないので、何も聞かずに動かす
  */
  console.log('\n■ AIは、押されるまで取りにいかない');
  {
    const { page, aiRequested } = await openFrame(browser, 'glass.png');
    const offer = page.getByRole('button', { name: /AIできれいにする/ });
    await waitFor(async () => (await offer.count()) === 1, 15000);

    check('押す前は、1バイトも取りにいっていない', !aiRequested());
    check(
      '待たせない（すすめている間も、次へ進める）',
      await page.getByRole('button', { name: /これでOK/ }).isEnabled(),
    );
    check(
      '通信が要ることを、押す前に言っている',
      /数十MB/.test(await page.locator('.stack').first().innerText()),
    );

    await offer.click();
    await waitFor(aiRequested, 20000);
    check('押したら、そこで初めて取りにいく', aiRequested());
    await page.close();
  }

  {
    /*
      すでにこの端末に取ってある場合。通信は起きないので、聞かずに動かす。
      transformers.js の貯め先（caches の 'transformers-cache'）に鍵を1本置いて再現する。
    */
    const page = await browser.newPage({ viewport: PHONE });
    let aiRequested = false;
    await page.route('**huggingface.co/**', (r) => {
      aiRequested = true;
      r.abort();
    });
    await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
    await page.addInitScript(async () => {
      const cache = await caches.open('transformers-cache');
      await cache.put(
        'https://huggingface.co/onnx-community/BiRefNet_lite/resolve/main/config.json',
        new Response('{}'),
      );
    });
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(250);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'glass.png'));

    await waitFor(() => aiRequested, 20000);
    check('もう取ってあるなら、聞かずに動かす', aiRequested);
    check(
      'そのときは、すすめる文を出さない',
      (await page.getByRole('button', { name: /AIできれいにする/ }).count()) === 0,
    );
    await page.close();
  }

  /*
    どちらの AI を先に試すか。

    どちらが上かは渡されるフレーム次第で入れ替わるので、こちらでは決めない。
    決められないなら、うまくいかなかった人がその場で試せるようにする。
    そのスイッチは「うまく消えないときは」の中だけに置き、AI を通ったあとにだけ出す。

    ここでは推論の中身は見られない（この環境は huggingface.co を遮断している）。
    見えるのは**何を取りにいったか**で、順番の話はそれで足りる。
    切り替えたのに前のモデルを取りにいく、という壊れかたが実際にあり得る
    （設定を変えた直後の再計算が、変える前の設定を閉じこめた関数で走る）。

    あわせて、**非商用ライセンスのモデルを取りにいかないこと**も見る。
    お礼を受け取る形にした以上、条件付きのものが黙って動く経路を残さない。
    どちらの側を選んでも、どの控えに落ちても、一度も出てこないことを数える。
  */
  console.log('\n■ どちらのAIを先に試すか');
  {
    const page = await browser.newPage({ viewport: PHONE });
    let asked = [];
    const askedAll = [];
    await page.route('**huggingface.co/**', (r) => {
      asked.push(r.request().url());
      askedAll.push(r.request().url());
      r.abort();
    });
    await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(250);
    // 色では抜けないデザイン。AI をすすめられるので、押して取りにいかせる。
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'glass.png'));
    const offer = page.getByRole('button', { name: /AIできれいにする/ });
    await waitFor(async () => (await offer.count()) === 1, 20000);
    await offer.click();
    await waitFor(() => asked.length > 0, 20000);
    check('はじめは BiRefNet を取りにいく', /BiRefNet/i.test(asked[0] ?? ''), asked[0] ?? 'なし');

    await page.waitForTimeout(2500);
    await page.getByRole('button', { name: /うまく消えないときは/ }).click();
    await page.waitForTimeout(400);
    const alt = page.getByRole('button', { name: /べつのAIで試す/ });
    check('切り替えるスイッチは、AIを通ったあとに出る', (await alt.count()) === 1);

    asked = [];
    await alt.click();
    await waitFor(() => asked.length > 0, 20000);
    check(
      '切り替えると、こんどは MODNet を取りにいく',
      /modnet/i.test(asked[0] ?? ''),
      asked[0] ?? 'なし',
    );

    const nc = askedAll.filter((u) => /rmbg/i.test(u));
    check(
      '非商用ライセンスのモデルは、どちらの側でも取りにいかない',
      askedAll.length > 0 && nc.length === 0,
      nc[0] ?? `${askedAll.length}件、どれもRMBGではない`,
    );
    await page.close();
  }

  /*
    切り替えるスイッチは、AI を通っていない画面には出さない。
    出すと「AIを使う道具」に見えるが、ほとんどのフレームは色キーで足りている。
  */
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /うまく消えないときは/ }).click();
    await page.waitForTimeout(300);
    check(
      'AIを通らなかった画面には、切り替えるスイッチを出さない',
      (await page.getByRole('button', { name: /べつのAIで試す/ }).count()) === 0,
    );
    await page.close();
  }

  /*
    AI は数十MBのダウンロードを伴う。色キーで足りるデザインで呼んでしまうと、
    待たせたうえに細い線が鈍る。呼ばないことも、はっきり確かめておく。
  */
  console.log('\n■ AIを呼ばずに済むべきデザイン');
  for (const f of ['lineart.png', 'neon.png', 'festival.png', 'water.png', 'ice-berry.png']) {
    const { page, aiRequested } = await openFrame(browser, f);
    check(`${f} でAIを呼ばない`, !aiRequested());
    await page.close();
  }

  /*
    実機で最初に出た不具合の再現。うすい水彩のフレームが、初期状態のまま
    デザインごと消えていた（しきい値がデザインの薄い色を飲み込んでいた）。
  */
  console.log('\n■ うすい水彩（白にごく近い色のフレーム）');
  {
    const { page } = await openFrame(browser, 'pale-wash.png');
    check('正方形なので切り取らない', !(await page.getByText(/自動で切り取りました/).isVisible()));
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);

    // 内側から外側へ、うすい順に4本。いちばん薄い輪まで残らないといけない。
    const rings = [
      ['色差0.02（いちばん薄い）', 0.2],
      ['色差0.04', 0.27],
      ['色差0.06', 0.34],
      ['色差0.09', 0.41],
    ];
    for (const [label, r] of rings) {
      const a = await alphaAt(page, 0.5, 0.5 - r);
      check(`うすい輪が残る ${label}`, a > 200, `alpha=${a}`);
    }

    // 外周に散らした、いちばん薄い泡。切り出しで見切れていないか。
    const bubble = await alphaAt(page, 0.5 + 0.46 * Math.cos(0.3), 0.5 + 0.46 * Math.sin(0.3));
    check('外周のうすい泡が見切れない', bubble > 200, `alpha=${bubble}`);
    await page.close();
  }

  console.log('\n■ 氷とベリー（ほぼ白い氷＋端ぎりぎりの細い文字）');
  {
    const { page } = await openFrame(browser, 'ice-berry.png');
    // 正方形のフレームは切り取らない。ここが崩れると、端に置いた
    // 文字やロゴが「スクショのUI」と誤認されて落ちる。
    check(
      '正方形のフレームは切り取らない',
      !(await page.getByText(/自動で切り取りました/).isVisible()),
    );
    check('四隅が透明になる', (await alphaAt(page, 0.01, 0.01)) < 10);
    check('まん中の穴が透明になる', (await alphaAt(page, 0.5, 0.5)) < 10);
    const berry = await alphaAt(page, 0.5 + 0.37 * Math.cos(0.9), 0.5 + 0.37 * Math.sin(0.9));
    check('濃いベリーは残る', berry > 240, `alpha=${berry}`);
    const label = await alphaAt(page, 0.968, 0.5);
    check('端ぎりぎりの文字も残る', label > 200, `alpha=${label}`);
    await page.close();
  }

  /*
    実際にいちばん多い入力。TikTok は透過を持てないので、
    受け取る側はスクショでフレームを持ってくる。
  */
  console.log('\n■ スマホのスクショ（TikTokのUIごと写っている）');
  {
    const { page } = await openFrame(browser, 'phone-screenshot.png');
    check(
      '自動で切り取ったことを知らせる',
      await page.getByText(/自動で切り取りました/).isVisible(),
    );

    // フレームが十分な大きさを占めていること。UI ごと残っていると、
    // 輪はキャンバスの片隅の小さな点になる。
    const fill = await page.evaluate(() => {
      const c = document.querySelector('.preview canvas');
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let opaque = 0;
      let minX = c.width;
      let maxX = -1;
      let minY = c.height;
      let maxY = -1;
      for (let i = 0; i < c.width * c.height; i++) {
        if (px[i * 4 + 3] > 128) {
          opaque++;
          const x = i % c.width;
          const y = (i - x) / c.width;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
      return {
        ratio: opaque / (c.width * c.height),
        spanX: (maxX - minX) / c.width,
        spanY: (maxY - minY) / c.height,
        aspect: c.width / c.height,
      };
    });
    check(
      'フレームが画面いっぱいに残る',
      fill.spanX > 0.85 && fill.spanY > 0.85,
      `横 ${(fill.spanX * 100) | 0}% 縦 ${(fill.spanY * 100) | 0}%`,
    );
    check(
      '縦長のままにならない',
      fill.aspect > 0.8 && fill.aspect < 1.25,
      `縦横比 ${fill.aspect.toFixed(2)}`,
    );
    check('UIの残骸が混ざっていない', fill.ratio < 0.35, `占有 ${(fill.ratio * 100).toFixed(1)}%`);

    // 自動の切り取りは、気に入らなければ取り消せること
    await page.getByRole('button', { name: /切り取らずに全部つかう/ }).click();
    await page.waitForTimeout(2500);
    const after = await page.evaluate(() => {
      const c = document.querySelector('.preview canvas');
      return c.width / c.height;
    });
    check('「切り取らずに全部つかう」で元に戻せる', after < 0.7, `縦横比 ${after.toFixed(2)}`);
    await page.close();
  }

  console.log('\n■ 暗い写真に重ねたときの発色');
  {
    const { page } = await openFrame(browser, 'neon.png', 'photo-dark.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1500);
    const c = await page.evaluate(() => {
      const cv = document.querySelector('.stage canvas');
      const d = cv.getContext('2d');
      const g = (fx, fy) => [
        ...d.getImageData(Math.round(cv.width * fx), Math.round(cv.height * fy), 1, 1).data,
      ];
      return { top: g(0.5, 0.045), bottom: g(0.5, 0.955) };
    });
    // 逆合成が効いていれば、暗い背景の上でもグローは色を保つ。
    // 効いていないと、白と混ざったままの灰色に見える。
    check(
      '上のグローが水色に見える',
      c.top[1] > c.top[0] + 15 && c.top[2] > c.top[0] + 15,
      `rgb=${c.top.slice(0, 3)}`,
    );
    check(
      '下のグローがピンクに見える',
      c.bottom[0] > c.bottom[1] + 15,
      `rgb=${c.bottom.slice(0, 3)}`,
    );
    await page.close();
  }

  console.log('\n■ 手なおしと、画面を移動しても消えないこと');
  {
    const { page, errors } = await openFrame(browser, 'lineart.png');
    const opaque = () =>
      page.evaluate(() => {
        const c = document.querySelector('.preview canvas');
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < px.length; i += 4) if (px[i] > 200) n++;
        return n;
      });
    const stroke = async () => {
      const cv = page.locator('.preview canvas');
      await cv.scrollIntoViewIfNeeded();
      await page.waitForTimeout(250);
      const b = await cv.boundingBox();
      await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.06);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.4, { steps: 15 });
      await page.mouse.up();
      await page.waitForTimeout(500);
    };

    await page.getByRole('button', { name: /うまく消えないときは/ }).click();
    await page.waitForTimeout(250);
    const base = await opaque();

    await page.getByRole('button', { name: '消しのこりを消す', exact: true }).click();
    await stroke();
    const erased = await opaque();
    check('筆でなぞると消える', erased < base, `${base} → ${erased}`);

    await page.getByRole('button', { name: /1つ前/ }).click();
    await page.waitForTimeout(400);
    check('「1つ前」で取り消せる', Math.abs((await opaque()) - base) < base * 0.02);

    // 筆は「消す」のまま。ここで押し直すとトグルで解除され、
    // 何も編集していない状態を「保たれた」と誤判定してしまう。
    await stroke();
    const edited = await opaque();
    check('取り消したあと、もう一度なぞれる', edited < base, `${base} → ${edited}`);

    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1200);
    await page.getByRole('button', { name: /背景けしにもどる/ }).click();
    await page.waitForTimeout(800);
    check(
      '画面を行き来しても手なおしが残る',
      (await opaque()) === edited,
      `${edited} → ${await opaque()}`,
    );
    check(
      '「くわしい設定」も開いたまま',
      (await page.evaluate(() => document.querySelector('.disclosure')?.dataset.open)) === 'true',
    );
    check('コンソールエラーなし', errors.length === 0, errors.slice(0, 2).join(' | '));
    await page.close();
  }

  /*
    本物のフレームでの確認。

    tests/real/ に自分の作ったフレーム画像（png / jpg）を置くと、
    ここで1枚ずつ通して基本的なところを確かめる。置かなければ黙って飛ばす。
    実物は作者のものなのでリポジトリには入れない（.gitignore 済み）。
  */
  {
    const realDir = join(here, 'real');
    const files = existsSync(realDir)
      ? readdirSync(realDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      : [];

    if (!files.length) {
      console.log('\n■ 本物のフレーム（tests/real/ に画像を置くと実行されます）');
      console.log('  \x1b[2mSKIP  画像が見つかりません\x1b[0m');
    } else {
      console.log(`\n■ 本物のフレーム（${files.length}枚）`);
      for (const file of files) {
        const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e.message)));
        await page.route('**huggingface.co/**', (r) => r.abort());
        await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
        await page.goto(BASE, { waitUntil: 'networkidle' });
        await page
          .getByRole('button', { name: 'はじめる' })
          .click()
          .catch(() => {});
        await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
        await page.waitForTimeout(400);
        await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
        await page.waitForTimeout(200);
        await page.setInputFiles('input[type=file]', join(realDir, file));
        await waitFor(async () => {
          const b = page.getByRole('button', { name: /これでOK/ });
          return (await b.count()) > 0 && (await b.isEnabled());
        }, 25000);

        const m = await page.evaluate(() => {
          const c = document.querySelector('.preview canvas');
          if (!c) return null;
          const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          const n = c.width * c.height;
          const a = (x, y) => px[(y * c.width + x) * 4 + 3];
          let opaque = 0;
          let semi = 0;
          for (let i = 3; i < px.length; i += 4) {
            if (px[i] > 240) opaque++;
            else if (px[i] > 10) semi++;
          }
          return {
            corner: Math.max(
              a(2, 2),
              a(c.width - 3, 2),
              a(2, c.height - 3),
              a(c.width - 3, c.height - 3),
            ),
            center: a(c.width >> 1, c.height >> 1),
            opaque: opaque / n,
            semi: semi / n,
          };
        });

        if (!m) {
          check(`${file}`, false, '結果が描かれなかった');
        } else {
          const ok =
            m.corner < 16 && // 外側の背景が抜けている
            m.center < 16 && // まん中の穴が抜けている（重ねたとき写真が見える）
            m.opaque > 0.02 && // 絵が消えていない
            m.opaque < 0.75; // 背景が残っていない
          check(
            `${file}`,
            ok,
            `四隅=${m.corner} 中心=${m.center} 絵=${(m.opaque * 100).toFixed(1)}% 半透明=${(m.semi * 100).toFixed(1)}%`,
          );
          if (errors.length) check(`${file}（エラーなし）`, false, errors[0]);
        }
        await page.close();
      }
    }
  }

  /*
    ステップ3の道具立て。ここは「無い」と思われがちだが実は全部ある、という
    状態が続いていたので、動くことを機械で押さえておく。
  */
  /*
    穴がまん中に無いフレーム。

    写真を「画面のまん中」に置く作りだと、こういうフレームでは顔が穴の外に落ちる。
    穴の中心に合わせれば、そこだけが直る。

    読みかたは色で決める。photo-mark.png はまん中が赤、まわりが青。
    **赤がどこに来たか**を数えれば、写真のまん中がどこに置かれたかが分かる。
    穴は左寄りなので、赤の重心も左に寄っていなければならない。

    大きさは縮めない（縮めると写真の角が穴の外に出る。実際に見て戻した）。
    なので **写真のフチが1本も見えないこと**も一緒に数える。
    フチが見えるというのは、穴の外に「写真でないもの」が出るということ。
  */
  /*
    フレームを、置きかたごと人にわたす。

    いちばん大事なのは **往復で同じものが出ること**。
    作った人が渡して、もらった人が開いて、そのまま保存したものが、
    作った人の画面と同じ見た目になる。そこが合わないと「そろう」と言えない。

    覗き窓は作らない。**実際にダウンロードしたファイルを、そのまま渡す。**
    途中に足場を置くと、足場のほうが正しいことしか分からない。

    置きかたは PNG の中（tEXt）に入れて配る。置き場所を借りずに、
    誰でも今すぐ配れるようにするため。
  */
  console.log('\n■ 置きかたごと、人にわたす');
  {
    /*
      仕上がりの画像を落とす。

      比べるのは**保存されるもの**にする。画面の写真ではない。
      プレビューの画素の大きさは、その画面に何行あるかで変わる
      （もらった側には案内が1行増える）。見た目が同じでも数字は違うので、
      そこを比べると「ちがう」としか言わない検証になる。
    */
    const saveIcon = async (page, dir) => {
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page.getByRole('button', { name: /画像をほぞんする/ }).click();
      const got = await dl;
      if (!got) return null;
      const out = join(dir, 'icon-' + got.suggestedFilename());
      await got.saveAs(out);
      return out;
    };

    const handOff = async (lockIt) => {
      const { page } = await openFrame(browser, 'neon.png', 'photo-mark.png');
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);

      // 既定と違う見た目にしておく（渡ったかどうかを見分けるため）
      await page.getByRole('button', { name: /まるく切りぬく/ }).click();
      await page.waitForTimeout(300);

      /*
        写真のかたちも「まる」にそろえておく。

        ここは**配った人が決める項目ではない**。切りぬかれるのは
        もらった人自身の写真なので、焼きこまずに相手に残してある。
        ただ、もらった人の画面は「まる」から始まる（輪のフレームで
        写真の角がはみ出したまま詰まるのを防ぐため）ので、
        1バイト比べるなら**こちらも同じ形にしてから**比べる。
        形を合わせずに比べると、形の既定が違うことだけで落ちる検証になる。
      */
      await page.getByRole('button', { name: 'まる', exact: true }).click();
      await page.waitForTimeout(300);

      if (lockIt) {
        const sw = page.getByRole('button', { name: /みんなの見た目をそろえる/ });
        await sw.click();
        await page.waitForTimeout(250);
        // 名前をつけて配る。もらった人の画面に出るはず。
        await page.getByLabel('フレームの名前').fill('よるの枠');
        await page.waitForTimeout(200);
      }
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page.getByRole('button', { name: /とうめいにしたフレームだけを保存する|^保存する$/ }).click();
      const got = await dl;
      /*
        落ちてきたファイルは、ページを閉じると消える（Playwright が片づける）。
        もらった人の側で渡し直すので、消えない場所へ移しておく。
      */
      const dir = mkdtempSync(join(tmpdir(), 'aeframe-'));
      let file = null;
      if (got) {
        file = join(dir, got.suggestedFilename());
        await got.saveAs(file);
      }
      const icon = await saveIcon(page, dir);
      await page.close();
      return { file, icon };
    };

    const plain = await handOff(false);
    const locked = await handOff(true);
    check('そろえずに渡したフレームを保存できた', !!plain.file);
    check('そろえて渡したフレームを保存できた', !!locked.file);
    check(
      '焼きこんでも、絵はほとんど重くならない',
      statSync(locked.file).size - statSync(plain.file).size < 1024,
      `+${statSync(locked.file).size - statSync(plain.file).size} バイト`,
    );

    /* --- もらった人。もらったファイルを、フレームとして渡す --- */
    const open = async (framePath) => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await page.waitForTimeout(600);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', framePath);
      await page.waitForTimeout(2500);
      return page;
    };

    {
      const page = await open(locked.file);
      check(
        'もらった人は、背景けしを通らずに位置あわせに着く',
        (await page.getByRole('heading', { name: /位置をあわせる/ }).count()) >= 1,
      );
      check(
        'もらったフレームだと分かる',
        (await page.getByText(/見え方は配った人が決めています/).count()) === 1,
      );
      check(
        '配った人がつけた名前が出る',
        (await page.getByText('もらったフレーム：よるの枠').count()) === 1,
      );
      check(
        '配った人が決めた項目は、画面から消えている',
        (await page.getByRole('button', { name: /まるく切りぬく|しかくいまま/ }).count()) === 0 &&
          (await page.getByText('すきまの色').count()) === 0,
      );
      check(
        'かたむきのつまみも消えている',
        (await page.getByText('かたむき').count()) === 0,
      );
      check(
        'フレームは動かせない（切り替えを出さない）',
        (await page.getByRole('button', { name: /フレームをうごかす/ }).count()) === 0,
      );
      check('写真の大きさは、もらった人が決められる', (await page.getByText('写真の大きさ').count()) === 1);

      /*
        もらった人の写真は、**まるく切りぬかれた状態から始まる**。

        アイコンフレームはたいてい輪。四角い写真をそのまま敷くと、
        写真の角が輪の外に出て、直線のフチが見える。配った人は
        その状態を見ていない（配るときに写真は無い）ので、
        気づけるのはもらった人だけ。そこを初期値で塞ぐ。

        このフレームは「まるく切りぬく」を切って配ってあるので、
        書き出しの角は丸で抜かれない。角に何があるかで形が分かる。
        写真は photo-mark（青地に赤い丸）。角が青ければ切れていない。
      */
      const corners = await page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const d = c.getContext('2d');
        const m = Math.round(c.width * 0.04);
        const at = (x, y) => [...d.getImageData(x, y, 1, 1).data];
        return [
          at(m, m),
          at(c.width - m, m),
          at(m, c.height - m),
          at(c.width - m, c.height - m),
        ];
      });
      // 青が赤より目立って強い＝写真がそのまま角まで来ている
      const photoAtCorner = corners.filter((p) => p[2] > p[0] + 40).length;
      check(
        'もらった写真は、はじめからまるく切りぬかれている',
        photoAtCorner === 0,
        `角に写真が出ているのは 4 か所中 ${photoAtCorner} か所`,
      );

      /*
        とはいえ、輪でないフレームもある。**戻す道**が要る。
        ここは配った人のものではなく、もらった人自身の写真の話なので、
        決めるのはもらった人。
      */
      check(
        'もらった人も、写真のかたちを選びなおせる',
        (await page.getByText('写真のかたち').count()) === 1,
      );

      /* 往復して同じ見た目になっているか */
      /*
        ここが「そろう」の定義そのもの。
        作った人と、もらった人が、同じ写真から**1バイト違わない画像**を出す。
      */
      const mine = await saveIcon(page, mkdtempSync(join(tmpdir(), 'aeframe-')));
      const same =
        !!mine && !!locked.icon && Buffer.compare(readFileSync(mine), readFileSync(locked.icon)) === 0;
      check(
        '作った人と、もらった人の仕上がりが一致する',
        same,
        same ? '1バイト違わない' : 'ちがう',
      );
      await page.close();
    }

    {
      // そろえずに渡したほうは、置きかたが入っていないので、いままでどおり
      // 背景けしを通る（もう透過ずみなので、そこは素通りになる）。
      const page = await open(plain.file);
      check(
        'そろえずに渡したフレームは、いままでどおり背景けしを通る',
        (await page.getByRole('button', { name: /これでOK/ }).count()) === 1,
      );
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);
      check(
        'そろえずに渡したフレームでは、もらった人が全部決められる',
        (await page.getByText('すきまの色').count()) >= 1 &&
          (await page.getByRole('button', { name: /まるく切りぬく|しかくいまま/ }).count()) === 1 &&
          (await page.getByRole('button', { name: /フレームをうごかす/ }).count()) === 1,
      );
      check(
        'そろえずに渡したフレームでは、案内も出さない',
        (await page.getByText(/見え方は配った人が決めています/).count()) === 0,
      );
      check(
        '名前の入力は、そろえるときだけ出す',
        (await page.getByLabel('フレームの名前').count()) === 0,
      );
      await page.close();
    }
  }

  /*
    名前を入れる場所を、フレームと一緒に配る。

    ── 何のためのものか ──

    配る人は「ここに名前を置く」とだけ決めて、**打つ字はもらった人が決める**。
    アイコンも配れて、もらった人は自分の名前で使える。

    線の引きかたは写真のかたちと同じ。

      置き場所・字体・色 … フレームの絵の一部 → 配る人
      名前の文字そのもの … その人の名前       → もらった人

    もらった人が動かせたらそろわない。もらった人が打てなかったら意味が無い。

    ── 読みかた ──

    字の色を「金」にして配る。写真（photo-mark）は青と赤しか持たず、
    フレーム（neon）も金を持たないので、**金の画素＝名前の字**と言い切れる。
    その重心と左右の幅を数えれば、どこに・どれだけの大きさで出たかが分かる。
  */
  console.log('\n■ 名前を入れる場所を配る');
  {
    /** 金の字（名前）が、画面のどこに・どれだけ出ているか */
    const goldOf = (page) =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        let sy = 0;
        let minx = 1e9;
        let maxx = -1;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            // #f0c66b（金）。写真の赤・青ともフレームの色とも重ならない
            if (d[i] > 190 && d[i + 1] > 150 && d[i + 1] < 230 && d[i + 2] < 150 && d[i + 3] > 200) {
              n++;
              sy += y;
              if (x < minx) minx = x;
              if (x > maxx) maxx = x;
            }
          }
        }
        return { n, cy: n ? sy / n / c.height : null, span: n ? (maxx - minx) / c.width : 0 };
      });

    /*
      黒い「したじき」が出ているか。

      写真（photo-mark）は青と赤しか持たず、すきまの色は白。
      フレーム（neon）に暗いところはあるが、**同じフレーム・同じ名前**で
      したじき有り／無しを比べるので、増えたぶんが板そのものになる。
    */
    const darkOf = (page) =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 200 && d[i] < 90 && d[i + 1] < 90 && d[i + 2] < 95) n++;
        }
        return n;
      });

    /*
      配る人。名前の欄をつけ、金にして、`up` ぶんだけ上へ動かしてから渡す。

      上へ動かすのは矢印キー。指で引くこともできるが、キーなら
      1回あたり 20px（Shift を押しながら）と決まっているので、
      **どれだけ動いたか**を数字で比べられる。
    */
    const give = async (up, opts = {}) => {
      const { page } = await openFrame(browser, 'neon.png', 'photo-mark.png');
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);
      // もらった人の画面と条件をそろえる（写真のかたち・まるく切りぬく）
      await page.getByRole('button', { name: /まるく切りぬく/ }).click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: 'まる', exact: true }).click();
      await page.waitForTimeout(250);

      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(250);
      await page.getByLabel('見本の名前').fill('なまえ');
      // 字体を取りにいくので、間に合うまで待つ
      await page.waitForTimeout(1800);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: opts.color ?? '金', exact: true })
        .click();
      await page.waitForTimeout(300);

      if (opts.board) {
        await page
          .getByRole('group', { name: '名前のしたじき' })
          .getByRole('button', { name: opts.board, exact: true })
          .click();
        await page.waitForTimeout(300);
      }

      if (opts.font) {
        await page
          .getByRole('group', { name: '字体' })
          .getByRole('button', { name: opts.font, exact: true })
          .click();
        // 新しい字体を取りにいくので、間に合うまで待つ
        await page.waitForTimeout(2200);
      }

      if (up) {
        await page.getByRole('button', { name: '名前', exact: true }).click();
        await page.waitForTimeout(200);
        await page.locator('.stage').focus();
        for (let i = 0; i < up; i++) await page.keyboard.press('Shift+ArrowUp');
        await page.waitForTimeout(400);
      }
      const mine = await goldOf(page);

      await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
      await page.waitForTimeout(300);

      const dir = mkdtempSync(join(tmpdir(), 'aeframe-'));
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page
        .getByRole('button', { name: /とうめいにしたフレームだけを保存する|^保存する$/ })
        .click();
      const got = await dl;
      let file = null;
      if (got) {
        file = join(dir, got.suggestedFilename());
        await got.saveAs(file);
      }
      // 配る人自身の仕上がり。もらった人のものと1バイト比べる相手になる
      const dl2 = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page.getByRole('button', { name: /画像をほぞんする/ }).click();
      const got2 = await dl2;
      let icon = null;
      if (got2) {
        icon = join(dir, 'icon-' + got2.suggestedFilename());
        await got2.saveAs(icon);
      }
      await page.close();
      return { file, icon, mine };
    };

    /** もらった人。打った名前が `name`（空なら打たない） */
    const take = async (framePath, name, opts = {}) => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      if (opts.noFont) {
        // 字体を取りにいけない端末（圏外・遮断）を作る
        await page.route('**fonts.googleapis.com/**', (r) => r.abort());
        await page.route('**fonts.gstatic.com/**', (r) => r.abort());
      }
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await page.waitForTimeout(600);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', framePath);
      await page.waitForTimeout(2600);

      const box = page.getByLabel('名前', { exact: true });
      const before = {
        hasBox: await box.count(),
        typed: (await box.count()) ? await box.inputValue() : null,
        gold: await goldOf(page),
        canMove: await page.getByRole('button', { name: '名前', exact: true }).count(),
        canSize: await page.getByText('名前の大きさ').count(),
        canFont: await page.getByText('字体').count(),
        canBoard: await page.getByText('名前のしたじき').count(),
      };
      /*
        欄が無いときは打たない。

        ここで待ってしまうと、**名前の場所が渡っていないときに検証ごと落ちる**。
        落ちるのと「落ちたことを報告する」のは別で、報告されないと
        どの検査が何を見張っているのか分からなくなる。
      */
      if (name && before.hasBox) {
        await box.fill(name);
        await page.waitForTimeout(2200);
      }
      const gold = await goldOf(page);
      const dark = await darkOf(page);
      const save = page.getByRole('button', { name: /画像をほぞんする/ });
      const blocked = await save.isDisabled();
      const warned = await page.getByText(/名前の字体を読み込んでいます/).count();

      let icon = null;
      if (!blocked) {
        const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
        await save.click();
        const got = await dl;
        if (got) {
          icon = join(mkdtempSync(join(tmpdir(), 'aeframe-')), got.suggestedFilename());
          await got.saveAs(icon);
        }
      }
      await page.close();
      return { before, gold, dark, blocked, warned, icon };
    };

    const low = await give(0);
    check('名前の場所をつけたフレームを配れた', !!low.file && !!low.icon);
    check(
      '配る人の画面に、見本の名前が金で出ている',
      low.mine.n > 100,
      `金の画素 ${low.mine.n}`,
    );

    const got = await take(low.file, 'なまえ');

    /*
      5.2 の落とし穴。

      配る人は置き場所を決めるために見本の字を打つ。それは下書きであって、
      その人の名前ですらない。**下書きの字が他人のアイコンに入る**のは、
      いちばん恥ずかしい壊れかた。何も打たなければ、何も出さない。
    */
    check('もらった人に、名前の欄が出る', got.before.hasBox === 1);
    check(
      '配る人が打った見本の字は、もらった人に渡らない',
      got.before.typed === '' && got.before.gold.n === 0,
      `欄の中「${got.before.typed}」／金の画素 ${got.before.gold.n}`,
    );

    /*
      置き場所はフレームの絵の一部。動かされるとそろわない。
      もらった人に出すのは**打つところだけ**。
    */
    check(
      'もらった人は、名前の置き場所も字体も変えられない',
      got.before.canMove === 0 &&
        got.before.canSize === 0 &&
        got.before.canFont === 0 &&
        got.before.canBoard === 0,
      `うごかす ${got.before.canMove} / 大きさ ${got.before.canSize} / 字体 ${got.before.canFont} / したじき ${got.before.canBoard}`,
    );

    check('打った名前が、もらった人の絵に出る', got.gold.n > 100, `金の画素 ${got.gold.n}`);

    /* 配る前に決めた場所が、もらった人の絵に出ているか */
    // 14回 × 20px = 280px。書き出し 1080px の 0.26 ぶん上がる
    const high = await give(14);
    const gotHigh = await take(high.file, 'なまえ');
    const moved =
      got.gold.cy !== null &&
      gotHigh.gold.cy !== null &&
      got.gold.cy - gotHigh.gold.cy > 0.15;
    check(
      '配る前に決めた名前の場所が、もらった人の絵に出ている',
      moved,
      moved
        ? `下に置いた版 ${got.gold.cy.toFixed(3)} ／ 上げた版 ${gotHigh.gold.cy.toFixed(3)}`
        : '同じ高さに出ている',
    );

    /*
      長い名前。

      名前の長さは人それぞれで、こちらから「短くしてください」とは言えない。
      切り落とすと、長い名前の人だけ**自分の名前が欠けた絵**を持たされる。
      だから、はみ出したら字のほうを縮める。
    */
    const longName = await take(low.file, 'とてもながいなまえですよこれは');
    // 入る幅は 559px（書き出し 1080px のうち 0.52）。少しの余裕を見て測る
    check(
      '長い名前でも、入る幅からはみ出さない',
      longName.gold.n > 50 && longName.gold.span < 0.56,
      `字の幅 ${(longName.gold.span * 1080).toFixed(0)}px / 入る幅 559px`,
    );

    /*
      5.1 の落とし穴。

      canvas の fillText は、字体がまだ無くても**黙って代わりの字体で描く**。
      例外も出ない。画面では間に合って見えることさえある。それでも
      **保存した PNG だけ字体が違う**ということが起きて、しかも気づけない。

      だから間に合うまで保存させない。止めるだけでは意味が分からないので、
      理由も一緒に出ているかを見る。
    */
    const offline = await take(low.file, 'なまえ', { noFont: true });
    check(
      '字体を取りにいけないあいだは、保存させない',
      offline.blocked && offline.warned >= 1,
      offline.blocked ? `案内 ${offline.warned} か所` : '保存できてしまう',
    );

    /*
      往復の一致。ここが「そろう」の定義そのもの。

      両側で同じ名前を打てば、**1バイト違わない**はず。
      置き場所・大きさ・字体・色・ふちどりのどれか1つでも渡っていなければ落ちる。
    */
    const same =
      !!got.icon &&
      !!low.icon &&
      Buffer.compare(readFileSync(got.icon), readFileSync(low.icon)) === 0;
    check(
      '同じ名前を打てば、配る人ともらう人の仕上がりが一致する',
      same,
      same ? '1バイト違わない' : 'ちがう',
    );

    /*
      配るだけの人は、背景をけした画面から配る。
      そこには位置あわせの絵が無いので、**見本の上で**置き場所を決める。
    */
    {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.getByRole('button', { name: /フレームを作って、みんなに配る/ }).click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(300);
      await page.getByLabel('見本の名前').fill('なまえ');
      await page.waitForTimeout(1800);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: '金' })
        .click();
      await page.waitForTimeout(400);

      const seen = () =>
        page.evaluate(() => {
          const c = document.querySelector('.handoff-preview canvas');
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let n = 0;
          let sy = 0;
          for (let y = 0; y < c.height; y++) {
            for (let x = 0; x < c.width; x++) {
              const i = (y * c.width + x) * 4;
              if (d[i] > 190 && d[i + 1] > 150 && d[i + 1] < 230 && d[i + 2] < 150 && d[i + 3] > 200) {
                n++;
                sy += y;
              }
            }
          }
          return { n, cy: n ? sy / n / c.height : null };
        });

      const first = await seen();
      check(
        '背景をけした画面でも、名前が見本に出る',
        first.n > 100,
        `金の画素 ${first.n}`,
      );

      await page.locator('.handoff-preview canvas').focus();
      for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowUp');
      await page.waitForTimeout(500);
      const after = await seen();
      const lifted =
        first.cy !== null && after.cy !== null && first.cy - after.cy > 0.15;
      check(
        '背景をけした画面でも、名前の置き場所を決められる',
        lifted,
        lifted
          ? `${first.cy.toFixed(3)} → ${after.cy.toFixed(3)}`
          : '動かしても同じところに出る',
      );
      await page.close();
    }

    /*
      5.3 の落とし穴。「動かせない」ように見えていた。

      置き場所を動かす手は最初からあった（指で引く・±・まわす）。
      ただし **うごかす相手を「名前」に切り替えてから**で、その切り替えは
      つまみの並びのずっと上にある。名前の欄をつけたところから 500px ほど離れていて、
      画面には入らない。だから「名前は動かないもの」に見えた。

      直したのは、欄をつけた**その瞬間に相手を名前へ移す**こと。
      つけたばかりの人がやりたいのは、まずその置き場所を決めることなので。

      見張るのは2つ。相手が名前に移っていること。そして、
      **何も押さずにそのまま引けば名前が動く**こと。
      片方だけでは足りない。移っていても引いて動かなければ同じこと。
    */
    {
      const { page } = await openFrame(browser, 'neon.png', 'photo-mark.png');
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);
      await page.getByRole('button', { name: /まるく切りぬく/ }).click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: 'まる', exact: true }).click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(250);
      await page.getByLabel('見本の名前').fill('なまえ');
      await page.waitForTimeout(1800);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: '金' })
        .click();
      await page.waitForTimeout(400);

      const picked = await page
        .getByRole('group', { name: 'うごかすもの' })
        .getByRole('button', { name: '名前', exact: true })
        .getAttribute('aria-pressed');
      check(
        '名前の欄をつけると、うごかす相手が名前になる',
        picked === 'true',
        `えらばれているもの：${picked === 'true' ? '名前' : '名前ではない'}`,
      );

      const before = await goldOf(page);
      const box = await page.locator('.stage').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.2, { steps: 10 });
      await page.mouse.up();
      await page.waitForTimeout(400);
      const after = await goldOf(page);
      const dragged =
        before.cy !== null && after.cy !== null && before.cy - after.cy > 0.1;
      check(
        'そのまま指で引けば、名前が動く',
        dragged,
        dragged
          ? `${before.cy.toFixed(3)} → ${after.cy.toFixed(3)}`
          : '引いても同じところに出る',
      );
      await page.close();
    }

    /*
      名前のしたじき。

      帯の無いフレームに白い字を置くと、明るい写真の上では**ほとんど読めない**。
      ふちどりだけでは足りないので、字の下に板を敷けるようにした。
      板も置き場所と同じく「フレームの絵の一部」なので、配る人が決めて渡る側。

      同じフレーム・同じ名前で、板の有る版と無い版の暗い画素を比べる。
      増えたぶんが板。渡っていなければ、1画素も増えない（描く中身は同じなので）。
      板の端は丸い切りぬきの外へ出るぶんが落ちるので、数はさほど大きくならない。
    */
    {
      const boarded = await give(0, { board: '黒い板' });
      const gotBoard = await take(boarded.file, 'なまえ');
      const grew = gotBoard.dark - got.dark;
      check(
        'したじきを黒にして配ると、もらった人の絵にも板が出る',
        !!boarded.file && grew > 500,
        `暗い画素 ${got.dark} → ${gotBoard.dark}（+${grew}）`,
      );
    }

    /*
      あとから増やした素材（字体5つ・色6つ・したじき5つ）。

      増やしたぶんは、増やしたぶんだけ壊れる口が増える。見張るのは3つ。
    */
    {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await page.waitForTimeout(600);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);
      await page.getByRole('button', { name: /まるく切りぬく/ }).click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: 'まる', exact: true }).click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(250);
      await page.getByLabel('見本の名前').fill('なまえ');
      await page.waitForTimeout(1800);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: '金', exact: true })
        .click();
      await page.waitForTimeout(300);
      await page
        .getByRole('group', { name: 'ふちどり' })
        .getByRole('button', { name: 'なし', exact: true })
        .click();
      await page.waitForTimeout(400);

      /*
        字体を押すたびに、取りにいって・描き直して・保存できる状態に戻るか。

        ここが戻らない字体が1つでもあると、その字体を選んだ人は
        **永久に保存できない画面**に座ることになる。止まったことにも
        気づけない（ボタンが灰色のままなだけ）ので、機械で見る。
      */
      const shapes = [];
      let stuck = null;
      for (const label of ['まるい', 'かくばった', '明朝', 'ふとい', 'てがき']) {
        await page
          .getByRole('group', { name: '字体' })
          .getByRole('button', { name: label, exact: true })
          .click();
        await page.waitForTimeout(2600);
        const g = await goldOf(page);
        const blocked = await page
          .getByRole('button', { name: /画像をほぞんする/ })
          .isDisabled();
        if (blocked) stuck = label;
        shapes.push({ label, n: g.n, span: g.span });
      }
      check(
        'ふえた字体は、どれも取りにいけて、保存もできる',
        stuck === null && shapes.every((s) => s.n > 100),
        stuck
          ? `「${stuck}」で保存できないまま`
          : shapes.map((s) => `${s.label} ${s.n}`).join(' / '),
      );
      /* 5つが本当に別の字体か（全部同じなら、取り寄せが効いていない） */
      const widths = new Set(shapes.map((s) => Math.round(s.span * 1000)));
      check(
        '5つの字体は、どれも違う形で出る',
        widths.size >= 4,
        shapes.map((s) => `${s.label} 幅${(s.span * 1080).toFixed(0)}px`).join(' / '),
      );

      /*
        太さを持たない字体（ふとい・てがきは 400 だけ）を、
        **ブラウザにでっち上げさせない。**

        700 を頼んでも取り寄せも check も通ってしまうので、止まらない。
        代わりにブラウザが勝手に太らせる。その太らせかたはブラウザごとに
        違うので、そろわなくなる。Chromium では墨が 18〜35% 増える。

        同じ字を、同じ大きさで、400 と 700 で別に描いて数えてから、
        画面に出ている名前がどちらに近いかを見る。
      */
      await page
        .getByRole('group', { name: '字体' })
        .getByRole('button', { name: 'ふとい', exact: true })
        .click();
      await page.waitForTimeout(2600);
      const faux = await page.evaluate(async () => {
        const c = document.querySelector('.stage canvas');
        const k = c.width / 1080;
        // 置きはじめの字の高さ（PLATE_BASE_SIZE）
        const px = 86 * k;
        const ref = (weight) => {
          const o = document.createElement('canvas');
          o.width = c.width;
          o.height = c.height;
          const x = o.getContext('2d');
          x.font = `${weight} ${px}px "Dela Gothic One", sans-serif`;
          x.textAlign = 'center';
          x.textBaseline = 'middle';
          x.fillStyle = '#000';
          x.fillText('なまえ', o.width / 2, o.height / 2);
          const d = x.getImageData(0, 0, o.width, o.height).data;
          let n = 0;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 200) n++;
          return n;
        };
        return { w400: ref(400), w700: ref(700) };
      });
      const ink = (await goldOf(page)).n;
      const near400 = Math.abs(ink - faux.w400);
      const near700 = Math.abs(ink - faux.w700);
      check(
        '太さを持たない字体を、でっち上げの太字にしない',
        faux.w700 > faux.w400 * 1.05 && near400 < near700,
        `画面 ${ink} / 400 で描くと ${faux.w400} / 700 で描くと ${faux.w700}`,
      );

      /*
        「帯」は端から端まで。板は名前の長さに合わせて縮む。
        同じ名前で比べて、帯のほうがずっと広くなければ、通っていない。
      */
      const widest = () =>
        page.evaluate(() => {
          const c = document.querySelector('.stage canvas');
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let best = 0;
          for (let y = 0; y < c.height; y++) {
            let run = 0;
            for (let x = 0; x < c.width; x++) {
              const i = (y * c.width + x) * 4;
              const dark = d[i + 3] > 200 && d[i] < 90 && d[i + 1] < 90 && d[i + 2] < 95;
              run = dark ? run + 1 : 0;
              if (run > best) best = run;
            }
          }
          return best / c.width;
        });
      await page
        .getByRole('group', { name: '名前のしたじき' })
        .getByRole('button', { name: '黒い板', exact: true })
        .click();
      await page.waitForTimeout(500);
      const plank = await widest();
      await page
        .getByRole('group', { name: '名前のしたじき' })
        .getByRole('button', { name: '黒い帯', exact: true })
        .click();
      await page.waitForTimeout(500);
      const band = await widest();
      check(
        '「帯」は絵の端から端まで通る',
        band > 0.92 && band > plank + 0.2,
        `帯 ${(band * 100).toFixed(0)}% / 板 ${(plank * 100).toFixed(0)}%`,
      );
      await page.close();
    }

    /*
      ふえた素材も、配る人ともらう人で1バイト違わないこと。

      素材を足すたびに、渡す道のどこかで1つ落とす危険が増える。
      いちばん新しい組み合わせ（てがき・桃・白い帯）で、もう一度往復させる。
    */
    {
      const fresh = await give(0, { font: 'てがき', color: '桃', board: '白い帯' });
      const back = await take(fresh.file, 'なまえ');
      const same =
        !!back.icon &&
        !!fresh.icon &&
        Buffer.compare(readFileSync(back.icon), readFileSync(fresh.icon)) === 0;
      check(
        'ふえた素材でも、配る人ともらう人の仕上がりが一致する',
        same,
        same ? '1バイト違わない' : 'ちがう',
      );
    }
  }

  /*
    ■ アイコンそのものを配る

    ── なぜ要るのか ──

    この道具は「フレームを配って、もらった人が自分の写真に重ねる」ために
    作った。けれど**絵そのものを配りたい**こともある。部や班でおそろいの
    アイコンを配って、名前だけ各自が入れる、という配りかた。

    いままでの作りでは、もらった人は写真を1枚えらばされていた。
    中身が詰まった絵なら、その写真は裏に隠れて1画素も出ない。
    **何のためか分からない作業を1つさせて、本人はそれを知らない。**

    ── 何を見張るか ──

    1. もらった人の画面に、写真の話が1つも出ないこと。
       つまみも、「写真だけ変える」も、ステップの丸も。
       出ていると「写真が要るのかな」と思わせる。
    2. 動かせないものを、動かせる顔にしないこと。
       置き場所は配る人が決めている。つかめる顔の絵をつかんで
       何も起きないのは、壊れているように見える。
    3. 配る人の手元と**1バイト違わない**こと。
       おそろいにするために配るので、人によって違ったら意味が無い。
    4. 先に写真をえらんでいた人の写真が、混ざらないこと。
       もらった1枚を開く前に写真をえらんでいた人は、えらんだ写真を
       持ったままこの画面へ来る。混ざると、その人だけ別のアイコンになる。
    5. 印のないフレームは、今までどおり写真を要ること。
       ここを間違えると、**輪のフレームが穴のあいたまま**配られる。
  */
  console.log('\n■ アイコンそのものを配る');
  {
    const goldOf = (page) =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          // #f0c66b（金）。写真の赤・青ともフレームの色とも重ならない
          if (d[i] > 190 && d[i + 1] > 150 && d[i + 1] < 230 && d[i + 2] < 150 && d[i + 3] > 200) n++;
        }
        return n;
      });

    /** 何も出ていない画面。入口が無くて進めなかったときに使う */
    const NO_LOOK = {
      cards: '',
      dots: [],
      still: false,
      grabbable: false,
      coach: false,
      nameBox: false,
      title: '',
      photoSize: false,
      photoShape: false,
      cropWhere: false,
      changePhoto: false,
      backToCut: false,
    };

    /**
     * もらった人の画面に、写真の話が出ていないか。
     *
     * **見えているものだけを数える。** 3つめの画面は、よその画面にいるあいだも
     * `display:none` で DOM に残っている（作り直さずに戻れるように）。
     * DOM にあるかどうかで数えると、1つめの画面にいる人の画面にも
     * 「名前の欄がある」と読めてしまい、検査が何も見張らなくなる。
     */
    const lookFor = (page) =>
      page.evaluate(() => {
        const vis = (e) => !!e && !!e.offsetParent;
        const nodes = (sel) => [...document.querySelectorAll(sel)].filter(vis);
        const leaf = (s) =>
          nodes('*').some((e) => e.children.length === 0 && e.textContent.trim() === s);
        const btn = (re) => nodes('button').some((b) => re.test(b.textContent));
        return {
          cards: nodes('.card__num')
            .map((e) => e.textContent)
            .join(','),
          dots: nodes('.steps button').map((b) => b.disabled),
          still: nodes('.stage--still').length > 0,
          grabbable: nodes('.stage[role=application]').length > 0,
          coach: nodes('.stage__coach, .stage__hint').length > 0,
          nameBox: nodes('input[aria-label="名前"]').length > 0,
          /*
            まるの外がわが暗くされているか（切り取り線と、消える範囲の覆い）。
            四隅の1点を見れば分かる。暗くされていれば、そこは半分黒く沈む。
          */
          title: nodes('.card--studio .card__title')[0]?.textContent ?? '',
          photoSize: leaf('写真の大きさ'),
          photoShape: leaf('写真のかたち'),
          cropWhere: leaf('どこを切りぬくか'),
          changePhoto: btn(/写真だけ変える/),
          backToCut: btn(/背景けしにもどる/),
          /*
            配る人が決めた見た目を、もらった人が変えられないか。

            一枚で完成している絵を配るときは、**名前だけが各自のもの**で、
            ほかは全部もう決まっている。ここが1つでも開いていると、
            もらった人ごとに違う見た目になって「そろえる」が崩れる。

            `plateMove` は「うごかすもの」の中の「名前」。もらった人の画面では
            「うごかすもの」そのものが出ないので、0 でなければ置き場所を
            動かせることになる。
          */
          plateMove: nodes('button').some((b) => b.textContent.trim() === '名前'),
          plateSize: leaf('名前の大きさ'),
          plateFont: leaf('字体'),
          plateBoard: leaf('名前のしたじき'),
          plateColor: leaf('字の色'),
          plateOff: btn(/名前の欄(はつけない|をつける)/),
          gapPick: leaf('すきまの色'),
          roundPick: btn(/まるく切りぬく|しかくいまま保存する/),
        };
      });

    /*
      配る人。位置あわせの画面から、名前の欄をつけて配る。

      `whole` が真なら「これ一枚でアイコンになる」を入れる。
      偽なら入れない（今までの配りかた）。同じ手順で両方を作って、
      **印の有無だけで**もらった人の画面が変わることを見る。
    */
    const give = async (whole) => {
      const { page } = await openFrame(browser, 'neon.png', 'photo-mark.png');
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1300);

      /*
        フレームを 100% から動かしておく。

        これは「置きかたを二重に掛けない」を見張るための仕込み。
        一枚で完成している絵には、置きかたが**もう焼けている**。
        それをもらった人の画面でもう一度置きなおすと、80% の絵が
        さらに 80% に縮む。置きかたが 100% のままでは、二重に掛けても
        絵が変わらないので、この壊れかたが1件も見つからない。
      */
      await page.getByRole('button', { name: /^フレーム(をうごかす)?$/ }).click();
      await page.waitForTimeout(200);
      await setSlider(page, 'フレームの大きさ', 80);
      await page.waitForTimeout(300);

      /*
        すきまを**とうめい**にして、写真も小さくしておく。

        これも仕込み。すきまが白のままだと、配る絵は端から端まで
        不透明な1枚になる。そうなると、もらった人の写真が混ざっていても
        **その絵の下に完全に隠れて**、仕上がりは1バイトも変わらない。
        つまり「写真は混ざらない」という検査が、何も見張らなくなる。
        （実際そうなっていた。わざと混ぜても1件も落ちなかった。）

        とうめいなすきまを作れば、混ざった写真はそこから出てくる。
      */
      await page
        .getByRole('group', { name: 'すきまの色' })
        .getByRole('button', { name: 'とうめい', exact: true })
        .click();
      await page.waitForTimeout(250);
      await page.getByRole('button', { name: /^写真(をうごかす)?$/ }).click();
      await page.waitForTimeout(200);
      await setSlider(page, '写真の大きさ', 50);
      await page.waitForTimeout(300);

      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(250);
      await page.getByLabel('見本の名前').fill('なまえ');
      // 字体を取りにいくので、間に合うまで待つ
      await page.waitForTimeout(2000);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: '金', exact: true })
        .click();
      await page.waitForTimeout(400);

      const beforeLock = await page
        .getByRole('button', { name: /写真に重ねて使う|これ一枚でアイコンになる/ })
        .count();

      /** リンクを作る前の断り書き。押す直前に読む場所 */
      const linkNote = () =>
        page.evaluate(() => {
          const btn = [...document.querySelectorAll('button')].find(
            (b) => b.textContent.trim() === 'リンクを作る' && b.offsetParent,
          );
          if (!btn) return null;
          const notes = [];
          let n = btn.parentElement?.firstElementChild;
          for (; n; n = n.nextElementSibling) {
            if (n.classList.contains('field__note')) notes.push(n.textContent.replace(/\s+/g, ''));
          }
          return notes.join('');
        });

      await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
      await page.waitForTimeout(300);
      const afterLock = await page
        .getByRole('button', { name: /写真に重ねて使う|これ一枚でアイコンになる/ })
        .count();

      const noteBefore = await linkNote();
      if (whole) {
        await page.getByRole('button', { name: /写真に重ねて使う/ }).click();
        await page.waitForTimeout(300);
      }
      const noteAfter = await linkNote();

      const dir = mkdtempSync(join(tmpdir(), 'aeframe-'));
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page
        .getByRole('button', {
          name: /このアイコンを保存して配る|とうめいにしたフレームだけを保存する/,
        })
        .click();
      const out = await dl;
      let file = null;
      if (out) {
        file = join(dir, out.suggestedFilename());
        await out.saveAs(file);
      }

      /*
        配る人自身の仕上がり。もらった人のものと1バイト比べる相手になる。
        名前は配る人も「なまえ」と打っているので、同じ字が入る。
      */
      const dl2 = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page.getByRole('button', { name: /画像をほぞんする/ }).click();
      const out2 = await dl2;
      let icon = null;
      if (out2) {
        icon = join(dir, 'mine-' + out2.suggestedFilename());
        await out2.saveAs(icon);
      }
      await page.close();
      return { file, icon, beforeLock, afterLock, noteBefore, noteAfter };
    };

    /**
     * もらった人。「もらったフレームやアイコンを開く」から1枚を開く。
     *
     * opts.photoFirst … 開く前に写真をえらんでいた人を作る。
     */
    const take = async (framePath, name, opts = {}) => {
      const page = await browser.newPage({ viewport: PHONE });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e.message)));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});

      const entry = page.getByRole('button', { name: /もらったフレームやアイコンを開く/ });
      const hasEntry = await entry.count();
      /*
        入口が無いなら、押さずに引き返す。

        無いものを押しに行くと**検証そのものが止まり**、検査が1件も
        報告されない。見たいのは「入口が無いとどうなるか」なので、
        止まらずに「何も出ていない」を持って帰る。
      */
      if (!hasEntry && !opts.photoFirst) {
        await page.close();
        return { hasEntry, look: NO_LOOK, gold: 0, icon: null, blocked: null, errors };
      }
      if (opts.photoFirst) {
        await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
        await page.waitForTimeout(600);
        await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      } else {
        await entry.click();
      }
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', framePath);
      await page.waitForTimeout(3000);

      const look = await lookFor(page);
      let gold = 0;
      let icon = null;
      let blocked = null;
      if (look.nameBox) {
        await page.getByLabel('名前', { exact: true }).fill(name);
        await page.waitForTimeout(2200);
        gold = await goldOf(page);
        const save = page.getByRole('button', { name: /画像をほぞんする/ });
        blocked = await save.isDisabled();
        if (!blocked) {
          const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
          await save.click();
          const out = await dl;
          if (out) {
            icon = join(mkdtempSync(join(tmpdir(), 'aeframe-')), out.suggestedFilename());
            await out.saveAs(icon);
          }
        }
      }
      await page.close();
      return { hasEntry, look, gold, icon, blocked, errors };
    };

    const whole = await give(true);
    check('これ一枚でアイコンになる印をつけて配れた', !!whole.file && !!whole.icon);
    /*
      印は「そろえる」を入れたときだけ出す。
      そろえない配りかたでは置きかたそのものが渡らないので、
      渡らないものに印を付けさせてはいけない。
    */
    check(
      'そろえる前は、「これ一枚でアイコンになる」を出さない',
      whole.beforeLock === 0 && whole.afterLock === 1,
      `そろえる前 ${whole.beforeLock} / あと ${whole.afterLock}`,
    );

    /*
      ここは嘘をついてはいけないところ。

      透過フレームを配るときは、出ていくのは枠だけで、重ねた写真は
      1バイトも出ない。だから「あなたの写真は送られません」でよかった。

      けれど「これ一枚でアイコンになる」を入れると、配るのは
      **仕上がりそのもの**になる。自分の顔から作った人は、その顔ごと上がる。
      それを「写真は送られません」と書いたまま押させるのは、
      嘘をついて押させることになる。押す直前の文言なので、ここで見張る。
    */
    check(
      'ふつうの配りかたでは「写真は送られません」と書いてある',
      !!whole.noteBefore && whole.noteBefore.includes('あなたの写真は送られません'),
      whole.noteBefore ? whole.noteBefore.slice(0, 40) : '断り書きが見つからない',
    );
    check(
      '絵そのものを配るときは、「写真は送られません」と書かない',
      !!whole.noteAfter && !whole.noteAfter.includes('あなたの写真は送られません'),
      whole.noteAfter ? whole.noteAfter.slice(0, 44) : '断り書きが見つからない',
    );
    check(
      '絵そのものを配るときは、写真ごと上がると書いてある',
      !!whole.noteAfter && whole.noteAfter.includes('その写真ごと'),
      whole.noteAfter ? whole.noteAfter.slice(0, 44) : '断り書きが見つからない',
    );

    const got = await take(whole.file, 'なまえ');
    check('もらった1枚を開く入口がある', got.hasEntry === 1);
    check(
      '写真をえらばずに、名前を打つ画面へ直行する',
      got.look.cards === '3' && got.look.nameBox,
      `出ている画面 ${got.look.cards || 'なし'} / 名前の欄 ${got.look.nameBox}`,
    );
    check(
      '写真の画面と背景けしの画面は、押せないようにする',
      got.look.dots.length === 3 && got.look.dots[0] && got.look.dots[1] && !got.look.dots[2],
      `丸 ${JSON.stringify(got.look.dots)}`,
    );
    check(
      '写真のつまみが1つも出ない',
      !got.look.photoSize && !got.look.photoShape && !got.look.cropWhere,
      `大きさ ${got.look.photoSize} / かたち ${got.look.photoShape} / 切りぬき ${got.look.cropWhere}`,
    );
    check(
      '写真をやり直す道も出さない',
      !got.look.changePhoto && !got.look.backToCut,
      `写真だけ変える ${got.look.changePhoto} / 背景けしにもどる ${got.look.backToCut}`,
    );
    /*
      動かせるものが1つも無いのに、つかめる顔をしている絵。
      つかんでも何も起きないので、壊れているように見える。
    */
    check(
      '動かせないものを、つかめる顔にしない',
      got.look.still && !got.look.grabbable && !got.look.coach,
      `見るだけ ${got.look.still} / つかめる ${got.look.grabbable} / 案内 ${got.look.coach}`,
    );
    check(
      '画面の題も、やることに合わせる',
      got.look.title === '名前を入れる',
      `題「${got.look.title}」`,
    );
    /*
      金で出ることが、そのまま「配る人の色が渡っている」の証拠になる。
      名前の色の既定は**白**（lib/plate.ts の startPlate）で、もらった人は
      色を選べない。金の画素があるなら、その金はレシピから来ている。
    */
    check('名前を打てば、絵に出る', got.gold > 100, `金の画素 ${got.gold}`);
    /*
      一枚で完成している絵を配るときの線引き。

        打つ字      … もらった人のもの
        それ以外    … 配った人のもの（置き場所・大きさ・字体・色・したじき、
                       すきまの色、まるく切りぬくか）

      名前の欄が出ているだけでは足りない。**ほかが閉じていること**まで
      見ないと、「そろえる」と言いながら各自の見た目になる。
    */
    const open = Object.entries({
      置き場所: got.look.plateMove,
      大きさ: got.look.plateSize,
      字体: got.look.plateFont,
      したじき: got.look.plateBoard,
      色: got.look.plateColor,
      欄を消す: got.look.plateOff,
      すきまの色: got.look.gapPick,
      まるく切りぬく: got.look.roundPick,
    })
      .filter(([, v]) => v)
      .map(([k]) => k);
    check(
      '名前は打てるのに、配る人が決めた見た目は変えられない',
      got.look.nameBox && open.length === 0,
      `名前の欄 ${got.look.nameBox} / 触れてしまうもの ${open.join('・') || 'なし'}`,
    );
    check('名前を打ったら保存できる', got.blocked === false && !!got.icon);
    check('画面にエラーが出ない', got.errors.length === 0, got.errors.join(' / '));

    const same =
      !!whole.icon &&
      !!got.icon &&
      Buffer.compare(readFileSync(whole.icon), readFileSync(got.icon)) === 0;
    check(
      '配る人ともらう人の仕上がりが、1バイト違わない',
      same,
      same ? '1バイト違わない' : 'ちがう',
    );

    /*
      先に写真をえらんでいた人。

      もらった1枚を開く前に写真をえらんでいると、その写真を持ったまま
      ここへ来る。混ざると**その人だけ別のアイコンになる**ので、
      おそろいにするために配った意味が消える。
    */
    const mixed = await take(whole.file, 'なまえ', { photoFirst: true });
    const stillSame =
      !!whole.icon &&
      !!mixed.icon &&
      Buffer.compare(readFileSync(whole.icon), readFileSync(mixed.icon)) === 0;
    check(
      '先に写真をえらんでいても、その写真は混ざらない',
      stillSame,
      stillSame ? '1バイト違わない' : 'ちがう',
    );

    /*
      印のないフレームは、今までどおり。

      ここを間違えると、中が抜けている輪のフレームが**穴のあいたまま**
      配られる。印の有無だけで道が分かれることを、同じ手順で確かめる。
    */
    /*
      ── もう1つの配りかた：手もちの完成アイコンを、そのまま配る ──

      いちばん多いのはこちらのはず。アイコンはもう出来ていて、
      配る人がしたいのは「名前だけ各自で入れてもらう」こと。
      その人は写真を1枚もえらばない（えらぶものが無い）。

      背景をけす画面から配る道はもうあるので、そこに乗る。
      けしかたは「けさない」をえらぶ。もともと1枚の絵として
      出来あがっているものから、背景を抜いてはいけない。
    */
    const giveDone = async () => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.waitForTimeout(300);
      await page.getByRole('button', { name: /フレームを作って、みんなに配る/ }).click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await page.waitForTimeout(4000);

      // 出来あがっている絵から、背景を抜かせない。けしかたは畳んである中にある
      await page.getByRole('button', { name: /うまく消えないときは/ }).click();
      await page.waitForTimeout(300);
      await page
        .getByRole('group', { name: 'けしかた' })
        .getByRole('button', { name: 'けさない', exact: true })
        .click();
      await page.waitForTimeout(800);

      await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: /写真に重ねて使う/ }).click();
      await page.waitForTimeout(300);

      // 名前を置く場所を決める（打つ字はもらった人が決める）
      await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
      await page.waitForTimeout(250);
      await page.getByLabel('見本の名前').fill('なまえ');
      await page.waitForTimeout(2000);
      await page
        .getByRole('group', { name: '字の色' })
        .getByRole('button', { name: '金', exact: true })
        .click();
      await page.waitForTimeout(400);

      const dir = mkdtempSync(join(tmpdir(), 'aeframe-'));
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page
        .getByRole('button', {
          name: /このアイコンを保存して配る|とうめいなフレームだけ保存する/,
        })
        .click();
      const out = await dl;
      let file = null;
      if (out) {
        file = join(dir, out.suggestedFilename());
        await out.saveAs(file);
      }
      await page.close();
      return file;
    };

    const done = await giveDone();
    check('手もちの完成アイコンを、写真を1枚もえらばずに配れる', !!done);

    const doneGot = await take(done, 'なまえ');
    check(
      '完成アイコンをもらった人も、名前を打つ画面へ直行する',
      doneGot.look.cards === '3' && doneGot.look.nameBox,
      `出ている画面 ${doneGot.look.cards || 'なし'} / 名前の欄 ${doneGot.look.nameBox}`,
    );
    /* 手もちの完成アイコンから配った場合も、同じ線引きになっているか */
    const doneOpen = Object.entries({
      置き場所: doneGot.look.plateMove,
      大きさ: doneGot.look.plateSize,
      字体: doneGot.look.plateFont,
      したじき: doneGot.look.plateBoard,
      色: doneGot.look.plateColor,
      欄を消す: doneGot.look.plateOff,
      すきまの色: doneGot.look.gapPick,
      まるく切りぬく: doneGot.look.roundPick,
    })
      .filter(([, v]) => v)
      .map(([k]) => k);
    check(
      '完成アイコンをもらった人も、名前だけが自分のもの',
      doneGot.look.nameBox && doneOpen.length === 0,
      `名前の欄 ${doneGot.look.nameBox} / 触れてしまうもの ${doneOpen.join('・') || 'なし'}`,
    );
    /*
      配られた絵が、そのまま出ているか。

      ここが抜けていると、**穴のあいた絵**が配られていても気づけない。

      見かたを1つ変えた。はじめは「もとの絵はまん中が赤、まわりが青」と
      決め打ちで見ていたが、配る絵は途中で**絵の輪郭に合わせて切りそろえられる**
      （TikTokのスクショから枠だけ取り出すための仕掛け）。だから元の絵の
      どこに何色が来るかは、こちらで決められない。

      そこで、**配ったファイルそのもの**を並べて比べる。
      配ったものと、もらった人の画面に出ているもの。この2つが同じなら、
      何がどう切りそろえられていても「そのまま届いた」と言える。
    */
    const shown = await (async () => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      const entry = page.getByRole('button', { name: /もらったフレームやアイコンを開く/ });
      if (!(await entry.count())) {
        await page.close();
        return null;
      }
      await entry.click();
      await page.waitForTimeout(400);
      await page.setInputFiles('input[type=file]', done);
      await page.waitForTimeout(3000);
      const look = await page.evaluate(async (b64) => {
        /*
          絵が無いときは、落ちずに「無い」と返す。

          ここで落とすと、**検査が1件も報告されないまま検証ごと止まる。**
          落ちるのと「落ちたことを報告する」のは別で、報告されないと
          どの検査が何を見張っていたのか分からなくなる。
        */
        const c = document.querySelector('.stage canvas');
        if (!c) return null;
        const mine = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;

        /*
          配ったファイルを、もらった人の画面と同じ置きかたで並べて描く。

          長い辺を枠にそろえて、まん中に置く（もらった人の画面もそうする）。
          下じきの白も敷く。背景をけす画面から配ると、すきまの色は白で渡るので、
          そこを敷かないと「すきま＝白」と「すきま＝とうめい」で全部違ってしまう。
        */
        const res = await fetch('data:image/png;base64,' + b64);
        const bmp = await createImageBitmap(await res.blob());
        const off = new OffscreenCanvas(c.width, c.height);
        const og = off.getContext('2d');
        og.imageSmoothingQuality = 'high';
        og.fillStyle = '#ffffff';
        og.fillRect(0, 0, c.width, c.height);
        const base = Math.min(c.width / bmp.width, c.height / bmp.height);
        const bw = bmp.width * base;
        const bh = bmp.height * base;
        og.drawImage(bmp, (c.width - bw) / 2, (c.height - bh) / 2, bw, bh);
        const sent = og.getImageData(0, 0, c.width, c.height).data;

        const r = c.width / 2;
        let opaque = 0;
        let inside = 0;
        let differ = 0;
        /*
          ふちのすぐ内がわに、白い点線が残っていないか。

          まるく切ってしまえば外がわの覆いは消えるが、**切り取り線だけは
          まるの内がわに引いてあるので生き残る。**
          この絵はふちまで青いので、白い不透明な画素が並んでいたら線。
        */
        let rim = 0;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            if (mine[i + 3] > 240) opaque++;
            const d = Math.hypot(x - r, y - r);
            if (d > r - 7 && d < r - 1) {
              if (mine[i] > 230 && mine[i + 1] > 230 && mine[i + 2] > 230 && mine[i + 3] > 200) {
                rim++;
              }
            }
            /*
              まるく切りぬく分は、ふちから少し内側だけを見る。
              ふちの半透明はもらった人の画面でだけ掛かるので、
              そこを数えると配りかたに関係なく必ず違う。
            */
            if (d > r - 4) continue;
            inside++;
            let m = 0;
            for (let k = 0; k < 4; k++) m = Math.max(m, Math.abs(mine[i + k] - sent[i + k]));
            if (m > 16) differ++;
          }
        }
        const at = (x, y) => {
          const p = c.getContext('2d').getImageData(x, y, 1, 1).data;
          return [p[0], p[1], p[2], p[3]];
        };
        return {
          opaque: opaque / (c.width * c.height),
          inside,
          differ,
          rim,
          out: at(3, 3),
          in: at(Math.round(c.width / 2), Math.round(c.height / 2)),
        };
      }, readFileSync(done).toString('base64'));
      await page.close();
      return look;
    })();
    check(
      '配られた絵が、すきまなくそのまま出ている',
      !!shown && shown.opaque > 0.7 && shown.differ / shown.inside < 0.01,
      shown
        ? `不透明 ${Math.round(shown.opaque * 100)}% / 配ったものと違う画素 ${shown.differ} / ${shown.inside}`
        : '絵が出ていない',
    );

    /*
      直せない人には、切ったあとの姿そのものを見せる。

      点線と覆いは「ここで切られますよ、だから中へ寄せてください」と
      言うための道具の印。まるく切りぬくかどうかは配る人が決めていて、
      写真も名前も動かせない人には、言われても直しようが無い。

      ただし覆いを外すだけでは足りない。それだと**保存すると消える四隅が、
      消えない顔で残る。**見るだけの絵なら、保存したものと同じ形で見せる。

      ここで見るのは3つ。四隅がすきまであること（切られている）、
      まんなかに絵が出ていること（「1枚も出ていない」を通さない）、
      ふちの内がわに白い点線が無いこと（切っても線だけ生き残る）。

      この道（完成アイコンを配る）で見るのには理由がある。こちらの絵は
      **四隅まで色が詰まっている**ので、切らなければ四隅は色のまま残る。
      もう一方の道はすきまをとうめいにして配るので、切っても切らなくても
      四隅はすきま。そちらで見ても、何も見張らない検査になる。
      （実際そうなっていた。切るのをやめても1件も落ちなかった。）
    */
    check(
      '直せない人には、切ったあとの姿を見せる',
      !!shown && shown.out[3] < 10 && shown.in[3] > 240 && shown.rim === 0,
      shown
        ? `四隅 ${shown.out.join(',')} / まんなか ${shown.in.join(',')} / ふちの白い点 ${shown.rim}`
        : '絵が出ていない',
    );

    const ring = await give(false);
    check('印をつけずにも配れる（今までの配りかた）', !!ring.file);
    const ringGot = await take(ring.file, 'なまえ');
    check(
      '印のないフレームは、今までどおり写真を要る',
      ringGot.look.cards !== '3' && !ringGot.look.nameBox,
      `出ている画面 ${ringGot.look.cards || 'なし'} / 名前の欄 ${ringGot.look.nameBox}`,
    );
    check(
      '印がなければ、写真の画面も背景けしの画面も押せる',
      ringGot.look.dots.length === 3 && !ringGot.look.dots[0] && !ringGot.look.dots[1],
      `丸 ${JSON.stringify(ringGot.look.dots)}`,
    );
  }

  console.log('\n■ 穴がまん中に無いフレーム');
  {
    const { page } = await openFrame(browser, 'offset-hole.png', 'photo-mark.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    const look = () =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let rx = 0;
        let ry = 0;
        let red = 0;
        let clear = 0;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            const [r, g, b, a] = [px[i], px[i + 1], px[i + 2], px[i + 3]];
            /*
              まるく切りぬかれる外側は数に入れない。
              いちばん外のふちは、丸く切るときに半端な色になる（アンチエイリアス）。
              そこを数えると1〜2画素の差で落ちたり通ったりするので、少し内側から見る。
            */
            const d = Math.hypot(x - c.width / 2, y - c.height / 2);
            if (d > c.width / 2 - 4) continue;
            /*
              写真が届かなかったところ。

              はじめ「透明かどうか」で数えていたが、**それでは何も見張れない**。
              すきまの色（白）が先に塗られるので、写真が届いていなくても
              アルファは 255 のまま。縮める版を入れても落ちなかった。

              写真は青と赤しか持たない。だから **白っぽい画素**を数えれば、
              そこは「写真が届かなかったところ」だと言い切れる。
            */
            if (a > 200 && r > 225 && g > 225 && b > 225) clear++;
            if (r > 150 && g < 110 && b < 110) {
              rx += x;
              ry += y;
              red++;
            }
          }
        }
        return {
          red,
          cx: red ? rx / red / c.width : 0.5,
          cy: red ? ry / red / c.height : 0.5,
          clear,
        };
      });

    const a = await look();
    check('写真のまん中（赤）が見えている', a.red > 200, `${a.red} 画素`);
    check(
      '写真のまん中が、穴のほう（左）に寄っている',
      a.cx < 0.44,
      `赤の重心 x=${a.cx.toFixed(3)}（画面のまん中なら 0.5）`,
    );
    check(
      '写真が画面いっぱいに届いている（フチが出ない）',
      a.clear === 0,
      `写真の届かないところ ${a.clear} 画素`,
    );
    await page.close();
  }

  console.log('\n■ 位置あわせの道具');
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    /*
      「絵が変わったか」を見るのに、間引いたサンプルのハッシュを使っていたら
      変化を取りこぼした。1000画素に1つでは、拡大や反転のような
      「全体はそのまま、置きかたが変わる」動きに引っかからないことがある。

      なので、画面を12×12のタイルに割って各タイルの平均を取る。
      全画素を必ず1回ずつ読むので取りこぼしがなく、
      どこがどれだけ動いたかも数字で言える。
    */
    const TILES = 12;
    const snap = () =>
      page.evaluate((TILES) => {
        const c = document.querySelector('.stage canvas');
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const sum = new Float64Array(TILES * TILES * 4);
        const cnt = new Float64Array(TILES * TILES);
        for (let y = 0; y < c.height; y++) {
          const ty = Math.min(TILES - 1, ((y / c.height) * TILES) | 0);
          for (let x = 0; x < c.width; x++) {
            const tx = Math.min(TILES - 1, ((x / c.width) * TILES) | 0);
            const t = ty * TILES + tx;
            const i = (y * c.width + x) * 4;
            sum[t * 4] += px[i];
            sum[t * 4 + 1] += px[i + 1];
            sum[t * 4 + 2] += px[i + 2];
            sum[t * 4 + 3] += px[i + 3];
            cnt[t]++;
          }
        }
        const out = [];
        for (let t = 0; t < TILES * TILES; t++) {
          for (let ch = 0; ch < 4; ch++) out.push(sum[t * 4 + ch] / Math.max(1, cnt[t]));
        }
        return out;
      }, TILES);

    /** 2つの絵の食い違い。0 なら完全に同じ。1タイルあたりの平均のずれ。 */
    const diff = (a, b) => {
      let d = 0;
      for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
      return d / a.length;
    };
    // 平均のずれがこれ以上あれば「変わった」と見なす。
    // 何も操作しないときのずれは 0 なので、余裕をもって小さくてよい。
    const CHANGED = 0.5;

    const stage = page.locator('.stage');
    const box = await stage.boundingBox();
    const base = await snap();

    // 指でドラッグ
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 70, box.y + box.height / 2 + 50, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const dragged = await snap();
    check(
      'ドラッグで写真が動く',
      diff(dragged, base) > CHANGED,
      `ずれ ${diff(dragged, base).toFixed(2)}`,
    );

    // 大きさスライダー
    await setSlider(page, 'の大きさ', 180);
    await page.waitForTimeout(350);
    const scaled = await snap();
    check(
      '大きさスライダーが効く',
      diff(scaled, dragged) > CHANGED,
      `ずれ ${diff(scaled, dragged).toFixed(2)} 値=${await sliderText(page, 'の大きさ')}`,
    );

    /*
      大きさのレールは、縮める側にも広さがあること。

      ── 何が起きていたか ──

      範囲は 15%〜400%。等間隔に並べると 100% はレールの 22% のところに来る。
      写真をフレームの内側に収めたい人が使うのは 15〜100% なので、
      **いちばん使うところがレールの左 1/5 に押しこめられていた。**
      スマホの幅だと、そこは指1本ぶんも無い。だから人は「−」を
      何度も押すことになる（実際そうしている、という声があった）。

      等比にすると 100% はまん中あたりに来て、縮める側と伸ばす側が
      同じ広さになる。「レールのどこに 100% があるか」で見張る。
    */
    await setSlider(page, 'の大きさ', 100);
    await page.waitForTimeout(250);
    const rail = await page
      .getByRole('slider', { name: /の大きさ/ })
      .evaluate((el) => ({ min: Number(el.min), max: Number(el.max), value: Number(el.value) }));
    const railAt100 = (rail.value - rail.min) / (rail.max - rail.min);
    check(
      '大きさのレールは、縮める側にも広さがある',
      railAt100 > 0.35 && railAt100 < 0.75,
      `100% はレールの ${(railAt100 * 100).toFixed(0)}% のところ`,
    );
    // 測るために大きさを動かしたので、戻しておく。
    // ここを戻さないと、次の「左右反転が効く」が大きさの変化で通ってしまう。
    await setSlider(page, 'の大きさ', 180);
    await page.waitForTimeout(250);

    // 左右反転
    await page.getByRole('button', { name: '左右を反転する' }).click();
    await page.waitForTimeout(350);
    const flipped = await snap();
    check(
      '左右反転が効く',
      diff(flipped, scaled) > CHANGED,
      `ずれ ${diff(flipped, scaled).toFixed(2)}`,
    );

    /*
      矢印キーでの微調整。1回ぶんは 4px と、わざと小さい。
      画面ぜんぶの平均で見るとその1回は 0.1 も動かないので、
      押しつづけたときに積み上がることを見る（そこが道具として大事なところ）。
    */
    await stage.focus();
    for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(350);
    const nudged = await snap();
    const byArrow = diff(nudged, flipped);
    check('矢印キーで少しずつ動かせる', byArrow > CHANGED, `ずれ ${byArrow.toFixed(2)}`);

    // Shift を足すと大きく動く（パソコンから使う人向けの早送り）
    for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForTimeout(350);
    const byShift = diff(await snap(), nudged);
    check(
      'Shift＋矢印はもっと大きく動く',
      byShift > byArrow,
      `ずれ ${byShift.toFixed(2)} > ${byArrow.toFixed(2)}`,
    );

    /*
      すきまの色。写真を小さくすると、丸の内側に何も無い場所ができる。
      1点だけ見るとフレームの絵に当たってしまうので、
      丸の内側で「完全にとうめいな画素」が何個あるかを数える。
    */
    await setSlider(page, 'の大きさ', 40);
    await page.waitForTimeout(350);
    const clearInsideCircle = () =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const r = c.width / 2;
        let clear = 0;
        let inside = 0;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            if (Math.hypot(x - r, y - r) > r - 2) continue; // 丸の外は暗幕がかかる
            inside++;
            if (px[(y * c.width + x) * 4 + 3] < 8) clear++;
          }
        }
        return clear / Math.max(1, inside);
      });
    /*
      はじめは「白」。とうめいのまま保存すると SNS 側で黒く塗られることがあるので、
      選ばなかった人が損をする既定値にしない、という判断（ComposeStudio 参照）。
      既定を変えたときに気づけるよう、ここで固定しておく。
    */
    const gapDefault = await clearInsideCircle();
    check(
      'はじめから、すきまが塗られている（既定は白）',
      gapDefault < 0.001,
      `とうめいな画素 ${(gapDefault * 100).toFixed(1)}%`,
    );

    await page.getByRole('button', { name: 'とうめい', exact: true }).click();
    await page.waitForTimeout(350);
    const gapClear = await clearInsideCircle();
    check(
      'とうめいを選ぶと、すきまが空く',
      gapClear > 0.05,
      `とうめいな画素 ${(gapClear * 100).toFixed(1)}%`,
    );

    await page.getByRole('button', { name: '白', exact: true }).click();
    await page.waitForTimeout(350);
    const gapWhite = await clearInsideCircle();
    check(
      '白に戻すと、また塗られる',
      gapWhite < 0.001,
      `とうめいな画素 ${(gapWhite * 100).toFixed(1)}%`,
    );
    await page.close();
  }

  /*
    写真そのものの切り抜き。フレームの穴より写真を小さくしたときに、
    四角い角がはみ出さないようにするためのもの。
  */
  console.log('\n■ 写真のかたち');
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    // フレームの内側におさまる大きさにして、角が見える状態を作る
    await setSlider(page, 'の大きさ', 60);
    await page.waitForTimeout(350);

    /*
      すきまの色を「とうめい」にしてから測る。

      既定を白にしたので、そのままだと丸の内側が白で埋まり、
      写真をどの形に切っても不透明な画素は 100% のまま動かない。
      形が変わったことを見たいなら、切り落とした先が透けている必要がある。
      （既定を変えたときに、この3件がまとめて落ちて気づいた）
    */
    await page.getByRole('button', { name: 'とうめい', exact: true }).click();
    await page.waitForTimeout(350);

    /*
      1点だけを見て「抜けたか」を判定すると、かどまるの角の丸みに当たったときに
      半分だけ塗られた画素を拾って揺れる。形の違いは面積で見るほうが素直。

      そのまま（正方形）＞ かどまる（角を丸めたぶん減る）＞ まる（いちばん減る）
      という大小関係は、どのフレームでも必ず成り立つ。
    */
    const photoArea = () =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        const r = c.width / 2;
        let opaque = 0;
        let n = 0;
        for (let y = 0; y < c.height; y++) {
          for (let x = 0; x < c.width; x++) {
            if (Math.hypot(x - r, y - r) > r - 2) continue; // 丸の外は暗幕
            n++;
            if (px[(y * c.width + x) * 4 + 3] > 200) opaque++;
          }
        }
        return opaque / Math.max(1, n);
      });

    const pick = async (label) => {
      await page.getByRole('button', { name: label, exact: true }).click();
      await page.waitForTimeout(350);
      return photoArea();
    };

    const areaFill = await photoArea();
    const areaRounded = await pick('かどまる');
    const areaCircle = await pick('まる');

    check(
      '「まる」は「そのまま」より小さくなる',
      areaCircle < areaFill - 0.01,
      `${(areaFill * 100).toFixed(1)}% → ${(areaCircle * 100).toFixed(1)}%`,
    );
    check(
      '「かどまる」はその中間',
      areaCircle < areaRounded && areaRounded < areaFill,
      `まる ${(areaCircle * 100).toFixed(1)}% ＜ かどまる ${(areaRounded * 100).toFixed(1)}% ＜ そのまま ${(areaFill * 100).toFixed(1)}%`,
    );

    const back = await pick('そのまま');
    check('「そのまま」で元に戻る', Math.abs(back - areaFill) < 0.005);

    // 写真のいちばん外側の角が、まるでは確かに抜けていること
    await page.getByRole('button', { name: 'まる', exact: true }).click();
    await page.waitForTimeout(350);
    const corner = await page.evaluate(() => {
      const c = document.querySelector('.stage canvas');
      const d = c.getContext('2d');
      // 60% の写真は 0.2〜0.8 に広がる。その角のすぐ内側。
      const f = (fx, fy) =>
        d.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data[3];
      return Math.max(f(0.22, 0.22), f(0.78, 0.22), f(0.22, 0.78), f(0.78, 0.78));
    });
    check('「まる」で写真の角が抜ける', corner < 16, `alpha ${corner}`);

    // 写真をかたむけたら、まるも一緒にかたむく（＝切り抜きは回転のあと）
    await page.getByRole('button', { name: 'まる', exact: true }).click();
    await page.getByRole('slider', { name: 'かたむき' }).fill('30');
    await page.waitForTimeout(400);
    const tilted = await page.evaluate(() => {
      const c = document.querySelector('.stage canvas');
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let opaque = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 200) opaque++;
      return opaque / (px.length / 4);
    });
    // まるは回しても面積が変わらない。四角のまま回っていたら角のぶん増える。
    check(
      'まるはかたむけても面積が変わらない',
      tilted > 0.05 && tilted < 0.95,
      `占有 ${(tilted * 100).toFixed(1)}%`,
    );
    await page.close();
  }

  /*
    いちばん大きいボタンは、その端末で「ほんとうに保存できる道」でなければならない。

    Android の共有シートには保存の項目が無い（Gmail・Instagram・コピー等だけ）ので、
    共有を主役にすると、押しても1枚も保存できない。
    iPhone はその逆で、写真アプリに入れる道は共有シートしかない。
  */
  console.log('\n■ 保存ボタンの出し分け');
  {
    // ここは共有そのものが無い環境（＝パソコン）。ダウンロードが主役になる。
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);
    const primary = await page.locator('.btn--primary').last().innerText();
    check(
      '共有できない端末では「ほぞんする」が主役',
      /画像をほぞんする/.test(primary),
      primary.replace(/\s+/g, ' '),
    );
    check(
      '保存でないものを保存のように出さない',
      (await page.getByRole('button', { name: /写真アプリにほぞんする/ }).count()) === 0,
    );
    await page.close();
  }

  {
    /*
      iPhone のふり（UA を差し替え、共有できる端末として振る舞わせる）。
      実機を並べられないので、判定の分かれ目だけをここで押さえる。
    */
    const page = await browser.newPage({
      viewport: { width: 390, height: 900 },
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
    // 共有できる端末に見せる
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', { value: () => Promise.resolve() });
      Object.defineProperty(navigator, 'canShare', { value: () => true });
    });
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(250);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'lineart.png'));
    await page.waitForTimeout(4200);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    const primary = await page.locator('.btn--primary').last().innerText();
    check(
      'iPhone では「写真アプリにほぞんする」が主役',
      /写真アプリにほぞんする/.test(primary),
      primary.replace(/\s+/g, ' '),
    );
    check(
      'ダウンロードは下に残しておく',
      (await page.getByRole('button', { name: /ファイルとしてダウンロード/ }).count()) >= 1,
    );
    await page.close();
  }

  /*
    「保存したのに携帯に入ってこない」の逃げ道。
    iPhone は長おし→「写真に追加」しか道が無いので、
    長おしできる本物の <img> が出ることを確かめる。
  */
  /*
    どれを押せばいいかが、見て分かること。

    ── なぜ崩れたか ──

    機能を足すたびに、ステップ3の下へボタンが1本ずつ積まれていった。
    最後には6本以上が同じ見た目で縦に並び、境目が消えた。

    並んでいたのは、じつは3つの別々の用事だった。
    「できたアイコンを持ち帰る」「フレームを人にわたす」「つぎにどうする」。
    見出しと区切りで塊に分ける。

    ── 強調色は1か所 ──

    この道具の決まり（styles.css の冒頭）に「強調色は**いま押すところ**
    1か所にしか出さない」とある。ところが、とうめいが消える注意書きを
    強調色の地（.note--warn）で置いてしまい、赤い保存ボタンの真下で
    もう1つ目を引くものを作っていた。**自分で決めた規約を自分で破っていた。**

    規約は書いてあるだけだと守られない。数えられる形にして置いておく。
  */
  console.log('\n■ どれを押せばいいか');
  {
    const { page } = await openFrame(browser, 'neon.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1400);

    const card = () =>
      page.evaluate(() => {
        /* ステップ2のカードにも台が付いたので、合成キャンバス（.stage）で見分ける */
        const c = [...document.querySelectorAll('.card')].find((x) => x.querySelector('.stage'));
        if (!c) return null;
        return {
          loud: c.querySelectorAll('.btn--primary, .note--warn').length,
          groups: [...c.querySelectorAll('.group__title')].map((g) => g.textContent.trim()),
          buttons: c.querySelectorAll('.btn').length,
        };
      });

    const seen = await card();
    check(
      '目を引くものは1つだけ（強調色は「いま押すところ」に限る）',
      seen && seen.loud === 1,
      `${seen ? seen.loud : '?'} 個`,
    );
    check(
      'ボタンが用事ごとに分かれている',
      seen && seen.groups.length >= 2,
      seen ? seen.groups.join(' / ') : '',
    );

    /*
      塊に分けても、押すところが減ったわけではない。
      増えすぎたら分けかたのほうを見直す合図にする。
    */
    check(
      'ボタンが増えすぎていない',
      seen && seen.buttons <= 14,
      `${seen ? seen.buttons : '?'} 本`,
    );
    await page.close();
  }

  /*
    同じフレームで、写真だけ差し替えられること。

    ── なぜ効くのか ──

    フレームを作るのがこのツールでいちばん手間のかかる工程。
    「同じフレームで、もう1枚」はいちばん自然な次の行動なので、
    そこに最短の道が要る。

    ── 何が足りなかったか ──

    機能そのものは前からあった。上のステップの丸から1へ戻れば、
    写真だけ選び直せる（フレームは消えない）。
    足りなかったのは**押すところ**で、保存し終わって下まで来た人に
    見えていたのは「背景けしにもどる」と「さいしょから」だけだった。

    しかも「さいしょから」はフレームを捨てる。同じフレームで作りたい人が
    それを押すと、いちばん重い背景けしからやり直しになる。
    **できることに押すところが無く、見えているボタンがいちばん高くつく道**だった。

    ── 何を見張るか ──

    ボタンがあること、押すと写真選びに戻ること、そして戻った先の「つぎへ」が
    **背景けしを飛ばして位置あわせへ行くこと**。ここを飛ばさないと、
    やることの無い画面を1枚はさんで「これでOK」を押させることになる。
  */
  console.log('\n■ 写真だけ差し替える');
  {
    const { page } = await openFrame(browser, 'neon.png', 'photo-tall.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1400);

    const sizeNow = () => sliderText(page, '写真の大きさ');

    /*
      初期の大きさは、決め打ちの100%ではない。

      写真の置きはじめはフレームの穴に合わせるので、穴が中心から少しずれた
      フレームでは、ずらしたぶんだけ大きくなる（そうしないと写真のフチが出る）。
      **戻る先はフレームごとに違う。** だから数字を決め打ちせず、
      「いま幾つか」を先に控えて、それに戻ることを見る。
    */
    const initial = await sizeNow();

    /* 写真を動かして、あとで初期に戻ることを見られるようにする */
    await page.getByRole('button', { name: /^大きくする$/ }).click();
    await page.getByRole('button', { name: /^大きくする$/ }).click();
    await page.waitForTimeout(400);
    const zoomed = await sizeNow();
    check('写真を大きくした', zoomed !== initial, `${initial}% → ${zoomed}%`);

    const change = page.getByRole('button', { name: /写真だけ変える/ });
    check('「写真だけ変える」がある', (await change.count()) === 1);
    await change.click();
    await page.waitForTimeout(700);

    check(
      '写真をえらぶところに戻る',
      (await page.getByRole('heading', { name: /アイコンにする写真をえらぶ/ }).count()) === 1,
    );
    check('べつの写真にする入口がある', (await page.getByText('べつの写真にする').count()) >= 1);

    /*
      フレームは残っているので、背景けしを通さずに位置あわせへ行ける。
      ラベル自体が行き先を名乗っていることまで見る。
    */
    const next = page.getByRole('button', { name: /つぎへ：位置をあわせる/ });
    check('つぎへが「位置をあわせる」になっている', (await next.count()) === 1);
    await next.click();
    await page.waitForTimeout(900);
    check(
      '背景けしを通らずに位置あわせへ着く',
      (await page.getByRole('heading', { name: /位置をあわせる/ }).count()) >= 1,
    );

    /*
      写真を差し替えたら、写真の位置と切りぬきは初期に戻す。
      前の写真に合わせた位置が次の写真に乗ると、顔があった場所には何も無い。
      ここでは同じ写真を選び直しているが、扱いは差し替えと同じ。
    */
    await page.getByRole('button', { name: 'アイコン写真' }).click();
    await page.waitForTimeout(500);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-tall.png'));
    await page.waitForTimeout(900);
    await page.getByRole('button', { name: /つぎへ：位置をあわせる/ }).click();
    await page.waitForTimeout(900);
    const afterSwap = await sizeNow();
    check(
      '差し替えたら、写真の大きさは初期に戻る',
      afterSwap === initial,
      `${afterSwap}%（初期は ${initial}%）`,
    );

    /*
      そして**フレームは残っていること**。ここがこの機能の全部。
      消えていたら背景けしからやり直しで、押すところを足した意味が無い。

      フレームは「そのまま」では中身が読めない（合成された絵しか見えない）ので、
      とうめいなフレームを渡す道から中身を取り出して確かめる。
      書き出しサイズでないこと＝合成アイコンではなく、フレームそのもの。
    */
    const frameStill = await page.evaluate(async () => {
      const c = document.querySelector('.stage canvas');
      if (!c) return null;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let ink = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) ink++;
      return +((ink / (d.length / 4)) * 100).toFixed(1);
    });
    check(
      'フレームは残っている（絵が描かれている）',
      frameStill !== null && frameStill > 5,
      `${frameStill}%`,
    );
    check(
      'フレームを渡す道も残っている',
      (await page
        .getByRole('button', {
          name: /とうめいにしたフレームだけを保存する|とうめいなフレームを送る/,
        })
        .count()) >= 1,
    );

    await page.close();
  }

  /*
    とうめいにしたフレームを、そのまま人に渡せること。

    ── なぜ「保存」だけでは足りなかったか ──

    ここは端末に落とすことしかできなかった。だがフレームは**人に渡したくなるもの**で、
    せっかく背景を抜いたのだから友だちにも使ってほしい、というのは自然な流れ。

    しかも iPhone では、ダウンロードは「写真」ではなく「ファイル」アプリに入る。
    そこから人に送るには、ファイルアプリを開いて探して共有し直すことになる。

    ── 何を見張るか ──

    渡るのが**フレームそのもの**であること。ここを取り違えて、合成したアイコンを
    渡してしまうと、受け取った人はフレームとして使えない（写真が焼き込まれている）。
    だから中身を読んで、とうめいな画素があることまで見る。
  */
  console.log('\n■ フレームだけを渡す');
  {
    /* まず、共有できない端末（いまの Chromium がそう）。落とす道が残っていること */
    {
      const { page } = await openFrame(browser, 'neon.png');
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1200);

      const btn = page.getByRole('button', { name: /とうめいにしたフレームだけを保存する/ });
      check('共有できない端末では、保存ボタンが出る', (await btn.count()) === 1);

      /*
        とうめいが消える経路を、渡す前に伝えていること。

        こちらが渡すのはアルファチャンネル付きの PNG そのもので、バイト列は加工されない。
        壊れるのは受け取ったアプリの中。多くの SNS・メッセージアプリは受け取った画像を
        JPEG に変換し、JPEG にアルファチャンネルは無いので、とうめいは白や黒で埋まる。

        受け取り側は制御できないし、API も無い。できるのは渡す前に伝えることだけ。
        しかも「消えることがあります」だけでは行き止まりなので、
        **どうすれば消えないか**まで書いてあることを見る。
      */
      const warn = await page.evaluate(() => document.body.innerText);
      check(
        'とうめいが消えることを、渡す前に伝えている',
        warn.includes('とうめいは、送りかたで消えます'),
      );
      check(
        '消さない渡しかたまで書いてある',
        warn.includes('「ファイル」として送る') || warn.includes('保存してから渡して'),
      );
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await btn.click();
      const got = await dl;
      check(
        'フレームだけを保存できる',
        !!got && /^frame_toka_/.test(got.suggestedFilename()),
        got ? got.suggestedFilename() : '',
      );
      await page.close();
    }

    /*
      次に、共有できる端末を作って確かめる。

      Chromium は navigator.share を持たないので、差し替えて渡されたものを記録する。
      見たいのは「共有シートが開くか」ではなく「**何が渡るか**」なので、
      本物のシートは要らない。
    */
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
      await page.addInitScript(() => {
        window.__shared = [];
        navigator.canShare = (d) => !!d && Array.isArray(d.files) && d.files.length > 0;
        navigator.share = async (d) => {
          const f = d.files[0];
          window.__shared.push({
            name: f.name,
            type: f.type,
            size: f.size,
            bytes: [...new Uint8Array(await f.arrayBuffer())],
          });
        };
      });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(250);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1600);

      const send = page.getByRole('button', { name: /とうめいなフレームを送る/ });
      check('共有できる端末では、送るボタンが出る', (await send.count()) === 1);
      await send.click();
      await page.waitForTimeout(900);

      const shared = await page.evaluate(() =>
        window.__shared.map((s) => ({ ...s, bytes: undefined })),
      );
      check('押すと1枚だけ渡される', shared.length === 1, `${shared.length} 枚`);
      if (shared.length === 1) {
        check('PNG で渡される', shared[0].type === 'image/png', shared[0].type);
        check(
          'フレームだと分かる名前で渡される',
          /^frame_toka_.*\.png$/.test(shared[0].name),
          shared[0].name,
        );
      }

      /*
        渡ったのが「合成したアイコン」ではなく「とうめいなフレーム」であること。
        取り違えると、受け取った人はフレームとして使えない。
      */
      const look = await page.evaluate(async () => {
        const s = window.__shared[0];
        if (!s) return null;
        const blob = new Blob([new Uint8Array(s.bytes)], { type: 'image/png' });
        const bmp = await createImageBitmap(blob);
        const c = document.createElement('canvas');
        c.width = bmp.width;
        c.height = bmp.height;
        const g = c.getContext('2d');
        g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data;
        let clear = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] < 8) clear++;
        return { w: bmp.width, h: bmp.height, clear: +((clear / (d.length / 4)) * 100).toFixed(1) };
      });
      check(
        'とうめいな部分が残っている',
        !!look && look.clear > 5,
        look ? `とうめい ${look.clear}%` : '',
      );
      /*
        とうめいなだけでは足りない。合成したアイコンも、まるく切りぬいてあれば
        四隅がとうめいで、2割ほど抜けている。実際それで一度、
        合成したほうを渡しても通ってしまう検証を書いた。

        決め手は大きさ。合成したアイコンは必ず書き出しサイズ（1080×1080）になる。
        フレームのほうはそうならない —— ステップ2が透明な余白を切り詰めるので、
        元の 900×900 ですらなく、抜いた結果しだいの半端な寸法になる
        （この見本では 876×892）。だから「1080 でないこと」で見る。
        寸法を決め打ちすると、切り詰めの結果が少し変わるたびに落ちてしまう。
      */
      check(
        '書き出しサイズではない＝合成したアイコンではない',
        !!look && !(look.w === 1080 && look.h === 1080),
        look ? `${look.w}×${look.h}` : '',
      );
      await page.close();
    }
  }

  /*
    「つかいかた」も同じシートの部品を使っている。
    片方を直したときにもう片方が壊れていないことを、ここで押さえる。
  */
  console.log('\n■ つかいかたのシート');
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page
      .getByRole('button', { name: /つかいかた|ヘルプ|使いかた/ })
      .first()
      .click();
    const opened = await page
      .locator('.sheet-backdrop')
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(
        () => true,
        () => false,
      );
    check('つかいかたが開く', opened);
    if (opened) {
      const r = await page.evaluate(() => {
        const b = document.querySelector('.sheet-backdrop').getBoundingClientRect();
        return {
          x: Math.round(b.x),
          y: Math.round(b.y),
          w: Math.round(b.width),
          vw: window.innerWidth,
        };
      });
      check(
        'つかいかたも画面ぜんぶをおおう',
        r.x === 0 && r.y === 0 && r.w >= r.vw,
        `${r.w} / ${r.vw}`,
      );
    }
    await page.close();
  }

  console.log('\n■ 保存できないときの逃げ道');
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    check(
      '逃げ道の入り口がいつも出ている',
      await page.getByRole('button', { name: '携帯に入ってこないときは' }).isVisible(),
    );

    await page.getByRole('button', { name: '携帯に入ってこないときは' }).click();
    const img = page.locator('.saver__image');
    const shown = await img.waitFor({ state: 'visible', timeout: 15000 }).then(
      () => true,
      () => false,
    );
    check('長おしできる画像が出る', shown);

    if (shown) {
      /*
        「DOM にあって visible」だけでは足りない。
        transform のかかった親の中に置くと position: fixed が効かず、
        画面いっぱいのつもりがカードの中の小さな四角になる。
        それでも Playwright の visible は通ってしまうので、
        本当に画面をおおっているかを寸法で見る。
      */
      const cover = await page.evaluate(() => {
        const r = document.querySelector('.sheet-backdrop').getBoundingClientRect();
        return {
          w: Math.round(r.width),
          h: Math.round(r.height),
          x: Math.round(r.left),
          y: Math.round(r.top),
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });
      check(
        '画面ぜんぶをおおっている',
        cover.x === 0 && cover.y === 0 && cover.w >= cover.vw && cover.h >= cover.vh,
        `${cover.w}×${cover.h} @(${cover.x},${cover.y}) 画面 ${cover.vw}×${cover.vh}`,
      );

      const src = await img.getAttribute('src');
      check(
        '画像は書き出したものそのもの',
        String(src).startsWith('blob:'),
        String(src).slice(0, 24),
      );
      const size = await img.evaluate((el) => ({ w: el.naturalWidth, h: el.naturalHeight }));
      check(
        '書き出しサイズで入っている',
        size.w === 1080 && size.h === 1080,
        `${size.w}×${size.h}`,
      );
      const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
      await page.getByRole('button', { name: /ファイルとしてダウンロード/ }).click();
      check('逃げ道からも保存できる', !!(await dl));
    }
    await page.close();
  }

  console.log('\n■ SNSに貼られたときの見た目');
  {
    const page = await browser.newPage();
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    const meta = await page.evaluate(() => {
      const get = (sel) => document.querySelector(sel)?.getAttribute('content') ?? null;
      return {
        type: get('meta[property="og:type"]'),
        title: get('meta[property="og:title"]'),
        desc: get('meta[property="og:description"]'),
        url: get('meta[property="og:url"]'),
        image: get('meta[property="og:image"]'),
        card: get('meta[name="twitter:card"]'),
        tTitle: get('meta[name="twitter:title"]'),
        tDesc: get('meta[name="twitter:description"]'),
        tImage: get('meta[name="twitter:image"]'),
        canonical: document.querySelector('link[rel=canonical]')?.getAttribute('href') ?? null,
      };
    });

    check('og:type がある', meta.type === 'website', String(meta.type));
    check('og:title がある', !!meta.title, String(meta.title));
    check('og:description がある', !!meta.desc);
    check('og:url がある', !!meta.url, String(meta.url));
    check('og:image がある', !!meta.image, String(meta.image));
    check('twitter:card は大きい画像', meta.card === 'summary_large_image', String(meta.card));
    check(
      'twitter の title / description / image がある',
      !!(meta.tTitle && meta.tDesc && meta.tImage),
    );
    check('canonical がある', !!meta.canonical);

    /*
      ここがいちばん間違えやすい。相手のサーバーが読みにくるので、
      相対パス（./og-image.png）では解決できない。
    */
    const absolute = (v) => typeof v === 'string' && /^https:\/\//.test(v);
    check('og:image は絶対URL', absolute(meta.image), String(meta.image));
    check('og:url は絶対URL', absolute(meta.url), String(meta.url));
    check('twitter:image は絶対URL', absolute(meta.tImage), String(meta.tImage));
    check(
      'og と twitter で食い違っていない',
      meta.title === meta.tTitle && meta.desc === meta.tDesc && meta.image === meta.tImage,
    );
    await page.close();
  }

  /*
    決済から戻ってくる道。

    ここは自分たちだけで完結しない。Stripe が戻り先に session_id を足したり、
    末尾のスラッシュが付いたりする。完全一致で見ていると、そのどれか1つで
    「お礼のページのはずが、つくる画面が出る」ことになる。
    決済した直後にそれが起きるのが、いちばん体験が悪い。
  */
  console.log('\n■ 数字を直接打つ／もどす');
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /うまく消えないときは/ }).click();
    await page.waitForTimeout(400);

    const box = page.getByRole('textbox', { name: /どこまで消すか/ });
    const slider = page.getByRole('slider', { name: 'どこまで消すか' });
    /*
      exact を付けないと「消えすぎをもどす」（手なおしの取り消し）にも当たる。
      部分一致のまま書いていて、実際にここで1回ひっかかった。
    */
    const reset = () => page.getByRole('button', { name: 'もどす', exact: true });

    const opened = await slider.inputValue();
    check('はじめは「もどす」が出ていない', (await reset().count()) === 0);

    // 数字を打つ → つまみも一緒に動く
    await box.fill('42');
    await box.press('Enter');
    await page.waitForTimeout(400);
    check(
      '打った数字がつまみに入る',
      (await slider.inputValue()) === '42',
      await slider.inputValue(),
    );
    check('変えたら「もどす」が出る', (await reset().count()) === 1, String(await reset().count()));

    // 範囲の外は、範囲の内側に収める（max は 60）
    await box.fill('999');
    await box.press('Enter');
    await page.waitForTimeout(400);
    check(
      '大きすぎる数字は上限で止まる',
      (await slider.inputValue()) === '60',
      await slider.inputValue(),
    );

    await box.fill('-5');
    await box.press('Enter');
    await page.waitForTimeout(400);
    check(
      '小さすぎる数字は下限で止まる',
      (await slider.inputValue()) === '1',
      await slider.inputValue(),
    );

    // 数字でないものを打っても壊れない（1 のまま）
    await box.fill('あ');
    await box.press('Enter');
    await page.waitForTimeout(400);
    check(
      '数字でないものは無視する',
      (await slider.inputValue()) === '1',
      await slider.inputValue(),
    );

    /*
      もどす → 開いたときの値へ。
      いまは下限で止まったあとなので、開いたときの値と同じかもしれない。
      それだと「戻った」ことを確かめられないので、必ず違う値にしてから押す。
    */
    await box.fill('37');
    await box.press('Enter');
    await page.waitForTimeout(400);
    check(
      '戻す前は、開いたときと違う値',
      (await slider.inputValue()) !== opened,
      await slider.inputValue(),
    );
    await reset().click();
    await page.waitForTimeout(600);
    check(
      '「もどす」で開いたときの値に戻る',
      (await slider.inputValue()) === opened,
      `${await slider.inputValue()} / 開いたとき ${opened}`,
    );
    check('戻したら「もどす」は消える', (await reset().count()) === 0);

    await page.close();
  }

  /*
    つくる側のハリネズミは「飾り」ではなく「場面」であること。

    この道具の画面には、これまで絵を一切置いてこなかった。
    とくにステップ2（背景をけす）は、とうめいになったかを目で判定する画面で、
    横に色のついた絵があると判断が鈍る。市松の下じきをテーマに
    追随させなかったのと同じ理由。

    絵を足すと、この線がなし崩しになりやすい。
    「出っぱなしになっていないか」を機械で見張る。
  */
  console.log('\n■ つくる側のハリネズミは、場面のときだけ');
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page.waitForTimeout(500);

    const count = () => page.locator('.sprite').count();

    // まだ何も選んでいない：空っぽの枠にだけ出る
    check('写真をえらぶ前は、1匹だけ出る', (await count()) === 1, String(await count()));

    // 写真を選んだら、その場は用済み
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-color.png'));
    await page.waitForTimeout(600);
    check('写真をえらんだら消える', (await count()) === 0, String(await count()));

    // ステップ2（背景をけす）には出さない
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(250);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'lineart.png'));
    await page.waitForTimeout(4000);
    check('背景をけす画面には出さない', (await count()) === 0, String(await count()));

    await page.close();
  }

  /*
    開いただけで重いものを落とさないこと。

    AI の実行環境（transformers + onnxruntime）は 850KB ある。
    切り抜きが色キーで足りなかったときにだけ要るもので、
    ふつうに開いただけ・応援ページを見ただけでは要らない。

    ここは一度こわれていた。ビルドの設定で「AI を1つの塊にまとめる」と
    書いたところ、動的 import 用の小さな補助関数まで同じ塊に入り、
    入口がその塊を静的に参照する形になって、**どのページでも** 850KB を
    先に落としていた。ページは正しく動くので、見ても分からない。
    測って初めて分かる種類のこわれかたなので、ここで見張る。
  */
  console.log('\n■ 開いただけで重いものを落とさない');
  {
    for (const [name, hash] of [
      ['つくる', ''],
      ['知らせる', '#/share'],
    ]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const got = [];
      page.on('requestfinished', async (r) => {
        try {
          const f = new URL(r.url()).pathname.split('/').pop();
          const s = await r.sizes();
          got.push([f, s.responseBodySize || 0]);
        } catch {}
      });
      await page.goto(BASE + hash, { waitUntil: 'networkidle' });
      await page.waitForTimeout(900);

      const heavy = got.filter(([, s]) => s > 400 * 1024);
      check(
        `${name}：400KB を超えるものを先に落とさない`,
        heavy.length === 0,
        heavy.map(([f, s]) => `${f} ${Math.round(s / 1024)}KB`).join(' / '),
      );

      const total = got.reduce((s, r) => s + r[1], 0);
      // 飾りのいちばん多い応援ページでも 1MB を超えない
      check(
        `${name}：最初に落ちてくる合計が 1MB 未満`,
        total < 1024 * 1024,
        `${(total / 1024 / 1024).toFixed(2)}MB`,
      );
      await page.close();
    }
  }

  /*
    どの幅でも、横にはみ出さないこと。
    スマホは 390px を基準にしているが、実際にはもっと狭い端末も、
    折りたたみを開いた広い端末もある。
  */
  console.log('\n■ いろいろな画面幅');
  {
    for (const width of [320, 375, 390, 430, 768, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const bad = [];
      for (const [name, hash] of [['知らせる', '#/share']]) {
        await page.goto(BASE + hash, { waitUntil: 'networkidle' });
        await page.waitForTimeout(400);
        const m = await page.evaluate(() => {
          const doc = document.documentElement;
          // 文字やボタンが箱からはみ出していないかも、いっしょに見る
          const over = [...document.querySelectorAll('.support *')].filter(
            (el) =>
              el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).overflowX === 'visible',
          ).length;
          return { w: doc.scrollWidth, v: window.innerWidth, over };
        });
        if (m.w > m.v + 1) bad.push(`${name} ${m.w}>${m.v}`);
      }
      check(`${width}px で横スクロールが出ない`, bad.length === 0, bad.join(' / '));
      await page.close();
    }
  }

  /*
    飾りが主役にならないこと。

    ここは何度か踏んでいる。素材が届くたびに濃く・大きく置いてしまい、
    パソコンの画面で見ると、道具の画面ではなく広告の画面になっていた。
    見た目の good / bad は測れないが、そうなる手前の条件なら測れる。

    ・画面いっぱいに敷く画像を置かない（お礼のページ）
      → 地の生成りとグリッドが消え、飾りだけの画面になる入口がこれ
    ・端の飾りは、画面の面積のうち少しだけ
    ・動きを減らす設定の人には動かさない
  */
  console.log('\n■ 飾りが主役にならないこと');
  {
    for (const [name, hash] of [['知らせる', '#/share']]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.goto(BASE + hash, { waitUntil: 'networkidle' });
      await page.waitForTimeout(600);

      const layers = await page.evaluate(() => {
        const vw = window.innerWidth * window.innerHeight;
        return [...document.querySelectorAll('.decor > *')].map((el) => {
          const s = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            cls: el.className,
            // グラデーションは url() を持たない。画像の層だけを見たい
            image: /url\(/.test(s.backgroundImage),
            share: +((r.width * r.height) / vw).toFixed(2),
            opacity: +s.opacity,
          };
        });
      });

      // 画像を敷いた層のうち、画面をほぼ覆うもの
      const full = layers.filter((l) => l.image && l.share > 0.6);
      // 覆う1枚は「地」だけ許す。それも薄いこと（生成りが透けていること）
      const tooStrong = full.filter((l) => !/decor__bg/.test(l.cls) || l.opacity > 0.25);
      check(
        `${name}：画面を覆う飾りは、薄い地の1枚まで`,
        tooStrong.length === 0,
        tooStrong.map((l) => `${l.cls} ${l.share} opacity:${l.opacity}`).join(' / '),
      );

      // 端の飾り（地でも輪でもないもの）は、面積のうちわずかであること
      const edge = layers.filter((l) => l.image && !/decor__bg|decor__celebration/.test(l.cls));
      const fat = edge.filter((l) => l.share > 0.2);
      check(
        `${name}：端の飾りは画面の2割まで`,
        fat.length === 0,
        fat.map((l) => `${l.cls} ${l.share}`).join(' / '),
      );

      await page.close();
    }

    /*
      ここには「お礼のページは地の画像を取りに行かない」があった。

      応援ページ（画像で地を敷く）とお礼ページ（CSS だけで描く）の2枚があり、
      軽いほうが本当に軽いことを見ていた。決済を外してお礼ページごと
      無くなったので、比べる相手が居ない。

      いま飾りのあるページは「知らせる」1枚だけで、その重さは
      「開いただけで重いものを落とさない」で見ている。二重に見張らない。

      代わりに、もう使わない素材を取りに行っていないことだけ見る。
      お礼まわりの2枚（水の輪・お礼のハリネズミ）は参照を外したので、
      通信が発生したら外し漏れがある。
    */
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const asked = [];
    page.on('request', (r) => asked.push(r.url().split('/').pop()));
    await page.goto(BASE + '#/share', { waitUntil: 'networkidle' });
    await page.waitForTimeout(600);
    const gone = asked.filter((f) => /celebration|hedgehog-thanks/.test(f));
    check('もう使わない素材を取りに行かない', gone.length === 0, gone.join(','));
    await page.close();
  }

  /*
    お礼ページの水の輪だけの決まりごと。

    この素材は一度「使えない」と判断して外し、あとで置きかたのほうが
    間違っていたと分かって戻した。戻すときに決めた2つの条件を、ここで固定する。

    1. 画面ではなく**本文の列**に合わせること
       画面幅に連動させると、広い画面ほど輪が余白へ散らばる。それが最初の失敗。
    2. ステップ表示（1・2・3）より下から始まること
       輪のいちばん濃いところがちょうど「完了」に重なり、文字が泡に埋まっていた。
  */
  /*
    ここは応援を**設定してある**版で見る。

    このかたまりの本命は「輪がステップ表示にかからない」で、
    ぶつかる相手のステップは、受け付けを止めているあいだは出さなくなった。
    止めた版で測ると相手が居らず、当たりようがないので素通りする。
    素通りする検証は、通っていないのと同じ。

    輪そのものの置きかたは応援の設定と関係ないので、
    どちらの版で測っても同じ絵が出る。ぶつかる相手が居るほうで測る。
  */
  console.log('\n■ 動きを減らす設定');
  {
    const page = await browser.newPage({
      viewport: { width: 390, height: 900 },
      reducedMotion: 'reduce',
    });
    await page.goto(BASE + '#/share', { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    const moving = await page.evaluate(() =>
      [...document.querySelectorAll('.decor > *')]
        .filter((el) => getComputedStyle(el).animationName !== 'none')
        .map((el) => el.className),
    );
    check('飾りを動かさない', moving.length === 0, moving.join(','));
    await page.close();
  }

  /*
    お試しリンク（別サイトの枠の中）で開かれたとき。

    実機で「保存できましたと出るのに、1枚も落ちてこない」が起きた。
    枠の中ではダウンロードが止められるが、<a download> は例外を投げないので、
    こちらからは成功したように見えてしまう。いちばん質の悪い嘘なので、
    「言い切らない」ことと「その場で保存できる形を出すこと」を機械で押さえる。
  */
  console.log('\n■ 枠の中で開かれたとき（お試しリンク）');
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
    await page.goto(BASE + '__embed', { waitUntil: 'networkidle' });

    const app = page.frameLocator('iframe');
    await app
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await app.locator('input[type=file]').first().setInputFiles(join(FIXTURES, 'photo-color.png'));
    await page.waitForTimeout(600);
    await app.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(300);
    await app.locator('input[type=file]').first().setInputFiles(join(FIXTURES, 'lineart.png'));
    await page.waitForTimeout(4200);
    await app.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1400);

    await app.getByRole('button', { name: /画像をほぞんする|写真アプリにほぞんする/ }).click();
    await page.waitForTimeout(1800);

    // ここで「保存できました」と言い切ってはいけない
    const claimed = await app.locator('.note--ok').count();
    check('枠の中では「保存できました」と言わない', claimed === 0, `緑の案内 ${claimed} 個`);

    // かわりに、その場で保存できる形が出ていること
    const img = app.locator('.saver__image');
    const shown = await img.waitFor({ state: 'visible', timeout: 10000 }).then(
      () => true,
      () => false,
    );
    check('かわりに長おしできる画像を出す', shown);
    check('枠の中だと分かる説明を出す', (await app.locator('.saver__warn').count()) === 1);
    await page.close();
  }

  /*
    小さいときの見えかた。

    この機能の値打ちは「実寸で出していること」ただ1つ。
    見た目を整えようとして全部同じ大きさに揃えたり、拡大して見せたりすると、
    その瞬間に何の情報も無くなる（大きいプレビューの縮小コピーになるだけ）。

    だから、出ている大きさそのものを測って見張る。
  */
  console.log('\n■ 小さいときの見えかた');
  {
    const { page } = await openFrame(browser, 'lineart.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1600);

    const shot = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.scenes__canvas')].map((c) => {
          const r = c.getBoundingClientRect();
          const g = c.getContext('2d');
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let ink = 0;
          let sum = 0;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i + 3] > 8) ink++;
            // 位置で重みを変えて足す。色が同じでも配置が変われば値が動く
            sum += (d[i] + d[i + 1] * 2 + d[i + 2] * 3) * ((i % 97) + 1);
          }
          return {
            css: Math.round(r.width),
            buf: c.width,
            // 何か描かれているか（真っ白のままではないか）
            inked: +((ink / (d.length / 4)) * 100).toFixed(1),
            // 絵そのものの指紋。中身が変われば必ず変わる
            sig: sum % 1000000007,
          };
        }),
      );

    const before = await shot();
    check('3つのシーンが出ている', before.length === 3, String(before.length));

    // 実寸であること。SCENES の 96 / 48 / 40 に一致する
    check(
      '出ている大きさが実寸（96 / 48 / 40px）',
      before.map((s) => s.css).join(',') === '96,48,40',
      before.map((s) => s.css).join(','),
    );

    // 大きさが違うこと自体が情報。同じにされたら意味がない
    check(
      '3つとも大きさが違う',
      new Set(before.map((s) => s.css)).size === 3,
      before.map((s) => s.css).join(','),
    );

    // 端末の解像度ぶんの画素を持っていること（ぼやけていないか）
    check(
      '解像度ぶんの画素で描いている',
      before.every((s) => s.buf >= s.css),
      before.map((s) => `${s.buf}/${s.css}`).join(' '),
    );

    check(
      'ちゃんと絵が描かれている',
      before.every((s) => s.inked > 5),
      before.map((s) => `${s.inked}%`).join(' '),
    );

    /*
      他の人と並んだとき。

      主役は大きさの比較なので、これは既定で畳んである。
      畳んだまま中身が生きていないか（＝開いても空のままではないか）まで見る。
    */
    check(
      'はじめは畳まれている',
      (await page.locator('.feed').count()) === 0,
      `列 ${await page.locator('.feed').count()} 個`,
    );

    const more = page.getByRole('button', { name: /他の人と並べてみる/ });
    check('畳んでいても、問いは読める', (await more.count()) === 1);
    await more.click();
    await page.waitForTimeout(600);
    check('押すと開く', (await page.locator('.feed').count()) === 1);

    check('自分のアイコンが1つ描かれている', (await page.locator('.feed__icon--me').count()) === 1);
    check('隣に並ぶ人がいる', (await page.locator('.feed__icon--peer').count()) >= 2);
    const rowSizes = await page.evaluate(() => {
      const me = document.querySelector('.feed__icon--me').getBoundingClientRect();
      const peer = document.querySelector('.feed__icon--peer').getBoundingClientRect();
      return [Math.round(me.width), Math.round(peer.width)];
    });
    check(
      '自分も隣も、コメント欄と同じ 40px',
      rowSizes[0] === 40 && rowSizes[1] === 40,
      `自分 ${rowSizes[0]}px / 隣 ${rowSizes[1]}px`,
    );
    const meInk = await page.evaluate(() => {
      const c = document.querySelector('.feed__icon--me');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let ink = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 8) ink++;
      return +((ink / (d.length / 4)) * 100).toFixed(1);
    });
    check('並んだときの自分にも、ちゃんと絵が描かれている', meInk > 5, `${meInk}%`);

    /*
      縦に積まれていて、自分が挟まれていること。

      横一列に戻されたら落ちる。コメント欄は縦に流れるので、
      そこが合っていないと「並んだとき」を見ていることにならない。
      さらに、自分が先頭だと上に誰も居らず、挟まれた状態にならない。
    */
    const geom = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.feed__row')];
      const icons = rows.map((r) => r.querySelector('.feed__icon').getBoundingClientRect());
      const meAt = rows.findIndex((r) => r.querySelector('.feed__icon--me'));
      return {
        n: rows.length,
        meAt,
        sameX: new Set(icons.map((b) => Math.round(b.left))).size === 1,
        descending: icons.every((b, i) => i === 0 || b.top > icons[i - 1].top),
      };
    });
    check('縦に積まれている', geom.sameX && geom.descending);
    check(
      '自分は先頭ではない（上にも下にも人がいる）',
      geom.meAt > 0 && geom.meAt < geom.n - 1,
      `${geom.n} 人中 ${geom.meAt + 1} 番目`,
    );

    /*
      文字の場所があること。

      丸しか並んでいないと、自分のアイコンは実際より目立って見える。
      本物のコメント欄では、アイコンは文字と注意を奪い合っている。
      「埋もれるか」を見たいのに、埋もれさせる当のものが無いのでは判定できない。
      帯を消されたら落ちるように、行ごとに数える。
    */
    const bars = await page.evaluate(() =>
      [...document.querySelectorAll('.feed__row')].map(
        (r) => r.querySelectorAll('.feed__bar').length,
      ),
    );
    check(
      'どの行にも文字の場所がある',
      bars.length > 0 && bars.every((n) => n >= 2),
      bars.join(' / '),
    );

    /*
      ただし、文字そのものは書かない。
      名前や台詞を書いた時点で、どこかの画面の再現になる。
    */
    const feedText = await page.evaluate(
      () => document.querySelector('.feed').textContent.trim().length,
    );
    check('文字は書かれていない（無地の帯のまま）', feedText === 0, `${feedText} 文字`);

    /*
      隣にも、ちゃんと絵が描いてあること。

      はじめ隣は無地の丸だった。丸が並んでいても目には「余白に点がある」
      としか映らず、肝心の「この中で自分は埋もれるか、浮きすぎるか」が
      判定できない。相手が無地だと自分のアイコンは必ず勝ってしまうので、
      見比べる意味そのものが無くなる。

      無地に戻されたら落ちるように、中身そのものを測る。
    */
    const peers = await page.evaluate(() =>
      [...document.querySelectorAll('.feed__icon--peer')].map((c) => {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let lo = 255;
        let hi = 0;
        let sum = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 8) continue;
          const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
          // 位置で重みを変えて足す。色が同じでも配置が変われば値が動く
          sum += (d[i] + d[i + 1] * 2 + d[i + 2] * 3) * ((i % 97) + 1);
        }
        return { spread: hi - lo, sig: sum % 1000000007 };
      }),
    );
    check('隣は3人ぶんある', peers.length === 3, String(peers.length));
    check(
      '隣が無地ではない（絵が描いてある）',
      peers.every((p) => p.spread > 40),
      peers.map((p) => Math.round(p.spread)).join(' / '),
    );
    check(
      '隣どうしが同じ絵ではない',
      new Set(peers.map((p) => p.sig)).size === peers.length,
      `${new Set(peers.map((p) => p.sig)).size} 種類`,
    );

    // 地を切り替えられること（コメント欄は暗く、しかも動画の上なので）
    const strip = page.locator('.scenes');
    const swap = page.getByRole('button', { name: /^地：/ });
    check('はじめは明るい地', (await strip.getAttribute('data-bg')) === 'light');
    await swap.click();
    await page.waitForTimeout(400);
    check('押すと暗い地になる', (await strip.getAttribute('data-bg')) === 'dark');

    /*
      暗い地で、ラベルが沈んでいないこと。

      目で見て気づけなかった種類の壊れかた。
      `.scenes[data-bg='dark'], .scenes[data-bg='photo'] .scenes__label` と
      まとめて書いてあり、コンマの左が「.scenes 自身」で切れていたので、
      くらい地のときだけ子の指定が当たらず、var(--ink-soft) のままだった。

      たちが悪いのは、端末の設定で症状が変わるところ。
      --ink-soft は OS が暗いと #a5a4b0（比 7.5、たまたま読める）、
      OS が明るいと #5f5f6b（比 2.9、#14141a の上でほぼ沈む）。
      直す側が暗い設定で見ていれば、一生気づかない。

      色の名前ではなく、地との比そのものを見張る。
      これなら色を変えても、選びかたを間違えたときだけ落ちる。
    */
    check(
      '暗い地でも、ラベルが地から浮いている',
      (await contrastOf(page, '.scenes__label', '.scenes')) >= 4.5,
      `比 ${(await contrastOf(page, '.scenes__label', '.scenes')).toFixed(1)}`,
    );
    check(
      '暗い地でも、地の切り替えボタンが読める',
      (await contrastOf(page, '.scenes__swap', '.scenes')) >= 4.5,
      `比 ${(await contrastOf(page, '.scenes__swap', '.scenes')).toFixed(1)}`,
    );

    await swap.click();
    await page.waitForTimeout(500);
    check('もう一度押すと写真の上になる', (await strip.getAttribute('data-bg')) === 'photo');
    check('写真の地が描かれている', (await page.locator('.scenes__bg').count()) === 1);
    // 敷いた写真が真っ黒・真っ白ではないこと（模様がある地であること）
    const spread = await page.evaluate(() => {
      const c = document.querySelector('.scenes__bg');
      if (!c) return 0;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let lo = 255;
      let hi = 0;
      for (let i = 0; i < d.length; i += 4 * 37) {
        const v = (d[i] + d[i + 1] + d[i + 2]) / 3;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      return hi - lo;
    });
    check('地に模様がある（平らな色ではない）', spread > 10, `明暗の幅 ${Math.round(spread)}`);

    /*
      写真の上では、文字の後ろに影が要る。

      地は、この人が選んだ写真そのもの。何が写っているかは分からないので、
      「明るい色にすれば読める」が成り立たない。白い服や空が来れば
      明るい文字ほど消える。地をぼかせば済む話ではある —— が、
      ぼかした瞬間にこの帯の目的（模様のある地で輪郭が立つか）が失われる。
      だから文字の側で解決してあることを見張る。
    */
    const shadowed = await page.evaluate(() =>
      ['.scenes__title', '.scenes__label', '.scenes__swap'].every((sel) => {
        const el = document.querySelector(sel);
        const s = el && getComputedStyle(el).textShadow;
        return !!s && s !== 'none';
      }),
    );
    check('写真の上では、文字の後ろに影が敷いてある', shadowed);

    /*
      写真の地に、並べて見るところが隠されていないこと。

      2つを合流させたときに出る穴。「写真の上」の地は帯いっぱいに敷く
      canvas で、中身より後ろ（z-index 0）に置いてある。後ろに回すには
      中身の側に z-index 1 が要るが、それは合流前にあった要素
      （見出しと大きさの列）にしか書かれていない。

      あとから足した「並べてみる」は指定を持たないので、地の canvas が
      そのまま上に乗る —— 開いているのに何も見えない、という壊れかたをする。
      しかも暗い地では地が真っ黒なので、畳んでいるのと区別がつかない。

      重なりは目で見ても分からないので、その点に本当に何があるかを聞く。
    */
    // elementFromPoint は画面上の座標で聞くので、画面の外にあると答えが返らない
    await page.locator('.feed__icon--me').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const onTop = await page.evaluate(() => {
      const icon = document.querySelector('.feed__icon--me');
      if (!icon) return 'アイコンが無い';
      const b = icon.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (!hit) return '取れない';
      return hit.classList.contains('scenes__bg') ? '地に隠れている' : 'ok';
    });
    check('写真の上でも、並べて見るところが隠れない', onTop === 'ok', onTop);

    await swap.click();
    await page.waitForTimeout(400);
    check('もう一度押すと明るい地に戻る', (await strip.getAttribute('data-bg')) === 'light');

    // 動かしたら、小さいほうも一緒に変わること（1フレーム遅れて古い絵が残らないか）
    /*
      はじめ「不透明な画素の割合」で見ていたが、写真が円を埋めきるので
      どう動かしても 100% のままで、何も測れていなかった。
      絵の指紋（位置で重みを変えた合計）に替えて、中身の変化そのものを見る。
    */
    const sigBefore = (await shot())[2].sig;
    await setSlider(page, 'の大きさ', 220);
    await page.waitForTimeout(700);
    const sigAfter = (await shot())[2].sig;
    check(
      '本体を動かすと、小さいほうも一緒に変わる',
      sigAfter !== sigBefore,
      `${sigBefore} → ${sigAfter}`,
    );

    await page.close();
  }

  console.log('\n■ 書き出し');
  {
    const { page } = await openFrame(browser, 'neon.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1200);
    const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする|ほぞん・シェアする/ }).click();
    const d = await dl;
    check('PNG が保存できる', !!d, d ? d.suggestedFilename() : '');
    await page.close();
  }

  /*
    つまみを触りながら、結果が見えること。

    「どこを切りぬくか」を足して分かったことがある。つまみは画面の下のほうに
    あるので、動かす → 見に上へ戻る → また下へ降りる、という往復が起きる。
    顔が丸に入ったかは一目で分かるのに、その一目のたびにスクロールしていた。

    つまみの置き場所を変えても、直るのは1つだけ。大きさもかたむきも同じ往復を
    している。だからプレビューのほうを画面に貼り付けた。

    見張るのは見た目ではなく、**同時に見えるかどうか**。
    プレビューが全部出ていて、なおかつつまみ一式が台の下に収まる位置が
    存在すること。画面の短い端末ほど厳しいので、そちらでも見る。
  */
  console.log('\n■ 見ながら調整できること');
  {
    for (const [name, w, h] of [
      ['ふつうの端末', 390, 844],
      ['短い端末', 390, 667],
    ]) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-tall.png'));
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(250);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1400);
      await page.getByRole('button', { name: 'まる', exact: true }).click();
      await page.waitForTimeout(500);

      /* 台の下へ来るまで寄せる。人が指で合わせるのと同じこと */
      const fit = await page.evaluate(() => {
        const el = [...document.querySelectorAll('input[type=range]')].pop();
        const field = el.closest('.field');
        field.scrollIntoView({ block: 'center' });
        const dock = document.querySelector('.stage-dock');
        let d = dock.getBoundingClientRect();
        let r = field.getBoundingClientRect();
        if (r.top < d.bottom + 10) scrollBy(0, r.top - d.bottom - 10);
        d = dock.getBoundingClientRect();
        r = field.getBoundingClientRect();
        const s = document.querySelector('.stage').getBoundingClientRect();
        /*
          下の床は、画面の下ではなく**貼り付いた保存の帯の上**。

          帯は画面に貼り付いているので、その裏に入ったつまみは
          画面の中にあっても触れない。画面の下を床にして数えると、
          **帯の裏に隠れたつまみを「収まっている」と読んでしまう。**
          貼り付いていないとき（広い画面）は、今までどおり画面の下。
        */
        const bar = document.querySelector('.savebar');
        const floor =
          bar && getComputedStyle(bar).position === 'fixed'
            ? bar.getBoundingClientRect().top
            : innerHeight;
        return {
          knob: r.top >= d.bottom - 1 && r.bottom <= floor + 1,
          preview: s.top >= -1 && s.bottom <= floor + 1,
          spare: Math.round(floor - d.bottom - r.height),
        };
      });

      check(`${name}：つまみ一式が、台の下に収まる`, fit.knob, `あまり ${fit.spare}px`);
      check(`${name}：そのときプレビューも全部見えている`, fit.preview);
      await page.close();
    }
  }

  /*
    ■ 保存ボタンを、下に貼り付ける

    ── なぜ ──

    携帯でこの画面は 2861px あって、保存ボタンは下から 1/3 のところに
    立っていた。触って、見て、いいなと思ったところで、下まで送らないと
    保存できない。**ゴールが画面の外にある**という作りだった。

    ── 最初 sticky で書いて、逆だった ──

    position: sticky; bottom: 0 は「本来の場所を**通り過ぎたあと**、下に
    留まる」もので、通り過ぎるまでは出てこない。いちばん触っている
    上 2/3 のあいだ、ずっと居ない。直したかったのはそこだった。
    実測しなければ「貼り付けた」と言って終わっていた。

    ── 何を見張るか ──

    1. 開いた瞬間から、画面の中にいること。送らなくても押せること。
       「画面の中にいる」だけでは足りない。**帯の上に何かが被っていても
       座標は画面の中**なので、その点を押したとき本当にボタンが
       受け取るかまで見る。
    2. どこまで送っても、居つづけること。
    3. 居つづけるかわりに、**ページの最後を隠さないこと**。
       いちばん下には「このツールを人に知らせる」が居る。
       貼り付けたせいで届かないものを作ったら、直した意味が無い。
    4. 増えていないこと。強調色のボタンは画面に1つだけ。
       下に足すのではなく、いまあるボタンを動かしている。
    5. 広い画面では貼り付けないこと。2列にすると画面が短くなるので
       （2678→1967px）貼り付ける理由が無い。場所を取るだけになる。
  */
  console.log('\n■ 保存ボタンを、下に貼り付ける');
  {
    const measure = (page) =>
      page.evaluate(() => {
        const bar = document.querySelector('.savebar');
        if (!bar) return null;
        const btn = bar.querySelector('.btn');
        const b = btn.getBoundingClientRect();
        const barTop = bar.getBoundingClientRect().top;
        /*
          その点を押したら、ほんとうにボタンが受け取るか。
          座標が画面の中にあることと、押せることは別。
        */
        const hit = document.elementFromPoint(
          Math.round(b.left + b.width / 2),
          Math.round(b.top + b.height / 2),
        );
        const stage = document.querySelector('.stage')?.getBoundingClientRect();
        const last = document.querySelector('.app > :last-child')?.getBoundingClientRect();
        return {
          pos: getComputedStyle(bar).position,
          onScreen: b.top >= 0 && b.bottom <= innerHeight + 1,
          tappable: !!hit && (hit === btn || btn.contains(hit)),
          barTop: Math.round(barTop),
          // 貼り付いた帯が、プレビューに被っていないか
          clearsStage: !stage || stage.bottom <= barTop + 1,
          lastBottom: last ? Math.round(last.bottom) : null,
          /*
            前の画面は display:none で残っているので、見えているものだけ数える。
          */
          primaries: [...document.querySelectorAll('.btn--primary, .note--warn')]
            .filter((e) => !!e.offsetParent)
            .map((e) => e.textContent.trim().slice(0, 14)),
          vh: innerHeight,
        };
      });

    const openStep3 = async (w, h) => {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-tall.png'));
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(250);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1500);
      return page;
    };

    for (const [name, w, h] of [
      ['ふつうの端末', 390, 844],
      ['短い端末', 390, 667],
    ]) {
      const page = await openStep3(w, h);

      const top = await measure(page);
      check(
        `${name}：開いた瞬間から、保存ボタンが画面の中にいる`,
        !!top && top.pos === 'fixed' && top.onScreen,
        top ? `ボタンの上 ${top.barTop}px / 画面 ${top.vh}px（${top.pos}）` : '帯が無い',
      );
      check(
        `${name}：そこを押したら、ほんとうに保存ボタンが受け取る`,
        !!top && top.tappable,
        top ? `受け取った ${top.tappable}` : '帯が無い',
      );
      check(
        `${name}：貼り付けた帯が、プレビューに被っていない`,
        !!top && top.clearsStage,
        top ? `帯の上 ${top.barTop}px` : '帯が無い',
      );
      /*
        下に足したのではなく、いまあるボタンを動かしている。
        足すと、同じことをする強調色のボタンが画面に2つ出る。
      */
      check(
        `${name}：強調色のボタンは、増えていない`,
        !!top && top.primaries.length === 1,
        top ? `${top.primaries.length} 個：${top.primaries.join(' / ')}` : '帯が無い',
      );

      await page.evaluate(() => scrollTo(0, 800));
      await page.waitForTimeout(200);
      const mid = await measure(page);
      check(
        `${name}：送っても、保存ボタンは居つづける`,
        !!mid && mid.onScreen && mid.tappable,
        mid ? `ボタンの上 ${mid.barTop}px` : '帯が無い',
      );

      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(250);
      const end = await measure(page);
      check(
        `${name}：いちばん下まで送っても、保存ボタンは居つづける`,
        !!end && end.onScreen && end.tappable,
        end ? `ボタンの上 ${end.barTop}px` : '帯が無い',
      );
      /*
        居つづけるかわりに、ページの最後を隠してはいけない。
        いちばん下には「このツールを人に知らせる」が居る。
      */
      check(
        `${name}：いちばん下まで送れば、ページの最後も帯の上に出る`,
        !!end && end.lastBottom !== null && end.lastBottom <= end.barTop + 1,
        end ? `ページの最後 ${end.lastBottom}px / 帯の上 ${end.barTop}px` : '帯が無い',
      );
      await page.close();
    }

    /* 広い画面では貼り付けない */
    const wide = await openStep3(1280, 860);
    const w = await measure(wide);
    check(
      '広い画面では、貼り付けない',
      !!w && w.pos === 'static',
      w ? `position: ${w.pos}` : '帯が無い',
    );
    await wide.close();
  }

  /*
    広い画面では、プレビューの横につまみを置く。

    ── 直したのは「パソコンのほうが手ぜまだった」こと ──

    プレビューは画面に貼り付いていて、幅は本文の列いっぱいまで大きくなる。
    ところがノートパソコンの画面は、携帯より**縦が短い**。実測：

      1440×830  貼り付いた台の下に残る高さ 342px  横の余り 962px
       390×844  貼り付いた台の下に残る高さ 442px  横の余り  66px

    つまみを動かす場所が、パソコンでは携帯より 100px せまい。
    そして横には 962px 空いている。縮めるのではなく、空いた横を使う。

    ── 何を見張るか ──

    「2列になっているか」だけでは足りない。2列にしたせいで
    **プレビューが途中で消える**という壊れかたがあって、実際に踏んだ。
    台が貼り付いて動ける範囲は親の箱の高さで決まるので、左だけを
    囲うと、つまみの途中でプレビューが画面の上へ出ていってしまう。

    だから「横に並ぶ」「つまみに高さが使える」「下まで送っても
    プレビューが消えない」の3つを見る。あわせて、**せまい画面に
    漏れていないこと**も見る。携帯の見え方は1画素も変えていない。
  */
  console.log('\n■ 広い画面では、横に並べる');
  {
    const openStudio = async (w, h) => {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
      await page.goto(BASE, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await page.waitForTimeout(500);
      await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
      await page.waitForTimeout(250);
      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);
      await page.getByRole('button', { name: /これでOK/ }).click();
      await page.waitForTimeout(1500);
      return page;
    };

    /*
      つまみの列の頭を、ヘッダーのすぐ下まで持ってくる。
      人が「つまみを触りはじめる」ところと同じ画面を作ってから測る。
    */
    const look = (page) =>
      page.evaluate(() => {
        const stage = document.querySelector('.card--studio .stage');
        const dock = stage.closest('.stage-dock');
        const stack = document.querySelector('.card--studio .stack');
        scrollTo(0, Math.max(0, stack.getBoundingClientRect().top + scrollY - 62));
        const d = dock.getBoundingClientRect();
        const s = stack.getBoundingClientRect();
        // 横に並んでいるか（つまみの左端が、台の右端より右にある）
        const side = s.left >= d.right - 1;
        /*
          つまみに使える高さ。横に並んでいれば台に邪魔されない。

          縦に並んでいるときは「ヘッダーの下に台が貼り付いている」状態で測る。
          そのときの台の現在位置（d.bottom）を使うと、貼り付きが壊れて
          台が画面の外へ出ているときに**高さが足りているように見えてしまう**。
          実際その見まちがいをした。だから高さのほうから計算する。
        */
        const top = side ? 62 : 62 + d.height;
        return {
          side,
          room: Math.round(innerHeight - top),
          // いちどに全部見えているつまみの数
          rows: [...stack.children].filter((e) => {
            const r = e.getBoundingClientRect();
            return r.height > 0 && r.top >= top && r.bottom <= innerHeight;
          }).length,
          wide: document.documentElement.scrollWidth > innerWidth + 1,
        };
      });

    /* つまみの列のいちばん下まで送ったとき、プレビューがまだ見えているか */
    const tail = (page) =>
      page.evaluate(() => {
        const stage = document.querySelector('.card--studio .stage');
        const stack = document.querySelector('.card--studio .stack');
        const b = stack.getBoundingClientRect();
        scrollTo(0, Math.max(0, b.bottom + scrollY - innerHeight));
        const r = stage.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight };
      });

    {
      const page = await openStudio(1280, 900);
      const m = await look(page);
      check(
        'パソコンでは、プレビューの横につまみが並ぶ',
        m.side,
        m.side ? '横ならび' : '縦のまま',
      );
      /*
        せまい画面で残るのは 442px。横に並べたぶん、それより広くなっていないと
        直した意味が無い。600px は「つまみ4本ぶん」の目安。
      */
      check(
        'つまみに使える高さが、画面ぶんある',
        m.room >= 600 && m.rows >= 4,
        `高さ ${m.room}px / いちどに見えるつまみ ${m.rows} 個`,
      );
      const t = await tail(page);
      check(
        'つまみの下まで送っても、プレビューが消えない',
        t.top >= -1 && t.bottom <= t.vh + 1,
        `プレビュー ${t.top}〜${t.bottom}px / 画面 ${t.vh}px`,
      );
      await page.close();
    }

    /* 広げたせいで、横にはみ出していないか */
    for (const [w, h] of [
      [1000, 800],
      [1280, 900],
      [1920, 1080],
    ]) {
      const page = await openStudio(w, h);
      const m = await look(page);
      check(`${w}px で横スクロールが出ない`, !m.wide);
      await page.close();
    }

    /*
      携帯には1画素も漏らさない。

      縦に並んだままであること。そして、つまみの下まで送っても
      プレビューが付いて来ること（左を箱で囲んだとき、ここが壊れた）。
    */
    {
      const page = await openStudio(390, 844);
      const m = await look(page);
      check('せまい画面では、いままでどおり縦に並ぶ', !m.side, m.side ? '横ならび' : '縦ならび');
      const t = await tail(page);
      check(
        'せまい画面でも、下まで送るとプレビューが付いて来る',
        t.top >= -1 && t.bottom <= t.vh + 1,
        `プレビュー ${t.top}〜${t.bottom}px / 画面 ${t.vh}px`,
      );
      await page.close();
    }
  }

  /*
    携帯で、いま何をしているかが見えること。

    ── 直したのは、画面を撮って並べて分かった2つ ──

    (1) つまみの名前と数字が、引いているうちに画面の外へ出ていく。
        プレビューは上に貼り付いているので、送ったさきに残るのは**レールだけ**。
        何を動かしているのかも、いくつなのかも分からないまま引くことになる。
        → 引いているあいだ、絵の中の札に「かたむき 48°」と出す。
          札は貼り付いた絵の中にいるので、どこまで送っても見えている。

    (2) 名前を置くとき、その名前が札で隠れる。
        札は絵の下に出る。名前の置きはじめも絵の下（穴のすぐ下）。
        携帯の絵は 324px しかないので、ちょうど重なっていた。
        → 名前を動かしているあいだだけ、札を上へ移す。

    どちらも「携帯だと見えない」たぐいなので、**携帯の幅で**見る。
  */
  console.log('\n■ 携帯で、いま何をしているかが見えること');
  {
    const page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.route('**cdn.jsdelivr.net/**', (r) => r.abort());
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page
      .getByRole('button', { name: 'はじめる' })
      .click()
      .catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(250);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1500);

    const pill = () =>
      page.evaluate(() => {
        const h = document.querySelector('.card--studio .stage__hint, .card--studio .stage__coach');
        return h ? h.textContent.trim() : null;
      });

    /*
      レールを**台の下**へ送ってから押す。

      台は貼り付いていて不透明なので、裏に入ったレールを押しても
      押したことになるのは台のほう。そこを間違えると、
      札が出ないのを「出ない」と読んでしまう（実際そう読んだ）。
    */
    await page.evaluate(() => {
      const rail = document.querySelector('.card--studio .stack input[type=range]');
      const dock = document.querySelector('.card--studio .stage').closest('.stage-dock');
      scrollBy(0, rail.getBoundingClientRect().top - (dock.getBoundingClientRect().bottom + 60));
    });
    await page.waitForTimeout(350);
    const rail = page.locator('.card--studio .stack input[type=range]').first();
    const r = await rail.boundingBox();
    await page.mouse.move(r.x + r.width * 0.5, r.y + r.height / 2);
    await page.mouse.down();
    await page.mouse.move(r.x + r.width * 0.64, r.y + r.height / 2, { steps: 6 });
    await page.waitForTimeout(300);
    const held = await pill();
    check(
      'つまみを引いているあいだ、何をいくつにしているかが絵に出る',
      /写真の大きさ\s*\d+%/.test(held ?? ''),
      `札「${held}」`,
    );
    await page.mouse.up();
    await page.waitForTimeout(300);
    const let_go = await pill();
    check(
      '離したら、札はもとの案内にもどる',
      !/写真の大きさ/.test(let_go ?? ''),
      `札「${let_go}」`,
    );

    /*
      名前と札が重ならないこと。

      「上に出す」だけを見ても足りない。名前のほうが上に行けば同じこと。
      両方の場所を測って、**重なっていない**ことを見る。
    */
    await page.evaluate(() => scrollTo(0, 0));
    await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
    await page.waitForTimeout(300);
    await page.getByLabel('見本の名前').fill('なまえ');
    await page.waitForTimeout(2200);
    await page
      .getByRole('group', { name: '字の色' })
      .getByRole('button', { name: '金', exact: true })
      .click();
    await page.waitForTimeout(500);
    const lap = await page.evaluate(() => {
      const stage = document.querySelector('.card--studio .stage');
      const c = stage.querySelector('canvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let top = 1e9;
      let bottom = -1;
      let n = 0;
      for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4;
          if (d[i] > 190 && d[i + 1] > 150 && d[i + 1] < 230 && d[i + 2] < 150 && d[i + 3] > 200) {
            n++;
            if (y < top) top = y;
            if (y > bottom) bottom = y;
          }
        }
      }
      const s = stage.getBoundingClientRect();
      const h = document.querySelector('.card--studio .stage__hint, .card--studio .stage__coach');
      const p = h.getBoundingClientRect();
      // 札の場所を、canvas の画素にそろえる
      const k = c.height / s.height;
      return {
        n,
        name: [Math.round(top), Math.round(bottom)],
        pill: [Math.round((p.top - s.top) * k), Math.round((p.bottom - s.top) * k)],
      };
    });
    const clear = lap.n > 50 && (lap.pill[1] < lap.name[0] || lap.pill[0] > lap.name[1]);
    check(
      '名前を置いているあいだ、札が名前にかぶらない',
      clear,
      `名前 ${lap.name[0]}〜${lap.name[1]} / 札 ${lap.pill[0]}〜${lap.pill[1]}（金の画素 ${lap.n}）`,
    );
    await page.close();
  }

  /*
    どこを切りぬくか。

    ── 直したのは「選べなかった」こと ──

    切りぬきは短いほうの辺にそろえるので、縦長の写真ではまん中の帯が残る。
    全身の写真なら、残るのは胴体で顔は落ちる。そこまでは仕様として正しい。

    問題は直す方法が無かったこと。窓は写真の中心に固定されていて、写真と
    一緒に動いていた。指で動かしても窓の中身は1画素も変わらず、動くのは
    切りぬかれた円のほう。フレームの穴からはみ出て、穴にすきまの色が出るだけ。
    顔を丸に入れる手段が1つも無かった。

    ── 何を見張るか ──

    色の帯を4本置いた縦長の写真を使う。窓の中の色を読めば、
    写真のどこが残っているかが機械的に分かる。「動かせること」だけでなく、
    **端まで動かしても写真の外が入らないこと**まで見る。
    そこが崩れると、丸の中に空白が出る。
  */
  console.log('\n■ どこを切りぬくか');
  {
    const { page } = await openFrame(browser, 'neon.png', 'photo-tall.png');
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1500);

    const labels = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.field__label')].map((e) => e.textContent),
      );

    check(
      '切りぬかないうちは、つまみを出さない',
      !(await labels()).some((l) => l.includes('どこを切りぬくか')),
    );

    await page.getByRole('button', { name: 'まる', exact: true }).click();
    await page.waitForTimeout(600);

    const after = await labels();
    check(
      'まるにすると、たてのつまみが出る',
      after.some((l) => l.includes('どこを切りぬくか（たて）')),
    );
    /*
      動かせるのは、長いほうの辺が余っている向きだけ。
      縦長の写真で よこ のつまみを出すと、動かしても何も起きない目盛りになる。
      動かないものを置くと、壊れていると思われる。
    */
    check(
      '縦長の写真では、よこのつまみは出さない',
      !after.some((l) => l.includes('どこを切りぬくか（よこ）')),
    );

    /* 丸の中を広めに読んで、出ている色を数える */
    const inside = () =>
      page.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const g = c.getContext('2d');
        const r = Math.round(Math.min(c.width, c.height) * 0.18);
        const cx = Math.round(c.width / 2);
        const cy = Math.round(c.height / 2);
        const d = g.getImageData(cx - r, cy - r, r * 2, r * 2).data;
        const seen = new Set();
        let clear = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 8) clear++;
          else seen.add(`${d[i] >> 4},${d[i + 1] >> 4},${d[i + 2] >> 4}`);
        }
        return { colors: [...seen].sort().join(' '), clear };
      });

    const range = page.locator('input[type=range]').last();
    const middle = await inside();

    await range.fill('-100');
    await page.waitForTimeout(600);
    const top = await inside();

    await range.fill('100');
    await page.waitForTimeout(600);
    const bottom = await inside();

    check('つまみを動かすと、窓の中身が変わる', middle.colors !== top.colors);
    check(
      '上の端と下の端で、別のところが残る',
      top.colors !== bottom.colors,
      `${top.colors} ／ ${bottom.colors}`,
    );

    /*
      端まで動かしても、写真の外が入らないこと。

      つまみの ±1 は「窓が写真の端に着いたところ」に合わせてある。
      ここを画素数で持つと、写真の大きさによっては行きすぎて、
      丸の中に空白（とうめい）が出る。比で持っているのはそのため。
    */
    check(
      '端まで動かしても、丸の中に空白が出ない',
      top.clear === 0 && bottom.clear === 0,
      `上 ${top.clear} 画素 ／ 下 ${bottom.clear} 画素`,
    );

    /* そのままに戻したら、つまみごと引っ込む */
    await page.getByRole('button', { name: 'そのまま', exact: true }).click();
    await page.waitForTimeout(500);
    check(
      'そのままに戻すと、つまみも引っ込む',
      !(await labels()).some((l) => l.includes('どこを切りぬくか')),
    );

    /*
      指でも合わせられること。

      つまみだけだと、動かす → 上へ見に行く → また下へ、という往復が起きる。
      プレビューを貼り付けてそこは楽になったが、**プレビューの上で直接
      合わせられる**のがいちばん短い。このアプリは「指1本で動かす」を
      いちばん先に覚えてもらう作りなので、そこに乗せる。

      見張るのは2つ。窓の中身が変わること、そして**写真そのものは動かないこと**。
      後者を外すと、切りぬきを合わせたつもりで構図までずれる。
    */
    await page.getByRole('button', { name: 'まる', exact: true }).click();
    await page.waitForTimeout(500);
    check(
      'かたちを選ぶと「切りぬく場所」が出る',
      (await page.getByRole('button', { name: '切りぬく場所', exact: true }).count()) === 1,
    );

    await page.getByRole('button', { name: '切りぬく場所', exact: true }).click();
    await page.waitForTimeout(300);

    /*
      1点だけ読むと、判定できないことがある。
      直前の検証が窓を下端に置いたままなので、そこから少し動かしても
      同じ帯の中に留まり、色が変わらない（実際それで一度、
      動いているのに落ちる検証を書いた）。

      いったんまん中に戻してから動かし、丸の中の色ぜんぶで見くらべる。
    */
    const readRange = () =>
      page.evaluate(() => {
        const el = [...document.querySelectorAll('input[type=range]')].pop();
        return el ? Number(el.value) : null;
      });

    await page.locator('input[type=range]').last().fill('0');
    await page.waitForTimeout(500);
    const beforeDrag = (await inside()).colors;
    const posBefore = await readRange();

    const stage = page.locator('.stage');
    await stage.scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const box = await stage.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    for (let k = 1; k <= 8; k++) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + k * 12);
      await page.waitForTimeout(20);
    }
    await page.mouse.up();
    await page.waitForTimeout(600);

    const afterDrag = (await inside()).colors;
    const posAfter = await readRange();

    check(
      '指で動かすと、窓の中身が変わる',
      beforeDrag !== afterDrag,
      `${beforeDrag} → ${afterDrag}`,
    );
    check(
      'つまみも一緒に動く（同じものを指している）',
      posBefore !== null && posAfter !== null && posBefore !== posAfter,
      `${posBefore} → ${posAfter}`,
    );

    /*
      写真そのものは動かないこと。
      ここが崩れると、切りぬきを合わせたつもりで構図までずれる。
    */
    await page.getByRole('button', { name: '写真', exact: true }).click();
    await page.waitForTimeout(300);
    const photoPos = await sliderText(page, '写真の大きさ');
    check('切りぬきを動かしても、写真の大きさは変わらない', photoPos === '100%', String(photoPos));

    /* かたちを戻したら、指の相手も写真に戻る */
    await page.getByRole('button', { name: 'そのまま', exact: true }).click();
    await page.waitForTimeout(400);
    check(
      'そのままに戻すと、「切りぬく場所」も消える',
      (await page.getByRole('button', { name: '切りぬく場所', exact: true }).count()) === 0,
    );

    await page.close();
  }

  /*
    お金に触れる要素が、画面のどこにも無いこと。

    ── いまの状態 ──

    2026-08 の Stripe の審査を通したあと、決済まわりを丸ごと外した。
    金額の選択も、決済への導線も、決済の順路も、応援ページもお礼ページも無い。
    残っているのは「つくる」と「知らせる」の2つだけ。

    ── なぜ画面から数えるのか ──

    以前ここで一度しくじっている。文言を消してまわったのに、ページの
    いちばん上に「支援をえらぶ → 決済する → 完了」という帯が残っていた。
    公開後のスクリーンショットで見つかった。

    検証も画面を見ていたのに捕まらなかったのは、**「何が出ていないか」を
    一度も数えていなかった**から。出ているものばかり数えていた。
    だからここは、出ていてはいけないものを名指しで数える。
  */
  /*
    前に作ったフレームを、この端末に覚えておく。

    見るところは3つ。

    1. 押されるまで IndexedDB を開かないこと。
       「有るか無いか」だけなら localStorage の札で足りる。そこを間違えると、
       まだ使うと決めていない人の1枚目の表示に、非同期の往復が1回乗る。
       これは画面を見ても分からないので、indexedDB.open を数える。

    2. 閉じて開き直しても残っていること。
       browser.newPage() は毎回まっさらなので、入れ物（context）を共有する。

    3. 切ったら本当に消えること。
       札だけ下ろして中身が残る、という壊れかたを見つけたい。
       札が下りていれば入口は出ないので、画面からは気づけない。
  */
  /*
    もらったフレームを「覚えておく」と、置きかたまで残るか。

    ここは**静かに壊れる**場所だった。覚えるときに絵から作り直していたので、
    置きかたを書いてあるところ（tEXt）が落ちていた。画面は何も変わらないのに、
    次に呼び出した人だけ、そろわなくなる。

    もらったものは、もらったまま置く。
  */
  /*
    リンクで配る。

    ファイルで配る道はもうあるが、もらう側の手数が多い。
      ファイル : 長押しで保存 → アプリを開く → 写真 → 「フレームをえらぶ」
                 → さっき保存したものを探す → 調整 → 保存
      リンク   : リンクを押す → 写真をえらぶ → 保存

    配る相手の年齢も慣れもばらばらなら、この差は大きい。

    置き場所は本物を使わない。**同じ約束ごとで動く小さな入れ物**を立てて、
    そこへ置かせる。見たいのは「置いて、取って、フレームが入った状態で開くか」で、
    向こう側が Cloudflare かどうかは関係が無い。
  */
  let LINK_BASE_SHARED = '';
  let linkServerShared = null;
  let storeShared = null;
  console.log('\n■ リンクで配る');
  {
    const STORE_PORT = 4199;
    const kept = new Map();
    let putCount = 0;
    const store = createServer(async (req, res) => {
      const head = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      if (req.method === 'OPTIONS') return res.writeHead(204, head).end();
      if (req.method === 'POST' && req.url === '/f') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);
        // 本物と同じで、PNG でなければ受けない
        const png = [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => body[i] === b);
        if (!png) return res.writeHead(415, head).end('{}');
        const id = 'test' + ++putCount;
        kept.set(id, body);
        res.writeHead(201, { ...head, 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id }));
      }
      const m = /^\/f\/([A-Za-z0-9_-]+)$/.exec(req.url ?? '');
      if (req.method === 'GET' && m) {
        const body = kept.get(m[1]);
        if (!body) return res.writeHead(404, head).end('{}');
        return res.writeHead(200, { ...head, 'content-type': 'image/png' }).end(body);
      }
      res.writeHead(404, head).end('{}');
    });
    await new Promise((ok) => store.listen(STORE_PORT, ok));

    console.log('  （リンクの送り先を入れたビルドを作っています…）');
    check(
      'リンクの送り先を入れたビルドが作れる',
      spawnSync('npm', ['run', 'build:link'], { cwd: root, stdio: 'ignore', env: { ...process.env } })
        .status === 0,
    );
    const linkServer = serve('dist-link', PORT + 5);
    const LINK_BASE = `http://localhost:${PORT + 5}/`;
    LINK_BASE_SHARED = LINK_BASE;
    linkServerShared = linkServer;
    await new Promise((r) => setTimeout(r, 900));

    // --- 配る人：リンクを作る ---
    let page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(LINK_BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    const makeBtn = () => page.getByRole('button', { name: /^リンクを作る$/ });
    check('そろえる前は、リンクを作る口を出さない', (await makeBtn().count()) === 0);

    /*
      フレームの大きさを、配る前に変えておく。

      ここが捨てられていた。受け取る側で毎回 contain に戻していたので、
      **配った人が決めた大きさと位置が消えていた**。横長のフレームだと、
      受け取った人の画面では細い帯になって出る。
    */
    await page.getByRole('button', { name: /フレームをうごかす/ }).click();
    await page.waitForTimeout(200);
    await page.getByRole('button', { name: /^大きくする$/ }).click();
    await page.getByRole('button', { name: /^大きくする$/ }).click();
    await page.waitForTimeout(400);
    const frameSize = await sliderText(page, 'フレームの大きさ');
    check('配る前に、フレームの大きさを変えられる', frameSize !== '100%', String(frameSize));

    await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
    await page.waitForTimeout(250);
    await page.getByLabel('フレームの名前').fill('よるの枠');
    await page.waitForTimeout(200);
    check('そろえると、リンクを作る口が出る', (await makeBtn().count()) === 1);
    check(
      '何が送られるかを、押す前に書いてある',
      (await page.getByText(/このフレームだけがインターネットに送られます/).count()) === 1 &&
        (await page.getByText(/あなたの写真は送られません/).count()) === 1,
    );
    check('押すまでは、1枚も置きにいかない', putCount === 0);
    check(
      '上げてよいものの決まりが、押す直前に書いてある',
      (await page.getByText(/他の人の絵やキャラクターを、許可なく配らないでください/).count()) === 1,
    );
    check(
      '連絡の口が、押す直前にある',
      (await page.getByRole('link', { name: '相談・連絡はこちら' }).getAttribute('href')) ===
        'https://kazuworks.net/contact',
    );

    await makeBtn().click();
    await waitFor(() => putCount > 0, 15000);
    const link = await page.getByLabel('配るリンク').inputValue();
    check('リンクができる', /#\/f\/[A-Za-z0-9_-]{4,40}$/.test(link), link);

    // 仕上がりを控えておく（もらった人と突き合わせる）
    let dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする/ }).click();
    let got = await dl;
    const dir = mkdtempSync(join(tmpdir(), 'aeframe-link-'));
    const mine = join(dir, 'maker.png');
    await got.saveAs(mine);
    await page.close();

    // --- もらう人：リンクを押すだけ ---
    page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    const hash = link.slice(link.indexOf('#'));
    await page.goto(LINK_BASE + hash, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.waitForTimeout(2000);

    check(
      'リンクを開くと、フレームが用意できている',
      (await page.getByText(/「よるの枠」が用意できました/).count()) === 1,
    );
    check(
      'やることは写真をえらぶことだけ、と言っている',
      (await page.getByText(/あとは/).count()) >= 1 &&
        (await page.getByText(/背景をけす手間はありません/).count()) === 1,
    );

    // 写真をえらぶ → そのまま位置あわせへ
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(900);
    await page.getByRole('button', { name: /つぎへ：位置をあわせる/ }).click();
    await page.waitForTimeout(1500);
    check(
      '背景けしを通らずに位置あわせへ着く',
      (await page.getByRole('heading', { name: /位置をあわせる/ }).count()) >= 1,
    );
    check(
      '配った人が決めた見た目が効いている',
      (await page.getByText(/見え方は配った人が決めています/).count()) === 1,
    );

    /*
      リンクで来た人の画面から、よそごとを消す。

      この人は配る側ではない。やりたいのは自分のアイコンを作ることだけで、
      渡す道具も、フレームを選び直す道も、押すと迷うだけのものになる
      （フレームはリンクの向こうにあって、選び直しようがない）。
    */
    check(
      '渡す道具は出さない',
      (await page.getByText('フレームを人にわたす').count()) === 0 &&
        (await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).count()) === 0,
    );
    check(
      'フレームを選び直す道は出さない（リンクの向こうにあるので選べない）',
      (await page.getByRole('button', { name: /さいしょから/ }).count()) === 0 &&
        (await page.getByRole('button', { name: /背景けしにもどる/ }).count()) === 0,
    );
    check(
      '覚えておくも出さない（リンク自体が覚えている）',
      (await page.getByRole('button', { name: /この端末に覚えておく/ }).count()) === 0,
    );
    /*
      写真のかたちは、**出す**。

      ここには「フレームの見え方の一部だから出さない」と書いてあった。
      **間違い。** 切りぬかれるのは配った人のフレームではなく、
      もらった人自身の写真。他人が決めていいものではないし、
      消してしまうと、輪のフレームで写真の角がはみ出したまま直せない。

      消したままでよかったのは「フレームをうごかす」のほうだけ。
      あれは本当に配った人のもので、動かしても焼きこみで戻される。
    */
    check(
      '自分の写真のかたちは、もらった人が決められる',
      (await page.getByText('写真のかたち').count()) === 1,
    );
    check(
      '写真だけ変える道は残す',
      (await page.getByRole('button', { name: /写真だけ変える/ }).count()) === 1,
    );
    check(
      '自分でも作ってみたい人のための入口がある',
      (await page.getByRole('link', { name: /自分でもフレームを作ってみる/ }).count()) === 1,
    );
    check(
      'もらった人の画面に、知らせる口がある',
      (await page.getByRole('link', { name: 'このフレームについて知らせる' }).getAttribute('href')) ===
        'https://kazuworks.net/contact',
    );
    /*
      もらった人の画面でも、目を引くものは1つだけ。

      この画面には、ふつうの画面に無いものが2つ増えている
      （もらったことの案内と、知らせる口）。どちらも押しどころにしない。
      数えかたは、ふつうの画面のときと同じ物差しを使う（styles.css の決まり）。
    */
    const loud = await page.evaluate(() => {
      const c = [...document.querySelectorAll('.card')].find((x) => x.querySelector('.stage'));
      return c ? c.querySelectorAll('.btn--primary, .note--warn').length : -1;
    });
    check('もらった人の画面でも、目を引くものは1つだけ', loud === 1, `${loud} 個`);

    dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする/ }).click();
    got = await dl;
    const theirs = join(dir, 'taker.png');
    await got.saveAs(theirs);
    const same = Buffer.compare(readFileSync(mine), readFileSync(theirs)) === 0;
    check('配った人と、リンクで来た人の仕上がりが一致する', same, same ? '1バイト違わない' : 'ちがう');
    await page.close();

    // --- 期限切れ・知らないリンク ---
    page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(LINK_BASE + '#/f/nosuchframe', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.waitForTimeout(1500);
    check(
      '消えたリンクでも、行き止まりにしない',
      (await page.getByText(/期限が切れているか、取り消されています/).count()) === 1,
    );
    check(
      'そのまま、ふつうに作り始められる',
      (await page.getByText('写真をえらぶ').count()) >= 1,
    );
    await page.close();

    storeShared = store;
  }

  /*
    リンクの止めかた。

    リンクで配るのは、他人の絵を預かるということ。荒らされたときに
    「直す人を待つ」状態を作らない。送り先（FRAME_API）に URL でないものを
    入れれば、その場で機能ごと消える。

    ここで見たいのは **`usable` の守り**。URL でないものを通してしまうと、
    止めたつもりで止まっていない、といういちばん困る形になる。
  */
  /*
    配りたいだけの人。

    この人はアイコンを作らない。枠のフレームを1枚こしらえて、みんなに配る。
    それなのに、写真をえらばないと背景けしの画面へ進めず、位置あわせまで
    歩かないとリンクが作れなかった。**使わない写真を1枚えらばされていた。**

    フレームは背景をけした時点で出来あがる。**出来た場所で渡せること**を見る。
  */
  console.log('\n■ 写真をえらばずに、フレームだけ配る');
  {
    /*
      配る人の道のりを、大きさだけ変えて2回とおす。
      1回目だけ中身を確かめ、2回目は黙って通す。最後に
      「もらった人の絵が、ほんとうに違って見えるか」を見る。
    */
    const distribute = async (size, first) => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.goto(LINK_BASE_SHARED, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
      await page.waitForTimeout(400);

      const skip = page.getByRole('button', { name: /フレームを作って、みんなに配る/ });
      if (first) check('写真をえらばずに進む入口がある', (await skip.count()) === 1);

      if (first) {
        /*
          入口の置きかた。

          ── 前はこうだった ──

          「写真はあとで。フレームだけ作って配る」という**文字だけのボタン**を、
          写真をえらぶところの**上**に置いていた。初めて来た人には
          何のことか分からない、という声があった。本筋（写真をえらぶ）より
          先に出るので、読まされたうえで意味が取れない、という順番だった。

          見るのは2つ。**本筋のあとに来ること**と、**絵がついていること**。
          文言は言いかたが変わるたびに直すことになるので、見張らない。
        */
        const order = await page.evaluate(() => {
          const drop = document.querySelector('.drop');
          const role = document.querySelector('.role');
          if (!drop || !role) return null;
          return { dropBottom: drop.getBoundingClientRect().bottom, roleTop: role.getBoundingClientRect().top };
        });
        check(
          '配る入口は、写真をえらぶところより下にある',
          !!order && order.roleTop > order.dropBottom,
          order ? `写真 ${Math.round(order.dropBottom)}px → 配る ${Math.round(order.roleTop)}px` : '見つからない',
        );
        /*
          ここは「入口1つに絵が1枚」を見る。

          入口は増えた（配るほうと、もらった1枚を開くほう）。
          数を決め打ちにすると、増えるたびに検査のほうを直すことになり、
          **見張っていた中身が検査から抜け落ちる**。
          見たいのは「どの入口にも絵がある」ことなので、そう書く。
        */
        const marks = await page.evaluate(() => {
          const roles = [...document.querySelectorAll('.role')];
          return {
            roles: roles.length,
            withMark: roles.filter((r) => r.querySelectorAll('.role__mark svg').length === 1).length,
          };
        });
        check(
          '配る入口には、何が起きるかの絵がついている',
          marks.roles > 0 && marks.withMark === marks.roles,
          `入口 ${marks.roles} 個 / 絵のあるもの ${marks.withMark} 個`,
        );
      }

      await skip.click();
      await page.waitForTimeout(500);

      if (first)
        check(
          '写真なしでも、フレームをえらぶ画面に入れる',
          (await page.getByRole('heading', { name: /フレームの画像をえらぶ/ }).count()) === 1,
        );

      await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
      await page.waitForTimeout(4000);

      if (first) {
        check(
          '写真が無くても、背景けしはできる',
          (await page.getByRole('heading', { name: /フレームの背景をけす/ }).count()) === 1,
        );
        check(
          'その場で渡せる（そろえるスイッチがある）',
          (await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).count()) === 1,
        );

        /*
          「これでOK！アイコンに重ねる」を押したとき。

          ── 白紙の画面を出していた ──

          3つめの画面は**写真とフレームの両方が揃っているときだけ**描かれる。
          なのに、この押しどころは写真の有無を見ずに3つめへ送っていた。
          結果、**配りたいだけで来た人には、見出しも押すところも無い
          真っ白な画面**が出ていた。進んだのに何も無い、というのは
          行き止まりより悪い（壊れたと思われる）。

          見るのは「白紙でないこと」そのもの。文言ではなく、
          **押すところが画面にあるか**を数える。言いかたを変えても生き残る。
        */
        const done = page.getByRole('button', { name: /これでOK/ });
        await done.click();
        await page.waitForTimeout(1500);
        const after = await page.evaluate(() => ({
          cards: document.querySelectorAll('.card').length,
          buttons: [...document.querySelectorAll('.card button, .card input[type=file]')].length,
          text: (document.body.innerText || '').replace(/\s+/g, '').length,
        }));
        check(
          'アイコンに重ねると言われて進んだ先が、白紙にならない',
          after.cards >= 1 && after.buttons >= 1 && after.text > 150,
          `カード ${after.cards} / 押すところ ${after.buttons} / 字数 ${after.text}`,
        );
        check(
          '写真がまだ無い人は、写真をえらぶ画面へ送られる',
          (await page.getByRole('heading', { name: /アイコンにする写真をえらぶ/ }).count()) === 1,
        );
        check(
          'そこには、フレームがもう出来ていることが書いてある',
          (await page.getByText(/あとは/).count()) >= 1 &&
            (await page.getByText(/写真をえらぶだけ/).count()) >= 1,
        );

        /*
          配る道へ戻れるか。

          写真をえらぶ画面には、もう「フレームを作って、みんなに配る」は出ない
          （フレームはもう在るので、出すと意味が通らない）。
          戻る道は工程の丸の「2」。**けし直しにならずに**、
          渡す道具のあるところへ帰れることを見る。
        */
        await page.getByRole('button', { name: /背景をけす/ }).click();
        await page.waitForTimeout(800);
        check(
          '工程の丸から、渡す道具のところへ戻れる（けし直しにならない）',
          (await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).count()) === 1 &&
            (await page.getByRole('heading', { name: /フレームの背景をけす/ }).count()) === 1,
        );
      }

      await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
      await page.waitForTimeout(600);

      /*
        配る前に、フレームの大きさを決める。

        ここが無いと、背景けしの画面から配る人は「どのくらいの大きさで出るか」を
        決められない。配るだけの人ほどこの画面から配るのに、いちばん決めたい
        ところだけ決められない、という穴だった。
      */
      if (first)
        check(
          '配る前に、フレームの大きさを決められる',
          (await page.getByText('フレームの大きさ').count()) === 1,
        );

      const shot0 = first ? await page.locator('.handoff-preview canvas').screenshot() : null;
      await page.getByRole('slider').last().fill(String(size));
      await page.waitForTimeout(400);
      if (first) {
        const shot1 = await page.locator('.handoff-preview canvas').screenshot();
        check('大きさを変えると、手元の見本も変わる', Buffer.compare(shot0, shot1) !== 0);
      }

      await page.getByLabel('フレームの名前').fill('写真なしの枠');
      await page.waitForTimeout(200);

      const make = page.getByRole('button', { name: /^リンクを作る$/ });
      if (first) check('その場でリンクも作れる', (await make.count()) === 1);
      await make.click();
      await waitFor(async () => (await page.getByLabel('配るリンク').count()) > 0, 20000);
      const link = await page.getByLabel('配るリンク').inputValue();
      if (first) check('リンクができる', /#\/f\/[A-Za-z0-9_-]{4,40}$/.test(link), link);
      await page.close();
      return link;
    };

    /*
      もらった人の絵を、位置も大きさも込みで取り出す。
      canvas の画素そのものを 8×8 で拾うので、画面の高さが変わっても
      比べられる（写真で撮ると、行数の違いだけで差が出てしまう）。
    */
    const received = async (link, first) => {
      const taker = await browser.newPage({ viewport: PHONE });
      await taker.route('**huggingface.co/**', (r) => r.abort());
      await taker.goto(LINK_BASE_SHARED + link.slice(link.indexOf('#')), {
        waitUntil: 'networkidle',
      });
      await taker.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
      await taker.waitForTimeout(2000);
      if (first)
        check(
          '写真をえらばずに作ったフレームも、リンクで届く',
          (await taker.getByText(/「写真なしの枠」が用意できました/).count()) === 1,
        );

      await taker.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
      await taker.waitForTimeout(900);
      await taker.getByRole('button', { name: /つぎへ：位置をあわせる/ }).click();
      await taker.waitForTimeout(1500);
      const sig = await taker.evaluate(() => {
        const c = document.querySelector('.stage canvas');
        const d = c.getContext('2d');
        const out = [];
        for (let gy = 0; gy < 8; gy++)
          for (let gx = 0; gx < 8; gx++) {
            const p = d.getImageData(
              Math.round((c.width * (gx + 0.5)) / 8),
              Math.round((c.height * (gy + 0.5)) / 8),
              1,
              1,
            ).data;
            out.push(p[0], p[1], p[2], p[3]);
          }
        return out.join(',');
      });
      await taker.close();
      return sig;
    };

    const bigLink = await distribute(150, true);
    const smallLink = await distribute(100, false);
    const big = await received(bigLink, true);
    const small = await received(smallLink, false);

    /*
      ここが本題。配る人が決めた大きさが、もらった人の絵まで届いているか。
      届いていなければ、150% で配ろうが 100% で配ろうが、もらった人の
      画面はまったく同じものになる。同じになったら落とす。
    */
    check(
      '配る前に決めた大きさが、もらった人の絵に出ている',
      big !== small,
      big === small ? '150% と 100% で同じ絵になっている' : '150% と 100% で絵が変わる',
    );
  }

  /*
    ■ アイコンそのものを、リンクで配る

    ── なぜ別に見るのか ──

    「一枚で完成している絵を配る」と「リンクで配る」は、どちらも検査が
    あった。けれど**組み合わせた道**は1件も通っていなかった。
    一枚で完成している絵をファイルで配る検査と、ふつうのフレームを
    リンクで配る検査が、別々に在っただけだった。

    配る人がいちばんやりたいのは、たぶんこの組み合わせ。
    おそろいのアイコンを作って、**URLをひとつ投げる**。もらった人は
    押して、自分の名前を打って、保存する。写真は要らない。
    ファイルを長押しで保存してもらう必要も無い。

    ── 見るところ ──

    リンクを押した人の画面に、名前の欄**だけ**が開いていること。
    そして配った人と1バイト違わない絵になること（名前が同じなら）。
  */
  console.log('\n■ アイコンそのものを、リンクで配る');
  {
    /** もらった人の画面に、何が開いているか */
    const openThings = (page) =>
      page.evaluate(() => {
        const vis = (e) => !!e && !!e.offsetParent;
        const nodes = (sel) => [...document.querySelectorAll(sel)].filter(vis);
        const leaf = (s) =>
          nodes('*').some((e) => e.children.length === 0 && e.textContent.trim() === s);
        const btn = (re) => nodes('button').some((b) => re.test(b.textContent));
        return {
          cards: nodes('.card__num')
            .map((e) => e.textContent)
            .join(','),
          nameBox: nodes('input[aria-label="名前"]').length,
          typed: nodes('input[aria-label="名前"]')[0]?.value ?? null,
          title: nodes('.card--studio .card__title')[0]?.textContent ?? '',
          /* もらった人が触れてはいけないもの */
          写真の大きさ: leaf('写真の大きさ'),
          写真のかたち: leaf('写真のかたち'),
          置き場所: nodes('button').some((b) => b.textContent.trim() === '名前'),
          大きさ: leaf('名前の大きさ'),
          字体: leaf('字体'),
          したじき: leaf('名前のしたじき'),
          色: leaf('字の色'),
          欄を消す: btn(/名前の欄(はつけない|をつける)/),
          すきまの色: leaf('すきまの色'),
          まるく切りぬく: btn(/まるく切りぬく|しかくいまま保存する/),
          写真をえらぶ: nodes('input[type=file]').length > 0,
        };
      });

    const dir = mkdtempSync(join(tmpdir(), 'aeframe-wholelink-'));

    // --- 配る人：アイコンを仕上げて、名前の場所を決めて、リンクにする ---
    let page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(LINK_BASE_SHARED, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);

    /*
      置きかたを 100% から動かしておく。
      一枚で完成している絵には置きかたがもう焼けているので、もらった人の
      画面でもう一度かけると二重になる。100% のままだと、二重にかけても
      絵が変わらないので、その壊れかたが見つからない。
    */
    await page.getByRole('button', { name: /^フレーム(をうごかす)?$/ }).click();
    await page.waitForTimeout(200);
    await setSlider(page, 'フレームの大きさ', 80);
    await page.waitForTimeout(300);
    /* すきまをとうめいにして、写真も小さく。混ざりものが出てくるようにする */
    await page
      .getByRole('group', { name: 'すきまの色' })
      .getByRole('button', { name: 'とうめい', exact: true })
      .click();
    await page.waitForTimeout(250);
    await page.getByRole('button', { name: /^写真(をうごかす)?$/ }).click();
    await page.waitForTimeout(200);
    await setSlider(page, '写真の大きさ', 50);
    await page.waitForTimeout(300);

    // 名前の場所を決める（打つ字はもらった人が決める）
    await page.getByRole('button', { name: /名前の欄はつけない/ }).click();
    await page.waitForTimeout(250);
    await page.getByLabel('見本の名前').fill('なまえ');
    await page.waitForTimeout(2000);
    await page
      .getByRole('group', { name: '字の色' })
      .getByRole('button', { name: '金', exact: true })
      .click();
    await page.waitForTimeout(400);

    await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: /写真に重ねて使う/ }).click();
    await page.waitForTimeout(300);
    await page.getByLabel('フレームの名前').fill('おそろいアイコン');
    await page.waitForTimeout(200);

    /*
      押す直前の断り書き。ここだけは、ふつうのフレームと変わってはいけない。
      一枚で完成している絵には、配る人の写真が入っていることがある。
    */
    check(
      'アイコンを上げるときは、写真ごと上がると書いてある',
      (await page.getByText(/このアイコンの絵が、そのままインターネットに送られます/).count()) ===
        1 && (await page.getByText(/あなたの写真は送られません/).count()) === 0,
    );

    const make = page.getByRole('button', { name: /^リンクを作る$/ });
    const hasMake = (await make.count()) === 1;
    check('アイコンでも、リンクを作る口が出る', hasMake);
    /*
      口が無いときは押しにいかない。押しにいくと、ここで検証が止まって
      この先が1件も報告されなくなる（名前の欄のところと同じ理由）。
    */
    let link = '';
    if (hasMake) {
      await make.click();
      await waitFor(async () => (await page.getByLabel('配るリンク').count()) > 0, 20000).catch(
        () => {},
      );
      if (await page.getByLabel('配るリンク').count())
        link = await page.getByLabel('配るリンク').inputValue();
    }
    check('アイコンのリンクができる', /#\/f\/[A-Za-z0-9_-]{4,40}$/.test(link), link || 'できない');

    /* 配る人自身の仕上がり。もらった人と1バイト比べる相手 */
    const dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする/ }).click();
    const out = await dl;
    const mine = out ? join(dir, 'maker.png') : null;
    if (out) await out.saveAs(mine);
    await page.close();

    // --- もらう人：URLを押すだけ ---
    page = await browser.newPage({ viewport: PHONE });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message)));
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(LINK_BASE_SHARED + link.slice(link.indexOf('#')), { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.waitForTimeout(2500);

    const look = await openThings(page);
    check(
      'リンクを押すと、写真をえらばずに名前を打つ画面が出る',
      look.cards === '3' && look.nameBox === 1,
      `出ている画面 ${look.cards || 'なし'} / 名前の欄 ${look.nameBox}`,
    );
    check(
      '画面の題も「名前を入れる」になっている',
      look.title === '名前を入れる',
      `題「${look.title}」`,
    );
    check(
      '配る人が打った見本の字は、リンクの先にも渡らない',
      look.typed === '',
      `欄の中「${look.typed}」`,
    );
    check(
      'リンクで来た人にも、写真をえらばせない',
      look.写真をえらぶ === false,
      `写真の口 ${look.写真をえらぶ}`,
    );
    /*
      ここが本題。開いているのは名前の欄だけで、ほかは全部
      配った人のもののままか。
    */
    const open = [
      '写真の大きさ',
      '写真のかたち',
      '置き場所',
      '大きさ',
      '字体',
      'したじき',
      '色',
      '欄を消す',
      'すきまの色',
      'まるく切りぬく',
    ].filter((k) => look[k]);
    check(
      'リンクで来た人も、打てるのは名前だけ',
      open.length === 0,
      `触れてしまうもの ${open.join('・') || 'なし'}`,
    );

    /*
      欄が無いときは打たない。

      ここで待ってしまうと、**名前の場所が渡っていないときに検証ごと落ちる**。
      落ちるのと「落ちたことを報告する」のは別で、途中で止まると
      この先の検査が1件も報告されなくなる。
    */
    if (look.nameBox) {
      await page.getByLabel('名前', { exact: true }).fill('なまえ');
      await page.waitForTimeout(2500);
    }
    const gold = await page.evaluate(() => {
      const c = document.querySelector('.stage canvas');
      if (!c) return -1;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4)
        if (d[i] > 190 && d[i + 1] > 150 && d[i + 1] < 230 && d[i + 2] < 150 && d[i + 3] > 200) n++;
      return n;
    });
    /*
      名前の色の既定は白。もらった人は色を選べない。
      金で出ているなら、その金は配った人のレシピから来ている。
    */
    check('打った名前が、配る人の決めた色と場所で出る', gold > 100, `金の画素 ${gold}`);

    const dl2 = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page
      .getByRole('button', { name: /画像をほぞんする/ })
      .click()
      .catch(() => {});
    const out2 = await dl2;
    const theirs = out2 ? join(dir, 'taker.png') : null;
    if (out2) await out2.saveAs(theirs);
    check('リンクで来た人も、保存できる', !!theirs);
    check('画面にエラーが出ない', errors.length === 0, errors.join(' / '));
    await page.close();

    const same =
      !!mine && !!theirs && Buffer.compare(readFileSync(mine), readFileSync(theirs)) === 0;
    check(
      '同じ名前なら、配る人とリンクで来た人の仕上がりが1バイト違わない',
      same,
      same ? '1バイト違わない' : 'ちがう',
    );
  }

  console.log('\n■ リンクを止める');
  {
    console.log('  （送り先を止めたビルドを作っています…）');
    check(
      '止めたビルドが作れる',
      spawnSync('npm', ['run', 'build:frameoff'], {
        cwd: root,
        stdio: 'ignore',
        env: { ...process.env },
      }).status === 0,
    );
    const offServer = serve('dist-frameoff', PORT + 6);
    const OFF_BASE = `http://127.0.0.1:${PORT + 6}/`;
    await new Promise((r) => setTimeout(r, 900));

    const page = await browser.newPage({ viewport: PHONE });
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(OFF_BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);
    await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
    await page.waitForTimeout(250);

    check(
      'URLでない送り先は、通さない（リンクの口が出ない）',
      (await page.getByRole('button', { name: /^リンクを作る$/ }).count()) === 0,
    );
    check(
      '止めても、ファイルで配る道は残っている',
      (await page
        .getByRole('button', { name: /とうめいにしたフレームだけを保存する|^保存する$/ })
        .count()) === 1,
    );
    check(
      '止めても、ふつうに保存できる（行き止まりにしない）',
      await page.getByRole('button', { name: /画像をほぞんする/ }).isEnabled(),
    );
    await page.close();
    offServer.kill();
    linkServerShared?.kill();
    storeShared?.close();
  }

  console.log('\n■ もらったフレームを、覚えておく');
  {
    const ctx = await browser.newContext({ viewport: PHONE });
    const dir = mkdtempSync(join(tmpdir(), 'aeframe-keep-'));

    // --- 配る人が、そろえて渡す ---
    let page = await ctx.newPage();
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: /これでOK/ }).click();
    await page.waitForTimeout(1300);
    /*
      既定と違う見た目にしてから配る。

      既定のまま配ると、固定が落ちても受け取った側の既定と同じ絵になるので、
      **壊れても仕上がりが一致してしまう**。ここを既定のままにしていたら、
      落ちるはずの検証が通ってしまった。
    */
    await page.getByRole('button', { name: /まるく切りぬく/ }).click();
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: /みんなの見た目をそろえる/ }).click();
    await page.waitForTimeout(250);
    let dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page
      .getByRole('button', { name: /とうめいにしたフレームだけを保存する|^保存する$/ })
      .click();
    let got = await dl;
    const framePath = join(dir, got.suggestedFilename());
    await got.saveAs(framePath);
    await page.close();

    // --- もらう人が、受け取って覚えておく ---
    page = await ctx.newPage();
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.setInputFiles('input[type=file]', framePath);
    await page.waitForTimeout(2500);

    dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする/ }).click();
    got = await dl;
    const before = join(dir, 'before-' + got.suggestedFilename());
    await got.saveAs(before);

    await page.getByRole('button', { name: /この端末に覚えておく/ }).click();
    await page.waitForTimeout(900);
    await page.close();

    // --- 次の日。覚えたものを呼び出す ---
    page = await ctx.newPage();
    await page.route('**huggingface.co/**', (r) => r.abort());
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'はじめる' }).click().catch(() => {});
    await page.setInputFiles('input[type=file]', join(FIXTURES, 'photo-mark.png'));
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: /つぎへ：フレームをえらぶ/ }).click();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: /前に覚えたフレームをつかう/ }).click();
    await page.waitForTimeout(2000);

    check(
      '覚えたものを呼び出しても、もらったフレームのまま',
      (await page.getByText(/見え方は配った人が決めています/).count()) === 1,
    );
    check(
      '配った人が決めた項目は、呼び出したあとも画面に出ない',
      (await page.getByRole('button', { name: /まるく切りぬく|しかくいまま/ }).count()) === 0,
    );

    dl = page.waitForEvent('download', { timeout: 20000 }).catch(() => null);
    await page.getByRole('button', { name: /画像をほぞんする/ }).click();
    got = await dl;
    const after = join(dir, 'after-' + got.suggestedFilename());
    await got.saveAs(after);
    const same = Buffer.compare(readFileSync(before), readFileSync(after)) === 0;
    check('覚える前と、呼び出したあとで、仕上がりが変わらない', same, same ? '1バイト違わない' : 'ちがう');

    await page.close();
    await ctx.close();
  }

  console.log('\n■ 前に作ったフレームを覚えておく');
  {
    const ctx = await browser.newContext({ viewport: PHONE });
    await ctx.addInitScript(() => {
      // 何回 IndexedDB を開いたか。ページをまたいで数えたいので入れ物に仕込む。
      window.__idbOpens = 0;
      const real = indexedDB.open.bind(indexedDB);
      indexedDB.open = (...a) => {
        window.__idbOpens++;
        return real(...a);
      };
      /*
        呼び出したフレームが、覚えたものと同じ画素かを見たい。
        画面から画素を読む道が無いので、共有シートを差し替えて
        「フレームだけを渡す」で出てくる PNG のバイト列を受け取る。
      */
      window.__shared = [];
      navigator.canShare = (d) => !!d && Array.isArray(d.files) && d.files.length > 0;
      navigator.share = async (d) => {
        const f = d.files[0];
        window.__shared.push([...new Uint8Array(await f.arrayBuffer())].join(','));
      };
    });
    const opens = (page) => page.evaluate(() => window.__idbOpens);
    const sharedFrame = async (page) => {
      await page.getByRole('button', { name: /とうめいなフレームを送る/ }).click();
      await page.waitForTimeout(700);
      return page.evaluate(() => window.__shared.at(-1) ?? '');
    };

    /* ---- 覚えていないうち ---- */
    const first = await openFrame(browser, 'neon.png', 'photo-color.png', {
      context: ctx,
      stopAt: 'frame',
    });
    check(
      '覚えていないうちは、呼び出す入口を出さない',
      (await first.page.getByRole('button', { name: /前に覚えたフレームをつかう/ }).count()) === 0,
    );
    await first.page.setInputFiles('input[type=file]', join(FIXTURES, 'neon.png'));
    await first.page.waitForTimeout(4000);
    await first.page.getByRole('button', { name: /これでOK/ }).click();
    await first.page.waitForTimeout(1200);

    const idle = await opens(first.page);
    check('押されるまで IndexedDB を開かない', idle === 0, `${idle} 回`);

    /* ---- 覚える ---- */
    const before = await sharedFrame(first.page);
    const keep = first.page.getByRole('button', { name: /この端末に覚えておく/ });
    check(
      '覚えるスイッチは、はじめ切れている',
      (await keep.getAttribute('aria-pressed')) === 'false',
    );
    await keep.click();
    await first.page.waitForTimeout(1200);
    check('入れると IndexedDB を開く', (await opens(first.page)) > 0);
    check('入れたら入ったまま', (await keep.getAttribute('aria-pressed')) === 'true');
    await first.page.close();

    /* ---- 開き直す ---- */
    const back = await openFrame(browser, 'neon.png', 'photo-color.png', {
      context: ctx,
      stopAt: 'frame',
    });
    const recall = back.page.getByRole('button', { name: /前に覚えたフレームをつかう/ });
    check('開き直しても覚えている', (await recall.count()) === 1);

    await recall.click();
    await back.page.waitForTimeout(1800);
    check(
      '呼び出すと、背景けしを通さずに位置あわせへ行く',
      (await back.page.getByRole('button', { name: /画像をほぞんする/ }).count()) === 1,
    );
    const after = await sharedFrame(back.page);
    check(
      '呼び出したフレームは、覚えたものと同じ画素',
      after.length > 0 && after === before,
      `${before.split(',').length}B → ${after.split(',').length}B`,
    );
    check(
      '呼び出したフレームは、覚えている状態で出る',
      (await back.page
        .getByRole('button', { name: /この端末に覚えておく/ })
        .getAttribute('aria-pressed')) === 'true',
    );
    check(
      '呼び出しても、目に見える不具合を出さない',
      back.errors.length === 0,
      back.errors[0] ?? '',
    );

    /* ---- 忘れる ---- */
    await back.page.getByRole('button', { name: /この端末に覚えておく/ }).click();
    await back.page.waitForTimeout(1000);
    const left = await back.page.evaluate(
      () =>
        new Promise((resolve) => {
          const req = indexedDB.open('aeframe', 1);
          req.onsuccess = () => {
            const get = req.result.transaction('kept', 'readonly').objectStore('kept').get('frame');
            get.onsuccess = () => {
              req.result.close();
              resolve(get.result === undefined ? 'なし' : 'のこっている');
            };
          };
          req.onerror = () => resolve('ひらけない');
        }),
    );
    check('切ると、中身まで消える', left === 'なし', left);
    await back.page.close();

    const gone = await openFrame(browser, 'neon.png', 'photo-color.png', {
      context: ctx,
      stopAt: 'frame',
    });
    check(
      '忘れたあとは、呼び出す入口が消える',
      (await gone.page.getByRole('button', { name: /前に覚えたフレームをつかう/ }).count()) === 0,
    );
    await gone.page.close();
    await ctx.close();
  }

  /*
    お礼（チップ）。

    ── なぜ2本ビルドするのか ──

    この機能には状態が2つある。「送り先が空（＝入口ごと無い）」と
    「送り先が入っている」。片方しか見ないと、もう片方が壊れても気づけない。

    前回いちばん高くついたのは、**空のはずの側**だった。募集の文言を
    条件分岐の向こうに置き、画面には出さないところで止めた。描画はされないが
    文字列は配られる JS に残り、審査を受けている当のアカウントで、
    引っかかった当の文言が公開物から読み出せる状態だった。

    だからここでは、空の側と入りの側を**両方立てて**見る。
    入りの側は example.com のダミーで、本物の決済リンクは1本も要らない。

    ── いちばん大事な1件 ──

    「払わない人が損をしない」。これは言葉で書いても意味がなく、
    **つくる画面が入口の有無で1文字も変わらない**ことで示す。
    足もとの静かなリンク1本を除いて、出るものが同じであることを比べる。
  */
  console.log('\n■ お礼（チップ）');
  {
    const TIP_DUMMY = 'https://example.com/tip-dummy';

    /*
      ── なぜ dist を使わないのか ──

      はじめ、空の側の確認に dist（このスクリプトの既定の配信元）を使っていた。
      手もとでは通る。**本番で落ちる。**

      公開の仕組みは、送り先の変数が入っていれば dist を**入りで**ビルドする。
      すると「空のときは入口を出さない」が dist に対して走り、当然落ちる。
      変数を入れた瞬間に公開が止まる、といういちばん困る形だった。

      ここで見たいのは「dist がどちらか」ではなく「**空ならこう、入りならこう**」。
      だから両方をこの場で作って、それぞれを見る。
      dist がどちらで作られていても、この塊の答えは変わらない。
    */
    console.log('  （送り先あり・なしの2本を作っています…）');
    const build = (script) =>
      spawnSync('npm', ['run', script], { cwd: root, stdio: 'ignore', env: { ...process.env } })
        .status === 0;
    check('送り先ありのビルドが作れる', build('build:tip'));
    check('送り先なしのビルドが作れる', build('build:notip'));

    const tipServer = serve('dist-tip', PORT + 1);
    const noTipServer = serve('dist-notip', PORT + 2);
    const TIP_BASE = `http://127.0.0.1:${PORT + 1}/`;
    const NOTIP_BASE = `http://127.0.0.1:${PORT + 2}/`;
    await new Promise((r) => setTimeout(r, 900));

    /** つくる画面の見えている文字。足もとの帯だけ外す */
    const makerText = (page) =>
      page.evaluate(() => {
        const app = [...document.querySelectorAll('.app')].find((a) => a.offsetParent !== null);
        if (!app) return '';
        return [...app.children]
          .filter((el) => !el.classList.contains('footer'))
          .map((el) => el.innerText)
          .join('\n');
      });

    const open = async (origin, hash = '') => {
      const page = await browser.newPage({ viewport: PHONE });
      await page.route('**huggingface.co/**', (r) => r.abort());
      await page.goto(origin + hash, { waitUntil: 'networkidle' });
      await page
        .getByRole('button', { name: 'はじめる' })
        .click()
        .catch(() => {});
      await page.waitForTimeout(300);
      return page;
    };

    /* ---- 送り先が空のビルド ---- */
    {
      const page = await open(NOTIP_BASE);
      check(
        '空のときは、足もとに入口を出さない',
        (await page.getByRole('button', { name: /お礼を送る/ }).count()) === 0,
      );
      await page.close();

      const direct = await open(NOTIP_BASE, '#/tip');
      check(
        '空のときに #/tip を開くと、つくる画面が出る',
        (await direct.locator('.steps').count()) === 1,
      );
      const text = await direct.evaluate(() => document.body.innerText);
      const leaked = ['お礼を送る', '送っても、送らなくても', 'お返しするもの'].filter((w) =>
        text.includes(w),
      );
      check('空のときは、お礼の文言が1つも出ない', leaked.length === 0, leaked.join(' / '));
      await direct.close();
    }

    /* ---- 送り先が入っているビルド ---- */
    {
      const page = await open(TIP_BASE);
      check(
        '送り先があるときは、足もとに入口が出る',
        (await page.getByRole('button', { name: /作った人にお礼を送る/ }).count()) === 1,
      );
      await page.close();

      const tip = await open(TIP_BASE, '#/tip');
      const body = await tip.evaluate(() => document.body.innerText);
      check(
        '払っても変わらないことを、その場で言っている',
        body.includes('送っても、送らなくても'),
      );
      check(
        '払わなくても全部使えることを言っている',
        body.includes('払わないと使えない機能もありません'),
      );
      check('無料であることを先に言っている', body.includes('ぜんぶ無料'));

      /*
        お礼の画面にも、危ない言いかたを置かない。

        「寄付」と呼んだ時点で別の話になる。Stripe が寄付に求めるのは
        **果たすと約束した慈善の目的**で、この道具にそれは無い。
        「支援」「応援」「目標」は、これから作るものの話に読める。
        「特典」「限定」「先行」は、渡すものがあることになり、
        そうなると売りものなので、氏名・住所・電話番号の表示の話になる。
      */
      const risky = ['寄付', '募金', '支援', '応援', '目標', '特典', '限定', '先行', '円'].filter(
        (w) => body.includes(w),
      );
      check('お礼の画面に、危ない言いかたが出ない', risky.length === 0, risky.join(' / '));

      /*
        押しどころは1か所だけ、というこの道具の決まり（styles.css の冒頭）。
        お礼の画面ではお礼が用事なので1つでよいが、2つになっていないことは見る。
      */
      const loud = await tip.evaluate(
        () => document.querySelectorAll('.btn--primary, .note--warn').length,
      );
      check('お礼の画面でも、押しどころは1か所', loud === 1, `${loud} 個`);

      // 行き先。window.open を差し替えて、渡される URL を受け取る
      await tip.evaluate(() => {
        window.__opened = [];
        window.open = (u) => {
          window.__opened.push(u);
          return null;
        };
      });
      await tip.getByRole('button', { name: 'お礼を送る' }).click();
      await tip.waitForTimeout(300);
      const opened = await tip.evaluate(() => window.__opened);
      check(
        '押すと、決めた送り先だけが開く',
        opened.length === 1 && opened[0] === TIP_DUMMY,
        String(opened),
      );
      await tip.close();
    }

    /* ---- いちばん大事な1件：つくる画面が変わらない ---- */
    {
      const plain = await open(NOTIP_BASE);
      const withTip = await open(TIP_BASE);
      check(
        'つくる画面（1枚目）が、入口の有無で変わらない',
        (await makerText(plain)) === (await makerText(withTip)),
      );
      await plain.close();
      await withTip.close();

      /*
        2枚を並べて開いてから比べる、をやると落ちる。
        「指でうごかせます」の案内が6秒で引っ込むので、先に開いたほうだけ
        消えている、という差が出る。**同じ経過時間の姿を撮って**から比べる。
      */
      const step3Text = async (origin) => {
        const { page } = await openFrame(browser, 'neon.png', 'photo-color.png', { origin });
        await page.getByRole('button', { name: /これでOK/ }).click();
        await page.waitForTimeout(1200);
        const text = await makerText(page);
        await page.close();
        return text;
      };
      check(
        '重ねて保存の画面が、入口の有無で変わらない',
        (await step3Text(NOTIP_BASE)) === (await step3Text(TIP_BASE)),
      );
    }

    /* 配るものの側も、両方の状態で読む */
    for (const r of checkDist(join(root, 'dist-tip'), { tipUrl: TIP_DUMMY })) {
      check(`送り先あり：${r.name}`, r.ok, r.detail);
    }
    for (const r of checkDist(join(root, 'dist-notip'))) {
      check(`送り先なし：${r.name}`, r.ok, r.detail);
    }

    tipServer.kill();
    noTipServer.kill();
  }

  console.log('\n■ お金に触れる要素が無いこと');
  {
    for (const [name, hash] of [
      ['つくる', ''],
      ['知らせる', '#/share'],
    ]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
      await page.goto(BASE + hash, { waitUntil: 'networkidle' });
      await page.waitForTimeout(500);

      check(`${name}：決済の順路を出さない`, (await page.locator('.steps--static').count()) === 0);

      /*
        つくる画面は隠れているだけで DOM には残っているので、.app は2つある。
        innerText は隠れているものを外すので、body から取れば見えている分だけになる。
      */
      const text = await page.evaluate(() => document.body.innerText);
      const words = ['支援をえらぶ', '決済する', '寄付', '募金', '応援する', '円'].filter((w) =>
        text.includes(w),
      );
      check(`${name}：お金の言いかたが出ない`, words.length === 0, words.join(' / '));

      check(
        `${name}：決済リンクが1本も無い`,
        (await page.locator('a[href*="stripe.com"]').count()) === 0,
      );
      await page.close();
    }
  }

  /*
    古いURLで来た人が、迷子にならないこと。

    #/support と #/support/thanks は配ってしまったあとに消したURL。
    ブックマークも、貼られたリンクも、こちらの都合では消えてくれない。
    開いたときに「つくる画面」が出るのは、行き先を間違えたように見える。

    共有ページへ送ったうえで、**URL も置き換える**。置き換えないと、
    次に「戻る」を押したときにまた古いURLへ戻り、送り返されて、
    戻れないループになる。だから履歴は足さずに差し替える。
  */
  console.log('\n■ 古いURLの行き先');
  {
    for (const [name, hash] of [
      ['応援ページ', '#/support'],
      ['お礼ページ', '#/support/thanks'],
      ['決済からの戻り先', '?thanks=1'],
    ]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
      await page.goto(BASE + hash, { waitUntil: 'networkidle' });
      await page.waitForTimeout(600);

      const seen = await page.evaluate(() => ({
        hash: location.hash,
        search: location.search,
        share: !!document.querySelector('.support__share'),
      }));
      check(`${name}：知らせるページが開く`, seen.share);
      check(
        `${name}：URL も新しいものに置き換わる`,
        seen.hash === '#/share' && seen.search === '',
        `${seen.hash}${seen.search}`,
      );
      await page.close();
    }
  }

  /*
    配るものを、そのまま読んで確かめる。

    中身は tools/check-dist.mjs にある。ここから呼ぶのは、
    「npm test を通した」と言うときに、この点検も通っていてほしいから。
    公開の直前にだけ単体で走らせることもできる（node tools/check-dist.mjs）。

    一度しくじっているので画面ではなくファイルを読む。文言を消したつもりで
    条件分岐の向こうに置いたとき、描画はされないのに文字列は配られる JS に
    そのまま入っていた。画面を見る検証では永久に捕まえられない壊れかた。
  */
  console.log('\n■ 配るものの点検');
  for (const r of [
    // 「頼んだとおりに作れているか」を見る。空で作ったなら空、入りで作ったなら入り
    ...checkDist(join(root, 'dist'), { tipUrl: process.env.VITE_TIP_URL ?? '' }),
    checkOgSource(),
    checkTipCopy(),
    checkRepoWords(),
    checkRepoSecrets(),
  ]) {
    check(r.name, r.ok, r.detail);
  }
} finally {
  await browser.close();
  server.kill();
}

console.log(
  failures.length
    ? `\n\x1b[31m${failures.length} 件 失敗\x1b[0m（全 ${checks} 件）\n${failures.map((f) => '  - ' + f).join('\n')}\n`
    : `\n\x1b[32m全 ${checks} 件 合格\x1b[0m\n`,
);
process.exit(failures.length ? 1 : 0);
