import { sheets as sheetsApi, auth as googleAuth } from '@googleapis/sheets';
import { demoFoods } from './demoData';
import { checkSeedTarget } from './seed-guard';

const SHEET_NAME = 'inventory';
const HEADER = ['id', 'name', 'category', 'quantity', 'unit', 'expiryDate', 'storageLocation', 'minQuantity', 'note'];

function offsetToDate(offsetDays: number | null): string {
  if (offsetDays === null) return '';
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function main() {
  // 最初の API 呼び出しがシートを消すので、確認はその前に済ませる（理由は seed-guard.ts）
  const check = checkSeedTarget(process.env.DEMO_SHEET_ID, process.env.GOOGLE_SPREADSHEET_ID);
  if (!check.ok) {
    for (const message of check.messages) console.error(message);
    process.exit(1);
  }

  const spreadsheetId = check.demoSheetId;

  // 鍵は渡さない。手元の ADC（gcloud auth application-default login で作る
  // ログイン情報）を使うので、SA の鍵のファイルを PC に置かずに済む。
  const auth = new googleAuth.GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = sheetsApi({ version: 'v4', auth });

  console.log(`Clearing demo sheet ${spreadsheetId}...`);
  await sheets.spreadsheets.values.clear({
    spreadsheetId,
    range: `${SHEET_NAME}!A:I`,
  });

  const rows: string[][] = [HEADER];
  let idCounter = Date.now();
  for (const item of demoFoods) {
    rows.push([
      String(idCounter++),
      item.name,
      item.category,
      String(item.quantity),
      item.unit,
      offsetToDate(item.expiryOffsetDays),
      item.storageLocation,
      String(item.minQuantity),
      item.note,
    ]);
  }

  console.log(`Writing ${demoFoods.length} items + header...`);
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `${SHEET_NAME}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: rows },
  });

  console.log(`Done. Seeded ${demoFoods.length} items to demo sheet.`);
}

main().catch((err) => {
  console.error(err);
  // ADC が無い・種類が違うときは、ライブラリのエラーだけでは直し方が分からない
  console.error('If this is an authentication error, see "デモのシートを入れ直す（seed）" in docs/SETUP.md.');
  process.exit(1);
});
