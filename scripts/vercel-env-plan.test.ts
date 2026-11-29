import { describe, expect, it } from 'vitest';
import { diffUntouched, planEnvs, type ExistingEnv, type WantedEnv } from './vercel-env-plan';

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
