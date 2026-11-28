export type SeedTargetCheck = { ok: true; demoSheetId: string } | { ok: false; messages: string[] };

// Sheets API の文書が URL から ID を取り出すときに示している文字の範囲
// （英数字・`-`・`_`）に合わせる。
const SPREADSHEET_ID_SHAPE = /^[A-Za-z0-9_-]+$/;

// seed は消してから書き直すので、向き先を取り違えると本番のデータが消える。
// Sheets の API を呼ぶ前に、副作用なしで判定できるよう関数に切り出している。
export function checkSeedTarget(demoSheetId: string | undefined, prodSheetId: string | undefined): SeedTargetCheck {
  if (!demoSheetId) {
    return {
      ok: false,
      messages: [
        'Missing DEMO_SHEET_ID in .env.local',
        'Set DEMO_SHEET_ID to the demo spreadsheet ID (must be different from GOOGLE_SPREADSHEET_ID).',
      ],
    };
  }
  // 比べる相手が無いと、デモの ID に本番の ID を入れても気づけない。
  // 認証が鍵から ADC に変わると seed に必須の変数が減り、本番の ID を書かないままになりやすい。
  if (!prodSheetId) {
    return {
      ok: false,
      messages: [
        'Missing GOOGLE_SPREADSHEET_ID in .env.local',
        'It is needed only to confirm that DEMO_SHEET_ID is not the production spreadsheet.',
      ],
    };
  }
  // プレースホルダや URL が残っていても空ではないので、同じかどうかの比較を通ってしまう。
  // ID として使えない値は、比べる前に止める。
  for (const [name, value] of [
    ['DEMO_SHEET_ID', demoSheetId],
    ['GOOGLE_SPREADSHEET_ID', prodSheetId],
  ] as const) {
    if (!SPREADSHEET_ID_SHAPE.test(value)) {
      return {
        ok: false,
        messages: [
          `${name} does not look like a spreadsheet ID.`,
          'Set only the ID part of the spreadsheet URL (the part after /spreadsheets/d/).',
        ],
      };
    }
  }
  if (demoSheetId === prodSheetId) {
    return {
      ok: false,
      messages: [
        'Refusing to seed: DEMO_SHEET_ID matches GOOGLE_SPREADSHEET_ID.',
        'This script only writes to the demo spreadsheet. Aborting to avoid overwriting production.',
      ],
    };
  }
  return { ok: true, demoSheetId };
}
