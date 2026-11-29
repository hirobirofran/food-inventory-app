import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { execute, type Run } from './vercel-env-flow';

// npm run vercel:env-wif の入口。流れの本体は vercel-env-flow.ts にある。
// 外のコマンドを呼ぶ所だけをここに置くのは、流れの全体を、外のコマンドを作り物に差し替えて
// テストで動かせるようにするため（本物の Vercel と GCP を動かさずに、途中で失敗したときの動きを確かめる）。
// 引数の形（SAFE_ARG）は流れの側が確かめた後なので、ここでは Windows 向けに囲むだけ

// Vercel に送る本文（値）は、引数に載せず、ファイルで渡す。プールとプロバイダの ID は、リポジトリにある公開の値なので、
// 存在を確かめる gcloud の引数に載る。Windows では .cmd を呼ぶためシェル経由にする
function run(cmd: string, args: string[], opts: { cwd?: string } = {}): Run {
  const result =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args.map((a) => `"${a}"`)].join(' '), { shell: true, encoding: 'utf8', cwd: opts.cwd })
      : spawnSync(cmd, args, { encoding: 'utf8', cwd: opts.cwd });
  return {
    ok: result.status === 0 && !result.error,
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
