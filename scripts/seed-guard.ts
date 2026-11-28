export type SeedTargetCheck = { ok: true; demoSheetId: string } | { ok: false; messages: string[] };

// Sheets API の文書は、ID を「英数字と一部の記号」とだけ書き、記号の種類は書いていない。
// https://developers.google.com/workspace/sheets/api/guides/concepts#spreadsheet-id
// そのため、URL の 1 区切りに現れる形だけを通す。通らない本物の ID があっても seed が止まるだけで、
// 取り違えたシートを消す側には倒れない。
const SPREADSHEET_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

// 止める分岐ごとに違うのはメッセージだけなので、返す形はここ 1 か所で決める。
const fail = (...messages: string[]): SeedTargetCheck => ({ ok: false, messages });

// seed は消してから書き直すので、向き先を取り違えると本番のデータが消える。
// Sheets の API を呼ぶ前に、副作用なしで判定できるよう関数に切り出している。
export function checkSeedTarget(demoSheetId: string | undefined, prodSheetId: string | undefined): SeedTargetCheck {
  if (!demoSheetId) {
    return fail(
      'Missing DEMO_SHEET_ID in .env.local',
      'Set DEMO_SHEET_ID to the demo spreadsheet ID (must be different from GOOGLE_SPREADSHEET_ID).',
    );
  }
  // 比べる相手が無いと、デモの ID に本番の ID を入れても気づけない。
  // seed はデモの ID のほかに変数を読まないので、本番の ID は書き忘れやすい。
  if (!prodSheetId) {
    return fail(
      'Missing GOOGLE_SPREADSHEET_ID in .env.local',
      'It is needed only to confirm that DEMO_SHEET_ID is not the production spreadsheet.',
    );
  }
  // プレースホルダや URL が残っていても空ではないので、同じかどうかの比較を通ってしまう。
  // ID として使えない値は、比べる前に止める。
  for (const [name, value] of [
    ['DEMO_SHEET_ID', demoSheetId],
    ['GOOGLE_SPREADSHEET_ID', prodSheetId],
  ] as const) {
    if (!SPREADSHEET_ID_SHAPE.test(value)) {
      return fail(
        `${name} does not look like a spreadsheet ID.`,
        'Set only the ID part of the spreadsheet URL (the part between /spreadsheets/d/ and the next slash).',
      );
    }
  }
  if (demoSheetId === prodSheetId) {
    return fail(
      'Refusing to seed: DEMO_SHEET_ID matches GOOGLE_SPREADSHEET_ID.',
      'This script only writes to the demo spreadsheet. Aborting to avoid overwriting production.',
    );
  }
  return { ok: true, demoSheetId };
}
