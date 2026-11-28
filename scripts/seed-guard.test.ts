import { describe, expect, it } from 'vitest';
import { checkSeedTarget } from './seed-guard';

describe('checkSeedTarget', () => {
  it('デモと本番の ID が違えば通す', () => {
    expect(checkSeedTarget('demo-id', 'prod-id')).toEqual({ ok: true, demoSheetId: 'demo-id' });
  });

  it('デモの ID が本番と同じなら止める', () => {
    const result = checkSeedTarget('same-id', 'same-id');
    expect(result.ok).toBe(false);
  });

  // デモと本番のどちらの位置に入っても止まるべき値。本番の ID が無いと比べる相手が無く、
  // 確認が働かない。プレースホルダや URL は空でないので同じかどうかの比較を通ってしまうため、
  // ID の形でも止まることを確かめる。
  const notIds = [
    undefined,
    '',
    '（スプレッドシートIDをここに）',
    'https://docs.google.com/spreadsheets/d/some-id/edit',
    'some id',
  ];

  it.each(notIds)('デモの ID が %j なら止める', (value) => {
    expect(checkSeedTarget(value, 'prod-id').ok).toBe(false);
  });

  it.each(notIds)('本番の ID が %j なら止める', (value) => {
    expect(checkSeedTarget('demo-id', value).ok).toBe(false);
  });

  it('止めるときは理由のメッセージを返す', () => {
    const result = checkSeedTarget('demo-id', undefined);
    expect(result.ok === false && result.messages.length > 0).toBe(true);
  });
});
