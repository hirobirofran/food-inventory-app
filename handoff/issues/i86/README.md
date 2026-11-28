# #86 の引き継ぎ（WIF 移行 4/7: デモのシートを入れ直す seed を、SA の鍵なしで動かす）

## 現状（2026-11-28 13:30Z）

完了条件は、引き継ぎ（この README）を除いてすべて確かめた。

- 拠り所は、要件定義のコメント（https://github.com/hirobirofran/food-inventory-app/issues/86#issuecomment-7239173841 ）と、変更 1（#issuecomment-7239509751）
- PR #133 はマージ済み。main は 2feb297。main の CI は通った
- 完了条件の確認は #issuecomment-7239746650、seed の前後の記録は #issuecomment-7239896677
- seed（`npm run seed:demo`）は、SA の鍵を読まない。手元の PC のログイン情報（ADC）で、アプリの SA の権限を借りて動く。手順は `docs/SETUP.md` の 8 章
- 本番を守る確認は `scripts/seed-guard.ts` にある。デモか本番の ID が無いとき、ID の形でないとき、2 つが同じときに、Sheets を呼ぶ前に止まる
- `.env.local.example` から、SA の鍵とメールの 2 行を消した（変更 1）。Vercel に入れる鍵の説明（`docs/SETUP.md` の 2-6）は残っている
- オーナーの PC の `.env.local` に、デモと本番のシートの ID を足してある。ADC は、8 章の手順どおりに消してある。seed をもう一度動かすときは、8 章のログインから行う

実機で確かめた事実：

- SA を借りる形の ADC を、鍵なし・スコープ指定の `GoogleAuth` で読むと、Sheets を読み書きできる。ADC の quota project の設定は要らなかった（#issuecomment-7239196002、https://github.com/hirobirofran/food-inventory-app/pull/133#issuecomment-7239447300 ）
- `gcloud auth application-default revoke` は、SA を借りる形の ADC にも効く（ファイルが消える。「サーバー側では取り消せない」という警告が 1 行出る）
- Node の `--env-file` は、同じ名前の環境変数があると、ファイルより環境の値を使う

後の Issue への申し送り：

- #134：`.env.local` でデモと本番の ID を逆に書くと、確認を通る。seed が借りるアプリの SA は、本番のシートも編集できるため。この穴は #134 で扱う（オーナーが、別の Issue にすると決めた。2026-11-28 13:04Z）
- #88：アプリ（`src/lib/sheets.ts`）は、まだ鍵を読む。今回、`src/` は変えていない
- #89：オーナーのアカウントがアプリの SA を借りる許可は、seed が使っている。#134 が済むまでは外せない
- #95：残りの完了条件（seed がデモのシートに対して動く）は、今回の実行で確かめられる。記録は #95 に書く

見送った指摘（理由はリンク先にある）：

- 「値が無い」と「ID の形でない」の確認を 1 つにまとめる案（https://github.com/hirobirofran/food-inventory-app/pull/133#issuecomment-7239544170 ）
- 止まったときのメッセージを「`.env.local` か環境変数」に変える案（https://github.com/hirobirofran/food-inventory-app/pull/133#discussion_r4727112207 ）

## 失敗（根拠付き）

1. **前後が分からない確かめ方を、オーナーに頼んだ**
   - 何をした：seed の実行の後に、「デモのシートを開き、行が入ったか見てください」と頼んだ。実行の後のシートを見るだけでは、変わったかどうか分からない
   - 根拠：2026-11-28 13:19Z、オーナーの指摘（前後が無いと分からず、確認できない、という趣旨。Claude Code のチャット、セッション b5d73d69）。前後の記録は、道具で取れていた（#issuecomment-7239896677）
   - 正しくは：確かめを頼む前に、何と何を比べれば分かるかを決める。道具で取れる前後の記録（行数、最終更新の時刻と更新者）を先に示し、人に頼むのは、見る場所と OK の基準を言えるものだけにする
2. **出典を開かずに、コメントに「文書に合わせる」と書かせた**
   - 何をした：セルフレビューが「Google の文書が、ID を取り出す正規表現を示している」と書いたのを確かめずに、修正の指示に写した。コードのコメントに「文書が示している文字の範囲に合わせる」と入った。文書を開くと、記号の種類も正規表現も載っていなかった
   - 根拠：/code-review の指摘（https://github.com/hirobirofran/food-inventory-app/pull/133#discussion_r4727083675 ）への対応で分かった。直したコミットは 3bd0d53（返信は https://github.com/hirobirofran/food-inventory-app/pull/133#discussion_r4727112876 ）
   - 正しくは：レビューが挙げた出典は、開いて確かめてから、指示やコメントに書く
3. **文書の節を見出しの名前で指す形にして、すぐに章の番号に直した**
   - 何をした：セルフレビューの指摘で、失敗時の案内などが文書の節を見出しの名前で指す形にした（2596a9b）。/simplify で、このリポジトリのほかの所は章の番号で指していると指摘され、番号に直した（27fac87）
   - 根拠：/simplify の記録（https://github.com/hirobirofran/food-inventory-app/pull/133#issuecomment-7239544170 ）
   - 正しくは：指し方を変える指摘を採る前に、リポジトリのほかの所がどう指しているかを調べる

## 再開手順

#86 の作業は、この README のコミットと、Issue のクローズで終わる。再開は不要。

続きの作業（#87、#88、#134）を始めるときは：

1. その Issue の本文を要求として読み、ADR-0003 のとおり、要件定義の案をオーナーに見せる
2. この README の「後の Issue への申し送り」と「失敗」を読む
3. seed を動かすときは、`docs/SETUP.md` の 8 章のとおりにする

このセッションに戻るとき：

`claude --resume b5d73d69-e6b8-41a0-8c8f-2dbb8cad14f0`
