import { describe, expect, it } from 'vitest';
import {
  buildRecord,
  checkBorrowers as checkBorrowersText,
  checkProjectsDiffer,
  checkWifResourceUsable,
  createFailures,
  describeKind,
  diffOwnRows,
  diffUntouched,
  editFailures,
  envEditPath,
  envValuePath,
  isOwnConfigShape,
  isRecord,
  meaningfulLines,
  needsValue,
  parseArgs,
  parseJson,
  parseRecord,
  pickErrorLine,
  planEnvs,
  readEnvList,
  redact,
  writePlan,
  type Check,
  type ExistingEnv,
  type WantedEnv,
} from './vercel-env-plan';

// 止める理由の取り出し（止まらないときは空）
const reason = (r: Check) => (r.ok ? '' : r.reason);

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

  // 書き換える物。同じ名前が 1 件だけで、Config で、入れる先が入れる所の中だけで、値を読めて、値か入れる先が違う
  const wantsTwo = [{ key: 'FAKE_A', value: 'value-a', target: ['production', 'preview'] }];
  const updates: [string, Partial<ExistingEnv>, string][] = [
    ['値が違う', { value: 'other', target: ['production', 'preview'] }, '値が違います'],
    ['入れる先が足りない', { target: ['production'] }, '入れる先が違います'],
    ['値も入れる先も違う', { value: 'other', target: ['preview'] }, '値と入れる先が違います'],
  ];
  it.each(updates)('%s なら、その行を ID で指して書き換える', (_name, over, why) => {
    const plan = planEnvs(wantsTwo, [existing({ key: 'FAKE_A', id: 'id-a', ...over })]);
    expect(plan[0]).toEqual({ key: 'FAKE_A', action: 'update', id: 'id-a', reason: why });
  });

  // 止まる物。書き換えてよいと言い切れない。理由ごとに 1 つ
  const stops: [string, Partial<ExistingEnv>, string][] = [
    ['値を読めない', { value: undefined }, '値を読めないため、同じか確かめられません'],
    ['入れる先が外にもある（Preview が多い）', { target: ['production', 'preview'] }, '入れる所の外が含まれます'],
    ['入れる先が外だけ', { target: ['development'] }, '入れる所の外が含まれます'],
    ['入れる先が空', { target: [] }, '入れる先を読めません'],
    ['Secret（sensitive）', { type: 'sensitive', visibility: 'secret', value: undefined }, '種類が Config ではありません'],
    ['Secret（visibility だけ secret）', { visibility: 'secret' }, '種類が Config ではありません'],
    ['古い形の secret', { type: 'secret', visibility: undefined, value: undefined }, '種類が Config ではありません'],
    ['plain', { type: 'plain', visibility: undefined }, 'encrypted の Config'],
    ['ブランチの指定あり', { gitBranch: 'some-branch' }, 'ブランチの指定があります'],
    ['カスタム環境あり', { customEnvironmentIds: ['env-x'] }, 'カスタム環境が指定されています'],
  ];
  it.each(stops)('%s なら、止める。確かめる行は、その変数の ID だけ', (_name, over, why) => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', id: 'id-a', ...over })]);
    expect(plan[0]).toMatchObject({ action: 'stop', ids: ['id-a'] });
    expect(JSON.stringify(plan[0])).toContain(why);
  });

  it('カスタム環境が空の配列なら、そのままにする', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', customEnvironmentIds: [] })]);
    expect(plan[0].action).toBe('keep');
  });

  it('同じ名前が 2 件以上あれば、2 件とも中身が決めたとおりでも、止める', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', id: 'id-1' }), existing({ key: 'FAKE_A', id: 'id-2' })]);
    expect(plan[0]).toMatchObject({ action: 'stop', ids: ['id-1', 'id-2'] });
  });

  it('止める行と書き換える行は、入れる変数と同じ名前の変数だけ（ほかの名前の変数は、中身が違っても、種類が違っても入らない）', () => {
    const plan = planEnvs(wanted, [
      existing({ key: 'FAKE_A', id: 'id-a', value: 'other' }),
      existing({ key: 'FAKE_UNRELATED', id: 'id-x', value: 'other' }),
      existing({ key: 'FAKE_UNRELATED_2', id: 'id-y', type: 'plain', visibility: undefined }),
      existing({ key: 'FAKE_B_LIKE', id: 'id-z' }),
    ]);
    const ids = plan.flatMap((d) => (d.action === 'update' ? [d.id] : d.action === 'stop' ? d.ids : []));
    expect(ids).toEqual(['id-a']);
  });

  it('plain の止める理由は、画面で Config と表示される物でも、画面と食い違わない文で出す', () => {
    const reasonOf = (over: Partial<ExistingEnv>) => {
      const d = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', ...over })])[0];
      return d.action === 'stop' ? d.reason : '';
    };
    expect(reasonOf({ type: 'plain', visibility: 'config' })).not.toContain('Config ではありません');
    expect(reasonOf({ type: 'plain', visibility: 'config' })).toContain('encrypted の Config');
    expect(reasonOf({ type: 'sensitive', visibility: 'secret', value: undefined })).toContain('Config ではありません');
  });

  it('理由に、値を含めない', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'FAKE_A', value: 'existing-fake-value' })]);
    expect(JSON.stringify(plan)).not.toContain('existing-fake-value');
    expect(JSON.stringify(plan)).not.toContain('value-a');
  });

  it('関係の無い名前は、判断に影響しない', () => {
    const plan = planEnvs([wanted[0]], [existing({ key: 'UNRELATED', type: 'sensitive', value: undefined })]);
    expect(plan[0].action).toBe('create');
  });
});

describe('needsValue（値を復号して読む行か）', () => {
  const w: WantedEnv[] = [{ key: 'FAKE_A', value: 'value-a', target: ['production', 'preview'] }];
  const row = (over: Partial<ExistingEnv> = {}) => existing({ key: 'FAKE_A', id: 'id-a', target: ['production', 'preview'], ...over });

  it('書き換えてよい形で、同じ名前が 1 件だけの行は、読む', () => {
    const e = row();
    expect(needsValue(w, [e], e)).toBe(true);
  });

  // 判断が値を見ずに止める行は、読まない。判断（planEnvs）と同じ決まりを使っているので、止める理由が増えても、読まない行も同じに増える
  it.each([
    ['ブランチの指定がある', { gitBranch: 'some-branch' }],
    ['カスタム環境がある', { customEnvironmentIds: ['env-x'] }],
    ['入れる先が外にもある', { target: ['production', 'preview', 'development'] }],
    ['Secret', { type: 'sensitive', visibility: 'secret' }],
    ['plain', { type: 'plain', visibility: undefined }],
  ])('%s 行は、読まない', (_name, over) => {
    const e = row(over);
    expect(needsValue(w, [e], e)).toBe(false);
  });

  it('同じ名前が 2 件ある行は、読まない', () => {
    const [a, b] = [row({ id: 'id-1' }), row({ id: 'id-2' })];
    expect(needsValue(w, [a, b], a)).toBe(false);
  });

  it('入れる変数と別の名前の行は、読まない', () => {
    const e = existing({ key: 'FAKE_OTHER', target: ['production', 'preview'] });
    expect(needsValue(w, [e], e)).toBe(false);
  });
});

// 書き換えてよい形かの判断（planEnvs と needsValue）が使う。別に確かめる
describe('writePlan（全プロジェクトの判断から、書く物の一覧を作る）', () => {
  const two: WantedEnv[] = [wanted[0], wanted[1]];
  const project = (label: string, existingRows: ExistingEnv[]) => ({ label, wanted: two, plan: planEnvs(two, existingRows) });

  it('create は書く物に入り、keep は入らない。update は、判断が決めた行の ID を持つ', () => {
    const p = project('デモ', [existing({ key: 'FAKE_A', id: 'id-a', value: 'other' })]);
    expect(p.plan.map((d) => d.action)).toEqual(['update', 'create']);
    const r = writePlan([p]);
    expect(r.ok && r.ready[0].items).toEqual([{ want: two[0], updateId: 'id-a' }, { want: two[1] }]);
    const kept = project('デモ', [existing({ key: 'FAKE_A', value: 'value-a' }), existing({ key: 'FAKE_B', value: 'value-b' })]);
    const rk = writePlan([kept]);
    expect(rk.ok && rk.ready[0].items).toEqual([]);
  });

  it('止まる変数が 1 つでもあれば、書く物は返さず、止まる変数の名前（プロジェクトの名前付き）を返す', () => {
    const stopping = project('デモ', [existing({ key: 'FAKE_A', id: 'id-1' }), existing({ key: 'FAKE_A', id: 'id-2' })]);
    expect(writePlan([stopping])).toEqual({ ok: false, stopped: ['デモの FAKE_A'] });
  });

  it('どれかのプロジェクトで止まれば、止まらないプロジェクトの書く物も返さない（全部書くか、どこにも書かない）', () => {
    const fine = project('デモ', []);
    const stopping = project('本番', [existing({ key: 'FAKE_B', id: 'id-1' }), existing({ key: 'FAKE_B', id: 'id-2' })]);
    expect(writePlan([fine, stopping])).toEqual({ ok: false, stopped: ['本番の FAKE_B'] });
  });

  it('止まるものが無ければ、プロジェクトごとの書く物を、元の並びで返し、プロジェクトの項目もそのまま持つ', () => {
    const r = writePlan([project('デモ', []), project('本番', [existing({ key: 'FAKE_A', value: 'value-a' }), existing({ key: 'FAKE_B', value: 'value-b' })])]);
    expect(r.ok && r.ready.map((p) => [p.label, p.items.length])).toEqual([['デモ', 2], ['本番', 0]]);
  });

  it('書き換える相手は、同じ名前の行の ID（ほかの名前の行の ID にならない）', () => {
    const p = project('デモ', [existing({ key: 'FAKE_UNRELATED', id: 'id-x', value: 'other' }), existing({ key: 'FAKE_B', id: 'id-b', value: 'other' })]);
    const r = writePlan([p]);
    expect(r.ok && r.ready[0].items).toEqual([{ want: two[0] }, { want: two[1], updateId: 'id-b' }]);
  });
});

describe('diffOwnRows（入れる変数の行そのものの比べ）', () => {
  const row = (over: Partial<ExistingEnv> = {}) => existing({ key: 'FAKE_A', id: 'id-a', value: 'v1', updatedAt: 10, ...over });
  const keys = ['FAKE_A', 'FAKE_B'];

  it('同じなら、差は無い（入れる先の並びが違うだけも同じ）', () => {
    expect(diffOwnRows([row({ target: ['production', 'preview'] })], [row({ target: ['preview', 'production'] })], keys)).toEqual([]);
  });

  it.each([
    ['値', { value: 'v2' }],
    ['入れる先', { target: ['production', 'preview'] }],
    ['更新時刻', { updatedAt: 11 }],
    ['行の ID', { id: 'id-new' }],
    // 判断（planEnvs）が行を見る項目。行の比べが見ないと、判断の比べに頼ることになる（行の比べ 1 つで足りることの確かめ）
    ['種類', { type: 'plain' }],
    ['visibility', { visibility: 'secret' }],
    ['ブランチの指定', { gitBranch: 'fake-branch' }],
    ['カスタム環境', { customEnvironmentIds: ['fake-env'] }],
  ] as [string, Partial<ExistingEnv>][])('%s が変わっていたら、その変数の名前を返す（判断が同じでも）', (_n, over) => {
    expect(diffOwnRows([row()], [row(over)], keys)).toEqual(['FAKE_A']);
  });

  it('行が増えた・消えたときも、差として返す', () => {
    expect(diffOwnRows([row()], [row(), row({ id: 'id-2' })], keys)).toEqual(['FAKE_A']);
    expect(diffOwnRows([row()], [], keys)).toEqual(['FAKE_A']);
  });

  it('入れる変数以外の行は、見ない。返すのは名前だけで、値は含まない', () => {
    expect(diffOwnRows([existing({ key: 'FAKE_UNRELATED', value: 'x' })], [existing({ key: 'FAKE_UNRELATED', value: 'y' })], keys)).toEqual([]);
    expect(JSON.stringify(diffOwnRows([row()], [row({ value: 'v-secret' })], keys))).not.toContain('v-');
  });
});

describe('isRecord と describeKind', () => {
  it('isRecord は、オブジェクトだけを通し、null と配列と文字列は通さない', () => {
    expect([{}, { a: 1 }].every(isRecord)).toBe(true);
    expect([null, undefined, [], 'x', 1].some(isRecord)).toBe(false);
  });

  it('describeKind は、画面の呼び方（Config か Secret）に合わせる', () => {
    expect(describeKind({ type: 'encrypted', visibility: 'config' })).toBe('Config');
    expect(describeKind({ type: 'plain', visibility: undefined })).toBe('Config');
    expect(describeKind({ type: 'sensitive', visibility: 'secret' })).toBe('Secret');
    expect(describeKind({ type: 'secret', visibility: undefined })).toBe('Secret');
    expect(describeKind({ type: 'system', visibility: undefined })).toBe('Config でも Secret でもない形');
  });
});

describe('isOwnConfigShape', () => {
  it.each([
    ['encrypted の Config', { type: 'encrypted', visibility: 'config' }],
    ['visibility の項目が無い encrypted', { type: 'encrypted', visibility: undefined }],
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

  it('ID が文字列でなければ、止める', () => {
    expect(readEnvList({ envs: [{ ...raw, id: undefined }] }).ok).toBe(false);
    expect(readEnvList({ envs: [{ ...raw, id: 1 }] }).ok).toBe(false);
  });

  // パスに入らない ID の形では止めない。形はパスを組み立てる所（envValuePath）で確かめる
  it('ID が API のパスに入らない形でも、一覧は読める', () => {
    expect(readEnvList({ envs: [{ ...raw, id: 'a/b' }] }).ok).toBe(true);
  });

  it('visibility が null の行は、項目なしと同じに読み、入れる形にする', () => {
    const r = readEnvList({ envs: [{ ...raw, visibility: null }] });
    expect(r.ok && r.envs[0].visibility).toBeUndefined();
    expect(r.ok && isOwnConfigShape(r.envs[0])).toBe(true);
  });

  it('visibility が null と項目なしの違いだけなら、前後の比べで差にしない', () => {
    const withoutVisibility: Record<string, unknown> = { ...raw, key: 'UNRELATED' };
    delete withoutVisibility.visibility;
    const b = readEnvList({ envs: [{ ...raw, key: 'UNRELATED', visibility: null }] });
    const a = readEnvList({ envs: [withoutVisibility] });
    expect(b.ok && a.ok && diffUntouched(b.envs, a.envs, [])).toEqual([]);
  });

  it('envs が無ければ、止める', () => {
    expect(readEnvList({ key: 'FAKE_A' }).ok).toBe(false);
    expect(readEnvList(null).ok).toBe(false);
  });

  // 想定外の形は、後段で例外になる前に、入口で理由を付けて止める
  const badRows: [string, unknown][] = [
    ['行が null', null],
    ['行が配列', []],
    ['行が文字列', 'x'],
    ['ID が空', { ...raw, id: '' }],
    ['key が文字列でない', { ...raw, key: 1 }],
    ['type が文字列でない', { ...raw, type: null }],
    ['visibility が数値', { ...raw, visibility: 1 }],
    ['target が数値', { ...raw, target: 1 }],
    ['target の中に数値', { ...raw, target: ['production', 1] }],
    ['target がオブジェクト', { ...raw, target: {} }],
    ['customEnvironmentIds が文字列', { ...raw, customEnvironmentIds: 'x' }],
    ['gitBranch が数値', { ...raw, gitBranch: 1 }],
    ['updatedAt が文字列', { ...raw, updatedAt: 'x' }],
  ];
  for (const [label, row] of badRows) {
    it(`${label}: 例外にせず、理由を付けて止める`, () => {
      const r = readEnvList({ envs: [row] });
      expect(r.ok).toBe(false);
      expect(reason(r)).toContain('想定と違う形');
    });
  }

  it('ID が重複していると、止める（前後の比べで、片方の変化を見落とすため）', () => {
    expect(readEnvList({ envs: [raw, { ...raw, key: 'FAKE_B' }] }).ok).toBe(false);
  });

  it('項目が無い、または null の行は、読める（visibility・gitBranch・customEnvironmentIds・updatedAt・target）', () => {
    const r = readEnvList({ envs: [{ id: 'id-9', key: 'FAKE_Z', type: 'plain', visibility: null, gitBranch: null, customEnvironmentIds: null, updatedAt: null, target: null }] });
    expect(r.ok && r.envs[0].target).toEqual([]);
  });
});

describe('書き込む前の記録', () => {
  const envs: ExistingEnv[] = [existing({ key: 'FAKE_A', id: 'id-1' }), existing({ key: 'FAKE_B', id: 'id-2', value: 'secret-fake-value' })];
  // 記録は値を持たない。前後の比べの相手（一覧の読み取り）も、入れる変数以外は復号しないので値が無い。比べの相手を、その形にする
  const withoutValue = (list: ExistingEnv[]) => list.map((e) => ({ ...e, value: undefined }));

  it('記録に書いて読み直すと、前後の比べに使う項目が同じに戻り、値は含まれない', () => {
    const text = buildRecord('prj_fake', envs);
    expect(text).not.toContain('secret-fake-value');
    const r = parseRecord(text, 'prj_fake');
    expect(r.ok && diffUntouched(r.envs, withoutValue(envs), [])).toEqual([]);
  });

  it('記録の中身が変わっていれば、比べで差になる', () => {
    const r = parseRecord(buildRecord('prj_fake', envs), 'prj_fake');
    expect(r.ok && diffUntouched(r.envs, withoutValue([envs[0], { ...envs[1], updatedAt: 99 }]), [])).toEqual(['FAKE_B']);
  });

  it('別のプロジェクトの記録・壊れた記録・形が違う記録は、理由を付けて止める', () => {
    const good = buildRecord('prj_fake', envs);
    expect(reason(parseRecord(good, 'prj_other'))).toContain('別のプロジェクト');
    expect(reason(parseRecord('not json', 'prj_fake'))).toContain('JSON');
    expect(reason(parseRecord(JSON.stringify({ version: 2, projectId: 'prj_fake', envs: [] }), 'prj_fake'))).toContain('形');
    expect(parseRecord(JSON.stringify({ version: 1, projectId: 'prj_fake', envs: [null] }), 'prj_fake').ok).toBe(false);
  });
});

describe('createFailures', () => {
  it('failed が空なら、失敗は無い', () => {
    expect(createFailures({ created: [], failed: [] })).toEqual([]);
  });

  // 文書の 201 の返事は、failed（配列）が必須。それ以外の形は、成功と扱わない
  it('文書に無い形（null・配列・文字列・項目の無い物・failed が配列でない物）は、失敗として返す', () => {
    for (const body of [null, undefined, [], [{ failed: [] }], 'ok', 1, {}, { created: {} }, { failed: null }, { failed: 'x' }]) {
      expect(createFailures(body)).toEqual(['（返事の形が想定と違います）']);
    }
  });

  it('created が 1 件でも配列でも、failed が空なら、失敗は無い', () => {
    expect(createFailures({ created: { key: 'FAKE_A' }, failed: [] })).toEqual([]);
    expect(createFailures({ created: [{ key: 'FAKE_A' }], failed: [] })).toEqual([]);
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

  it('名前が返っていなくても、失敗として数える', () => {
    expect(createFailures({ failed: [{ error: { code: 'C', message: 'm' } }] })).toEqual(['（名前が返っていません）（C）']);
  });

  it('failed の項目が、オブジェクトでない（null など）ときは、例外にせず、形が想定と違うと返す。ほかの項目の名前は消えない', () => {
    expect(createFailures({ failed: [null, { error: { code: 'C', key: 'FAKE_A' } }, 'x', [1]] })).toEqual([
      '（返事の形が想定と違います）',
      'FAKE_A（C）',
      '（返事の形が想定と違います）',
      '（返事の形が想定と違います）',
    ]);
  });

  it('コードが返っていなければ、名前だけを返す', () => {
    expect(createFailures({ failed: [{ error: { message: 'm', key: 'FAKE_A' } }] })).toEqual(['FAKE_A']);
  });
});

describe('envValuePath', () => {
  it('区切りや問い合わせの記号を含まない ID なら、パスを返す', () => {
    expect(envValuePath('fake-project', 'fake_ID-1')).toEqual({ ok: true, path: '/v1/projects/fake-project/env/fake_ID-1' });
  });

  // パスの区切りや問い合わせの部分を変え、別の API を呼んでしまう形
  it.each([[''], ['a/b'], ['a?b'], ['a&b'], ['a b'], ['..'], ['a#b'], ['a%2Fb']])('ID が %j なら、止める', (id) => {
    expect(envValuePath('fake-project', id).ok).toBe(false);
  });
});

describe('envEditPath', () => {
  it('区切りや問い合わせの記号を含まない ID なら、書き換える API のパスを返す', () => {
    expect(envEditPath('fake-project', 'fake_ID-1')).toEqual({ ok: true, path: '/v9/projects/fake-project/env/fake_ID-1' });
  });

  it.each([[''], ['a/b'], ['a?b'], ['a&b'], ['a b'], ['..'], ['a#b'], ['a%2Fb']])('ID が %j なら、止める', (id) => {
    expect(envEditPath('fake-project', id).ok).toBe(false);
  });
});

describe('editFailures', () => {
  it('変数 1 件のオブジェクトや null は、失敗にしない（成功の形は文書で決まりきっていない。書けたかは読み戻しで確かめる）', () => {
    for (const body of [{ id: 'x', key: 'K' }, {}, null]) expect(editFailures(body)).toEqual([]);
  });

  it('error の項目がある返事は、失敗にする', () => {
    expect(editFailures({ error: { code: 'fake' } })).toEqual(['（返事がエラーでした）']);
  });
});

describe('redact', () => {
  it('識別子を伏せる', () => {
    expect(redact('error in fake-team/fake-project', ['fake-team', 'fake-project'])).toBe('error in ***/***');
  });

  it('短い識別子が長い識別子の一部でも、長いほうの残りを出さない', () => {
    expect(redact('see fake-prod-x', ['fake-prod', 'fake-prod-x'])).toBe('see ***');
    expect(redact('see fake-prod-x', ['fake-prod-x', 'fake-prod'])).toBe('see ***');
  });

  it('空の識別子は無視する', () => {
    expect(redact('abc', ['', 'b'])).toBe('a***c');
  });

  it('渡した一覧の並びを変えない', () => {
    const secrets = ['a', 'abc'];
    redact('abc', secrets);
    expect(secrets).toEqual(['a', 'abc']);
  });
});

describe('meaningfulLines', () => {
  it('前後の空白と空の行と、< で始まる行を除く', () => {
    expect(meaningfulLines('<hint />\r\n  fake-a  \n\nfake-b\n')).toEqual(['fake-a', 'fake-b']);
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

describe('checkBorrowers', () => {
  const scope = { projectNumber: '000111222333', poolId: 'fake-pool', teamSlug: 'fake-team' };
  const names = { prod: 'fake-prod', demo: 'fake-demo' };
  const base = 'principal://iam.googleapis.com/projects/000111222333/locations/global/workloadIdentityPools/fake-pool/subject/owner:fake-team:project:';
  const mem = (name: string, env: string) => `${base}${name}:environment:${env}`;
  const role = 'roles/iam.workloadIdentityUser';
  const good = [mem('fake-prod', 'production'), mem('fake-demo', 'production'), mem('fake-demo', 'preview')];
  const policy = (members: unknown, extra: object = {}) => ({
    bindings: [{ role: 'roles/iam.serviceAccountAdmin', members: ['serviceAccount:fake@example.invalid'] }, { role, members, ...extra }],
  });
  // 本体は gcloud が返した文字列を受ける。テストは、読みやすいよう、値で書いて文字列にして渡す
  const checkBorrowers = (p: unknown, sc: typeof scope, n: typeof names) => checkBorrowersText(JSON.stringify(p), sc, n);

  it('入れる先と過不足なく一致すれば、進む（並びが違っても）', () => {
    expect(checkBorrowers(policy(good), scope, names)).toEqual({ ok: true });
    expect(checkBorrowers(policy([...good].reverse()), scope, names)).toEqual({ ok: true });
  });

  it('本番とデモが逆なら、逆と分かる文で止まる', () => {
    const r = checkBorrowers(policy(good), scope, { prod: 'fake-demo', demo: 'fake-prod' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('逆');
  });

  it('別のプロジェクトの名前なら、一致しないと分かる文で止まる（逆とは言わない）', () => {
    const r = checkBorrowers(policy(good), scope, { prod: 'fake-other', demo: 'fake-demo' });
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('一致しません');
    expect(reason(r)).not.toContain('逆');
  });

  it('preview が足りない、または余計な環境がある', () => {
    expect(checkBorrowers(policy(good.slice(0, 2)), scope, names).ok).toBe(false);
    expect(checkBorrowers(policy([...good, mem('fake-prod', 'preview')]), scope, names).ok).toBe(false);
  });

  it('想定外の相手が混ざる（principalSet、serviceAccount、user）と止まる', () => {
    const set = 'principalSet://iam.googleapis.com/projects/000111222333/locations/global/workloadIdentityPools/fake-pool/*';
    for (const extra of [set, 'serviceAccount:fake@example.invalid', 'user:fake@example.invalid']) {
      expect(checkBorrowers(policy([...good, extra]), scope, names).ok).toBe(false);
    }
  });

  it('プール・プロジェクト番号・チームが違う相手が混ざると止まる', () => {
    expect(checkBorrowers(policy(good), { ...scope, poolId: 'fake-other-pool' }, names).ok).toBe(false);
    expect(checkBorrowers(policy(good), { ...scope, projectNumber: '999' }, names).ok).toBe(false);
    expect(checkBorrowers(policy(good), { ...scope, teamSlug: 'fake-other-team' }, names).ok).toBe(false);
  });

  it('チームの名前だけが違う相手しかないときは、チームの名前を確かめるよう分かる文で止まる（名前は載せない）', () => {
    const r = checkBorrowers(policy(good), { ...scope, teamSlug: 'fake-other-team' }, names);
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('VERCEL_TEAM_SLUG');
    expect(reason(r)).not.toContain('読み解けません');
    for (const v of ['fake-team', 'fake-other-team', 'fake-prod', 'fake-demo', '000111222333', 'fake-pool']) expect(reason(r)).not.toContain(v);
  });

  it('チームの名前が違う相手と合う相手が混ざるときは、書き間違いと言い切らず、読み解けないとして止まる', () => {
    const otherTeam = mem('fake-prod', 'production').replace('owner:fake-team:', 'owner:fake-other-team:');
    const r = checkBorrowers(policy([...good, otherTeam]), scope, names);
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('読み解けません');
  });

  it('チームが違う相手が 2 種類以上あるときは、書き間違いと言い切らず、読み解けないとして止まる', () => {
    const team = (t: string) => mem('fake-prod', 'production').replace('owner:fake-team:', `owner:${t}:`);
    const r = checkBorrowers(policy([team('fake-team-a'), team('fake-team-b')]), scope, names);
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('読み解けません');
    expect(reason(r)).not.toContain('VERCEL_TEAM_SLUG');
  });

  it('チームが違う相手が 1 種類だけなら、同じチームの相手が複数あっても、書き間違いと分かる文で止まる', () => {
    const team = (name: string, env: string) => mem(name, env).replace('owner:fake-team:', 'owner:fake-team-a:');
    const r = checkBorrowers(policy([team('fake-prod', 'production'), team('fake-demo', 'production'), team('fake-demo', 'preview')]), scope, names);
    expect(reason(r)).toContain('VERCEL_TEAM_SLUG');
  });

  it('condition が付いていると止まる', () => {
    expect(checkBorrowers(policy(good, { condition: { title: 'fake', expression: 'true' } }), scope, names).ok).toBe(false);
  });

  it('この役割の許可が無い、または返事の形が想定と違うと止まる', () => {
    expect(checkBorrowers({ bindings: [] }, scope, names).ok).toBe(false);
    expect(checkBorrowers({ bindings: [{ role: 'roles/iam.serviceAccountAdmin', members: good }] }, scope, names).ok).toBe(false);
    expect(checkBorrowers({}, scope, names).ok).toBe(false);
    expect(checkBorrowers(null, scope, names).ok).toBe(false);
    expect(checkBorrowers('x', scope, names).ok).toBe(false);
    expect(checkBorrowers(policy('not-an-array'), scope, names).ok).toBe(false);
    expect(checkBorrowers(policy([1]), scope, names).ok).toBe(false);
  });

  it('許可の一覧が JSON でないと止まる（何も書かない）', () => {
    for (const text of ['', 'not json', '{"bindings": [']) {
      const r = checkBorrowersText(text, scope, names);
      expect(r.ok).toBe(false);
      expect(reason(r)).toContain('JSON ではありません');
    }
  });

  it('ほかの役割の相手は見ない', () => {
    const p = policy(good);
    p.bindings.push({ role: 'roles/iam.serviceAccountTokenCreator', members: ['user:fake@example.invalid'] });
    expect(checkBorrowers(p, scope, names)).toEqual({ ok: true });
  });

  it('止める文に、名前や番号を載せない', () => {
    const r = checkBorrowers(policy([...good, 'user:fake@example.invalid']), scope, names);
    for (const v of ['fake-prod', 'fake-demo', 'fake-team', '000111222333', 'fake-pool']) expect(reason(r)).not.toContain(v);
  });
});

describe('parseJson', () => {
  it('読めれば値を返し、読めなければ理由を返す', () => {
    expect(parseJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJson('null')).toEqual({ ok: true, value: null });
    expect(parseJson('not json').ok).toBe(false);
  });
});

describe('checkWifResourceUsable', () => {
  const name = 'projects/000111222333/locations/global/workloadIdentityPools/fake-pool';

  it('state が ACTIVE で、disabled が無い・false なら進む', () => {
    expect(checkWifResourceUsable(JSON.stringify({ name, state: 'ACTIVE' }), 'プール')).toEqual({ ok: true });
    expect(checkWifResourceUsable(JSON.stringify({ name, state: 'ACTIVE', disabled: false }), 'プール')).toEqual({ ok: true });
  });

  it('state が ACTIVE でも、disabled が true なら止まる（2 つは別の項目）', () => {
    const r = checkWifResourceUsable(JSON.stringify({ name, state: 'ACTIVE', disabled: true }), 'プロバイダ');
    expect(r.ok).toBe(false);
    expect(reason(r)).toContain('プロバイダ');
    expect(reason(r)).toContain('無効');
  });

  it('state が ACTIVE でなければ止まる（削除の予約中など。state が無いときも）', () => {
    expect(checkWifResourceUsable(JSON.stringify({ name, state: 'DELETED' }), 'プール').ok).toBe(false);
    expect(checkWifResourceUsable(JSON.stringify({ name }), 'プール').ok).toBe(false);
  });

  it('読み解けない返事は、確かめきれないので止まる', () => {
    for (const text of ['', 'ACTIVE', 'null', '[]x', JSON.stringify({ state: 'ACTIVE', disabled: 'yes' })]) {
      expect(checkWifResourceUsable(text, 'プール').ok).toBe(false);
    }
  });

  it('止める文に、返事の中身（名前や番号）を載せない', () => {
    const r = checkWifResourceUsable(JSON.stringify({ name, state: 'ACTIVE', disabled: true }), 'プール');
    for (const v of ['fake-pool', '000111222333']) expect(reason(r)).not.toContain(v);
  });
});
