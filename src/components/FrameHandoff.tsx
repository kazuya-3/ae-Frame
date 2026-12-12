/**
 * フレームを人にわたすところ。
 *
 * ── なぜ部品にしたか ──
 *
 * はじめ、渡す道具を**3つめの画面（位置をあわせる）にだけ**置いていた。
 * そこはアイコンを仕上げる画面で、渡すのはそのついで、と思っていたから。
 *
 * けれど「配りたいだけの人」はアイコンを作らない。枠のフレームを1枚こしらえて、
 * みんなに配る。その人にとって、写真をえらぶのは**要らない作業**でしかない。
 * それなのに、写真を選ばないと背景けしの画面にすら行けず、
 * 位置あわせまで進まないとリンクが作れなかった。
 *
 * 背景をけした時点でフレームは出来ている。**出来た場所で渡せるべき。**
 * だから2つめの画面にも同じものを置けるように、ここへ切り出した。
 *
 * ── 画面ごとに違うところ ──
 *
 * 見え方の固定（すきまの色・まるく切りぬく）は、3つめの画面でしか選べない。
 * 2つめから配る人は選んでいないので、**この道具の既定**をそのまま焼きこむ。
 * 既定はいちばん多くの人に合う値なので、選ばなかった人が損をしない。
 */

import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { play } from '../lib/sound';
import { Button, Note, Slider, Toggle } from './ui';
import { IconDownload, IconShare } from './Icons';
import type { Hole } from '../lib/hole';
import { get2d } from '../lib/image';
import {
  EXPORT_SIZE,
  embedRecipe,
  type Placement,
  type Plate,
  type Recipe,
  type RecipeLock,
} from '../lib/recipe';
import { drawPlate, platefontReady } from '../lib/plate';
import { PlateFields } from './PlateFields';
import { CONTACT_URL, SHARE_ON, frameLink, putFrame } from '../lib/frameApi';

export type Handoff = { blob: Blob; hole: Hole | null };

export function FrameHandoff({
  build,
  buildWhole,
  lockDefaults,
  framePlacement,
  adjustable,
  plate = null,
  setPlate,
  saveLabel,
  canShare = false,
  disabled = false,
  fileName,
}: {
  /** いまのフレームを、透過PNGとして作る。作れなければ null */
  build: () => Promise<Handoff | null>;
  /**
   * 「これ一枚でアイコンになる」を入れたときに配る絵。
   *
   * ── なぜ build() と別なのか ──
   *
   * build() が作るのは**透過フレーム**で、中が抜けている。写真に重ねて
   * もらう前提の絵なので、写真の無い人に渡すと穴があいたまま出る。
   * 一枚で完成しているものを配るなら、渡すのは**仕上がりそのもの**。
   *
   * この画面に仕上がりが無いとき（背景をけす画面）は渡さない。
   * そこで作っているフレームは、それ自体が1枚の絵なので build() でよい。
   */
  buildWhole?: () => Promise<Handoff | null>;
  /** 焼きこむ見え方。この画面で選べないものは、道具の既定を渡す */
  lockDefaults: { gap: RecipeLock['gap']; round: RecipeLock['round'] };
  /**
   * フレームの置き場所。位置あわせの画面は、そこで決めた形をそのまま渡す。
   */
  framePlacement?: Placement;
  /**
   * 置き場所をここで決めさせるか（位置あわせの画面を持たない画面向け）。
   *
   * ── なぜ要るのか ──
   *
   * 背景けしの画面から配る人には、**フレームの大きさを決める手段が無かった。**
   * 配るだけの人ほどこの画面から配るのに、いちばん決めたい「どのくらいの
   * 大きさで出るか」だけ決められない、という穴になっていた。
   *
   * 重ねる写真はまだ無いので、**四角の中でフレームがどう座るか**だけを見せる。
   * それで「大きすぎる／小さすぎる」は判断できる。
   */
  adjustable?: { source: () => ImageData | null };
  /**
   * 名前を置くところ。焼きこむのはここ。
   *
   * 決める場所は画面によって違う。位置あわせの画面は**絵の上で**決めて
   * ここへ渡してくるだけ。背景けしの画面にはその絵が無いので、
   * `setPlate` も受け取って、下の見本の上で決めさせる。
   */
  plate?: Plate | null;
  setPlate?: Dispatch<SetStateAction<Plate | null>>;
  /** 保存ボタンの文言。画面ごとに言いかたが違うので、呼ぶ側が決める */
  saveLabel: string;
  canShare?: boolean;
  disabled?: boolean;
  fileName: () => string;
}) {
  const [lockOnShare, setLockOnShare] = useState(false);
  /** これ一枚でアイコンになる（もらった人に写真を要らせない） */
  const [wholeIcon, setWholeIcon] = useState(false);
  const [frameName, setFrameName] = useState('');
  const [link, setLink] = useState('');
  const [linking, setLinking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  /** この画面で決めた置き場所。位置あわせの画面から来たときは使わない */
  const [scale, setScale] = useState(1);
  /*
    見本の名前。**焼きこまない。**

    配る人は置き場所を決めるために何か打つが、それは下書きであって
    その人の名前ですらない。渡すのは置き場所だけ。
    下書きの字が他人のアイコンに入るのは、いちばん恥ずかしい壊れかた。
  */
  const [plateText, setPlateText] = useState('');
  const previewRef = useRef<HTMLCanvasElement>(null);
  const sourceRef = useRef<ImageBitmap | null>(null);

  /*
    プレビューの元になる絵を取りこむ。

    「そろえる」を入れたときに1回だけ取る。つまみを動かすたびに
    切り抜きをやり直すと、動かすたびに固まる。

    そのあと背景けしの数字を触ると、このプレビューだけ古くなる。
    **配るときは build() で取り直す**ので、出ていくものは必ず最新。
  */
  useEffect(() => {
    if (!lockOnShare || !adjustable) return;
    let alive = true;
    const data = adjustable.source();
    if (!data) return;
    void createImageBitmap(data).then((bmp) => {
      if (alive) {
        sourceRef.current = bmp;
        draw();
      } else bmp.close?.();
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockOnShare, adjustable]);

  /** 四角の中で、フレームがどう座るかを描く */
  const draw = () => {
    const canvas = previewRef.current;
    const bmp = sourceRef.current;
    if (!canvas || !bmp) return;
    const size = canvas.width;
    const ctx = get2d(canvas);
    ctx.clearRect(0, 0, size, size);

    // 下じき。とうめいのところが分かるように市松を敷く
    const cell = size / 12;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        ctx.fillStyle = (x + y) % 2 ? '#ffffff' : '#ececec';
        ctx.fillRect(x * cell, y * cell, cell, cell);
      }
    }
    // すきまの色（受け取った人の画面と同じ条件で見せる）
    const fill = lockDefaults.gap === 'white' ? '#ffffff' : lockDefaults.gap === 'black' ? '#111114' : null;
    if (fill) {
      ctx.save();
      ctx.fillStyle = fill;
      if (lockDefaults.round) {
        ctx.beginPath();
        ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else ctx.fillRect(0, 0, size, size);
      ctx.restore();
    }

    const base = Math.min(size / bmp.width, size / bmp.height);
    const w = bmp.width * base * scale;
    const h = bmp.height * base * scale;
    ctx.drawImage(bmp, (size - w) / 2, (size - h) / 2, w, h);

    // 名前は、フレームの上。もらった人の画面と同じ順で描く
    if (plate) drawPlate(ctx, size, size / EXPORT_SIZE, plate, plateText);

    if (lockDefaults.round) {
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.beginPath();
      ctx.rect(0, 0, size, size);
      ctx.moveTo(size, size / 2);
      ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
      ctx.fill('evenodd');
      ctx.restore();
    }
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(draw, [scale, lockOnShare, lockDefaults.gap, lockDefaults.round, plate, plateText]);

  /*
    見本も、字体が届いてから描き直す。

    ここは保存を止めない。**名前の字は焼きこまれない**ので、間に合わなくても
    出ていくものは壊れない。壊れるのは見本の見え方だけ。
    それでも、置き場所を決める相手が別の字体だと置き場所がずれるので、
    届いたら描き直す。
  */
  useEffect(() => {
    if (!plate || !plateText.trim()) return;
    let alive = true;
    void platefontReady(plate.font, plateText.trim()).then(() => {
      if (alive) draw();
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plate?.font, plateText]);

  /*
    見本の上で、名前を指で動かす。

    つまみ（よこ・たて）を3本立てるより、絵を見ながら置けるほうが速い。
    直感で分かる作りにしたい、というのがこの道具の方針なので、ここもそれに合わせる。
    指で置けない人のために、矢印キーでも同じことができるようにしてある。
  */
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const movePlate = (dx: number, dy: number) =>
    setPlate?.((p) => (p ? { ...p, x: p.x + dx, y: p.y + dy } : p));
  const ratioOf = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 ? EXPORT_SIZE / rect.width : 1;
  };
  const onPlateDown = (e: React.PointerEvent) => {
    if (!plate || !setPlate) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    dragRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPlateMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const ratio = ratioOf(e.currentTarget as HTMLElement);
    movePlate((e.clientX - d.x) * ratio, (e.clientY - d.y) * ratio);
    dragRef.current = { id: d.id, x: e.clientX, y: e.clientY };
  };
  const onPlateUp = (e: React.PointerEvent) => {
    if (dragRef.current?.id === e.pointerId) dragRef.current = null;
  };
  const onPlateKey = (e: React.KeyboardEvent) => {
    if (!plate) return;
    const step = e.shiftKey ? 40 : 8;
    const go = (dx: number, dy: number) => {
      e.preventDefault();
      movePlate(dx * step, dy * step);
    };
    if (e.key === 'ArrowLeft') go(-1, 0);
    else if (e.key === 'ArrowRight') go(1, 0);
    else if (e.key === 'ArrowUp') go(0, -1);
    else if (e.key === 'ArrowDown') go(0, 1);
  };

  /** 焼きこむ置き場所。位置あわせの画面から来たものが優先 */
  const placement: Placement | undefined = framePlacement
    ? framePlacement
    : adjustable
      ? { x: 0, y: 0, scale, rotation: 0, flipped: false }
      : undefined;

  /*
    渡すフレームを作る。

    「そろえる」が入っているときだけ、見え方を PNG の中に書き添える。
    書き添えるのは**フレームの見え方**だけで、写真の位置と大きさは相手に残す。
    そろえたいのはフレームであって、中の人ではない。
  */
  const make = async (): Promise<Blob | null> => {
    /*
      一枚で完成している絵を配るなら、渡すのは仕上がりのほう。
      仕上がりを持たない画面（背景をけす）では build() がその1枚なので、
      そのまま使う。
    */
    const whole = wholeIcon && !!buildWhole;
    const got = whole ? await buildWhole!() : await build();
    if (!got) return null;
    if (!lockOnShare) return got.blob;
    const lock: RecipeLock = {
      move: 'free',
      rotate: false,
      ...lockDefaults,
      ...(wholeIcon ? { photo: 'none' as const } : {}),
    };
    // 名前は長さで切る。長いものを渡されても、もらった人の画面が崩れないように。
    const name = frameName.trim().slice(0, 40);
    const recipe: Recipe = {
      v: 1,
      ...(name ? { name } : {}),
      ...(got.hole ? { hole: got.hole } : {}),
      /*
        仕上がりを配るときは置きかたを渡さない。すでに仕上がりの大きさで
        焼けているので、もう一度置きなおすと二重に掛かって縮む。
      */
      ...(placement && !whole ? { frame: placement } : {}),
      /*
        置き場所だけを渡す。**打った字は渡さない**（plateText のところに理由）。
      */
      ...(plate ? { plate } : {}),
      lock,
    };
    const out = embedRecipe(new Uint8Array(await got.blob.arrayBuffer()), recipe);
    return new Blob([out.buffer as ArrayBuffer], { type: 'image/png' });
  };

  const save = async () => {
    setBusy(true);
    try {
      const blob = await make();
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName();
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      play('done');
    } catch {
      play('error');
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    setBusy(true);
    try {
      const blob = await make();
      if (!blob) return;
      const file = new File([blob], fileName(), { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
        play('done');
        return;
      }
      await save();
    } catch (e) {
      // 閉じただけなら何も言わない
      if ((e as { name?: string })?.name !== 'AbortError') play('error');
    } finally {
      setBusy(false);
    }
  };

  /**
   * 配るリンクを作る。
   *
   * **ここが、この道具で唯一「絵がインターネットに出る」ところ。**
   * 押されたときだけ出る。黙って送るものは1つも無い。
   * 出るのはフレームだけで、利用者の写真は1バイトも出ない。
   */
  const makeLink = async () => {
    setLinking(true);
    setCopied(false);
    try {
      const blob = await make();
      if (!blob) throw new Error('フレームがありません');
      setLink(frameLink(await putFrame(blob)));
      play('done');
    } catch (e) {
      console.warn(e);
      setLink('');
      play('error');
    } finally {
      setLinking(false);
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      play('done');
    } catch {
      play('error');
    }
  };

  const off = disabled || busy;

  return (
    <div className="group">
      <p className="group__title">
        <IconShare size={15} />
        フレームを人にわたす
      </p>
      <p className="group__note">
        {wholeIcon ? (
          <>この絵をそのまま渡せます。受け取った人は、名前を入れるだけで同じアイコンになります。</>
        ) : (
          <>
            背景をけしたフレームそのものを渡せます。受け取った人は、自分の写真で同じものを作れます。
          </>
        )}
      </p>

      {/*
        そろえるスイッチ。

        渡すだけなら、いままでどおり渡せる。受け取った人は自由に置ける。
        けれど「みんなでつけよう」というときは、それだと**人によって
        大きさも位置も変わる**。そこをそろえるためのもの。

        固定するのはフレームの見え方だけで、**写真の位置と大きさは相手に残す**。
        顔の入れかたまで奪うと、顔が切れた人が直せなくなる。
      */}
      <Toggle on={lockOnShare} onChange={setLockOnShare} label="みんなの見た目をそろえる" />
      <p className="field__note">
        {lockOnShare ? (
          <>
            <b>いまの見え方を、フレームに焼きこんで渡します。</b>
            受け取った人の画面では、すきまの色・まるく切りぬく・かたむき・
            フレームの置き場所が<b>このまま</b>になります。
            写真の位置と大きさだけ、その人が決められます。
            {plate && (
              <>
                {' '}
                名前の欄も一緒に渡ります（<b>打つ字はその人が決めます</b>）。
              </>
            )}
          </>
        ) : (
          <>受け取った人が、位置も大きさも自由に決められます。</>
        )}
      </p>

      {/*
        絵そのものを配る道。

        ── なぜ要るのか ──

        この道具は「フレームを配って、もらった人が自分の写真に重ねる」ために
        作った。けれど**絵そのものを配りたい**こともある。部や班でおそろいの
        アイコンを配って、名前だけ各自が入れる、という配りかた。

        いままでの作りでは、もらった人は**写真を1枚えらばされていた。**
        中身が不透明な絵なら、その写真は裏に隠れて1画素も出ない。
        要らない作業を1つさせて、しかも何のためか分からない。

        ここを入れると、受け取った人は写真をえらばずに、名前を打つところへ
        直行する。「そろえる」を入れたときだけ出すのは、そろえない配りかたでは
        そもそも置きかたが渡らないから（渡らないものに印は付けられない）。
      */}
      {lockOnShare && (
        <>
          <Toggle
            on={wholeIcon}
            onChange={setWholeIcon}
            label={wholeIcon ? 'これ一枚でアイコンになる' : '写真に重ねて使う'}
          />
          <p className="field__note">
            {wholeIcon ? (
              <>
                <b>写真は要りません。</b>受け取った人は、写真をえらばずに
                {plate ? <b>名前を打つだけ</b> : '保存するだけ'}になります。
                おそろいのアイコンを配るときはこちら。
              </>
            ) : (
              <>
                受け取った人が<b>自分の写真に重ねて</b>使います。
                中が抜けている輪のようなフレームはこちら。
              </>
            )}
          </p>
        </>
      )}

      {/*
        フレームの大きさ。

        ここを付けるまで、背景けしの画面から配る人は「どのくらいの大きさで
        出るか」を決められなかった。配るだけの人ほどこの画面から配るのに、
        いちばん決めたいところだけ決められない、という穴だった。

        重ねる写真はまだ無いので、**四角の中でフレームがどう座るか**を見せる。
        それで「大きすぎる／小さすぎる」は判断できる。
      */}
      {lockOnShare && adjustable && (
        <div className="field">
          <div className="field__row">
            <span className="field__label">フレームの大きさ</span>
          </div>
          <div className="handoff-preview">
            <canvas
              ref={previewRef}
              width={360}
              height={360}
              style={plate ? { touchAction: 'none', cursor: 'grab' } : undefined}
              tabIndex={plate ? 0 : undefined}
              aria-label={plate ? '名前の置き場所（指か矢印キーで動かせます）' : undefined}
              onPointerDown={onPlateDown}
              onPointerMove={onPlateMove}
              onPointerUp={onPlateUp}
              onPointerCancel={onPlateUp}
              onKeyDown={onPlateKey}
            />
          </div>
          <Slider
            label="大きさ"
            value={Math.round(scale * 100)}
            defaultValue={100}
            min={40}
            max={200}
            onChange={(v) => setScale(v / 100)}
            format={(v) => `${v}%`}
          />
          <p className="field__note">
            受け取った人の画面で、フレームがこの大きさで出ます。
            暗いところは、まるく切りぬかれて消える部分です。
            {plate && (
              <>
                <br />
                <b>名前は、この見本の上で指で動かせます</b>（矢印キーでも動きます）。
              </>
            )}
          </p>
        </div>
      )}

      {/*
        ネームプレート。

        この画面には「位置をあわせる」が無いので、置き場所もここで決める。
        上の見本の上で指で動かせるようにしてある。
        つまみ（よこ・たて）を並べるほうが安いが、直感で分かる作りにしたい、
        という方針の直後につまみを3本立てるのは、ちぐはぐになる。
      */}
      {lockOnShare && setPlate && (
        <PlateFields
          plate={plate}
          setPlate={setPlate}
          text={plateText}
          setText={setPlateText}
          /* この画面では穴がまだ分からない。輪のフレームなら、だいたいこのあたり */
          startY={Math.round(EXPORT_SIZE * 0.3)}
          editable
          withSize
        />
      )}

      {lockOnShare && (
        <div className="field">
          <div className="field__row">
            <span className="field__label">フレームの名前（なくてもOK）</span>
          </div>
          <input
            className="field__text"
            type="text"
            maxLength={40}
            value={frameName}
            onChange={(e) => setFrameName(e.target.value)}
            placeholder="れい：○○の枠"
            aria-label="フレームの名前"
          />
          <p className="field__note">
            受け取った人の画面に出ます。Discordで降ってきたファイルが
            <b>どの枠のものか</b>、開いた時点で分かります。
          </p>
        </div>
      )}

      {/*
        リンクで配る。

        ファイルで配るより、もらう人の手数がずっと少ない。
          ファイル : 長押しで保存 → アプリを開く → 写真 → 「フレームをえらぶ」
                     → さっき保存したものを探す → 調整 → 保存
          リンク   : リンクを押す → 写真をえらぶ → 保存

        配る相手の年齢も慣れもばらばらなら、この差は大きい。

        ただし**フレームがインターネットに出る**。だから押すまで何もしないし、
        何が出て何が出ないかを、押す前に書いておく。
      */}
      {lockOnShare && SHARE_ON && (
        <div className="field">
          <div className="field__row">
            <span className="field__label">リンクで配る</span>
          </div>
          {link ? (
            <div className="stack">
              <input
                className="field__text"
                type="text"
                readOnly
                value={link}
                aria-label="配るリンク"
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button variant="ghost" onClick={copyLink} sound={null}>
                {copied ? 'コピーしました' : 'リンクをコピーする'}
              </Button>
              <p className="field__note">
                {wholeIcon ? (
                  <>
                    このリンクを押した人は、<b>アイコンが入った状態</b>で開きます。
                    写真はえらびません。{plate ? '名前を入れるだけです。' : '保存するだけです。'}
                    90日で消えます。
                  </>
                ) : (
                  <>
                    このリンクを押した人は、<b>フレームが入った状態</b>で開きます。
                    あとは写真をえらぶだけです。90日で消えます。
                  </>
                )}
              </p>
            </div>
          ) : (
            <div className="stack">
              <Button variant="ghost" onClick={makeLink} disabled={linking || off}>
                {linking ? '作っています…' : 'リンクを作る'}
              </Button>
              {/*
                ここは書きかたを間違えてはいけないところ。

                透過フレームを配るときは、出ていくのは枠だけで、重ねた写真は
                1バイトも出ない。だから「あなたの写真は送られません」でよかった。

                けれど「これ一枚でアイコンになる」を入れると、配るのは
                **仕上がりそのもの**になる。自分の顔から作った人は、
                その顔ごと上がる。それを「写真は送られません」と書いたまま
                押させるのは、嘘をついて押させることになる。
              */}
              <p className="field__note">
                {wholeIcon ? (
                  <>
                    <b>このアイコンの絵が、そのままインターネットに送られます。</b>
                    中にあなたの写真が入っているなら、<b>その写真ごと</b>送られます。
                    90日で自動的に消えます。
                  </>
                ) : (
                  <>
                    <b>このフレームだけがインターネットに送られます。</b>
                    あなたの写真は送られません。90日で自動的に消えます。
                  </>
                )}
              </p>
              {/*
                上げてよいものの決まり。

                どこかに畳んだ規約ではなく、**押す直前**に置く。
                読まれる場所に置いていないものは、書いていないのと同じ。
                長く書かない。2行で言えることを2行で言う。
              */}
              <p className="field__note">
                自分で作ったフレームか、配ってよいと分かっているものだけにしてください。
                <b>他の人の絵やキャラクターを、許可なく配らないでください。</b>
                <br />
                連絡をもらえば消します（
                <a href={CONTACT_URL} target="_blank" rel="noopener noreferrer">
                  相談・連絡はこちら
                </a>
                ）。
              </p>
            </div>
          )}
        </div>
      )}

      {/*
        押すところの文言は、配るものに合わせる。

        「とうめいなフレーム」と書いてあるボタンから出てくるものが
        中身の詰まったアイコンだと、押す前に何が出るか分からない。
      */}
      {canShare ? (
        <div className="btn-row">
          <Button variant="ghost" onClick={send} sound="tap" disabled={off}>
            <IconShare size={17} />
            {wholeIcon ? 'アイコンを送る' : 'とうめいなフレームを送る'}
          </Button>
          <Button variant="ghost" onClick={save} sound="tap" disabled={off}>
            <IconDownload size={17} />
            保存する
          </Button>
        </div>
      ) : (
        <Button variant="ghost" onClick={save} sound="tap" disabled={off}>
          <IconDownload size={17} />
          {wholeIcon ? 'このアイコンを保存して配る' : saveLabel}
        </Button>
      )}

      {/*
        色は落とす。目を引くものは画面に1つだけ、というのがこの道具の決まり
        （styles.css の冒頭）。注意書きを強調色にすると、押すところが2つあるように見える。
      */}
      <Note>
        <span>
          <b>とうめいは、送りかたで消えます。</b>
          <br />
          LINE や SNS に<b>「写真」として送ると</b>、とうめいのところが白や黒で埋まります。
          そのまま渡したいときは、<b>「ファイル」として送る</b>
          か、いちど保存してから渡してください。
        </span>
      </Note>
    </div>
  );
}
