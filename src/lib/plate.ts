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
 * 字体。
 *
 * はじめは2つだけにしていた（決めることを増やさないため）。
 * ただフレームの絵柄の幅は、こちらが思うより広い。ゆるいイラストにも、
 * 和風の枠にも、太いロゴ調にも、同じ丸ゴシックしか乗らないのでは
 * 「**そろう**」の前に「合わない」で終わる。5つに増やした。
 *
 * ── `weight` を字体ごとに持つ理由 ──
 *
 * Google Fonts には、太さの軸を持たない字体がある（Dela Gothic One、
 * Yusei Magic はどちらも 400 だけ）。そこへ `700` を頼んでも、
 * 取り寄せも `document.fonts.check` も**通ってしまう**。止まらない。
 * 代わりにブラウザが**太字をでっち上げる**（合成ボールド）。
 *
 * 測った。Chromium で `な` を 100px で描いたときの墨の画素：
 *
 *   Dela Gothic One   400 → 5126   700 → 6041（+18%）
 *   Yusei Magic       400 → 2350   700 → 3166（+35%）
 *
 * 字送りは同じで、太らせかただけが違う。そしてこのでっち上げかたは
 * ブラウザごとに違う。**この道具が売っている「そろう」が、
 * いちばん目立つところで崩れる**。だから太さは字体ごとに持って、
 * 描くときも確かめるときも、その字体が実際に持っている値を使う。
 */
export const PLATE_FONTS: Record<
  Plate['font'],
  { label: string; family: string; css: string; weight: number }
> = {
  round: {
    label: 'まるい',
    family: 'Zen Maru Gothic',
    css: 'Zen+Maru+Gothic:wght@700',
    weight: 700,
  },
  gothic: { label: 'かくばった', family: 'Noto Sans JP', css: 'Noto+Sans+JP:wght@700', weight: 700 },
  mincho: {
    label: '明朝',
    family: 'Shippori Mincho B1',
    css: 'Shippori+Mincho+B1:wght@700',
    weight: 700,
  },
  pop: { label: 'ふとい', family: 'Dela Gothic One', css: 'Dela+Gothic+One', weight: 400 },
  hand: { label: 'てがき', family: 'Yusei Magic', css: 'Yusei+Magic', weight: 400 },
};

/**
 * 知らない字体の名前が来たときの受け止め。
 *
 * 配ったフレームは世に出たら戻ってこない。いつか字体を1つ減らしたとき、
 * その名前の入ったフレームは残り続ける。`PLATE_FONTS[知らない名前]` は
 * `undefined` なので、そのまま使うと**フレームごと開けなくなる**。
 * 字体が違うだけで開けないのは割に合わないので、`round` で描く。
 */
function fontOf(font: Plate['font']) {
  return PLATE_FONTS[font] ?? PLATE_FONTS.round;
}

/** canvas と fonts.check の両方に渡す、同じ書きかたの指定 */
function fontSpec(font: Plate['font'], px: number) {
  const f = fontOf(font);
  return `${f.weight} ${px}px "${f.family}", sans-serif`;
}

/**
 * 置きはじめの字の高さ。大きさのつまみは、ここを 100% として動く。
 * EXPORT_SIZE（1080）に対しておよそ 1/12。名前1つなら、だいたい収まる大きさ。
 */
export const PLATE_BASE_SIZE = 86;

export function plateFamily(font: Plate['font']) {
  // 取れなかったときに何も出ないほうが困るので、地の字体も後ろに置く
  return `"${fontOf(font).family}", sans-serif`;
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
    link.href = `https://fonts.googleapis.com/css2?family=${fontOf(font).css}&display=swap`;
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
    // 太さは字体ごとのものを使う（持っていない太さを訊くと、届いても false になる）
    await document.fonts.load(fontSpec(font, 100), text);
    return document.fonts.check(fontSpec(font, 100), text);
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
 * 板（したじき）は、配る人が「しく」と決めたときだけ描く。既定は `none`。
 * フレームの絵にもう帯が描いてあることが多く、そこへ重ねると二重になるため。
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
  ctx.font = fontSpec(plate.font, plate.size * k);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  /*
    入る幅をはみ出したら、**切り落とさずに縮める。**

    名前の長さは人それぞれで、こちらから「短くしてください」とは言えない。
    切り落とすと、長い名前の人だけ自分の名前が欠けた絵を持たされる。
  */
  const over = ctx.measureText(name).width / (plate.width * k);
  const shrink = over > 1 ? 1 / over : 1;
  if (over > 1) ctx.scale(shrink, shrink);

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
    const band = plate.board === 'band-dark' || plate.board === 'band-light';
    const dark = plate.board === 'dark' || plate.board === 'band-dark';
    /*
      「帯」は絵の端から端まで。

      ここは縮めたあとの座標なので、見た目で端まで届かせるには
      縮めたぶんだけ長くする（`/ shrink`）。左右へずらしてあっても、
      まわしてあっても足りるように、画面2枚ぶんの長さを引いておく。
      はみ出したぶんは、まるく切りぬくときに落ちる。
    */
    const bw = band ? (size * 2) / shrink : ctx.measureText(name).width + plate.size * k * 0.9;
    const bh = plate.size * k * (band ? 1.6 : 1.5);
    ctx.fillStyle = dark ? 'rgba(17,17,20,0.72)' : 'rgba(255,255,255,0.84)';
    ctx.beginPath();
    if (!band && typeof ctx.roundRect === 'function') {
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
