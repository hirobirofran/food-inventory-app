import { spawnSync } from 'node:child_process';
import type { Run } from './vercel-env-flow';

// 外のコマンドを呼ぶ所。入口（vercel-env-wif.ts）と別のファイルにあるのは、入口が読み込まれると動き出してしまい、
// テストが、この関数（引数の囲み方と、期限を超えたときの見分け）だけを動かせないため。
// 引数の形（SAFE_ARG）は流れの側が確かめた後なので、ここでは Windows 向けに囲むだけ。
// Windows では .cmd を呼ぶためシェル経由にする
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
// なので、期限を超えた書き込みは、後から反映されうる物として扱う（流れの側の文）。
// timeoutMs は、テストが短い期限で試すための物。入口は渡さない
export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Run {
  const common = { encoding: 'utf8', cwd: opts.cwd, timeout: opts.timeoutMs ?? COMMAND_TIMEOUT_MS } as const;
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
