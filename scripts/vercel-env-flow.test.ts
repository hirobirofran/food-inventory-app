// OS のパス（ユーザー名を含む）が入ったエラーの本文。バックスラッシュは \\ と書く（1 つだと、\f や \v などの制御文字に化け、ユーザー名が本文から消える）。
// 本文に、ユーザー名が本当に入っていることは、下のテストで確かめる
const FAKE_RM_ERROR = vi.hoisted(() => "EPERM: operation not permitted, rmdir 'C:\\Users\\fake-os-user\\AppData\\Local\\Temp\\vercel-env-x'");

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execute, type Run } from './vercel-env-flow';

// 本文のファイルを書く所が失敗したときの動きを確かめるため、writeFileSync を、指定した回で失敗させられる物に差し替える。
// 本物のファイル操作の失敗（ディスクの空き、他のプロセスによるロック）は、テストでは起こせないため
// 数えるのは、Vercel に送る本文（body.json）の書き込みだけ。書き込む前の記録のファイルは数えない
// （数えると、記録を足したことで、何件目で失敗させるかの指定がずれるため）。
// 一時フォルダ（vercel-env- で始まる）を消せない場合と、記録のファイルを書けない場合は、別の旗で起こす
const fsFault = vi.hoisted(() => ({ failAt: -1, count: 0, rmFails: false, recordWriteFails: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (fsFault.rmFails && String(args[0]).includes('vercel-env-')) {
        // 本物は片付けてから、消せなかったことにする（テストが一時フォルダを残さないため）
        actual.rmSync(...args);
        throw Object.assign(new Error(FAKE_RM_ERROR), { code: 'EPERM' });
      }
      return actual.rmSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFault.recordWriteFails && String(args[0]).endsWith('.json.tmp')) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      if (String(args[0]).endsWith('body.json') && fsFault.failAt === fsFault.count++) {
        // 実際の Node のエラーと同じく、本文に、ユーザー名を含むパスが入る
        throw Object.assign(new Error("EPERM: operation not permitted, open 'C:\\Users\\fake-os-user\\AppData\\Local\\Temp\\vercel-env-x\\body.json'"), { code: 'EPERM' });
      }
      return actual.writeFileSync(...args);
    },
  };
});
beforeEach(() => {
  fsFault.failAt = -1;
  fsFault.count = 0;
  fsFault.rmFails = false;
  fsFault.recordWriteFails = false;
});
// 書き込む前の記録を置くフォルダ。テストごとに別の一時フォルダにし、本物のリポジトリのフォルダには置かない
const recordDirs: string[] = [];
afterAll(() => {
  for (const d of recordDirs) rmSync(d, { recursive: true, force: true });
});

// 外のコマンド（vercel と gcloud）を、状態を持つ作り物に差し替えて、流れの全体を動かす。
// 本物の Vercel には、入れる変数がもう入っていて、書き込みの道筋を本物で動かせないため。
// 値は、ひと目で作り物と分かる物にする（実在の識別子を書かない）
const IDS = {
  GCP_PROJECT_ID: 'fake-gcp-project',
  APP_SA_EMAIL: 'fake-app-sa@fake-gcp-project.iam.gserviceaccount.com',
  VERCEL_TEAM_SLUG: 'fake-team',
  VERCEL_TEAM_ID: 'fake-team-id',
  VERCEL_PROD_PROJECT: 'fake-prod-app',
  VERCEL_DEMO_PROJECT: 'fake-demo-app',
};
const PROJECT_NUMBER = '000111222333';
const KEYS = ['GCP_PROJECT_NUMBER', 'GCP_WORKLOAD_IDENTITY_POOL_ID', 'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID'];
const VALUES: Record<string, string> = {
  GCP_PROJECT_NUMBER: PROJECT_NUMBER,
  GCP_WORKLOAD_IDENTITY_POOL_ID: 'vercel',
  GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID: 'vercel',
};

type Stored = { id: string; key: string; value: string; type: string; visibility: string; target: string[]; updatedAt: number };
// body があるのは書き込み（作る POST か、書き換える PATCH）。key は、書き込んだ変数の名前（PATCH は、状態から引く）
type Call = { cmd: string; args: string[]; body?: Record<string, unknown>; method?: string; key?: string; recordExisted?: boolean };
// unexpected は、外のコマンドの呼び出しが例外を投げる（ファイル操作でも Stop でもない想定外の例外）場合
// not-json は、コマンドは成功したが、返事が JSON でない場合。null-reply は、返事が JSON の null の場合
type PostFailure = 'exit' | 'error-body' | 'failed-list' | 'unexpected' | 'not-json' | 'null-reply';
// プロジェクトの ID は、名前の前に prj_ を付けた物にする。名前と ID を、呼び出しの中で取り違えると、作り物が知らない呼び出しで落ちる
const idOf = (name: string) => `prj_${name}`;
const nameOf = (id: string) => id.replace(/^prj_/, '');

type Options = {
  // プロジェクト名 → 入っている変数。省くと、前からある無関係な変数だけ
  projects?: Record<string, Stored[]>;
  // N 件目（0 始まり、全プロジェクト通しの書き込みの番号。作る POST も書き換える PATCH も数える）の書き込みを失敗させる
  failPostAt?: { index: number; mode: PostFailure };
  // 書き込みのたびに、前からあった変数を変える（API の挙動が想定と違う場合）
  touchOtherOnPost?: boolean;
  // 1 件でも書き込んだ後（失敗した書き込みを含む）の、一覧の読み取り、または値の復号を、失敗させる（書き込みは成功していてよい）
  failReadAfterWrite?: 'list' | 'decrypt';
  // 値の復号の API が返す本文（JSON の文字列）。省くと、入っている値を返す
  decryptReply?: string;
  // 書き込みで入る変数の visibility。省くと、送ったとおり。secret を指定すると、読み戻した種類が違う
  storedVisibility?: string;
  // 書き込み（作る POST も書き換える PATCH も）の返事は成功だが、読み戻すと、作られていない・書き換わっていない変数の名前
  dropStored?: string[];
  // vercel whoami の失敗の標準エラー。指定すると、ログインの確認が失敗する
  whoamiFails?: string;
  // true にすると、vercel whoami が、期限を超えて止められる
  whoamiTimesOut?: boolean;
  // true にすると、vercel whoami が、書き込みの前の、どの Stop にも包まれていない所で、想定外の例外を投げる
  throwOnWhoami?: boolean;
  // true にすると、--version も失敗する（コマンドが入っていない）
  versionFails?: boolean;
  // gcloud auth list の標準出力。省くと、アカウントが 1 つ
  accountList?: string;
  // gcloud の、プールの describe の失敗の標準エラー。指定すると、失敗する
  poolFails?: string;
  // gcloud の、アプリの SA の許可の一覧の失敗の標準エラー。指定すると、失敗する（failPolicyRead より優先）
  policyFails?: string;
  // gcloud のプールとプロバイダの describe の返事（JSON の文字列）。省くと、有効
  poolReply?: string;
  providerReply?: string;
  // アプリの SA の許可の一覧。省くと、実際の入れる先と同じ相手だけが入った一覧
  policy?: unknown;
  failPolicyRead?: boolean;
  // 書き込む前の記録を置くフォルダ。省くと、新しい一時フォルダ。前の実行の記録を残したまま動かすときに渡す
  recordDir?: string;
  // プロジェクト名 → 持ち主のチームの ID。省くと、VERCEL_TEAM_ID と同じ
  owners?: Record<string, string>;
  // 書き込みの呼び出し（失敗を含む）の直後に、作り物の状態を書き換える。N 件目（0 始まり）を渡す。
  // 書き込みのあいだに、別の人が変数を変えた場合を作るため
  afterPost?: (state: Record<string, Stored[]>, index: number) => void;
  // 1 件でも書き込んだ後の、このプロジェクトの変数の一覧の読み取りだけを失敗させる（ほかのプロジェクトの読み取りは通す）。
  // 先に書いたプロジェクトの読み戻しは通り、次のプロジェクトの、書く直前の読み直しだけが失敗する場合を作るため
  failListOf?: string;
  // 1 件でも書き込んだ後の、一覧の読み取り、または値の復号で、コマンドが失敗でなく例外を投げる（想定外の例外）
  throwReadAfterWrite?: 'list' | 'decrypt';
  // vercel whoami の標準出力。省くと、利用者の名前が 1 行
  whoamiOut?: string;
  // gcloud が返すプロジェクトの番号。省くと、数字だけの作り物
  projectNumberReply?: string;
  // 名前からプロジェクトを引く呼び出しの返事（JSON の文字列）。省くと、ID と持ち主のチームの ID を返す
  lookupReply?: string;
  // N 件目（0 始まり、全プロジェクト通し）の書き込みの呼び出しが、期限を超えて止められた（timedOut）ことにする。反映はされていない
  timeoutPostAt?: number;
  // 名前のプロジェクトの変数の一覧の、N 回目（1 始まり）の読み取りの直前に、作り物の状態を書き換える。
  // 最初の読み取りの後、書き込みの前に、別の人が変えた場合を作るため（書き込みが無い回でも使える）
  beforeList?: { name: string; nth: number; change: (state: Record<string, Stored[]>) => void };
  // 名前のプロジェクトの変数の一覧の読み取りが、期限を超えて止められたことにする。afterWrite が true なら、1 件でも書き込んだ後だけ
  timeoutListOf?: { name: string; afterWrite?: boolean };
  // 名前のプロジェクトの変数の一覧の、N 回目（1 始まり）の読み取りだけを失敗させる
  failListNth?: { name: string; nth: number };
};

// 実物の許可の一覧と同じ形（Terraform が作る相手）。名前は作り物
const member = (name: string, env: string) =>
  `principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/vercel/subject/owner:${IDS.VERCEL_TEAM_SLUG}:project:${name}:environment:${env}`;
const policyOf = (prodName: string, demoName: string) => ({
  bindings: [
    { role: 'roles/iam.serviceAccountAdmin', members: ['serviceAccount:fake-admin@example.invalid'] },
    { role: 'roles/iam.workloadIdentityUser', members: [member(prodName, 'production'), member(demoName, 'production'), member(demoName, 'preview')] },
  ],
});

const other = (n: number): Stored => ({ id: `id-other-${n}`, key: `FAKE_OTHER_${n}`, value: 'x', type: 'encrypted', visibility: 'config', target: ['production'], updatedAt: 1 });
const own = (key: string, target: string[]): Stored => ({ id: `id-${key}-${target.join('')}`, key, value: VALUES[key], type: 'encrypted', visibility: 'config', target, updatedAt: 2 });
const withOwn = (target: string[]): Stored[] => [other(1), ...KEYS.map((k) => own(k, target))];

function harness(options: Options = {}, argv: string[] = [], envOver: Record<string, string | undefined> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const state: Record<string, Stored[]> = {};
  const recordDir = options.recordDir ?? mkdtempSync(join(tmpdir(), 'fake-rec-'));
  if (!options.recordDir) recordDirs.push(recordDir);
  const initial = options.projects ?? { [IDS.VERCEL_DEMO_PROJECT]: [other(1)], [IDS.VERCEL_PROD_PROJECT]: [other(1)] };
  for (const [name, list] of Object.entries(initial)) state[name] = list.map((e) => ({ ...e, target: [...e.target] }));
  // 書き込み（POST と PATCH）の通し番号
  let posts = 0;
  const listReads: Record<string, number> = {};
  const ok = (stdout = ''): Run => ({ ok: true, stdout, stderr: '' });
  const ng = (stderr = 'Error: fake failure'): Run => ({ ok: false, stdout: '', stderr });

  const run = (cmd: string, args: string[], opts: { cwd?: string } = {}): Run => {
    const call: Call = { cmd, args };
    calls.push(call);
    if (args[0] === '--version') return options.versionFails ? ng('Error: fake not found') : ok('fake 1.0\n');
    if (cmd === 'vercel' && args[0] === 'whoami' && options.throwOnWhoami) throw new TypeError('fake unexpected: C:\\Users\\fake-os-user\\x');
    if (cmd === 'vercel' && args[0] === 'whoami' && options.whoamiTimesOut) return { ok: false, stdout: '', stderr: '', timedOut: true };
    if (cmd === 'vercel' && args[0] === 'whoami') return options.whoamiFails ? ng(options.whoamiFails) : ok(options.whoamiOut ?? 'fake-user\n');
    if (cmd === 'vercel' && args[0] === 'api') {
      const path = args[1];
      const scope = args[args.indexOf('--scope') + 1];
      // 名前からプロジェクトを引く。ID を知る前なので、名前と、チームの slug で指す
      const lookup = /^\/v9\/projects\/([^/]+)$/.exec(path);
      if (lookup) {
        if (scope !== IDS.VERCEL_TEAM_SLUG) throw new Error('作り物が知らない呼び出し: プロジェクトを引くときは、チームの slug で指す');
        if (options.lookupReply !== undefined) return ok(options.lookupReply);
        if (!(lookup[1] in state)) return ng('Error: fake project not found');
        return ok(JSON.stringify({ id: idOf(lookup[1]), name: lookup[1], accountId: options.owners?.[lookup[1]] ?? IDS.VERCEL_TEAM_ID }));
      }
      // 変数の読み書きは、プロジェクトの ID と、チームの ID だけで指す。名前や slug で来たら、作り物が知らない呼び出しにする
      const m = /^\/v10\/projects\/(prj_[^/]+)\/env$/.exec(path);
      const post = args.includes('-X');
      // 書き込みの形は、「POST で /v10/.../env」と「PATCH で /v9/.../env/<id>」の 2 つだけ。
      // それ以外の -X 付きの呼び出し（DELETE や、復号の読み取りへの書き込みなど）が、成功で返って見過ごされないよう、作り物が知らない呼び出しにする。
      // 消す呼び出しは、このスクリプトに無いので、DELETE は受け付けない
      const edit = /^\/v9\/projects\/(prj_[^/]+)\/env\/([^/]+)$/.exec(path);
      if (post) {
        const method = args[args.indexOf('-X') + 1];
        const shaped = (method === 'POST' && m !== null) || (method === 'PATCH' && edit !== null);
        if (!shaped) throw new Error('作り物が知らない呼び出し: 書き込みは、変数を作る POST と、変数を書き換える PATCH の 2 つだけ');
        if (args.includes('--dangerously-skip-permissions')) throw new Error('作り物が知らない呼び出し: 確認の質問を飛ばす指定は、消すときだけの物');
      }
      if ((m || edit || /^\/v1\/projects\/prj_/.test(path)) && scope !== IDS.VERCEL_TEAM_ID) throw new Error('作り物が知らない呼び出し: 変数の読み書きは、チームの ID で指す');
      if (post) {
        const target = (m ?? edit) as RegExpExecArray;
        // 本文は、呼び出しの時点で、作業のフォルダから読む（呼び出しの後には消える）
        const body = JSON.parse(readFileSync(join(opts.cwd as string, args[args.indexOf('--input') + 1]), 'utf8'));
        call.body = body;
        call.method = args[args.indexOf('-X') + 1];
        const list = state[nameOf(target[1])];
        const row = edit ? list.find((e) => e.id === edit[2]) : undefined;
        call.key = edit ? row?.key : (body.key as string);
        const index = posts++;
        const result = ((): Run => {
          if (options.timeoutPostAt === index) return { ok: false, stdout: '', stderr: '', timedOut: true };
          if (options.failPostAt?.index === index) {
            if (options.failPostAt.mode === 'exit') return ng('Error: fake post failure');
            if (options.failPostAt.mode === 'error-body') return ok(JSON.stringify({ error: { code: 'fake' } }));
            if (options.failPostAt.mode === 'unexpected') throw new TypeError('fake unexpected');
            if (options.failPostAt.mode === 'not-json') return ok('<html>fake gateway page</html>');
            if (options.failPostAt.mode === 'null-reply') return ok('null');
            return ok(JSON.stringify({ failed: [{ error: { key: call.key, code: 'fake_code', value: 'x' } }] }));
          }
          if (edit) {
            // 書き換える。作り物の PATCH は、文書の本文の項目（value・target）を、行に反映する。行が無ければ、本物と同じく 404 にする
            if (!row) return ng('Error: fake 404 (variable not found)');
            if (!options.dropStored?.includes(row.key)) {
              if (typeof body.value === 'string') row.value = body.value;
              if (Array.isArray(body.target)) row.target = body.target as string[];
              row.updatedAt = 3;
            }
            if (options.touchOtherOnPost) list[0].updatedAt += 1;
            return ok(JSON.stringify({ id: row.id, key: row.key, type: row.type }));
          }
          if (options.dropStored?.includes(body.key as string)) return ok(JSON.stringify({ created: {}, failed: [] }));
          const visibility = options.storedVisibility ?? (body.visibility as string);
          list.push({ id: `id-new-${index}`, key: body.key as string, value: body.value as string, type: body.type as string, visibility, target: body.target as string[], updatedAt: 3 });
          if (options.touchOtherOnPost) list[0].updatedAt += 1;
          return ok(JSON.stringify({ created: {}, failed: [] }));
        })();
        // 本文を送る時点で、書き込む前の記録が既にあるかを残す
        call.recordExisted = existsSync(join(recordDir, `${nameOf(target[1]) === IDS.VERCEL_PROD_PROJECT ? 'prod' : 'demo'}.json`));
        options.afterPost?.(state, index);
        return result;
      }
      if (m) {
        if (posts > 0 && options.throwReadAfterWrite === 'list') throw new TypeError('fake unexpected');
        if (posts > 0 && options.failReadAfterWrite === 'list') return ng('Error: fake read failure');
        if (posts > 0 && options.failListOf === nameOf(m[1])) return ng('Error: fake read failure');
        const name = nameOf(m[1]);
        if (options.timeoutListOf?.name === name && (!options.timeoutListOf.afterWrite || posts > 0)) return { ok: false, stdout: '', stderr: '', timedOut: true };
        if (options.failListNth?.name === name && options.failListNth.nth === (listReads[name] ?? 0) + 1) {
          listReads[name] = (listReads[name] ?? 0) + 1;
          return ng('Error: fake read failure');
        }
        listReads[name] = (listReads[name] ?? 0) + 1;
        if (options.beforeList?.name === name && options.beforeList.nth === listReads[name]) options.beforeList.change(state);
        return ok(JSON.stringify({ envs: state[name].map((e) => ({ ...e, value: 'ciphertext' })) }));
      }
      const d =/^\/v1\/projects\/(prj_[^/]+)\/env\/([^/]+)$/.exec(path);
      if (d) {
        if (posts > 0 && options.throwReadAfterWrite === 'decrypt') throw new TypeError('fake unexpected');
        if (posts > 0 && options.failReadAfterWrite === 'decrypt') return ng('Error: fake decrypt failure');
        if (options.decryptReply !== undefined) return ok(options.decryptReply);
        return ok(JSON.stringify({ decrypted: true, value: state[nameOf(d[1])].find((e) => e.id === d[2])?.value }));
      }
    }
    if (cmd === 'gcloud' && args[0] === 'auth') return ok(options.accountList ?? 'fake@example.invalid\n');
    if (cmd === 'gcloud' && args[0] === 'projects') return ok(`${options.projectNumberReply ?? PROJECT_NUMBER}\n`);
    if (cmd === 'gcloud' && args[1] === 'service-accounts') {
      if (options.policyFails) return ng(options.policyFails);
      if (options.failPolicyRead) return ng('Error: fake policy failure');
      return ok(JSON.stringify(options.policy ?? policyOf(IDS.VERCEL_PROD_PROJECT, IDS.VERCEL_DEMO_PROJECT)));
    }
    if (cmd === 'gcloud' && args[0] === 'iam') {
      if (options.poolFails && !args.includes('providers')) return ng(options.poolFails);
      const reply = args.includes('providers') ? options.providerReply : options.poolReply;
      return ok(reply ?? JSON.stringify({ name: 'projects/fake/locations/global/workloadIdentityPools/fake', state: 'ACTIVE' }));
    }
    throw new Error(`作り物が知らない呼び出し: ${cmd} ${args[0]}`);
  };

  const exitCode = execute({ recordDir, run, env: { ...IDS, ...envOver }, argv, log: (l) => out.push(l), error: (l) => err.push(l) });
  // posted は、書き込み全部（作る POST と、書き換える PATCH）。「書き込みが 0 回」を確かめるテストが、どちらも数えるように、まとめてある
  const posted = calls.filter((c) => c.body);
  const created = posted.filter((c) => c.method === 'POST');
  const patched = posted.filter((c) => c.method === 'PATCH');
  // どのテストでも、-X 付きの呼び出し（書き込み）の数が、作った数と書き換えた数の和と一致する。
  // 作り物が数えない書き込みが紛れても、テストが通り続けないようにするため
  expect(calls.filter((c) => c.args.includes('-X'))).toHaveLength(created.length + patched.length);
  return { exitCode, calls, posted, created, patched, out, err, state, recordDir };
}

const vercelApi = (calls: Call[]) => calls.filter((c) => c.cmd === 'vercel' && c.args[0] === 'api');
const projectOf = (c: Call) => nameOf(c.args[1].split('/')[3]);
const postsTo = (r: { posted: Call[] }, name: string) => r.posted.filter((c) => projectOf(c) === name);
// 呼び出しを、順番が読める短い文字列にする。変数 1 件ごとの値の復号は、順番の確かめに要らないので除く
const sequence = (calls: Call[]) =>
  calls
    .filter((c) => c.cmd === 'vercel' && c.args[0] === 'api' && (c.args[1].startsWith('/v10/') || c.args[1].startsWith('/v9/projects/prj_')))
    .map((c) => (c.body ? `${c.method} ${projectOf(c)} ${c.key}` : `GET list ${projectOf(c)}`));

const demo = IDS.VERCEL_DEMO_PROJECT;
const prod = IDS.VERCEL_PROD_PROJECT;
const settled = { [demo]: withOwn(['production', 'preview']), [prod]: withOwn(['production']) };

describe('流れ: 成功', () => {
  it('3 つが無い状態から --apply: デモに 3 件を 1 件ずつ送り、読み戻し、本番に 3 件を送り、読み戻して成功で終わる', () => {
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.err).toEqual([]);
    expect(sequence(r.calls)).toEqual([
      `GET list ${demo}`,
      `GET list ${prod}`,
      ...KEYS.map((k) => `POST ${demo} ${k}`),
      `GET list ${demo}`,
      // 先にデモへ書いたので、本番は、処理の直前に読み直す
      `GET list ${prod}`,
      ...KEYS.map((k) => `POST ${prod} ${k}`),
      `GET list ${prod}`,
    ]);
    expect(r.posted.map((c) => c.body)).toEqual([
      ...KEYS.map((k) => ({ key: k, value: VALUES[k], type: 'encrypted', visibility: 'config', target: ['production', 'preview'] })),
      ...KEYS.map((k) => ({ key: k, value: VALUES[k], type: 'encrypted', visibility: 'config', target: ['production'] })),
    ]);
    // 送り先と、送り方（チームとプロジェクトを ID で指す、POST、本文のファイル）
    for (const c of r.posted) {
      expect(c.args).toEqual(['api', `/v10/projects/${idOf(projectOf(c))}/env`, '--scope', IDS.VERCEL_TEAM_ID, '-X', 'POST', '--input', 'body.json']);
    }
    expect(r.out.at(-1)).toContain('3 つの変数が、3 か所に Config で入っています');
  });

  it('3 つが決めたとおりに入っている状態で --apply: どちらも書き込みが 0 回', () => {
    const r = harness({ projects: settled }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.posted).toHaveLength(0);
  });

  it('引数なしで、3 つが決めたとおりに入っている状態: 書き込みが 0 回で成功', () => {
    const r = harness({ projects: settled });
    expect(r.exitCode).toBe(0);
    expect(r.posted).toHaveLength(0);
  });

  it('引数なしで、3 つが無い状態: 書き込みが 0 回で、書き込んでいないと出して成功で終わる', () => {
    const r = harness();
    expect(r.exitCode).toBe(0);
    expect(r.posted).toHaveLength(0);
    expect(r.out.some((l) => l.includes('書き込みはしていません'))).toBe(true);
  });
});

describe('流れ: 違う中身で入っている変数を、その行だけ書き換える', () => {
  // デモの 2 つ目だけ、値が違う
  const wrongValue = (): Stored[] => withOwn(['production', 'preview']).map((e) => (e.key === KEYS[1] ? { ...e, value: 'different' } : e));
  const wrongId = withOwn(['production', 'preview']).find((e) => e.key === KEYS[1])?.id as string;
  const touchesProd = (r: { posted: Call[] }) => r.posted.filter((c) => projectOf(c) === prod);
  // -X 付きの呼び出し（書き込み）の数。書き込みが 0 回であることは、この数で確かめる（POST も PATCH も数える）
  const writeCalls = (r: { calls: Call[] }) => r.calls.filter((c) => c.args.includes('-X'));

  it('デモの 1 つが違う値: --apply で、その行だけを ID で指して書き換え、読み戻して成功で終わる。ほかの変数には触れない', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.err).toEqual([]);
    // 書き換えるプロジェクトは、先に書いたプロジェクトが無くても、書く直前に読み直す
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `GET list ${demo}`, `PATCH ${demo} ${KEYS[1]}`, `GET list ${demo}`, `GET list ${prod}`]);
    // 書き換えの呼び出しは、チームとプロジェクトを ID で指し、行を ID で指す。作る呼び出しは無い
    expect(r.patched.map((c) => c.args)).toEqual([['api', `/v9/projects/${idOf(demo)}/env/${wrongId}`, '--scope', IDS.VERCEL_TEAM_ID, '-X', 'PATCH', '--input', 'body.json']]);
    expect(r.created).toHaveLength(0);
    // 本文は、値と入れる先だけ（名前と種類は変えない）
    expect(r.patched.map((c) => c.body)).toEqual([{ value: VALUES[KEYS[1]], target: ['production', 'preview'] }]);
    // 本番には書き込みが無い。前からあった無関係な変数は、そのまま残る
    expect(touchesProd(r)).toHaveLength(0);
    expect(r.state[prod]).toEqual(withOwn(['production']));
    expect(r.state[demo].some((e) => e.id === other(1).id)).toBe(true);
    // 行は消えずに、同じ ID のまま、値だけが決めたとおりになる
    expect(r.state[demo].filter((e) => e.key === KEYS[1])).toHaveLength(1);
    expect(r.state[demo].find((e) => e.id === wrongId)?.value).toBe(VALUES[KEYS[1]]);
    const text = r.out.join('\n');
    expect(text).toContain('この行を書き換える');
    expect(text).toContain('値が違います');
    expect(text).not.toContain('different');
  });

  it('入れる先が足りない（入れる所の中だけ）: その行の入れる先を書き換える', () => {
    const rows = withOwn(['production', 'preview']).map((e) => (e.key === KEYS[0] ? { ...e, target: ['production'] } : e));
    const r = harness({ projects: { [demo]: rows, [prod]: withOwn(['production']) } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.patched.map((c) => c.body)).toEqual([{ value: VALUES[KEYS[0]], target: ['production', 'preview'] }]);
    expect(r.created).toHaveLength(0);
    expect(r.state[demo].find((e) => e.key === KEYS[0])?.target).toEqual(['production', 'preview']);
    expect(r.out.join('\n')).toContain('入れる先が違います');
  });

  it('書き換えと作成が混ざる: 変数の並びのとおりに、1 件ずつ送る', () => {
    const rows = [other(1), { ...own(KEYS[0], ['production', 'preview']), value: 'different' }];
    const r = harness({ projects: { [demo]: rows, [prod]: withOwn(['production']) } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(sequence(r.calls).filter((l) => !l.startsWith('GET'))).toEqual([`PATCH ${demo} ${KEYS[0]}`, `POST ${demo} ${KEYS[1]}`, `POST ${demo} ${KEYS[2]}`]);
    expect(r.state[demo].map((e) => e.key).sort()).toEqual([other(1).key, ...KEYS].sort());
  });

  it('引数なし: 何を書き換えるかを表示するだけで、書き込みは 0 回', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) } });
    expect(r.exitCode).toBe(0);
    expect(writeCalls(r)).toHaveLength(0);
    const line = r.out.find((l) => l.startsWith(KEYS[1] + '（デモ')) ?? '';
    expect(line).toContain('--apply を付けて動かすと、この行を書き換える');
    expect(line).toContain('値が違います');
    expect(r.out.join('\n')).not.toContain('different');
  });

  // どれも、同じ名前の行 1 件を、書き換えられない形にした物。デモが止まる原因で、本番は作る物があっても、何も書かずに止まる
  const stopCases: [string, (e: Stored) => Stored, string][] = [
    ['入れる先が Development だけ', (e) => ({ ...e, target: ['development'] }), '入れる先は Development、ブランチの指定はなし、種類は Config'],
    ['入れる先が、入れる所の外にもある', (e) => ({ ...e, target: ['production', 'preview', 'development'] }), '入れる先は Production・Preview・Development、ブランチの指定はなし、種類は Config'],
    ['ブランチの指定がある', (e) => ({ ...e, gitBranch: 'some-branch' }) as Stored, '入れる先は Production・Preview、ブランチの指定はあり、種類は Config'],
    ['カスタム環境がある', (e) => ({ ...e, customEnvironmentIds: ['env-x'] }) as Stored, '入れる先は Production・Preview・カスタム環境、ブランチの指定はなし、種類は Config'],
    ['Secret', (e) => ({ ...e, type: 'sensitive', visibility: 'secret' }), '入れる先は Production・Preview、ブランチの指定はなし、種類は Secret'],
    ['古い形の secret（visibility の項目が無い）', (e) => ({ ...e, type: 'secret', visibility: undefined }) as unknown as Stored, '種類は Secret'],
    ['system', (e) => ({ ...e, type: 'system', visibility: undefined }) as unknown as Stored, '種類は Config でも Secret でもない形'],
    ['plain', (e) => ({ ...e, type: 'plain' }), '種類は Config'],
  ];
  for (const [label, change, shown] of stopCases) {
    it(`${label}: --apply でも、本番に作る物があっても、どこにも書かずに止まる。その行の入れる先・ブランチの指定・種類を出す（値・ID・ブランチ名は出さない）`, () => {
      const rows = withOwn(['production', 'preview']).map((e) => (e.key === KEYS[0] ? change({ ...e, value: 'different' }) : e));
      const r = harness({ projects: { [demo]: rows, [prod]: [other(1)] } }, ['--apply']);
      expect(r.exitCode).toBe(1);
      expect(writeCalls(r)).toHaveLength(0);
      expect(r.posted).toHaveLength(0);
      expect(r.state[prod]).toEqual([other(1)]);
      // 判断が値を見ずに止める行は、値を復号しに行かない（復号が断られても、本当の止まる理由が隠れないため）
      const stoppedRowId = rows.find((e) => e.key === KEYS[0])?.id as string;
      expect(r.calls.some((c) => c.args[1]?.startsWith('/v1/') && c.args[1].endsWith(`/${stoppedRowId}`))).toBe(false);
      // 書く前の記録も作らない（書き込みに進んでいない）
      expect(readdirSync(r.recordDir)).toEqual([]);
      expect(r.out.filter((l) => l.startsWith('  行 1: ') && l.includes(shown))).toHaveLength(1);
      const text = [...r.out, ...r.err].join('\n');
      expect(text).toContain('どのプロジェクトにも何も書かずに止めました');
      for (const secret of ['some-branch', 'different', 'env-x', 'id-', VALUES[KEYS[0]]]) expect(text).not.toContain(secret);
    });
  }

  it('止まる行があるとき: ほかの行を「作る」「書き換える」と出さない（どの行も書かないと分かる言い方にする）', () => {
    const rows = withOwn(['production', 'preview']).map((e) =>
      e.key === KEYS[0] ? { ...e, target: ['development'] } : e.key === KEYS[1] ? { ...e, value: 'different' } : e,
    );
    for (const argv of [['--apply'], []]) {
      const r = harness({ projects: { [demo]: rows, [prod]: [other(1)] } }, argv);
      expect(writeCalls(r)).toHaveLength(0);
      const text = r.out.join('\n');
      expect(text).toContain('止まる行があるので、');
      expect(text).not.toContain('まだ無い。作る');
      expect(text).not.toContain('この行を書き換える');
      expect(text).not.toContain('動かすと作る');
      expect(text).not.toContain('動かすと、この行を書き換える');
      expect(r.out.filter((l) => l.startsWith(KEYS[2] + '（本番') && l.includes('作らない'))).toHaveLength(1);
      expect(r.out.filter((l) => l.startsWith(KEYS[1] + '（デモ') && l.includes('書き換えない'))).toHaveLength(1);
    }
  });

  it('同じ名前が 2 件ある: 2 件とも決めたとおりの中身でも、どこにも書かずに止まる。2 件とも、行ごとに出す', () => {
    const base = withOwn(['production', 'preview']).filter((e) => e.key !== KEYS[0]);
    const dup = [...base, { ...own(KEYS[0], ['production', 'preview']), id: 'id-dup-1' }, { ...own(KEYS[0], ['production', 'preview']), id: 'id-dup-2' }];
    const r = harness({ projects: { [demo]: dup, [prod]: [other(1)] } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(writeCalls(r)).toHaveLength(0);
    const text = r.out.join('\n');
    expect(text).toContain('同じ名前の変数が 2 件以上あります');
    expect(text).toContain('行 1: ');
    expect(text).toContain('行 2: ');
    expect(r.err.join('\n')).toContain('書き換えられない形の変数が 1 件あります');
  });

  // 値を復号して読む API が、HTTP は成功（200）で、文字列の値を返さない場合。読めなかった行を「違う値」とみなして書いてはならない
  it.each([
    ['decrypted が false で、value の項目が無い', JSON.stringify({ decrypted: false })],
    // 未復号のしるしが付いたまま、文字列（暗号文など）が返る。平文と取り違えると、違う値とみなして書き換えてしまう
    ['decrypted が false で、value が文字列', JSON.stringify({ decrypted: false, value: 'ciphertext-like' })],
    ['decrypted の項目が無く、value が文字列', JSON.stringify({ value: 'ciphertext-like' })],
    ['decrypted が true で、value が文字列でない', JSON.stringify({ decrypted: true, value: 123 })],
    ['value が文字列でない', JSON.stringify({ value: 123 })],
  ])('復号の返事が成功で、%s: 書き込み（POST も PATCH も）が 0 回で、値を読めないと出して止まる', (_label, decryptReply) => {
    const r = harness({ projects: { [demo]: withOwn(['production', 'preview']), [prod]: [other(1)] }, decryptReply }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(writeCalls(r)).toHaveLength(0);
    expect(r.created).toHaveLength(0);
    expect(r.patched).toHaveLength(0);
    // 本番に作る物があっても、書かない
    expect(r.state[prod]).toEqual([other(1)]);
    expect(r.out.join('\n')).toContain('値を読めないため、同じか確かめられません');
    expect(r.err.join('\n')).toContain('どのプロジェクトにも何も書かずに止めました');
  });

  it('引数なしで、止まる行がある: 書き込みは 0 回で、終了コードは 0。--apply を付けても止まることを知らせる', () => {
    const rows = withOwn(['production', 'preview']).map((e) => (e.key === KEYS[0] ? { ...e, target: ['development'] } : e));
    const r = harness({ projects: { [demo]: rows, [prod]: withOwn(['production']) } });
    expect(r.exitCode).toBe(0);
    expect(writeCalls(r)).toHaveLength(0);
    const text = r.out.join('\n');
    expect(text).toContain('--apply を付けて動かしても、どこにも書かずに止まる');
    expect(text).toContain('書き込みはしていません');
    expect(text).toContain('--apply を付けても、何も書かずに止まります');
  });

  it('止まる行はデモと本番の両方にある: 両方の行ごとの表示を出して、どこにも書かずに止まる', () => {
    const secret = (key: string, target: string[]): Stored => ({ ...own(key, target), type: 'sensitive', visibility: 'secret' });
    const r = harness({ projects: { [demo]: [other(1), secret(KEYS[0], ['production', 'preview'])], [prod]: [other(1), secret(KEYS[1], ['production'])] } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(writeCalls(r)).toHaveLength(0);
    expect(r.err.join('\n')).toContain('書き換えられない形の変数が 2 件あります');
    expect(r.out.filter((l) => l.startsWith('  行 1: ') && l.includes('種類は Secret'))).toHaveLength(2);
  });

  it('書き換えに失敗: 読み戻しと前後の比べをして、失敗で終わる。本番には触らない。行は書き換わらずに残る', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) }, failPostAt: { index: 0, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `GET list ${demo}`, `PATCH ${demo} ${KEYS[1]}`, `GET list ${demo}`]);
    const text = r.err.join('\n');
    expect(text).toContain('Vercel への書き込みの呼び出しに失敗しました');
    expect(text).toContain('読み戻して比べた限り、書き込みの前後で変わっていません');
    // 本番は全部決めたとおりで、書く物が無いので、「本番には書かずに止めました」とは言わない（書く物が残っているように読めるため）
    expect(text).not.toContain('本番には');
    expect(text).toContain('書き込みの途中で止めました');
    expect(r.out.join('\n')).toContain('書き込みが途中で止まったので、まだ決めたとおりでない');
    expect(touchesProd(r)).toHaveLength(0);
    // 消えてもいない。違う中身のまま残っている
    expect(r.state[demo].find((e) => e.key === KEYS[1])?.value).toBe('different');
  });

  it('書き換えの返事がエラー: 失敗として止まり、本番には書かない', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) }, failPostAt: { index: 0, mode: 'error-body' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('返事がエラーでした');
    expect(touchesProd(r)).toHaveLength(0);
  });

  it('書き換えに失敗した後の次の実行: 同じ判断で書き換えて、成功で終わる（記録と比べて、前からあった変数に変わりが無いことも確かめる）', () => {
    const first = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) }, failPostAt: { index: 0, mode: 'exit' } }, ['--apply']);
    expect(first.exitCode).toBe(1);
    const second = harness({ projects: first.state, recordDir: first.recordDir }, ['--apply']);
    expect(second.exitCode).toBe(0);
    expect(second.created).toHaveLength(0);
    expect(second.patched.map((c) => c.key)).toEqual([KEYS[1]]);
    expect(second.out.join('\n')).toContain('前からあった変数に変わりはありませんでした');
    expect(second.state[demo].find((e) => e.key === KEYS[1])?.value).toBe(VALUES[KEYS[1]]);
  });

  it('書き換えの返事は成功だが、読み戻すと書き換わっていない: 書いたのに決めたとおりでないと出して、本番には書かず、失敗で終わる', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) }, dropStored: [KEYS[1]] }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('読み戻した結果が、入れたはずの状態と違います');
    expect(r.out.join('\n')).toContain('書いたのに、読み戻すと決めたとおりでない');
    expect(touchesProd(r)).toHaveLength(0);
  });

  it('デモは書き換え、本番は決めたとおり: 本番への書き込みの呼び出しが無い', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: withOwn(['production']) } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(touchesProd(r)).toHaveLength(0);
    expect(r.out.join('\n')).toContain('本番は、どれも決めたとおりに入っていたので、書かずに済ませました');
  });

  it('デモも本番も書き換え: 直前の読み直しでも同じ判断なので、進んで、本番も直る', () => {
    const wrongProd = withOwn(['production']).map((e) => (e.key === KEYS[2] ? { ...e, value: 'different' } : e));
    const prodWrongId = wrongProd.find((e) => e.key === KEYS[2])?.id as string;
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: wrongProd } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.patched.map((c) => c.args[1])).toEqual([`/v9/projects/${idOf(demo)}/env/${wrongId}`, `/v9/projects/${idOf(prod)}/env/${prodWrongId}`]);
    expect(r.state[prod].find((e) => e.key === KEYS[2])?.value).toBe(VALUES[KEYS[2]]);
  });

  it('デモの書き換えが通らなければ、本番の変数は書き換えない', () => {
    const wrongProd = withOwn(['production']).map((e) => (e.key === KEYS[2] ? { ...e, value: 'different' } : e));
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: wrongProd }, failPostAt: { index: 0, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(touchesProd(r)).toHaveLength(0);
  });

  it('変数を消す呼び出しは、どの場面でも無い（-X 付きの呼び出しは、POST と PATCH だけ。作り物が、それ以外を失敗にしている）', () => {
    const r = harness({ projects: { [demo]: wrongValue(), [prod]: [other(1)] } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    const methods = writeCalls(r).map((c) => c.args[c.args.indexOf('-X') + 1]);
    expect(new Set(methods)).toEqual(new Set(['PATCH', 'POST']));
    expect(r.calls.flatMap((c) => c.args)).not.toContain('--dangerously-skip-permissions');
  });
});

describe('流れ: 止まる', () => {
  it('打ち間違いの引数: 外のコマンドを 1 回も呼ばずに、失敗で終わる', () => {
    const r = harness({}, ['--aply']);
    expect(r.exitCode).toBe(1);
    expect(r.calls).toHaveLength(0);
  });
});

describe('流れ: 書き込みが途中で失敗する', () => {
  const modes: PostFailure[] = ['exit', 'error-body', 'failed-list'];
  for (const mode of modes) {
    for (const touched of [false, true]) {
      it(`デモの 2 件目が失敗（${mode}）、前からあった変数が${touched ? '変わっていた' : '変わっていなかった'}: 読み戻して比べ、3 件目と本番には書かず、失敗で終わる`, () => {
        const r = harness({ failPostAt: { index: 1, mode }, touchOtherOnPost: touched }, ['--apply']);
        expect(r.exitCode).toBe(1);
        // (a) デモを読み戻す (c) デモの 3 件目と、本番への書き込みが無い
        expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `POST ${demo} ${KEYS[0]}`, `POST ${demo} ${KEYS[1]}`, `GET list ${demo}`]);
        const text = r.err.join('\n');
        // (b) 前からあった変数の前後の比べの結果
        if (touched) expect(text).toContain('前からあった変数が、書き込みの前後で変わっています');
        else expect(text).toContain('読み戻して比べた限り、書き込みの前後で変わっていません');
        expect(text).toContain('本番には書かずに止めました');
        expect(r.out.join('\n')).not.toContain('に入れ、読み戻して確かめました');
      });
    }
  }

  it('読み戻しも失敗した: 書き込みの失敗の理由と、確かめられなかったことを並べて、本番には書かずに失敗で終わる', () => {
    const r = harness({ failPostAt: { index: 1, mode: 'exit' }, failReadAfterWrite: 'list' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('Vercel への書き込みの呼び出しに失敗しました');
    expect(text).toContain('確かめられていません');
    expect(text).toContain('本番には書かずに止めました');
  });
});

describe('流れ: 書き込みが途中で失敗した後の、読み戻しの表示', () => {
  it('成功の返事が来たのに読み戻すと入っていない変数は、送っていない変数と分けて、書いたのに入っていないと出す', () => {
    // 1 件目は成功の返事が来たが入っていない。2 件目の送信が失敗し、3 件目は送っていない
    const r = harness({ failPostAt: { index: 1, mode: 'exit' }, dropStored: [KEYS[0]] }, ['--apply']);
    expect(r.exitCode).toBe(1);
    // 書き込みの前の確かめの行より後（読み戻しの行）を見る
    const line = (key: string) => r.out.filter((l) => l.startsWith(key + '（デモ')).at(-1) ?? '';
    expect(line(KEYS[0])).toContain('書いたのに入っていない');
    expect(line(KEYS[1])).toContain('書き込みが途中で止まったので、入っていない');
    expect(line(KEYS[2])).toContain('書き込みが途中で止まったので、入っていない');
    expect(r.err.join('\n')).toContain('読み戻した結果が、入れたはずの状態と違います');
  });

  it('送っていない変数が入っていないだけなら、入れたはずの状態と違うとは言わない', () => {
    const r = harness({ failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).not.toContain('読み戻した結果が、入れたはずの状態と違います');
  });

  it('ファイル操作以外の想定外の例外: ファイルの操作とは言わず、想定外と出し、読み戻して比べてから止まる', () => {
    const r = harness({ failPostAt: { index: 1, mode: 'unexpected' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `POST ${demo} ${KEYS[0]}`, `POST ${demo} ${KEYS[1]}`, `GET list ${demo}`]);
    const text = r.err.join('\n');
    expect(text).toContain('想定外のエラーが起きました（TypeError）');
    expect(text).not.toContain('ファイルの操作');
    expect(text).toContain('読み戻して比べた限り、書き込みの前後で変わっていません');
  });
});

describe('流れ: 入れる先の照合', () => {
  const misentries: [string, Record<string, string>][] = [
    ['本番とデモに同じ名前', { VERCEL_DEMO_PROJECT: prod }],
    ['存在しない名前', { VERCEL_PROD_PROJECT: 'fake-missing-app' }],
    ['本番とデモが逆', { VERCEL_PROD_PROJECT: demo, VERCEL_DEMO_PROJECT: prod }],
    ['チームにある別のプロジェクトの名前', { VERCEL_PROD_PROJECT: 'fake-other-app' }],
  ];
  for (const [label, over] of misentries) {
    for (const argv of [[], ['--apply']]) {
      it(`3 つがまだ無い状態で、${label}: ${argv.length === 0 ? '引数なし' : '--apply'} でも、変数の一覧を読む前に止まり、書き込みも無く、失敗で終わる`, () => {
        const r = harness({}, argv, over);
        expect(r.exitCode).toBe(1);
        expect(r.posted).toHaveLength(0);
        // Vercel の変数の一覧を読むより前に止まる（vercel api の呼び出しが 0 回）
        expect(vercelApi(r.calls)).toHaveLength(0);
      });
    }
  }

  it('本番とデモが逆のときは、逆に書いていると分かる文で止まる', () => {
    const r = harness({}, [], { VERCEL_PROD_PROJECT: demo, VERCEL_DEMO_PROJECT: prod });
    expect(r.err.join('\n')).toContain('逆');
  });

  it('チームの名前だけが違う: 書き間違いと分かる文で、変数の一覧を読む前に止まる（名前は載せない）', () => {
    const r = harness({}, ['--apply'], { VERCEL_TEAM_SLUG: 'fake-typo-team' });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('VERCEL_TEAM_SLUG');
    expect(text).not.toContain('読み解けません');
    expect(text).not.toContain('fake-typo-team');
    expect(vercelApi(r.calls)).toHaveLength(0);
  });

  it('外のコマンドの標準エラーに識別子やプロジェクトの番号が混ざっても、表示では伏せる', () => {
    const stderr = `Error: denied on projects/${PROJECT_NUMBER}/serviceAccounts/${IDS.APP_SA_EMAIL} for ${IDS.GCP_PROJECT_ID} ${IDS.VERCEL_TEAM_SLUG} ${IDS.VERCEL_PROD_PROJECT} ${IDS.VERCEL_DEMO_PROJECT}`;
    const r = harness({ policyFails: stderr }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('***');
    for (const v of [PROJECT_NUMBER, ...Object.values(IDS)]) expect(text).not.toContain(v);
  });

  it('止めるときの文に、プロジェクト名やチームの slug を載せない', () => {
    const r = harness({}, [], { VERCEL_PROD_PROJECT: 'fake-missing-app' });
    const text = r.err.join('\n');
    for (const name of [demo, prod, 'fake-missing-app', IDS.VERCEL_TEAM_SLUG]) expect(text).not.toContain(name);
  });

  it('許可の一覧を読めない: 変数の一覧を読む前に、失敗で終わる', () => {
    const r = harness({ failPolicyRead: true }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(vercelApi(r.calls)).toHaveLength(0);
  });

  it('APP_SA_EMAIL が無い、または形が違う: 外のコマンドを呼ばずに失敗で終わる', () => {
    for (const v of [undefined, 'not-an-email', 'fake-app-sa@fake-gcp-projectXiamXgserviceaccountXcom']) {
      const r = harness({}, [], { APP_SA_EMAIL: v });
      expect(r.exitCode).toBe(1);
      expect(r.calls).toHaveLength(0);
    }
  });
});

describe('流れ: 書き込みの後の確かめで、本番を守る', () => {
  it('書き込みは成功したが、読み戻すと読めない種類で入っていた: 本番に書かず、失敗で終わる', () => {
    const r = harness({ storedVisibility: 'secret' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('読み戻した結果が、入れたはずの状態と違います');
    expect(text).toContain('本番には書かずに止めました');
    expect(r.out.join('\n')).not.toContain('に入れ、読み戻して確かめました');
  });

  it('書き込みは成功したが、前からあった変数が変わっていた: 本番に書かず、失敗で終わる', () => {
    const r = harness({ touchOtherOnPost: true }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('前からあった変数が、書き込みの前後で変わっています');
    expect(text).toContain('本番には書かずに止めました');
    // 手で消す記録のフォルダとファイルの名前が、止まったときの表示に出る（文書が「出る」と書いている）
    expect(text).toContain(`${basename(r.recordDir)} フォルダの demo.json`);
  });

  it('デモは 3 つとも入っていて、本番だけ作る: デモには書かず、本番にだけ 3 件を書いて、成功で終わる', () => {
    const r = harness({ projects: { [demo]: withOwn(['production', 'preview']), [prod]: [other(1)] } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.err).toEqual([]);
    expect(postsTo(r, demo)).toHaveLength(0);
    expect(postsTo(r, prod).map((c) => c.body?.key)).toEqual(KEYS);
    expect(r.out.join('\n')).toContain('書かずに済ませました');
  });

  it('止まる文は、この実行で書いた物を「何もしない」と読ませない', () => {
    const r = harness({ failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    const keepLines = r.out.filter((l) => l.startsWith(KEYS[0] + '（デモ') && l.includes('入っている'));
    expect(keepLines).toHaveLength(1);
    expect(keepLines[0]).toContain('この実行で書いた物を含む');
    expect(keepLines[0]).not.toContain('何もしない');
  });
});

describe('流れ: 書き込みが成功した後に、読み戻しが失敗する', () => {
  it('一覧の読み取りが失敗: 書いたことと、確かめられていないことと、本番に書いていないことを出して、失敗で終わる', () => {
    const r = harness({ failReadAfterWrite: 'list' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(3);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('デモに書き込みました');
    expect(text).toContain('確かめられていません');
    expect(text).toContain('本番には書かずに止めました');
  });

  it('復号だけが失敗: 前からあった変数の比べの結果と、入れた変数の中身を確かめられていないことを出して、失敗で終わる', () => {
    for (const touched of [false, true]) {
      const r = harness({ failReadAfterWrite: 'decrypt', touchOtherOnPost: touched }, ['--apply']);
      expect(r.exitCode).toBe(1);
      expect(postsTo(r, prod)).toHaveLength(0);
      const text = r.err.join('\n');
      expect(text).toContain('入れた変数の中身は確かめられていません');
      if (touched) expect(text).toContain('前からあった変数が、書き込みの前後で変わっています');
      else expect(text).toContain('読み戻して比べた限り、書き込みの前後で変わっていません');
      expect(text).toContain('本番には書かずに止めました');
    }
  });

  it('本番への書き込みの後に読み戻しが失敗: 本番に書いたことを出して、失敗で終わる（後に書く先が無い）', () => {
    const r = harness({ projects: { [demo]: withOwn(['production', 'preview']), [prod]: [other(1)] }, failReadAfterWrite: 'list' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('本番に書き込みました');
    expect(text).toContain('確かめられていません');
  });
});

describe('流れ: 書き込みの途中で、ファイルの操作が失敗する', () => {
  it('2 件目の本文のファイルを書けない: 読み戻して比べ、本番には書かず、失敗で終わる。パスは出ない', () => {
    fsFault.failAt = 1;
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(1);
    // 1 件目だけが送られ、デモを読み戻した（一覧の読み取り 3 回目）後で止まる
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `POST ${demo} ${KEYS[0]}`, `GET list ${demo}`]);
    const text = r.err.join('\n');
    expect(text).toContain('本文のファイルの操作に失敗しました（EPERM）');
    expect(text).toContain('読み戻して比べた限り、書き込みの前後で変わっていません');
    expect(text).toContain('本番には書かずに止めました');
    // OS のユーザー名を含むパスと、スタックを出さない
    expect(text).not.toContain('fake-os-user');
    expect(text).not.toContain('AppData');
    expect(text).not.toMatch(/\bat \S+ \(/);
  });

  it('1 件目から書けない: 1 件も送らず、読み戻して比べ、失敗で終わる', () => {
    fsFault.failAt = 0;
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    expect(r.err.join('\n')).toContain('本番には書かずに止めました');
  });
});

describe('流れ: 想定外の返事・失敗の理由', () => {
  it('値を返す API の返事が null: スタックで落ちず、案内の文で失敗して終わる', () => {
    const r = harness({ projects: settled, decryptReply: 'null' });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('返事の形が、想定と違います');
    expect(r.posted).toHaveLength(0);
  });

  it('ログインの確認が、ログイン以外の理由で失敗: 決めつけず、返った理由を出す', () => {
    const r = harness({ whoamiFails: 'Error: fake network down' });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('fake network down');
    expect(text).not.toContain('ログインしていません');
  });
});

describe('流れ: 外のコマンドの確認が失敗する', () => {
  it('プールを GCP から読めない: 無いと決めつけず、読めなかったと出して、Vercel を読まずに止まる', () => {
    const r = harness({ poolFails: 'Error: fake permission denied' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('読めませんでした');
    expect(text).toContain('fake permission denied');
    expect(text).not.toContain('プールがありません');
    expect(r.calls.filter((c) => c.cmd === 'vercel' && c.args[0] === 'api')).toHaveLength(0);
  });

  it('コマンドが入っていない（--version も失敗）: 入れるよう案内して止まる', () => {
    const r = harness({ whoamiFails: 'Error: fake not found', versionFails: true });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('実行できませんでした');
  });

  it('gcloud が成功でも、ログイン中のアカウントが空: ログインしていないと案内して止まる', () => {
    const r = harness({ accountList: '\n' });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('gcloud auth login');
    expect(r.calls.filter((c) => c.cmd === 'vercel' && c.args[0] === 'api')).toHaveLength(0);
  });
});

describe('流れ: プールとプロバイダの状態', () => {
  const active = JSON.stringify({ state: 'ACTIVE' });
  const cases: [string, { poolReply?: string; providerReply?: string }][] = [
    ['プールが無効にされている（state は ACTIVE のまま）', { poolReply: JSON.stringify({ state: 'ACTIVE', disabled: true }) }],
    ['プロバイダが無効にされている（state は ACTIVE のまま）', { providerReply: JSON.stringify({ state: 'ACTIVE', disabled: true }) }],
    ['プールが削除の予約中', { poolReply: JSON.stringify({ state: 'DELETED' }) }],
    ['プロバイダの返事が JSON でない', { providerReply: 'ACTIVE\n' }],
  ];
  for (const [label, options] of cases) {
    it(`${label}: Vercel を読まず、書き込みも無く、失敗で終わる`, () => {
      const r = harness({ poolReply: active, providerReply: active, ...options }, ['--apply']);
      expect(r.exitCode).toBe(1);
      expect(r.posted).toHaveLength(0);
      expect(r.calls.filter((c) => c.cmd === 'vercel' && c.args[0] === 'api')).toHaveLength(0);
    });
  }

  it('disabled が false で state が ACTIVE: 進む', () => {
    const ok = JSON.stringify({ state: 'ACTIVE', disabled: false });
    const r = harness({ projects: settled, poolReply: ok, providerReply: ok });
    expect(r.exitCode).toBe(0);
  });
});

// 変数の読み書き（一覧、値の復号、作成）。名前からプロジェクトを引く呼び出しは含まない
const envCalls = (calls: Call[]) => vercelApi(calls).filter((c) => !c.args[1].startsWith('/v9/'));

describe('流れ: 照合した相手を、ID で指して読み書きする', () => {
  it('名前から 1 回ずつ引き、以降の読み書きは、プロジェクトの ID とチームの ID だけで指す（名前と slug は載せない）', () => {
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(0);
    const lookups = vercelApi(r.calls).filter((c) => c.args[1].startsWith('/v9/'));
    expect(lookups.map((c) => c.args)).toEqual([
      ['api', `/v9/projects/${demo}`, '--scope', IDS.VERCEL_TEAM_SLUG],
      ['api', `/v9/projects/${prod}`, '--scope', IDS.VERCEL_TEAM_SLUG],
    ]);
    // 引くのは、変数を 1 つも読む前
    expect(vercelApi(r.calls).slice(0, 2)).toEqual(lookups);
    expect(envCalls(r.calls).length).toBeGreaterThan(0);
    for (const c of envCalls(r.calls)) {
      // 作り物の ID は名前を含むので、名前そのものがパスの区切りとして載っていないことを見る
      expect(c.args[1]).not.toMatch(new RegExp(`/projects/(${demo}|${prod})/`));
      expect(c.args).not.toContain(IDS.VERCEL_TEAM_SLUG);
      expect(c.args[c.args.indexOf('--scope') + 1]).toBe(IDS.VERCEL_TEAM_ID);
      expect(c.args[1]).toMatch(/^\/v(10|1)\/projects\/prj_/);
    }
  });

  const stops: [string, Options, Record<string, string | undefined>][] = [
    ['本番の持ち主のチームが、VERCEL_TEAM_ID と違う', { owners: { [prod]: 'fake-other-team-id' } }, {}],
    ['デモの持ち主のチームが、VERCEL_TEAM_ID と違う', { owners: { [demo]: 'fake-other-team-id' } }, {}],
    ['VERCEL_TEAM_ID が作り物（どのプロジェクトの持ち主とも違う）', {}, { VERCEL_TEAM_ID: 'fake-wrong-team-id' }],
    ['引く呼び出しの返事に、ID の項目が無い', { lookupReply: JSON.stringify({ name: prod }) }, {}],
    ['引く呼び出しの返事の、持ち主のチームの ID が、想定の形でない', { lookupReply: JSON.stringify({ id: 'prj_x', accountId: 'a/b' }) }, {}],
    ['引く呼び出しの返事の、プロジェクトの ID が、想定の形でない（パスを変える文字を含む）', { lookupReply: JSON.stringify({ id: 'prj_x/../y', accountId: IDS.VERCEL_TEAM_ID }) }, {}],
    ['引く呼び出しの返事が null', { lookupReply: 'null' }, {}],
  ];
  for (const [label, options, over] of stops) {
    for (const argv of [[], ['--apply']]) {
      it(`${label}: ${argv.length === 0 ? '引数なし' : '--apply'} でも、変数を 1 回も読まず・書かずに、失敗で終わる`, () => {
        const r = harness(options, argv, over);
        expect(r.exitCode).toBe(1);
        expect(envCalls(r.calls)).toHaveLength(0);
        expect(r.posted).toHaveLength(0);
        const text = r.err.join('\n');
        for (const v of ['fake-other-team-id', 'fake-wrong-team-id', IDS.VERCEL_TEAM_ID, 'prj_']) expect(text).not.toContain(v);
      });
    }
  }

  it('持ち主のチームが違うときは、VERCEL_TEAM_ID を確かめるよう分かる文で止まる', () => {
    const r = harness({ owners: { [prod]: 'fake-other-team-id' } });
    expect(r.err.join('\n')).toContain('VERCEL_TEAM_ID');
  });

  it('VERCEL_TEAM_ID が無い: 外のコマンドを呼ばずに失敗で終わる', () => {
    const r = harness({}, [], { VERCEL_TEAM_ID: undefined });
    expect(r.exitCode).toBe(1);
    expect(r.calls).toHaveLength(0);
  });

  it('名前を引く呼び出しの返事が JSON でないときは、どの呼び出しかを添える', () => {
    const r = harness({ lookupReply: '<html>fake</html>' });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('名前から Vercel で引けませんでした');
    expect(text).toContain('JSON として読めませんでした');
  });
});

describe('流れ: 書き込む前の記録', () => {
  const files = (dir: string) => readdirSync(dir);

  it('最初の 1 件を送る前に、プロジェクトごとに記録を残し、読み戻しが通ったら消す', () => {
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(0);
    // 全部の書き込みの呼び出しで、そのプロジェクトの記録が既にある
    expect(r.posted.map((c) => c.recordExisted)).toEqual([true, true, true, true, true, true]);
    expect(files(r.recordDir)).toEqual([]);
  });

  it('記録に値を含めず、前後の比べに使う項目だけを持つ', () => {
    let seen = '';
    harness({ afterPost: () => { seen ||= readFileSync(join(recordDirs.at(-1) as string, 'demo.json'), 'utf8'); } }, ['--apply']);
    const rec = JSON.parse(seen) as { projectId: string; envs: Record<string, unknown>[] };
    expect(rec.projectId).toBe(idOf(demo));
    expect(rec.envs.length).toBeGreaterThan(0);
    for (const e of rec.envs) expect(Object.keys(e)).not.toContain('value');
    expect(seen).not.toContain(PROJECT_NUMBER);
  });

  it('書き込みが途中で止まったら、記録は残る。次の実行で、変わっていなければ、そう出して消して先へ進む', () => {
    const first = harness({ failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    expect(first.exitCode).toBe(1);
    expect(files(first.recordDir)).toEqual(['demo.json']);
    const second = harness({ projects: first.state, recordDir: first.recordDir });
    expect(second.exitCode).toBe(0);
    expect(second.out.join('\n')).toContain('前からあった変数に変わりはありませんでした');
    expect(files(first.recordDir)).toEqual([]);
  });

  it('次の実行で、前からあった変数が変わっていたら、変わった変数の名前を出して、記録を残して止まる（--apply でも、何も書かない）', () => {
    const first = harness({ failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    for (const argv of [[], ['--apply']]) {
      const projects = structuredClone(first.state);
      projects[demo][0].updatedAt += 1;
      const r = harness({ projects, recordDir: first.recordDir }, argv);
      expect(r.exitCode).toBe(1);
      expect(r.posted).toHaveLength(0);
      expect(r.err.join('\n')).toContain('FAKE_OTHER_1');
      expect(files(first.recordDir)).toEqual(['demo.json']);
    }
  });

  it('読み戻しが失敗したときも、記録は残り、後から動かすよう案内する。次の実行で比べて消す', () => {
    const first = harness({ failReadAfterWrite: 'list' }, ['--apply']);
    expect(first.exitCode).toBe(1);
    const text = first.err.join('\n');
    expect(text).toContain('確かめられていません');
    expect(text).toContain('もう一度動かしてください');
    expect(text).toContain('書き込む前の記録');
    expect(files(first.recordDir)).toEqual(['demo.json']);
    const second = harness({ projects: first.state, recordDir: first.recordDir });
    expect(second.exitCode).toBe(0);
    expect(files(first.recordDir)).toEqual([]);
  });

  const broken: [string, string][] = [
    ['JSON でない', 'not json'],
    ['形が違う', JSON.stringify({ version: 1, projectId: idOf(demo), envs: 'x' })],
    ['別のプロジェクトの物', JSON.stringify({ version: 1, projectId: 'prj_other', label: 'x', envs: [] })],
    ['行の形が違う', JSON.stringify({ version: 1, projectId: idOf(demo), label: 'x', envs: [null] })],
  ];
  for (const [label, text] of broken) {
    it(`記録を読めない（${label}）: 黙って捨てず、記録を残して、何も書かずに止まる`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'fake-rec-'));
      recordDirs.push(dir);
      writeFileSync(join(dir, 'demo.json'), text);
      const r = harness({ recordDir: dir }, ['--apply']);
      expect(r.exitCode).toBe(1);
      expect(r.posted).toHaveLength(0);
      expect(r.err.join('\n')).toContain('書き込む前の記録を読めません');
      expect(readFileSync(join(dir, 'demo.json'), 'utf8')).toBe(text);
    });
  }

  it('記録を保存できない: 1 件も送らずに、失敗で終わる。パスは出ない', () => {
    fsFault.recordWriteFails = true;
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('書き込む前の記録を保存できませんでした（ENOSPC）');
    // 止まるのがどのプロジェクトかが分かる文にする（先に書いたプロジェクトがあるときに、全体の話と読まれないため）
    expect(text).toContain('デモには何も書かずに止めます');
    expect(text).not.toContain('fake-rec-');
  });

  it('何も書かないとき（全部入っている）: 記録を作らない', () => {
    const r = harness({ projects: settled }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(files(r.recordDir)).toEqual([]);
  });
});

describe('流れ: 先に書いたプロジェクトがあるときは、次を直前に読み直す', () => {
  const prodSettledDemoEmpty = { [demo]: [other(1)], [prod]: withOwn(['production']) };

  it('デモに書いているあいだに、本番の入っていた変数が消えた: 本番には何も書かずに、状態が変わったと分かる文で、失敗で終わる', () => {
    const r = harness(
      {
        projects: prodSettledDemoEmpty,
        afterPost: (state, i) => {
          if (i === 2) state[prod] = state[prod].filter((e) => e.key !== KEYS[1]);
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('最初に読んだときから変わっています');
    expect(text).toContain(KEYS[1]);
    expect(text).toContain('本番には何も書かずに止めました');
    expect(r.out.join('\n')).not.toContain('3 つの変数が');
  });

  it('デモに書いているあいだに、本番の変数の中身が変わった: 本番には何も書かずに、失敗で終わる', () => {
    const r = harness(
      {
        projects: prodSettledDemoEmpty,
        afterPost: (state, i) => {
          if (i === 2) state[prod] = state[prod].map((e) => (e.key === KEYS[0] ? { ...e, value: 'different' } : e));
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    expect(r.err.join('\n')).toContain('最初に読んだときから変わっています');
  });

  // 本番の 1 つが、決めた値と違う（判断は「書き換える」）。デモに書いているあいだに、別の人が、別の値に変えた場合。
  // 判断（書き換える・値が違います）は最初と同じなので、行そのものを比べないと、そのまま上書きしてしまう
  const prodWrongValue = () => ({ [demo]: [other(1)], [prod]: withOwn(['production']).map((e) => (e.key === KEYS[0] ? { ...e, value: 'first-diff' } : e)) });
  it.each([
    ['値が別の値に', (e: Stored) => ({ ...e, value: 'second-diff-value' })],
    ['更新時刻だけが', (e: Stored) => ({ ...e, updatedAt: 99 })],
    ['行が同じ名前の別の ID の行に', (e: Stored) => ({ ...e, id: 'id-replaced' })],
  ] as [string, (e: Stored) => Stored][])('デモに書いているあいだに、本番の書き換える行で、%s変わった（判断は同じ）: 本番には何も書かずに止まり、値は出さない', (_n, change) => {
    const r = harness(
      {
        projects: prodWrongValue(),
        afterPost: (state, i) => {
          if (i === 2) state[prod] = state[prod].map((e) => (e.key === KEYS[0] ? change(e) : e));
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    expect(r.patched).toHaveLength(0);
    const text = [...r.out, ...r.err].join('\n');
    expect(text).toContain('最初に読んだときから変わっています');
    expect(text).toContain(KEYS[0]);
    expect(text).toContain('本番には何も書かずに止めました');
    for (const v of ['first-diff', 'second-diff-value']) expect(text).not.toContain(v);
  });

  it('デモに書いているあいだに、本番の書き換える行は変わらなかった: 読み直しを通り、本番を書き換える', () => {
    const r = harness({ projects: prodWrongValue() }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.patched.map((c) => c.key)).toEqual([KEYS[0]]);
  });

  it('本番を書く直前の読み直しが、読めなかった: 本番には何も書かず、デモには書いて確かめてあることも出して、失敗で終わる', () => {
    const r = harness({ projects: { [demo]: [other(1)], [prod]: [other(1)] }, failListOf: prod }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    expect(postsTo(r, demo)).toHaveLength(3);
    const text = r.err.join('\n');
    expect(text).toContain('書く直前に読み直せませんでした');
    expect(text).toContain('本番には何も書いていません');
    expect(text).toContain('デモには、すでに書き込んで確かめてあります');
  });

  it('デモに書いているあいだに、本番は変わらなかった: 本番は読み直しの後、そのまま「書かずに済ませた」で成功で終わる', () => {
    const r = harness({ projects: prodSettledDemoEmpty }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(sequence(r.calls)).toEqual([
      `GET list ${demo}`,
      `GET list ${prod}`,
      ...KEYS.map((k) => `POST ${demo} ${k}`),
      `GET list ${demo}`,
      `GET list ${prod}`,
    ]);
    expect(r.out.join('\n')).toContain('書かずに済ませました');
  });

  it('デモに何も書いていないとき: 本番の読み直しの呼び出しが無い', () => {
    const r = harness({ projects: { [demo]: withOwn(['production', 'preview']), [prod]: [other(1)] } }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, ...KEYS.map((k) => `POST ${prod} ${k}`), `GET list ${prod}`]);
  });
});

describe('流れ: 書き換えるプロジェクトは、先に書いたプロジェクトが無くても、書く直前に読み直す', () => {
  // デモは決めたとおりに入っていて、本番の 1 つだけが違う値。デモに書く物が無いので、本番が最初の書き込みになる
  const prodWrongValue = () => ({ [demo]: withOwn(['production', 'preview']), [prod]: withOwn(['production']).map((e) => (e.key === KEYS[0] ? { ...e, value: 'first-diff' } : e)) });
  const changeBeforeRecheck = (change: (e: Stored) => Stored) => ({
    name: prod,
    nth: 2, // 1 回目は最初の読み取り、2 回目は書く直前の読み直し
    change: (state: Record<string, Stored[]>) => {
      state[prod] = state[prod].map((e) => (e.key === KEYS[0] ? change(e) : e));
    },
  });

  it('本番の書き換える行を、最初に読んだ後、書く前に別の値へ変えられた: 本番には何も書かずに止まり、書いた所が無いと分かる', () => {
    const r = harness({ projects: prodWrongValue(), beforeList: changeBeforeRecheck((e) => ({ ...e, value: 'second-diff-value' })) }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    const text = [...r.out, ...r.err].join('\n');
    expect(text).toContain('最初に読んだときから変わっています');
    expect(text).toContain(KEYS[0]);
    expect(text).toContain('本番には何も書かずに止めました');
    expect(text).not.toContain('すでに書き込んで確かめてあります');
    for (const v of ['first-diff', 'second-diff-value']) expect(text).not.toContain(v);
  });

  it.each([
    ['種類が', (e: Stored) => ({ ...e, visibility: 'secret', type: 'sensitive' })],
    ['更新時刻だけが', (e: Stored) => ({ ...e, updatedAt: 99 })],
  ] as [string, (e: Stored) => Stored][])('本番の書き換える行の%s、最初に読んだ後に変えられた: 本番には何も書かずに止まる', (_n, change) => {
    const r = harness({ projects: prodWrongValue(), beforeList: changeBeforeRecheck(change) }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    expect(r.err.join('\n')).toContain('最初に読んだときから変わっています');
  });

  it('変えられなかった: 読み直しを通り、本番を書き換える', () => {
    const r = harness({ projects: prodWrongValue() }, ['--apply']);
    expect(r.exitCode).toBe(0);
    expect(r.patched.map((c) => c.key)).toEqual([KEYS[0]]);
  });

  it('書き換える行があるプロジェクトの、書く直前の読み直しが読めなかった: 何も書かず、書いた所が無いと分かる文で止まる', () => {
    const r = harness({ projects: prodWrongValue(), failListNth: { name: prod, nth: 2 } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('書く直前に読み直せませんでした');
    expect(text).toContain('本番には何も書いていません');
    expect(text).not.toContain('すでに書き込んで確かめてあります');
  });
});

describe('流れ: 外のコマンドが、決めた期限内に終わらない', () => {
  it('書き込みの呼び出しが期限を超えた: 残りは送らず、反映したか分からないと出し、読み戻して比べ、本番には書かない', () => {
    const r = harness({ timeoutPostAt: 0 }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, demo)).toHaveLength(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    // 書き込みの後に、読み戻しの一覧の読み取りがある（書き込みの途中の失敗と同じ道筋）
    expect(sequence(r.calls)).toEqual([`GET list ${demo}`, `GET list ${prod}`, `POST ${demo} ${KEYS[0]}`, `GET list ${demo}`]);
    const text = r.err.join('\n');
    expect(text).toContain('期限内に終わりませんでした');
    expect(text).toContain('書き込めたかどうかは分かりません');
    expect(text).toContain('読み戻して比べた限り');
    expect(text).toContain('本番には書かずに止めました');
  });

  it('読み戻しの一覧の読み取りも期限を超えた: 確かめられていないと出して止まる', () => {
    const r = harness({ timeoutPostAt: 0, timeoutListOf: { name: demo, afterWrite: true } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('確かめられていません');
  });

  it('最初の一覧の読み取りが期限を超えた: 何も書かずに、期限のことだと分かる文で止まる', () => {
    const r = harness({ timeoutListOf: { name: demo } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
    expect(r.err.join('\n')).toContain('期限内に終わりませんでした');
  });

  it('書き込みが止まって、前からあった変数が変わっていないとき: 記録が残ったことを、止める文に出す', () => {
    const r = harness({ failPostAt: { index: 0, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('書き込む前の記録は残してあります');
    expect(readdirSync(r.recordDir)).toEqual(['demo.json']);
  });

  it('ログインの確認が期限を超えた: 入っていないとは言わず、期限のことだと出す', () => {
    const r = harness({ whoamiTimesOut: true });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('期限内に終わりませんでした');
    expect(text).not.toContain('を実行できませんでした');
  });
});

describe('流れ: 書き込みの後の読み戻しで見落とさない異常', () => {
  const demoWithFirst = { [demo]: [other(1), own(KEYS[0], ['production', 'preview'])], [prod]: [other(1)] };

  it('書き込みが途中で失敗した後、前から決めたとおりに入っていた変数が消えていた: 異常として出し、書いていないとは言わない', () => {
    const r = harness(
      {
        projects: demoWithFirst,
        failPostAt: { index: 0, mode: 'exit' },
        afterPost: (state) => {
          state[demo] = state[demo].filter((e) => e.key !== KEYS[0]);
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain(`書き込みの前には決めたとおりに入っていた変数が、読み戻すと、決めたとおりでなくなっています：${KEYS[0]}`);
    const line = r.out.filter((l) => l.startsWith(KEYS[0] + '（デモ')).at(-1) ?? '';
    expect(line).toContain('書き込みの前には決めたとおりに入っていたが、読み戻すと入っていない');
    expect(line).not.toContain('書き込みが途中で止まった');
  });

  it('書き込みが途中で失敗した後、前から決めたとおりに入っていた変数の中身が変わっていた: 異常として出す', () => {
    const r = harness(
      {
        projects: demoWithFirst,
        failPostAt: { index: 0, mode: 'exit' },
        afterPost: (state) => {
          state[demo] = state[demo].map((e) => (e.key === KEYS[0] ? { ...e, value: 'different' } : e));
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('決めたとおりでなくなっています');
  });

  it('送信に失敗した変数が、別の形（Secret）で入っていた: 入れたはずの状態と違うと出す', () => {
    const r = harness(
      {
        failPostAt: { index: 0, mode: 'exit' },
        afterPost: (state) => {
          state[demo].push({ ...own(KEYS[0], ['production', 'preview']), visibility: 'secret' });
        },
      },
      ['--apply'],
    );
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('読み戻した結果が、入れたはずの状態と違います');
  });
});

describe('流れ: 想定外の返事・例外', () => {
  it('作成の返事が JSON の null: 成功と扱わず、1 件目で止まり、読み戻して比べて、本番には書かない', () => {
    const r = harness({ failPostAt: { index: 0, mode: 'null-reply' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, demo)).toHaveLength(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    expect(r.err.join('\n')).toContain('返事の形が想定と違います');
  });

  it('作成の返事が JSON として読めない: 書き込めたか分からないと出し、読み戻して比べて、本番には書かない', () => {
    const r = harness({ failPostAt: { index: 0, mode: 'not-json' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(postsTo(r, demo)).toHaveLength(1);
    expect(postsTo(r, prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('書き込めたかどうかは、この返事からは分かりません');
    expect(text).toContain('JSON として読めませんでした');
    expect(text).toContain('読み戻して比べた限り');
  });

  for (const where of ['list', 'decrypt'] as const) {
    it(`書き込みの後の読み戻し（${where}）の途中で想定外の例外: スタックで落ちず、書いたが確かめられていないと出して、本番には書かない`, () => {
      const r = harness({ throwReadAfterWrite: where }, ['--apply']);
      expect(r.exitCode).toBe(1);
      expect(postsTo(r, prod)).toHaveLength(0);
      const text = r.err.join('\n');
      expect(text).toContain('想定外のエラーが起きました（TypeError）');
      expect(text).toContain('確かめられていません');
      expect(text).not.toMatch(/\bat \S+ \(/);
    });
  }

  it('同じ名前の変数が 2 件以上ある: 値を復号せず、止める行として出す（引数なしなので、何も変えない）', () => {
    const dup = [other(1), { ...own(KEYS[0], ['production']), id: 'id-dup-1' }, { ...own(KEYS[0], ['production']), id: 'id-dup-2' }];
    const r = harness({ projects: { [demo]: dup, [prod]: [other(1)] }, decryptReply: JSON.stringify({}) });
    expect(r.exitCode).toBe(0);
    expect(envCalls(r.calls).filter((c) => c.args[1].includes('/env/id-dup-'))).toHaveLength(0);
    expect(r.out.join('\n')).toContain('同じ名前の変数が 2 件以上あります');
  });

  it('プロジェクトの番号の形が違う: 固定の文を、伏せ字に変えずに出す', () => {
    const r = harness({ projectNumberReply: 'の' });
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('GCP のプロジェクトの番号の形が想定と違います。');
  });

  it('vercel whoami が返した利用者の名前は、後のエラーに混ざっても伏せる', () => {
    const r = harness({ whoamiOut: 'fake-vercel-user\n\n', policyFails: 'Error: denied for fake-vercel-user' });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('***');
    expect(text).not.toContain('fake-vercel-user');
  });

  it('一時フォルダを消せない: 書き込みの結果は隠さず、消せなかったことだけを、パスを出さずに知らせる', () => {
    fsFault.rmFails = true;
    const r = harness({}, ['--apply']);
    expect(r.exitCode).toBe(0);
    const text = r.err.join('\n');
    expect(text).toContain('vercel-env- で始まるフォルダ');
    // 上の確かめが意味を持つよう、エラーの本文に、ユーザー名が本当に入っていることも確かめる
    expect(FAKE_RM_ERROR).toContain('fake-os-user');
    expect(text).not.toContain('fake-os-user');
  });
});

describe('流れ: 後に書く物が無いプロジェクトは、書かずに止めた先に入れない', () => {
  it('デモで止まり、本番は全部入っている: 本番に書く物は残っていないので、「本番には書かずに止めました」と出さない', () => {
    const r = harness({ projects: { [demo]: [other(1)], [prod]: withOwn(['production']) }, failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).not.toContain('本番には');
  });

  it('デモで止まり、本番にも書く物がある: 「本番には書かずに止めました」と出す', () => {
    const r = harness({ failPostAt: { index: 1, mode: 'exit' } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.err.join('\n')).toContain('本番には書かずに止めました');
  });
});

describe('流れ: 伏せる処理は、外から取った文字列だけにかける', () => {
  it('識別子が固定の案内文の一部と重なっても、案内文は伏せ字にならない（手で消すファイルの名前が読める）', () => {
    // 利用者の名前が json だと、識別子として伏せる対象になる。固定の案内の demo.json の json が *** になってはいけない
    const dir = mkdtempSync(join(tmpdir(), 'fake-rec-'));
    recordDirs.push(dir);
    writeFileSync(join(dir, 'demo.json'), 'not json');
    const r = harness({ whoamiOut: 'json\n', recordDir: dir }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('demo.json');
    expect(text).not.toContain('***');
  });

  it('同じ識別子が、外のコマンドの標準エラーに混ざったときは、伏せる', () => {
    const r = harness({ whoamiOut: 'json\n', policyFails: 'Error: denied for json' }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('denied for ***');
    expect(text).not.toContain('denied for json');
  });
});

describe('流れ: 想定外の例外', () => {
  it('Stop に包まれていない所で想定外の例外が出ても、スタックトレースやパスを出さず、種類だけを添えた文で、失敗で終わる', () => {
    const r = harness({ throwOnWhoami: true }, ['--apply']);
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('想定外のエラーが起きました（TypeError）');
    expect(text).not.toContain('fake-os-user');
    expect(text).not.toContain('    at ');
    expect(r.posted).toHaveLength(0);
  });
});
