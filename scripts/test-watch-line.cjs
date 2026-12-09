// 見張りの LINE の決まり（lib/watch-line.ts）を、時刻を指定して確かめる（2026-12-09。確認レビューの指摘 1・2）
//   ・朝のまとめに入った分（merged）・日報で送った分（briefed）は、1 日 10 通に数えない（朝のまとめ 1 通だけ数える）
//   ・夜中に「今すぐ見張りを回す」を押しても、ためた分は夜中には送らない（10:00〜23:30 だけ）
// 使い捨ての DB（OS の一時フォルダ）と、にせの LINE の口（手元の HTTP）を使う。本物には触らない。
//   node scripts/test-watch-line.cjs
const http = require("http");
const os = require("os");
const path = require("path");
const fs = require("fs");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-line-"));
process.env.TURSO_DATABASE_URL = "file:" + path.join(dir, "t.db");
delete process.env.TURSO_AUTH_TOKEN;
process.env.OFFICE_NOTIFY_TOKEN = "test-token";

let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) { pass++; console.log("✓ " + name); } else { fail++; console.log("✗ " + name, extra ?? ""); } };

const sent = [];
const server = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => { try { sent.push(JSON.parse(b)); } catch { /* */ } res.writeHead(200); res.end("{}"); });
});

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.OFFICE_NOTIFY_URL = `http://127.0.0.1:${server.address().port}/notify`;
  const jiti = require("jiti")(__filename, { interopDefault: true });
  const L = jiti("../src/lib/watch-line.ts");
  const db = jiti("../src/lib/db.ts");

  // 日本時間の時刻（ミリ秒）
  const JST = 9 * 3600_000;
  const at = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) - JST;

  // ---- 夜のあいだに 9 件ためる（23:40〜23:59）----
  for (let i = 0; i < 9; i++) {
    const st = await L.lineNow(`night:${i}`, [{ key: `x${i}`, head: `⚠️ 夜の${i}`, reason: "r" }], undefined, at(2026, 12, 9, 23, 40 + i));
    if (st !== "held") check("夜の分は held", false, st);
  }
  check("夜（23:30 より後）は送らない（held）", sent.length === 0);

  // ---- 夜中 2:00 に「今すぐ見張りを回す」＝朝のまとめを呼んでも、送らない ----
  const m2 = await L.flushMorning(at(2026, 12, 10, 2, 0));
  check("夜中 2:00 には、ためた分を送らない", m2.state === "later" && sent.length === 0, m2);

  // ---- 朝 10:00 に 1 通にまとめて送る ----
  const m10 = await L.flushMorning(at(2026, 12, 10, 10, 0));
  check("朝 10:00 に 1 通にまとめて送る", m10.state === "sent" && m10.count === 9 && sent.length === 1, m10);
  check("宛先はオーナー個人", sent[0]?.target === "owner");
  check("4 行まで", String(sent[0]?.text || "").split("\n").length <= 4);
  const merged = await db.all("SELECT state FROM watch_line WHERE key LIKE 'night:%'");
  check("まとめに入った分は merged（数えない）", merged.every((r) => r.state === "merged"), merged);

  // ---- その日の昼: 朝のまとめ 1 通だけ数える＝あと 9 通すぐ送れる ----
  let sentNow = 0;
  for (let i = 0; i < 9; i++) {
    const st = await L.lineNow(`day:${i}`, [{ key: `d${i}`, head: `⚠️ 昼の${i}`, reason: "r" }], undefined, at(2026, 12, 10, 12, i));
    if (st === "sent") sentNow++;
  }
  check("朝のまとめのあとも、その日に 9 通すぐ送れる（夜の 9 件で上限を使い切らない）", sentNow === 9, sentNow);
  const over = await L.lineNow("day:over", [{ key: "d-over", head: "⚠️ 11通め", reason: "r" }], undefined, at(2026, 12, 10, 13, 0));
  check("11 通めは日報へ（brief）", over === "brief", over);

  // ---- 日報で送った分は briefed（数えない・もう一度は送らない）----
  const fb = await L.lineForBrief();
  check("日報に入れる分が取れる", fb.ids.length === 1, fb);
  await L.markBriefed(fb.ids, at(2026, 12, 10, 22, 30));
  const st = await db.get("SELECT state FROM watch_line WHERE key = 'day:over'");
  check("日報で送ったら briefed", st?.state === "briefed", st);
  check("日報のあとは、もう日報に入れない", (await L.lineForBrief()).ids.length === 0);

  // ---- 同じ key は 2 回作らない ----
  const dup = await L.lineNow("day:0", [{ key: "d0", head: "⚠️ 同じ", reason: "r" }], undefined, at(2026, 12, 10, 14, 0));
  check("同じ通知は 2 回送らない", dup === "duplicate", dup);

  // ---- 次の日は、また 10 通 ----
  const next = await L.lineNow("next:0", [{ key: "n0", head: "⚠️ 次の日", reason: "r" }], undefined, at(2026, 12, 11, 12, 0));
  check("次の日は、また送れる", next === "sent", next);

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(2); });
