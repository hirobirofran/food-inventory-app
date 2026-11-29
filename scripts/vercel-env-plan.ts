export type WantedEnv = { key: string; value: string; target: readonly string[] };

export type ExistingEnv = {
  id: string;
  key: string;
  type: string;
  visibility?: string;
  target: readonly string[];
  gitBranch?: string;
  customEnvironmentIds?: readonly string[];
  updatedAt?: number;
  // 復号して読めた値。Secret は読めず、一覧の value は暗号文なので、呼び出し側が 1 件ずつ復号して渡す
  value?: string;
};

export type Decision =
  | { key: string; action: 'create' }
  | { key: string; action: 'keep' }
  | { key: string; action: 'conflict'; reason: string };

// 食い違いの理由には、値を載せない。理由はそのまま画面に出るため
function conflictReason(want: WantedEnv, have: ExistingEnv): string | undefined {
  // Config は type が encrypted。visibility は項目が無い物もあるので、secret などのときだけ弾く
  if (have.type !== 'encrypted' || (have.visibility !== undefined && have.visibility !== 'config')) {
    return '種類が Config ではありません';
  }
  if (have.gitBranch) return 'ブランチの指定があります';
  if (have.customEnvironmentIds && have.customEnvironmentIds.length > 0) return 'カスタム環境が指定されています';
  const a = [...have.target].sort().join(',');
  const b = [...want.target].sort().join(',');
  if (a !== b) return '入れる先が決めた物と違います';
  if (have.value === undefined) return '値を読めないため、同じか確かめられません';
  if (have.value !== want.value) return '値が違います';
  return undefined;
}

// 食い違いを直さず知らせるのは、直す操作が上書きになり、今ある変数を壊しうるため。
// 書き込みを伴わない関数にしているのは、実行前に何をするかを確かめ、テストできるようにするため
export function planEnvs(wanted: readonly WantedEnv[], existing: readonly ExistingEnv[]): Decision[] {
  return wanted.map((want): Decision => {
    const same = existing.filter((e) => e.key === want.key);
    if (same.length === 0) return { key: want.key, action: 'create' };
    if (same.length > 1) return { key: want.key, action: 'conflict', reason: '同じ名前の変数が 2 件以上あります' };
    const reason = conflictReason(want, same[0]);
    return reason ? { key: want.key, action: 'conflict', reason } : { key: want.key, action: 'keep' };
  });
}

// 書き込みが、前からあった変数に触れていないことの確認用。
// 上書きの指定を使わなくても、API の挙動が想定と違えば変わりうるので、結果で確かめる
export function diffUntouched(
  before: readonly ExistingEnv[],
  after: readonly ExistingEnv[],
  ownKeys: readonly string[],
): string[] {
  const snapshot = (list: readonly ExistingEnv[]) =>
    new Map(
      list
        .filter((e) => !ownKeys.includes(e.key))
        .map((e) => [e.id, { key: e.key, snap: JSON.stringify([e.id, e.key, [...e.target].sort(), e.type, e.updatedAt]) }] as const),
    );
  const b = snapshot(before);
  const a = snapshot(after);
  const changed = new Set<string>();
  for (const [id, v] of b) {
    if (a.get(id)?.snap !== v.snap) changed.add(v.key);
  }
  for (const [id, v] of a) {
    if (!b.has(id)) changed.add(v.key);
  }
  return [...changed];
}
