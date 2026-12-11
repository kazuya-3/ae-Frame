/*
  検証を1節だけ走らせる版を作る（falsification 用の道具）。

  ── なぜ要るのか ──

  新しく足した検査は、**わざと壊して落ちることを確かめてから**入れる決まりにしている。
  けれど通しの検証は1回 10〜12 分かかるので、検査1つにつき1回まわすと
  落ちることの確認だけで1時間を超える。そうなると、だんだん確かめなくなる。

  やっていることは機械的な切り出しだけ。節のあいだの文は1字も変えないので、
  落ちたときに落ちるのは**本物の検査のコード**。

    node tools/only-section.mjs '名前を入れる場所を配る' > tests/_only.mjs

  出来たものは使い捨て。リポジトリには残さない。
*/
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'tests', 'run.mjs'), 'utf8');
const title = process.argv[2];
if (!title) throw new Error('節の名前を渡してください');

const MARK = "  console.log('\\n■ ";
const start = src.indexOf(MARK + title);
if (start < 0) throw new Error(`節が見つかりません: ${title}`);
let end = src.indexOf(MARK, start + 1);
if (end < 0) end = src.indexOf('\n} finally {');
const headEnd = src.indexOf('\ntry {') + '\ntry {'.length;
const tailStart = src.indexOf('\n} finally {');

process.stdout.write(src.slice(0, headEnd) + '\n' + src.slice(start, end) + src.slice(tailStart));
