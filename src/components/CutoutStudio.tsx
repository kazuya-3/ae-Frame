/**
 * ステップ2：背景をとうめいにする画面。
 *
 * 表に出しているのはプレビューと「つぎへ」だけ。
 * 直らなかった人だけが折りたたみを開けば、色キーの調整と手描き修正が全部ある。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  analyze,
  applyProtectEnclosed,
  colorKeyAlpha,
  composite,
  createPaintMask,
  clearPaintMask,
  finishAlpha,
  measureQuality,
  passthroughAlpha,
  strokeBrush,
  DEFAULT_SETTINGS,
  type Analysis,
  type CutoutMode,
  type CutoutSettings,
  type PaintMask,
} from '../lib/cutout';
import type { AiModel, AiQuality } from '../lib/ai';
import {
  canvasToBlob,
  imageDataToCanvas,
  timestampName,
  trimTransparent,
} from '../lib/image';
import { play } from '../lib/sound';
import { Button, Disclosure, Note, Progress, Segmented, Slider, Toggle } from './ui';
import { Sprite } from './Sprite';
import { FrameHandoff } from './FrameHandoff';
import { findHole } from '../lib/hole';
import type { Plate } from '../lib/recipe';
import {
  IconBrush,
  IconCheck,
  IconEraser,
  IconRefresh,
  IconUndo,
  IconWand,
  IconArrowLeft,
} from './Icons';

type Status =
  | { kind: 'working'; label: string; progress: number }
  | { kind: 'ready' }
  | { kind: 'error'; message: string };

type Tool = 'pick' | 'erase' | 'keep' | null;

/**
 * プレビューの下じき。
 * 白いフレームは明るい市松の上では見えないので、暗い下じきに替えられるようにする。
 */
type Backdrop = 'checker' | 'dark' | 'white' | 'black';

const NEXT_BACKDROP: Record<Backdrop, Backdrop> = {
  checker: 'dark',
  dark: 'white',
  white: 'black',
  black: 'checker',
};

const BACKDROP_LABEL: Record<Backdrop, string> = {
  checker: '市松',
  dark: '市松（暗）',
  white: '白',
  black: '黒',
};

type UndoPatch = {
  x: number;
  y: number;
  w: number;
  h: number;
  erase: Uint8Array;
  keep: Uint8Array;
};

export function CutoutStudio({
  source,
  notice,
  onDone,
  onBack,
}: {
  source: ImageData;
  /** 読み込み時に自動でやったこと（切り取りなど）の知らせ */
  notice?: ReactNode;
  onDone: (result: ImageData) => void;
  onBack: () => void;
}) {
  const analysis: Analysis = useMemo(() => analyze(source), [source]);

  const [settings, setSettings] = useState<CutoutSettings>(() => initialSettings(analysis));
  /*
    開いたときの設定。スライダーの「もどす」が戻る先。

    DEFAULT_SETTINGS ではなく、この画像を見て決めた値のほうを覚える。
    「さいしょ」というのは、この人がこのフレームを開いた瞬間のことで、
    どこかに書いてある固定値のことではない。
  */
  const openedWith = useMemo(() => initialSettings(analysis), [analysis]);
  const [status, setStatus] = useState<Status>({
    kind: 'working',
    label: '読み込んでいます',
    progress: 0.05,
  });
  const [tool, setTool] = useState<Tool>(null);
  const [brushSize, setBrushSize] = useState(28);
  const [quality, setQuality] = useState<AiQuality>('balanced');
  const [aiModel, setAiModel] = useState<AiModel>('default');
  const [aiTried, setAiTried] = useState(false);
  /*
    色キーで抜けなかったが、AI をまだこの端末に取っていない状態。
    ここで勝手に数十MB落とさず、押してもらってから取りにいく。
  */
  const [aiOffer, setAiOffer] = useState(false);
  const [undoCount, setUndoCount] = useState(0);
  const [backdrop, setBackdrop] = useState<Backdrop>('checker');
  /*
    名前を置くところ。**配るときだけ**使う。

    この画面にはアイコンの絵が無いので、置き場所は渡す道具（FrameHandoff）の
    見本の上で決める。ここが持っているのは、その値を画面が消えるまで
    持っておくためだけ。
  */
  const [plate, setPlate] = useState<Plate | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const baseAlphaRef = useRef<Uint8ClampedArray | null>(null);
  const finishedRef = useRef<Uint8ClampedArray | null>(null);
  const aiAlphaRef = useRef<Uint8ClampedArray | null>(null);
  /*
    AI の設定は、状態のほかに ref でも持つ。

    スイッチの onChange は、setQuality したあと同じ手続きの中で computeBase を呼ぶ。
    そこにあるのは**切り替える前の設定を閉じこめた computeBase** なので、
    切り替えたつもりで前の設定のまま計算が走っていた。
    しかも進捗バーは動くので、画面の上では効いているように見える。
    （高画質にした1回目は普通の画質、戻した1回目は高画質、というずれかた）

    依存に入れて作り直す手もあるが、そうすると設定を触るたびに
    「まだ走っている計算」と「新しい関数」が食い違う。読むほうを ref に寄せる。
  */
  const aiOptsRef = useRef<{ quality: AiQuality; model: AiModel }>({
    quality: 'balanced',
    model: 'default',
  });
  const paintRef = useRef<PaintMask>(createPaintMask(source.width, source.height));
  const strokeBeforeRef = useRef<{
    erase: Uint8Array;
    keep: Uint8Array;
  } | null>(null);
  const strokeBoxRef = useRef<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);
  const frameBufRef = useRef<ImageData | null>(null);
  const undoRef = useRef<UndoPatch[]>([]);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef(0);
  const runIdRef = useRef(0);

  /* --------------- 描画 --------------- */

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const finished = finishedRef.current;
    if (!canvas || !finished) return;
    // バッファを使い回して、筆を動かしている間の確保・破棄をなくす
    const out = composite(source, finished, paintRef.current, settings, frameBufRef.current);
    frameBufRef.current = out;
    if (canvas.width !== out.width || canvas.height !== out.height) {
      canvas.width = out.width;
      canvas.height = out.height;
    }
    canvas.getContext('2d')?.putImageData(out, 0, 0);
  }, [source, settings]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  /* --------------- ベースアルファの計算 --------------- */

  const computeBase = useCallback(
    async (
      requested: Exclude<CutoutMode, 'auto'>,
      s: CutoutSettings,
      forceAi = false,
      /** 結果を検算して、失敗していたら AI に切り替えてよいか（初回の自動実行のみ） */
      allowEscalate = false,
      /**
       * AI をこの端末に取ってきてよいか（数十MBの通信が起きる）。
       *
       * 押した人が待っている場面（「AIできれいにする」「けしかたを変える」
       * AI のスイッチ）だけ true。自動で始まる計算からは決して true にしない。
       */
      allowDownload = false,
    ) => {
      const runId = ++runIdRef.current;
      let mode = requested;

      if (mode === 'color') {
        const alpha = colorKeyAlpha(source, s);

        /*
          出した結果を自分で検算する。
          白いガラスを白地に描いたようなデザインは、色だけでは背景と区別できず、
          絵がほとんど消えるか粉々の断片になる。そうなっていたら AI に回す。

          回す先が「この端末にもう有る」なら、黙って回してよい（通信が起きない）。
          無いなら数十MBのダウンロードになるので、下の関所で止めて聞く。
        */
        const q = allowEscalate ? measureQuality(alpha, source.width, source.height) : null;
        baseAlphaRef.current = alpha;
        if (q?.suspicious) {
          // 色キーの結果はそのまま出しておく。画面が真っ白にならない。
          finishedRef.current = finishAlpha(alpha, source.width, source.height, s);
          scheduleDraw();
          mode = 'ai';
        }
      }

      if (mode === 'none') {
        baseAlphaRef.current = passthroughAlpha(source);
      } else if (mode === 'ai') {
        if (aiAlphaRef.current && !forceAi) {
          baseAlphaRef.current = aiAlphaRef.current;
        } else {
          /*
            ここが「必要ないときは読み込まない」の関所。

            AI は数十MBある。自動で回ってきただけの計算に、それを勝手に始めさせない。
            すでにこの端末に取ってあるなら通信は起きないので、その場合だけ黙って進む。
            取っていなければ、色キーの結果を出したまま「AIできれいにする」を出して待つ。

            色キーの結果は、失敗していても**画面には出ている**。
            そのまま数字や筆で直せる人はそれで済むし、通信を使いたくない人も
            行き止まりにならない。
          */
          if (!allowDownload) {
            const { isModelCached } = await import('../lib/ai');
            const cached = await isModelCached(aiOptsRef.current.model);
            if (runIdRef.current !== runId) return;
            if (!cached) {
              setAiOffer(true);
              if (!baseAlphaRef.current) baseAlphaRef.current = passthroughAlpha(source);
              finishedRef.current = finishAlpha(
                baseAlphaRef.current,
                source.width,
                source.height,
                s,
              );
              scheduleDraw();
              setStatus({ kind: 'ready' });
              return;
            }
          }
          /*
            ここまで来て初めて「AIを使う」と言う。
            関所で止めたときに言ってしまうと、けしかたの表示が「AIでけす」に
            なったまま AI は動いていない、という食い違いが残る。
          */
          setAiOffer(false);
          setAiTried(true);
          setSettings((prev) => (prev.mode === 'ai' ? prev : { ...prev, mode: 'ai' }));
          setStatus({
            kind: 'working',
            label: 'AIを準備しています',
            progress: 0.02,
          });
          try {
            const { runMatting } = await import('../lib/ai');
            const { quality: q, model: m } = aiOptsRef.current;
            const alpha = await runMatting(source, q, m, (p) => {
              if (runIdRef.current !== runId) return;
              setStatus({
                kind: 'working',
                label: p.label,
                // ダウンロードで 0〜70%、推論で 70〜100% に割り当てる
                progress: p.phase === 'download' ? p.progress * 0.7 : 0.7 + p.progress * 0.3,
              });
            });
            if (runIdRef.current !== runId) return;
            aiAlphaRef.current = alpha;
            // AI も、囲まれた明るい部分（提灯の紙など）を背景と誤ることがある。
            // 色キーと同じ守りを通しておく。
            baseAlphaRef.current = s.protectEnclosed
              ? applyProtectEnclosed(alpha, source.width, source.height, s.softness >= 0.08)
              : alpha;
          } catch (e) {
            if (runIdRef.current !== runId) return;
            // AI が使えなくても手ぶらでは返さない。色キーに落として作業を続けられるようにする。
            baseAlphaRef.current = colorKeyAlpha(source, {
              ...s,
              mode: 'color',
            });
            finishedRef.current = finishAlpha(baseAlphaRef.current, source.width, source.height, s);
            scheduleDraw();
            setSettings((prev) => ({ ...prev, mode: 'color' }));
            setStatus({
              kind: 'error',
              message: import.meta.env.VITE_DEMO
                ? 'このお試し版ではAI切り抜きは使えません。かんたん処理に切り替えました（公開版ではAIも使えます）。'
                : 'AIの読み込みができませんでした（通信が不安定かもしれません）。かんたん処理に切り替えました。',
            });
            play('error');
            console.warn(e);
            return;
          }
        }
      }

      if (runIdRef.current !== runId) return;
      finishedRef.current = finishAlpha(baseAlphaRef.current!, source.width, source.height, s);
      scheduleDraw();
      setStatus({ kind: 'ready' });
    },
    [source, scheduleDraw],
  );

  /*
    初回：判定してそのまま実行する。

    色キーで済むと踏んだ場合も、結果を検算して駄目なら AI に回す。
    ただし **allowDownload は渡さない**。ここは自動で走る計算で、
    押した人が待っているわけではない。AI がこの端末に無ければ、
    落としにいかずに「AIできれいにする」を出して止まる。
  */
  useEffect(() => {
    setAiTried(false);
    setAiOffer(false);
    void computeBase(analysis.recommended, initialSettings(analysis), false, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  // 色キーの数値を動かしたときの再計算（AI は再計算不要なのでキャッシュを使う）
  const recomputeTimer = useRef<number>(0);
  const recomputeColor = useCallback(
    (next: CutoutSettings) => {
      window.clearTimeout(recomputeTimer.current);
      recomputeTimer.current = window.setTimeout(() => {
        if (next.mode === 'color') {
          baseAlphaRef.current = colorKeyAlpha(source, next);
        } else if (next.mode === 'none') {
          baseAlphaRef.current = passthroughAlpha(source);
        } else if (aiAlphaRef.current) {
          baseAlphaRef.current = next.protectEnclosed
            ? applyProtectEnclosed(
                aiAlphaRef.current,
                source.width,
                source.height,
                next.softness >= 0.08,
              )
            : aiAlphaRef.current;
        }
        if (baseAlphaRef.current) {
          finishedRef.current = finishAlpha(
            baseAlphaRef.current,
            source.width,
            source.height,
            next,
          );
          scheduleDraw();
        }
      }, 45);
    },
    [source, scheduleDraw],
  );

  const patch = useCallback(
    (partial: Partial<CutoutSettings>) => {
      setSettings((prev) => {
        const next = { ...prev, ...partial };
        recomputeColor(next);
        return next;
      });
    },
    [recomputeColor],
  );

  const changeMode = useCallback(
    (mode: CutoutMode) => {
      const resolved: Exclude<CutoutMode, 'auto'> = mode === 'auto' ? analysis.recommended : mode;
      // 手法を変えたら、背景色の引き算もその手法に合った初期値に戻す
      const next = { ...settings, mode: resolved, decontaminate: decontaminateFor(resolved) };
      setSettings(next);
      if (resolved === 'ai') setAiTried(true);
      setStatus({ kind: 'working', label: '切り替えています', progress: 0.1 });
      // 「AIでけす」を自分で選んだのだから、取りにいってよい
      void computeBase(resolved, next, false, false, resolved === 'ai');
    },
    [analysis.recommended, settings, computeBase],
  );

  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  /* --------------- 手描き修正 --------------- */

  const toImageCoords = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * canvas.width,
      y: ((e.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const beginStroke = () => {
    const p = paintRef.current;
    strokeBeforeRef.current = {
      erase: new Uint8Array(p.erase),
      keep: new Uint8Array(p.keep),
    };
    strokeBoxRef.current = null;
  };

  const expandBox = (x: number, y: number, r: number) => {
    const b = strokeBoxRef.current ?? {
      x0: Infinity,
      y0: Infinity,
      x1: -Infinity,
      y1: -Infinity,
    };
    b.x0 = Math.min(b.x0, x - r);
    b.y0 = Math.min(b.y0, y - r);
    b.x1 = Math.max(b.x1, x + r);
    b.y1 = Math.max(b.y1, y + r);
    strokeBoxRef.current = b;
  };

  const endStroke = () => {
    const before = strokeBeforeRef.current;
    const box = strokeBoxRef.current;
    strokeBeforeRef.current = null;
    strokeBoxRef.current = null;
    if (!before || !box) return;

    // 触ったところだけを取り出して積む（全面コピーを溜めるとメモリが持たない）
    const { width, height } = paintRef.current;
    const x = Math.max(0, Math.floor(box.x0));
    const y = Math.max(0, Math.floor(box.y0));
    const w = Math.min(width, Math.ceil(box.x1) + 1) - x;
    const h = Math.min(height, Math.ceil(box.y1) + 1) - y;
    if (w <= 0 || h <= 0) return;

    const erase = new Uint8Array(w * h);
    const keep = new Uint8Array(w * h);
    for (let row = 0; row < h; row++) {
      const src = (y + row) * width + x;
      erase.set(before.erase.subarray(src, src + w), row * w);
      keep.set(before.keep.subarray(src, src + w), row * w);
    }
    undoRef.current.push({ x, y, w, h, erase, keep });
    if (undoRef.current.length > 20) undoRef.current.shift();
    setUndoCount(undoRef.current.length);
  };

  const undo = () => {
    const p = undoRef.current.pop();
    setUndoCount(undoRef.current.length);
    if (!p) return;
    const mask = paintRef.current;
    for (let row = 0; row < p.h; row++) {
      const dst = (p.y + row) * mask.width + p.x;
      mask.erase.set(p.erase.subarray(row * p.w, row * p.w + p.w), dst);
      mask.keep.set(p.keep.subarray(row * p.w, row * p.w + p.w), dst);
    }
    scheduleDraw();
  };

  const brushRadius = () => (brushSize / 100) * Math.max(source.width, source.height) * 0.16 + 4;

  const onPointerDown = (e: React.PointerEvent) => {
    if (!tool || status.kind !== 'ready') return;
    const pt = toImageCoords(e);

    if (tool === 'pick') {
      const i = (Math.floor(pt.y) * source.width + Math.floor(pt.x)) * 4;
      const key: [number, number, number] = [
        source.data[i],
        source.data[i + 1],
        source.data[i + 2],
      ];
      play('toggleOn');
      setSettings((prev) => {
        const next = { ...prev, mode: 'color' as const, keyColor: key };
        recomputeColor(next);
        return next;
      });
      return;
    }

    (e.target as Element).setPointerCapture(e.pointerId);
    play('brush');
    beginStroke();
    const r = brushRadius();
    strokeBrush(paintRef.current, tool, pt, pt, r);
    expandBox(pt.x, pt.y, r);
    lastPointRef.current = pt;
    scheduleDraw();
  };

  const onPointerMove = (e: React.PointerEvent) => {
    // 筆先の輪郭を指の下に出す。どのくらい消えるかが押す前にわかる。
    if (tool === 'erase' || tool === 'keep') {
      const el = cursorRef.current;
      const canvas = canvasRef.current;
      if (el && canvas) {
        const rect = canvas.getBoundingClientRect();
        const scale = rect.width / canvas.width;
        const d = brushRadius() * 2 * scale;
        el.style.width = `${d}px`;
        el.style.height = `${d}px`;
        el.style.transform = `translate(${e.clientX - rect.left - d / 2}px, ${e.clientY - rect.top - d / 2}px)`;
        el.style.opacity = '1';
      }
    }
    if (!lastPointRef.current || !tool || tool === 'pick') return;
    const pt = toImageCoords(e);
    const r = brushRadius();
    strokeBrush(paintRef.current, tool, lastPointRef.current, pt, r);
    expandBox(pt.x, pt.y, r);
    lastPointRef.current = pt;
    scheduleDraw();
  };

  const onPointerUp = () => {
    if (lastPointRef.current) {
      endStroke();
      lastPointRef.current = null;
    }
    if (cursorRef.current) cursorRef.current.style.opacity = '0';
  };

  const resetPaint = () => {
    clearPaintMask(paintRef.current);
    undoRef.current = [];
    setUndoCount(0);
    scheduleDraw();
  };

  /**
   * AI の設定を変えたときに、いまの画像でもう一度かけ直す。
   *
   * いま AI で無くても AI にする。ここは「AI をこうする」と書いてあるスイッチで、
   * 押した人はかけ直しを待っている。
   * 前は、AI の読み込みに失敗して「かんたん処理」に落ちたあとだと
   * 何も起きなかった。スイッチは動くのに画面は変わらない、といういちばん困る形で、
   * しかも**AIが駄目だった人こそ、もう片方を試したい**場面だった。
   */
  const rerunAi = () => {
    // 前の結果は使い回さない。設定を変えた意味が無くなる。
    aiAlphaRef.current = null;
    const next = { ...settings, mode: 'ai' as const };
    setSettings(next);
    setStatus({ kind: 'working', label: 'AIを準備しています', progress: 0.02 });
    // 押した人が待っている。取りにいってよい。
    void computeBase('ai', next, true, false, true);
  };

  /**
   * 「AIできれいにする」。ここが、数十MBを取りにいってよい唯一の入口。
   * 自動で走る計算からは決して呼ばれない。
   */
  const acceptAi = () => {
    play('tap');
    setAiOffer(false);
    const next = { ...settings, mode: 'ai' as const, decontaminate: decontaminateFor('ai') };
    setSettings(next);
    setStatus({ kind: 'working', label: 'AIを準備しています', progress: 0.02 });
    void computeBase('ai', next, true, false, true);
  };

  const resetAll = () => {
    resetPaint();
    const next = initialSettings(analysis);
    setSettings(next);
    setTool(null);
    setStatus({ kind: 'working', label: 'もとに戻しています', progress: 0.1 });
    void computeBase(analysis.recommended, next, false, true);
  };

  /* --------------- 次へ --------------- */

  /** いまの設定・手なおしを反映した、透過ずみの画像を作る。 */
  const buildResult = () => {
    const finished = finishedRef.current;
    if (!finished) return null;
    return trimTransparent(composite(source, finished, paintRef.current, settings));
  };

  const handleDone = () => {
    const out = buildResult();
    if (!out) return;
    play('done');
    onDone(out);
  };


  const working = status.kind === 'working';
  const keyHex = rgbToHex(settings.keyColor);

  return (
    <div className="card">
      <div className="card__head">
        <span className="card__num">2</span>
        <h2 className="card__title">フレームの背景をけす</h2>
      </div>
      <p className="card__hint">
        {working
          ? 'いま自動で背景をけしています。そのままお待ちください。'
          : '白いところが「市松もよう」になっていれば、とうめいになっています。'}
      </p>

      {notice && <div style={{ marginBottom: 12 }}>{notice}</div>}

      {/*
        ステップ3と同じで、プレビューを画面に貼り付けておく。

        ここは「消え具合を見ながら、つまみを動かす」画面。見るものと動かすものが
        離れていると、動かす → 上へ見に行く → また下へ、の往復になる。
        しかもこの画面のつまみは4つ以上あって、ステップ3より往復が多い。

        指の当たり判定はそのつど getBoundingClientRect で取り直しているので、
        大きさが変わってもなぞる位置はずれない。
      */}
      <div className="stage-dock">
        <div className="preview" data-backdrop={backdrop}>
          <canvas
            ref={canvasRef}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerLeave={onPointerUp}
            onPointerCancel={onPointerUp}
            style={{
              touchAction: tool && tool !== 'pick' ? 'none' : 'auto',
              cursor: tool === 'pick' ? 'crosshair' : tool ? 'none' : 'default',
            }}
          />
          <div
            ref={cursorRef}
            aria-hidden
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              borderRadius: '50%',
              border: '1.6px solid var(--accent)',
              background: 'rgba(255,45,85,0.12)',
              pointerEvents: 'none',
              opacity: 0,
              transition: 'opacity .15s',
            }}
          />
          {tool === 'pick' && <span className="preview__badge">けしたい色をタップ</span>}
          {tool === 'erase' && <span className="preview__badge">なぞって消す</span>}
          {tool === 'keep' && <span className="preview__badge">なぞって元にもどす</span>}

          <button
            type="button"
            className="preview__backdrop"
            onClick={() => {
              play('toggleOn');
              setBackdrop(NEXT_BACKDROP[backdrop]);
            }}
            title="下じきの色を変えて、消え具合を確かめます"
          >
            下じき：{BACKDROP_LABEL[backdrop]}
          </button>
        </div>
      </div>

      <div className="spacer" />

      {/*
        処理中でも下の操作パネルは出したままにする。
        ここを出し入れすると、開いていた「くわしい設定」が閉じてしまい、
        調整の途中で場所を見失う。
      */}
      <div className="stack">
        {working && (
          <>
            <Progress value={status.progress} label={status.label} />
            {settings.mode === 'ai' && (
              <>
                {/*
                  AI の読み込みは数十MB あって、回線によっては本当に待たされる。
                  待っているあいだ、この画面には進捗バーしか無い。
                  待たされていることを隠さずに、待ち時間を場面にする。
                */}
                <p className="sprite-line">
                  <Sprite name="waiting" size={76} />
                  <span>コーヒーでも飲みながら、少しだけお待ちください。</span>
                </p>
                <Note>
                  はじめの1回だけ、AIの読み込みに少し時間がかかります（数十MB）。
                  2回目からはすぐ終わります。
                </Note>
                <Button variant="ghost" onClick={() => changeMode('color')}>
                  待たずに、かんたん処理にする
                </Button>
              </>
            )}
          </>
        )}

        {status.kind === 'error' && <Note tone="warn">{status.message}</Note>}

        {/*
          色キーでは抜けなかった。ここで黙って数十MBを取りにいかない。

          このフレームは、画面には**出ている**（消し残ったまま、でも見えている）。
          だから行き止まりではない。数字と筆で直せる人はそのまま直せるし、
          通信を使いたくない人は使わずに終われる。AI はその上の選択肢として置く。

          押しどころを2つにしない。「これでOK！」が強調色を持っている場所なので、
          こちらは ghost のまま、囲いと言葉で目立たせる。
        */}
        {aiOffer && !working && (
          <Note tone="warn">
            <span>
              <b>この背景は、かんたん処理では消しきれませんでした。</b>
              <br />
              AIを使うときれいになりますが、はじめの1回だけ読み込みに
              数十MBの通信がかかります（2回目からは要りません）。
              <br />
              下の「うまく消えないときは」で、数字や筆で直すこともできます。
            </span>
          </Note>
        )}
        {aiOffer && !working && (
          <Button variant="ghost" onClick={acceptAi}>
            <IconWand size={18} />
            AIできれいにする（数十MB）
          </Button>
        )}

        <Button variant="primary" onClick={handleDone} disabled={working}>
          <IconCheck size={20} />
          {working ? 'しばらくお待ちください…' : 'これでOK！アイコンに重ねる'}
        </Button>

        {/*
          配りたいだけの人のための出口。

          この人はアイコンを作らない。枠のフレームを1枚こしらえて、みんなに配る。
          **フレームはここで出来あがっている**ので、ここで渡せるべき。
          位置あわせの画面まで歩かせると、要らない写真を1枚選ばせることになる。
        */}
        <FrameHandoff
          build={async () => {
            const out = buildResult();
            if (!out) return null;
            return {
              blob: await canvasToBlob(imageDataToCanvas(out), 'image/png'),
              hole: findHole(out),
            };
          }}
          /*
            見え方はこの画面では選べない。**道具の既定**をそのまま焼きこむ。
            既定はいちばん多くの人に合う値なので、選ばなかった人が損をしない。
            細かく決めたい人は、位置あわせの画面から配れる。
          */
          lockDefaults={{ gap: 'white', round: true }}
          adjustable={{ source: () => buildResult() }}
          plate={plate}
          setPlate={setPlate}
          saveLabel="とうめいなフレームだけ保存する"
          disabled={working}
          fileName={() => timestampName('frame_toka', 'png')}
        />

        <Disclosure title="うまく消えないときは" icon={<IconWand size={19} />}>
          <p className="card__hint" style={{ marginTop: 10 }}>
            上から順に試すと直りやすいです。数字は動かしながらプレビューを見てください。
          </p>

          <div className="field">
            <div className="field__row">
              <span className="field__label">けしかたを変える</span>
            </div>
            <Segmented<CutoutMode>
              ariaLabel="けしかた"
              value={settings.mode}
              onChange={changeMode}
              options={[
                { value: 'color', label: '1色をけす' },
                { value: 'ai', label: 'AIでけす' },
                { value: 'none', label: 'けさない' },
              ]}
            />
            <p className="field__note">
              {settings.mode === 'color'
                ? '白などの一色の背景に強く、線がくっきり残ります。'
                : settings.mode === 'ai'
                  ? '背景がごちゃごちゃした写真や、髪の毛などに強いです。'
                  : 'もともと透過ずみの画像は、これで元のまま使えます。'}
            </p>
          </div>

          {settings.mode === 'color' && (
            <>
              <div className="field">
                <div className="field__row">
                  <span className="field__label">けす色</span>
                  <span className="field__value">{keyHex}</span>
                </div>
                <div className="btn-row">
                  <span
                    aria-hidden
                    style={{
                      width: 46,
                      height: 46,
                      flex: 'none',
                      borderRadius: 12,
                      border: '1.6px solid var(--line)',
                      background: keyHex,
                      boxShadow: 'var(--shadow-sm)',
                    }}
                  />
                  <Button
                    variant="sm"
                    aria-pressed={tool === 'pick'}
                    onClick={() => setTool(tool === 'pick' ? null : 'pick')}
                    style={
                      tool === 'pick'
                        ? { background: 'var(--ink)', color: 'var(--paper)' }
                        : undefined
                    }
                  >
                    画像から色をえらぶ
                  </Button>
                </div>
              </div>

              <Slider
                label="どこまで消すか"
                value={Math.round(settings.tolerance * 100)}
                defaultValue={Math.round(openedWith.tolerance * 100)}
                min={1}
                max={60}
                onChange={(v) => patch({ tolerance: v / 100 })}
                format={(v) => `${v}`}
                note="消え残りがあるときは大きく、消えすぎるときは小さくします。"
              />
              <Slider
                label="光のにじみを残す"
                value={Math.round(settings.softness * 100)}
                defaultValue={Math.round(openedWith.softness * 100)}
                min={1}
                max={70}
                onChange={(v) => patch({ softness: v / 100 })}
                format={(v) => `${v}`}
                note="ふだんは 1 のままでOK。ネオンの光をふんわり消えるように残したいときだけ上げてください（上げすぎると、うすい色のデザインまで透けます）。"
              />
              <Toggle
                on={!settings.protectEnclosed}
                onChange={(v) => patch({ protectEnclosed: !v })}
                label="デザインの中の白もけす"
              />
              <p className="field__note">
                ふだんはオフのまま。オフだと、提灯の紙や面のような
                <b>囲まれた白は残り</b>、外側の背景とまん中の穴だけが消えます。
                白いフチや紙の質感まで全部消したいときだけオンにしてください。
              </p>
            </>
          )}

          <Slider
            label="フチをけずる"
            value={settings.shrink}
            defaultValue={openedWith.shrink}
            min={0}
            max={6}
            onChange={(v) => patch({ shrink: v })}
            format={(v) => `${v}px`}
            note="まわりに白いフチが残ったときに上げます。"
          />
          <Slider
            label="フチのギザギザをとる"
            value={Math.round(settings.feather * 10)}
            defaultValue={Math.round(openedWith.feather * 10)}
            min={0}
            max={30}
            onChange={(v) => patch({ feather: v / 10 })}
            format={(v) => `${(v / 10).toFixed(1)}`}
          />
          <Slider
            label="フチに残った色をぬく"
            value={Math.round(settings.decontaminate * 100)}
            defaultValue={Math.round(openedWith.decontaminate * 100)}
            min={0}
            max={100}
            onChange={(v) => patch({ decontaminate: v / 100 })}
            format={(v) => `${v}`}
            note={
              settings.mode === 'none'
                ? 'すでに透過ずみの画像なので 0 のままでOKです。白フチが焼き付いている画像のときだけ上げてください。'
                : '白い背景から切り抜いたときの、うっすら白いフチを消します。'
            }
          />

          <div className="field">
            <div className="field__row">
              <span className="field__label">指でなぞってなおす</span>
            </div>
            <div className="btn-row">
              <Button
                variant="sm"
                aria-pressed={tool === 'erase'}
                onClick={() => setTool(tool === 'erase' ? null : 'erase')}
                style={
                  tool === 'erase' ? { background: 'var(--ink)', color: 'var(--paper)' } : undefined
                }
              >
                <IconEraser size={18} />
                消しのこりを消す
              </Button>
              <Button
                variant="sm"
                aria-pressed={tool === 'keep'}
                onClick={() => setTool(tool === 'keep' ? null : 'keep')}
                style={
                  tool === 'keep' ? { background: 'var(--ink)', color: 'var(--paper)' } : undefined
                }
              >
                <IconBrush size={18} />
                消えすぎをもどす
              </Button>
              <Button variant="sm" onClick={undo} disabled={undoCount === 0} sound="back">
                <IconUndo size={18} />
                1つ前
              </Button>
            </div>
            <p className="field__note">
              {tool === 'keep'
                ? // なぞった場所は「元の画像そのまま」に戻る。背景の上をなぞれば背景も戻ってしまうので、そこを明示しておく。
                  '消えすぎたフレームの上だけをなぞってください。背景の上をなぞると、背景も戻ってしまいます。'
                : tool === 'erase'
                  ? 'いらないところをなぞると消えます。やりすぎたら「1つ前」で戻せます。'
                  : 'ボタンを押してから、プレビューの上を指でなぞります。'}
            </p>
            {(tool === 'erase' || tool === 'keep') && (
              <Slider
                label="筆の太さ"
                value={brushSize}
                defaultValue={28}
                min={4}
                max={100}
                onChange={setBrushSize}
                format={(v) => `${v}`}
              />
            )}
          </div>

          {/*
            AI の設定は2つとも、ここ（「うまく消えないときは」の中）にしか出さない。
            しかも AI を通ったあとだけ。普段の画面には出さない。
          */}
          {aiTried && (
            <div className="stack">
              <Toggle
                on={quality === 'high'}
                onChange={(v) => {
                  const q: AiQuality = v ? 'high' : 'balanced';
                  aiOptsRef.current = { ...aiOptsRef.current, quality: q };
                  setQuality(q);
                  rerunAi();
                }}
                label="AIを高画質にする（重くなります）"
              />
              {/*
                どちらの AI が上かは、渡されるフレーム次第で入れ替わる。
                BiRefNet はうすい色やグローの境目を粘り、MODNet は人物の輪郭に強い。
                こちらの手もとに本物のフレームは1枚も無いので、
                どちらが良いとは決められない。決めずに、その場で試せるようにする。
              */}
              <Toggle
                on={aiModel === 'alt'}
                onChange={(v) => {
                  const m: AiModel = v ? 'alt' : 'default';
                  aiOptsRef.current = { ...aiOptsRef.current, model: m };
                  setAiModel(m);
                  rerunAi();
                }}
                label="べつのAIで試す（消えかたが変わります）"
              />
              <p className="field__note">
                切り替えると、そのAIをもう一度取りにいきます（通信が要ります）。
                うすい色やグローの境目がうまく残らないときに試してください。
              </p>
            </div>
          )}

          <div className="spacer" />
          <Button variant="ghost" onClick={resetAll} sound="back">
            <IconRefresh size={18} />
            さいしょからやりなおす
          </Button>
        </Disclosure>

        <Button variant="ghost" onClick={onBack} sound="back">
          <IconArrowLeft size={18} />
          べつのフレームをえらぶ
        </Button>
      </div>
    </div>
  );
}

function initialSettings(a: Analysis): CutoutSettings {
  return {
    ...DEFAULT_SETTINGS,
    mode: a.recommended,
    keyColor: a.borderColor,
    tolerance: a.suggestedTolerance,
    // グローがあるデザインだけ境目を広く取る（詳しくは analyze を参照）
    softness: a.suggestedSoftness,
    /*
      フチ削りは既定で 0。
      ネオンのグローや水彩のにじみは「うすい外周」そのものなので、
      1px でも削ると光の出はじめを食ってしまう。
      白フチが気になる人だけ、スライダーで足せばいい。
    */
    shrink: 0,
    // AI の出す境界はもともとなめらかなので、ぼかしは控えめに
    feather: a.recommended === 'color' ? 0.8 : 0.4,
    decontaminate: decontaminateFor(a.recommended),
  };
}

/**
 * すでに透過ずみの画像には、背景色の引き算をかけない。
 *
 * アルファはもう正しく付いているので、そこからさらに背景色を引くと
 * 半透明のグローの色が沈む（水色が緑に寄って暗くなる）。
 * ただし、他のツールで作られた「白フチが焼き付いた透過PNG」もあるので、
 * スライダーで足せる余地は残しておく。
 */
function decontaminateFor(mode: CutoutMode) {
  return mode === 'none' ? 0 : DEFAULT_SETTINGS.decontaminate;
}

function rgbToHex([r, g, b]: [number, number, number]) {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
