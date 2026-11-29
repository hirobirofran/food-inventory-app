import { describe, expect, it } from 'vitest';
import { run } from './vercel-env-run';

// 本物の外のコマンド（node）を呼ぶ。流れのテストは run を作り物に差し替えるので、ここだけが、
// 引数の囲み方と、期限を超えたときの見分けを、本物の起動で確かめる（Windows では、シェル経由の囲み方が効く）
describe('run', () => {
  it('SAFE_ARG が通す記号を含む引数が、そのまま 1 つの引数として届く', () => {
    // 引数の切れ目が崩れると、個数か中身が変わる。引用符を使わない書き方にして、囲みの外側の引用符と混ざらないようにする
    const sample = 'a=(b)@c:/d._-';
    const script = 'process.argv.slice(1).forEach(function(a){console.log(a)})';
    const r = run('node', ['-e', script, sample, 'x', 'y=z']);
    expect(r.ok).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.split('\n').filter(Boolean)).toEqual([sample, 'x', 'y=z']);
  });

  it('終了コードが 0 でなければ ok は false で、標準エラーを返す', () => {
    const r = run('node', ['-e', 'console.error(1);process.exit(3)']);
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.stderr).toContain('1');
  });

  it('期限を超えたら、timedOut が true で、ok は false', () => {
    // Windows では、期限で止まるのは外側のシェルだけで、先の node は残る（run のコメント）。残っても、数秒で終わる長さにする
    const r = run('node', ['-e', 'setTimeout(function(){},4000)'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
  });
});
