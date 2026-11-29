import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffUntouched, planEnvs, type Decision, type ExistingEnv, type WantedEnv } from './vercel-env-plan';

// Vercel のアプリが鍵なしで GCP の権限を借りる（WIF）ための 3 つの値を、2 つのプロジェクトに入れる。
// 入れる先を人の手で選ぶと、入れ忘れや取り違えが起きる（#77）ので、先をここで決めて機械的に入れる。
// 使い方は docs/SETUP.md の 9 章。--check を付けると、読み取りと判断だけを行い、書き込まない。

// プールとプロバイダの ID は Terraform（infra/terraform/vercel_wif.tf）が決める。
// 実物とずれたまま入れないよう、書き込みの前に gcloud で存在を確かめる
const POOL_ID = 'vercel';
const PROVIDER_ID = 'vercel';

const REQUIRED_VARS = ['GCP_PROJECT_ID', 'VERCEL_TEAM_SLUG', 'VERCEL_PROD_PROJECT', 'VERCEL_DEMO_PROJECT'] as const;

// 外のコマンドの引数に載るので、想定外の文字（オプションに見える先頭の -、シェルの特殊文字）を通さない。
// Windows では .cmd を呼ぶためにシェル経由で起動する。引数を文字列に連結するため、通る形をここで限る
const NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GCP_PROJECT_ID_SHAPE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_ARG = /^[A-Za-z0-9._\-/:=?&@+()\\ ]+$/;

type Project = { label: string; name: string; wantedTargets: readonly string[] };

function die(...lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(1);
}

// 識別子は、プロジェクト名やチームの slug のように画面に残したくない物なので、外のコマンドのエラーに混ざっても伏せる
let secretsToHide: string[] = [];
function redact(text: string): string {
  return secretsToHide.reduce((t, s) => (s ? t.split(s).join('***') : t), text);
}

function quote(arg: string): string {
  if (!SAFE_ARG.test(arg)) die(`外のコマンドに渡せない文字が引数に含まれています（${redact(arg.slice(0, 20))}）。`);
  return `"${arg}"`;
}

type Run = { ok: boolean; stdout: string; stderr: string };

// 値は引数に載せない（本文はファイルで渡す）。Windows では .cmd を呼ぶためシェル経由にする
function run(cmd: string, args: string[], opts: { input?: string } = {}): Run {
  const result =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args.map(quote)].join(' '), { shell: true, encoding: 'utf8', input: opts.input })
      : spawnSync(cmd, args, { encoding: 'utf8', input: opts.input });
  return {
    ok: result.status === 0 && !result.error,
    stdout: (result.stdout ?? '').replace(/\r/g, ''),
    stderr: result.stderr ?? '',
  };
}

function requireTool(cmd: string, hint: string) {
  const r = run(cmd, ['--version']);
  if (!r.ok) die(`${cmd} を実行できませんでした。${hint}`);
}

function loadIdentifiers() {
  const missing = REQUIRED_VARS.filter((n) => !process.env[n]);
  if (missing.length > 0) {
    die('次の環境変数が見つかりません（環境にも .env.local にもありません）。', ...missing.map((n) => `  ${n}`));
  }
  const get = (n: (typeof REQUIRED_VARS)[number]) => process.env[n] as string;
  const bad: string[] = [];
  if (!GCP_PROJECT_ID_SHAPE.test(get('GCP_PROJECT_ID'))) bad.push('GCP_PROJECT_ID');
  for (const n of ['VERCEL_TEAM_SLUG', 'VERCEL_PROD_PROJECT', 'VERCEL_DEMO_PROJECT'] as const) {
    if (!NAME_SHAPE.test(get(n))) bad.push(n);
  }
  if (bad.length > 0) {
    die('次の環境変数が、識別子の形ではありません（プレースホルダが残っていないか確かめてください）。', ...bad.map((n) => `  ${n}`));
  }
  return {
    gcpProjectId: get('GCP_PROJECT_ID'),
    slug: get('VERCEL_TEAM_SLUG'),
    prod: get('VERCEL_PROD_PROJECT'),
    demo: get('VERCEL_DEMO_PROJECT'),
  };
}

function gcloudValue(args: string[], failure: string): string {
  const r = run('gcloud', args);
  if (!r.ok) die(failure, redact(r.stderr.trim().split('\n')[0] ?? ''));
  return r.stdout.trim();
}

function vercelJson(slug: string, path: string, extra: string[] = []): unknown {
  const r = run('vercel', ['api', path, '--scope', slug, ...extra]);
  if (!r.ok) die('Vercel の API の呼び出しに失敗しました。', redact(r.stderr.trim().split('\n')[0] ?? ''));
  try {
    return JSON.parse(r.stdout);
  } catch {
    return die('Vercel の API の返事を読めませんでした。');
  }
}

type RawEnv = Omit<ExistingEnv, 'value'>;

function listEnvs(slug: string, project: string): RawEnv[] {
  const body = vercelJson(slug, `/v10/projects/${project}/env`) as { envs?: RawEnv[]; hiddenProductionEnvCount?: number };
  if (!Array.isArray(body.envs)) die('Vercel の変数の一覧の形が想定と違います。');
  // 見えない変数があると、同じ名前が既にあるかを確かめきれない
  if (body.hiddenProductionEnvCount) die('この権限では読めない Production の変数があります。確かめきれないので止めます。');
  return body.envs;
}

// 一覧の value は、Config でも暗号文のまま。同じ名前の変数だけ、1 件ずつ復号して読む。
// 全件を復号しないのは、今回の判断に要らない Secret 以外の値まで読み出さないため
function readExisting(slug: string, project: string, ownKeys: readonly string[]): ExistingEnv[] {
  return listEnvs(slug, project).map((e): ExistingEnv => {
    // 一覧の value は暗号文で判断に使えないので、写さない
    const rest: ExistingEnv = {
      id: e.id,
      key: e.key,
      type: e.type,
      visibility: e.visibility,
      target: e.target,
      gitBranch: e.gitBranch,
      customEnvironmentIds: e.customEnvironmentIds,
      updatedAt: e.updatedAt,
    };
    if (!ownKeys.includes(e.key) || e.type !== 'encrypted') return rest;
    const one = vercelJson(slug, `/v1/projects/${project}/env/${e.id}`) as { value?: unknown };
    return { ...rest, value: typeof one.value === 'string' ? one.value : undefined };
  });
}

function describeTargets(targets: readonly string[]): string {
  const names: Record<string, string> = { production: 'Production', preview: 'Preview（全ブランチ）', development: 'Development' };
  return targets.map((t) => names[t] ?? t).join('・');
}

function report(project: Project, decisions: Decision[]) {
  for (const d of decisions) {
    const where = `${project.label}の ${describeTargets(project.wantedTargets)}`;
    if (d.action === 'create') console.log(`[作る]     ${d.key}  → ${where}`);
    else if (d.action === 'keep') console.log(`[そのまま] ${d.key}  → ${where}`);
    else console.log(`[食い違い] ${d.key}  → ${where}：${d.reason}`);
  }
}

function post(slug: string, project: string, wanted: WantedEnv[]) {
  // 値を引数やログに残さないため、本文は自分だけが読める一時フォルダのファイルで渡し、終わったら必ず消す。
  // upsert は付けない。付けると、同じ物が既にあるとき失敗せずに上書きされてしまう
  const dir = mkdtempSync(join(tmpdir(), 'vercel-env-'));
  try {
    const file = join(dir, 'body.json');
    writeFileSync(file, JSON.stringify(wanted.map((w) => ({ key: w.key, value: w.value, type: 'encrypted', target: w.target }))), {
      mode: 0o600,
    });
    const body = vercelJson(slug, `/v10/projects/${project}/env`, ['-X', 'POST', '--input', file]) as { error?: unknown };
    if (body && typeof body === 'object' && 'error' in body) die('Vercel への書き込みが、エラーで返されました。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const ids = loadIdentifiers();
  secretsToHide = [ids.gcpProjectId, ids.slug, ids.prod, ids.demo];

  requireTool('vercel', 'Vercel CLI を入れてください（docs/SETUP.md の 9 章）。');
  requireTool('gcloud', 'Google Cloud CLI を入れてください。');
  if (!run('vercel', ['whoami']).ok) die("Vercel にログインしていません。'vercel login' を実行してください。");
  const account = run('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)']);
  if (!account.ok || !account.stdout.trim()) die("gcloud にログインしていません。'gcloud auth login' を実行してください。");

  // 番号は手で写すと間違えるので、GCP から取る
  const projectNumber = gcloudValue(
    ['projects', 'describe', ids.gcpProjectId, '--format=value(projectNumber)'],
    'GCP のプロジェクトの番号を取得できませんでした。',
  );
  if (!/^[0-9]+$/.test(projectNumber)) die('GCP のプロジェクトの番号の形が想定と違います。');

  const poolState = gcloudValue(
    ['iam', 'workload-identity-pools', 'describe', POOL_ID, '--location=global', `--project=${ids.gcpProjectId}`, '--format=value(state)'],
    'GCP に、入れようとしているプールがありません。Terraform の apply が済んでいるか確かめてください。',
  );
  const providerState = gcloudValue(
    ['iam', 'workload-identity-pools', 'providers', 'describe', PROVIDER_ID, `--workload-identity-pool=${POOL_ID}`, '--location=global', `--project=${ids.gcpProjectId}`, '--format=value(state)'],
    'GCP に、入れようとしているプロバイダがありません。Terraform の apply が済んでいるか確かめてください。',
  );
  // 削除の予約中のプールを指す値を入れても、アプリは借りられない
  if (poolState !== 'ACTIVE' || providerState !== 'ACTIVE') die('GCP のプールかプロバイダが、有効な状態ではありません。');

  const values: [string, string][] = [
    ['GCP_PROJECT_NUMBER', projectNumber],
    ['GCP_WORKLOAD_IDENTITY_POOL_ID', POOL_ID],
    ['GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID', PROVIDER_ID],
  ];
  const ownKeys = values.map(([k]) => k);
  // 本番プロジェクトの Preview には入れない（Issue #87 の要件定義で決めた入れる先）
  const projects: Project[] = [
    { label: '本番', name: ids.prod, wantedTargets: ['production'] },
    { label: 'デモ', name: ids.demo, wantedTargets: ['production', 'preview'] },
  ];
  const wantedOf = (p: Project): WantedEnv[] => values.map(([key, value]) => ({ key, value, target: p.wantedTargets }));

  const before = projects.map((p) => readExisting(ids.slug, p.name, ownKeys));
  const plans = projects.map((p, i) => planEnvs(wantedOf(p), before[i]));
  projects.forEach((p, i) => report(p, plans[i]));

  // 片方だけ入った状態を作らないため、どこか 1 つでも食い違いがあれば、どちらにも書かずに止まる
  if (plans.some((pl) => pl.some((d) => d.action === 'conflict'))) {
    die('食い違いがあるため、何も書かずに止めました。Vercel の画面で、その変数を確かめてください（このスクリプトは直しません）。');
  }
  if (checkOnly) {
    console.log('--check のため、書き込みはしていません。');
    return;
  }

  projects.forEach((p, i) => {
    const toCreate = wantedOf(p).filter((w) => plans[i].some((d) => d.key === w.key && d.action === 'create'));
    if (toCreate.length > 0) post(ids.slug, p.name, toCreate);
  });

  // 書いたつもりで入っていない・前からあった変数が変わった、を、書いた結果を読み戻して確かめる
  let failed = false;
  projects.forEach((p, i) => {
    const after = readExisting(ids.slug, p.name, ownKeys);
    const decisions = planEnvs(wantedOf(p), after);
    if (decisions.some((d) => d.action !== 'keep')) {
      failed = true;
      console.error('読み戻した結果が、入れたはずの状態と違います。');
      report(p, decisions);
    }
    const changed = diffUntouched(before[i], after, ownKeys);
    if (changed.length > 0) {
      failed = true;
      console.error(`${p.label}の前からあった変数が、書き込みの前後で変わっています：${changed.join(', ')}`);
    }
  });
  if (failed) die('読み戻しの確認に失敗しました。');
  console.log('読み戻して確かめました。3 つの変数が、3 か所に Config で入っています。');
}

main();
