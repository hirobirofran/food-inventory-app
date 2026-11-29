import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execute, type Run } from './vercel-env-flow';

// 本文のファイルを書く所が失敗したときの動きを確かめるため、writeFileSync を、指定した回で失敗させられる物に差し替える。
// 本物のファイル操作の失敗（ディスクの空き、他のプロセスによるロック）は、テストでは起こせないため
const fsFault = vi.hoisted(() => ({ failAt: -1, count: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (fsFault.failAt === fsFault.count++) {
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
});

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
// unexpected は、返事の形が想定と違い（failed の中身が null）、ファイル操作でも Stop でもない例外が出る場合
type PostFailure = 'exit' | 'error-body' | 'failed-list' | 'unexpected';

type Options = {
  // プロジェクト名 → 入っている変数。省くと、前からある無関係な変数だけ
  projects?: Record<string, Stored[]>;
  // N 件目（0 始まり、全プロジェクト通しの書き込みの番号）の書き込みを失敗させる
  failPostAt?: { index: number; mode: PostFailure };
  // 書き込みのたびに、前からあった変数を変える（API の挙動が想定と違う場合）
  touchOtherOnPost?: boolean;
  // 1 件でも書き込んだ後（失敗した書き込みを含む）の、一覧の読み取り、または値の復号を、失敗させる（書き込みは成功していてよい）
  failReadAfterWrite?: 'list' | 'decrypt';
  // 値の復号の API が返す本文（JSON の文字列）。省くと、入っている値を返す
  decryptReply?: string;
  // 書き込みで入る変数の visibility。省くと、送ったとおり。secret を指定すると、読み戻した種類が違う
  storedVisibility?: string;
  // 書き込みの返事は成功だが、読み戻すと入っていない変数の名前
  dropStored?: string[];
  // vercel whoami の失敗の標準エラー。指定すると、ログインの確認が失敗する
  whoamiFails?: string;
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
  const ok = (stdout = ''): Run => ({ ok: true, stdout, stderr: '' });
  const ng = (stderr = 'Error: fake failure'): Run => ({ ok: false, stdout: '', stderr });

  const run = (cmd: string, args: string[], opts: { cwd?: string } = {}): Run => {
    const call: Call = { cmd, args };
    calls.push(call);
    if (args[0] === '--version') return options.versionFails ? ng('Error: fake not found') : ok('fake 1.0\n');
    if (cmd === 'vercel' && args[0] === 'whoami') return options.whoamiFails ? ng(options.whoamiFails) : ok('fake-user\n');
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
          if (options.failPostAt.mode === 'exit') return ng('Error: fake post failure');
          if (options.failPostAt.mode === 'error-body') return ok(JSON.stringify({ error: { code: 'fake' } }));
          if (options.failPostAt.mode === 'unexpected') return ok(JSON.stringify({ failed: [null] }));
          return ok(JSON.stringify({ failed: [{ error: { key: body.key, code: 'fake_code', value: 'x' } }] }));
        }
        const list = state[m[1]];
        if (options.dropStored?.includes(body.key as string)) return ok(JSON.stringify({ created: {}, failed: [] }));
        const visibility = options.storedVisibility ?? (body.visibility as string);
        list.push({ id: `id-new-${index}`, key: body.key as string, value: body.value as string, type: body.type as string, visibility, target: body.target as string[], updatedAt: 3 });
        if (options.touchOtherOnPost) list[0].updatedAt += 1;
        return ok(JSON.stringify({ created: {}, failed: [] }));
      }
      if (m) {
        if (posts > 0 && options.failReadAfterWrite === 'list') return ng('Error: fake read failure');
        return ok(JSON.stringify({ envs: state[m[1]].map((e) => ({ ...e, value: 'ciphertext' })) }));
      }
      const d = /^\/v1\/projects\/([^/]+)\/env\/([^/]+)$/.exec(path);
      if (d) {
        if (posts > 0 && options.failReadAfterWrite === 'decrypt') return ng('Error: fake decrypt failure');
        if (options.decryptReply !== undefined) return ok(options.decryptReply);
        return ok(JSON.stringify({ value: state[d[1]].find((e) => e.id === d[2])?.value }));
      }
    }
    if (cmd === 'gcloud' && args[0] === 'auth') return ok(options.accountList ?? 'fake@example.invalid\n');
    if (cmd === 'gcloud' && args[0] === 'projects') return ok(`${PROJECT_NUMBER}\n`);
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

  const exitCode = execute({ run, env: { ...IDS, ...envOver }, argv, log: (l) => out.push(l), error: (l) => err.push(l) });
  const posted = calls.filter((c) => c.body);
  return { exitCode, calls, posted, out, err, state };
}

const projectOf = (c: Call) => c.args[1].split('/')[3];
const postsTo = (r: { posted: Call[] }, name: string) => r.posted.filter((c) => projectOf(c) === name);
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

  it('チームの名前だけが違う: 書き間違いと分かる文で、変数の一覧を読む前に止まる（名前は載せない）', () => {
    const r = harness({}, ['--apply'], { VERCEL_TEAM_SLUG: 'fake-typo-team' });
    expect(r.exitCode).toBe(1);
    const text = r.err.join('\n');
    expect(text).toContain('VERCEL_TEAM_SLUG');
    expect(text).not.toContain('読み解けません');
    expect(text).not.toContain('fake-typo-team');
    expect(vercelApiCalls(r.calls)).toHaveLength(0);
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
