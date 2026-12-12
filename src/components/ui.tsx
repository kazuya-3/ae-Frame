/**
 * 共通部品。
 * どれも「押したら鳴る」を部品側で持っているので、画面側は音のことを考えなくていい。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { play, unlockAudio, type SoundName } from '../lib/sound';
import { IconChevron, IconInfo, IconWarn, IconCheck, IconRefresh } from './Icons';

/* ---------------- ボタン ---------------- */

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary' | 'ghost' | 'icon' | 'sm';
  sound?: SoundName | null;
};

export function Button({
  variant = 'default',
  sound = 'tap',
  className,
  onClick,
  ...rest
}: ButtonProps) {
  const cls = [
    'btn',
    variant === 'primary' && 'btn--primary',
    variant === 'ghost' && 'btn--ghost',
    variant === 'icon' && 'btn--icon',
    variant === 'sm' && 'btn--sm',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={cls}
      onPointerDown={unlockAudio}
      onClick={(e) => {
        if (sound) play(sound);
        onClick?.(e);
      }}
      {...rest}
    />
  );
}

/* ---------------- トグル ---------------- */

export function Toggle({
  on,
  onChange,
  label,
  icon,
  title,
}: {
  on: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  icon?: ReactNode;
  title?: string;
}) {
  return (
    <button
      type="button"
      className="toggle"
      aria-pressed={on}
      title={title}
      aria-label={title ?? label}
      onPointerDown={unlockAudio}
      onClick={() => onChange(!on)}
    >
      {icon}
      <span className="toggle__track">
        <span className="toggle__knob" />
      </span>
      {label && <span className="toggle__label">{label}</span>}
    </button>
  );
}

/* ---------------- スライダー ---------------- */

/**
 * つまみ＋数字。
 *
 * ── なぜ数字を直接打てるようにしたか ──
 *
 * つまみだけだと、狙った値でぴたりと止められない。
 * 「1にしたい」のに 1 と 2 のあいだで往復する、というのが実際に起きる。
 * とくに幅の狭いスマホでは、1px の差が数値の 2〜3 になる。
 *
 * 右の数字を、読むだけのものから**打てるもの**に変えた。
 * つまみは今までどおり。急ぐ人はつまみ、狙いがある人は数字。
 *
 * 打っている途中は文字のまま持っておく（「1」を消して「12」にしたいとき、
 * 空になった瞬間に 0 へ丸めると打ち直せない）。確定したときだけ、
 * 範囲に収めて刻みに合わせる。
 *
 *
 * ── なぜ「もどす」が出たり消えたりするのか ──
 *
 * 触っていない項目に「もどす」が付いていても、押すところが増えるだけで
 * 何の助けにもならない。**変えたものにだけ**出す。
 * 出ているということは「ここを触った」という印にもなる。
 */
export function Slider({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
  format,
  note,
  defaultValue,
  curve = 'linear',
  onGrab,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
  note?: string;
  /** 開いたときの値。これと違うときだけ「もどす」を出す */
  defaultValue?: number;
  /**
   * 目盛りの刻みかた。
   *
   * ── なぜ等間隔でないものが要るのか ──
   *
   * 「大きさ」のつまみは 15%〜400%。等間隔だと、**100% がレールの 22% の
   * ところに来る**。つまり「小さくする」は左端の 1/5 に押しこめられ、
   * 残りの 4/5 はほとんど使わない拡大側になる。
   * 写真を枠の内側に収めたい人は、その狭いところで 40%台を狙うことになる。
   *
   * 'geometric' は、**同じ距離を動かすと同じ倍率だけ変わる**目盛り。
   * 100% がまん中あたりに来て、縮める側と伸ばす側が同じ広さになる。
   * 大きさのように「倍率」で感じるものは、こちらが実際の感覚に合う。
   *
   * 外から見える値（value・onChange・数字の欄）は、どちらでも実寸のまま。
   * 変わるのはレール上の位置だけ。min が 0 以下のときは意味が無いので
   * 等間隔に落とす。
   */
  curve?: 'linear' | 'geometric';
  /**
   * レールを引いているあいだ、「いま何をいくつにしているか」を外へ渡す。
   * 離したら null。
   *
   * ── なぜ要るのか ──
   *
   * 携帯では、つまみの名前と数字が**先に画面の外へ出ていく**。
   * プレビューは上に貼り付いているので、送ったさきに残るのはレールだけ。
   * 何を動かしているのかも、いくつなのかも分からないまま引くことになる。
   * 実際に画面を撮って並べたら、名前の無いレールが浮いていた。
   *
   * 受け取る側（位置あわせの画面）は、これをプレビューの中の札に出す。
   * 札は貼り付いた絵の中にいるので、**どこまで送っても見えている**。
   * 画面に新しいものを足さずに済む。
   */
  onGrab?: (text: string | null) => void;
}) {
  const id = useId();
  /*
    レールの目盛り。等比のときは 0〜1000 の「位置」で持ち、
    表に出すときだけ実寸へ戻す。刻み(step)は実寸のほうに掛ける。
  */
  const geo = curve === 'geometric' && min > 0 && max > min;
  const POS = 1000;
  const toPos = (v: number) =>
    geo ? Math.round((Math.log(v / min) / Math.log(max / min)) * POS) : v;
  const fromPos = (p: number) => {
    if (!geo) return p;
    const raw = min * Math.pow(max / min, p / POS);
    const snapped = Math.round(raw / step) * step;
    return Number(Math.min(max, Math.max(min, snapped)).toFixed(6));
  };
  /** 打っている途中の文字。null のあいだは value をそのまま見せる */
  const [typing, setTyping] = useState<string | null>(null);

  /** 打ち終わったものを、範囲と刻みに収める */
  const commit = (raw: string) => {
    setTyping(null);
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n)) return; // 空・数字でない → 元の値のまま
    const snapped = Math.round(n / step) * step;
    const clamped = Math.min(max, Math.max(min, snapped));
    // 小数の刻みで 0.30000000000000004 のような値にならないように丸める
    const fixed = Number(clamped.toFixed(6));
    if (fixed !== value) {
      play('tick');
      onChange(fixed);
    }
  };

  const changed = defaultValue !== undefined && value !== defaultValue;

  /* 引いているあいだだけ、札に出す文字を作る */
  const grabbed = useRef(false);
  const say = (v: number) => `${label} ${format ? format(v) : v}`;
  const release = () => {
    if (!grabbed.current) return;
    grabbed.current = false;
    onGrab?.(null);
  };

  return (
    <div className="field">
      <div className="field__row">
        <label className="field__label" htmlFor={id}>
          {label}
        </label>
        {changed && (
          <button
            type="button"
            className="field__reset"
            onClick={() => {
              play('back');
              setTyping(null);
              onChange(defaultValue);
            }}
          >
            <IconRefresh size={13} />
            もどす
          </button>
        )}
        <input
          className="field__value"
          type="text"
          /* スマホで数字のキーボードを出す。type=number のスピナーは小さすぎて押せない */
          inputMode="decimal"
          value={typing ?? String(format ? format(value) : value)}
          aria-label={`${label}（数字で入力）`}
          onFocus={(e) => {
            unlockAudio();
            // 単位付きの表示（100% など）は、打ち始めたら数字だけにする
            setTyping(String(value));
            requestAnimationFrame(() => e.target.select());
          }}
          onChange={(e) => setTyping(e.target.value)}
          onBlur={(e) => commit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.currentTarget.blur();
            }
            if (e.key === 'Escape') {
              setTyping(null);
              e.currentTarget.blur();
            }
          }}
        />
      </div>
      <input
        id={id}
        type="range"
        min={geo ? 0 : min}
        max={geo ? POS : max}
        step={geo ? 1 : step}
        value={toPos(value)}
        aria-valuetext={geo ? String(format ? format(value) : value) : undefined}
        onPointerDown={() => {
          unlockAudio();
          grabbed.current = true;
          onGrab?.(say(value));
          /*
            離したのは窓ぜんたいで聞く。

            レールは**ブラウザ自身がポインタを取る**ので、こちらから
            setPointerCapture を足すと、その場で lostpointercapture が来て
            「もう離した」ことにされる（実際そうなって、札が一度も出なかった）。
            レールの外で指を離すこともあるので、窓で聞くほうが確か。
          */
          addEventListener('pointerup', release, { once: true });
          addEventListener('pointercancel', release, { once: true });
        }}
        onKeyUp={release}
        onChange={(e) => {
          const next = fromPos(Number(e.target.value));
          setTyping(null);
          if (grabbed.current) onGrab?.(say(next));
          if (next === value) return; // 位置は動いたが実寸は同じ。音まで鳴らさない
          play('tick');
          onChange(next);
        }}
      />
      {note && <p className="field__note">{note}</p>}
    </div>
  );
}

/* ---------------- セグメント選択 ---------------- */

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  /**
   * えらぶものが多いときに、折り返して並べる。
   *
   * 1本の帯のままだと、選べるものが増えるほど1つが細くなる。
   * 携帯の幅（324px）で6つ並べると1つ54px、字が2文字でもう詰まる。
   * 押しまちがいは「読めない」より直しにくいので、折り返す。
   */
  wrap = false,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel?: string;
  wrap?: boolean;
}) {
  return (
    <div
      className={wrap ? 'segmented segmented--wrap' : 'segmented'}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="segmented__btn"
          aria-pressed={value === o.value}
          onPointerDown={unlockAudio}
          onClick={() => {
            if (o.value !== value) play('toggleOn');
            onChange(o.value);
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* ---------------- 折りたたみ ---------------- */

export function Disclosure({
  title,
  icon,
  children,
  defaultOpen = false,
}: {
  title: string;
  icon?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="disclosure" data-open={open}>
      <button
        type="button"
        className="disclosure__btn"
        aria-expanded={open}
        onPointerDown={unlockAudio}
        onClick={() => {
          play(open ? 'toggleOff' : 'toggleOn');
          setOpen(!open);
        }}
      >
        {icon}
        {title}
        <IconChevron className="disclosure__chev" size={20} />
      </button>
      {open && <div className="disclosure__body">{children}</div>}
    </div>
  );
}

/* ---------------- 注意書き ---------------- */

export function Note({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warn' | 'ok';
  children: ReactNode;
}) {
  const Icon = tone === 'warn' ? IconWarn : tone === 'ok' ? IconCheck : IconInfo;
  return (
    <div className={`note ${tone === 'warn' ? 'note--warn' : tone === 'ok' ? 'note--ok' : ''}`}>
      <Icon className="note__icon" size={18} />
      <div>{children}</div>
    </div>
  );
}

/* ---------------- 画像を置く場所 ---------------- */

export function DropZone({
  title,
  sub,
  icon,
  onFile,
  accept = 'image/*',
}: {
  title: string;
  sub: string;
  icon: ReactNode;
  onFile: (file: File) => void;
  accept?: string;
}) {
  const [over, setOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handle = useCallback(
    (file: File | undefined | null) => {
      if (!file) return;
      play('drop');
      onFile(file);
    },
    [onFile],
  );

  // どこにでも貼り付けられるようにしておく（スクショを撮ってそのまま Ctrl+V）
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'));
      if (item) handle(item.getAsFile());
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handle]);

  return (
    <div
      className="drop"
      data-over={over}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        handle(e.dataTransfer.files?.[0]);
      }}
      onClick={() => {
        unlockAudio();
        inputRef.current?.click();
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
    >
      {icon}
      <span className="drop__title">{title}</span>
      <span className="drop__sub">{sub}</span>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        onChange={(e) => {
          handle(e.target.files?.[0]);
          e.target.value = ''; // 同じファイルをもう一度選べるように
        }}
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}

/* ---------------- 進捗バー ---------------- */

export function Progress({ value, label }: { value: number; label: string }) {
  return (
    <div>
      <div className="progress-label">
        <span>{label}</span>
        <span>{Math.round(value * 100)}%</span>
      </div>
      <div
        className="progress"
        role="progressbar"
        aria-valuenow={Math.round(value * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <div className="progress__bar" style={{ width: `${Math.max(3, value * 100)}%` }} />
      </div>
    </div>
  );
}

/* ---------------- ボトムシート ---------------- */

export function Sheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  /*
    画面いっぱいに出すものは、かならず body 直下に置く。

    position: fixed は「画面」を基準にするが、transform のかかった親が
    ひとつでもあると、その親を基準にしてしまう。ステップ3のカードには
    出現アニメーション（transform）が掛かっているので、その中でこれを開くと
    「画面いっぱい」のつもりがカードの中の小さな四角になる。

    DOM には居るし、目に見えてもいるので、検証の「表示されているか」は通ってしまう。
    寸法を測るまで気づけなかった。
  */
  return createPortal(
    <div className="sheet-backdrop" onClick={onClose} role="presentation">
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="sheet__grip" />
        {children}
      </div>
    </div>,
    document.body,
  );
}
