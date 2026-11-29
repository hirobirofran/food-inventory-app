// 「通った」か「理由を付けて止まる」かを返す、判断の関数の戻り値。止まる側の形をここ 1 か所に置く。
// 関数ごとに書き下すと、理由の項目名を変えるときに、直し忘れた関数が出るため。
// 理由はそのまま画面に出るので、値や識別子を載せない
export type Check<T extends object = object> = ({ ok: true } & T) | { ok: false; reason: string };
export const stop = (reason: string) => ({ ok: false as const, reason });

// JSON として読む。外のコマンドの返事を読む所は、すべてここを通す。
// 読めなかったときの文は、呼ぶ側がそれぞれ、何の返事かが分かるように決めるので、ここでは理由を持たない
export function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

// 外のコマンドの返事が、項目を読めるオブジェクトか。null と配列は、項目を読もうとしても想定と違う形になるので外す。
// 返事の形の確かめを、書き下さずにここ 1 か所にするため（書き下すと、配列を通す所と通さない所がばらばらになる）
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrOrNone = (v: unknown) => v === undefined || v === null || isStr(v);
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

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

// action の意味:
// - create: 同じ名前の変数が無い。作る
// - keep: 決めたとおりに入っている。何もしない
// - update: 同じ名前の変数が 1 件だけで、書き換えてよい形（rowProblem が無い）に入っているが、値か入れる先が違う。id は、書き換える行の ID
// - stop: 書き換えてよいと言い切れない（2 件以上、入れる先が外にもある、ブランチの指定がある、種類が Config でない、値を読めない、など）。
//   どのプロジェクトにも何も書かずに止まる。ids は、人が確かめる行の ID（値は持たない）
// 書き換える相手を判断の結果に持たせるのは、書き換えてよい物（同じ名前の変数 1 件だけ）をここで決め、
// 書き込む側が、別の物を書き換える道筋を持たないようにするため。
// stop が消さずに止まるのは、消すと戻せない行（値を読めない Secret など）や、このスクリプトが入れない所の行まで巻き込むため
export type Decision =
  | { key: string; action: 'create' }
  | { key: string; action: 'keep' }
  | { key: string; action: 'update'; reason: string; id: string }
  | { key: string; action: 'stop'; reason: string; ids: string[] };

// このスクリプトが入れる形（encrypted の Config）か。判断と、復号して値を読むかの両方がこれを使う。
// 別々に書くと、片方だけ直して、判断では弾く物を復号しに行く（または逆）ずれが起きるため。
// 文書は Config を「type が encrypted か plain で、visibility が config」とする
// （https://vercel.com/docs/environment-variables/sensitive-environment-variables）。
// このスクリプトが入れるのは encrypted の Config だけなので、plain の Config も、入れる形と違う物として扱う。
// visibility は項目が無い物もある（一覧の API の文書の「Legacy rows omit this field」）ので、secret などのときだけ弾く
export function isOwnConfigShape(e: Pick<ExistingEnv, 'type' | 'visibility'>): boolean {
  return e.type === 'encrypted' && (e.visibility === undefined || e.visibility === 'config');
}

// 種類は、Vercel の画面の呼び方（Config か Secret）に合わせる。
// 値を読み戻せる形（visibility が config、または項目が無い encrypted か plain）だけを Config と出す。
// それ以外の古い形の secret や system まで Config と出すと、読めない行を読める行と取り違えさせるため。
// 止める理由の文（rowProblem）と、行の表示の両方がこれを使う
export function describeKind(e: Pick<ExistingEnv, 'type' | 'visibility'>): string {
  if (e.type === 'sensitive' || e.type === 'secret' || e.visibility === 'secret') return 'Secret';
  if (e.visibility === 'config' || (e.visibility === undefined && (e.type === 'encrypted' || e.type === 'plain'))) return 'Config';
  return 'Config でも Secret でもない形';
}

// 書き換えてよいと言い切れない理由（値を見る前に決まる物）。無ければ、この行は、値を読んで比べる対象になる。
// 復号して値を読むか（needsValue）と、判断（planEnvs）が同じ決まりを使うよう、1 か所にしてある。
// 別々に書くと、判断では止める行まで、値を読みに行ってしまうため。理由に値は載らない（そのまま画面に出るため）。
// 入れる先が外にもある行を書き換えない理由は、書き換えると、スクリプトが入れない所（Development など）の変数まで変わるため。
// 入れる先が空の行も、どこに入っているか分からないので止める
function rowProblem(want: WantedEnv, have: ExistingEnv): string | undefined {
  if (!isOwnConfigShape(have)) {
    // 画面で Config と表示される行（plain の Config など）に「Config ではありません」と出すと、画面と食い違って見える。
    // その見分けは、表示（describeKind）と同じ関数を使い、2 か所の決まりがずれないようにする
    return describeKind(have) === 'Config' ? '種類が、このスクリプトが入れる形（encrypted の Config）と違います' : '種類が Config ではありません';
  }
  if (have.gitBranch) return 'ブランチの指定があります';
  if (have.customEnvironmentIds && have.customEnvironmentIds.length > 0) return 'カスタム環境が指定されています';
  if (have.target.length === 0) return '入れる先を読めません';
  if (have.target.some((t) => !want.target.includes(t))) return '入れる先に、このスクリプトが入れる所の外が含まれます';
  return undefined;
}

// 復号して値を読む行か。書き換えてよい形の、同じ名前が 1 件だけの行だけ。
// それ以外は、判断が値を見ずに止める（planEnvs）ので、読まない。復号が失敗すると、
// 本当の理由でなく復号の失敗で止まってしまううえ、今回の判断に要らない値まで読み出すことになるため
export function needsValue(wanted: readonly WantedEnv[], existing: readonly ExistingEnv[], e: ExistingEnv): boolean {
  const want = wanted.find((w) => w.key === e.key);
  return want !== undefined && existing.filter((x) => x.key === e.key).length === 1 && rowProblem(want, e) === undefined;
}

// 同じ名前の変数が 1 件だけで、書き換えてよい形なら、決めたとおりかを比べる（値は復号して読めたときだけ比べられる）。
// 合う 1 件を残して他を消す、のような、複数件の整理はしない。名前だけでは、どの 1 件が決めた物かを選べないため止める。
// 書き込みを伴わない関数にしているのは、実行前に何をするかを確かめ、テストできるようにするため
export function planEnvs(wanted: readonly WantedEnv[], existing: readonly ExistingEnv[]): Decision[] {
  return wanted.map((want): Decision => {
    const same = existing.filter((e) => e.key === want.key);
    if (same.length === 0) return { key: want.key, action: 'create' };
    const stopWith = (reason: string): Decision => ({ key: want.key, action: 'stop', reason, ids: same.map((e) => e.id) });
    if (same.length > 1) return stopWith('同じ名前の変数が 2 件以上あります');
    const have = same[0];
    const problem = rowProblem(want, have) ?? (have.value === undefined ? '値を読めないため、同じか確かめられません' : undefined);
    if (problem) return stopWith(problem);
    const valueDiffers = have.value !== want.value;
    // 入れる先の並びは意味を持たない。rowProblem で、入れる所の中だけと分かっているので、足りない所があるかだけを見る
    const targetDiffers = want.target.some((t) => !have.target.includes(t));
    if (!valueDiffers && !targetDiffers) return { key: want.key, action: 'keep' };
    const what = [valueDiffers ? '値' : '', targetDiffers ? '入れる先' : ''].filter(Boolean).join('と');
    return { key: want.key, action: 'update', reason: `${what}が違います`, id: have.id };
  });
}

// 書く変数。update は、書き換える行の ID（無ければ、作る）
export type WriteItem = { want: WantedEnv; updateId?: string };

// 全プロジェクトの判断から、書く物の一覧を作る（keep は書かない）。止まる変数が、どこかのプロジェクトに 1 つでもあれば、
// どこにも書く物を返さず、止まる変数の名前（プロジェクトの名前付き）を返す。
// 一部のプロジェクトだけ書くと、デモは直って本番は直っていない、のような食い違いが残り、人が状態を把握しにくいため、
// 「全部書くか、どこにも書かないか」の規則を、書き込みを伴わないこの関数 1 か所に置く（呼ぶ側に散らすと、テストで直接確かめられない）。
// 書き込む側に stop が届く道を、型でなくす変換も、ここ 1 か所にするため。
// 書き換える相手の ID は、判断（planEnvs）が、同じ名前の行 1 件だけから決めた物をそのまま使う。
// 書き込む側で、相手を探し直さない（探し直しと判断が食い違う道を作らないため）
type WritePlanInput = { label: string; wanted: readonly WantedEnv[]; plan: readonly Decision[] };
export function writePlan<P extends WritePlanInput>(
  projects: readonly P[],
): { ok: true; ready: (P & { items: WriteItem[] })[] } | { ok: false; stopped: string[] } {
  const stopped = projects.flatMap((p) => p.plan.filter((d) => d.action === 'stop').map((d) => `${p.label}の ${d.key}`));
  if (stopped.length > 0) return { ok: false, stopped };
  const ready = projects.map((p) => ({
    ...p,
    items: p.wanted.flatMap((want): WriteItem[] => {
      const d = p.plan.find((x) => x.key === want.key);
      if (d?.action === 'create') return [{ want }];
      if (d?.action === 'update') return [{ want, updateId: d.id }];
      return [];
    }),
  }));
  return { ok: true, ready };
}

// 行を、2 つの一覧の間で比べる。変わった変数の名前を返す（値は返さない）。比べる項目の組をここ 1 か所にして、
// 入れる変数の比べ（diffOwnRows）と、それ以外の比べ（diffUntouched）で、項目が食い違わないようにする
// （2 つに分けて持つと、片方に項目を足したとき、もう片方を直し忘れても、型にもテストにも出ない）。
// 同じ名前の行は、ID の順に並べ、名前ごとにまとめて比べる。行が増えた・減った・別の ID になった、は、その名前の並びの違いとして出る。
// type だけでは Config と Secret を見分けきれない（visibility が本体）ので、visibility も比べる。
// ブランチとカスタム環境も、入れる先の一部なので比べる。
// 値は、復号して読めた行だけが持つ（入れる変数以外は復号しないので、どちらも無く、比べに影響しない。読めない行も、どちらも無い）
function diffRows(before: readonly ExistingEnv[], after: readonly ExistingEnv[], pick: (key: string) => boolean): string[] {
  const snapshot = (list: readonly ExistingEnv[], key: string) =>
    JSON.stringify(
      list
        .filter((e) => e.key === key)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((e) => [
          e.id,
          e.type,
          e.visibility ?? null,
          [...e.target].sort(),
          e.gitBranch ?? null,
          [...(e.customEnvironmentIds ?? [])].sort(),
          e.updatedAt ?? null,
          e.value ?? null,
        ]),
    );
  const keys = [...new Set([...before, ...after].map((e) => e.key))].filter(pick);
  return keys.filter((k) => snapshot(before, k) !== snapshot(after, k));
}

// 入れる変数の行の比べ。判断（planEnvs）の比べだけでは、行の ID・値・入れる先・更新時刻が変わっても、判断（update など）が同じなら見落とす。
// 本番に書く直前に、別の人が入れる変数を目標と別の値に変えても、同じ「値が違います」と判断され、そのまま上書きするため。
// 判断は、同じ名前の行だけを入力にする関数なので、その行が全項目で同じなら、判断も同じになる。
// なので、書く直前の読み直しは、この比べだけで足りる（判断を重ねて比べない）。
// 書き換えの API には、条件付きの更新（更新時刻が同じときだけ書く、など）の指定が無い
// （https://vercel.com/docs/rest-api/projects/edit-an-environment-variable の PATCH の引数と本文に無い。2026-11-29 に OpenAPI で確かめた）。
// なので、書く直前の読み直しで比べる
export function diffOwnRows(before: readonly ExistingEnv[], after: readonly ExistingEnv[], ownKeys: readonly string[]): string[] {
  return diffRows(before, after, (k) => ownKeys.includes(k));
}

// 書き込みが、前からあった変数に触れていないことの確認用。
// 書き込む行は ID や名前で指しているが、API の挙動が想定と違えば、ほかの変数が変わりうるので、結果で確かめる
export function diffUntouched(before: readonly ExistingEnv[], after: readonly ExistingEnv[], ownKeys: readonly string[]): string[] {
  return diffRows(before, after, (k) => !ownKeys.includes(k));
}

// 本番とデモに同じ名前が書かれていると、デモ用の書き込みが本番に入ってしまう。
// 書いた後では戻せないので、Vercel を読む前に、名前の比べだけで止める（scripts/seed-guard.ts と同じ考え方）。
// この比べで防げるのは、同じ名前を 2 か所に書いた場合だけ。2 つを入れ替えた場合や、別のプロジェクトの名前を書いた場合は、
// 下の checkBorrowers が、アプリのサービスアカウントを借りられる相手の一覧と照らして止める
export function checkProjectsDiffer(prod: string, demo: string): Check {
  if (prod === demo) {
    return stop('VERCEL_PROD_PROJECT と VERCEL_DEMO_PROJECT が同じです。本番とデモの取り違えを防ぐため、何も読まずに止めます。');
  }
  return { ok: true };
}

// 入れる先の定義。照合（checkBorrowers）と、Vercel に書くときの先を、この 1 か所から作る。
// 2 か所に書くと、片方だけ変えたときに、照合が実際に書く先と無関係になり、意味を失うため。
// 並びは書く順番。デモが先なのは、Vercel には変更せずに試す方法が無く、本物の書き込みが最初の試験になるので、
// 予想外の結果（入った種類や入れる先の形など）を、本番より先にデモで見て止めるため。
// ただし、デモに書く物が無い回（デモが全部、決めたとおりに入っている）は、最初の書き込みが本番になる。
// その回を止める作りにしないのは、止めると、デモが正しいままのとき、本番を直す手段が無くなる（デモを壊してから直すことになる）ため
// プロジェクトごとに入れる環境は、本番用プレビューを動かさない決まりに合わせて絞ってあり、
// アプリの SA を借りられる相手とも揃えてある（docs/SETUP.md の 4 章「環境変数の適用範囲」と 7-5）
export type ProjectRole = 'prod' | 'demo';
export type Destination = { role: ProjectRole; label: string; environments: readonly string[] };
export const DESTINATIONS: readonly Destination[] = [
  { role: 'demo', label: 'デモ', environments: ['production', 'preview'] },
  { role: 'prod', label: '本番', environments: ['production'] },
];

// アプリのサービスアカウント（SA）を借りられる相手の一覧を、入れようとしている先と照らす。
// 名前（VERCEL_PROD_PROJECT など）は人が .env.local に手で書くので、入れ替えや、別のプロジェクトの名前の書き間違いが起きうる。
// 逆に書くと、デモに先に書いて確かめる安全策も効かず、最初の書き込みが実際の本番に向かう。
// 一覧を拠り所にできるのは、その相手が、Terraform（infra/terraform/service_accounts.tf）が作り、
// オーナーが plan を見て承認して適用した物で、WIF 用の変数が要る相手と、ちょうど同じだから。
// 見るのは workloadIdentityUser の許可だけ。ほかの許可（SA の管理や、トークンを作る許可）は、この判断に関係しない。
// 読み解けない物が 1 つでもあれば進まない（条件付き、別のプールや番号やチーム、属性の一部で指す principalSet:// など）。
// 一部だけ読んで進むと、読めなかった相手が、実際は入れる先かどうかを確かめずに通してしまうため。
// 理由に、一覧の中身や名前をそのまま入れない。理由はそのまま画面に出る。
//
// 防げないのは、最初の設定（infra/bootstrap/bootstrap.sh）のときに名前を逆に渡し、そのまま適用されていた場合。
// 一覧の名前も、元は同じ .env.local から来るため。その場合は、一覧と書いた名前が揃って逆になり、照合は通る
const WORKLOAD_IDENTITY_USER_ROLE = 'roles/iam.workloadIdentityUser';
export type BorrowerScope = { projectNumber: string; poolId: string; teamSlug: string };
// チームとプロジェクトの名前の形。入口の確かめ（NAME_SHAPE）と、借りられる相手の一覧からの取り出しが、同じ形を使うため
// （別々に書くと、入口は通るのに一覧からは取り出せない名前ができ、本当の理由と違う文で止まる）
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]*';
export const NAME_SHAPE = new RegExp(`^${NAME}$`);
// 借りられる相手の、subject の owner: より後ろ。チーム・プロジェクト・環境を、1 本で取り出す。
// チームを別に取り出すのは、チームの名前だけが違う相手（VERCEL_TEAM_SLUG の書き間違い）を、読み解けない相手と分けて扱うため
const MEMBER_REST = new RegExp(`^(${NAME}):project:(${NAME}):environment:([A-Za-z0-9_-]+)$`);

// 許可の一覧は、gcloud が返した JSON の文字列のまま受ける。JSON でないときの扱いも、ここで決めるため
export function checkBorrowers(
  policyText: string,
  scope: BorrowerScope,
  names: Readonly<Record<ProjectRole, string>>,
): Check {
  const unreadable = (what: string) => stop(`アプリのサービスアカウントの許可の一覧を読み解けません（${what}）。確かめきれないので、何も書かずに止めます。`);
  const parsed = parseJson(policyText);
  if (!parsed.ok) return unreadable('返事が JSON ではありません');
  const bindings = isRecord(parsed.value) ? parsed.value.bindings : undefined;
  if (!Array.isArray(bindings)) return unreadable('返事の形が想定と違います');
  const mine = bindings.filter((b): b is Record<string, unknown> => isRecord(b) && b.role === WORKLOAD_IDENTITY_USER_ROLE);
  if (mine.length === 0) return unreadable('Vercel の相手に当たる許可がありません');
  if (mine.some((b) => b.condition !== undefined)) return unreadable('条件が付いた許可があります');
  if (mine.some((b) => !isStrArray(b.members))) return unreadable('相手の形が想定と違います');

  const base = `principal://iam.googleapis.com/projects/${scope.projectNumber}/locations/global/workloadIdentityPools/${scope.poolId}/subject/owner:`;
  const parsedMembers: { team: string; project: string; env: string }[] = [];
  for (const member of mine.flatMap((b) => b.members as string[])) {
    const m = member.startsWith(base) ? MEMBER_REST.exec(member.slice(base.length)) : null;
    if (!m) return unreadable('想定と違う形の相手があります');
    parsedMembers.push({ team: m[1], project: m[2], env: m[3] });
  }
  const teams = new Set(parsedMembers.map((m) => m.team));
  if ([...teams].some((t) => t !== scope.teamSlug)) {
    // 番号とプールは合い、チームの名前だけが違う。VERCEL_TEAM_SLUG の書き間違いで起きる。
    // 別のチームが 1 種類だけで、合うチームの相手が 1 つも無いときだけ、書き間違いと分かる文で止める。
    // 一部だけが違うときや、別のチームが 2 種類以上あるときは、書き間違いと言い切れない
    if (teams.size > 1) return unreadable('想定と違う形の相手があります');
    return stop('VERCEL_TEAM_SLUG が、アプリのサービスアカウントを借りられる相手のチームと一致しません。VERCEL_TEAM_SLUG を確かめてください。Vercel の変数を読まずに止めます。');
  }

  const actual = new Set(parsedMembers.map((m) => `${m.project}:${m.env}`));
  const expectedFor = (n: Readonly<Record<ProjectRole, string>>) =>
    new Set(DESTINATIONS.flatMap((d) => d.environments.map((env) => `${n[d.role]}:${env}`)));
  const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));
  if (same(actual, expectedFor(names))) return { ok: true };
  if (same(actual, expectedFor({ prod: names.demo, demo: names.prod }))) {
    return stop('VERCEL_PROD_PROJECT と VERCEL_DEMO_PROJECT が、逆に書かれています。Vercel の変数を読まずに止めます。');
  }
  return stop('入れようとしているプロジェクトと環境が、アプリのサービスアカウントを借りられる相手と一致しません。VERCEL_PROD_PROJECT と VERCEL_DEMO_PROJECT を確かめてください。Vercel の変数を読まずに止めます。');
}

// プールとプロバイダが、実際に使える状態か。gcloud describe の JSON の state と disabled を見る。
// 2 つは別の項目で、state の値（STATE_UNSPECIFIED・ACTIVE・DELETED）に、無効を表す物は無い（下の URL のページの State）。
// state だけを見ると、無効にされた物を通してしまう。
// 無効にされたプールではトークンの交換ができず、プロバイダも同じ（disabled の説明は
// https://docs.cloud.google.com/iam/docs/reference/rest/v1/projects.locations.workloadIdentityPools と、
// 同じ階層の providers のページ）。値を入れても、アプリは借りられない。
// disabled は、有効なときは返事に出ないことがあるので、項目が無いのは有効として扱う。型が真偽値でない物は読み解けないので止める。
// 削除の予約中（state が DELETED）の物も同じ理由で通さない。理由に、返事の中身は載せない
export function checkWifResourceUsable(text: string, what: string): Check {
  const unreadable = stop(`GCP の${what}の状態を読み解けません。確かめきれないので、何も書かずに止めます。`);
  const parsed = parseJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return unreadable;
  const { state, disabled } = parsed.value;
  if (disabled !== undefined && typeof disabled !== 'boolean') return unreadable;
  if (state !== 'ACTIVE') return stop(`GCP の${what}が、有効な状態ではありません（削除の予約中などです）。`);
  if (disabled === true) return stop(`GCP の${what}が、無効にされています。`);
  return { ok: true };
}

// 既定を「確かめるだけ」にするのは、引数の打ち間違いや、npm run で -- を忘れた（npm が引数を渡さない）ときに、
// 前の状態を記録する前に書き込んでしまわないため。知らない引数で止まるのも、同じ理由
export function parseArgs(args: readonly string[]): { ok: true; apply: boolean } | { ok: false } {
  if (args.length === 0) return { ok: true, apply: false };
  if (args.length === 1 && args[0] === '--apply') return { ok: true, apply: true };
  return { ok: false };
}

// Vercel の ID（変数・プロジェクト・チーム）。Vercel の返事から取った外の値で、API のパスや引数の 1 区切りに入る。
// / や ? を含むと、パスの区切りや問い合わせの部分が変わり、別の API を呼んでしまう。
// 文書は ID を「string」とだけ書き、形を決めていない
// （https://vercel.com/docs/rest-api/projects/retrieve-the-decrypted-value-of-an-environment-variable-of-a-project-by-id）。
// そのため、区切りや問い合わせの記号を含まない形だけを通す（scripts/seed-guard.ts と同じ考え方）。通らない本物の ID があっても止まるだけ。
// 変数の行の ID は、パスを組み立てる所（envRowPath）で確かめる。パスに入らない ID（今回入れる変数以外の変数）の形で止めないためと、
// パスを組み立てる所を足したときに、確かめが離れた所に残って付いてこない、ということを防ぐため
export const VERCEL_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

// 変数 1 行を指す API のパス。値を復号して読む API は v1、書き換える API は v9 で、版が違う
// （読む: https://vercel.com/docs/rest-api/projects/retrieve-the-decrypted-value-of-an-environment-variable-of-a-project-by-id。
// 書き換える: https://vercel.com/docs/rest-api/projects/edit-an-environment-variable の PATCH /v9/projects/{idOrName}/env/{id}）
function envRowPath(version: 'v1' | 'v9', project: string, id: string): Check<{ path: string }> {
  if (!VERCEL_ID_SHAPE.test(id)) {
    return stop('Vercel の変数に、想定と違う形の ID があります。確かめきれないので止めます。');
  }
  return { ok: true, path: `/${version}/projects/${project}/env/${id}` };
}
export const envValuePath = (project: string, id: string) => envRowPath('v1', project, id);
export const envEditPath = (project: string, id: string) => envRowPath('v9', project, id);

// 変数の行の形を、入口で確かめて、判断に使う形にそろえる。一覧の返事と、手元の記録（下の parseRecord）の両方が通る。
// 外から来た値を型の断言（as）だけで通すと、想定外の型（行が null、target が数値、など）が後段の判断や前後の比べまで入り、
// そこで例外になって、書き込みの後の「確かめられていません」の案内を出す前に落ちる。入口で弾けば、案内の付いた理由で止まる。
// ID は前後の比べ（diffUntouched）で行を結び付ける鍵になる。空の ID や重複した ID があると、
// 別々の行が同じ鍵になり、変化を見落としうる
const bad = (what: string) => stop(`Vercel の変数の一覧に、想定と違う形の${what}があります。確かめきれないので止めます。`);
// fail は、読み手ごとに止める文が違うので、止める文を作る関数を受ける（既定は、一覧の文）
export function parseEnvRows(rows: readonly unknown[], fail: (what: string) => ReturnType<typeof stop> = bad): Check<{ envs: ExistingEnv[] }> {
  const seen = new Set<string>();
  const envs: ExistingEnv[] = [];
  for (const row of rows) {
    if (!isRecord(row)) return fail('行');
    if (!isStr(row.id) || row.id === '' || seen.has(row.id)) return fail('ID');
    seen.add(row.id);
    if (!isStr(row.key) || !isStr(row.type)) return fail('名前か種類');
    if (!isStrOrNone(row.visibility) || !isStrOrNone(row.gitBranch)) return fail('項目');
    // 文書は target を「配列か、production などの文字列」とする。項目が無い行も許す
    if (!(row.target === undefined || row.target === null || isStr(row.target) || isStrArray(row.target))) return fail('入れる先');
    if (!(row.customEnvironmentIds === undefined || row.customEnvironmentIds === null || isStrArray(row.customEnvironmentIds))) return fail('カスタム環境');
    if (!(row.updatedAt === undefined || row.updatedAt === null || typeof row.updatedAt === 'number')) return fail('更新日時');
    envs.push({
      id: row.id,
      key: row.key,
      type: row.type,
      // 項目を省かずに null で返す行もある。項目なしと同じに扱うため、ここでそろえ、使う側が null を考えなくてよいようにする。
      // null のままだと、isOwnConfigShape（項目が無いときは通す）が、null を secret などと同じに弾き、
      // 値を読める Config の行が、毎回、書き換えられない形として止まるため
      visibility: row.visibility ?? undefined,
      // 文字列のまま比べると 1 文字ずつに分かれるので、配列にそろえる
      target: isStr(row.target) ? [row.target] : (row.target ?? []),
      gitBranch: row.gitBranch ?? undefined,
      customEnvironmentIds: row.customEnvironmentIds ?? undefined,
      updatedAt: row.updatedAt ?? undefined,
      // 一覧の value は、Config でも暗号文で判断に使えないので、写さない
    });
  }
  return { ok: true, envs };
}

// 一覧の API の返事を、判断に使う形にそろえる。返事の形は
// https://vercel.com/docs/rest-api/reference/endpoints/projects/retrieve-the-environment-variables-of-a-project-by-id-or-name
export function readEnvList(body: unknown): Check<{ envs: ExistingEnv[] }> {
  if (!isRecord(body)) return stop('Vercel の変数の一覧の形が想定と違います。');
  const { envs, hiddenProductionEnvCount } = body;
  if (!Array.isArray(envs)) return stop('Vercel の変数の一覧の形が想定と違います。');
  const pagination = isRecord(body.pagination) ? body.pagination : undefined;
  // 見えない変数があると、同じ名前が既にあるかを確かめきれない
  if (hiddenProductionEnvCount) {
    return stop('この権限では読めない Production の変数があります。確かめきれないので止めます。');
  }
  // 次のページがあると、そこにある変数を見落とし、前後の比べが一部だけになる
  if (pagination?.next != null) {
    return stop('Vercel の変数の一覧が 1 回の返事に収まっていません。確かめきれないので止めます。');
  }
  return parseEnvRows(envs);
}

// 書き込む前の一覧の記録（値を含めない）。前後の比べに使う項目だけを持つ。
// 次の実行で、書き込みの後に確かめられなかったプロジェクトを、書き込む前と比べるため。
// 変数の ID とプロジェクトの ID は環境固有の識別子なので、記録は .gitignore で外したフォルダに置く
const RECORD_VERSION = 1;
export function buildRecord(projectId: string, envs: readonly ExistingEnv[]): string {
  const rows = envs.map(({ id, key, type, visibility, target, gitBranch, customEnvironmentIds, updatedAt }) => ({
    id, key, type, visibility, target, gitBranch, customEnvironmentIds, updatedAt,
  }));
  return JSON.stringify({ version: RECORD_VERSION, projectId, envs: rows });
}
// 読めない（壊れている、別のプロジェクトの物、形が違う）ときは、理由を付けて止める。黙って捨てない
export function parseRecord(text: string, projectId: string): Check<{ envs: ExistingEnv[] }> {
  const unreadable = (what: string) => stop(`書き込む前の記録を読めません（${what}）。`);
  const parsed = parseJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return unreadable('JSON として読めない');
  const { version, projectId: recordProjectId, envs } = parsed.value;
  if (version !== RECORD_VERSION || !Array.isArray(envs)) return unreadable('形が想定と違う');
  if (recordProjectId !== projectId) return unreadable('別のプロジェクトの記録');
  return parseEnvRows(envs, (what) => unreadable(`想定と違う形の${what}がある`));
}

// 作成の API の 201 の返事は、failed（配列）が必須の物（返事の形は
// https://vercel.com/docs/rest-api/reference/endpoints/projects/create-one-or-more-environment-variables の 201。
// 文書の required は failed だけで、created は、変数 1 件の物か配列かの 2 通りで必須ではない）。
// 文書にある形（オブジェクトで、failed が配列）だけを通し、それ以外は失敗として返す。
// 想定外の形を成功と扱うと、書けていないのに次の変数や本番へ進むため。
// 文書は、1 件で送ったときに 201 のまま failed に失敗が入るかを書いていない。1 件ずつ送っていても、その場合に備えて見る。
// failed の各項目には値（error.value）も入るので、名前と理由のコードだけを返す
export function createFailures(body: unknown): string[] {
  if (!isRecord(body)) return ['（返事の形が想定と違います）'];
  if (body.error !== undefined) return ['（返事がエラーでした）'];
  if (!Array.isArray(body.failed)) return ['（返事の形が想定と違います）'];
  return body.failed.map((f: unknown) => {
    // 項目が null などだと、名前を読もうとして例外になり、失敗した変数の名前が案内から消えるため、形を確かめる
    if (!isRecord(f)) return '（返事の形が想定と違います）';
    const err = isRecord(f.error) ? f.error : undefined;
    const key = err?.key ?? err?.envVarKey;
    const code = err?.code;
    return `${typeof key === 'string' ? key : '（名前が返っていません）'}${typeof code === 'string' ? `（${code}）` : ''}`;
  });
}

// 書き換える API の 200 の返事は、変数 1 件のオブジェクトで、null もありうる（文書の schema に nullable とある。
// https://vercel.com/docs/rest-api/projects/edit-an-environment-variable）。
// 成功の返事の形が文書で決まりきっていないので、成功の形は決めつけず、失敗と分かる形（error の項目）だけを失敗にする。
// 書けたかどうかは、書き込みの後の読み戻しで確かめる（デモに書いたときは、それが通らなければ止まり、本番には書かない）
export function editFailures(body: unknown): string[] {
  if (isRecord(body) && body.error !== undefined) return ['（返事がエラーでした）'];
  return [];
}

// 識別子は、プロジェクト名やチームの slug のように画面に残したくない物なので、外のコマンドのエラーに混ざっても伏せる。
// 長い順に置き換える。短い識別子が長い識別子の一部だと、短いほうを先に置き換えたとき、長いほうの残りが画面に出るため。
// 空の文字列は飛ばす。空で split すると 1 文字ずつに分かれ、全部の文字の間に *** が入るため
export function redact(text: string, secrets: readonly string[]): string {
  return [...secrets].sort((a, b) => b.length - a.length).reduce((t, s) => (s ? t.split(s).join('***') : t), text);
}

// 外のコマンドの出力を、意味のある行に分ける。
// Claude Code の中で動かすと、Vercel CLI はエラーの前に < で始まる行（Claude Code 向けの案内）を出すため、それを除く
export function meaningfulLines(text: string): string[] {
  return text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('<'));
}

// 外のコマンドの標準エラーから、理由が書かれた 1 行を選ぶ
export function pickErrorLine(stderr: string): string {
  const lines = meaningfulLines(stderr);
  return lines.find((l) => /^error/i.test(l)) ?? lines[0] ?? '';
}
