import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { execute, type Run } from './vercel-env-flow';

// 外のコマンド（vercel と gcloud）を、状態を持つ作り物に差し替えて、流れの全体を動かす。
// 本物の Vercel には 3 つの変数がもう入っていて、書き込みの道筋を本物で動かせないため。
// 値は、ひと目で作り物と分かる物にする（実在の識別子を書かない）
const IDS = {
  GCP_PROJECT_ID: 'fake-gcp-project',
  APP_SA_EMAIL: 'fake-app-sa@fake-gcp-project.iam.gserviceaccount.com',
  VERCEL_TEAM_SLUG: 'fake-team',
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
type Call = { cmd: string; args: string[]; body?: Record<string, unknown> };
type PostFailure = 'exit' | 'error-body' | 'failed-list';

type Options = {
  // プロジェクト名 → 入っている変数。省くと、前からある無関係な変数だけ
  projects?: Record<string, Stored[]>;
  // N 件目（0 始まり、全プロジェクト通しの書き込みの番号）の書き込みを失敗させる
  failPostAt?: { index: number; mode: PostFailure };
  // 書き込みのたびに、前からあった変数を変える（API の挙動が想定と違う場合）
  touchOtherOnPost?: boolean;
  // 失敗した書き込みの後の、一覧の読み取りを失敗させる
  failReadAfterFailure?: boolean;
  // アプリの SA の許可の一覧。省くと、実際の入れる先と同じ相手だけが入った一覧
  policy?: unknown;
  failPolicyRead?: boolean;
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
  const initial = options.projects ?? { [IDS.VERCEL_DEMO_PROJECT]: [other(1)], [IDS.VERCEL_PROD_PROJECT]: [other(1)] };
  for (const [name, list] of Object.entries(initial)) state[name] = list.map((e) => ({ ...e, target: [...e.target] }));
  let posts = 0;
  let failed = false;
  const ok = (stdout = ''): Run => ({ ok: true, stdout, stderr: '' });
  const ng = (stderr = 'Error: fake failure'): Run => ({ ok: false, stdout: '', stderr });

  const run = (cmd: string, args: string[], opts: { cwd?: string } = {}): Run => {
    const call: Call = { cmd, args };
    calls.push(call);
    if (cmd === 'vercel' && args[0] === 'whoami') return ok('fake-user\n');
    if (cmd === 'vercel' && args[0] === 'api') {
      const path = args[1];
      const m = /^\/v10\/projects\/([^/]+)\/env$/.exec(path);
      const post = args.includes('-X');
      if (m && post) {
        // 本文は、呼び出しの時点で、作業のフォルダから読む（呼び出しの後には消える）
        const body = JSON.parse(readFileSync(join(opts.cwd as string, args[args.indexOf('--input') + 1]), 'utf8'));
        call.body = body;
        const index = posts++;
        if (options.failPostAt?.index === index) {
          failed = true;
          if (options.failPostAt.mode === 'exit') return ng('Error: fake post failure');
          if (options.failPostAt.mode === 'error-body') return ok(JSON.stringify({ error: { code: 'fake' } }));
          return ok(JSON.stringify({ failed: [{ error: { key: body.key, code: 'fake_code', value: 'x' } }] }));
        }
        const list = state[m[1]];
        list.push({ id: `id-new-${index}`, key: body.key as string, value: body.value as string, type: body.type as string, visibility: body.visibility as string, target: body.target as string[], updatedAt: 3 });
        if (options.touchOtherOnPost) list[0].updatedAt += 1;
        return ok(JSON.stringify({ created: {}, failed: [] }));
      }
      if (m) {
        if (failed && options.failReadAfterFailure) return ng('Error: fake read failure');
        return ok(JSON.stringify({ envs: state[m[1]].map((e) => ({ ...e, value: 'ciphertext' })) }));
      }
      const d = /^\/v1\/projects\/([^/]+)\/env\/([^/]+)$/.exec(path);
      if (d) return ok(JSON.stringify({ value: state[d[1]].find((e) => e.id === d[2])?.value }));
    }
    if (cmd === 'gcloud' && args[0] === 'auth') return ok('fake@example.invalid\n');
    if (cmd === 'gcloud' && args[0] === 'projects') return ok(`${PROJECT_NUMBER}\n`);
    if (cmd === 'gcloud' && args[1] === 'service-accounts') {
      if (options.failPolicyRead) return ng('Error: fake policy failure');
      return ok(JSON.stringify(options.policy ?? policyOf(IDS.VERCEL_PROD_PROJECT, IDS.VERCEL_DEMO_PROJECT)));
    }
    if (cmd === 'gcloud' && args[0] === 'iam') return ok('ACTIVE\n');
    throw new Error(`作り物が知らない呼び出し: ${cmd} ${args[0]}`);
  };

  const exitCode = execute({ run, env: { ...IDS, ...envOver }, argv, log: (l) => out.push(l), error: (l) => err.push(l) });
  const posted = calls.filter((c) => c.body);
  return { exitCode, calls, posted, out, err, state };
}

const projectOf = (c: Call) => c.args[1].split('/')[3];
// 呼び出しを、順番が読める短い文字列にする。変数 1 件ごとの値の復号は、順番の確かめに要らないので除く
const sequence = (calls: Call[]) =>
  calls
    .filter((c) => c.cmd === 'vercel' && c.args[0] === 'api' && c.args[1].startsWith('/v10/'))
    .map((c) => (c.body ? `POST ${projectOf(c)} ${c.body.key}` : `GET list ${projectOf(c)}`));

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
      ...KEYS.map((k) => `POST ${prod} ${k}`),
      `GET list ${prod}`,
    ]);
    expect(r.posted.map((c) => c.body)).toEqual([
      ...KEYS.map((k) => ({ key: k, value: VALUES[k], type: 'encrypted', visibility: 'config', target: ['production', 'preview'] })),
      ...KEYS.map((k) => ({ key: k, value: VALUES[k], type: 'encrypted', visibility: 'config', target: ['production'] })),
    ]);
    // 送り先と、送り方（チームの指定、POST、本文のファイル）
    for (const c of r.posted) {
      expect(c.args).toEqual(['api', `/v10/projects/${projectOf(c)}/env`, '--scope', IDS.VERCEL_TEAM_SLUG, '-X', 'POST', '--input', 'body.json']);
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

describe('流れ: 止まる', () => {
  it('どこかに食い違いがある: 書き込みが 0 回で、失敗で終わる', () => {
    const wrong = withOwn(['production']);
    wrong[1] = { ...wrong[1], value: 'different' };
    const r = harness({ projects: { [demo]: withOwn(['production', 'preview']), [prod]: wrong } }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted).toHaveLength(0);
  });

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
    const r = harness({ failPostAt: { index: 1, mode: 'exit' }, failReadAfterFailure: true }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(r.posted.filter((c) => projectOf(c) === prod)).toHaveLength(0);
    const text = r.err.join('\n');
    expect(text).toContain('Vercel への書き込みの呼び出しに失敗しました');
    expect(text).toContain('確かめられていません');
    expect(text).toContain('本番には書かずに止めました');
  });
});

describe('流れ: 入れる先の照合', () => {
  const misentries: [string, Record<string, string>][] = [
    ['本番とデモに同じ名前', { VERCEL_DEMO_PROJECT: prod }],
    ['存在しない名前', { VERCEL_PROD_PROJECT: 'fake-missing-app' }],
    ['本番とデモが逆', { VERCEL_PROD_PROJECT: demo, VERCEL_DEMO_PROJECT: prod }],
    ['チームにある別のプロジェクトの名前', { VERCEL_PROD_PROJECT: 'fake-other-app' }],
  ];
  const vercelApiCalls = (calls: Call[]) => calls.filter((c) => c.cmd === 'vercel' && c.args[0] === 'api');
  for (const [label, over] of misentries) {
    for (const argv of [[], ['--apply']]) {
      it(`3 つがまだ無い状態で、${label}: ${argv.length === 0 ? '引数なし' : '--apply'} でも、変数の一覧を読む前に止まり、書き込みも無く、失敗で終わる`, () => {
        const r = harness({}, argv, over);
        expect(r.exitCode).toBe(1);
        expect(r.posted).toHaveLength(0);
        // Vercel の変数の一覧を読むより前に止まる（vercel api の呼び出しが 0 回）
        expect(vercelApiCalls(r.calls)).toHaveLength(0);
      });
    }
  }

  it('本番とデモが逆のときは、逆に書いていると分かる文で止まる', () => {
    const r = harness({}, [], { VERCEL_PROD_PROJECT: demo, VERCEL_DEMO_PROJECT: prod });
    expect(r.err.join('\n')).toContain('逆');
  });

  it('止めるときの文に、プロジェクト名やチームの slug を載せない', () => {
    const r = harness({}, [], { VERCEL_PROD_PROJECT: 'fake-missing-app' });
    const text = r.err.join('\n');
    for (const name of [demo, prod, 'fake-missing-app', IDS.VERCEL_TEAM_SLUG]) expect(text).not.toContain(name);
  });

  it('許可の一覧を読めない: 変数の一覧を読む前に、失敗で終わる', () => {
    const r = harness({ failPolicyRead: true }, ['--apply']);
    expect(r.exitCode).toBe(1);
    expect(vercelApiCalls(r.calls)).toHaveLength(0);
  });

  it('APP_SA_EMAIL が無い、または形が違う: 外のコマンドを呼ばずに失敗で終わる', () => {
    for (const v of [undefined, 'not-an-email', 'fake-app-sa@fake-gcp-projectXiamXgserviceaccountXcom']) {
      const r = harness({}, [], { APP_SA_EMAIL: v });
      expect(r.exitCode).toBe(1);
      expect(r.calls).toHaveLength(0);
    }
  });
});
