/**
 * ネームプレート —— 名前の字を、フレームの上に乗せる。
 *
 * ── なぜ字体をわざわざ取りにいくのか ──
 *
 * この道具は、画面の字にウェブフォントを1つも使っていない。端末まかせ。
 * 画面の字なら、端末ごとに違っても誰も困らない。
 *
 * **名前は違う。絵に焼きこまれる。**
 * iPhone の人と Android の人が同じフレームを使うと、輪はぴったり合うのに
 * 名前だけ字体が変わる。この道具が売っている「そろう」が、
 * いちばん目立つところで崩れる。
 *
 * かといって日本語のフォントは同梱できない。軽い丸ゴシックでも 1.5 MB を超えるし、
 * 打つ字が分からないので字詰め（サブセット）もできない。
 *
 * そこで **Google Fonts を、名前を使うときだけ取りにいく。**
 * 向こうは `unicode-range` で100枚以上に切り分けて配っているので、
 * ブラウザは打った字に要る切れ端だけを取る。名前1つなら数十 KB。
 * **配るもの（JS・CSS）には1バイトも乗らない。** AI の読み込みと同じ考えかた。
 */

import type { Plate } from './recipe';

/**
 * 字体。2つだけにしてある。
 *
 * 丸ゴシックだけだと、銀色の細い飾り枠のようなフレームに合わない。
 * かといって選択肢を増やすと、配る人が決めることが増える。
 */
export const PLATE_FONTS: Record<Plate['font'], { label: string; family: string; css: string }> = {
  round: { label: 'まるい', family: 'Zen Maru Gothic', css: 'Zen+Maru+Gothic:wght@700' },
  gothic: { label: 'かくばった', family: 'Noto Sans JP', css: 'Noto+Sans+JP:wght@700' },
};

/**
 * 置きはじめの字の高さ。大きさのつまみは、ここを 100% として動く。
 * EXPORT_SIZE（1080）に対しておよそ 1/12。名前1つなら、だいたい収まる大きさ。
 */
export const PLATE_BASE_SIZE = 86;

export function plateFamily(font: Plate['font']) {
  // 取れなかったときに何も出ないほうが困るので、地の字体も後ろに置く
  return `"${PLATE_FONTS[font].family}", sans-serif`;
}

/*
  字体の取り寄せは、画面に `<link>` を1本足すだけ。

  ── `&text=` を使わない ──

  Google Fonts には「この字だけください」と頼む書きかたがある。軽くはなるが、
  **もらった人が打った名前が、そのまま URL に乗って外へ出る。**
  既定の `unicode-range` のままなら、出るのは「どの区画の字か」までで、
  名前そのものは出ない。軽さより、こちらを採る。

  入れた `<link>` は消さない。1本につき数 KB で、入れ直すほうが高くつく。

  ── 届いたかどうかを、ここで覚えておく ──

  `document.fonts.check()` だけでは足りない。**字体が1つも無いときにも
  `true` を返す**（代わりの字体で描けるから、という意味になる）。

  実際に測った。`fonts.googleapis.com` を止めた状態で、`load()` は0個を返し、
  `check()` は `true` を返した。つまり check だけを見ていると、
  **代わりの字体で焼いた PNG を「間に合った」と言って出す。**
  静かに壊れて、次に見たときだけ分かる —— いちばん悪い形。

  だから「この `<link>` が届いたか」を別に持っておく。
*/
const asked = new Map<Plate['font'], Promise<boolean>>();

function askForFont(font: Plate['font']): Promise<boolean> {
  const had = asked.get(font);
  if (had) return had;
  if (typeof document === 'undefined') return Promise.resolve(false);
  const waiting = new Promise<boolean>((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `https://fonts.googleapis.com/css2?family=${PLATE_FONTS[font].css}&display=swap`;
    link.addEventListener('load', () => resolve(true));
    link.addEventListener('error', () => resolve(false));
    document.head.appendChild(link);
  });
  asked.set(font, waiting);
  return waiting;
}

/**
 * 打った字が描ける状態になるまで待つ。
 *
 * ── ここを飛ばすと、静かに壊れる ──
 *
 * canvas の `fillText` は、字体がまだ無くても**黙って代わりの字体で描く**。
 * 例外も出ないし、画面では間に合って見えることもある。それでも
 * **保存した PNG だけ字体が違う**、ということが起きる。しかも気づけない。
 *
 * だから「間に合ったか」を呼び出す側に返して、間に合うまで保存させない。
 *
 * 字が変わるたびに呼ぶ。新しい字は新しい切れ端を要るので、
 * 一度 true になったからといって、次の字が描けるとは限らない。
 */
export async function platefontReady(font: Plate['font'], text: string): Promise<boolean> {
  if (!text) return true;
  if (typeof document === 'undefined' || !('fonts' in document)) return false;
  // 取り寄せが**届いたか**。届いていなければ check は信用できない（上の経緯）
  if (!(await askForFont(font))) return false;
  try {
    // 大きさは何でもよい。要るのは「この字が、この字体で描けるか」だけ。
    await document.fonts.load(`700 100px "${PLATE_FONTS[font].family}"`, text);
    return document.fonts.check(`700 100px "${PLATE_FONTS[font].family}"`, text);
  } catch {
    // 字体のファイル（fonts.gstatic.com）だけ届かなかったとき。load がここに来る
    return false;
  }
}

/**
 * 名前を描く。
 *
 * `k` は書き出し（EXPORT_SIZE）から、いま描いている大きさへの倍率。
 * プレビューでも書き出しでも同じ絵になるように、すべてここを通す。
 *
 * **板そのものは描かない。** フレームの絵にもう描いてある（リボンに日付、など）。
 * こちらでも箱を描くと二重になる。描くのは字だけ。
 */
export function drawPlate(
  ctx: CanvasRenderingContext2D,
  size: number,
  k: number,
  plate: Plate,
  text: string,
) {
  const name = text.trim();
  if (!name) return;

  ctx.save();
  ctx.translate(size / 2 + plate.x * k, size / 2 + plate.y * k);
  ctx.rotate((plate.rotation * Math.PI) / 180);
  ctx.font = `700 ${plate.size * k}px ${plateFamily(plate.font)}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  /*
    入る幅をはみ出したら、**切り落とさずに縮める。**

    名前の長さは人それぞれで、こちらから「短くしてください」とは言えない。
    切り落とすと、長い名前の人だけ自分の名前が欠けた絵を持たされる。
  */
  const over = ctx.measureText(name).width / (plate.width * k);
  if (over > 1) ctx.scale(1 / over, 1 / over);

  /*
    字の下にしく板。

    縮めたあとに描く。こうすると板も字と同じだけ縮むので、
    長い名前でも板からはみ出さない。

    **幅は字に合わせる。** `plate.width`（入る幅）に合わせると、
    短い名前のときに板だけが長く残って、間の抜けた帯になる。
    名前の長さは人それぞれなので、板のほうが合わせる。

    すき通らせるのは、下の絵を完全に隠さないため。アイコンフレームの
    飾りは板の下まで続いていることが多く、真っ黒で抜くと切り貼りに見える。
  */
  if (plate.board && plate.board !== 'none') {
    const bw = ctx.measureText(name).width + plate.size * k * 0.9;
    const bh = plate.size * k * 1.5;
    ctx.fillStyle = plate.board === 'dark' ? 'rgba(17,17,20,0.72)' : 'rgba(255,255,255,0.84)';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(-bw / 2, -bh / 2, bw, bh, bh / 2);
    } else {
      ctx.rect(-bw / 2, -bh / 2, bw, bh);
    }
    ctx.fill();
  }

  if (plate.edge !== 'none') {
    ctx.lineWidth = (plate.size * k) / 7;
    ctx.strokeStyle = plate.edge === 'white' ? '#ffffff' : '#111114';
    ctx.lineJoin = 'round';
    ctx.miterLimit = 2;
    ctx.strokeText(name, 0, 0);
  }
  ctx.fillStyle = plate.color;
  ctx.fillText(name, 0, 0);
  ctx.restore();
}

/**
 * 名前を置きはじめる場所。
 *
 * フレームの穴の**すぐ下**。輪のフレームなら、ちょうど下の飾り帯のあたりに出る。
 * 穴が分からないフレームでは、まん中より少し下。
 * どちらにしても配る人が動かすので、ここは「だいたい当たっていればよい」。
 */
export function startPlate(holeBottom: number): Plate {
  return {
    x: 0,
    y: Math.round(holeBottom),
    rotation: 0,
    size: PLATE_BASE_SIZE,
    width: 560,
    font: 'round',
    board: 'none',
    color: '#ffffff',
    edge: 'black',
  };
}
