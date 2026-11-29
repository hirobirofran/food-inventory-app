import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { execute, type Run } from './vercel-env-flow';

// npm run vercel:env-wif の入口。流れの本体は vercel-env-flow.ts にある。
// 外のコマンドを呼ぶ所だけをここに置くのは、流れの全体を、外のコマンドを作り物に差し替えて
// テストで動かせるようにするため（本物の Vercel と GCP を動かさずに、途中で失敗したときの動きを確かめる）。
// 引数の形（SAFE_ARG）は流れの側が確かめた後なので、ここでは Windows 向けに囲むだけ

// Vercel に送る本文（値）は、引数に載せず、ファイルで渡す。プールとプロバイダの ID は、リポジトリにある公開の値なので、
// 存在を確かめる gcloud の引数に載る。Windows では .cmd を呼ぶためシェル経由にする
//
// 実行の期限を付けるのは、通信が戻らないコマンドで、スクリプトが止まったままになると、書き込みの途中でも、
// 読み戻しと前後の比べ、案内に進めず、どこまで反映したかが分からないため。
// 長さは、手元で測った 1 回の時間（gcloud は数秒、vercel は 2 秒弱）に対して、遅い通信でも通る余裕を持たせ、
// 戻らない通信は待ちきらない所に置く。短すぎると、遅いだけの正常な呼び出しを失敗にして、書き込みの途中で止めてしまう
const COMMAND_TIMEOUT_MS = 60_000;

// 期限を超えたとき、spawnSync は子を SIGTERM で止めて戻り、error の code は ETIMEDOUT になる
// （https://nodejs.org/api/child_process.html の spawnSync の timeout と killSignal の項）。
// Windows では、シェル（cmd.exe）を止めるだけで、その先で動いている vercel や gcloud は止まらないことがある
// （2026-11-29 に、この機で、.cmd の中の node を期限で止めると、呼び出しは期限どおりに戻るが、node は残って動き続けることを確かめた）。
// なので、期限を超えた書き込みは、後から反映されうる物として扱う（流れの側の文）
function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Run {
  const common = { encoding: 'utf8', cwd: opts.cwd, timeout: COMMAND_TIMEOUT_MS } as const;
  const result =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args.map((a) => `"${a}"`)].join(' '), { ...common, shell: true })
      : spawnSync(cmd, args, common);
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return {
    ok: result.status === 0 && !result.error,
    timedOut,
    stdout: (result.stdout ?? '').replace(/\r/g, ''),
    stderr: result.stderr ?? '',
  };
}

// 書き込む前の一覧の記録を置くフォルダ。リポジトリ直下に置くのは、.env.local と同じく、リポジトリ直下から動かす前提（docs/SETUP.md の 9 章）で、
// 見つけやすく、.gitignore で外せるため。名前は .gitignore と合わせる
const RECORD_DIR_NAME = '.vercel-env-wif-records';

process.exitCode = execute({
  recordDir: join(process.cwd(), RECORD_DIR_NAME),
  run,
  env: process.env,
  argv: process.argv.slice(2),
  log: (line) => console.log(line),
  error: (line) => console.error(line),
});
