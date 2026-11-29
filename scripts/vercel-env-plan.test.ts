import { describe, expect, it } from 'vitest';
import {
  checkProjectsDiffer,
  createFailures,
  diffUntouched,
  isOwnConfigShape,
  parseArgs,
  pickErrorLine,
  planEnvs,
  readEnvList,
  type ExistingEnv,
  type WantedEnv,
} from './vercel-env-plan';

// テストの値は、ひと目で作り物と分かる物にする（実在の識別子を書かない）
const wanted: WantedEnv[] = [
  { key: 'FAKE_A', value: 'value-a', target: ['production'] },
  { key: 'FAKE_B', value: 'value-b', target: ['production'] },
];

const existing = (over: Partial<ExistingEnv> & { key: string }): ExistingEnv => ({
  id: `id-${over.key}`,
  type: 'encrypted',
  visibility: 'config',
  target: ['production'],
  updatedAt: 1,
  value: over.key === 'FAKE_A' ? 'value-a' : 'value-b',
  ...over,
});

describe('planEnvs', () => {
  it('名前がどれも無ければ、全部作る', () => {
    const plan = planEnvs(wanted, []);
    expect(plan.map((d) => d.action)).toEqual(['create', 'create']);
  });

  it('入れる先・種類・値が同じなら、そのままにする', () => {
    const plan = planEnvs(wanted, [existing({ key: 'FAKE_A' }), existing({ key: 'FAKE_B' })]);
    expect(plan.map((d) => d.action)).toEqual(['keep', 'keep']);
  });

  it('visibility の項目が無い Config も、そのままにする', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', visibility: undefined })]);
    expect(plan[0].action).toBe('keep');
  });

  it('入れる先の並びが違うだけなら、そのままにする', () => {
    const w = [{ key: 'FAKE_A', value: 'value-a', target: ['production', 'preview'] }];
    const plan = planEnvs(w, [existing({ key: 'FAKE_A', target: ['preview', 'production'] })]);
    expect(plan[0].action).toBe('keep');
  });

  it('一部だけ入っているときは、入っていない物だけ作る', () => {
    const plan = planEnvs(wanted, [existing({ key: 'FAKE_A' })]);
    expect(plan.map((d) => d.action)).toEqual(['keep', 'create']);
  });

  // 直さずに止まるべき食い違い。直す操作は上書きになり、今ある変数を壊しうるため
  const conflicts: [string, Partial<ExistingEnv>][] = [
    ['値が違う', { value: 'other' }],
    ['値を読めない', { value: undefined }],
    ['入れる先が多い', { target: ['production', 'preview'] }],
    ['入れる先が足りない', { target: [] }],
    ['入れる先が違う', { target: ['development'] }],
    ['Secret（sensitive）', { type: 'sensitive', visibility: 'secret', value: undefined }],
    ['Secret（visibility だけ secret）', { visibility: 'secret' }],
    ['plain', { type: 'plain', visibility: undefined }],
    ['ブランチの指定あり', { gitBranch: 'some-branch' }],
    ['カスタム環境あり', { customEnvironmentIds: ['env-x'] }],
  ];

  it.each(conflicts)('%s なら、食い違いにする', (_name, over) => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', ...over })]);
    expect(plan[0].action).toBe('conflict');
  });

  it('カスタム環境が空の配列なら、そのままにする', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', customEnvironmentIds: [] })]);
    expect(plan[0].action).toBe('keep');
  });

  it('同じ名前が 2 件以上あれば、食い違いにする', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A' }), existing({ key: 'FAKE_A', id: 'other-id' })]);
    expect(plan[0].action).toBe('conflict');
  });

  it('食い違いの理由に、値を含めない', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', value: 'existing-fake-value' })]);
    expect(JSON.stringify(plan)).not.toContain('existing-fake-value');
    expect(JSON.stringify(plan)).not.toContain('value-a');
  });

  it('関係の無い名前は、判断に影響しない', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'UNRELATED', type: 'sensitive', value: undefined })]);
    expect(plan[0].action).toBe('create');
  });
});

// 復号して値を読むかもこれで決まるので、判断（planEnvs）と別に確かめる
describe('isOwnConfigShape', () => {
  it.each([
    ['encrypted の Config', { type: 'encrypted', visibility: 'config' }],
    ['visibility の項目が無い encrypted', { type: 'encrypted', visibility: undefined }],
    ['visibility が null の encrypted', { type: 'encrypted', visibility: null }],
  ])('%s は、入れる形にする', (_name, e) => {
    expect(isOwnConfigShape(e)).toBe(true);
  });

  it.each([
    ['Secret（sensitive）', { type: 'sensitive', visibility: 'secret' }],
    ['Secret（visibility だけ secret）', { type: 'encrypted', visibility: 'secret' }],
    ['plain の Config', { type: 'plain', visibility: 'config' }],
    ['plain', { type: 'plain', visibility: undefined }],
  ])('%s は、入れる形にしない', (_name, e) => {
    expect(isOwnConfigShape(e)).toBe(false);
  });
});

describe('diffUntouched', () => {
  const before = [existing({ key: 'UNRELATED' }), existing({ key: 'FAKE_A' })];

  it('今回入れる名前以外が同じなら、差は無い', () => {
    const after = [...before, existing({ key: 'FAKE_B', id: 'new' })];
    expect(diffUntouched(before, after, ['FAKE_A', 'FAKE_B'])).toEqual([]);
  });

  it('更新時刻が変わっていたら、差として返す', () => {
    const after = [existing({ key: 'UNRELATED', updatedAt: 2 }), before[1]];
    expect(diffUntouched(before, after, ['FAKE_A'])).toEqual(['UNRELATED']);
  });

  it('消えた変数も、差として返す', () => {
    expect(diffUntouched(before, [before[1]], ['FAKE_A'])).toEqual(['UNRELATED']);
  });

  it('増えた変数も、差として返す', () => {
    const after = [...before, existing({ key: 'ADDED', id: 'new' })];
    expect(diffUntouched(before, after, ['FAKE_A'])).toEqual(['ADDED']);
  });

  it('入れる名前の変数の変化は、見ない', () => {
    const after = [before[0], existing({ key: 'FAKE_A', updatedAt: 9 })];
    expect(diffUntouched(before, after, ['FAKE_A'])).toEqual([]);
  });
});

describe('diffUntouched の比べる項目', () => {
  const before = [existing({ key: 'UNRELATED' })];

  // 更新時刻が変わらなくても、ほかの項目が変わっていれば差にする
  const changes: [string, Partial<ExistingEnv>][] = [
    ['入れる先', { target: ['production', 'preview'] }],
    ['type', { type: 'sensitive' }],
    ['visibility', { visibility: 'secret' }],
    ['ブランチ', { gitBranch: 'some-branch' }],
    ['カスタム環境', { customEnvironmentIds: ['env-x'] }],
  ];

  it.each(changes)('%s だけが変わっても、差として返す', (_name, over) => {
    const after = [existing({ key: 'UNRELATED', ...over })];
    expect(diffUntouched(before, after, [])).toEqual(['UNRELATED']);
  });

  it('カスタム環境が、項目なしと空の配列の違いだけなら、差にしない', () => {
    const after = [existing({ key: 'UNRELATED', customEnvironmentIds: [] })];
    expect(diffUntouched(before, after, [])).toEqual([]);
  });
});

describe('checkProjectsDiffer', () => {
  it('本番とデモの名前が違えば、通す', () => {
    expect(checkProjectsDiffer('fake-prod', 'fake-demo')).toEqual({ ok: true });
  });

  it('本番とデモの名前が同じなら、止める', () => {
    expect(checkProjectsDiffer('fake-same', 'fake-same').ok).toBe(false);
  });
});

describe('parseArgs', () => {
  it('引数が無ければ、確かめるだけ', () => {
    expect(parseArgs([])).toEqual({ ok: true, apply: false });
  });

  it('--apply だけなら、書き込む', () => {
    expect(parseArgs(['--apply'])).toEqual({ ok: true, apply: true });
  });

  it.each([[['--aply']], [['--check']], [['--apply', '--apply']], [['--apply', 'extra']], [['apply']]])(
    '%j は受け付けない',
    (args) => {
      expect(parseArgs(args)).toEqual({ ok: false });
    },
  );
});

describe('readEnvList', () => {
  const raw = { id: 'id-1', key: 'FAKE_A', type: 'encrypted', visibility: 'config', target: ['production'], updatedAt: 1, value: 'cipher' };

  it('envs をそろえて返し、一覧の value は写さない', () => {
    const r = readEnvList({ envs: [raw] });
    expect(r).toEqual({ ok: true, envs: [{ ...existing({ key: 'FAKE_A', id: 'id-1' }), value: undefined }] });
  });

  it('target が文字列なら、配列にそろえる', () => {
    const r = readEnvList({ envs: [{ ...raw, target: 'production' }] });
    expect(r.ok && r.envs[0].target).toEqual(['production']);
  });

  it('次のページが無いことが分かれば、読める', () => {
    expect(readEnvList({ envs: [raw], pagination: { count: 1, next: null, prev: null } }).ok).toBe(true);
  });

  it('次のページがあれば、止める', () => {
    expect(readEnvList({ envs: [raw], pagination: { count: 1, next: 123, prev: null } }).ok).toBe(false);
  });

  it('読めない Production の変数があれば、止める', () => {
    expect(readEnvList({ envs: [raw], hiddenProductionEnvCount: 1 }).ok).toBe(false);
  });

  it.each([[''], ['a/b'], ['a?b'], ['a b']])('ID が %j の形なら、止める', (id) => {
    expect(readEnvList({ envs: [{ ...raw, id }] }).ok).toBe(false);
  });

  it('ID が文字列でなければ、止める', () => {
    expect(readEnvList({ envs: [{ ...raw, id: undefined }] }).ok).toBe(false);
  });

  it('envs が無ければ、止める', () => {
    expect(readEnvList({ key: 'FAKE_A' }).ok).toBe(false);
    expect(readEnvList(null).ok).toBe(false);
  });
});

describe('createFailures', () => {
  it('failed が空なら、失敗は無い', () => {
    expect(createFailures({ created: [], failed: [] })).toEqual([]);
  });

  it('failed の名前とコードだけを返し、値は返さない', () => {
    const r = createFailures({ failed: [{ error: { code: 'FAKE_CODE', message: 'm', key: 'FAKE_A', value: 'secret-fake-value' } }] });
    expect(r).toEqual(['FAKE_A（FAKE_CODE）']);
    expect(JSON.stringify(r)).not.toContain('secret-fake-value');
  });

  it('key が無ければ envVarKey を使う', () => {
    expect(createFailures({ failed: [{ error: { code: 'C', message: 'm', envVarKey: 'FAKE_B' } }] })).toEqual(['FAKE_B（C）']);
  });

  it('返事が error なら、失敗にする', () => {
    expect(createFailures({ error: { code: 'C', message: 'm' } })).toHaveLength(1);
  });
});

describe('pickErrorLine', () => {
  it('< で始まる行を除き、Error の行を選ぶ', () => {
    expect(pickErrorLine('<hint v="1" />\r\nError: Not found. (404)\n')).toBe('Error: Not found. (404)');
  });

  it('Error の行が無ければ、最初の空でない行を選ぶ', () => {
    expect(pickErrorLine('\n  something failed\nmore\n')).toBe('something failed');
  });

  it('何も無ければ、空にする', () => {
    expect(pickErrorLine('')).toBe('');
  });
});
