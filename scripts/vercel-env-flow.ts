import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  buildRecord,
  checkBorrowers,
  checkProjectsDiffer,
  checkWifResourceUsable,
  createFailures,
  DESTINATIONS,
  diffOwnRows,
  diffUntouched,
  editFailures,
  envEditPath,
  envValuePath,
  meaningfulLines,
  needsValue,
  parseArgs,
  parseJson,
  parseRecord,
  pickErrorLine,
  planEnvs,
  readEnvList,
  redact,
  stop,
  VERCEL_ID_SHAPE,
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
// 引数は、スクリプトが組み立てた物、上の形を通った識別子、Vercel の返事から取った ID だけ。
// 返事から取った ID は、変数の ID（envValuePath と envEditPath が形を確かめる）と、プロジェクトの ID（resolveProject が形を確かめる）。
// 環境で決まるパス（一時フォルダ）は載せない（post を参照）。
// = ( ) は gcloud の --format=value(account) などに、@ はアプリのサービスアカウントのメールアドレス（APP_SA_EMAIL）に要る。
// ? & + \ と空白は、どの引数にも要らないので通さない（& は cmd.exe でコマンドの区切りになる）。
// 末尾の \ は、受け取る側で閉じの " と組になり、引数の切れ目が崩れうるため
const SAFE_ARG = /^[A-Za-z0-9._\-/:=@()]+$/;

// 識別子の名前と、通す形の組。有るかの確かめと形の確かめが同じ一覧を回るよう、1 か所に置く。
// 別々に持つと、名前を足したときに片方だけ直して、有るかは確かめるが形は確かめない変数ができるため
const SA_EMAIL_SHAPE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

const IDENTIFIER_SHAPES = {
  GCP_PROJECT_ID: GCP_PROJECT_ID_SHAPE,
  APP_SA_EMAIL: SA_EMAIL_SHAPE,
  VERCEL_TEAM_SLUG: NAME_SHAPE,
  VERCEL_TEAM_ID: VERCEL_ID_SHAPE,
  VERCEL_PROD_PROJECT: NAME_SHAPE,
  VERCEL_DEMO_PROJECT: NAME_SHAPE,
} as const;
type IdentifierName = keyof typeof IDENTIFIER_SHAPES;
const IDENTIFIER_NAMES = Object.keys(IDENTIFIER_SHAPES) as IdentifierName[];

// 入れる先の定義（DESTINATIONS）に、プロジェクトの名前と入れる値を足した物。
// 入れる先の環境は定義の物をそのまま使い、別の項目に写さない（写すと、定義とずれうるため）
type Project = Destination & { name: string; wanted: WantedEnv[] };
// 名前から引いたプロジェクトの ID を足した物。以降の読み書きは、名前でなくこの ID で指す
// （照合の後に名前が付け替わっても、別のプロジェクトに書かないため）
type Resolved = Project & { id: string };
// 書き込む前に読んだ、前からある変数と、それを見た判断を、プロジェクトごとに 1 つにまとめた物。
// 別々の配列を同じ添字で引く形だと、並びを変えたときに、添字がずれても型が通ってしまうため
type Checked = Resolved & { before: ExistingEnv[]; plan: Decision[] };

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
// 投げずに受ける。Stop 以外（作りの誤り）は握りつぶさない。
// ただし unexpected を渡した所は、想定外の例外も、その文の理由に変えて返す。書き込みも、その後の読み戻しも、
// 想定外で落ちると「書いたが確かめられていない」の案内が出ず、読者が理由の分からないままもう一度動かしてしまうため
function attempt<T>(fn: () => T, unexpected?: string): Check<{ value: T }> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (e instanceof Stop) return stop(e.lines.join('\n'));
    if (unexpected === undefined) throw e;
    return stop(`${unexpected}${kindOf((e as { name?: unknown } | null)?.name)}。`);
  }
}

export type Run = { ok: boolean; stdout: string; stderr: string };

export type Deps = {
  // 書き込む前の一覧の記録を置くフォルダ（リポジトリ直下の、.gitignore で外した専用のフォルダ）。
  // 差し替えられるのは、テストが本物のリポジトリのフォルダに記録を置かないため
  recordDir: string;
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
    teamId: get('VERCEL_TEAM_ID'),
    prod: get('VERCEL_PROD_PROJECT'),
    demo: get('VERCEL_DEMO_PROJECT'),
  };
}

function gcloudValue(ctx: Ctx, args: string[], failure: string): string {
  const r = exec(ctx, 'gcloud', args);
  if (!r.ok) die(failure, pickErrorLine(r.stderr));
  return r.stdout.trim();
}

// failure は、どの呼び出しで止まったかを見分けるための文。直す所が呼び出しごとに違うので、必ず渡す。
// 返事を JSON として読めなかったときも、同じ failure を先に出して、どの呼び出しかが分かるようにする。
// ただし書き込みの呼び出しは、コマンドが成功した後に読めなかったとき、書き込めたかどうかが分からないので、
// 「失敗しました」と言い切る failure でなく、unreadable を出す
type VercelCall = { failure: string; unreadable?: string; extra?: string[]; cwd?: string };
function vercelJson(ctx: Ctx, scope: string, path: string, call: VercelCall): unknown {
  const r = exec(ctx, 'vercel', ['api', path, '--scope', scope, ...(call.extra ?? [])], { cwd: call.cwd });
  if (!r.ok) die(call.failure, pickErrorLine(r.stderr));
  const parsed = parseJson(r.stdout);
  if (!parsed.ok) die(call.unreadable ?? call.failure, 'Vercel の API の返事を、JSON として読めませんでした。');
  return parsed.value;
}

// 名前から、プロジェクトの ID を引く（読み取り）。入れる先の照合は名前で行ったので、以降の読み書きを ID で指すための入口。
// 持ち主のチームの ID が VERCEL_TEAM_ID と違えば、Vercel の変数を読む前に止まる。
// Terraform が同じ ID で相手のチームを確かめている（docs/SETUP.md の 7-5）ので、ここでも同じ ID で確かめる。
// 返事の ID は、API のパスや引数に載るので、形を確かめてから使い、確かめた後に伏せる対象へ足す
// （確かめる前に足すと、想定外の短い文字列が、固定の文の一部まで伏せてしまう）
function resolveProject(ctx: Ctx, slug: string, teamId: string, p: Project): string {
  const body = vercelJson(ctx, slug, `/v9/projects/${p.name}`, { failure: `${p.label}のプロジェクトを、名前から Vercel で引けませんでした。` });
  const { id, accountId } = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as { id?: unknown; accountId?: unknown };
  if (typeof id !== 'string' || !VERCEL_ID_SHAPE.test(id) || typeof accountId !== 'string' || !VERCEL_ID_SHAPE.test(accountId)) {
    die(`${p.label}のプロジェクトを引く Vercel の API の返事に、プロジェクトの ID か持ち主のチームの ID が、想定の形でありません。確かめきれないので、Vercel の変数を読まずに止めます。`);
  }
  ctx.secrets.push(id, accountId);
  if (accountId !== teamId) {
    die(`${p.label}のプロジェクトの持ち主のチームが、VERCEL_TEAM_ID と違います。Vercel の変数を読まずに止めます。VERCEL_TEAM_ID と、プロジェクトの名前を確かめてください。`);
  }
  return id;
}

// scope はチームの ID、project はプロジェクトの ID を渡す（resolveProject の後）
function readList(ctx: Ctx, scope: string, project: string): ExistingEnv[] {
  const list = readEnvList(vercelJson(ctx, scope, `/v10/projects/${project}/env`, { failure: 'Vercel から変数の一覧を読めませんでした。' }));
  if (!list.ok) die(list.reason);
  return list.envs;
}

// 一覧の value は、Config でも暗号文のまま。値を比べる行だけ、1 件ずつ復号して読む（needsValue が決める）。
// 全件を復号しないのは、今回の判断に要らない Secret 以外の値まで読み出さないため。
// 一覧の読み取りと分けてあるのは、書き込みの後に復号だけが失敗しても、
// 前からあった変数の前後の比べ（一覧だけで足りる）は済ませてから止めるため
function decryptOwn(ctx: Ctx, scope: string, project: string, envs: readonly ExistingEnv[], wanted: readonly WantedEnv[]): ExistingEnv[] {
  return envs.map((e): ExistingEnv => {
    if (!needsValue(wanted, envs, e)) return e;
    const valuePath = envValuePath(project, e.id);
    if (!valuePath.ok) die(valuePath.reason);
    // 復号だけが断られたときは、一覧の読み取りの失敗と別の文で止める。直す所（値を読む権限か、一覧か）が違うため
    const one = vercelJson(ctx, scope, valuePath.path, {
      failure: `${e.key} の値を、Vercel から復号して読めませんでした（変数の一覧は読めています）。`,
    });
    // 返事が JSON の null や数値でも、値を読もうとして落ちず、案内の文で止める（一覧の読み取りも、同じく形を確かめている）
    if (typeof one !== 'object' || one === null) die(`${e.key} の値を返す Vercel の API の返事の形が、想定と違います。`);
    // 読めた値として扱うのは、decrypted が true で、value が文字列のときだけ。
    // decrypted が false の返事に value（暗号文など）が付いていても、平文と取り違えて「違う値」とみなし、書き換えないようにするため。
    // 文書の 200 の schema で、decrypted は必須の真偽値（https://vercel.com/docs/rest-api/projects/retrieve-the-decrypted-value-of-an-environment-variable-of-a-project-by-id）。
    // それ以外は、値を読めなかった行として扱う。判断が、値を読めない行は書き換えずに止める（planEnvs）
    const { decrypted, value } = one as { decrypted?: unknown; value?: unknown };
    return { ...e, value: decrypted === true && typeof value === 'string' ? value : undefined };
  });
}

function readExisting(ctx: Ctx, scope: string, project: string, wanted: readonly WantedEnv[]): ExistingEnv[] {
  return decryptOwn(ctx, scope, project, readList(ctx, scope, project), wanted);
}

// Vercel の画面の、入れる先の呼び方
const TARGET_NAMES: Record<string, string> = { production: 'Production', preview: 'Preview', development: 'Development' };
const targetName = (t: string) => TARGET_NAMES[t] ?? t;

// 入れる先として出すときは、ブランチを絞らずに入れるので、Preview は「全ブランチ」と書く
function describeTargets(targets: readonly string[]): string {
  return targets.map((t) => (t === 'preview' ? 'Preview（全ブランチ）' : targetName(t))).join('・');
}

// 種類は、Vercel の画面の呼び方（Config か Secret）に合わせる。
// 値を読み戻せる形（visibility が config、または項目が無い encrypted か plain）だけを Config と出す。
// それ以外の古い形の secret や system まで Config と出すと、読めない行を読める行と取り違えさせるため
function describeKind(e: ExistingEnv): string {
  if (e.type === 'sensitive' || e.type === 'secret' || e.visibility === 'secret') return 'Secret';
  if (e.visibility === 'config' || (e.visibility === undefined && (e.type === 'encrypted' || e.type === 'plain'))) return 'Config';
  return 'Config でも Secret でもない形';
}

// 行の、いまの入れる先・ブランチの指定・種類。値と ID は載せない。
// 入れる先は、describeTargets と違い、Preview を「全ブランチ」と書かない（ブランチの指定がある行は、全ブランチではないため）
function describeRow(e: ExistingEnv): string {
  const targets = [...e.target.map(targetName), ...(e.customEnvironmentIds && e.customEnvironmentIds.length > 0 ? ['カスタム環境'] : [])];
  return `入れる先は ${targets.length > 0 ? targets.join('・') : '(なし)'}、ブランチの指定は${e.gitBranch ? 'あり' : 'なし'}、種類は ${describeKind(e)}`;
}

// 行の意味を文書の表で引かなくても分かるよう、何をするのかを文で出す。
// 理由に値は載らない（planEnvs）。書き換える行と、止まる原因の行は、行ごとに、いまの入れる先・ブランチの指定・種類を出す。
// 表示だけで、何が書き換わるか・なぜ止まるかを確かめられるようにするため。
// 書き込みの前の確かめ（check と apply）の行。書き込みの後の行は、reportAfterWrite。
// blocked は、どこかのプロジェクトに止まる行があるとき。その回は、どの行も書かないので、
// 「作る」「書き換える」と出すと、書いたように読めるため、書かないと分かる言い方にする
function report(ctx: Ctx, p: Checked, phase: 'check' | 'apply', blocked: boolean) {
  const text = blocked
    ? {
        create: { check: 'まだ無い。止まる行があるので、--apply を付けても作らない', apply: 'まだ無い。止まる行があるので、作らない' },
        update: { check: 'この行は、止まる行があるので、--apply を付けても書き換えない', apply: 'この行は、止まる行があるので、書き換えない' },
        stop: { check: '--apply を付けて動かしても、どこにも書かずに止まる', apply: 'どこにも書かずに止まる' },
      }
    : {
        create: { check: 'まだ無い。--apply を付けて動かすと作る', apply: 'まだ無い。作る' },
        update: { check: '--apply を付けて動かすと、この行を書き換える', apply: 'この行を書き換える' },
        stop: { check: '--apply を付けて動かしても、どこにも書かずに止まる', apply: 'どこにも書かずに止まる' },
      };
  const where = `${p.label}の ${describeTargets(p.environments)}`;
  for (const d of p.plan) {
    if (d.action === 'create') ctx.deps.log(`${d.key}（${where}）: ${text.create[phase]}`);
    else if (d.action === 'keep') ctx.deps.log(`${d.key}（${where}）: 決めたとおりに入っている。何もしない`);
    else {
      const ids = d.action === 'update' ? [d.id] : d.ids;
      const what = d.action === 'update' ? `違う中身で入っている（${d.reason}）` : `書き換えられない形で入っている（${d.reason}。同じ名前の変数 ${ids.length} 件）`;
      ctx.deps.log(`${d.key}（${where}）: ${what}。${text[d.action][phase]}`);
      p.before.filter((e) => ids.includes(e.id)).forEach((row, i) => ctx.deps.log(`  行 ${i + 1}: ${describeRow(row)}`));
    }
  }
}

// 書き込みの後（途中で止まった後を含む）の読み戻しの行。
// 入っていない変数は、次の 3 つを分ける。読者が、書いていないのか、書いたのに無いのか、前からあったのに消えたのかを、取り違えないため。
// - 送ろうとして、まだ成功の返事が来ていない物（書き込みが途中で止まったので、入っていないのは当然）
// - 成功の返事が来たのに、入っていない物（書いたのに入っていない）
// - 書き込みの前には決めたとおりに入っていて、送ろうとしていない物（前からあったのに、入っていない）
// 入っている物も、読み戻しでは、この実行で書いた物を含む。「何もしない」と出すと、書いていないように読めるので、言い方を変える
function reportAfterWrite(ctx: Ctx, project: Project, decisions: Decision[], writeKeys: ReadonlySet<string>, sent: readonly string[]) {
  const where = `${project.label}の ${describeTargets(project.environments)}`;
  for (const d of decisions) {
    // 読み戻した判断が create なら入っていない。update か stop なら、入ってはいるが決めたとおりでない。
    // 言い方を分けるのは、「入っていない」と「入っているが違う」を、読者が取り違えないため
    const missing = d.action === 'create';
    if (d.action === 'keep') {
      ctx.deps.log(`${d.key}（${where}）: 決めたとおりに入っている（この実行で書いた物を含む）`);
    } else if (!writeKeys.has(d.key)) {
      ctx.deps.log(`${d.key}（${where}）: 書き込みの前には決めたとおりに入っていたが、読み戻すと${missing ? '入っていない' : '、決めたとおりでなくなっている'}`);
    } else if (sent.includes(d.key)) {
      ctx.deps.log(`${d.key}（${where}）: 書いたのに${missing ? '入っていない' : '、読み戻すと決めたとおりでない'}`);
    } else {
      ctx.deps.log(`${d.key}（${where}）: 書き込みが途中で止まったので、${missing ? '入っていない' : 'まだ決めたとおりでない'}`);
    }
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

// 書く変数。update は、書き換える行の ID（無ければ、作る）
type WriteItem = { want: WantedEnv; update?: { id: string } };

// 失敗は Stop で投げる。呼ぶ側（applyProject）が attempt で受けて、読み戻しと前後の比べを済ませてから止める。
// 成功の返事が来た変数の名前は、途中で失敗しても残るよう、返り値でなく引数の sent に足していく。
function post(ctx: Ctx, scope: string, project: string, items: readonly WriteItem[], sent: string[]): void {
  // 値を引数やログに残さないため、本文は一時フォルダのファイルで渡し、終わったら消す（途中で止まっても finally で消す）。
  // mode で本人だけが読めるのは macOS と Linux。Windows では mode の読み取りの区別が効かず
  // （https://nodejs.org/api/fs.html#file-modes）、読める人は一時フォルダ（ユーザーごとのフォルダ）の権限で決まる。
  // 作る API には upsert（同じ物があれば上書きする指定）を付けない。作るのは、同じ名前の変数が 1 件も無いと判断した変数だけなので、
  // 付ける理由が無い。付けないと、判断から書くまでのあいだに同じ名前の変数が現れたとき、上書きせずに断られて止まりうる
  // （文書の 403 の説明に「cannot be created because it already exists」。
  // https://vercel.com/docs/rest-api/projects/create-one-or-more-environment-variables ）。
  // 文書は、どの組み合わせを「すでにある」とするか（同じ名前で入れる先が重なるときだけか）を書いていない。
  // 重ならない同じ名前の行なら作成が通るかもしれないが、その場合は、読み戻しの判断が、同じ名前の変数 2 件として止める
  let dir: string | undefined;
  try {
    dir = fileStep(() => mkdtempSync(join(tmpdir(), 'vercel-env-')));
    // 一時フォルダのパスは環境で決まり、SAFE_ARG に無い文字（日本語のユーザー名、8.3 形式の短い名前の ~）が入りうる。
    // 引数に載せないよう、一時フォルダを作業のフォルダにして相対の名前で渡す
    // （vercel api の --input が作業のフォルダから読むことは、--generate=curl で確かめた）
    const fileName = 'body.json';
    const filePath = join(dir, fileName);
    // 1 件ずつ送る。API は配列も受けるが、vercel api は、本文が配列だと JSON の文字列に直さずに送り、
    // API に「Invalid JSON」で断られる（2026-11-29 に、Vercel CLI 66.6.0 で、3 件を配列で送ってデモで起きた。何も書かれなかった。
    // 直すかどうかの判定が配列を外している:
    // https://github.com/vercel/vercel/blob/155eacfa16840e68ae54bc50ee72fc8e16733857/packages/cli/src/util/client.ts の isJSONObject）。
    // 途中の 1 件で止まっても、書けた物は次の実行で「入っている」と判断され、残りだけを書く
    for (const { want: w, update } of items) {
      let apiPath: string;
      let body: Record<string, unknown>;
      let method: 'POST' | 'PATCH';
      if (update) {
        // 書き換える。type と visibility は送らない。書き換える行はすでに Config（planEnvs の判断）で、種類を変えないため。
        // 書き換えの API の本文の項目に visibility は無い（type はある）ので、送っても効くとは限らない。
        // 本文は key・target・type・value など（https://vercel.com/docs/rest-api/projects/edit-an-environment-variable の PATCH /v9/projects/{idOrName}/env/{id}。
        // 2026-11-29 に、文書の OpenAPI で確かめた）。名前（key）は変えないので送らない。
        // 書き換えで種類が変わってしまっても、読み戻しの判断が止める（デモに書く物があるときは、デモが先に試験になるので、本番には書かない）
        const path = envEditPath(project, update.id);
        if (!path.ok) die(path.reason);
        apiPath = path.path;
        body = { value: w.value, target: w.target };
        method = 'PATCH';
      } else {
        // type と visibility の両方を送る。文書が API で Config を作るときに両方の指定を求めており
        // （https://vercel.com/docs/environment-variables/sensitive-environment-variables の
        // 「For readable Config values, set "type": "encrypted" (or "plain") and "visibility": "config".」）、
        // 省いたときにどちらになるかは書かれていない。Secret で入ると、後から Config に変えられない（同じ文書）。
        // 作成の API のリファレンスの本文の項目には visibility が載っていないが、Vercel CLI も同じ API に visibility を送っている
        // （https://github.com/vercel/vercel/blob/155eacfa16840e68ae54bc50ee72fc8e16733857/packages/cli/src/util/env/add-env-record.ts）。
        // 断られても、黙って無視されて Secret で入っても、デモに書いたときは、その書き込みか読み戻しで止まり、本番には書かない
        apiPath = `/v10/projects/${project}/env`;
        body = { key: w.key, value: w.value, type: 'encrypted', visibility: 'config', target: w.target };
        method = 'POST';
      }
      fileStep(() => writeFileSync(filePath, JSON.stringify(body), { mode: 0o600 }));
      const result = vercelJson(ctx, scope, apiPath, {
        failure: `Vercel への書き込みの呼び出しに失敗しました（${w.key}）。`,
        unreadable: `Vercel への書き込みの呼び出しは終わりましたが、返事を読めませんでした（${w.key}）。書き込めたかどうかは、この返事からは分かりません。`,
        extra: ['-X', method, '--input', fileName],
        cwd: dir,
      });
      const failures = update ? editFailures(result) : createFailures(result);
      if (failures.length > 0) die('Vercel への書き込みで、次の変数が失敗しました。', ...failures.map((f) => `  ${f}`));
      sent.push(w.key);
    }
  } finally {
    if (dir) {
      // Windows では、vercel が終わった直後の 1 秒ほど、フォルダを消せない（作業のフォルダにしたため。
      // 2026-11-29 に Windows で、--generate=curl の後に消すと EPERM になり、やり直すと消せた）。消せるまでやり直す。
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

// 書き込む前の一覧の記録。書き込みの後に読み戻せなかったときも、後から（通信などが戻ってから）、
// 書き込む前と今を比べられるようにする。メモリだけに持つと、スクリプトの終了で消え、
// 前からあった変数が変わったかを、確かめる手段が無くなるため。
// プロジェクトごとに 1 ファイル（名前は入れる先の役割）。読み戻しと前後の比べが通ったら消し、途中で止まったら残す。
// 値は含めない（buildRecord）。変数の ID とプロジェクトの ID は環境固有の識別子なので、フォルダは .gitignore で外してある
const recordPath = (ctx: Ctx, p: Pick<Destination, 'role'>) => join(ctx.deps.recordDir, `${p.role}.json`);

function saveRecord(ctx: Ctx, p: Checked): void {
  try {
    mkdirSync(ctx.deps.recordDir, { recursive: true });
    const path = recordPath(ctx, p);
    // 一度別名で書いてから名前を付ける。書きかけのファイルを残すと、次の実行で「読めない記録」として止まるため
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, buildRecord(p.id, p.label, p.before), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    die(`${p.label}の、書き込む前の記録を保存できませんでした${kindOf((e as { code?: unknown } | null)?.code)}。記録が無いと、書き込みの後に確かめられなかったときに比べられないので、何も書かずに止めます。`);
  }
}

// 成功したときの消し忘れは、次の実行が「変わっていない」と確かめて消すので、消せなくても止めない。パスは出さない
function deleteRecord(ctx: Ctx, p: Pick<Destination, 'role'>): void {
  try {
    rmSync(recordPath(ctx, p), { force: true });
  } catch {
    ctx.deps.error(`${basename(ctx.deps.recordDir)} フォルダの記録を消せませんでした。次に動かしたときに、変わっていないことを確かめて消します。`);
  }
}

// 記録を残して止まるときの、次にすること。記録のフォルダとファイルの名前を出す（読者が、手で消す物を見つけられるように）
function keepNote(ctx: Ctx, p: Pick<Resolved, 'role' | 'label'>): string {
  const folder = `${basename(ctx.deps.recordDir)} フォルダの ${p.role}.json`;
  return `記録は残してあります。${p.label}の変数を Vercel ダッシュボードの「Settings」→「Environment Variables」で確かめてから、${folder}を手で消すと、次から通常の流れに戻ります。`;
}

// 残っている記録があれば、判断の前に、今の一覧と比べる。
// 変わっていなければ消して先へ進む。変わっているか、記録を読めないときは、記録を残して止まる（黙って捨てない）
function checkRecord(ctx: Ctx, p: Resolved, list: readonly ExistingEnv[], ownKeys: readonly string[]): void {
  const path = recordPath(ctx, p);
  if (!existsSync(path)) return;
  const keep = keepNote(ctx, p);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    return die(`${p.label}の、書き込む前の記録を開けませんでした${kindOf((e as { code?: unknown } | null)?.code)}。`, keep);
  }
  const rec = parseRecord(text, p.id);
  if (!rec.ok) return die(`${p.label}: ${rec.reason}`, keep);
  const changed = diffUntouched(rec.envs, list, ownKeys);
  if (changed.length > 0) {
    return die(`${p.label}の前からあった変数が、前回の書き込みの前の記録から、変わっています：${changed.join(', ')}`, keep);
  }
  ctx.deps.log(`${p.label}: 前回の書き込みの前の記録と比べて、前からあった変数に変わりはありませんでした。記録を消します。`);
  deleteRecord(ctx, p);
}

// 先に書いたプロジェクトがあるときは、次のプロジェクトを、処理の直前に読み直して、最初の判断と同じかを確かめる。
// 最初の判断は、先のプロジェクトへの書き込みが終わる前に作った物で、時間がたつと古くなる。
// 特に、決めたとおりに入っていたプロジェクトは、その判断だけを根拠に書かずに済ませるので、
// 読み直さないと、そのあいだに変数が消えても、成功と表示してしまう。
// 違っていたら、このプロジェクトには何も書かずに止まる。読み直した一覧は、書き込みの前後の比べの「前」として使う。
// 比べるのは、判断（planEnvs）に加えて、入れる変数の行そのもの（ID・値・入れる先・更新時刻）。
// 判断だけだと、別の人が、本番の入れる変数を、目標と別の値に変えても、同じ「値が違います」の判断になり、そのまま上書きするため。値は比べるだけで、出さない
function recheck(ctx: Ctx, scope: string, p: Checked, written: readonly string[]): Checked {
  const fresh = attempt(() => readExisting(ctx, scope, p.id, p.wanted), '書く直前の読み直しの途中で、想定外のエラーが起きました');
  if (!fresh.ok) {
    // デモに書いた後に止まる所なので、デモは書いて確かめてあることも出す（読者が、どこまで進んだかを取り違えないため）
    return die(fresh.reason, `${p.label}の状態を、書く直前に読み直せませんでした。${p.label}には何も書いていません。`, `${written.join('・')}には、すでに書き込んで確かめてあります。`);
  }
  const plan = planEnvs(p.wanted, fresh.value);
  const planDiffers = plan.filter((d, i) => JSON.stringify(d) !== JSON.stringify(p.plan[i])).map((d) => d.key);
  const rowDiffers = diffOwnRows(p.before, fresh.value, p.wanted.map((w) => w.key));
  const differs = [...new Set([...planDiffers, ...rowDiffers])];
  if (differs.length > 0) {
    return die(
      `${p.label}の変数の状態が、最初に読んだときから変わっています（変わった変数: ${differs.join(', ')}）。${p.label}には何も書かずに止めました。`,
      `${written.join('・')}には、すでに書き込んで確かめてあります。`,
      '何が変わったかを Vercel ダッシュボードで確かめてから、手順 2 に戻って、いまの状態を見てください。',
    );
  }
  return { ...p, before: fresh.value };
}

// 1 つのプロジェクトに、書く → 読み戻して確かめる。確かめられなければ、die で止まる（戻れば、このプロジェクトは確かめ済み）。
// rest は、このプロジェクトの後に書くはずだったプロジェクト。書き込みをしたかを返す（次のプロジェクトを読み直すかの判断に使う）
function applyProject(ctx: Ctx, scope: string, p: Checked, rest: readonly string[]): boolean {
  const ownKeys = p.wanted.map((w) => w.key);
  const writeKeys = new Set(p.plan.filter((d) => d.action !== 'keep').map((d) => d.key));
  const items: WriteItem[] = p.wanted
    .filter((w) => writeKeys.has(w.key))
    .map((w) => {
      const d = p.plan.find((x) => x.key === w.key);
      // 止まる判断の変数があれば、main が、どのプロジェクトにも書く前に止めている。ここに来たら作りの誤り
      if (d?.action === 'stop') die(`${p.label}: 書き換えられない形の変数があるのに、書き込みに進みました。作りの誤りなので、何も書かずに止めます。`);
      if (d?.action !== 'update') return { want: w };
      // 書き換える相手は、書き込む前に読んだ一覧に、同じ名前で載っていた物だけ。判断が作った物でも、ここで改めて確かめる。
      // 別の名前の変数を書き換える道筋が、判断の誤りだけで開かないようにするため
      if (!p.before.some((e) => e.id === d.id && e.key === w.key)) die(`${p.label}: 書き換える相手が、入れる変数と同じ名前の変数ではありません。作りの誤りなので、何も書かずに止めます。`);
      return { want: w, update: { id: d.id } };
    });
  // 書かなければ、読み戻して比べる前後が無い。全部そのままであることは、書く直前の判断で確かめてある
  if (items.length === 0) {
    ctx.deps.log(`${p.label}は、どれも決めたとおりに入っていたので、書かずに済ませました（書いていないので、読み戻しもしていません）。`);
    return false;
  }
  // 最初の 1 件を送る前に、書き込む前の記録を残す（書けなければ、何も書かずに止まる）
  saveRecord(ctx, p);
  // 書き込みが途中で失敗しても、すぐには止めず、読み戻しと前後の比べを済ませてから止める。
  // 次の実行は、途中まで書いた後の状態を「前」として取り直すので、前からあった変数が変わったかは、ここと記録でしか確かめられないため。
  // 書き込みの中の想定外の例外も、同じ形で止める（書き込みが途中までだったことを、読み戻しと前後の比べの後で知らせるため）
  const sent: string[] = [];
  const wrote = attempt(() => post(ctx, scope, p.id, items, sent), '書き込みの途中で、想定外のエラーが起きました');
  const postProblem = wrote.ok ? [] : [wrote.reason];
  const wroteText = wrote.ok ? `${p.label}に書き込みました` : `${p.label}に、途中まで書き込みました`;
  const restLine = rest.length > 0 ? `${rest.join('・')}には書かずに止めました。` : undefined;
  const closing = restLine ?? (wrote.ok ? '読み戻しの確認に失敗しました。' : '書き込みの途中で止めました。');
  // 読み戻せなかったときの、次にすること。記録は、止まっても残してある
  const retry = `つながるようになってから、もう一度動かしてください。スクリプトが、書き込む前の記録（${basename(ctx.deps.recordDir)} フォルダ）と、今の状態を比べます。`;

  // 書いたつもりで入っていない・前からあった変数が変わった、を、書いた結果を読み戻して確かめる。
  // 読み戻しが失敗したときは、書き込みの成否によらず、書いたことと確かめられなかったことを並べて止める。
  // 想定外の例外も、同じ形で止める（「確かめられていません」が出ないと、読者はもう一度動かしてよいかを判断できない）
  const listed = attempt(() => readList(ctx, scope, p.id), '書き込みの後の読み戻しの途中で、想定外のエラーが起きました');
  if (!listed.ok) {
    return die(...postProblem, listed.reason, `${wroteText}が、読み戻せなかったので、入ったことも、前からあった変数が変わっていないかも、確かめられていません。`, retry, closing);
  }
  // 復号だけが失敗しても、前後の比べ（一覧だけで足りる）は済ませる
  const decrypted = attempt(() => decryptOwn(ctx, scope, p.id, listed.value, p.wanted), '書き込みの後の値の読み戻しの途中で、想定外のエラーが起きました');
  // 前後の比べは、復号した値を見ない（入れる変数の行は比べから外れる）ので、一覧だけで足りる
  const changed = diffUntouched(p.before, listed.value, ownKeys);
  const changedLine =
    changed.length > 0
      ? `${p.label}の前からあった変数が、書き込みの前後で変わっています：${changed.join(', ')}`
      : `${p.label}の前からあった変数は、読み戻して比べた限り、書き込みの前後で変わっていません。`;
  if (!decrypted.ok) {
    return die(...postProblem, decrypted.reason, `${wroteText}が、入れた変数の中身は確かめられていません。`, changedLine, retry, closing);
  }

  const decisions = planEnvs(p.wanted, decrypted.value);
  const problems: string[] = [...postProblem];
  // 書き込みが途中で失敗したときは、送っていない変数が、書く前のままなのは当然。
  // 成功の返事が来た変数は、決めたとおりに入っているはず。
  // 送ろうとしなかった変数（書き込みの前には決めたとおりに入っていた物）は、決めたとおりのままのはず。
  // 返事が来ていない変数は、書く前の判断のままのはず。違っていたなら、想定と違う
  // （送信に失敗した変数が、実際には別の形で入っていることもあるため）
  const notAsWritten = decisions.filter((d) => {
    if (!writeKeys.has(d.key) || d.action === 'keep') return false;
    if (sent.includes(d.key)) return true;
    return d.action !== p.plan.find((x) => x.key === d.key)?.action;
  });
  const ownChanged = decisions.filter((d) => !writeKeys.has(d.key) && d.action !== 'keep');
  if (notAsWritten.length > 0) problems.push(`${p.label}で、読み戻した結果が、入れたはずの状態と違います。`);
  if (ownChanged.length > 0) {
    problems.push(`${p.label}で、書き込みの前には決めたとおりに入っていた変数が、読み戻すと、決めたとおりでなくなっています：${ownChanged.map((d) => d.key).join(', ')}`);
  }
  if (!wrote.ok || notAsWritten.length > 0 || ownChanged.length > 0) reportAfterWrite(ctx, p, decisions, writeKeys, sent);
  // 変わっていたときは必ず出す。変わっていないことは、書き込みが失敗したときだけ出す（成功したときは、最後の行に含まれる）
  if (changed.length > 0 || !wrote.ok) problems.push(changedLine);
  // 前からあった変数が変わっていたときは、記録を残して止まる。手で消す物（フォルダとファイルの名前）を出す
  if (problems.length > 0) die(...problems, ...(changed.length > 0 ? [keepNote(ctx, p)] : []), closing);
  // 読み戻しと前後の比べが通ったので、記録は要らない
  deleteRecord(ctx, p);
  ctx.deps.log(`${p.label}に入れ、読み戻して確かめました。`);
  return true;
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
  const who = requireLogin(ctx, 'vercel', ['whoami'], 'Vercel CLI を入れてください（docs/SETUP.md の 9 章）。', 'vercel login');
  // Vercel のエラーに、利用者の名前が出ることがあるので伏せる。Claude Code 向けの案内の行（< で始まる）と空の行は、伏せる対象にしない
  ctx.secrets.push(...meaningfulLines(who.stdout));
  const account = requireLogin(ctx, 'gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], 'Google Cloud CLI を入れてください。', gcloudLogin);
  // ログインしていなくても、一覧が空のまま成功で返ることがある
  if (!account.stdout.trim()) die(`gcloud にログインしていません。'${gcloudLogin}' を実行してください。`);
  // gcloud の権限のエラーには、アカウントのメールが出ることがあるので伏せる
  ctx.secrets.push(...meaningfulLines(account.stdout));

  // 番号は手で写すと間違えるので、GCP から取る
  const projectNumber = gcloudValue(
    ctx,
    ['projects', 'describe', ids.gcpProjectId, '--format=value(projectNumber)'],
    'GCP のプロジェクトの番号を取得できませんでした。',
  );
  // 形を確かめてから伏せる対象に足す。確かめる前に足すと、想定外の短い文字列が返ったときに、
  // 止める文の一部まで *** に置き換わってしまう
  if (!/^[0-9]+$/.test(projectNumber)) die('GCP のプロジェクトの番号の形が想定と違います。');
  // 番号は、以降のエラーに出るリソースの完全な名前（projects/<番号>/...）に含まれうるので伏せる
  ctx.secrets.push(projectNumber);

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

  // 照合が通った名前から、プロジェクトの ID を引く。以降の読み書きは、名前でなく ID（とチームの ID）で指す。
  // 変数を 1 つも読まないうちに、全部のプロジェクトの持ち主を確かめる
  const resolved: Resolved[] = projects.map((p) => ({ ...p, id: resolveProject(ctx, ids.slug, ids.teamId, p) }));

  const checked: Checked[] = resolved.map((p) => {
    const list = readList(ctx, ids.teamId, p.id);
    // 前回、書き込みの後に確かめられなかった記録が残っていれば、判断の前に、今の一覧と比べる
    checkRecord(ctx, p, list, ownKeys);
    const before = decryptOwn(ctx, ids.teamId, p.id, list, p.wanted);
    return { ...p, before, plan: planEnvs(p.wanted, before) };
  });

  // 書き換えられない形の変数が 1 つでもあれば、どのプロジェクトにも何も書かずに止まる。
  // 一部のプロジェクトだけ書くと、デモは直って本番は直っていない、のような食い違いが残り、人が状態を把握しにくいため
  const stopped = checked.flatMap((p) => p.plan.filter((d) => d.action === 'stop').map((d) => `${p.label}の ${d.key}`));
  // 止まる行があるときは、どの行も書かないので、そう分かる言い方で出す（report）
  checked.forEach((p) => report(ctx, p, args.apply ? 'apply' : 'check', stopped.length > 0));
  if (!args.apply) {
    ctx.deps.log('確かめるだけで終わりました。書き込みはしていません。書き込むには --apply を付けて動かします。');
    if (stopped.length > 0) ctx.deps.log(`書き換えられない形の変数が ${stopped.length} 件あります。このままでは、--apply を付けても、何も書かずに止まります。`);
    return;
  }
  if (stopped.length > 0) {
    die(
      `書き換えられない形の変数が ${stopped.length} 件あります：${stopped.join('、')}`,
      'どのプロジェクトにも何も書かずに止めました。',
      'Vercel ダッシュボードの「Settings」→「Environment Variables」で、その変数を確かめ、決めた形でない行を直してから、もう一度動かしてください（スクリプトは変数を消しません）。',
    );
  }

  // プロジェクトごとに、書く → 読み戻す → 通ったら次へ。デモに書いて確かめられなければ、本番には書かない。
  // デモに書く物が無い回（デモが全部、決めたとおりに入っている）は、最初の書き込みが本番になり、本番の書き込みが、
  // デモの確かめを経ない。この回を止める作りにしないのは、止めると、デモが正しいままのとき、本番を直す手段が無くなるため（デモを壊してから直すことになる）。
  // 先に書いたプロジェクトがあるときは、次のプロジェクトを、処理の直前に読み直して確かめる（recheck）
  const written: string[] = [];
  checked.forEach((first, i) => {
    const p = written.length > 0 ? recheck(ctx, ids.teamId, first, written) : first;
    if (applyProject(ctx, ids.teamId, p, checked.slice(i + 1).map((q) => q.label))) written.push(p.label);
  });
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
