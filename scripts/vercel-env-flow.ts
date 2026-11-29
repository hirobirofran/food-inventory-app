import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkBorrowers,
  checkProjectsDiffer,
  checkWifResourceUsable,
  createFailures,
  DESTINATIONS,
  diffUntouched,
  envValuePath,
  isOwnConfigShape,
  parseArgs,
  parseJson,
  pickErrorLine,
  planEnvs,
  readEnvList,
  redact,
  stop,
  type Check,
  type Decision,
  type Destination,
  type ExistingEnv,
  type WantedEnv,
} from './vercel-env-plan';

// Vercel のアプリが鍵なしで GCP の権限を借りる（WIF）ための値を、本番とデモのプロジェクトに入れる。
// 入れる先を人の手で選ぶと、入れ忘れや取り違えが起きる（#77）ので、先をここで決めて機械的に入れる。
// 使い方は docs/SETUP.md の 9 章。
//
// 外のコマンド・環境変数・表示を引数（Deps）で受けるのは、入口（vercel-env-wif.ts）以外から、
// 作り物を渡して流れの全体を動かし、テストできるようにするため。

// プールとプロバイダの ID は Terraform（infra/terraform/vercel_wif.tf）が決める。
// 実物とずれたまま入れないよう、書き込みの前に gcloud で存在を確かめる
const POOL_ID = 'vercel';
const PROVIDER_ID = 'vercel';

// 外のコマンドの引数に載るので、想定外の文字（オプションに見える先頭の -、シェルの特殊文字）を通さない。
// Windows では .cmd を呼ぶためにシェル経由で起動する。引数を文字列に連結するため、通る形をここで限る
const NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GCP_PROJECT_ID_SHAPE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// 引数は、スクリプトが組み立てた物、上の形を通った識別子、Vercel の返事から取った変数の ID（envValuePath で形を確かめる）だけ。
// 環境で決まるパス（一時フォルダ）は載せない（post を参照）。
// \ と空白は、どの引数にも要らないので通さない。末尾の \ は、受け取る側で閉じの " と組になり、引数の切れ目が崩れうるため
const SAFE_ARG = /^[A-Za-z0-9._\-/:=?&@+()]+$/;

// 識別子の名前と、通す形の組。有るかの確かめと形の確かめが同じ一覧を回るよう、1 か所に置く。
// 別々に持つと、名前を足したときに片方だけ直して、有るかは確かめるが形は確かめない変数ができるため
const SA_EMAIL_SHAPE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

const IDENTIFIER_SHAPES = {
  GCP_PROJECT_ID: GCP_PROJECT_ID_SHAPE,
  APP_SA_EMAIL: SA_EMAIL_SHAPE,
  VERCEL_TEAM_SLUG: NAME_SHAPE,
  VERCEL_PROD_PROJECT: NAME_SHAPE,
  VERCEL_DEMO_PROJECT: NAME_SHAPE,
} as const;
type IdentifierName = keyof typeof IDENTIFIER_SHAPES;
const IDENTIFIER_NAMES = Object.keys(IDENTIFIER_SHAPES) as IdentifierName[];

// 入れる先の定義（DESTINATIONS）に、プロジェクトの名前と入れる値を足した物。
// 入れる先の環境は定義の物をそのまま使い、別の項目に写さない（写すと、定義とずれうるため）
type Project = Destination & { name: string; wanted: WantedEnv[] };
// 書き込む前に読んだ、前からある変数と、それを見た判断を、プロジェクトごとに 1 つにまとめた物。
// 別々の配列を同じ添字で引く形だと、並びを変えたときに、添字がずれても型が通ってしまうため
type Checked = Project & { before: ExistingEnv[]; plan: Decision[] };

// 止めるときは、終了させずに投げる。process.exit は finally を動かさないので、
// 一時ファイルを消す前に終わってしまうため。投げた物は main の外で受けて、表示してから終わる
export class Stop extends Error {
  constructor(readonly lines: string[]) {
    super(lines[0]);
  }
}
function die(...lines: string[]): never {
  throw new Stop(lines);
}

// Stop を、止める理由の返り値に変える。この変換は、ここ 1 か所だけにする。
// 書き込みも、その後の読み戻しも、失敗してもすぐには止めず、そこまでにやったことと確かめられなかったことを並べて止めたいので、
// 投げずに受ける。Stop 以外（作りの誤り）は握りつぶさない（書き込みの中の想定外は、post が Stop に変える）
function attempt<T>(fn: () => T): Check<{ value: T }> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return stop(e.lines.join('\n'));
  }
}

export type Run = { ok: boolean; stdout: string; stderr: string };

export type Deps = {
  run: (cmd: string, args: string[], opts?: { cwd?: string }) => Run;
  env: Readonly<Record<string, string | undefined>>;
  argv: readonly string[];
  log: (line: string) => void;
  error: (line: string) => void;
};

// 伏せる物（識別子）を、動かすたびに別に持つ。伏せるのは表示の出口（execute の catch）でまとめて行う。
// 止める所ごとにかけると、新しく足した所で付け忘れても気づけないため
type Ctx = { deps: Deps; secrets: string[] };

// 引数の形は、外のコマンドを呼ぶ前にここで確かめる。入口でなくここで行うのは、作り物に差し替えたテストでも、
// 実際に渡す引数が同じ制約を通ることを確かめるため。
// 切ってから伏せると、識別子が切れ目をまたいだときに、残りの前半が元の文字列と一致せず伏せられない。
// 出口（execute の catch）より先に切るので、ここだけは切る前に伏せる
function exec(ctx: Ctx, cmd: string, args: string[], opts: { cwd?: string } = {}): Run {
  for (const arg of args) {
    if (!SAFE_ARG.test(arg)) die(`外のコマンドに渡せない文字が引数に含まれています（${redact(arg, ctx.secrets).slice(0, 20)}）。`);
  }
  return ctx.deps.run(cmd, args, opts);
}

// 入っているかの確認（--version）は、ログインの確認が失敗したときだけにする。
// ログインの確認が通れば入っているのは明らかで、gcloud --version は部品の一覧まで出すので遅いため。
// 失敗したときは、入っていないのか、それ以外なのかで案内を分ける。
// 確認が失敗した理由は、ログインしていないこととは限らない（通信の失敗、障害、設定の誤りなど）。
// 決めつけると、案内どおりにログインし直しても直らず、本当の理由が見えないので、コマンドが返した理由の 1 行を添える
function requireLogin(ctx: Ctx, cmd: string, loginArgs: string[], installHint: string, loginCommand: string): Run {
  const r = exec(ctx, cmd, loginArgs);
  if (r.ok) return r;
  if (!exec(ctx, cmd, ['--version']).ok) die(`${cmd} を実行できませんでした。${installHint}`);
  return die(`${cmd} にログインしているかを確かめられませんでした。ログインしていないときは、'${loginCommand}' を実行してください。`, pickErrorLine(r.stderr));
}

function loadIdentifiers(ctx: Ctx) {
  const missing = IDENTIFIER_NAMES.filter((n) => !ctx.deps.env[n]);
  if (missing.length > 0) {
    die('次の環境変数が見つかりません（環境にも .env.local にもありません）。', ...missing.map((n) => `  ${n}`));
  }
  const get = (n: IdentifierName) => ctx.deps.env[n] as string;
  const bad = IDENTIFIER_NAMES.filter((n) => !IDENTIFIER_SHAPES[n].test(get(n)));
  if (bad.length > 0) {
    die('次の環境変数が、識別子の形ではありません（プレースホルダが残っていないか確かめてください）。', ...bad.map((n) => `  ${n}`));
  }
  // 識別子は全部伏せる。形の一覧から作るので、識別子を足せば、伏せる対象にも入る
  // （手で並べると、足し忘れても型もテストも気づかず、外のコマンドのエラーに識別子が出てしまう）
  ctx.secrets.push(...IDENTIFIER_NAMES.map(get));
  const differ = checkProjectsDiffer(get('VERCEL_PROD_PROJECT'), get('VERCEL_DEMO_PROJECT'));
  if (!differ.ok) die(differ.reason);
  return {
    gcpProjectId: get('GCP_PROJECT_ID'),
    appSa: get('APP_SA_EMAIL'),
    slug: get('VERCEL_TEAM_SLUG'),
    prod: get('VERCEL_PROD_PROJECT'),
    demo: get('VERCEL_DEMO_PROJECT'),
  };
}

function gcloudValue(ctx: Ctx, args: string[], failure: string): string {
  const r = exec(ctx, 'gcloud', args);
  if (!r.ok) die(failure, pickErrorLine(r.stderr));
  return r.stdout.trim();
}

// failure は、どの呼び出しで止まったかを見分けるための文。直す所が呼び出しごとに違うので、必ず渡す
function vercelJson(ctx: Ctx, slug: string, path: string, failure: string, extra: string[] = [], cwd?: string): unknown {
  const r = exec(ctx, 'vercel', ['api', path, '--scope', slug, ...extra], { cwd });
  if (!r.ok) die(failure, pickErrorLine(r.stderr));
  const parsed = parseJson(r.stdout);
  if (!parsed.ok) die('Vercel の API の返事を読めませんでした。');
  return parsed.value;
}

function readList(ctx: Ctx, slug: string, project: string): ExistingEnv[] {
  const list = readEnvList(vercelJson(ctx, slug, `/v10/projects/${project}/env`, 'Vercel から変数の一覧を読めませんでした。'));
  if (!list.ok) die(list.reason);
  return list.envs;
}

// 一覧の value は、Config でも暗号文のまま。同じ名前の変数だけ、1 件ずつ復号して読む。
// 全件を復号しないのは、今回の判断に要らない Secret 以外の値まで読み出さないため。
// 入れる形でない物は、判断が値を見ずに食い違いにするので、復号しない。
// 一覧の読み取りと分けてあるのは、書き込みの後に復号だけが失敗しても、
// 前からあった変数の前後の比べ（一覧だけで足りる）は済ませてから止めるため
function decryptOwn(ctx: Ctx, slug: string, project: string, envs: readonly ExistingEnv[], ownKeys: readonly string[]): ExistingEnv[] {
  return envs.map((e): ExistingEnv => {
    if (!ownKeys.includes(e.key) || !isOwnConfigShape(e)) return e;
    const valuePath = envValuePath(project, e.id);
    if (!valuePath.ok) die(valuePath.reason);
    // 復号だけが断られたときは、一覧の読み取りの失敗と別の文で止める。直す所（値を読む権限か、一覧か）が違うため
    const one = vercelJson(
      ctx,
      slug,
      valuePath.path,
      `${e.key} の値を、Vercel から復号して読めませんでした（変数の一覧は読めています）。`,
    );
    // 返事が JSON の null や数値でも、値を読もうとして落ちず、案内の文で止める（一覧の読み取りも、同じく形を確かめている）
    if (typeof one !== 'object' || one === null) die(`${e.key} の値を返す Vercel の API の返事の形が、想定と違います。`);
    const value = (one as { value?: unknown }).value;
    return { ...e, value: typeof value === 'string' ? value : undefined };
  });
}

function readExisting(ctx: Ctx, slug: string, project: string, ownKeys: readonly string[]): ExistingEnv[] {
  return decryptOwn(ctx, slug, project, readList(ctx, slug, project), ownKeys);
}

function describeTargets(targets: readonly string[]): string {
  const names: Record<string, string> = { production: 'Production', preview: 'Preview（全ブランチ）', development: 'Development' };
  return targets.map((t) => names[t] ?? t).join('・');
}

// 行の意味を文書の表で引かなくても分かるよう、何をするのかを文で出す。
// 読み戻しでは、作るはずの物が無いことを「作る」と出すと、まだ書いていないように読めるので、言い方を変える。
// 書き込みが途中で止まった後の読み戻しでは、送らなかった物が無いのは当然なので、「書いたのに入っていない」と分ける。
// ただし、成功の返事が来たのに入っていない物は、止まった後でも「書いたのに入っていない」と出す。
// 入っている物も、読み戻しでは、この実行で書いた物を含む。「何もしない」と出すと、書いていないように読めるので、言い方を変える
function report(ctx: Ctx, project: Project, decisions: Decision[], phase: 'check' | 'apply' | 'readback' | 'stopped', sent: readonly string[] = []) {
  const createText = {
    check: 'まだ無い。--apply を付けて動かすと作る',
    apply: 'まだ無い。作る',
    readback: '書いたのに入っていない',
    stopped: '書き込みが途中で止まったので、入っていない',
  };
  const keepText = phase === 'readback' || phase === 'stopped' ? '決めたとおりに入っている（この実行で書いた物を含む）' : '決めたとおりに入っている。何もしない';
  for (const d of decisions) {
    const where = `${project.label}の ${describeTargets(project.environments)}`;
    // 途中で止まった後でも、成功の返事が来た変数が無いのは、送っていない変数とは別の話なので、読み戻しの文で出す
    if (d.action === 'create') ctx.deps.log(`${d.key}（${where}）: ${createText[phase === 'stopped' && sent.includes(d.key) ? 'readback' : phase]}`);
    else if (d.action === 'keep') ctx.deps.log(`${d.key}（${where}）: ${keepText}`);
    else ctx.deps.log(`${d.key}（${where}）: 食い違いがある（${d.reason}）。直さずに止める`);
  }
}

// エラーの本文には、OS のユーザー名を含むパスが入りうるので出さず、種類を表す短い名前（EPERM、TypeError など）だけを添える
const kindOf = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_]+$/.test(v) ? `（${v}）` : '');

// ファイルの操作のエラー（ディスクの空き、他のプロセスによるロックなど）を、起きたその場で Stop に変える。
// post の中でそれ以外の例外が出たときと、文を分けるため（ファイルやディスクを疑わせる文を、別の原因で出さない）
function fileStep<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    return die(`書き込みの途中で、本文のファイルの操作に失敗しました${kindOf((e as { code?: unknown } | null)?.code)}。`);
  }
}

// 失敗は Stop で投げる。呼ぶ側（applyProject）が attempt で受けて、読み戻しと前後の比べを済ませてから止める。
// 成功の返事が来た変数の名前は、途中で失敗しても残るよう、返り値でなく引数の sent に足していく
function post(ctx: Ctx, slug: string, project: string, wanted: WantedEnv[], sent: string[]): void {
  // 値を引数やログに残さないため、本文は一時フォルダのファイルで渡し、終わったら消す（途中で止まっても finally で消す）。
  // mode で本人だけが読めるのは macOS と Linux。Windows では mode の読み取りの区別が効かず
  // （https://nodejs.org/api/fs.html#file-modes）、読める人は一時フォルダ（ユーザーごとのフォルダ）の権限で決まる。
  // upsert は付けない。付けると、同じ物が既にあるとき失敗せずに上書きされてしまう
  let dir: string | undefined;
  try {
    dir = fileStep(() => mkdtempSync(join(tmpdir(), 'vercel-env-')));
    // 一時フォルダのパスは環境で決まり、SAFE_ARG に無い文字（日本語のユーザー名、8.3 形式の短い名前の ~）が入りうる。
    // 引数に載せないよう、一時フォルダを作業のフォルダにして相対の名前で渡す
    // （vercel api の --input が作業のフォルダから読むことは、--generate=curl で確かめた）
    const fileName = 'body.json';
    const filePath = join(dir, fileName);
    // type と visibility の両方を送る。文書が API で Config を作るときに両方の指定を求めており
    // （https://vercel.com/docs/environment-variables/sensitive-environment-variables の
    // 「For readable Config values, set "type": "encrypted" (or "plain") and "visibility": "config".」）、
    // 省いたときにどちらになるかは書かれていない。Secret で入ると、後から Config に変えられない（同じ文書）。
    // 作成の API のリファレンスの本文の項目には visibility が載っていないが、Vercel CLI も同じ API に visibility を送っている
    // （https://github.com/vercel/vercel/blob/155eacfa16840e68ae54bc50ee72fc8e16733857/packages/cli/src/util/env/add-env-record.ts）。
    // 断られても、黙って無視されて Secret で入っても、デモの書き込みか読み戻しで止まり、本番には書かない
    // 1 件ずつ送る。API は配列も受けるが、vercel api は、本文が配列だと JSON の文字列に直さずに送り、
    // API に「Invalid JSON」で断られる（2026-11-29 に、Vercel CLI 66.6.0 で、3 件を配列で送ってデモで起きた。何も書かれなかった。
    // 直すかどうかの判定が配列を外している:
    // https://github.com/vercel/vercel/blob/155eacfa16840e68ae54bc50ee72fc8e16733857/packages/cli/src/util/client.ts の isJSONObject）。
    // 途中の 1 件で止まっても、入った物は次の実行で「入っている」と判断され、残りだけを入れる
    for (const w of wanted) {
      const body = { key: w.key, value: w.value, type: 'encrypted', visibility: 'config', target: w.target };
      fileStep(() => writeFileSync(filePath, JSON.stringify(body), { mode: 0o600 }));
      const result = vercelJson(
        ctx,
        slug,
        `/v10/projects/${project}/env`,
        `Vercel への書き込みの呼び出しに失敗しました（${w.key}）。`,
        ['-X', 'POST', '--input', fileName],
        dir,
      );
      const failures = createFailures(result);
      if (failures.length > 0) die('Vercel への書き込みで、次の変数が失敗しました。', ...failures.map((f) => `  ${f}`));
      sent.push(w.key);
    }
  } catch (e) {
    if (e instanceof Stop) throw e;
    // ファイルの操作以外の想定外（返事の形が想定と違って読めない、など）。ここで Stop にするのは、
    // 想定外でも、書き込みが途中までだったことを、読み戻しと前後の比べの後で知らせるため
    return die(`書き込みの途中で、想定外のエラーが起きました${kindOf((e as { name?: unknown } | null)?.name)}。`);
  } finally {
    if (dir) {
      // Windows では、vercel が終わった直後の 1 秒ほど、フォルダを消せない（作業のフォルダにしたため。
      // 2026-11-29 に Windows で、--generate=curl の後に消すと EPERM になり、やり直すと消せた）。消せるまでやり直す
      // それでも消せなかったときに投げると、本来の結果（書き込みの失敗の理由や、成功した後の読み戻し）が隠れる。
      // 残った事だけを知らせて先へ進む。パスは OS のユーザー名を含むので出さない。中身は秘密でない値
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        ctx.deps.error('一時フォルダ（OS の一時フォルダの中の vercel-env- で始まるフォルダ）を消せませんでした。入れようとした変数の値（秘密ではない）が残っているので、手で消してください。');
      }
    }
  }
}

// 1 つのプロジェクトに、書く → 読み戻して確かめる。確かめられなければ、die で止まる（戻れば、このプロジェクトは確かめ済み）。
// rest は、このプロジェクトの後に書くはずだったプロジェクト
function applyProject(ctx: Ctx, slug: string, p: Checked, rest: readonly string[], ownKeys: readonly string[]) {
  const createKeys = new Set(p.plan.filter((d) => d.action === 'create').map((d) => d.key));
  const toCreate = p.wanted.filter((w) => createKeys.has(w.key));
  // 書かなければ、読み戻して比べる前後が無い。全部そのままであることは、書く前の判断で確かめてある
  if (toCreate.length === 0) {
    ctx.deps.log(`${p.label}は、どれも決めたとおりに入っていたので、書かずに済ませました（書いていないので、読み戻しもしていません）。`);
    return;
  }
  // 書き込みが途中で失敗しても、すぐには止めず、読み戻しと前後の比べを済ませてから止める。
  // 次の実行は、途中まで書いた後の状態を「前」として取り直すので、前からあった変数が変わったかは、ここでしか確かめられないため
  const sent: string[] = [];
  const wrote = attempt(() => post(ctx, slug, p.name, toCreate, sent));
  const postProblem = wrote.ok ? [] : [wrote.reason];
  const wroteText = wrote.ok ? `${p.label}に書き込みました` : `${p.label}に、途中まで書き込みました`;
  const restLine = rest.length > 0 ? `${rest.join('・')}には書かずに止めました。` : undefined;
  const closing = restLine ?? (wrote.ok ? '読み戻しの確認に失敗しました。' : '書き込みの途中で止めました。');

  // 書いたつもりで入っていない・前からあった変数が変わった、を、書いた結果を読み戻して確かめる。
  // 読み戻しが失敗したときは、書き込みの成否によらず、書いたことと確かめられなかったことを並べて止める。
  // 「確かめられていません」が出ないと、読者はもう一度動かしてよいと読み、もう一度動かすと、書いた後の状態が新しい「前」になって、
  // 前からあった変数が変わったかを確かめる機会が無くなる
  const listed = attempt(() => readList(ctx, slug, p.name));
  if (!listed.ok) {
    return die(...postProblem, listed.reason, `${wroteText}が、読み戻せなかったので、入ったことも、前からあった変数が変わっていないかも、確かめられていません。`, closing);
  }
  // 復号だけが失敗しても、前後の比べ（一覧だけで足りる）は済ませる
  const decrypted = attempt(() => decryptOwn(ctx, slug, p.name, listed.value, ownKeys));
  // 前後の比べは、復号した値を見ない（入れる変数の行は比べから外れる）ので、一覧だけで足りる
  const changed = diffUntouched(p.before, listed.value, ownKeys);
  const changedLine =
    changed.length > 0
      ? `${p.label}の前からあった変数が、書き込みの前後で変わっています：${changed.join(', ')}`
      : `${p.label}の前からあった変数は、読み戻して比べた限り、書き込みの前後で変わっていません。`;
  if (!decrypted.ok) {
    return die(...postProblem, decrypted.reason, `${wroteText}が、入れた変数の中身は確かめられていません。`, changedLine, closing);
  }

  const decisions = planEnvs(p.wanted, decrypted.value);
  const problems: string[] = [...postProblem];
  // 書き込みが途中で失敗したときは、送っていない変数が入っていないのは当然。
  // 成功の返事が来た変数だけが、入っていないか違うなら、入れたはずの状態と違う
  const mismatched = decisions.some((d) => d.action !== 'keep' && (wrote.ok || sent.includes(d.key)));
  if (mismatched) problems.push(`${p.label}で、読み戻した結果が、入れたはずの状態と違います。`);
  if (!wrote.ok) report(ctx, p, decisions, 'stopped', sent);
  else if (mismatched) report(ctx, p, decisions, 'readback');
  // 変わっていたときは必ず出す。変わっていないことは、書き込みが失敗したときだけ出す（成功したときは、最後の行に含まれる）
  if (changed.length > 0 || !wrote.ok) problems.push(changedLine);
  if (problems.length > 0) die(...problems, closing);
  ctx.deps.log(`${p.label}に入れ、読み戻して確かめました。`);
}

function main(ctx: Ctx) {
  const args = parseArgs(ctx.deps.argv);
  if (!args.ok) {
    die(
      '使い方: 引数なしで、確かめるだけ（書き込まない）。--apply を付けると書き込む。ほかの引数は受け付けない。',
      'npm から動かすときは、npm run vercel:env-wif -- --apply のように -- を挟む（docs/SETUP.md の 9 章）。',
    );
  }
  const ids = loadIdentifiers(ctx);

  const gcloudLogin = 'gcloud auth login';
  requireLogin(ctx, 'vercel', ['whoami'], 'Vercel CLI を入れてください（docs/SETUP.md の 9 章）。', 'vercel login');
  const account = requireLogin(ctx, 'gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], 'Google Cloud CLI を入れてください。', gcloudLogin);
  // ログインしていなくても、一覧が空のまま成功で返ることがある
  if (!account.stdout.trim()) die(`gcloud にログインしていません。'${gcloudLogin}' を実行してください。`);
  // gcloud の権限のエラーには、アカウントのメールが出ることがあるので伏せる
  ctx.secrets.push(...account.stdout.split('\n').map((l) => l.trim()).filter(Boolean));

  // 番号は手で写すと間違えるので、GCP から取る
  const projectNumber = gcloudValue(
    ctx,
    ['projects', 'describe', ids.gcpProjectId, '--format=value(projectNumber)'],
    'GCP のプロジェクトの番号を取得できませんでした。',
  );
  // 番号は、以降のエラーに出るリソースの完全な名前（projects/<番号>/...）に含まれうるので伏せる
  ctx.secrets.push(projectNumber);
  if (!/^[0-9]+$/.test(projectNumber)) die('GCP のプロジェクトの番号の形が想定と違います。');

  // state だけでなく disabled も見るので JSON で取る（判断は checkWifResourceUsable）。返事の中身は表示しない
  const poolText = gcloudValue(
    ctx,
    ['iam', 'workload-identity-pools', 'describe', POOL_ID, '--location=global', `--project=${ids.gcpProjectId}`, '--format=json'],
    'GCP から、入れようとしているプールの状態を読めませんでした（無い・権限が足りない・通信の失敗など）。無いときは、Terraform の apply が済んでいるか確かめてください。',
  );
  const providerText = gcloudValue(
    ctx,
    ['iam', 'workload-identity-pools', 'providers', 'describe', PROVIDER_ID, `--workload-identity-pool=${POOL_ID}`, '--location=global', `--project=${ids.gcpProjectId}`, '--format=json'],
    'GCP から、入れようとしているプロバイダの状態を読めませんでした（無い・権限が足りない・通信の失敗など）。無いときは、Terraform の apply が済んでいるか確かめてください。',
  );
  // 削除の予約中や無効にされたプール・プロバイダを指す値を入れても、アプリは借りられない
  for (const [text, what] of [[poolText, 'プール'], [providerText, 'プロバイダ']]) {
    const usable = checkWifResourceUsable(text, what);
    if (!usable.ok) die(usable.reason);
  }

  const values: [string, string][] = [
    ['GCP_PROJECT_NUMBER', projectNumber],
    ['GCP_WORKLOAD_IDENTITY_POOL_ID', POOL_ID],
    ['GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID', PROVIDER_ID],
  ];
  const ownKeys = values.map(([k]) => k);
  // 入れる先は DESTINATIONS（vercel-env-plan.ts）から作る。照合と書き込みで、同じ定義を使うため
  const names = { prod: ids.prod, demo: ids.demo };
  const projects: Project[] = DESTINATIONS.map((d) => ({
    ...d,
    name: names[d.role],
    wanted: values.map(([key, value]) => ({ key, value, target: d.environments })),
  }));

  // Vercel の変数の一覧を読むより前に、書いた名前が、アプリの SA を借りられる相手と合うかを確かめる。
  // 理由は checkBorrowers のコメント
  const policyText = gcloudValue(
    ctx,
    ['iam', 'service-accounts', 'get-iam-policy', ids.appSa, `--project=${ids.gcpProjectId}`, '--format=json'],
    'アプリのサービスアカウントの許可の一覧を読めませんでした（docs/SETUP.md の 9 章の前提）。',
  );
  const borrowers = checkBorrowers(policyText, { projectNumber, poolId: POOL_ID, teamSlug: ids.slug }, names);
  if (!borrowers.ok) die(borrowers.reason);

  const checked: Checked[] = projects.map((p) => {
    const before = readExisting(ctx, ids.slug, p.name, ownKeys);
    return { ...p, before, plan: planEnvs(p.wanted, before) };
  });
  checked.forEach((p) => report(ctx, p, p.plan, args.apply ? 'apply' : 'check'));

  // 片方だけ入った状態を作らないため、どこか 1 つでも食い違いがあれば、どちらにも書かずに止まる
  if (checked.some((p) => p.plan.some((d) => d.action === 'conflict'))) {
    die('食い違いがあるため、何も書かずに止めました。Vercel の画面で、その変数を確かめてください（このスクリプトは直しません）。');
  }
  if (!args.apply) {
    ctx.deps.log('確かめるだけで終わりました。書き込みはしていません。書き込むには --apply を付けて動かします。');
    return;
  }

  // プロジェクトごとに、書く → 読み戻す → 通ったら次へ。デモで確かめられなければ、本番には書かない
  checked.forEach((p, i) => applyProject(ctx, ids.slug, p, checked.slice(i + 1).map((q) => q.label), ownKeys));
  // 数は、入れた物と入れる先の定義から数える（書き写すと、定義を変えたときに、この行だけ古い数を出し続ける）
  const placeCount = DESTINATIONS.reduce((n, d) => n + d.environments.length, 0);
  ctx.deps.log(`${values.length} つの変数が、${placeCount} か所に Config で入っています。`);
}

// 戻り値は終了コード。止めた理由の表示はここだけで行うので、伏せるのもここでまとめて行う
export function execute(deps: Deps): number {
  const ctx: Ctx = { deps, secrets: [] };
  try {
    main(ctx);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    for (const line of e.lines) deps.error(redact(line, ctx.secrets));
    return 1;
  }
}
