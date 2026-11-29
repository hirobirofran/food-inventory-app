# #139 の引き継ぎ（ログイン認証まわりの環境変数 `AUTH_*` の説明不足の解消と命名の見直し）

## 現状（2026-11-30 01:4x JST、中断）

要件定義と変更 1 にオーナーの ok をもらった。実装はまだ始めていない。コミット・ブランチ・PR は無い。

- 拠り所は、要件定義（https://github.com/hirobirofran/food-inventory-app/issues/139#issuecomment-7258690642 ）と、変更 1（#issuecomment-7259119678）。Issue の本文の先頭にも両方のリンクがある
- 方針: 5 つの変数を、Vercel・コード・文書のすべてで新しい名前にする。Auth.js へは `src/auth.config.ts` で値を直接渡す。新しい名前と役割の表は要件定義にある
- 本文の完了条件の 1 つ目（方針の確定）はチェック済み（#issuecomment-7258694990）
- 実現方法の手順 1（Vercel で名前だけ変えられるか）は済んだ。結果は変更 1 の「変更の理由」
- Vercel の 5 つの変数は、まだ古い名前のまま。新しい名前の変数は、本番・デモとも無い（2026-11-30 01:2x JST に確認）

確かめた事実:

- Auth.js（next-auth 5.0.0-beta.32 / @auth/core 0.41.3）は、設定に値が渡されていれば環境変数を読まない（`node_modules/@auth/core/lib/utils/env.js` の 28・39・56〜57 行目）。コードを読んだだけで、動かしてはいない
- `secret` が無いときのエラーは、環境変数ではなく設定の `secret` を見ている（`node_modules/@auth/core/lib/utils/assert.js` 59〜60 行目）
- 公式の文書で「別の名前で渡してよい」と明記があるのは、Google の 2 つだけ（https://authjs.dev/guides/environment-variables ）。`redirectProxyUrl` は既定値が環境変数の設定項目（`node_modules/@auth/core/index.d.ts` 498 行目）。`secret` は設定項目だが、`AUTH_SECRET` の代わりに使ってよいとの明記は見つけられなかった
- `AUTH_ALLOWED_EMAILS` はアプリのコードが読む。Auth.js が古い名前を読みに行く仕組みは効かない。そのため、コードを先に入れると全員がログインできなくなる
- Vercel の今の種類と入れ先（値は書かない）:

  | 変数 | 種類 | 本番の入れ先 | デモの入れ先 |
  |---|---|---|---|
  | `AUTH_SECRET` | Sensitive | Production | Production と Preview（1 件） |
  | `AUTH_GOOGLE_ID` | Sensitive | Production | Production と Preview（1 件） |
  | `AUTH_GOOGLE_SECRET` | Sensitive | Production | Production と Preview（1 件） |
  | `AUTH_ALLOWED_EMAILS` | 暗号化（Sensitive ではない） | Production と Preview（1 件） | Production と Preview（1 件） |
  | `AUTH_REDIRECT_PROXY_URL` | 暗号化（Sensitive ではない） | 無い | Production と Preview（1 件） |

- 本番の `AUTH_ALLOWED_EMAILS` は Preview にも入っている。`docs/SETUP.md` 3-3 の表（本番は Production だけ）とずれている。文書を直すときに合わせる
- Vercel CLI（66.6.0）の `vercel env rm` は、Claude が実行すると人の承認を求めて止まる（`--yes` は承認にならない）。オーナーが入力欄の `!` で実行すると通った。位置で環境を書く形（`preview`）は古く、`--environment preview` を使う

## 失敗（後任向け）

どれも 2026-11-30、このセッション（`76e7c55a-212f-4e22-a2a3-232f58592518`）のチャット。

1. 00:3x JST: 前任の失敗の記録（元・先・読む側を混ぜた）を読んだのに、「値を作る場所・置く場所・読む側」で調べる、と同じ枠で報告した。オーナー「またか！！」「そうじゃねええ」。続けて「利用する箇所と、インテグレーションする箇所で同じ名前を使う必要はねえ」「Vercel もインテグレーションされる側」「Vercel の環境変数はマスターじゃねえ」。#82 の設計（Vercel の変数はスクリプトが外から入れる）を読まずに、Vercel を値の大元として話していた。**再開時は #82 と #87 の本文を読んでから話す**
2. 00:4x JST: ライブラリのコードを読んだだけで「値を渡すコードを書ける」と答え、公式の文書を確かめていなかった。オーナー「公式マニュアルは？（＝公開されている許可されたやりかたなのか？）」。**技術的にできるかは、公式の文書とコードの両方で答える**
3. 00:4x JST: 「名前は指定できる」と読める書き方をした。オーナー「その名前は固定じゃなくてデフォルトであり、指定できるのか？」。正しくは「名前は固定。値を直接渡せば、その名前は使われない」
4. 01:09 JST: 承認をもらった手順に「コードを先に入れればどちらの名前でも止まらない」と書いた。`AUTH_ALLOWED_EMAILS` には当てはまらない。自分で気づき、01:10 に ok を取り直した
5. 01:3x JST: 試験用の変数の削除を、サブエージェントは承認待ちで止めた。オーナーに画面での削除を頼んだが、「画面手作業はミスのあらし」と言われ、CLI を `!` で実行してもらった。**オーナーに頼む作業は、画面ではなく CLI の 1 行を先に出す**

## 再開手順

再開: `claude --resume 76e7c55a-212f-4e22-a2a3-232f58592518`

1. 要件定義と変更 1 を読む（上のリンク）。#82 と #87 の本文も読む
2. 作業ツリーを `.claude/worktrees/i139` に作り、ブランチを切る（本体の作業ツリーでブランチを切り替えない）
3. 値を入れる CLI のスクリプトを作る。先に `vercel env add --help` で、入力欄から値を受け取る形と、デモの Preview（全ブランチ）への入れ方を確かめる。`LOGIN_ENCRYPTION_KEY` はスクリプトが作って直接渡す。値をコマンドの引数に書かない
4. `src/auth.config.ts` で、新しい名前から読んだ値を Auth.js の `secret`・`Google({ clientId, clientSecret })`・`redirectProxyUrl` に渡す。許可リストも新しい名前で読む。コメントに、なぜ値を直接渡すのかを書く
5. `docs/SETUP.md`（3 章ほか）と `.env.local.example` を、新しい名前と、正体・役割・守るもの・漏れたときの影響・Auth.js のどの設定に渡るか・なぜこの名前か、で書き直す
6. 切り替えの順番は要件定義の実現方法の手順 2〜5（デモ → PR のプレビューで確認 → マージの直前に本番 → マージ → 本番で確認）。Sensitive の 3 つは、名前を変えるのではなく、新しい名前で入れて、確認の後に古い名前を消す
7. 古い Google のシークレットは、切り替えた後にオーナーが Google Cloud の画面で無効にする
