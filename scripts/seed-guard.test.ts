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

  it('本番の ID が無ければ止める（比べる相手が無いと確認が働かない）', () => {
    expect(checkSeedTarget('demo-id', undefined).ok).toBe(false);
    expect(checkSeedTarget('demo-id', '').ok).toBe(false);
  });

  it('デモの ID が無ければ止める', () => {
    expect(checkSeedTarget(undefined, 'prod-id').ok).toBe(false);
    expect(checkSeedTarget('', 'prod-id').ok).toBe(false);
  });

  it('本番の ID がスプレッドシート ID の形でなければ止める（プレースホルダや URL は空でないので比較を通ってしまう）', () => {
    expect(checkSeedTarget('demo-id', '（スプレッドシートIDをここに）').ok).toBe(false);
    expect(checkSeedTarget('demo-id', 'https://docs.google.com/spreadsheets/d/prod-id/edit').ok).toBe(false);
    expect(checkSeedTarget('demo-id', 'prod id').ok).toBe(false);
  });

  it('デモの ID がスプレッドシート ID の形でなければ止める', () => {
    expect(checkSeedTarget('（スプレッドシートIDをここに）', 'prod-id').ok).toBe(false);
    expect(checkSeedTarget('https://docs.google.com/spreadsheets/d/demo-id/edit', 'prod-id').ok).toBe(false);
    expect(checkSeedTarget('demo id', 'prod-id').ok).toBe(false);
  });

  it('止めるときは理由のメッセージを返す', () => {
    const result = checkSeedTarget('demo-id', undefined);
    expect(result.ok === false && result.messages.length > 0).toBe(true);
  });
});
