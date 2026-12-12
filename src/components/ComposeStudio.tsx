/**
 * ステップ3：アイコン写真にフレームを重ねて、位置を合わせて書き出す画面。
 *
 * 触りかたは1つだけ覚えればいい：指1本で動かす、指2本で拡大・回転。
 * ボタンでも同じことができるので、ジェスチャーを知らない人でも詰まらない。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  bitmapToPngBlob,
  canvasToBlob,
  createCanvas,
  downloadBlob,
  get2d,
  timestampName,
} from '../lib/image';
import { play } from '../lib/sound';
import { PEER_LOOKS, drawPeerIcon } from '../lib/peerIcon';
import type { Hole } from '../lib/hole';
import { EXPORT_SIZE, type Placement, type Plate, type RecipeLock } from '../lib/recipe';
import { PLATE_BASE_SIZE, drawPlate, platefontReady, startPlate } from '../lib/plate';
import { CONTACT_URL, SHARE_ON, TOOL_URL } from '../lib/frameApi';
import { Button, Note, Segmented, Sheet, Slider, Toggle } from './ui';
import { Sprite } from './Sprite';
import { FrameHandoff } from './FrameHandoff';
import { PlateFields } from './PlateFields';
import {
  IconArrowLeft,
  IconDownload,
  IconFlip,
  IconMinus,
  IconMove,
  IconPhoto,
  IconPlus,
  IconRefresh,
  IconWand,
  IconRotate,
  IconChevron,
  IconShare,
  IconTouch,
  IconWarn,
  IconX,
} from './Icons';

/*
  アイコンが実際に出るところの大きさ。

  ── なぜこれが要るのか ──

  アイコンフレームは、ほぼ必ず「小さくて丸い」状態で見られる。
  なのにこの画面のプレビューは 350px ある。そこには決定的な抜けがあって、
  **細い線のフレームは、40px になると消える。**
  装飾の多いフレームは、ただの色の塊になる。
  350px を眺めているあいだ、それは一度も分からない。

  だから、出る大きさそのままで並べて見せる。縮小した絵ではなく、実寸。

  ── なぜ他社の画面を真似ないのか ──

  TikTok や LINE の画面を再現すると、相手のデザインが変わった時点で古くなるし、
  他社のUIを模倣することになる。だから丸と大きさと地の色だけの中立な見本にして、
  どこの話かはラベルで示す。こうしておけば、どのSNSにも当てはまる。

  数字は目安。実機と見比べて詰める前提の値。
*/
/** 隣に並べて見るときの大きさ。コメント欄と同じ */
const ROW_SIZE = 40;

/*
  他の人と並んだとき。

  ── なぜ縦なのか ──

  はじめ横一列に並べていた。コメント欄は縦に流れるので、まずそこが合っていない。
  ただ、それより効くずれがあった。

  **丸しか並んでいないと、自分のアイコンは実際より目立って見える。**
  本物のコメント欄で、アイコンは文字と注意を奪い合っている。
  「埋もれるか」を見たいのに、埋もれさせる当のものが画面に無かった。
  横並びは、自分に有利な条件で見せていたことになる。

  だから文字の場所も置く。ただし文字は書かない。無地の帯にする。
  名前や台詞を書いた時点で、それはどこかの画面の再現になる。
  丸・大きさ・地だけ、という方針はここでも変えない。
  帯の長さを揃えないのは、そのほうが本物の呼吸に近いから。

  ── なぜ既定で畳むのか ──

  主役は大きさの比較で、これは補足。開きっぱなしだと 200px 以上を常に使い、
  主役より場所を取ってしまう。

  ただし畳むと、押されなければ無かったのと同じになる。
  だから見出しに問いをそのまま書く。開かない人にも、
  「並んだときはどう見えるのか」という問いがあることだけは残す。
*/
const FEED = [
  { peer: 0, name: 38, text: 76, last: false },
  /* 自分。先頭に置かない。上にも下にも人が居てはじめて「並んだとき」になる */
  { peer: null, name: 30, text: 58, last: false },
  { peer: 1, name: 46, text: 88, last: false },
  /* いちばん下は薄くして、まだ続きがあることだけ示す */
  { peer: 2, name: 34, text: 64, last: true },
] as const;

const SCENES = [
  { id: 'profile', label: 'プロフィール', size: 96 },
  { id: 'post', label: '投稿', size: 48 },
  { id: 'comment', label: 'コメント欄', size: 40 },
] as const;

type Transform = {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  /** 左右反転。自撮りの向きを直したいときに要る */
  flipped: boolean;
};

/** すきま（写真が届かないところ）に敷く色 */
type Gap = 'none' | 'white' | 'black';

const GAP_FILL: Record<Gap, string | null> = {
  none: null,
  white: '#ffffff',
  black: '#111114',
};

/**
 * 下じきにする写真そのものの形。
 *
 * フレームの穴より写真を小さくしたとき、四角い写真の角がフレームからはみ出て
 * 「切り忘れ」みたいに見える。まるく抜いておくと、それだけで仕上がりになる。
 */
type Shape = 'fill' | 'circle' | 'rounded' | 'square';

/**
 * 切りぬく窓を、写真のどこに置くか。−1〜1。0 がまん中。
 *
 * ── なぜ要るのか ──
 *
 * 切りぬきは短いほうの辺にそろえるので、縦長の写真なら**まん中の帯**が残る。
 * 全身の写真なら、残るのは胴体で、顔は切り落とされる。
 *
 * ここまでは仕様として正しい。問題は、**それを直す方法が無かった**こと。
 * 窓は写真の中心に固定されていて、写真と一緒に動く。指で動かしても、
 * 窓の中身は1画素も変わらない。動くのは切りぬかれた円のほうで、
 * フレームの穴からはみ出て、穴に「すきまの色」が出るだけだった。
 *
 * つまり、顔を丸に入れる手段が1つも無かった。
 *
 * ── なぜ画素ではなく比なのか ──
 *
 * ±1 が「窓が写真の端に着いたところ」になるようにしてある。
 * こうすると、窓は絶対に写真の外へ出ない。空白が入る余地が無い。
 *
 * 副作用として、正方形の写真では動かせる幅が 0 になる。これは正しい。
 * 正方形の写真のまん中の正方形は写真そのもので、選ぶものが無い。
 */
type Crop = { x: number; y: number };

const CENTER: Crop = { x: 0, y: 0 };

/**
 * 窓の位置を、実際にずらす画素数に直す。
 *
 * 動かせる幅は「長いほうの辺 − 短いほうの辺」の半分しかない。
 * 縦長なら たて だけ、横長なら よこ だけが動く。
 */
function cropOffset(w: number, h: number, crop: Crop) {
  const s = Math.min(w, h);
  return { x: ((w - s) / 2) * crop.x, y: ((h - s) / 2) * crop.y };
}

/** 形にそって写真を切り抜く。原点は写真の中心。 */
function clipToShape(ctx: CanvasRenderingContext2D, w: number, h: number, shape: Shape) {
  if (shape === 'fill') return;
  // まる・かどまる・しかくは、短いほうの辺にそろえる。
  // 長いほうに合わせると、写真の外側（何も無いところ）まで形に含まれてしまう。
  const s = Math.min(w, h);
  ctx.beginPath();
  if (shape === 'circle') {
    ctx.arc(0, 0, s / 2, 0, Math.PI * 2);
  } else if (shape === 'rounded' && typeof ctx.roundRect === 'function') {
    ctx.roundRect(-s / 2, -s / 2, s, s, s * 0.18);
  } else {
    ctx.rect(-s / 2, -s / 2, s, s);
  }
  ctx.clip();
}

/*
  指で動かす相手。

  'crop' は「切りぬく窓の中身」。写真そのものではなく、窓に入る場所を選ぶ。
  かたちを選んでいないときは窓が無いので、この選択肢は出さない。

  't' と 'setT' は 'crop' のときも写真を指したままにしてある。
  大きさとかたむきのつまみは「写真の大きさ」と書いてあるとおり写真に効く。
  指で動かす相手だけが切り替わる、という形にすると覚えることが増えない。
*/
type Target = 'photo' | 'frame' | 'crop' | 'plate';

const IDENTITY: Transform = { x: 0, y: 0, scale: 1, rotation: 0, flipped: false };

export function ComposeStudio({
  photo,
  frame,
  hole,
  lock,
  framePlacement = null,
  fromLink = false,
  frameName: givenName = '',
  givenPlate = null,
  active,
  onBack,
  onChangePhoto,
  onRestart,
  kept,
  onKeepChange,
}: {
  /**
   * 重ねる写真。
   *
   * `null` は「**これ一枚でアイコンになる**」と印を付けて配られたもの
   * （lock.photo === 'none'）。もらった人は写真をえらばない。
   * 不透明な絵なら写真は裏に隠れて1画素も出ないので、えらばせても
   * 要らない作業が1つ増えるだけだった。
   */
  photo: ImageBitmap | null;
  frame: ImageBitmap;
  /** フレームのまん中の穴（比）。見つからなかったフレームでは null */
  hole: Hole | null;
  /**
   * 配った人が決めた見た目。人からもらったフレームにだけ入っている。
   * 入っているあいだ、そこは**画面から消す**（押せないものを見せない）。
   */
  lock: RecipeLock | null;
  /**
   * 配った人が決めたフレームの置き場所。
   *
   * ここを受け取っていなかったせいで、**配った人が決めた大きさと位置を
   * 毎回 contain に戻していた**。横長のフレームだと、受け取った人の画面では
   * 細い帯になって出る。そろえると言いながら、いちばん目立つところを捨てていた。
   */
  framePlacement?: Placement | null;
  /**
   * リンクを押して来たか。
   *
   * ── なぜ lock と分けるのか ──
   *
   * 「覚えておく」を消すかどうかは、`lock` では決められない。
   * ファイルでもらった人にとって、覚えておくのは意味がある（次に使いたい
   * ときに、Discord からファイルを探し直さずに済む）。
   *
   * リンクで来た人には要らない。**リンク自体が覚えている**から、
   * もう一度押せば同じフレームが出る。覚える場所を2つ持つ意味が無い。
   */
  fromLink?: boolean;
  /** 配った人がつけた名前。無ければ空 */
  frameName?: string;
  /**
   * 配った人が決めた、名前を置くところ。
   *
   * 入っていれば、もらった人の画面に**名前の欄だけ**が出る。
   * 置き場所・字体・色は触らせない。そこはフレームの絵の一部で、
   * 動かされるとそろわなくなる。
   */
  givenPlate?: Plate | null;
  /** この画面が表示されているか。隠れている間は幅が0なので描き直さない。 */
  active: boolean;
  onBack: () => void;
  /** 写真だけ選び直しに行く。フレームは残る */
  onChangePhoto: () => void;
  onRestart: () => void;
  /** いま見ているフレームを、この端末に覚えてあるか */
  kept: boolean;
  /** 覚える／忘れる。実際の読み書きは呼び出し側が持つ */
  onKeepChange: (next: boolean) => void;
}) {
  const [photoT, setPhotoT] = useState<Transform>(IDENTITY);
  const [frameT, setFrameT] = useState<Transform>(IDENTITY);
  const [target, setTarget] = useState<Target>('photo');
  const [round, setRound] = useState(true);
  /*
    すきまの色は、はじめから「白」にしておく。

    とうめいのまま保存すると、SNS 側で黒く塗られることがある。
    そこは選べるようにしてあるが、**選ばなかった人が損をする既定値**にしては
    いけない。困るほうを既定にしない、というだけの話。

    写真が丸を埋めているあいだは、すきまが無いので何も変わらない。
    効いてくるのは、写真を小さくしたときだけ。
  */
  const [gap, setGap] = useState<Gap>('white');
  const [shape, setShape] = useState<Shape>('fill');
  /* 切りぬく窓を、写真のどこに置くか（型の説明に経緯を書いた）。既定はまん中 */
  const [crop, setCrop] = useState<Crop>(CENTER);
  /*
    ネームプレート。

    `plate` は**置き場所と見た目**。配る人が決めて、レシピに焼きこまれる。
    `plateText` は**打った字**。こちらは焼きこまない。もらった人のものだから。

    配る人が置き場所を決めるときも字を打つが、それは見本であって、
    もらった人には渡さない。**下書きの字が他人のアイコンに入る**のは、
    いちばん恥ずかしい壊れかた。
  */
  const [plate, setPlate] = useState<Plate | null>(givenPlate);
  const [plateText, setPlateText] = useState('');
  /* 打った字が、その字体で描ける状態になっているか（lib/plate.ts に経緯） */
  const [fontReady, setFontReady] = useState(true);
  // 一度でも触ったら、操作の案内は引っ込める
  const [touched, setTouched] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [canShare, setCanShare] = useState(false);

  /*
    小さいときの見えかたを、置かれる地ごとに見られるようにする。

    暗い地が要るのは、コメント欄が暗いから。
    暗いフレームを暗い地に置くと消える。ステップ2に「下じき」を付けたのと同じ話で、
    透過した絵は、置かれる地の色によって見えかたが変わる。

    「写真の上」を足したのは、平らな色では足りないから。
    実際のライブのコメント欄は、動画そのものの上に文字が乗っている。
    人の肌、髪、服 —— 中間色で、模様があって、場所によって明るさが違う。
    そこでフレームの輪郭が立つかどうかは、無地の上では絶対に分からない。

    地に使うのは、この人がステップ1で選んだ写真。素材を1枚も増やさずに、
    いちばん自分ごとに近い絵になる。
  */
  const [sceneBg, setSceneBg] = useState<'light' | 'dark' | 'photo'>('light');
  const NEXT_BG = { light: 'dark', dark: 'photo', photo: 'light' } as const;
  const BG_LABEL = { light: 'あかるい', dark: 'くらい', photo: '写真の上' } as const;

  /* 「他の人と並べてみる」を開いているか。既定は畳む（FEED のところに理由） */
  const [feedOpen, setFeedOpen] = useState(false);


  /*
    配った人が決めた見た目を、いまの画面にあてる。

    フレームが差し替わったときだけ走らせる。毎回あてると、
    受け取った人が触れる項目まで押し戻してしまう。
  */
  useEffect(() => {
    if (!lock) return;
    if (lock.gap !== null) setGap(lock.gap);
    if (lock.round !== null) setRound(lock.round);
    if (!lock.rotate) setPhotoT((t0) => ({ ...t0, rotation: 0 }));
    /*
      フレームの置き場所は、**配った人が決めたものをそのまま使う**。

      前はここで IDENTITY に戻していた。つまり配った人が決めた大きさと位置を
      毎回捨てていた。横長のフレームだと、受け取った人の画面では細い帯になる。

      置き場所が入っていない古いフレーム（この仕組みより前に配ったもの）は
      いままでどおり contain のまま。行き止まりにしない。
    */
    setFrameT(framePlacement ? { ...framePlacement } : IDENTITY);
    setTarget('photo');
    /*
      もらったフレームでは、写真を**まるく切りぬいた状態から始める**。

      ── 何が起きていたか ──

      アイコンフレームはたいてい輪。輪の外側はとうめいなので、四角い写真を
      そのまま敷くと、**写真の角が輪の外に出て、直線のフチが見える**。
      「すきまの色」をとうめいにして配ったフレームだと、輪の外の地に
      写真の四角がそのまま乗る。仕上がりに見えない。

      配った人はその状態を見ていない（配るときに写真は無い）ので、
      気づけるのはもらった人だけ。そのもらった人に直す手段が無かった。

      まるを初期値にすると、角は最初から無い。**押す回数は増えない。**
      輪でないフレームのために、下の「写真のかたち」で戻せるようにしてある。
    */
    setShape('circle');
    /*
      名前の置き場所は、配った人が決めたものをそのまま使う。
      打つ字は空にする。**前のフレームで打った字が、次のフレームに残らない**ように。
    */
    setPlate(givenPlate);
    setPlateText('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, lock, framePlacement, givenPlate]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  /** シーンごとの小さなキャンバス。本体と同じ rAF の中でまとめて描く */
  const sceneRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  /** 「写真の上」のときに、帯の地として敷く写真 */
  const sceneBgRef = useRef<HTMLCanvasElement>(null);
  /** 「他の人と並んだとき」の自分のアイコン（コメント欄の大きさ） */
  const rowRef = useRef<HTMLCanvasElement>(null);
  /** 隣に並ぶ見本のアイコン。中身は変わらないので、大きさが変わったときだけ描く */
  const peerRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    dist: number;
    angle: number;
    cx: number;
    cy: number;
  } | null>(null);
  const rafRef = useRef(0);

  /*
    指とつまみの相手。

    ネームプレートだけは `Transform` を持っていない（持たせると、
    反転や拡大といった「字には意味の無いもの」まで型に入ってしまう）。
    代わりに、ここで Transform のふりをさせる。こうすると
    **指でうごかす・±・まわす・大きさのつまみが、1行も足さずにそのまま効く。**
    大きさは、置きはじめの字の高さ（PLATE_BASE_SIZE）を 100% とする。
  */
  const plateT: Transform = plate
    ? { x: plate.x, y: plate.y, scale: plate.size / PLATE_BASE_SIZE, rotation: plate.rotation, flipped: false }
    : IDENTITY;
  const setPlateT: Dispatch<SetStateAction<Transform>> = (next) =>
    setPlate((cur) => {
      if (!cur) return cur;
      const from: Transform = {
        x: cur.x,
        y: cur.y,
        scale: cur.size / PLATE_BASE_SIZE,
        rotation: cur.rotation,
        flipped: false,
      };
      const to = typeof next === 'function' ? next(from) : next;
      const size = Math.max(12, to.scale * PLATE_BASE_SIZE);
      return {
        ...cur,
        x: to.x,
        y: to.y,
        rotation: to.rotation,
        size,
        /*
          入る幅は、字の高さに連れて動かす。

          別のつまみにすると、配る人が決めることが1つ増えるのに、
          「幅」だけ動かして得られるものがほとんど無い（はみ出したぶんは
          どうせ縮むので、見た目はほぼ同じになる）。
          字6〜7文字ぶん、というのを保つ。
        */
        width: Math.round(size * 6.5),
      };
    });

  /*
    名前をつけたら、指の相手を名前にする。外したら写真に戻す。

    ── なぜ自動で切り替えるのか ──

    置き場所を決める道具（うごかすもの → 名前）は画面のずっと上にあって、
    名前をつけるところからは 500px ほど離れている。つながりが見えないので、
    **「名前の位置が動かせない」と受け取られた。**

    押すところを増やすのではなく、つけた時点で切り替える。
    絵は上に貼り付いたままなので、つけた直後にそのまま指で置ける。
    絵の中の札にも「名前をうごかしています」と出るので、取り違えない。

    もらった人（lock）では切り替えない。その人が動かせるものではないし、
    大きさのつまみまで名前のものになってしまう。
  */
  const hasPlate = plate !== null;
  useEffect(() => {
    if (lock) return;
    setTarget((cur) => (hasPlate ? 'plate' : cur === 'plate' ? 'photo' : cur));
  }, [hasPlate, lock]);

  /*
    レールを引いているあいだ、何をいくつにしているかを絵の中の札に出す。

    ── 直したのは「何をいじっているのか分からない」こと ──

    携帯では、つまみの名前と数字（「かたむき 0°」）が、引いているうちに
    画面の外へ出ていく。プレビューは上に貼り付いているので、
    送ったさきに残っているのは**レールだけ**。名前の無いレールを引く。

    札は貼り付いた絵の中にいるので、どこまで送っても見えている。
    そこへ出せば、画面に新しいものを足さずに済む。
  */
  const [grabbed, setGrabbed] = useState<string | null>(null);

  /*
    指で動かせるものが1つでもあるか。

    写真があれば写真を動かせる。配る人なら名前もフレームも動かせる。
    「これ一枚でアイコンになる」と配られたものを受け取ったときだけ、
    動かせるものが1つも無くなる（写真が無く、名前の置き場所は決まっている）。
  */
  const movable = !!photo || !lock;

  const t = target === 'frame' ? frameT : target === 'plate' ? plateT : photoT;
  const setT = target === 'frame' ? setFrameT : target === 'plate' ? setPlateT : setPhotoT;

  /*
    写真が差し替わったら、写真の位置と切りぬきを初期に戻す。

    ── なぜ戻すのか ──

    前の写真に合わせた位置と切りぬきが、次の写真にそのまま乗る。
    縦横比が違えば、顔があった場所には何も無い。「同じフレームで写真だけ変えたら、
    変なところが切り取られて出てきた」ということが起きる。

    ── なぜフレームは戻さないのか ──

    フレームの位置は、その人が選んだ見せかたそのもの。写真を替えても
    変えたくないはず。むしろ**保たれていないと、写真を替えるたびに
    フレームを置き直す**ことになる。だから frameT は触らない。

    差し替え以外では走らない。画面のあいだを行き来しても photo は同じものなので、
    手なおしが消えることはない（そこは検証でも見ている）。
  */
  /* --------------- 画像の基準倍率 --------------- */

  // 写真は画面いっぱい（cover）、フレームは全体が入る（contain）が基準。
  const photoBase = useMemo(
    () => (photo ? Math.max(EXPORT_SIZE / photo.width, EXPORT_SIZE / photo.height) : 1),
    [photo],
  );
  const frameBase = useMemo(
    () => Math.min(EXPORT_SIZE / frame.width, EXPORT_SIZE / frame.height),
    [frame],
  );

  /*
    写真の置きはじめ。**穴の中心に合わせる。大きさは縮めない。**

    ── いちど間違えた ──

    はじめ「穴の大きさまで写真を縮める」ことにした。穴が画面の7割しかない
    フレームなら、写真も7割にすれば全部見える、という理屈。
    実際に並べて見たら、**前のほうが良かった。**

    縮めると、写真の四角い角が穴の外に出る。角は穴の半径の1.41倍の位置に来るので、
    リングがそれより細いと角がはみ出て、直線のフチが見える。
    しかも写真が画面の端まで届かなくなるので、リングの外側が
    「すきまの色」になる。**アラを2つ増やして、得たものが無い。**

    ── では何のためにあるのか ──

    **穴が中心に無いフレームのため。** 穴が左上にあるフレームだと、
    いままでは写真の中心が画面の中心に置かれるので、顔は穴の外に落ちる。
    中心を穴に合わせれば、そこは直る。

    そのうえで、**ずらしたぶんだけ大きくして、画面全体を覆いきる**。
    こうすれば写真のフチは絶対に出ない。

    穴がまん中にあるフレーム（ほとんどがそう）では、ずれが0なので
    **いままでとまったく同じ**になる。見た目を変えずに、外れた場合だけ直る。

    ── そろえる本体はこれではない ──

    はじめ「これで全員が同じ場所から始まるからそろう」と書いたが、
    **もともと全員が同じ場所から始まっていた**（cover・倍率1・中央）。
    バラつくのは、そこから各自が指で動かすから。
    **そろえるのは、次にやる「置きかたを固定する」ほう。**
    ここでやっているのは、その固定に要る「穴」を出すことと、
    中心が外れたフレームを直すこと。
  */
  const fitToHole = useMemo<Transform>(() => {
    if (!hole) return IDENTITY;
    // フレームは contain で、書き出しの中央に描かれる
    const fw = frame.width * frameBase;
    const fh = frame.height * frameBase;
    // 穴の中心が、画面の中心からどれだけずれているか
    const x = (hole.cx - 0.5) * fw;
    const y = (hole.cy - 0.5) * fh;
    // そこに中心を置いたまま、書き出し全体を覆いきる大きさ
    const needW = EXPORT_SIZE + 2 * Math.abs(x);
    const needH = EXPORT_SIZE + 2 * Math.abs(y);
    if (!photo) return IDENTITY;
    const need = Math.max(needW / photo.width, needH / photo.height);
    if (!Number.isFinite(need) || need <= 0) return IDENTITY;
    return { x, y, scale: need / photoBase, rotation: 0, flipped: false };
  }, [hole, frame, photo, frameBase, photoBase]);

  useEffect(() => {
    setPhotoT(fitToHole);
    setCrop(CENTER);
  }, [photo, fitToHole]);

  /*
    名前を置きはじめる高さ。**穴のすぐ下。**

    アイコンフレームはたいてい輪で、下に飾り帯やリボンが付いている。
    名前はそこに乗る。だから穴の下端から少し下げたところから始める。

    穴が分からないフレームでは、まん中より少し下。
    どちらにしても配る人が指で動かすので、ここは「だいたい当たっていればよい」。
  */
  const plateStartY = useMemo(() => {
    const low = Math.round(EXPORT_SIZE * 0.34);
    if (!hole) return low;
    const fh = frame.height * frameBase;
    const bottom = (hole.cy + hole.ry - 0.5) * fh;
    /*
      下は 0.34 で止める。穴が絵いっぱいのフレームだと、穴の下端は
      まるく切りぬかれる線の外（半径 540 の外）に出てしまう。
      0.34（y=367）なら、丸の中に残る横幅が 790px あるので、名前が収まる。
      上は 0.2 で止める。穴が小さいフレームでも、穴にかぶせない。
    */
    return Math.round(clamp(bottom - 20, EXPORT_SIZE * 0.2, low));
    // フレームを動かすたびに動かしたくはない。置きはじめの値としてだけ読む。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hole, frame, frameBase]);

  /*
    「共有できるか」は navigator.share の有無だけでは分からない。
    パソコンの Chrome は share を持っているのに、画像ファイルは渡せない。
    実際に PNG のファイルを1つ作って、それを渡せるかどうかで判断する。
  */
  useEffect(() => {
    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return;
    try {
      const probe = new File([new Uint8Array(1)], 'probe.png', { type: 'image/png' });
      setCanShare(Boolean(navigator.canShare?.({ files: [probe] })));
    } catch {
      setCanShare(false);
    }
  }, []);

  /*
    iPhone / iPad かどうか。ここで「保存の道」が正反対になる。

      iPhone : 共有シートに「画像を保存」があり、写真アプリに入れる道はそこだけ。
               ダウンロードすると「ファイル」アプリ行きになる。
      Android: 共有シートは Gmail や Instagram に「送る」ためのもので、
               保存の項目が無い。保存できるのはダウンロードのほう。

    実機（Android）で共有シートを開いてもらったら、
    Gmail / Instagram / 画像をコピー / QRコード しか並んでいなかった。
    つまり Android で共有を主役のボタンにするのは、はっきり間違い。
    だから端末を見て、大きいボタンの中身を入れ替える。
  */
  const [isIOS, setIsIOS] = useState(false);
  useEffect(() => {
    const ua = navigator.userAgent || '';
    // iPadOS 13 以降は Macintosh を名乗るので、指で触れるかどうかで見分ける
    const iPadOS = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
    setIsIOS(/iPhone|iPad|iPod/.test(ua) || iPadOS);
  }, []);

  /*
    このページが、ほかのサイトの中に埋めこまれて開かれているか。

    プレビュー用の枠（お試しリンクなど）の中では、ダウンロードも共有も
    止められていることがある。しかも <a download> は例外を投げず、
    ただ何も起きない。検知できるのは「枠の中にいる」という事実だけなので、
    それを見て、はじめから別の道を出す。
  */
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    try {
      setEmbedded(window.self !== window.top);
    } catch {
      // 上の窓を覗けない＝別サイトの枠の中、ということ
      setEmbedded(true);
    }
  }, []);

  /*
    案内は、触れば消える。ただしボタンやスライダーだけで操作する人は
    プレビューに一度も触らないので、いつまでも絵の上に残ってしまう。
    読むには十分な時間だけ出して、あとは自分から引っ込める。
  */
  useEffect(() => {
    if (!active || touched) return;
    const id = setTimeout(() => setTouched(true), 6000);
    return () => clearTimeout(id);
  }, [active, touched]);

  /* --------------- 描画 --------------- */

  /*
    withPlate … 名前を描くか。

    ふだんは描く。描かないのは**これ一枚でアイコンになる絵を配るとき**だけ。
    配る人の名前を焼いたまま渡すと、もらった人が自分の名前を打った瞬間に
    名前が2つ重なる。配るのは「名前の無いアイコン」と「名前の置き場所」で、
    打つ字はもらった人が決める。
  */
  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, size: number, withOverlay: boolean, withPlate = true) => {
      const k = size / EXPORT_SIZE;
      ctx.clearRect(0, 0, size, size);
      ctx.imageSmoothingQuality = 'high';

      /*
        すきまの色。写真を小さくすると、まわりが透明のままになる。
        透明の PNG は SNS に上げると黒や白で埋められることがあるので、
        自分で決められるようにしておく。
      */
      const fill = GAP_FILL[gap];
      if (fill) {
        ctx.save();
        ctx.fillStyle = fill;
        if (round) {
          ctx.beginPath();
          ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillRect(0, 0, size, size);
        }
        ctx.restore();
      }

      const drawLayer = (
        img: ImageBitmap,
        base: number,
        tr: Transform,
        cut: Shape = 'fill',
        cropAt: Crop = CENTER,
      ) => {
        const w = img.width * base * tr.scale * k;
        const h = img.height * base * tr.scale * k;
        ctx.save();
        ctx.translate(size / 2 + tr.x * k, size / 2 + tr.y * k);
        ctx.rotate((tr.rotation * Math.PI) / 180);
        if (tr.flipped) ctx.scale(-1, 1);
        // 切り抜きは回転のあとに掛ける。写真をかたむけたら、まるも一緒にかたむく。
        clipToShape(ctx, w, h, cut);
        /*
          窓は原点に置いたまま、**写真のほうをずらす**。

          ここが以前との違い。前は写真も窓も原点にあったので、両者が
          固く結ばれていて、窓の中身を選べなかった。写真だけを動かせば、
          窓はフレームの穴に座ったまま、中身だけが変わる。

          切りぬかない（そのまま）ときは窓が無いので、ずらす意味も無い。
          動かすと「写真をうごかす」と同じことを2か所でやることになる。
        */
        const off = cut === 'fill' ? CENTER : cropOffset(w, h, cropAt);
        ctx.drawImage(img, -w / 2 - off.x, -h / 2 - off.y, w, h);
        ctx.restore();
      };

      // 写真が無いときは、フレームの絵だけでアイコンになっている
      if (photo) drawLayer(photo, photoBase, photoT, shape, crop);
      drawLayer(frame, frameBase, frameT);
      // 名前はフレームの上。フレームの絵に描いてある板の上に乗る字なので。
      if (withPlate && plate) drawPlate(ctx, size, k, plate, plateText);

      if (withOverlay && round) {
        // 丸く切り抜いたときに消える範囲を、うすく暗くして見せる。
        // 四角と円を1つのパスにして even-odd で塗ると、円の内側だけが抜ける。
        ctx.save();
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.beginPath();
        ctx.rect(0, 0, size, size);
        ctx.moveTo(size, size / 2);
        ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
        ctx.fill('evenodd');

        // 切り取り線。どこで切られるかを線でも示す。
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2 - 1, 0, Math.PI * 2);
        ctx.setLineDash([size / 60, size / 60]);
        ctx.lineWidth = Math.max(1.5, size / 320);
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.stroke();
        ctx.restore();
      }
    },
    [photo, frame, photoBase, frameBase, photoT, frameT, round, gap, shape, crop, plate, plateText],
  );

  /*
    描く中身は毎回変わるが、「次のフレームで描く」という予約そのものは
    使いまわす。ここを分けないと、こういう事故が起きる:

      1フレームの間に指が2回動くと、2回めの更新で予約が取り消され、
      しかも「予約中」の印が残る。以後この画面は永久に描き直されない。

    実際その状態になっていて、素早くドラッグしたあとはスライダーも
    反転ボタンも矢印キーも、見た目が何も変わらなくなっていた。

    予約は1つだけ持ち、中身は毎回いちばん新しい paint を読みにいく。
    こうすると、まとめられたフレームでも必ず最新の状態が描かれる。
  */
  const paintRef = useRef(paint);
  paintRef.current = paint;

  const scheduleRender = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      // 隠れている（幅0）ときに描くと、1px のキャンバスが残ってしまう
      if (rect.width < 1) return;
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const size = Math.max(1, Math.round(rect.width * dpr));
      if (canvas.width !== size) {
        canvas.width = size;
        canvas.height = size;
      }
      /*
        動かせる人と、動かせない人で、見せるものを変える。

        ── 動かせる人：四角のまま、切られる範囲を点線と覆いで見せる ──

        「ここで切られますよ、だから中へ寄せてください」という道具の印。
        見ながら直せる人には、これがいちばん親切。

        ── 動かせない人：切ったあとの姿そのものを見せる ──

        まるく切りぬくかどうかは配る人が決めていて、写真も名前も動かせない。
        直しようが無い人に点線を見せても、道具の顔をした絵になるだけ。

        ただし覆いを外すだけだと、**消える四隅が明るいまま残る。**
        保存すると消える部分を、消えない顔で見せることになる。
        見るだけの絵なら、保存したものと同じ形にして見せる。
      */
      const ctx = get2d(canvas);
      paintRef.current(ctx, size, movable);
      if (!movable && round) {
        ctx.globalCompositeOperation = 'destination-in';
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
      }

      /*
        シーンの見本も、同じ1フレームの中で描く。
        別に予約すると、本体と1フレームずれて「さっきの絵」が残る。

        いちばん大きくて 96px なので、3枚足しても描く手間はほとんど増えない。
        目印（overlay）は出さない。小さすぎて、切り取り線が絵を潰してしまう。
      */
      for (const [i, scene] of SCENES.entries()) {
        const c = sceneRefs.current[i];
        if (!c) continue;
        const px = Math.max(1, Math.round(scene.size * dpr));
        if (c.width !== px) {
          c.width = px;
          c.height = px;
        }
        paintRef.current(get2d(c), px, false);
      }

      /*
        「写真の上」の地。ステップ1で選んだ写真を、帯いっぱいに敷く。

        ぼかさない。ぼかすと平らな色に近づいてしまい、
        「模様のある地でも輪郭が立つか」という肝心のところが見えなくなる。

        暗い膜だけかける。実際のコメント欄も、文字を読ませるために
        映像の上へ半透明の膜を敷いている。そこは真似ではなく、同じ理屈。
      */
      const bg = sceneBgRef.current;
      if (bg) {
        const r = bg.getBoundingClientRect();
        if (r.width >= 1) {
          const bw = Math.max(1, Math.round(r.width * dpr));
          const bh = Math.max(1, Math.round(r.height * dpr));
          if (bg.width !== bw || bg.height !== bh) {
            bg.width = bw;
            bg.height = bh;
          }
          const g = get2d(bg);
          const cover = photo ? Math.max(bw / photo.width, bh / photo.height) : 1;
          const w = (photo?.width ?? bw) * cover;
          const h = (photo?.height ?? bh) * cover;
          g.clearRect(0, 0, bw, bh);
          if (photo) g.drawImage(photo, (bw - w) / 2, (bh - h) / 2, w, h);
          g.fillStyle = 'rgba(0,0,0,0.42)';
          g.fillRect(0, 0, bw, bh);
        }
      }

      /*
        「他の人と並んだとき」の自分。コメント欄と同じ 40px。

        実際のコメント欄で、アイコンが単独で見られることはない。
        上下に他の人のアイコンが並んでいて、その中で埋もれるかどうかは、
        1つだけ見ていても分からない。
      */
      const row = rowRef.current;
      if (row) {
        const px = Math.max(1, Math.round(ROW_SIZE * dpr));
        if (row.width !== px) {
          row.width = px;
          row.height = px;
        }
        paintRef.current(get2d(row), px, false);
      }

      /*
        隣に並ぶ見本。

        中身が変わらない絵なので、画素の数が変わったときだけ描き直す
        （はじめて出たとき、端末の解像度が変わったとき）。
        毎フレーム描き直しても軽いが、動かないものを動く場所に置かない。
      */
      for (let i = 0; i < PEER_LOOKS.length; i++) {
        const el = peerRefs.current[i];
        if (!el) continue;
        const px = Math.max(1, Math.round(ROW_SIZE * dpr));
        if (el.width === px) continue;
        el.width = px;
        el.height = px;
        drawPeerIcon(get2d(el), px, PEER_LOOKS[i]);
      }
    });
    // movable と round は、上の「見るだけの絵」の切りぬきが読む。
    // ここに書かないと古い値のまま固まる（いまは動かない値だが、固めない）。
  }, [photo, movable, round]);

  // 中身が変わったら描き直す。
  // active が立った直後はまだ display:none のままなので、
  // レイアウトが確定してからもう一度描く。
  useEffect(() => {
    if (!active) return;
    scheduleRender();
    const id = requestAnimationFrame(() => scheduleRender());
    return () => cancelAnimationFrame(id);
  }, [paint, active, scheduleRender, movable]);

  /*
    地を切り替えたときと、畳んであるものを開いたとき、描き直す。

    paint は地の種類も、開いているかどうかも見ていないので、
    切り替えただけでは再描画が走らない。しかも「写真の上」の地も、
    並べて見るアイコンも、そのとき初めて生まれる要素なので、
    その場では幅がまだ 0 のことがある。だから次のフレームでもう一度描く。

    2つは別々に書いていたが、同じ形の同じ話なので1つにまとめた。
    （はじめ、地が真っ黒のままなのに気づかず、検証で拾った穴）
  */
  useEffect(() => {
    scheduleRender();
    const id = requestAnimationFrame(() => scheduleRender());
    return () => cancelAnimationFrame(id);
  }, [sceneBg, feedOpen, scheduleRender]);

  useEffect(() => {
    const onResize = () => scheduleRender();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [scheduleRender]);


  /*
    打った字が、その字体で描ける状態になるまで待つ。

    ── ここを飛ばすと、静かに壊れる ──

    canvas の `fillText` は、字体がまだ無くても**黙って代わりの字体で描く**。
    例外も出ない。画面では間に合って見えることさえある。それでも
    **保存した PNG だけ字体が違う**ということが起きて、しかも気づけない。

    前に踏んだ「覚え直すと置きかたが落ちる」とまったく同じ形
    —— 静かに壊れて、次に開いたときだけ分かる種類の不具合。

    だから「間に合ったか」を持っておいて、**間に合うまで保存させない**。
    字が変わるたびに見る。新しい字は新しい切れ端を要るので、
    一度間に合ったからといって、次の字が描けるとは限らない。
  */
  useEffect(() => {
    const name = plateText.trim();
    if (!plate || !name) {
      setFontReady(true);
      return;
    }
    let alive = true;
    setFontReady(false);
    void platefontReady(plate.font, name).then((ok) => {
      if (!alive) return;
      setFontReady(ok);
      // 字体が届いても paint の中身は変わらないので、ここから描き直す
      scheduleRender();
    });
    return () => {
      alive = false;
    };
  }, [plate?.font, plateText, scheduleRender]);

  // 予約の片づけは、この部品が消えるときだけ。
  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    },
    [],
  );

  /* --------------- 指の操作 --------------- */

  // 表示の1pxが書き出しの何pxにあたるか
  const displayToExport = () => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? EXPORT_SIZE / rect.width : 1;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    setTouched(true);
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) gesture.current = readGesture();
  };

  const readGesture = () => {
    const [a, b] = [...pointers.current.values()];
    return {
      dist: Math.hypot(b.x - a.x, b.y - a.y),
      angle: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
    };
  };

  /*
    窓をずらす。画面上で動かした距離を、−1〜1 の比に直す。

    動かせる幅は「長いほうの辺 − 短いほうの辺」の半分しかない。
    そこを 1 として割るので、指の動きと窓の動きが 1対1 で対応する。
    余地の無い向き（正方形の写真、短いほうの辺）は割る数が 0 になるので、
    そこは動かさない。0 で割って NaN を入れると、絵が丸ごと消える。
  */
  const nudgeCrop = (dxDisplay: number, dyDisplay: number) => {
    // 写真が無ければ窓も無い
    if (!photo) return;
    const ratio = displayToExport();
    const w = photo.width * photoBase * photoT.scale;
    const h = photo.height * photoBase * photoT.scale;
    const s = Math.min(w, h);
    const rangeX = (w - s) / 2;
    const rangeY = (h - s) / 2;
    setCrop((c) => ({
      x: rangeX > 0 ? clamp(c.x - (dxDisplay * ratio) / rangeX, -1, 1) : c.x,
      y: rangeY > 0 ? clamp(c.y - (dyDisplay * ratio) / rangeY, -1, 1) : c.y,
    }));
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, next);
    const ratio = displayToExport();

    if (pointers.current.size >= 2) {
      const g = readGesture();
      const start = gesture.current;
      if (start) {
        const scaleBy = start.dist > 4 ? g.dist / start.dist : 1;
        let dAngle = g.angle - start.angle;
        if (dAngle > 180) dAngle -= 360;
        if (dAngle < -180) dAngle += 360;
        setT((t0) => ({
          ...t0,
          x: t0.x + (g.cx - start.cx) * ratio,
          y: t0.y + (g.cy - start.cy) * ratio,
          scale: clamp(t0.scale * scaleBy, 0.15, 8),
          rotation: t0.rotation + dAngle,
        }));
      }
      gesture.current = g;
      return;
    }

    if (target === 'crop') {
      /*
        指で写真をずらす向きに合わせる。下へ引けば写真が下がり、
        窓には上のほうが入る。窓を動かすのではなく写真を動かす感覚にする。
      */
      nudgeCrop(next.x - prev.x, next.y - prev.y);
      return;
    }

    setT((t0) => ({
      ...t0,
      x: t0.x + (next.x - prev.x) * ratio,
      y: t0.y + (next.y - prev.y) * ratio,
    }));
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
  };

  const onWheel = (e: React.WheelEvent) => {
    setT((t0) => ({
      ...t0,
      scale: clamp(t0.scale * (e.deltaY < 0 ? 1.08 : 1 / 1.08), 0.15, 8),
    }));
  };

  /*
    矢印キーでの微調整。指では 1px 単位で置けないし、
    パソコンから使う人にはマウスより速い。
  */
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 20 : 4;
    const move = (dx: number, dy: number) => {
      e.preventDefault();
      setTouched(true);
      if (target === 'crop') {
        // キーは画面上の距離で来るので、指と同じ処理に渡す
        nudgeCrop(dx * step, dy * step);
        return;
      }
      setT((t0) => ({ ...t0, x: t0.x + dx * step, y: t0.y + dy * step }));
    };
    if (e.key === 'ArrowLeft') move(-1, 0);
    else if (e.key === 'ArrowRight') move(1, 0);
    else if (e.key === 'ArrowUp') move(0, -1);
    else if (e.key === 'ArrowDown') move(0, 1);
    else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      nudgeScale(1.08);
    } else if (e.key === '-') {
      e.preventDefault();
      nudgeScale(1 / 1.08);
    }
  };

  const nudgeScale = (factor: number) => {
    play('tap');
    setT((t0) => ({ ...t0, scale: clamp(t0.scale * factor, 0.15, 8) }));
  };

  const resetTarget = () => {
    play('back');
    // 写真の「もどす先」は、穴に合わせた場所。初期表示と同じところへ戻す。
    if (target === 'plate') {
      /*
        もどすのは**置き場所だけ**。字体・色・ふちどりはそのまま残す。
        ボタンには「位置をもどす」と書いてある。押したら色まで戻っていた、
        というのは、書いてあることと違うことをしたことになる。
      */
      setPlate((p) =>
        p ? { ...startPlate(plateStartY), font: p.font, color: p.color, edge: p.edge } : p,
      );
      return;
    }
    setT(target === 'frame' ? IDENTITY : fitToHole);
  };

  /* --------------- 書き出し --------------- */

  /*
    withRound … まるく切りぬくか。

    切りぬくのは最後に1回だけ、というのが大事なところ。
    切りぬいた絵をもう一度切りぬくと、ふちの半透明が二度掛かって
    （a が a² になって）輪郭が1画素ぶん欠ける。
    配るのはまだ切っていない絵にして、切るのはもらった人の画面にまかせる。
  */
  const buildBlob = useCallback(async (withPlate = true, withRound = true) => {
    const canvas = createCanvas(EXPORT_SIZE, EXPORT_SIZE);
    const ctx = get2d(canvas);
    paint(ctx, EXPORT_SIZE, false, withPlate);
    if (round && withRound) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.beginPath();
      ctx.arc(EXPORT_SIZE / 2, EXPORT_SIZE / 2, EXPORT_SIZE / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
    }
    return canvasToBlob(canvas, 'image/png');
  }, [paint, round]);

  /*
    ここは「保存したのに写真に入ってこない」を直すための作りになっている。

    iPhone でつまずく理由が2つあった。

    1. navigator.share は、指が離れてから少しの間しか呼べない（ユーザー操作の有効期限）。
       ボタンを押してから PNG を作ると 0.2〜1秒かかるので、その間に期限が切れて
       共有シートが開かない。しかも投げられる例外は「利用者が閉じた」ときと
       見分けがつきにくく、黙って何も起きないように見える。
       → 書き出しずみの画像を先に用意しておき、押した瞬間には待ち時間ゼロで呼ぶ。

    2. <a download> は iOS では「写真」ではなく「ファイル」アプリに入る。
       写真アプリに入れるには、共有シートか、画像の長おし→「写真に追加」しかない。
       → どちらも出す。うまくいかなかったときの逃げ道を必ず1つ残す。
  */

  /** 押した瞬間に使えるよう、先に作ってある書き出し結果 */
  const readyRef = useRef<{ blob: Blob; url: string } | null>(null);
  const [ready, setReady] = useState<{ blob: Blob; url: string } | null>(null);
  const [sheet, setSheet] = useState(false);

  const putReady = useCallback((next: { blob: Blob; url: string } | null) => {
    const prev = readyRef.current;
    readyRef.current = next;
    setReady(next);
    if (prev) URL.revokeObjectURL(prev.url);
  }, []);

  // 画面の中身が変わったら、少し落ち着いてから書き出しておく。
  // 指を動かしている最中に毎回 PNG を作ると重いので、止まってからにする。
  useEffect(() => {
    // 字体が間に合っていないあいだは作らない。作ると代わりの字体で焼ける。
    if (!active || !fontReady) return;
    let alive = true;
    const id = setTimeout(async () => {
      try {
        const blob = await buildBlob();
        if (!alive) return;
        putReady({ blob, url: URL.createObjectURL(blob) });
      } catch {
        /* 用意できなくても、押したときに作り直すので黙っておく */
      }
    }, 500);
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [buildBlob, active, putReady, fontReady]);

  useEffect(() => () => putReady(null), [putReady]);

  const makeFile = (blob: Blob) =>
    new File([blob], timestampName('icon', 'png'), { type: 'image/png' });

  /** 共有シートを開く。待ち時間ゼロで呼べるときだけ成功する。 */
  const shareNow = (blob: Blob) => {
    const file = makeFile(blob);
    if (!navigator.canShare?.({ files: [file] })) return false;
    navigator
      .share({ files: [file] })
      .then(() => {
        play('done');
        /*
          共有できた＝保存できた、とは限らない。
          iPhone の共有シートには「画像を保存」があるので保存の道になるが、
          Android の共有シートは Gmail や Instagram に送るだけで、保存の項目が無い。
          Android で「保存しました」と出すのは嘘になるので、そこは黙っておく。
        */
        if (isIOS) setSaved(true);
      })
      .catch((e: unknown) => {
        // 利用者が閉じただけなら、何も言わない。
        // それ以外（期限切れなど）は行き止まりなので、逃げ道を出す。
        if ((e as { name?: string })?.name !== 'AbortError') setSheet(true);
      });
    return true;
  };

  /** いちばん大きいボタン。ここが「携帯に入れる」入り口。 */
  const saveToPhone = async () => {
    const warm = readyRef.current;
    if (warm && canShare && shareNow(warm.blob)) return;

    // 用意が間に合っていない、または共有できない端末。作ってから逃げ道を出す。
    setBusy(true);
    try {
      const blob = warm?.blob ?? (await buildBlob());
      if (!warm) putReady({ blob, url: URL.createObjectURL(blob) });
      play('done');
      setSheet(true);
    } catch {
      play('error');
    } finally {
      setBusy(false);
    }
  };

  /** 逃げ道の画面を開く。共有は試さず、長おしで保存できる形をそのまま見せる。 */
  const openSheet = async () => {
    play('tap');
    if (readyRef.current) {
      setSheet(true);
      return;
    }
    setBusy(true);
    try {
      const blob = await buildBlob();
      putReady({ blob, url: URL.createObjectURL(blob) });
      setSheet(true);
    } catch {
      play('error');
    } finally {
      setBusy(false);
    }
  };

  /** ファイルとして落とす。パソコンと Android はこれで保存できる。 */
  const downloadNow = async () => {
    setBusy(true);
    try {
      const blob = readyRef.current?.blob ?? (await buildBlob());

      /*
        埋めこみの枠の中では、ダウンロードそのものが止められる。
        <a download> は例外を投げずに、ただ何も起きない。
        「保存できました」と出したうえで1枚も落ちてこないのが、いちばん悪い。
        ここでは嘘をつかず、その場で保存できる形（長おしできる画像）を出す。
      */
      if (embedded) {
        if (!readyRef.current) putReady({ blob, url: URL.createObjectURL(blob) });
        play('done');
        setSheet(true);
        return;
      }

      downloadBlob(blob, timestampName('icon', 'png'));
      play('done');
      setSaved(true);
    } catch {
      play('error');
    } finally {
      setBusy(false);
    }
  };

  /*
    とうめいにしたフレームを、そのまま渡せるようにする。

    ── なぜ「保存」だけでは足りなかったか ──

    ここは downloadBlob だけを呼んでいた。つまり自分の端末に落とすことしかできない。
    ところが、フレームは**人に渡したくなるもの**。せっかく背景を抜いたのだから、
    友だちにも同じフレームを使ってほしい、というのは自然な流れ。

    そして iPhone では、ダウンロードは「写真」ではなく「ファイル」アプリに入る。
    そこから人に送るには、ファイルアプリを開いて探して共有し直すことになる。
    共有シートに載せれば、LINE でも AirDrop でも1回で渡せる。

    ── なぜ先に作っておくのか ──

    navigator.share は、指が離れてから少しの間しか呼べない。
    押してから PNG を作ると、その間に期限が切れて共有シートが開かない。
    しかも投げられる例外は「利用者が閉じた」と見分けがつきにくく、
    黙って何も起きないように見える（本体の保存で踏んだのと同じ穴）。

    フレームは、この画面にいるあいだ**一度も変わらない**。
    写真をどう動かしても、切りぬきをどう変えても、フレームそのものは同じ。
    だから最初に1回だけ作っておけば、押した瞬間には待ち時間ゼロで渡せる。
  */
  const frameReadyRef = useRef<Blob | null>(null);

  useEffect(() => {
    let alive = true;
    frameReadyRef.current = null;
    (async () => {
      try {
        const blob = await bitmapToPngBlob(frame);
        if (alive) frameReadyRef.current = blob;
      } catch {
        /* 用意できなくても、押したときに作り直すので黙っておく */
      }
    })();
    return () => {
      alive = false;
    };
  }, [frame]);

  const frameFileName = () => timestampName('frame_toka', 'png');

  /** 渡すフレームの素。焼きこみは FrameHandoff がやる。 */
  const buildFrameBlob = async () => frameReadyRef.current ?? (await bitmapToPngBlob(frame));

  /*
    「これ一枚でアイコンになる」絵。

    渡すのは**いま見えている仕上がりそのもの**で、透過フレームではない。
    写真もフレームもすきまの色も、ぜんぶ焼いて1枚にする。もらった人の
    画面では、これが「フレーム」の層として置かれる。写真が無くても
    1画素も欠けないので、写真をえらばせる必要がなくなる。

    名前は焼かない（paint の withPlate のところに理由）。
    置き場所も焼かない。すでに仕上がりの大きさで焼けているものを
    もう一度置きなおすと、置きかたが二重に掛かって縮む。
    まるく切りぬくのも、もらった人の画面にまかせる（buildBlob の withRound）。
    二度掛けないので、**配る人の手元と1バイト違わないもの**が出る。
  */
  const buildWholeBlob = async () => ({ blob: await buildBlob(false, false), hole: null });

  return (
    /*
      card--studio：広い画面でだけ、本文の列より広く出るカード。
      ほかのカード（写真をえらぶ・背景をけす）は今までのままにしたいので、
      --page は動かさず、このカード1枚だけを広げる。
    */
    <div className="card card--studio">
      <div className="card__head">
        <span className="card__num">3</span>
        {/*
          写真が無いときは「位置をあわせる」ことが無い。
          絵はもう出来あがっていて、することは名前を打って保存するだけ。
        */}
        <h2 className="card__title">{photo ? '位置をあわせる' : plate ? '名前を入れる' : '保存する'}</h2>
      </div>
      <p className="card__hint">
        {photo ? (
          <>
            写真は<b>指でつまんで動かせます</b>
            {lock
              ? '。大きさは、下のボタンやスライダーでも変えられます。'
              : '。大きさとかたむきは、下のボタンやスライダーでも変えられます。'}
            {round ? '暗いところは、まるく切りぬかれる部分です。' : ''}
          </>
        ) : (
          <>
            この絵は<b>これ一枚でアイコンになります</b>。写真は要りません。
            {plate ? '下に名前を入れて、保存してください。' : 'そのまま保存してください。'}
          </>
        )}
      </p>

      {/*
        もらったフレームだと言うのは、ここ1か所でいい。

        触れない項目は画面から消してあるので、探して迷うことは無い。
        代わりに「なぜ少ないのか」が分からなくなるので、理由を1行置く。
        できないことではなく、**できること**を書く。
      */}
      {lock && (
        <Note tone="ok">
          <span>
            <b>
              {givenName ? `もらったフレーム：${givenName}` : 'もらったフレームです。'}
            </b>
            <br />
            見え方は配った人が決めています。そろうように作られているので、
            {photo ? (
              <>
                <b>写真の位置と大きさ</b>だけ決めてください。
              </>
            ) : plate ? (
              <>
                <b>名前</b>だけ決めてください。
              </>
            ) : (
              <>そのまま保存できます。</>
            )}
          </span>
        </Note>
      )}

      {/*
        もらったフレームについて知らせる口。

        押しどころにはしない（強調色は「画像をほぞんする」の1か所だけ）。
        それでも、**このフレームを見ている人の画面**に無ければ意味が無い。
        権利の連絡は、たいていフレームを見た人から来る。
      */}
      {lock && SHARE_ON && (
        <p className="card__hint" style={{ marginTop: -6 }}>
          <a href={CONTACT_URL} target="_blank" rel="noopener noreferrer">
            このフレームについて知らせる
          </a>
          （いまのURLを一緒に書いてください）
        </p>
      )}

      {/*
        プレビューとつまみを入れる箱。

        ── なぜ囲うだけのものを足したか ──

        せまいときは、ただの縦並び（この箱は何もしない）。
        広いときだけ、CSS が中を**2列**にする。左にプレビュー、右につまみ。

        パソコンのほうが携帯より手ぜまだった。実測で、貼り付いた台の下に
        残る高さは 1440×830 で 342px、390×844 で 442px。プレビューは列の幅に
        つれて大きくなるのに、ノートパソコンの画面は縦が短いから。
        そして横には 962px 空いていた。だから縮めるのではなく、空いた横を使う。

        囲うのを CSS だけで済ませられない（この上に出る案内の数が
        もらったフレームかどうかで変わるので、grid の自動配置では当てられない）。
      */}
      <div className="studio">
      {/*
        左に入れるもの：大きいプレビューと、その下の「小さいときの見えかた」。
        2つを1つの箱に入れてあるのは、台が貼り付いて動ける範囲が
        **この箱の高さ**になるから。箱は右のつまみと同じ高さまで伸びるので、
        台はつまみの最後まで付いて来られる。囲わずに台だけ左に置くと、
        動ける範囲がプレビュー1つぶんになって、すぐ上に消える。
      */}
      <div className="studio__left">
      {/*
        プレビューを画面に貼り付けておくための台。

        貼り付けるのは中の .stage だが、画面が短いと .stage は正方形のまま
        幅を詰める。詰めたぶん左右に余白ができて、そこを下の中身が
        流れていくのが見える（実際、短い画面で「写真のかたち」のボタンが
        プレビューの横から覗いていた）。

        だから台のほうを列いっぱいに広げて、不透明にする。
        カードの左右の余白まで広げているのは、そこまで覆わないと端が漏れるから。
      */}
      <div className="stage-dock">
        {/*
          動かす相手がいないときは、ただの絵にする。

          「これ一枚でアイコンになる」と配られたものには写真が無く、
          名前の置き場所も配る人が決めている。もらった人が動かせるものが
          1つも無いので、つかめる顔をしていると**つかんでも何も起きない**。
          道具の顔をやめて、見るだけの絵にする。
        */}
        {movable ? (
        <div
          className="stage"
          tabIndex={0}
          role="application"
          aria-label={`${
            target === 'crop'
              ? '切りぬく場所'
              : target === 'photo'
                ? '写真'
                : target === 'plate'
                  ? '名前'
                  : 'フレーム'
          }の位置あわせ。矢印キーで動かせます`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={onPointerUp}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
        >
          <canvas ref={canvasRef} />

          {/*
            触るまでは、何ができるかを大きく出しておく。触ったら邪魔なので消す。

            ── 名前を置いているときは、上に出す ──

            札はどちらも絵の下のほうに出る。名前の置きはじめも絵の下
            （穴のすぐ下）なので、**いま動かしているものが札で隠れる**。
            携帯だと絵が 324px しかないので、ちょうど重なる。
            名前を動かしているあいだだけ、札を上へ移す。
          */}
          {grabbed ? (
            /* つまみを引いているあいだは、それが最優先。数字ごと出す */
            <span
              className={target === 'plate' ? 'stage__hint stage__hint--top' : 'stage__hint'}
              /* 引くたびに読み上げが割りこまないように、札は目で見るだけのもの */
              aria-hidden="true"
            >
              {grabbed}
            </span>
          ) : !touched ? (
            <span className={target === 'plate' ? 'stage__coach stage__coach--top' : 'stage__coach'}>
              <IconMove size={20} />
              指でうごかす／2本でひろげて大きさ
            </span>
          ) : (
            <span className={target === 'plate' ? 'stage__hint stage__hint--top' : 'stage__hint'}>
              {target === 'crop'
                ? '切りぬく場所をあわせています'
                : target === 'photo'
                  ? '写真をうごかしています'
                  : target === 'plate'
                    ? '名前をうごかしています'
                    : 'フレームをうごかしています'}
            </span>
          )}
        </div>
        ) : (
          /* 見るだけの絵。つかめる顔をしていないので、札も出さない */
          <div className="stage stage--still">
            <canvas ref={canvasRef} />
          </div>
        )}
      </div>

      {/*
        小さいときの見えかた。

        置き場所は、大きいプレビューのすぐ下。ここが見比べる場所だから。
        保存ボタンのそばに置くと、調整が全部終わったあとになってしまい、
        「直そう」と思っても戻る道が長い。
      */}
      <div className="scenes" data-bg={sceneBg}>
        {/* 「写真の上」のときだけ、地に写真を敷く */}
        {sceneBg === 'photo' && (
          <canvas className="scenes__bg" ref={sceneBgRef} aria-hidden="true" />
        )}
        <div className="scenes__head">
          <span className="scenes__title">小さいときの見えかた</span>
          {/*
            3つを順に回す。ステップ2の「下じき」と同じ操作にしてある。
            並べて置くより、押すところが1つで済む。
          */}
          <button
            type="button"
            className="scenes__swap"
            onClick={() => {
              play('tap');
              setSceneBg((b) => NEXT_BG[b]);
            }}
          >
            地：{BG_LABEL[sceneBg]}
          </button>
        </div>
        <div className="scenes__row">
          {SCENES.map((scene, i) => (
            <div className="scenes__item" key={scene.id}>
              <canvas
                className="scenes__canvas"
                ref={(el) => {
                  sceneRefs.current[i] = el;
                }}
                style={{ width: scene.size, height: scene.size }}
                aria-hidden="true"
              />
              <span className="scenes__label">{scene.label}</span>
            </div>
          ))}
        </div>

        {/*
          他の人と並んだとき。既定では畳んでおく（FEED のところに理由）。
          見出しは「開くと何が分かるか」ではなく、問いそのものにしてある。
          開かない人にも、その問いがあることだけは残るように。
        */}
        <div className="scenes__more">
          <button
            type="button"
            className="scenes__more-btn"
            aria-expanded={feedOpen}
            onClick={() => {
              play('tap');
              setFeedOpen((v) => !v);
            }}
          >
            <IconChevron className="scenes__more-chev" size={16} />
            コメント欄で、他の人と並べてみる
          </button>

          {feedOpen && (
            <>
              <ul className="feed" aria-hidden="true">
                {FEED.map((row, i) => (
                  <li className="feed__row" key={i} data-last={row.last}>
                    {row.peer === null ? (
                      <canvas
                        className="feed__icon feed__icon--me"
                        ref={rowRef}
                        style={{ width: ROW_SIZE, height: ROW_SIZE }}
                      />
                    ) : (
                      <canvas
                        className="feed__icon feed__icon--peer"
                        ref={(el) => {
                          peerRefs.current[row.peer] = el;
                        }}
                        style={{ width: ROW_SIZE, height: ROW_SIZE }}
                      />
                    )}
                    {/*
                      文字の場所。文字そのものは書かない。
                      名前や台詞を書いた時点で、どこかの画面の再現になる。
                    */}
                    <span className="feed__lines">
                      <span
                        className="feed__bar feed__bar--name"
                        style={{ width: `${row.name}%` }}
                      />
                      <span className="feed__bar" style={{ width: `${row.text}%` }} />
                    </span>
                  </li>
                ))}
              </ul>
              <p className="scenes__strip-label">上から2番目が、あなたのアイコンです</p>
            </>
          )}
        </div>
      </div>

      </div>
      {/* ↑ .studio__left のおわり */}

      <div className="spacer" />

      <div className="stack">
        {/*
          指で動かす相手。

          「切りぬく場所」は、かたちを選んでいるときだけ出す。
          切りぬかないときは窓が無いので、選んでも何も起きない選択肢になる。
          押して何も起きないものを並べない。
        */}
        {/*
          配った人が見た目を決めているときは、フレームを動かせない。
          動かせるものが写真しか無いのに切り替えを出すと、
          押して何も起きない選択肢になる。
        */}
        {/*
          名前は、ここに1つ足すだけで置けるようになる。

          指でうごかす・±・まわす・大きさのつまみは、
          もう全部ここを通っている（plateT の adapter）。
          **新しい操作を1つも作らない。**覚えることが増えない。
        */}
        {!lock && (
        <Segmented<Target>
          ariaLabel="うごかすもの"
          value={target}
          onChange={setTarget}
          options={[
            { value: 'photo', label: shape === 'fill' && !plate ? '写真をうごかす' : '写真' },
            { value: 'frame', label: shape === 'fill' && !plate ? 'フレームをうごかす' : 'フレーム' },
            ...(shape === 'fill' ? [] : [{ value: 'crop' as Target, label: '切りぬく場所' }]),
            ...(plate ? [{ value: 'plate' as Target, label: '名前' }] : []),
          ]}
        />
        )}

        {/*
          写真まわりのつまみは、**写真があるときだけ**。

          「これ一枚でアイコンになる」と印を付けて配られたものには、
          重ねる写真が無い。それでも ±・まわす・大きさ・かたむき・
          写真のかたちを並べると、押しても何も起きないものが6つ並ぶ。
          もらった人がすることは、名前を打って保存するだけ。
        */}
        {photo && (
          <>
        <div className="btn-row">
          <Button
            variant="icon"
            onClick={() => nudgeScale(1 / 1.12)}
            aria-label="小さくする"
            sound={null}
          >
            <IconMinus />
          </Button>
          <Button
            variant="icon"
            onClick={() => nudgeScale(1.12)}
            aria-label="大きくする"
            sound={null}
          >
            <IconPlus />
          </Button>
          <Button
            variant="icon"
            onClick={() => {
              play('tap');
              setT((t0) => ({ ...t0, rotation: t0.rotation + 15 }));
            }}
            aria-label="15度まわす"
            sound={null}
          >
            <IconRotate />
          </Button>
          {/*
            左右反転は、名前には効かない（字をひっくり返しても読めなくなるだけ）。
            押して何も起きないボタンを並べないので、そのときだけ消す。
          */}
          {target !== 'plate' && (
            <Button
              variant="icon"
              onClick={() => {
                play('toggleOn');
                setT((t0) => ({ ...t0, flipped: !t0.flipped }));
              }}
              aria-label="左右を反転する"
              title="左右反転"
              sound={null}
            >
              <IconFlip />
            </Button>
          )}
          <Button variant="ghost" onClick={resetTarget} sound={null} style={{ flex: '1 1 110px' }}>
            <IconRefresh size={18} />
            位置をもどす
          </Button>
        </div>

        {/*
          大きさのレールは等比にしてある。

          等間隔だと 100% がレールの 22% のところに来て、
          「小さくする」が左端の 1/5 に押しこめられる。
          枠の内側に写真を収めたい人がいちばん使うのはそこなので、
          狙えないまま「−」を何回も押すことになっていた。
        */}
        <Slider
          onGrab={setGrabbed}
          label={
            target === 'frame'
              ? 'フレームの大きさ'
              : target === 'plate'
                ? '名前の大きさ'
                : '写真の大きさ'
          }
          value={Math.round(t.scale * 100)}
          defaultValue={100}
          min={15}
          max={400}
          curve="geometric"
          onChange={(v) => setT((t0) => ({ ...t0, scale: v / 100 }))}
          format={(v) => `${v}%`}
        />
        {/* かたむきが固定されているなら、つまみごと消す */}
        {(!lock || lock.rotate) && (
          <Slider
            onGrab={setGrabbed}
            label="かたむき"
            value={Math.round(t.rotation)}
            defaultValue={0}
            min={-180}
            max={180}
            onChange={(v) => setT((t0) => ({ ...t0, rotation: v }))}
            format={(v) => `${v}°`}
          />
        )}

        {/*
          写真のかたちと、どこを切りぬくか。

          ── 前に書いたことの訂正 ──

          ここには「この2つは**フレームの見え方**の一部で、配った人が
          決めるべきもの」と書いて、もらった人には出していなかった。
          **間違い。** 切りぬかれるのは配った人のフレームではなく、
          **もらった人自身の写真**。他人が決めていいものではない。

          そのせいで、輪のフレームをもらった人は、自分の写真の角が
          輪の外にはみ出したまま直せなかった。上の lock のところで
          まるを初期値にしたが、それだけでは輪でないフレームで詰まる。
          **戻す道が要る。**

          「どこを切りぬくか」も同じ理由で要る。縦長の写真をまるく抜くと
          残るのはまん中の帯で、全身写真なら顔が落ちる。指でうごかしても
          窓の中身は変わらない（型 Crop の説明）ので、これが唯一の手段。
          切りぬく形を選んだ人にしか出ないので、並ぶ項目は増えない。
        */}
        <div className="field">
          <div className="field__row">
            <span className="field__label">写真のかたち</span>
          </div>
          <Segmented<Shape>
            ariaLabel="写真のかたち"
            value={shape}
            onChange={(v) => {
              play('tap');
              setShape(v);
              /*
                切りぬかない形に戻したら、指の相手も写真に戻す。
                窓が無くなったのに「切りぬく場所」を選んだままだと、
                指で動かしても何も起きない画面になる。
              */
              if (v === 'fill') setTarget((cur) => (cur === 'crop' ? 'photo' : cur));
            }}
            options={[
              { value: 'fill', label: 'そのまま' },
              { value: 'circle', label: 'まる' },
              { value: 'rounded', label: 'かどまる' },
              { value: 'square', label: 'しかく' },
            ]}
          />
          <p className="field__note">
            下じきにする写真そのものを切りぬきます。写真を小さくしてフレームの内側に
            おさめるとき、四角い角がはみ出さなくなります。
          </p>

          {/*
            どこを切りぬくか。

            切りぬきは短いほうの辺にそろえるので、縦長の写真ならまん中の帯が残る。
            全身の写真なら、残るのは胴体で顔は落ちる。そこまでは仕様として正しいが、
            **直す方法が無かった**。窓が写真に固く結ばれていて、指で動かしても
            中身が1画素も変わらなかった（型 Crop の説明に経緯）。

            動かせるのは、長いほうの辺が余っている向きだけ。
            縦長なら たて、横長なら よこ。正方形なら選ぶものが無いので出さない。
            動かない目盛りを置くと、壊れていると思われる。
          */}
          {shape !== 'fill' && !!photo && photo.height > photo.width && (
            <Slider
              onGrab={setGrabbed}
              label="どこを切りぬくか（たて）"
              value={Math.round(crop.y * 100)}
              defaultValue={0}
              min={-100}
              max={100}
              onChange={(v) => setCrop((c) => ({ ...c, y: v / 100 }))}
              format={(v) =>
                v === 0 ? 'まん中' : v < 0 ? `上から ${100 + v}%` : `下から ${100 - v}%`
              }
              note="マイナスで上、プラスで下。写真の外へは出ません。"
            />
          )}
          {shape !== 'fill' && !!photo && photo.width > photo.height && (
            <Slider
              onGrab={setGrabbed}
              label="どこを切りぬくか（よこ）"
              value={Math.round(crop.x * 100)}
              defaultValue={0}
              min={-100}
              max={100}
              onChange={(v) => setCrop((c) => ({ ...c, x: v / 100 }))}
              format={(v) =>
                v === 0 ? 'まん中' : v < 0 ? `左から ${100 + v}%` : `右から ${100 - v}%`
              }
              note="マイナスで左、プラスで右。写真の外へは出ません。"
            />
          )}
        </div>
          </>
        )}

        {/*
          ネームプレート。

          配る人には「置き場所・字体・色」を、もらった人には「名前の欄」だけ。
          線の引きかたは写真のかたちと同じで、**その人のものはその人が決める**。
          名前の字はその人の名前なので、こちらで決めてはいけない。
          置き場所はフレームの絵の一部なので、動かされるとそろわない。

          置き場所そのものは、上の「うごかすもの → 名前」で指で動かす。
          つまみを3本立てるより、絵を見ながら置けるほうが速い。
        */}
        <PlateFields
          plate={plate}
          setPlate={setPlate}
          text={plateText}
          setText={setPlateText}
          startY={plateStartY}
          editable={!lock}
          waiting={!fontReady}
          onMove={lock ? undefined : () => setTarget('plate')}
        />

        {(!lock || lock.gap === null) && (
        <div className="field">
          <div className="field__row">
            <span className="field__label">すきまの色</span>
          </div>
          <Segmented<Gap>
            ariaLabel="すきまの色"
            value={gap}
            onChange={setGap}
            options={[
              { value: 'none', label: 'とうめい' },
              { value: 'white', label: '白' },
              { value: 'black', label: '黒' },
            ]}
          />
          <p className="field__note">
            写真を小さくしたとき、まわりに残るところの色です。とうめいのままだと、
            SNSによっては黒く表示されることがあります。
          </p>
        </div>
        )}

        {(!lock || lock.round === null) && (
          <Toggle
            on={round}
            onChange={(v) => {
              play(v ? 'toggleOn' : 'toggleOff');
              setRound(v);
            }}
            label={round ? 'まるく切りぬく（SNSのアイコン用）' : 'しかくいまま保存する'}
          />
        )}

        {/*
          いちばん大きいボタンは、その端末で「ほんとうに保存できる道」にする。
          iPhone は共有シート、それ以外はダウンロード。
          共有は、保存できない端末では「送る」ための道具として下に置く。
        */}
        {/*
          字体が間に合うまでは、保存させない。

          ここで通すと、**代わりの字体で焼かれた PNG** が出ていく。
          しかも画面では間に合って見えることがあるので、本人は気づけない。
          止めるだけでは意味が分からないので、理由を日本語で置く。
        */}
        {/*
          強調色（note--warn）にはしない。画面で目を引くものは
          「いま押すところ」1か所だけ、というのがこの道具の決まり
          （styles.css の冒頭）。ここを強調すると、押せないものがいちばん目立つ。
        */}
        {!fontReady && (
          <Note>
            <span>
              <IconWarn size={16} /> <b>名前の字体を読み込んでいます。</b>
              <br />
              そろえるために、どの端末でも同じ字で出るようにしています。
              少し待つと保存できます（読み込めないときは、名前を空にすれば保存できます）。
            </span>
          </Note>
        )}

        {/*
          保存だけ、画面の下に貼り付ける（せまい画面のとき）。

          ── なぜ ──

          携帯でこの画面は 2857px あって、保存ボタンは 1876px のところに
          立っていた。つまり**ゴールが画面の外にある**。触って、見て、
          いいなと思ったところで、下まで送らないと保存できない。
          そのうえ下には「つぎにどうする」が続くので、いちど行き過ぎると
          戻ってくることになる。

          ── 増やさない ──

          貼り付けるのは**いまあるボタンそのもの**で、下にもう1つ
          足すのではない。足すと、同じことをする強調色のボタンが
          画面に2つ出る。目を引くものは1か所だけ、というのがこの道具の
          決まり（styles.css の冒頭）。

          ── 連れていかないもの ──

          隣の控えめなボタン（ダウンロード／ほかのアプリに送る）は
          連れていかない。2つ貼り付けると帯が倍の高さになって、
          そのぶんつまみを動かす場所が削れる。下の帯は「いま押すところ」
          1つだけを持つ。
        */}
        {isIOS && canShare ? (
          <>
            <div className="savebar">
              <Button variant="primary" onClick={saveToPhone} disabled={busy || !fontReady}>
                <IconShare size={20} />
                {busy ? '書き出しています…' : '写真アプリにほぞんする'}
              </Button>
            </div>
            <Button variant="ghost" onClick={downloadNow} disabled={busy || !fontReady}>
              <IconDownload size={18} />
              ファイルとしてダウンロード
            </Button>
          </>
        ) : (
          <>
            <div className="savebar">
              <Button variant="primary" onClick={downloadNow} disabled={busy || !fontReady}>
                <IconDownload size={20} />
                {busy ? '書き出しています…' : '画像をほぞんする'}
              </Button>
            </div>
            {canShare && (
              <Button variant="ghost" onClick={saveToPhone} disabled={busy || !fontReady}>
                <IconShare size={18} />
                ほかのアプリに送る（保存ではありません）
              </Button>
            )}
          </>
        )}

        {/* うまくいかなかったときの逃げ道。押しても保存できない人を、ここで拾う。 */}
        <button
          type="button"
          className="link-quiet"
          onClick={openSheet}
          disabled={busy || !fontReady}
        >
          携帯に入ってこないときは
        </button>

        {/*
          「保存できました」と言い切らない。
          こちらから分かるのは「保存をはじめた」ところまでで、
          本当に端末に入ったかどうかは見えない。
          見あたらなかった人が次にどこを押せばいいかを、必ず添える。
        */}
        {saved && (
          <div className="pop">
            <Note tone="ok">
              {isIOS
                ? '保存しました。写真アプリから、この画像をえらんでください。'
                : '保存しました。写真アプリ（ギャラリー）の「ダウンロード」に入っています。'}
              <br />
              見あたらないときは、上の「携帯に入ってこないときは」から保存できます。
            </Note>
            {/*
              ここがこの道具のゴール。3ステップぶん付き合ってもらった相手に、
              最後にひとこと返す場所が無かった。
              案内の中ではなく外に置く。緑の枠の中に絵を入れると、
              「見あたらないときは」の一文が読みにくくなる。
            */}
            <p className="sprite-line sprite-line--center">
              <Sprite name="saved" size={80} />
              <span>できました！おつかれさまでした。</span>
            </p>
          </div>
        )}

        {/*
          保存できた直後には、応援の案内（金額の入口）を出していた。
          決済を外したので、出すものが無い。空いた場所は埋めない。
          保存できた人にいちばん要るのは、次の作業への道であって、お願いではない。
        */}

        {/*
          フレームだけを渡す。

          共有シートが使える端末では、そちらを主にする。
          フレームは人に渡したくなるもので、渡すのに保存を経由させる理由が無い。
          共有シートには保存の項目も入っている（iPhone の「画像を保存」）ので、
          自分の端末に置きたいだけの人も、ここから同じ数の操作で済む。

          使えない端末では、これまでどおり落とす。

          ── とうめいは、渡した先で消えることがある ──

          こちらが渡すのはアルファチャンネル付きの PNG そのもので、
          バイト列は加工されない。壊れるのは**受け取ったアプリの中**。

          多くの SNS・メッセージアプリは、受け取った画像を JPEG に変換する。
          JPEG にアルファチャンネルは無いので、とうめいだったところは
          白か黒で埋まる。銀色の枠のつもりで渡したものが、
          黒い四角になって届く、ということが起きる。

          受け取り側は制御できない。API も無い。
          できるのは**渡す前に伝える**ことだけなので、ボタンのそばに書く。
          注意書きを読ませるためではなく、「写真として送らない」という
          具体的な逃げ道を1つ持って帰ってもらうために置いている。
        */}
        {/*
          渡す道具。**もらった人には出さない。**

          リンクを押して来た人は、配る側ではない。その人がやりたいのは
          自分のアイコンを作ることだけで、ここにあるのは全部よそごと。
          「そろえる」も「リンクを作る」も、押しても意味が分からない。
        */}
        {!lock && (
        <FrameHandoff
          build={async () => ({ blob: await buildFrameBlob(), hole })}
          buildWhole={buildWholeBlob}
          lockDefaults={{ gap, round }}
          framePlacement={{ ...frameT }}
          plate={plate}
          saveLabel="とうめいにしたフレームだけを保存する"
          canShare={canShare}
          disabled={busy}
          fileName={frameFileName}
        />
        )}

        {/*
          次にやりたいことの、いちばん多い順に置く。

          「写真だけ変える」がここに無かった。できることではあって、
          上のステップの丸から1へ戻れば写真だけ選び直せる。
          だが保存し終わってこの位置まで来た人に見えているのは
          「背景けしにもどる」と「さいしょから」だけだった。

          そして「さいしょから」は**フレームを捨てる**。同じフレームで
          もう1枚作りたい人がこれを押すと、いちばん手間のかかる背景けしから
          やり直しになる。できることに押すところが無く、見えているボタンが
          いちばん高くつく道だった。
        */}

        {/*
          つぎにどうする。

          ── もらった人には、道を2つに絞る ──

          「覚えておく」「背景けしにもどる」「さいしょから（フレームも選び直す）」は、
          どれも**自分でフレームを作る人の道**。リンクで来た人にとっては、
          押すと戻れなくなるだけの道になる（フレームはリンクの向こうにあって、
          選び直しようがない）。

          残すのは「写真だけ変える」と、自分でも作ってみたい人のための入口。
        */}
        {fromLink ? (
          <div className="group">
            <p className="group__title">
              <IconRefresh size={15} />
              つぎにどうする
            </p>
            {/*
              写真を使わないアイコンをもらった人には、変える写真が無い。
              押しても写真をえらぶ画面に飛ばされて、えらんでも絵は変わらない。
            */}
            {photo && (
              <>
                <Button variant="ghost" onClick={onChangePhoto} sound="tap">
                  <IconPhoto size={17} />
                  写真だけ変える
                </Button>
                <p className="group__note">
                  同じフレームのまま、べつの写真で作りなおせます。
                </p>
                <div className="spacer" />
              </>
            )}
            <a className="btn btn--ghost" href={TOOL_URL} target="_blank" rel="noopener noreferrer">
              <IconWand size={17} />
              自分でもフレームを作ってみる
            </a>
            <p className="group__note">
              手もちの画像から、配れるフレームを作れます（このツールの入口が開きます）。
            </p>
          </div>
        ) : (
        <div className="group">
          <p className="group__title">
            <IconRefresh size={15} />
            つぎにどうする
          </p>

          {/*
            ── なぜ押させるのか、なぜスイッチなのか ──

            いちばん手間がかかるのは背景けしで、しかも同じフレームは
            何度も使う。次に開いたときにそれが残っていれば、工程が1つ消える。

            ただし黙って残さない。この道具は「画像はこの端末の中だけで
            処理されます」と言っている。端末の外に出ないのは残しても本当だが、
            閉じたあとも残っているのは言っていない話なので、押して決めてもらう。

            ボタンではなくスイッチにしてある。この画面はもう
            「どれを押せばいいか」が問題になっていて、押しどころは
            「画像をほぞんする」1か所に絞ってある（styles.css の冒頭）。
            入と切のあるものをボタンで作ると、状態ごとに別のボタンが要り、
            押すところがまた増える。スイッチなら1つで両方向を持てる。
          */}
          <Toggle on={kept} onChange={onKeepChange} label="このフレームを、この端末に覚えておく" />
          <p className="group__note">
            覚えておくと、次に開いたときフレームをえらぶ画面から呼び出せます。背景けしをやり直さずに済みます。覚えておけるのは1つだけで、切ると消えます。
          </p>

          {/*
            写真を使わないアイコンのときは、この2つとも行き先が無い。
            写真をえらんでも絵は変わらないし、背景けしはもう済んでいる絵を
            もう一度けす画面になる（上のステップの丸も、同じ理由で止めてある）。
          */}
          {photo && (
            <div className="btn-row">
              <Button variant="ghost" onClick={onChangePhoto} sound="tap">
                <IconPhoto size={17} />
                写真だけ変える
              </Button>
              <Button variant="ghost" onClick={onBack} sound="back">
                <IconArrowLeft size={18} />
                背景けしにもどる
              </Button>
            </div>
          )}
          <Button variant="ghost" onClick={onRestart} sound="back">
            さいしょから（フレームも選び直す）
          </Button>
        </div>
        )}
      </div>
      </div>
      {/* ↑ .studio（プレビューとつまみの箱）のおわり */}

      {/*
        「保存したのに携帯に入ってこない」を最後に受けとめる画面。
        iPhone では、画像の長おし →「写真に追加」が唯一たしかな道なので、
        できあがった画像そのものを大きく置いて、そこを長おししてもらう。
      */}
      {sheet && ready && (
        <Sheet
          onClose={() => {
            play('back');
            setSheet(false);
          }}
        >
          <div className="card__head" style={{ marginBottom: 10 }}>
            <h2 className="card__title" style={{ flex: 1 }}>
              携帯にほぞんする
            </h2>
            <Button
              variant="icon"
              aria-label="とじる"
              onClick={() => {
                play('back');
                setSheet(false);
              }}
            >
              <IconX size={20} />
            </Button>
          </div>

          {/*
            埋めこみの枠の中にいると分かっているときは、まずそれを言う。
            「自分の操作が悪かったのかな」と思わせないため。
          */}
          {embedded && (
            <div className="saver__warn">
              <IconWarn size={18} />
              <span>
                いま、このページは<b>ほかのサイトの中で開かれています</b>。
                その場合、ダウンロードが止められて1枚も保存できません。
                下の画像を長おしして保存するか、
                <b>ツールのURLを直接ひらいて</b>ためしてください。
              </span>
            </div>
          )}

          <p className="saver__lede">
            <IconTouch size={20} />
            <span>
              <b>この画像を長おしすると保存できます。</b>
              {isIOS
                ? '出てきたメニューから「写真に追加」または「“写真”に保存」をえらんでください。'
                : '出てきたメニューから「画像をダウンロード」をえらんでください。'}
            </span>
          </p>

          {/* 長おしできる本物の <img>。canvas では長おしのメニューが出ない。 */}
          <img className="saver__image" src={ready.url} alt="できあがったアイコン画像" />

          {/* ここも、その端末で保存になるほうを上に置く */}
          <div className="saver__actions">
            {isIOS && canShare ? (
              <>
                <Button
                  variant="primary"
                  onClick={() => {
                    // 押した瞬間に画像が手元にあるので、共有シートは必ず開く
                    if (!shareNow(ready.blob)) play('error');
                  }}
                >
                  <IconShare size={20} />
                  共有からほぞんする
                </Button>
                <Button variant="ghost" onClick={downloadNow} disabled={busy}>
                  <IconDownload size={18} />
                  ファイルとしてダウンロード
                </Button>
              </>
            ) : (
              <>
                <Button variant="primary" onClick={downloadNow} disabled={busy}>
                  <IconDownload size={20} />
                  ファイルとしてダウンロード
                </Button>
                {canShare && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      if (!shareNow(ready.blob)) play('error');
                    }}
                  >
                    <IconShare size={18} />
                    ほかのアプリに送る（保存ではありません）
                  </Button>
                )}
              </>
            )}
          </div>

          <p className="saver__fine">
            {embedded
              ? '「ダウンロード」は、この枠の中では効かないことがあります。効かなかったときは、上の画像を長おししてください。'
              : isIOS
                ? 'iPhone は「ダウンロード」だと、写真アプリではなく「ファイル」アプリに入ります。写真アプリに入れたいときは、長おしか共有からどうぞ。'
                : 'Android の共有シートには保存の項目がありません。保存したいときは「ダウンロード」か、上の画像の長おしを使ってください。'}
          </p>
        </Sheet>
      )}
    </div>
  );
}

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v));
}
