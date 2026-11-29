---
audience: このアプリを Google Cloud と Vercel で動かす人と、今の環境を保守する人。Git・Node.js・ターミナルは使えるが、このアプリの Google Cloud と Vercel の設定は知らない。
purpose: コードの外（Google Cloud と Vercel の画面）にあってリポジトリからはわからない設定を残し、同じ環境を作り直したり、本番を壊さずに変更を確かめたりできるようにするため。
updated: 2026-11-29
---

# 環境構築手順書

## 前提

- Node.js がインストール済み。版は `.nvmrc` を見る（CI も同じファイルで版を決める）。その系列の新しい版を使う。古い版では、テストで使う jsdom が動かないことがある（jsdom が求める版は `node_modules/jsdom/package.json` の `engines`）
- Git がインストール済み
- Google アカウントを持っている
- Vercel に本番とデモの 2 つのプロジェクトがあり、どちらも GitHub のこのリポジトリを取り込んでいる。作るときは、Vercel ダッシュボードでこのリポジトリを 2 回取り込み、名前を分ける（[Vercel: Deploying Git Repositories](https://vercel.com/docs/git)）。2 つの違いは 4 章「環境の定義」

本番とデモは、Vercel の別々のプロジェクト。どちらのプロジェクトにも 2 つの環境がある。Production は main のコードを固定 URL で動かす環境、Preview は PR のコードを PR ごとの URL で動かす環境（プレビュー）。

---

## 1. 開発環境の準備

手元の環境（ローカル）を使うのは次の 4 つだけ。画面は動かさない。

- コードを直し、push の前にテスト・型チェック・lint（`npm test`・`npx tsc --noEmit`・`npm run lint`。5 章）を通す。同じ 3 つは PR の CI でも走る
- デモのシートを `npm run seed:demo` で入れ直す（8 章）
- Terraform を GitHub Actions から動かすための土台を、初回に 1 回だけ `infra/bootstrap/bootstrap.sh` で作る（6 章）。このスクリプトに渡す変数は `.env.local` に書ける
- アプリが鍵なしで Google Cloud に入るための変数を、`npm run vercel:env-wif` で Vercel に入れる（9 章）。このスクリプトも `.env.local` を読む

`.env.local` にログイン用の値は書かない。

次のコマンドで、リポジトリを手元に取ってきて、使うパッケージを入れる。

```bash
# リポジトリのクローン
git clone https://github.com/hirobirofran/food-inventory-app.git
cd food-inventory-app

# 依存パッケージのインストール
npm install
```

ローカル（`npm run dev`）では Google ログインを使えないので、http://localhost:3000 を開いてもアプリの画面は使えない。Google に登録するログイン後の戻り先の URL（3-2）に localhost を入れておらず、ログインを省く仕組みも無いため。画面の動きは、PR を作ると Vercel が作るデモ用プレビューで確かめる（4 章「PR の確認手順」）。

---

## 2. Google Cloud と Vercel の設定（ログイン以外）

### 2-1. Google Cloud Console でプロジェクト作成

1. https://console.cloud.google.com/ を開く
2. 「新しいプロジェクト」を作成（名前例: `food-inventory`）
3. 作成したプロジェクトを選択

### 2-2. Google Sheets API を有効化

1. 「APIとサービス」→「ライブラリ」を開く
2. "Google Sheets API" を検索して有効化
3. "Google Drive API" も同様に有効化

### 2-3. サービスアカウントの作成

1. 「APIとサービス」→「認証情報」を開く
2. 「認証情報を作成」→「サービスアカウント」
3. 名前を入力して作成（ロールは「編集者」）
4. 作成したサービスアカウントをクリック
5. 「キー」タブ→「キーを追加」→「JSONキーを作成」
6. JSONファイルがダウンロードされる（**このファイルは厳重に管理。GitHubにアップしない**）

### 2-4. スプレッドシートの準備

本番用とデモ用に 1 枚ずつ作る。どちらも次の手順で作り、サービスアカウントと共有する。

1. Google スプレッドシートで新規作成
2. シート名を `inventory` に変更
3. 1行目にヘッダーを追加:
   ```
   id | name | category | quantity | unit | expiryDate | storageLocation | minQuantity | note
   ```
4. スプレッドシートをサービスアカウントのメールアドレスと共有（編集権限）
   - サービスアカウントのメール: `xxx@food-inventory.iam.gserviceaccount.com`
5. スプレッドシートIDをURLから取得
   - URL: `https://docs.google.com/spreadsheets/d/【ここがID】/edit`

### 2-5. Gemini の API キーを作る

レシピ提案（AI）に使うキーを作る。

1. Google AI Studio（https://aistudio.google.com/ ）を開く
2. API キーを作る（[Google: Using Gemini API keys](https://ai.google.dev/gemini-api/docs/api-key)）
3. 作ったキーを 2-6 の `GEMINI_API_KEY` に使う

- 無料枠で使うときは、請求先アカウントの無いプロジェクトでキーを作る。請求先アカウントのある Google Cloud プロジェクトに紐づいたキーは、無料枠とは別の扱いになる

### 2-6. Vercel に環境変数を入れる（ログイン以外）

アプリは、Sheets に接続する値などを Vercel の環境変数から読む。下の表は、どのプロジェクトのどの環境に、何を入れるかを示す。

| 変数 | 入れる値 | Type | 本番プロジェクト | デモプロジェクト |
|---|---|---|---|---|
| `GOOGLE_SPREADSHEET_ID` | 2-4 で取得したスプレッドシート ID。本番とデモで別のシート | Secret | Production | Production と Preview |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | 2-3 で作ったサービスアカウントのメールアドレス | Secret | Production | Production と Preview |
| `GOOGLE_PRIVATE_KEY` | JSON キーの `private_key` の値 | Secret | Production | Production と Preview |
| `GEMINI_API_KEY` | 2-5 で作った API キー | Secret | Production | Production と Preview |
| `NEXT_PUBLIC_APP_ENV` | `demo`（画面にデモのバナーを出す） | Config | 入れない | Production と Preview |

1. Vercel ダッシュボードで本番プロジェクト（food-inventory-app）を開く
2. 「Settings」→「Environment Variables」を開く
3. Key に変数名、Value に上の表の値を入れる
4. Type を上の表のとおりに選ぶ
5. Environments で、上の表の環境にチェックを入れる。デモで Production と Preview の両方に入れる変数は、ここでは Production だけにチェックを入れる
6. 「Save」を押す
7. 本番の行を全部入れたら、デモプロジェクト（food-inventory-demo）を開いて 2〜6 を行う
8. デモの各行を編集し、Environments に Preview のチェックを足して保存する

- 最初から Production と Preview の両方にチェックを入れて保存すると、Production 用と Preview 用の 2 行に分かれる（2026-10-25 に確かめた）。値を変えるとき（3-6 など）に 2 行とも直すことになるので、手順 5 と 8 のように 1 行にまとめる
- Config の値を画面で見るときは、Vercel が本人確認（認証コードかパスキー）を求める
- 変数は新しいデプロイにしか効かない。反映（Redeploy）は、ログインの変数も入れた後に 3-4 でまとめて行う
- アプリが鍵なしで Google Cloud に入るための変数は、この表に無い。画面では入れず、9 章のスクリプトで入れる
- `.env.local` を作るのは、デモのシートを入れ直す `npm run seed:demo`（8 章）と、6 章・9 章のスクリプトを使うときだけ。書く変数は `.env.local.example` にある

---

## 3. Google アカウントでのログイン

このアプリは、許可リストに載せた Google アカウントだけがログインできる（Auth.js）。許可リストは、Vercel の環境変数 `AUTH_ALLOWED_EMAILS` に書いたメールアドレス。設定する場所は Google Cloud と Vercel の 2 か所。この設定が済むまで、本番・デモ・プレビューのどれもログインできない。

### 3-1. AUTH_SECRET を作る

1. 手元の端末（PowerShell・ターミナルのどれでもよい）で次を実行する。Node.js（前提）だけで動く
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
2. 出力された文字列を 3-3 の `AUTH_SECRET` に使う。本番用とデモ用に 2 回実行して、別々の値にする。Secret は保存した後に画面で見られないので、3-3 で入れ終わるまで端末の画面を閉じない

- デモの Production と Preview には同じ値を入れる。理由は 3-3 の「プレビューでのログインの流れ」

### 3-2. Google Cloud で OAuth クライアントを作る

〈登録後に確認〉は、Google Auth Platform を登録した後でないと画面に出ないため、表記をまだ確かめていない箇所。

1. https://console.cloud.google.com/ で 2-1 のプロジェクトを選ぶ
2. 上部の検索欄に「Google Auth Platform」と入れて開く
3. 「Google Auth Platform はまだ構成されていません」と出たら、「開始」を押す。出なければ（登録済みなら）手順 5 へ進む
4. 「プロジェクト構成」の画面で、次の 4 段を順に入れる。各段は「次へ」で進む。最後の「終了」で「続行」を押してから、「作成」を押す
   1. 「アプリ情報」: 「アプリ名」に `食材管理アプリ` と入れ、「ユーザー サポートメール」で自分のアドレスを選ぶ。アプリ名は後から左のメニューの「ブランディング」で変えられる
   2. 「対象」: 「外部」を選ぶ。「内部」は、Google Workspace の組織に属するプロジェクトで、組織の中の人だけが使うアプリ向け。個人の Google アカウントで作ったプロジェクトと、家族の個人アカウントで使うこのアプリは「外部」になる
   3. 「連絡先情報」: 「メールアドレス」に自分のアドレスを入れる
   4. 「終了」: 「Google API サービス: ユーザーデータに関するポリシーに同意します。」にチェックを入れ、「続行」を押す
5. 登録済みだったときは、左のメニューの「対象」で、ユーザーの種類が「外部」になっているかを見る〈登録後に確認〉
6. 左のメニューの「クライアント」で「クライアントを作成」を押す
7. 「アプリケーションの種類」で「ウェブ アプリケーション」を選ぶ。「名前」は `食材管理アプリ` にする（コンソールで見分けるための名前で、ログインする人には出ない）
8. 「承認済みのリダイレクト URI」の「URI を追加」で次の 2 つを足し、「作成」を押す。「承認済みの JavaScript 生成元」は空のままでよい
    ```
    https://food-inventory-app-nu.vercel.app/api/auth/callback/google
    https://food-inventory-demo.vercel.app/api/auth/callback/google
    ```
9. 表示されたダイアログは開いたままにして、3-3 に進む。ダイアログのクライアント ID とクライアントシークレットを 3-3 で使う

- 公開ステータスは「テスト」〈登録後に確認〉のままにする（左のメニューの「対象」で見える）。アプリの公開は行わない
- 「データアクセス」でスコープは足さない
- Google のログイン画面には、アプリ名ではなく、開いたサイトのホスト名（例: `food-inventory-demo.vercel.app`）が「〜にログイン」と出る（2026-10-25 に確かめた）。上の「OAuth の公開ステータスとユーザーの種類」には、公開済みでブランディングの確認を受けていないアプリは名前とロゴを出さない、とある。テストのアプリについての記述は無い
- 作成画面の注記のとおり、設定が有効になるまで 5 分から数時間かかることがある。作ってすぐにログインを試して失敗したら、時間をおいてもう一度試す（2026-10-25 は、URI を足してから数分待つと通った）
- 手順 8 の 1 行目は本番、2 行目はデモの固定 URL（4 章「環境の定義」の表と同じ）
- テストのアプリには、ふつうはテストユーザー（100 人まで）として登録した人しかログインできない。ただし名前・メール・プロフィール（スコープ `openid`・`email`・`profile`）だけを求めるアプリは例外で、テストユーザーの登録が要らない（[Google: Manage App Audience](https://support.google.com/cloud/answer/15549945)、[Google: OAuth の公開ステータスとユーザーの種類](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)）。テストユーザーを登録していない状態で、警告の画面も出ずに Google の同意画面まで進めることを確かめた（2026-10-25）。2 つ目のページには「警告の画面が出る」とあるが、実際は 1 つ目のページのとおり出なかった。このアプリが求めるのはこの 3 つだけ（Auth.js の Google ログインの既定値）
- 同じ例外で、テストのアプリにかかる「7 日での失効」（リフレッシュトークンの期限）もかからない（[Google: Refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)）
- 誰が入れるかは Google ではなく、アプリの許可リスト（3-3）で決まる
- Google Cloud の IAP（Identity-Aware Proxy）は使わない。IAP は Google Cloud のロードバランサや Cloud Run を通る通信を守る仕組み（[Google: IAP の概要](https://docs.cloud.google.com/iap/docs/concepts-overview)）。Vercel のアプリに付けるには、有料のロードバランサと独自ドメインを用意してその裏に Vercel を置く必要があり、それでも Vercel の URL に直接来る通信は IAP を通らないため。IAP を使わないので、IAM の「IAP-secured Web App User」の役割も要らない
- リダイレクト URI は完全一致で照合され、ワイルドカードは使えない。localhost は登録しない
- クライアントシークレットは作成時にしか表示されない。失くしたら 3-6 で取り替える

### 3-3. Vercel に環境変数を入れる

2-6 と同じ手順で、下の表の値を入れる。表の見方も 2-6 と同じ。

| 変数 | 入れる値 | Type | 本番プロジェクト | デモプロジェクト |
|---|---|---|---|---|
| `AUTH_SECRET` | 3-1 で作った文字列。本番とデモで別の値 | Secret | Production | Production と Preview（同じ値） |
| `AUTH_GOOGLE_ID` | 3-2 のダイアログのクライアント ID。本番とデモで同じ値 | Secret | Production | Production と Preview |
| `AUTH_GOOGLE_SECRET` | 3-2 のダイアログのクライアントシークレット。本番とデモで同じ値 | Secret | Production | Production と Preview |
| `AUTH_ALLOWED_EMAILS` | ログインを許すメールアドレス（例: `alice@example.com,bob@example.com`）。プロジェクトごとに決める | Config | Production | Production と Preview |
| `AUTH_REDIRECT_PROXY_URL` | `https://food-inventory-demo.vercel.app/api/auth` | Config | 入れない | Production と Preview |

全部入れたら 3-4 に進む。

- `AUTH_ALLOWED_EMAILS` は、Google アカウントに表示されるアドレスをそのまま半角カンマ区切りで書く。大文字小文字は区別しない。空だと誰もログインできない
- Secret 型は保存後に値を読めず、Config 型にも変えられない。許可リストは人を足すたびに全文を見直すので Config にする
- 許可リストの値（メールアドレス）はリポジトリに書かず、Vercel にだけ置く

プレビューでのログインの流れ:

1. プレビューの URL は PR ごとに変わるので、Google に登録できない。そこでプレビューは、Google に「戻り先はデモの固定 URL」と伝える。このとき、ログインの要求に自分の URL を書き添える
2. Google は、ログインが済むとデモの固定 URL に戻す
3. デモの固定 URL は、書き添えられた URL を `AUTH_SECRET` で読み解き、そのプレビューへログインの結果を転送する
4. プレビューがログインを終える

- `AUTH_REDIRECT_PROXY_URL` は、この転送を行うための値。転送する側（デモの Production）と転送される側（デモの Preview）の両方に要る
- 書き添えた URL は `AUTH_SECRET` で暗号化される。デモの Production と Preview で `AUTH_SECRET` が違うと読み解けず、転送できない
- デモの固定 URL から直接ログインしたときは、転送せずにそのままログインする
- この仕組みがあるので、PR ごとの URL を Google に登録しなくてよい

### 3-4. 反映して確かめる

1. 本番プロジェクトの「Deployments」で、最新の Production デプロイの「…」→「Redeploy」を押し、確認のダイアログでも「Redeploy」を押す
2. デモプロジェクトでも同じく Redeploy する
3. 本番の固定 URL（https://food-inventory-app-nu.vercel.app）を開く
4. 「Sign in with Google」のボタンがある英語の画面が出るので、ボタンを押す
5. Google のアカウント選択画面で、許可リストのアカウントを選ぶ。在庫の一覧が出れば完了
6. デモの固定 URL（https://food-inventory-demo.vercel.app）でも 3〜5 を行う
7. プレビューでのログインは、次に PR を作ったときに 4 章「PR の確認手順」で確かめる

- 許可リストに無いアカウントを選ぶと、「Access Denied」の画面になる
- 変数は新しいデプロイにしか効かない。変数を変えたら毎回 Redeploy する
- ログイン状態は、最後に使ってから 30 日続く（使うたびに延びる）
- ログアウトは `/api/auth/signout`

### 3-5. 許可リストに人を足す・外す

1. 変えたいプロジェクト（本番かデモ）の「Settings」→「Environment Variables」で、`AUTH_ALLOWED_EMAILS` の「…」→「Edit」を押す
2. 今の値が見えるので、カンマ区切りで追記（または削除）する
3. 「Save」を押す
4. そのプロジェクトの最新の Production デプロイを Redeploy する（3-4 の手順 1 と同じ操作）
5. 自分のアカウントでログインできることを確かめる

- 外した人は、Redeploy の後、次に画面を開いたときにログアウトされる
- 空にすると全員がログインできなくなる（自分も含む）
- デモの許可リストを変えたときは、確認中のプレビューも Redeploy する（4 章「環境変数の適用範囲」）

### 3-6. 鍵を取り替える

`AUTH_SECRET`:

1. 3-1 で新しい値を作る
2. 本番とデモの `AUTH_SECRET` を「Edit」で置き換える（デモは Production と Preview の両方）
3. 両方のプロジェクトで Redeploy する。確認中のデモ用プレビューも Redeploy する（4 章「環境変数の適用範囲」）

- 全員がログアウトされる（強制的にログアウトさせたいときも同じ）。もう一度ログインすればよい

Google のクライアントシークレット:

1. 「Google Auth Platform」→「クライアント」で対象のクライアントを開く
2. 「シークレットを追加」〈登録後に確認〉を押す
3. 新しい値を、本番とデモの `AUTH_GOOGLE_SECRET` に入れる（デモは Production と Preview の両方）
4. 両方のプロジェクトで Redeploy して、ログインできることを確かめる。確認中のデモ用プレビューも Redeploy する（4 章「環境変数の適用範囲」）
5. 古いシークレットを「無効にする」〈登録後に確認〉→ 削除する

### 3-7. うまくいかないとき

| 症状 | 原因 | 直し方 |
|---|---|---|
| Google の画面に `redirect_uri_mismatch` | 戻り先 URL が登録と一致しない | エラーの詳細に出る redirect_uri を、3-2 の手順 8 の登録と見比べる。redirect_uri がプレビューの URL なら、デモの Preview に `AUTH_REDIRECT_PROXY_URL` が無い（3-3） |
| 「Server error」（Configuration）の画面 | `AUTH_SECRET`、`AUTH_GOOGLE_ID`、`AUTH_GOOGLE_SECRET` のどれかが無い、または Redeploy していない | 3-3、3-4 |
| 「Access Denied」の画面（`/api/auth/error?error=AccessDenied`） | 許可リストに無い。開いている環境（Production か Preview）に `AUTH_ALLOWED_EMAILS` が入っていない、または入れた後に Redeploy していない（このときは全員が拒否される）。Google 側でメールが未確認 | 3-3 の表、3-4、3-5 |
| プレビューだけ、ログイン後にエラー | デモの Production に `AUTH_REDIRECT_PROXY_URL` が無い、または `AUTH_SECRET` が Production と Preview で違う | 3-3 の表を見直し、Redeploy |
| 環境変数の保存時に「Production must use a separate value.」と出る | チームの設定「Separate Production Secret Values」が有効になっている | チームの「Settings」→「Security」の「Separate Production Secret Values」で、「Require Separate Values」を切る（Vercel のチームで Owner の役割が要る）。デモの Production と Preview には同じ値が要る |

### 参考

- [Google: Manage App Audience](https://support.google.com/cloud/answer/15549945)
- [Google: Manage OAuth Clients](https://support.google.com/cloud/answer/15549257)
- [Google: OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server)
- [Auth.js: Deployment（Securing a preview deployment）](https://authjs.dev/getting-started/deployment)
- [Vercel: Config and Secret environment variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables)

---

## 4. デプロイと確認の運用

### 環境の定義

| 名前 | Vercel プロジェクト | 固定 URL | 乗るコード | データ |
|---|---|---|---|---|
| 本番 | food-inventory-app | food-inventory-app-nu.vercel.app | main | 本番シート |
| デモ | food-inventory-demo | food-inventory-demo.vercel.app | main | デモシート（`npm run seed:demo` で入れ直せる） |
| プレビュー | 両プロジェクトに自動生成 | PR ごとの一時 URL | PR のブランチ | デモ用だけ動く（下記） |

本番とデモは同じ main から同時にデプロイされる。push 1 回で両方が更新されるので、「デモで試してから本番」はできない。デモと本番の違いは環境変数だけ（シート、許可リスト、`AUTH_SECRET` の値、`NEXT_PUBLIC_APP_ENV=demo` のバナー、デモにだけ入れる `AUTH_REDIRECT_PROXY_URL`）。

### PR の確認手順

1. ブランチを push して PR を作る。Vercel が本番用とデモ用のプレビューを 1 つずつ作る
2. 確認は **デモ用プレビュー** で行う。PR の Vercel ボットコメントにある food-inventory-demo の行の「Preview」を開く。このリンクはブランチの URL（`food-inventory-demo-git-…`）で、PR の間変わらない。Vercel の画面の「Visit」は、デプロイごとに変わる URL を開く
3. Vercel にログインする（Deployment Protection のため。固定 URL は対象外）。ログインできない端末では、Vercel の共有リンクを発行して開く
4. アプリには Google アカウントでログインする。ログインできるのは、デモプロジェクトの環境変数 `AUTH_ALLOWED_EMAILS` に書いたアカウントだけ。3 章の設定が済んでいないと、ログインの途中でエラーの画面になる（3-7）
5. 動作を確認したら PR をマージする。main が本番とデモに自動デプロイされる

### 環境変数の適用範囲

- デモプロジェクト: 全変数を Production と Preview の両方に適用する。プレビューはデモのシートとデモの鍵で動く
- 入れる変数は、2-6 と 3-3 の表と、9 章のスクリプトが入れる物
- デモプロジェクトの `AUTH_SECRET` は、Production と Preview で同じ値にする（理由は 3-3「プレビューでのログインの流れ」）。`AUTH_REDIRECT_PROXY_URL` はデモプロジェクトにだけ入れる（3-3）
- 本番プロジェクト: Production のみ。本番用プレビューは意図的に動かさない（本番データに触らせないため）。確認には使わない
- 変数を変えても、反映されるのは新しいデプロイだけ。既存のプレビューは、デモプロジェクトの「Overview」の「Active Branches」で、そのブランチの「…」→「Redeploy」を押す。確認のダイアログでブランチ名を確かめてから「Redeploy」を押す（「Deployments」の一覧から選ぶと、main など別のブランチのデプロイを Redeploy してしまうことがある。2026-10-25 に起きた）
- 値はダッシュボードで直接入力する。チャットや CLI の引数に貼らない（秘密の値を、履歴や画面に残さないため）
- 9 章のスクリプトが入れる変数だけは、秘密の値ではないので、スクリプトが入れる。このときも、人が値を打ったり貼ったりはしない

### 本番だけ戻したいとき

main に push すると両方に出る。本番だけ前の状態に戻すときは、Vercel ダッシュボードの Deployments で前のデプロイを Rollback する。

## 5. テスト

```bash
npm test      # vitest を一度だけ実行（CI と同じ）
npx vitest    # 変更を監視して再実行
```

- テストは、対象のファイルの隣に `*.test.ts` / `*.test.tsx` で置く。テストとして拾う範囲は `vitest.config.mts` の `include`。特に指定しなければ Node 環境で動く。例: `src/lib/format.test.ts`、`src/types/food.test.ts`、`src/proxy.test.ts`
- コンポーネントのテストは `src/components/*.test.tsx`。先頭に `// @vitest-environment jsdom` を書くと jsdom に描画して操作できる（`@testing-library/react`）。例: `src/components/FoodFormModal.test.tsx`
- API ルートのテストは `src/app/api/**/route.test.ts`（Node 環境）。外部 SDK は `vi.mock` で差し替え、参照する `vi.fn()` は `vi.hoisted` で先に作る。時間に依存する処理は `vi.useFakeTimers()` と `vi.advanceTimersByTimeAsync()` で進める。例: `src/app/api/ai/suggest/route.test.ts`
- 各テスト後の DOM の片付けは `vitest.setup.ts` が行い、`vi.spyOn` のモックは `restoreMocks: true` で自動復元される（`vi.fn()` に与えた実装は戻らないので `beforeEach` で `mockReset()` する）。設定は `vitest.config.mts`
- CI（`.github/workflows/ci.yml`）は `npm ci` → `npm test` → `npx tsc --noEmit` → `npm run lint` を順に実行する。docs だけの変更では動かない

---

## 6. Terraform 用の WIF とバケットを作る（初回に 1 回）

GCP の設定を Terraform で管理し、GitHub Actions から動かすための土台を、`infra/bootstrap/bootstrap.sh` で作る。Terraform は state（管理している物の記録）を置く場所が無いと始められず、Actions が鍵を持たずに GCP に入る仕組み（Workload Identity Federation、以下 WIF）も先に要る。そのため、この 2 つは Terraform ではなく gcloud のスクリプトで作る。

用語: SA はサービスアカウント（プログラムが使う Google Cloud のアカウント）。plan は Terraform が変更の予定を出す操作、apply はその変更を実際に反映する操作。seed は、デモのシートにデータを入れ直す `npm run seed:demo` のこと（8 章）。Environment は、GitHub Actions のジョブに通過の条件を付ける GitHub の仕組み。required reviewers は、その条件のうち「決めた人が承認するまでジョブを止める」もの。

apply の流れ（ワークフローの動きは 7 章）: `infra/terraform/` か `terraform-apply.yml` を変える PR を main にマージすると、apply のジョブが動き出し、Environment `terraform-apply` の承認待ちで止まる。承認できる人が、Actions の画面でその実行を開き、「Review deployments」から `terraform-apply` を選んで「Approve and deploy」を押すと apply が進む。承認できるのは、このスクリプトを実行した人だけ。apply のワークフロー（`terraform-apply.yml`）のジョブには `environment: terraform-apply` と、大文字と小文字も同じに書く（名前が違うと、apply 用 SA を借りられない）。

スクリプトが作る物（無ければ作り、あれば、このスクリプトが決めた設定に直す）:

- API の有効化（`iamcredentials`、`sts`。ほかに、スクリプト自身が使う `iam`、`cloudresourcemanager`、`storage`）
- state を置くバケット（バージョニング〔上書きや削除の前の版をバケットに残す設定〕あり、公開を防ぐ設定）
- Actions のログを置くバケット（30 日で自動削除、公開を防ぐ設定）。plan 用 SA と apply 用 SA は、ファイルを作れるが、中身を読む・上書きする・消すことはできない（下の「ログのバケットの権限」）。state のバケットとは別にする。plan はどのブランチからも動くので、同じバケットだとログを書く権限が state にも届くため
- GitHub 用の WIF のプールとプロバイダ（名前はどちらも `github`）。このリポジトリのトークンだけを通す。リポジトリは名前ではなく番号（下の「リポジトリの番号で絞る理由」）で見分ける。プロバイダの説明（Cloud Console に出る）には `GitHub Actions: <オーナー>/<リポジトリ名>` を入れる
- plan 用 SA（`tf-plan`）と apply 用 SA（`tf-apply`）。plan 用はこのリポジトリ（番号で見分ける）のどのブランチからでも借りられ、apply 用は Environment `terraform-apply` を通ったジョブからだけ借りられる。どちらの SA も、借りられるのは決めた 1 つの相手だけで、スクリプトはそれ以外の借りる許可（`roles/iam.workloadIdentityUser`）があれば外す
- apply 用 SA が、アプリの SA を管理する権限。アプリの SA 1 つにだけ付ける（下の「apply 用 SA の権限」）
- Terraform の最初の state（state のバケットの `gcp/default.tfstate`）。無いときだけ、Terraform 自身に作らせ、plan で「変更なし」になることを確かめる（下の 6-5）
- GitHub の Environment `terraform-apply`。承認できる人（required reviewers）は、スクリプトを実行した gh のログインユーザー 1 人。main ブランチのジョブだけが通れる。実行した人が自分で承認できるように、self-review（ジョブを動かした人の承認）は禁止しない（禁止すると、承認できる人が 1 人のときに誰も承認できなくなる）
- GitHub の Actions の設定のうち、フォークからの PR でワークフローを動かす前に承認を求める設定。外部の人（このリポジトリのオーナーや共同作業者でない人）のフォークからの PR は、初めての人かどうかに関わらず全部、承認されるまでワークフローを動かさない。画面では Settings → Actions → General の「Require approval for all external contributors」にあたる。理由は 7-1。今の設定は `gh api repos/<オーナー>/<リポジトリ名>/actions/permissions/fork-pr-contributor-approval` で見られ、`"approval_policy":"all_external_contributors"` ならこの設定になっている
- GitHub Secrets（下の表）

apply 用 SA の権限（付ける権限の実物は、`infra/bootstrap/bootstrap.sh` の「プロジェクトとアプリの SA の権限」にある）:

- プールとプロバイダを管理する権限は、プロジェクト全体に付ける。特定のプールだけに絞る方法を、Google の公式文書に見つけられなかったため。代わりに、Terraform が作る Vercel 用のプールとプロバイダには、消す変更を plan で止める設定（`prevent_destroy`）を付けている。ただし、止まるのは resource ブロックが残っているときだけで、ブロックごと消す変更は止まらない（`infra/terraform/vercel_wif.tf` のコメント）。GitHub 用のプールとプロバイダは、このスクリプトが作る物で Terraform の管理外なので、この設定が無く、apply 用 SA が変えたり消したりできる
- SA を管理する権限は、Terraform が管理するアプリの SA 1 つにだけ付け、プロジェクト全体には付けない。前の版のスクリプトがプロジェクト全体に付けた分は、スクリプトが外す。先に SA 1 つへ付けてから外すので、途中で止まっても権限が無い状態にならない
- SA を管理する権限は、Terraform（`infra/terraform/service_accounts.tf`）にも同じ物を書いている。Terraform はアプリの SA に付く許可を全部決める（7-5）ので、書かないと最初の apply で外れるため。スクリプトにも残すのは、最初の apply の前から要るため。2 か所がずれると、apply がこの権限を外す plan になり、plan の要約に、アプリの SA のポリシーの `update` として出る。外れたときは、先に 2 か所で apply 用 SA の名前をそろえる。その後に、スクリプトを動かし直し、apply を動かし直す

リポジトリの番号で絞る理由: リポジトリの名前は、消したり改名したりした後に、別の人が同じ名前で作り直せる。番号は GitHub が付ける値で、使い回されない。スクリプトは番号を GitHub から取るので、渡す値は増えない。Cloud Console のプロバイダの条件（`assertion.repository_id == '<番号>'`）と照らし合わせたいときは、`gh api repos/<オーナー>/<リポジトリ名> --jq .id` で番号を調べる。

ログのバケットの権限: plan 用 SA と apply 用 SA には、ログのバケットにだけ、次の 2 つのロールを付ける。プロジェクトには付けない。

- `roles/storage.objectCreator`: ファイルを作る（`storage.objects.create`）。上書きと削除はできない
- `roles/storage.legacyBucketReader`: ファイルの一覧を見る（`storage.objects.list`）。バケットの設定を読む権限（`storage.buckets.get`）と、フォルダなどの一覧の権限も含む。ファイルの中身を読む権限（`storage.objects.get`）は含まない

一覧の権限が要るのは、ワークフローが使う `gcloud storage cp` が、置く前に同じ名前のファイルを確かめるため。作る権限だけでは、この確かめで拒否され、アップロードが失敗する。一覧の権限があれば、中身を読む権限が無くてもアップロードできる（確かめた範囲は下の出典）。

出典:

- 拒否されたこと: [Issue #84 のコメント](https://github.com/hirobirofran/food-inventory-app/issues/84#issuecomment-7104795552)。Cloud Storage の監査ログで、拒否の判定に `storage.objects.get` と `storage.objects.list` が使われていた
- 一覧の権限で足りること: plan 用 SA は、一覧の権限だけでアップロードに成功していた（[Issue #84 のコメント](https://github.com/hirobirofran/food-inventory-app/issues/84#issuecomment-7105013588)）。apply 用 SA（ログのバケットにこの 2 つのロールだけを持つ）も、このスクリプトで一覧の権限を足した後の apply で、アップロードに成功した（[PR #117 のコメント](https://github.com/hirobirofran/food-inventory-app/pull/117#issuecomment-7106359569)）
- ロールに含まれる権限: [IAM roles for Cloud Storage](https://docs.cloud.google.com/storage/docs/access-control/iam-roles)（2026-11-24 に確認）。`gcloud iam roles describe <ロール>` でも見られる

スクリプトは、GitHub が Actions に渡すトークンの `sub`（ジョブの出どころを表す値。apply のジョブなら `repo:<オーナー>/<リポジトリ名>:environment:terraform-apply`）が既定の形であることを前提にしている。リポジトリの設定で `sub` の形を変えていると、apply 用 SA を借りられないので、スクリプトは最初に止まる。

今の設定は `gh api repos/<オーナー>/<リポジトリ名>/actions/oidc/customization/sub` で見られる。`"use_default":true` と `"use_immutable_subject":false` があれば既定の形。違うときは、まず誰がなぜ変えたかを確かめる（ほかのクラウドとの WIF が、その形を前提にしていることがある）。既定に戻してよければ、GitHub の REST API の文書（リポジトリの OIDC の `sub` の設定を変える API）に従って戻してから、スクリプトを動かし直す。

GCP 側では、トークンの `sub` をそのまま SA を借りる相手の名前（`google.subject`）にしていて、これは 127 文字までに収める必要がある。plan のワークフローを `pull_request` で動かせば `sub` は短い。ブランチへの push や、手動の実行（`workflow_dispatch`）で動かすと、`sub` にブランチ名が入るので、長いブランチ名では GCP に入れない。

### 6-1. 前提

- Git Bash（Windows）または bash（macOS・Linux）で動かす
- Google Cloud CLI（`gcloud`）と GitHub CLI（`gh`）が入っている
- Docker Desktop が起動している（macOS・Linux では Docker が動いている）。最初の state を作る Terraform は、HashiCorp の公式の Docker イメージ（`hashicorp/terraform`）で動かすので、Terraform をこの PC に入れなくてよい。使う版はスクリプトの中で固定してあり、PC ごとの版の違いが出ない。state がすでにあれば Docker は使わない。初めて動かすときは、Docker Hub からイメージ（数十 MB）を取ってくる。Docker が動いていないと、スクリプトは state を作る所で止まり、Environment と Secrets はまだ作られていない。Docker を起動してから、動かし直せばよい
- `gcloud auth login` が済んでいる。そのアカウントは、対象プロジェクトのオーナー（`roles/owner`）であること
- `gh auth login` が済んでいる。Secrets と Environment を作り、Actions の設定を変えられる権限（このリポジトリの管理者）があること
- apply を承認する人（リポジトリのオーナー）本人の gh のログインで動かす。承認できる人は、実行した人になるため
- required reviewers は、GitHub の無料プランでは公開リポジトリでだけ使える。非公開のリポジトリで動かすと、スクリプトは Environment を作る所で、GitHub のエラーを出して止まる（そこまでに作った GCP の物と state は残り、Secrets はまだ登録されていない）

### 6-2. 渡す環境変数

次の値を、環境変数か、リポジトリ直下の `.env.local` の `名前=値` の行で渡す。環境変数があればそれを使い、無いものだけ `.env.local` から読む。足りないものがあると、足りない名前だけを並べて止まる。値はこの文書にもリポジトリにも書かない。

| 名前 | 意味 |
|---|---|
| `GCP_PROJECT_ID` | Google Cloud のプロジェクト ID |
| `GITHUB_REPO` | このリポジトリ（`<オーナー>/<リポジトリ名>`。大文字と小文字も、GitHub の表記どおりに書く。違うと、スクリプトが最初に止まって正しい表記を出す） |
| `TF_STATE_BUCKET` | state を置くバケットの名前（Cloud Storage 全体で一意。ほかの人がすでに使っている名前は使えない） |
| `LOG_BUCKET` | Actions のログを置くバケットの名前（同上） |
| `APP_SA_EMAIL` | アプリが使う今のサービスアカウントのメールアドレス（2-6 で入れた Vercel の環境変数 `GOOGLE_SERVICE_ACCOUNT_EMAIL` と同じ値。見る場所は 6-4） |
| `VERCEL_TEAM_SLUG` | Vercel のチームの slug（ダッシュボードの URL に出る名前） |
| `VERCEL_TEAM_ID` | Vercel のチーム ID（チームの Settings → General の「Team ID」。取り出し方は 6-4） |
| `VERCEL_PROD_PROJECT` | Vercel の本番プロジェクトの名前 |
| `VERCEL_DEMO_PROJECT` | Vercel のデモプロジェクトの名前 |
| `OWNER_EMAIL` | 手元の seed でアプリの SA の権限を借りる人の Google アカウント |

### 6-3. 実行

リポジトリ直下で動かす。`.env.local` を使わず、環境変数で渡す場合の例:

```bash
# 値は自分の物に置き換える
export GCP_PROJECT_ID=<GCP_PROJECT_ID>
export GITHUB_REPO=<オーナー>/<リポジトリ名>
# 残りも同じように export する
bash infra/bootstrap/bootstrap.sh
```

1 行ずつ「作った」「更新した」「外した」「そのまま」（最初の state では「確かめた」も）を出し、最後に Secrets を登録する。gcloud のログインの有効期限が切れていると、ブラウザで再ログインを求められることがある。出力にはプロジェクト ID やバケットの名前などの識別子が含まれるので、Issue や PR に貼らない。

2 回目以降も動かしてよい。権限が足りないと分かったときは、スクリプトの権限の一覧に足してから動かし直す。最初の state の確認（plan）で止まったときは、動かし直しても確認は行われない。エラーの出力を読み、state のバケットの `gcp/default.tfstate` を確かめてから動かし直す。

承認できる人を後から変えたいときは、GitHub の Settings → Environments → `terraform-apply` の「Required reviewers」で変える。スクリプトを動かし直すと、承認できる人は実行した人だけに戻る。

### 6-4. GitHub Secrets の表

Secrets には説明を書く欄が無いので、ここに意味と取り出し方を残す。値を入れ直すときは、GitHub の Settings → Secrets and variables → Actions で、その Secret の「Update」を押して新しい値を入れる。値を変えたいときは、環境変数か `.env.local` を直してスクリプトを動かし直してもよい。スクリプトは、動かすたびに、渡した値と自分で組み立てた値で Secrets を上書きする。そのため、画面で値を変えたときは、`.env.local`（または環境変数）も同じ値に直す。Variables は使わない（公開リポジトリでは、Variables の値がログで伏せ字にならないため）。

| 名前 | 意味 | 値の取り出し方 |
|---|---|---|
| `GCP_PROJECT_ID` | Google Cloud のプロジェクト ID | Cloud Console の上部のプロジェクト選択、または `gcloud projects list` |
| `GCP_WIF_PROVIDER` | GitHub 用 WIF プロバイダの完全な名前 | `gcloud iam workload-identity-pools providers describe github --project=<GCP_PROJECT_ID> --location=global --workload-identity-pool=github --format='value(name)'` |
| `TF_PLAN_SA` | plan 用 SA のメールアドレス | `gcloud iam service-accounts list --project=<GCP_PROJECT_ID> --filter='email~^tf-plan@' --format='value(email)'`。Cloud Console の「IAM と管理」→「サービス アカウント」でも見られる |
| `TF_APPLY_SA` | apply 用 SA のメールアドレス | 上の `tf-plan` を `tf-apply` に変えたもの |
| `TF_STATE_BUCKET` | state のバケットの名前 | `.env.local` の同じ名前の行。無ければ `gcloud storage buckets list --project=<GCP_PROJECT_ID> --format='value(name,versioning_enabled)'` で、バージョニングが有効（True）のほう。Cloud Console の「Cloud Storage」→「バケット」でも見られる |
| `LOG_BUCKET` | ログのバケットの名前 | 同じ一覧で、30 日で削除するライフサイクルが付いているほう（`--format='value(name,lifecycle_config)'`） |
| `APP_SA_EMAIL` | アプリが使う SA のメールアドレス | Vercel の環境変数 `GOOGLE_SERVICE_ACCOUNT_EMAIL` と同じ値。Cloud Console の「IAM と管理」→「サービス アカウント」でも見られる |
| `VERCEL_TEAM_SLUG` | Vercel のチームの slug | Vercel ダッシュボードのチームの Settings → General の「Team URL」（`vercel.com/` の後ろの部分） |
| `VERCEL_TEAM_ID` | Vercel のチーム ID | Vercel ダッシュボードで、チームの Settings → General を開き、下へ進んだ「Team ID」の欄（[Vercel のドキュメント](https://vercel.com/docs/accounts#find-your-team-id)）。チームの slug とは別の値（slug ではなく ID で見分ける理由は 7-5） |
| `VERCEL_PROD_PROJECT` | 本番プロジェクトの名前 | Vercel ダッシュボードのプロジェクト一覧 |
| `VERCEL_DEMO_PROJECT` | デモプロジェクトの名前 | 同上 |
| `OWNER_EMAIL` | seed で SA の権限を借りる人の Google アカウント | 本人のアカウント（`gcloud auth list`） |

Secrets の使い道: `GCP_PROJECT_ID` から `LOG_BUCKET` までは、Terraform のワークフローが GCP に入り、state とログを置くときに使う。`APP_SA_EMAIL` は、Terraform が管理するアプリの SA を指すときに使う。残り（`VERCEL_TEAM_SLUG`、`VERCEL_TEAM_ID`、`VERCEL_PROD_PROJECT`、`VERCEL_DEMO_PROJECT`、`OWNER_EMAIL`）は、Vercel から GCP への WIF と、アプリの SA を借りる許可（Vercel の相手と、手元の seed 用のオーナー）を、Terraform で作るときに使う。

### 6-5. 最初の state と、state のロックについて

- Terraform は、state を書き換えるときに、バケットにロックのファイルを作って同時に動かないようにする。plan 用 SA は state を読むだけにしてあるので、Actions の plan はロックを取らない設定（`-lock=false`）で動かす
- ただし、読むだけの権限では最初の state を作れない。state のファイルが無いと、Terraform は `terraform init` の途中で空の state を書こうとし、そのときロックのファイルも作るため。この動きは `-lock=false` では止まらない
- そのため、スクリプトは state が無いときだけ、実行した人のログイン（プロジェクトのオーナー）で Terraform 自身に state を作らせ（`terraform init`）、続けて `terraform plan` で「変更なし」になることを確かめる。state のファイルを手で書いて置くことはしない。Terraform への認証は、`gcloud auth print-access-token` で取ったアクセストークンを環境変数で渡す（値は画面にもコマンドの引数にも出さない）
- state は、state のバケットの中の `gcp/default.tfstate` にできる（Terraform の backend の設定の prefix が `gcp`）。Terraform の設定（`infra/terraform/versions.tf`）の backend も、同じ prefix にしてある。変えると、別の空の state を見に行く
- plan は、apply の途中の state を読むことがある。plan と apply は、別の concurrency グループ（GitHub Actions で、同じグループの実行を同時に走らせない設定）で動くため
- それでも壊れる物は無い。plan は state を読むだけで、ずれるのはその plan の要約だけ。apply は、承認の後に plan をやり直してから反映する（7-1）
- 読むだけの権限で plan が通ることは、Terraform の公式文書には書かれていない（公式文書は Storage Object Admin を求めている）。Terraform の設定を入れた後の PR で、最初に Actions の plan を動かすときに確かめる。plan が権限の不足で失敗したら、この節を見直す

出典（Terraform のソースは、確かめた時点でスクリプトが使っていた v1.17.0）:

- state が無いときの動き: `terraform init` が backend から state を取り出し（[init_run.go](https://github.com/hashicorp/terraform/blob/v1.17.0/internal/command/init_run.go) の 320 行目）、gcs backend は state が無ければロックを取ってから空の state を書く（[backend_state.go](https://github.com/hashicorp/terraform/blob/v1.17.0/internal/backend/remote-state/gcs/backend_state.go) の 113〜156 行目）
- ロックのファイルは `<prefix>/<workspace>.tflock`。ロックを取るときに新しいファイルを書く（同じ `backend_state.go` の 25 行目・165〜166 行目、同じフォルダの [client.go](https://github.com/hashicorp/terraform/blob/v1.17.0/internal/backend/remote-state/gcs/client.go) の 96〜118 行目）。公式文書にはファイル名の記載を見つけられなかった
- gcs backend は、アクセストークンを環境変数 `GOOGLE_OAUTH_ACCESS_TOKEN` から読む（[backend.go](https://github.com/hashicorp/terraform/blob/v1.17.0/internal/backend/remote-state/gcs/backend.go) の 109〜110 行目）
- `-lock` の既定は true（[extended.go](https://github.com/hashicorp/terraform/blob/v1.17.0/internal/command/arguments/extended.go) の 270 行目）。`-lock=false` の説明は [terraform plan](https://developer.hashicorp.com/terraform/cli/commands/plan)
- Docker のイメージは [Docker Hub の hashicorp/terraform](https://hub.docker.com/r/hashicorp/terraform)。スクリプトは版とダイジェスト（イメージの中身から計算した値）の両方で固定している（`infra/bootstrap/bootstrap.sh` の `TF_VERSION` と `TF_IMAGE`）
- 公式の [gcs バックエンドのページ](https://developer.hashicorp.com/terraform/language/backend/gcs)は "Storage Object Admin" を求める。ロックを取る使い方が前提と読める
- `roles/storage.objectViewer` は `storage.objects.get` と `storage.objects.list` を含む（`gcloud iam roles describe roles/storage.objectViewer` で 2026-10-27 に確認）

---

## 7. Terraform の plan と apply（GitHub Actions）

GCP の設定は `infra/terraform/` に書く。plan と apply は、GitHub Actions の 2 つのワークフローで動かす。

- `.github/workflows/terraform-plan.yml`: plan を動かす。plan 用 SA だけを使う
- `.github/workflows/terraform-apply.yml`: オーナーの承認の後に apply を動かす

apply 用 SA を借りられるのは、Environment `terraform-apply` を通ったジョブだけ（6 章）。権限の境目は、この仕組みが守る。ファイルを分けるのは、それに加えて、次の 2 つのため。

- apply 用 SA とその Secrets を、PR ごとに動く plan のファイルに書かない
- plan のファイルの変更が、apply の動きに影響しない

GCP に入るときは、6 章で作った WIF と 2 つの SA を使う。識別子は 6-4 の GitHub Secrets から渡し、リポジトリには書かない。

### 7-1. いつ何が動くか

| きっかけ | 動くファイル | 動くもの | 使う SA |
|---|---|---|---|
| main に向けた PR で、`infra/terraform/`・`terraform-plan.yml`・`terraform-apply.yml` のどれかを変えるもの（Dependabot とフォークからの PR を除く） | `terraform-plan.yml` | `terraform fmt -check`、`validate`、plan（state のロックを取らない） | plan 用 SA |
| 手動の実行（Actions の画面の「Run workflow」か `gh workflow run terraform-plan.yml --ref <ブランチ>`） | `terraform-plan.yml` | 上と同じ | plan 用 SA |
| `infra/terraform/` か `terraform-apply.yml` の変更が main に入る（PR のマージ） | `terraform-apply.yml` | Environment `terraform-apply` の承認を待ってから、plan と apply | apply 用 SA |

- 変更のレビューは、PR の plan の要約で行う。承認の後の apply のジョブは、直前にもう一度 plan して、その結果をそのまま apply する
- `terraform-apply.yml` だけを変えたときも、main に入った後に apply が動く。apply の手順の変更を、すぐ一度動かして確かめるため。このときも承認が要る
- Dependabot が GitHub Actions の部品の版を上げる PR も、`terraform-apply.yml` を書き換えることがある。マージすると、上と同じく承認待ちの apply が動く。`infra/terraform/` は変わらないので、変更は 0 件になる（GCP を画面などで手で変えていたときは、それを戻す変更が出る）
- Dependabot の PR と、フォークからの PR では、plan を自動では動かさない。どちらの実行にも通常の Secrets が渡らず、必ず失敗するため
- Dependabot の PR が `infra/terraform/`・`terraform-plan.yml`・`terraform-apply.yml` のどれかを変えるときは、マージの前に、Claude Code がそのブランチを指定して plan を手で動かし、要約を確かめる。人が起こした実行には Secrets が渡る
- Dependabot が起こした実行を「Re-run」しても、plan は動かない。Re-run でも、起こした人は Dependabot のままのため
- Dependabot のブランチ名が長いと、手動の実行は GCP に入れないことがある（`sub` が 127 文字を超える。6 章）。そのときは、短い名前のブランチに同じコミットを push し、そのブランチで動かす
- 外部の人（このリポジトリのオーナーや共同作業者でない人）のフォークからの PR では、リポジトリの管理者が PR の画面で承認するまで、ワークフローそのものが動かない（6 章のスクリプトが入れる設定。`ci.yml` の lint やテストも、承認するまで動かない）。今のワークフローは、フォークからの PR に Secrets を渡さず、GCP にも入らないので、承認しても GCP の権限は渡らない。この設定は、将来ワークフローを書き間違えて、フォークからの PR に Secrets が渡るようになったときの最後の守りにする。承認する前に、その PR が `.github/workflows/` を変えていないかを確かめる。画面で設定を変えても、スクリプトを動かし直すとこの設定に戻る
- plan と apply は、別々の concurrency グループ（GitHub Actions で、同じグループの実行を同時に走らせない設定）で動く。そのため plan は、別の PR の plan にも、承認待ちの apply にも待たされない
- plan のグループは PR ごと（手動の実行はブランチごと）。同じ PR に新しいコミットを push すると、走っている古い plan は取り消される（Cancelled）。最後の plan だけを見ればよい
- apply は、すべて 1 つのグループで 1 本ずつ走る。後から来た apply は待ち、走っている apply（承認待ちを含む）を取り消さない
- 待てる数は、`queue: max` で最大 100 本にしている。既定は 1 本で、次が来ると、前から待っていたほうが取り消される。100 本を超えた分は取り消される（[GitHub の仕様](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)）
- 承認待ちの apply をすぐ承認しないときは、その実行の画面で却下（Reject）する。却下するまで、後から main に入った apply は待ち続ける。後で apply するときは、その実行を開いて「Re-run all jobs」を押す
- apply のジョブが取り消された（Cancelled）ときは、Actions の画面で main への push の実行を新しい順に見る。取り消されたのが一番新しい push の実行なら、それを開いて「Re-run all jobs」を押す。それより新しい push の apply が成功していれば、動かし直さなくてよい（新しいほうが、最新の設定を apply している）
- apply のジョブは、最初（認証や plan より前）に、`infra/terraform/` の中身と `terraform-apply.yml` が今の main の先頭と同じかを確かめる。違えば（その後にどちらかを変えたコミットがあれば）、認証・plan・apply を全部飛ばしてジョブを成功で終え、ログに「main の先頭と、infra/terraform の中身か terraform-apply.yml が違うので適用しない」と出る。古い実行を間違えて動かし直したり、承認の順番が前後したりしても、新しい変更を古い設定で戻さないため。`terraform-apply.yml` も比べるのは、Secrets の渡し方などのワークフローの設定も、古いまま apply しないため。新しいほうの変更は、そのコミットの push の apply が反映する。コミットそのものではなく中身を比べるので、その後にアプリだけを変えたコミットが main に入っていても、apply は動く

### 7-2. Actions のログに出るもの

公開リポジトリの Actions のログは、GitHub にログインした人なら誰でも読める（[GitHub Docs](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-workflow-run-logs)）。Secrets の値は `***` に伏せられるが、Terraform が GCP から読んだ値（SA の数字の ID など）は伏せられない。そのため、Terraform の出力（init・plan・apply）は全部ファイルに書き、Actions のログには次の 3 つだけを出す。

- plan の要約: リソースごとのアドレス・操作（`create`、`update`、`delete`、`no-op` など）・取り込み（import）かどうかと、それぞれの件数。`terraform show -json` の出力を `infra/terraform/plan-summary.jq` で絞ったもの。属性の値は出さない
- 各段階（init・plan・apply）の成功か失敗か
- 全文の置き場所（ログのバケットの `logs/<実行の ID>-<試行回数>-<plan か apply>.txt`）。実行の ID は、実行の画面の URL の `runs/` の後の数字で、画面に出る「#12」のような番号とは別。試行回数は「Re-run」した回数に 1 を足した数（初回は 1）

`fmt` と `validate` の出力は、ファイルの名前とエラーの箇所だけで識別子を含まないので、そのままログに出る。plan のファイル（値を全部含む）は Actions の成果物にせず、plan を PR のコメントにも書かない（PR のコメントは伏せ字にならないため）。

全文のアップロードに失敗すると、ログに「アップロード失敗」と、HTTP の状態と、エラーに出た権限の名前（`storage.objects.get` など）が出る。gcloud のエラーの文そのものは出さない。バケットの名前や SA のメールアドレスを含むため。plan のジョブは、それでも失敗にしない（plan の成否は要約と同じステップで分かり、全文は plan を動かし直せば作り直せる）。apply のジョブは失敗にする（apply は GCP を変えるので、記録が残らないことに気づけるようにする）。

### 7-3. 失敗したときに全文を読む

ログのバケットは 30 日で中身を消す（6 章）。それより前に読む。

1. Actions の画面で、失敗した実行の「全文を上げる」のステップを開き、ステップのログに出る `logs/` で始まる置き場所を、そのまま控える。ステップのログに置き場所が無いときは、実行の ID と試行回数（7-2）から組み立てる
2. 対象プロジェクトのオーナーのアカウントで `gcloud auth login` が済んだ状態で、次を動かす。`<LOG_BUCKET>` は 6-4 の表の `LOG_BUCKET` の値に置き換える

   ```bash
   gcloud storage cat gs://<LOG_BUCKET>/logs/<実行の ID>-<試行回数>-plan.txt
   ```

   apply の失敗なら、末尾を `-apply.txt` にする。置き場所が分からないときは、`gcloud storage ls gs://<LOG_BUCKET>/logs/` で一覧を見る

全文には、プロジェクト ID や SA のメールアドレスなどの識別子がそのまま入っている。Issue や PR、チャットに貼らず、原因の要約だけを書く。plan 用 SA と apply 用 SA は、ログのバケットのファイルの一覧を見られるが、中身は読めない（6 章）。

全文のアップロードが失敗すると、その実行の全文はどこにも残らない。理由は、「全文を上げる」のステップの「アップロード失敗」の行で見る（何が出るかは 7-2）。HTTP 403 で `storage.objects.create`・`storage.objects.get`・`storage.objects.list` のどれかが出ていたら、ログのバケットの権限（6 章）が足りない。6 章のスクリプトを動かし直してから、その実行を「Re-run」する。

- plan の Re-run は、plan をやり直し、新しい全文を上げる
- apply の Re-run は、承認を経て、plan と apply をやり直す。失敗した回の全文は戻らない。main の先頭の `infra/terraform/` の中身か `terraform-apply.yml` が変わっていれば、何もせずに終わる（7-1）

Re-run では試行回数が 1 つ増えるので、全文は新しい名前で上がる。

### 7-4. Claude Code が apply を承認しないようにする設定

このリポジトリで使う Claude Code（AI のコーディング支援ツール）は、オーナーと同じ gh のログインで動く。GitHub の API には、画面の「Approve and deploy」と同じことをする API と、Environment の承認者を変えたり Environment を消したりする API がある。Environment を消すと、次の apply のジョブは承認なしで進む（ワークフローが名前で参照すると、GitHub は保護の規則の無い Environment を作り直すため。[GitHub Docs](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)）。Claude Code が誤ってこれらを呼ばないように、`.claude/settings.json` の `permissions.deny` で、次のどれかを含む `gh` のコマンドを止めている。

- `pending_deployments`（承認待ちのデプロイの REST API）
- `environments`（Environment の REST API。読むだけのコマンドも止まる）
- GraphQL の `approveDeployments`・`rejectDeployments`・`createEnvironment`・`updateEnvironment`・`deleteEnvironment`

これは誤りを防ぐための設定で、わざと回り込むことは防げない。止まらない例: スクリプトの中から呼ぶ `gh`、`gh.exe` やパスを付けた呼び方、`curl` や `Invoke-RestMethod`、GraphQL の文をファイルから読ませる書き方、GitHub の MCP のツール。逆に、PR の本文などに `environments` の単語が入るだけでも止まるので、本文はファイルにして `--body-file` で渡す。

### 7-5. Terraform が管理する物

`infra/terraform/` が管理するのは、次の物。

- アプリが使う SA（`service_accounts.tf`）。もとは手で作った物を、Terraform の管理に取り込んだ。SA を消す変更は、resource ブロックが残っているあいだは、`prevent_destroy` で plan が止まる（止まらない変更は `service_accounts.tf` のコメント）。環境を作り直すときは、2-3 で手で作った SA を、`import` ブロック（[Terraform の文書](https://developer.hashicorp.com/terraform/language/block/import)）で Terraform の管理に取り込む。取り込まずに apply すると、同じ ID の SA がすでにあるので、SA を作ろうとして失敗する。apply 用 SA の、この SA 1 つに絞った権限で取り込めるかは、確かめていない
- Vercel 用の WIF のプールとプロバイダ（`vercel_wif.tf`）。自分のチームのトークンだけを通す。チームは、名前ではなく ID で見分ける。名前は変えた後や消した後に他人が取り直せるが、ID は使い回されないため。ID の取り出し方は 6-4 の `VERCEL_TEAM_ID`。消す変更は、resource ブロックが残っているあいだは、`prevent_destroy` で plan が止まる（止まらない変更は `vercel_wif.tf` のコメント）。消してから 30 日のあいだは復元できるが、そのあいだは同じ ID で作り直せない（[Google の文書](https://docs.cloud.google.com/iam/docs/manage-workload-identity-pools-providers)）
- アプリの SA に付く許可（`service_accounts.tf`）。SA を借りられるのは、Vercel の相手と、オーナーの Google アカウント（seed 用）だけ。ほかに、apply 用 SA がこの SA を管理する許可を入れる（6 章の「apply 用 SA の権限」）。Vercel の相手は `vercel_borrower_subjects` に並べ、入れない相手の理由もそこに書いてある

Terraform は、この SA のポリシー全体を決める。そのため、apply の後にこの SA に付いている許可は、Terraform に書いた物だけになる。画面などでこの SA に手で足した許可は、どのロールでも、条件（期限など）を付けていても、次に plan が動いたときに差分として出て、次の apply で外れる（[google プロバイダの文書](https://registry.terraform.io/providers/hashicorp/google/8.11.0/docs/resources/google_service_account_iam)）。外れるまでは効いている（plan と apply がいつ動くかは 7-1）。許可を足すときは Terraform を直す。また、プロジェクト全体に付けた権限は、そのプロジェクトのすべての SA に届くが、Terraform は見ないので plan に出ない（[Google の文書](https://docs.cloud.google.com/iam/docs/manage-access-service-accounts)）。

Vercel の相手には、デモプロジェクトの Preview を入れている。これは、Vercel の Git fork protection を前提にしている。Git fork protection は、フォークからの PR を、チームの人が認めるまでデプロイしない仕組みで、環境変数と Vercel のトークンが漏れないようにするためのもの。プロジェクトの設定の Security で無効にできる（[Vercel のドキュメント](https://vercel.com/docs/project-configuration/security-settings#git-fork-protection)）。無効にすると、外部の人のフォークからの PR のコードが、デモの Preview としてこの SA を借りられる。Git fork protection の対象はフォークからの PR だけで、このリポジトリのブランチの PR（Dependabot の PR を含む）は、デモの Preview としてデプロイされ、この SA を借りられる。

チームの slug かプロジェクトの名前を変えると、トークンの sub が変わり（slug なら発行元も変わる）、アプリが SA を借りられなくなる（[Vercel のドキュメント](https://vercel.com/docs/oidc/reference#team-and-project-name-changes)）。sub は Google Cloud の `google.subject` になり、長さに上限がある（6 章）。slug と名前が長くて上限を超えるときは、plan が止まる（`service_accounts.tf` の確かめ）。

名前を変えたときは、新しい値を Secrets に入れ直す（変え方は 6-4）。Secrets を変えただけでは apply は動かない（いつ動くかは 7-1）。

この WIF は、トークンの宛先（`aud`。トークンがどこ向けかを示す値）が、このプロバイダ専用の値のものだけを受け付ける。専用の値は、Cloud Console のプロバイダの詳細に出る。Vercel が既定で付ける宛先（`https://vercel.com/<チームの slug>`）のトークンは通らない。呼ぶ側（Vercel で動くアプリ）は、トークンを取るときに、この専用の値を宛先として渡す。宛先を渡して取ったトークンの発行元は、Vercel の設定によらずチームの発行元（`https://oidc.vercel.com/<チームの slug>`）になるので、この WIF もチームの発行元を受け付ける（[Vercel のドキュメント](https://vercel.com/docs/oidc/gcp#custom-audience)）。

呼ぶ側がこのプロバイダを指すのに使う値（プロジェクト番号と、プールとプロバイダの ID）は、9 章のスクリプトで Vercel の環境変数に入れる。

---

## 8. デモのシートを入れ直す（seed）

seed（`npm run seed:demo`）は、デモのシートの中身を消して、決まったデモ用のデータを書き直すスクリプト。サービスアカウントの鍵は使わない。代わりに、手元の PC に保存する Google のログイン情報（ADC。Application Default Credentials。Google のライブラリが自動で探して使うログイン情報）で、アプリのサービスアカウントの権限を借りて動く。

前提:

- Google Cloud CLI（`gcloud`）が入っている
- 自分の Google アカウントが、6-2 の `OWNER_EMAIL` に書いたアカウントである。アプリのサービスアカウントを借りる許可は、このアカウントにだけ Terraform が付ける（7-5）
- デモのスプレッドシートが、アプリのサービスアカウントに編集権限で共有されている（2-4）
- 環境変数 `GOOGLE_APPLICATION_CREDENTIALS` が設定されていない（`.env.local` にも書かない）。設定されていると、下のログインより、そちらのファイルが使われる
- 環境変数 `DEMO_SHEET_ID` と `GOOGLE_SPREADSHEET_ID` が、シェルに設定されていない。設定されていると、手順 1 で `.env.local` に書いた値より、そちらが使われる

手順（ターミナルで、リポジトリ直下から実行する）:

1. `.env.local` に、デモのシートの ID（`DEMO_SHEET_ID`）と、本番のシートの ID（`GOOGLE_SPREADSHEET_ID`）を書く（書き方は `.env.local.example`、ID の取り方は 2-4 の手順 5）。本番の ID を書くのは、書き込む先が本番でないことを seed が確かめるため。確かめられないときは、seed は Sheets を呼ぶ前に、理由を表示して止まる
2. 次のコマンドでログインする。`<アプリのSAのメール>` は、アプリのサービスアカウントのメールアドレス（6-4 の表の `APP_SA_EMAIL` と同じ値。見る場所もその表にある）に置き換える

   ```bash
   gcloud auth application-default login --impersonate-service-account=<アプリのSAのメール>
   ```

   ブラウザが開くので、`OWNER_EMAIL` のアカウントでログインし、求められる許可を承認する
3. `npm run seed:demo` を実行する。認証のエラーで止まったときは、前提の 2 つ目（ログインしたアカウント）と、手順 2 の SA のメールを見直す
4. 終わったら、次のコマンドでログイン情報を消す

   ```bash
   gcloud auth application-default revoke
   ```

注意: このログイン情報が PC にある間、この PC で ADC を使うプログラムは、すべてアプリのサービスアカウントとして動く（本番のシートも書ける）。ログイン情報のファイルには、自分のアカウントのログイン情報も入っている。そのため、seed が終わったら手順 4 で消す。ほかの用途で ADC を使っていた場合は、手順 2 で上書きされているので、消した後に作り直す。

---

## 9. WIF 用の変数を Vercel に入れる

`npm run vercel:env-wif` は、Vercel で動くアプリが、サービスアカウントの鍵なしで Google Cloud に入る（7-5 の Vercel 用の WIF を使う）ために要る値を、Vercel の環境変数に入れるスクリプト。この変数は、画面では入れない。画面では、入れる先（プロジェクトと環境）を人が選ぶので、入れ忘れや取り違えが起きるため。スクリプトは、入れる先をコードで決めている。

入れる値は、アプリが Vercel 用の WIF のプロバイダを指す名前を組み立てるための部品（Google Cloud のプロジェクト番号と、WIF のプールとプロバイダの ID）。プロジェクト番号はスクリプトが `gcloud` で調べ、プールとプロバイダの ID は `infra/terraform/vercel_wif.tf` が決めた物を使う。変数の名前と値の定義は `scripts/vercel-env-flow.ts` にある。入れる先ごとの行は、スクリプトを引数なしで動かすと出る（手順 2）。

- 本番とデモの両方のプロジェクトに入れる。どの環境に入れるかは、4 章「環境変数の適用範囲」の決まりのとおり（定義は `scripts/vercel-env-plan.ts` の入れる先の定義）。入れる先は、アプリのサービスアカウントを借りられる相手（7-5）と同じで、スクリプトが、書く前にこの相手と照合する（手順 1）
- 種類は、秘密の値ではない値を入れる Config にする。スクリプトが入れた後に値を読み戻して確かめるため（Secret は、保存の後に値を読めない）
- これらの値を組み合わせると、Google Cloud の中で、Vercel 用の WIF のプロバイダを指す名前になる。鍵なしで接続するコードは、Vercel のトークンをどのプロバイダに見せるかを、この名前で Google Cloud に伝える。変数の名前は、Vercel の公式手順のコード例に合わせている（[Vercel のドキュメント](https://vercel.com/docs/oidc/gcp)）
- アプリは今、2-6 の鍵で Sheets に接続していて、これらの変数をまだ読まない。入れても、アプリの動きは変わらない
- 入れる変数と同じ名前の変数がすでにあるときの扱い。スクリプトは、どの場合も変数を消さない。書き換えるのは、次の条件に合う 1 行だけで、ほかの名前の変数は、書き換えない
  - 同じ名前の行が無い: 作る
  - 同じ名前の行が 1 件だけで、ブランチの指定もカスタム環境も無く、入れる先がそのプロジェクトで入れる所の中だけで、種類が、スクリプトが入れる形（定義は `scripts/vercel-env-plan.ts` の `isOwnConfigShape`）で、値を読める: 決めたとおりなら何もしない。値か入れる先が違えば、その行を ID で指して、値と入れる先を書き換える
  - それ以外（同じ名前の行が 2 件以上ある、入れる所の外（Development など）にもある、ブランチの指定がある、種類がスクリプトの入れる形でない（Secret のほか、画面では Config と表示されるが、スクリプトが入れる形と違う行も含む。後者は、画面では見分けられないので、止まったときのスクリプトの表示の理由で見分ける）、値を読めない）: どのプロジェクトにも何も書かずに止まり、その行の入れる先・ブランチの指定の有無・種類を表示する。人が Vercel ダッシュボードで直す。上書きの指定（Vercel の upsert）は使わない
- 照合した本番とデモのプロジェクトは、名前から Vercel のプロジェクトの ID を引き、持ち主のチームの ID が `VERCEL_TEAM_ID` と同じことを確かめる。以降の読み書きは、名前でなく、このプロジェクトの ID とチームの ID で行う。照合の後に名前が付け替えられても、別のプロジェクトに書かないため
- Vercel の操作には、`vercel login` のログインを使う。期限の無いトークンは作らない。値は画面に表示しない

前提:

- Vercel CLI（`vercel`）が入っていて、`vercel login` が済んでいる（[Vercel CLI](https://vercel.com/docs/cli)）。ログインするのは、本番とデモのプロジェクトの環境変数を変えられるアカウント。スクリプトは `vercel api`（Vercel の API を直接呼ぶコマンド）を使うので、このコマンドがある版が要る（`vercel --help` のコマンドの一覧に `api` があればよい）
- Google Cloud CLI（`gcloud`）が入っていて、`gcloud auth login` が済んでいる。そのアカウントは、対象プロジェクトの番号、WIF のプールとプロバイダ、アプリのサービスアカウントの許可の一覧（誰がそのサービスアカウントを借りられるか）を読める（プロジェクトのオーナーなら読める）
- 7 章の apply が済んでいて、Vercel 用の WIF のプールとプロバイダ（7-5）が、使える状態である。無い、無効にされている、削除の予約中である、のどれかだと、スクリプトは何も書かずに止まる
- リポジトリ直下に `.env.local` がある（無いと、スクリプトは起動しない）。手順 1 の識別子と同じ名前の環境変数がシェルにもあると、`.env.local` の値より、そちらが使われる

手順（ターミナルで、リポジトリ直下から実行する）:

1. `.env.local` に、スクリプトが読む識別子を書く。足りない名前は、スクリプトが表示して止まる（意味は 6-2 の表、書き方は `.env.local.example`）。

   スクリプトは、Vercel の変数を読む前に、書いた本番とデモのプロジェクトの名前と、チームの名前が、アプリのサービスアカウントを借りられる相手（7-5 で Terraform が作った、Vercel の本番とデモの相手）と過不足なく合うかを確かめる。本番とデモに同じ名前を書いたとき、2 つを入れ替えて書いたとき、別のプロジェクトの名前を書いたとき、チームの名前を書き間違えたときは、Vercel に何も書かずに止まる。入れ替えて書いたときと、チームの名前だけが違うときは、そう分かる文で止まる。

   続けて、名前から Vercel のプロジェクトを引き、持ち主のチームの ID が `VERCEL_TEAM_ID` と同じことを確かめる。違うときも、Vercel の変数を読まずに止まる。

   防げない場合もある。最初の設定（6 章）で本番とデモの名前を逆に渡し、そのまま 7 章の apply まで済ませていたときは、許可の一覧の側も同じ向きで作られているので、この確かめを通る。そのため、`.env.local` の本番とデモの名前が、Vercel ダッシュボードのプロジェクト一覧の本番とデモと合っているかは、人が見る（合っていれば、確かめを通った時点で、許可の一覧の向きも合っている）
2. 書き込まずに、何が起きるかを確かめる。引数を付けずに動かすと、読み取りと判断だけを行い、書き込まない

   ```bash
   npm run vercel:env-wif
   ```

   変数の名前とプロジェクトごとに 1 行ずつ（同じ変数を複数の環境に入れるプロジェクトでは、環境をまとめて 1 行）、これから作るのか、すでに入っているので何もしないのか、違う中身で入っているのでその行を書き換えるのか、書き換えられない形で入っているので止まるのかが出る。書き換えるときと止まるときは、違う点と、その行ごとの、いまの入れる先・ブランチの指定の有無・種類（Config か Secret。どちらでもない古い形のときは、そう出る）も出る（値と ID は出ない）。最後に、書き込んでいないことを知らせる行が出る。止まる行があるときは、どの行も書かないので、ほかの行は「作らない」「書き換えない」と出て、`--apply` を付けても止まることを知らせる行も出る
3. 出た内容でよければ、入れる

   ```bash
   npm run vercel:env-wif -- --apply
   ```

   `--` を忘れると、npm は `--apply` をスクリプトに渡さないので、確かめるだけで終わる。ほかの引数（打ち間違いを含む）を付けると、何もせずに使い方を出して止まる

   スクリプトは、プロジェクトごとに、入れては Vercel から読み戻して確かめる。順番は、入れる先の定義（`scripts/vercel-env-plan.ts`）が決めていて、本番より先にデモに書く。Vercel には変更せずに試す方法が無く、本物の書き込みが最初の試験になるので、予想外の結果を、本番より先にデモで見て止めるため。ただし、デモの変数がすべて決めたとおりに入っていて、本番にだけ書く物があるときは、最初の書き込みが本番になり、デモでの試験を経ない。この場合も止めないのは、止めると、デモが正しいままのとき、本番を直す手段が無くなるため。書く前に、本番の行ごとの表示（手順 2）で、何を書くかを確かめる。確かめるのは、入れた変数が決めたとおりに入ったことと、前からあった変数が変わっていないこと。

   - 終わったとき: プロジェクトごとに、入れて読み戻して確かめたことを知らせる行が、書いた順に出る。最後に、すべての変数が入ったことを知らせる行が出れば終わり
   - 違う中身で入っている変数: 書き換えてよい形の 1 行だけを、ID で指して、値と入れる先を書き換える。消さないので、書き込みが失敗しても、変数は前の状態のまま残る。読み戻しの後の前後の比べは、スクリプトが入れる変数を対象にしない（書き込むと変わるのが正しいため）。入れる変数は、読み戻した中身が決めたとおりかで確かめる
   - 書き換えられない形で入っている変数（止まる行）が、どちらかのプロジェクトに 1 件でもあるとき: 書く前に、どのプロジェクトにも何も書かずに止まる。一部だけ書くと、デモは直って本番は直っていない、のような食い違いが残るため
   - すべて入っていたプロジェクト: 書かず、読み戻しもしない（そう表示する）
   - 書く直前に、そのプロジェクトをもう一度読み、最初に読んだときと同じ状態かを確かめる。読み直すのは、先に書いたプロジェクトがあるとき（書いているあいだに別の人が変数を変えると、書かずに済ませるはずのプロジェクトでも、成功と表示してしまうため）と、書き換える行があるとき（先に書いたプロジェクトが無くても。最初に読んだ後に別の人が行を変えていると、その変更を上書きしてしまうため）。比べるのは、入れる変数の行そのもの（行の ID・種類・入れる先・ブランチの指定・値・更新時刻など。値は比べるだけで表示しない）。違っていれば、そのプロジェクトには何も書かずに止まる。Vercel の書き換えの API には、条件付きの更新の指定が無いので、書く直前の読み直しで比べる
   - 途中で止まったとき: 最後の行は出ず、止まった理由を出してエラーで終わる。先のプロジェクトで止まったときは、後のプロジェクトには書いていない
   - 書き込みが途中で失敗したときも、そのプロジェクトを読み戻して、前からあった変数が変わっていないことを確かめてから止まる。書き込みが全部成功した後でも、読み戻しが失敗したときは、そのプロジェクトに書いたことと、入ったことや前からあった変数が変わっていないことを確かめられていないことが出る
   - 最初の 1 件を送る前に、そのプロジェクトの、書き込む前の変数の一覧（値は含まない）を、リポジトリ直下の専用のフォルダに記録する。読み戻しと前後の比べが通れば消し、途中で止まったときは残す。フォルダの名前は、止まったときのスクリプトの表示と `.gitignore` にある。記録には Vercel の変数の ID とプロジェクトの ID が入るので、`.gitignore` で外してあり、コミットしない

   止まったときは、出た理由で次を決める。まず、確かめられなかったことを知らせる行が出ていないかを見る。出ていたら、ほかの理由が一緒に出ていても、最初の項目に従う。

   - 書き込みの後の読み戻しで、確かめられなかったことを知らせる行が出たとき: 通信などが元に戻ってから、スクリプトをもう一度動かす（引数なしでも `--apply` 付きでもよい）。スクリプトが、書き込む前の記録と今の一覧を、判断の前に比べる。変わっていなければ、そう表示して記録を消し、いつもの流れに進む。変わっていれば、変わった変数の名前を出し、記録を残して止まる
   - 書き込む前の記録と比べて、前からあった変数が変わっている、と出たとき、または前からあった変数が書き込みの前後で変わった、と出たとき: Vercel には、これ以上書かない。出た名前の変数（名前が出ていないときは、そのプロジェクトの全部の変数）を、Vercel ダッシュボードの「Settings」→「Environment Variables」で開き、消えていないか、増えていないか、入れる先や種類が変わっていないかを見る。更新の日時が、スクリプトを動かした時刻になっている変数が無いかも見る。入れた変数が入ったかも、そこで見る（プロジェクトごとに、変数 1 つにつき Config の行が 1 つあり、その行の入れる先が、4 章「環境変数の適用範囲」の決まりのとおりならよい。入れる先が複数の環境にまたがる行も、1 行のままでよい。行を足したり分けたりしない。同じ名前が 2 件になると、次の実行が止まる）。確かめて問題が無ければ、記録のファイル（止まったときの表示に、フォルダとファイルの名前が出る）を手で消すと、次から通常の流れに戻る
   - 書き換えられない形の変数がある、と出たとき: Vercel には何も書いていない。表示された行（入れる先・ブランチの指定・種類）を、Vercel ダッシュボードの「Settings」→「Environment Variables」で確かめ、決めた形にしてから、手順 2 に戻る。入れる所の外（Development など）にもある行は、外の入れる先を外す。ブランチの指定やカスタム環境がある行、同じ名前の行が複数ある行、種類がスクリプトの入れる形と違う行（画面では Config と表示されるが、入れる形と違うとスクリプトが出した行も含む）は、画面で消す（Secret は、保存した後に Config に変えられないので、消すしかない）。消す前に、その変数を、ほかの目的で使っていないかを人が確かめる。消した後は、スクリプトが、無い変数として作る。「値を読めない」と出た行は、まず、ログインしたアカウントが、その変数の値を画面で見られるかを確かめる。見られないときは、その権限のあるアカウントで `vercel login` し直す。見られるのに止まるときは、ほかの行と同じく、画面で消す（消す前の確かめも同じ）
   - 書き込む前の記録を読めない（壊れている、別のプロジェクトの物）、と出たとき: 記録は残してある。書き込みの後に確かめられなかったプロジェクトが無かったかを、上の項目と同じ見方で確かめてから、記録のファイルを手で消す
   - プロジェクトの持ち主のチームが `VERCEL_TEAM_ID` と違う、と出たとき: Vercel の変数は読んでおらず、何も書いていない。`.env.local` の `VERCEL_TEAM_ID` と、プロジェクトの名前を確かめる（6-4 の表に、ID の取り出し方がある）
   - 書く直前に読み直したら、最初に読んだときから変わっている、と出たとき: そのプロジェクトには何も書いていない。何が変わったかを Vercel ダッシュボードで確かめてから、手順 2 に戻る
   - プロジェクトの名前が、許可の一覧と合わない・逆に書かれている・本番とデモで同じ、と出たとき: Vercel には何も書いていない。`.env.local` の 2 つの名前を、Vercel ダッシュボードのプロジェクト一覧と見比べて直す。名前が正しいのに止まるときは、7 章の apply の内容（誰を相手に入れたか）が、いまの名前と合っているかを確かめる
   - チームの名前が、許可の一覧のチームと合わない、と出たとき: Vercel には何も書いていない。`.env.local` の `VERCEL_TEAM_SLUG` を、Vercel ダッシュボードの URL に出るチームの名前と見比べて直す。合っているのに止まるときは、6 章と 7 章を実行した後にチームの名前を変えていないかを確かめる（変えると、許可の一覧の側は古い名前のまま。7-5）
   - 書き込みの前に止まり、次のどれかが出たとき: Vercel には何も書いていない。もう一度動かしても同じ所で止まる
     - 許可の一覧を読み解けない: 7 章の plan に、アプリのサービスアカウントの許可の差分が出ていないかを見る（7-5。Terraform の外で足した許可は、次の apply で外れる）
     - Vercel の変数を読みきれない（権限で読めない Production の変数がある、一覧が 1 回の返事に収まらない）、または値を復号して読めなかった: ログインしたアカウントが、本番とデモのプロジェクトの Production の変数を含めて、一覧と値を読めるかを確かめる
     - Vercel の返事の形や ID の形が、スクリプトの想定と違う（変数の一覧の形、プロジェクトの ID、変数の ID など）: Vercel の API の返事が、スクリプトの想定と変わっている。スクリプトを直さないと進まないので、ここで止める
   - 外のコマンドが、決めた期限内に終わらなかった、と出たとき: 通信が戻らなかった可能性が高い。書き込みの前に出たときは、何も書いていないので、通信を確かめてから、もう一度動かす。書き込みの呼び出しで出たときは、書き込めたかどうかが分からず、止められなかった呼び出しが、あとから反映されることもある。残りの書き込みはしていない。スクリプトは、そのプロジェクトを読み戻して、前からあった変数が変わっていないかを確かめてから止まる。時間をおいてから、手順 2 でいまの状態を見る
   - プールかプロバイダが、有効な状態でない・無効にされている・状態を読めなかった（無い、権限が足りない、通信の失敗など）、と出たとき: Vercel には何も書いていない。7 章の apply が済んでいるかと、Google Cloud のコンソールでプールとプロバイダが無効にされていないかと、`gcloud` のアカウントがそれらを読めるかを確かめる
   - 想定外のエラーが起きました（例外の種類）と出たとき: スクリプトの作りの誤りで、どこまで進んだかは、この表示からは分からない。手順 2 でいまの状態を見る。書き込む前の記録が残っていれば、次に動かしたときに、スクリプトがそれと今の状態を比べる。同じ所で止まり続けるときは、スクリプトを直さないと進まない
   - それ以外のとき: 手順 2 を実行して、いまの状態を見る。まだ無い、または書き換える、と出る変数が残っていれば（途中で止まった）、手順 3 をもう一度実行する。入った物には何もせず、残りだけを書く。同じ所で止まり続けるときは、止まる前に出た理由（書き込みの呼び出しの失敗など）を見て、その変数を Vercel ダッシュボードで確かめる

- 何回動かしてもよい。入れる変数がすべて入っていれば、どの行も、すでに入っているので何もしない、と出て、何も書かない
- 書き換えると出た変数は、手順 3 で、値と入れる先が書き換わる（行は消えず、同じ行のまま）。書き換わって困る変数が、入れる変数と同じ名前で入っていないかは、手順 2 の行ごとの表示を見て、手順 3 の前に確かめる
- 変数は新しいデプロイにしか効かない（4 章「環境変数の適用範囲」）。これらの変数を読むコードをデプロイする前に、入れておく。後から入れたときは、4 章の手順で Redeploy する

---

## 注意事項

- `.env.local` は絶対にコミットしない（`.gitignore` の `.env*` で除外済み。`.env.local.example` だけはコミットする）
- サービスアカウントの JSON キーファイルは、リポジトリのフォルダの外に置く。`.gitignore` では除外していないので、フォルダ内に置くと `git add .` で入ってしまう
- APIキーが漏洩した場合はすぐに無効化して再発行する
