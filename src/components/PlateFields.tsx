/**
 * ネームプレートの操作まわり。
 *
 * ── なぜ別の部品にしたのか ──
 *
 * 配る人は**2か所から配る**。背景をけした画面（配るだけの人）と、
 * 位置をあわせる画面（自分のアイコンも作る人）。
 * どちらにも同じものが要るので、置き場所を1つにしてある。
 *
 * ── 2つの顔がある ──
 *
 *   editable  … 配る人。置き場所・字体・色を決める
 *   それ以外  … もらった人。**名前を打つところだけ**
 *
 * もらった人に字体や色を触らせないのは、意地悪ではなく
 * **そろわなくなる**から。この道具が売っているのはそこ1つ。
 */

import type { Dispatch, SetStateAction } from 'react';
import { play } from '../lib/sound';
import { Segmented, Slider, Toggle } from './ui';
import type { Plate } from '../lib/recipe';
import { PLATE_BASE_SIZE, PLATE_FONTS, startPlate } from '../lib/plate';

/**
 * 字の色。
 *
 * 自由な色にはしていない。色を選び放題にすると、フレームの絵から
 * 浮いた色をそのまま焼いてしまう人が必ず出る（そして気づくのは
 * アイコンにしたあと）。フレームの絵柄に乗りやすい色だけを並べる。
 *
 * 白・黒・金はいちばん使うので先頭。あとは桃・水・紫を足した。
 * 名前は1文字にそろえてある。札が細くなっても読めるように。
 */
/**
 * 並べる順。まるい（既定）→ かくばった → 明朝 → ふとい → てがき。
 * 使う人が多そうなものから。PLATE_FONTS の鍵の順に頼らないのは、
 * あとから足したものが途中に挟まっても並びが動かないようにするため。
 */
const FONT_CHOICES: Plate['font'][] = ['round', 'gothic', 'mincho', 'pop', 'hand'];

const COLORS: { value: string; label: string }[] = [
  { value: '#ffffff', label: '白' },
  { value: '#111114', label: '黒' },
  { value: '#f0c66b', label: '金' },
  { value: '#ff8fb1', label: '桃' },
  { value: '#7fd8e8', label: '水' },
  { value: '#b38cf0', label: '紫' },
];

export function PlateFields({
  plate,
  setPlate,
  text,
  setText,
  startY,
  editable,
  /**
   * 大きさのつまみを、ここに出すか。
   *
   * 位置あわせの画面には「名前の大きさ」のつまみがもう在る（うごかすもの→名前）。
   * 背景けしの画面には無いので、そちらだけ出す。同じものを2つ並べない。
   */
  withSize = false,
  /** 字体が間に合っていないあいだ、その理由をここに出す */
  waiting = false,
  /**
   * 「名前をうごかす」状態に切り替える。
   * 絵の上で置き場所を決められる画面だけが渡してくる。
   */
  onMove,
}: {
  plate: Plate | null;
  setPlate: Dispatch<SetStateAction<Plate | null>>;
  text: string;
  setText: (next: string) => void;
  /** 「名前の欄をつける」を押したときに、字をどこへ置くか（書き出しの画素） */
  startY: number;
  editable: boolean;
  withSize?: boolean;
  waiting?: boolean;
  onMove?: () => void;
}) {
  /*
    もらった人の画面。

    板の置き場所はもう決まっているので、出すのは入力欄1つだけ。
    何も打たなければ**何も描かない**（lib/plate.ts）。
    下書きのまま配られた字が他人のアイコンに出るのは、
    いちばん恥ずかしい壊れかたなので、既定値も入れない。
  */
  if (!editable) {
    if (!plate) return null;
    return (
      <div className="field">
        <div className="field__row">
          <span className="field__label">名前</span>
        </div>
        <input
          className="field__text"
          type="text"
          maxLength={20}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="ここに名前を入れられます"
          aria-label="名前"
        />
        <p className="field__note">
          このフレームには<b>名前を入れる場所</b>があります。打った名前が、そのまま絵に入ります。
          <br />
          空のままなら、何も出ません。
          {waiting && (
            <>
              <br />
              <b>いま名前の字体を読み込んでいます。</b>
            </>
          )}
        </p>
      </div>
    );
  }

  /* 配る人の画面 */
  return (
    <div className="field">
      <div className="field__row">
        <span className="field__label">名前を入れる場所</span>
      </div>
      <Toggle
        on={plate !== null}
        onChange={(on) => setPlate(on ? startPlate(startY) : null)}
        label={plate ? '名前の欄をつける' : '名前の欄はつけない'}
      />
      <p className="field__note">
        つけると、<b>受け取った人が自分の名前を打てます</b>。
        置き場所・字体・色はあなたが決めて、<b>打つ字はその人が決めます</b>。
      </p>

      {plate && (
        <>
          <input
            className="field__text"
            type="text"
            maxLength={20}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="れい：なまえ"
            aria-label="見本の名前"
          />
          <p className="field__note">
            置き場所を決めるための<b>見本</b>です。この字は<b>渡りません</b>。
            受け取った人が何も打たなければ、何も出ません。
          </p>
          {/*
            ── 動かせることが分からなかった ──

            置き場所を決める道具（うごかすもの → 名前）は、画面のずっと上に在る。
            名前をつけたところからは 500px ほど離れていて、つながりが見えない。
            実際「名前の位置が動かせないように見える」と言われた。

            **押すところは増やさない。**つけた時点で「名前をうごかす」状態に
            切り替わるようにして、ここにはそう書くだけにする。
            絵は上に貼り付いたままなので、そのまま指で動かせる。
          */}
          {onMove && (
            <p className="field__note">
              <b>置き場所は、上の絵を指でうごかして決めます。</b>
              いま絵をさわると、名前が動きます（絵の中の札にも出ています）。
              <br />
              写真のほうを動かしたくなったら、上の「うごかすもの」で<b>写真</b>に戻してください。
              <button type="button" className="link-quiet" onClick={onMove}>
                名前をうごかす状態にする
              </button>
            </p>
          )}

          {withSize && (
            <Slider
              label="名前の大きさ"
              value={Math.round((plate.size / PLATE_BASE_SIZE) * 100)}
              defaultValue={100}
              min={30}
              max={300}
              curve="geometric"
              onChange={(v) => {
                const size = Math.max(12, (v / 100) * PLATE_BASE_SIZE);
                // 入る幅は字の高さに連れて動かす（決めることを増やさない）
                setPlate((p) => (p ? { ...p, size, width: Math.round(size * 6.5) } : p));
              }}
              format={(v) => `${v}%`}
            />
          )}

          {/*
            字の下にしく板。

            はじめ「板はフレームの絵に描いてあるので要らない」としていたが、
            **帯の無いフレームを数に入れていなかった。**そういうフレームでは
            字が絵の上に裸で乗って、どこに置いても読みにくい。
            帯のあるフレームでは「なし」のまま（二重にならない）。
          */}
          <div className="field__row">
            <span className="field__label">名前のしたじき</span>
          </div>
          <Segmented<NonNullable<Plate['board']>>
            ariaLabel="名前のしたじき"
            wrap
            value={plate.board ?? 'none'}
            onChange={(board) => setPlate((p) => (p ? { ...p, board } : p))}
            options={[
              { value: 'none', label: 'なし' },
              { value: 'dark', label: '黒い板' },
              { value: 'light', label: '白い板' },
              { value: 'band-dark', label: '黒い帯' },
              { value: 'band-light', label: '白い帯' },
            ]}
          />
          <p className="field__note">
            フレームに<b>名前を書く帯がもともと在る</b>なら「なし」。
            無いフレームでは、板をしくと読めるようになります。
            <br />
            「帯」は<b>端から端まで</b>通ります。板は名前の長さに合わせて縮みます。
          </p>

          <div className="field__row">
            <span className="field__label">字体</span>
          </div>
          {/*
            選んだものが、すぐ上の絵に出る。字体の見本をここに並べると、
            並べたぶんだけ字体を取りにいくことになるので、見本は出さない。
            （取りにいくのは、選んだ1つだけ）
          */}
          <Segmented<Plate['font']>
            ariaLabel="字体"
            wrap
            value={plate.font}
            onChange={(font) => setPlate((p) => (p ? { ...p, font } : p))}
            options={FONT_CHOICES.map((value) => ({ value, label: PLATE_FONTS[value].label }))}
          />
          <p className="field__note">
            えらんだ字体だけを取りにいきます。<b>切り替えると少し待ちます。</b>
          </p>

          <div className="field__row">
            <span className="field__label">字の色</span>
          </div>
          <Segmented<string>
            ariaLabel="字の色"
            wrap
            value={plate.color}
            onChange={(color) => setPlate((p) => (p ? { ...p, color } : p))}
            options={COLORS}
          />

          <div className="field__row">
            <span className="field__label">ふちどり</span>
          </div>
          <Segmented<Plate['edge']>
            ariaLabel="ふちどり"
            wrap
            value={plate.edge}
            onChange={(edge) => setPlate((p) => (p ? { ...p, edge } : p))}
            options={[
              { value: 'none', label: 'なし' },
              { value: 'white', label: '白' },
              { value: 'black', label: '黒' },
            ]}
          />
          <p className="field__note">
            字と板の色が近いと読めなくなります。ふちどりを付けておくと、
            どんな板の上でも読めます。
          </p>
          <button
            type="button"
            className="link-quiet"
            onClick={() => {
              play('back');
              // 置き場所だけもどす。字体・色・ふちどりは選んだものを残す
              setPlate((p) =>
                p
                  ? { ...startPlate(startY), font: p.font, color: p.color, edge: p.edge }
                  : startPlate(startY),
              );
            }}
          >
            名前の置き場所をもどす
          </button>
          {waiting && (
            <p className="field__note">
              <b>いま名前の字体を読み込んでいます。</b>間に合うまで保存できません。
            </p>
          )}
        </>
      )}
    </div>
  );
}
