// 日本酒の見張り（2026-12-09）を、ローカルで通して確かめる。本番には向けないこと。
//   node scripts/test-sake-watch.cjs
//
// 自分で立てて、終わったら止めて消すもの（scripts/test-kitchen-soldout.cjs と同じ作り）:
//   ・使い捨ての DB（OS の一時フォルダ）。本物の DB には、ぜったいに触らない（TURSO_DATABASE_URL を、ここで上書きする）
//   ・AI（Anthropic の API）と、OS の LINE の窓口（/api/office/notify）の代わりをする、にせもののサーバー。本物には 1 回も送らない
//   ・この酒コレの dev サーバー
// 鍵の値（local-test-…）は、どれもローカルのテスト用。本番の鍵ではない。
// LINE を「すぐ送る」のは 10:00〜23:30（日本時間）だけ。それ以外の時間に回したときは「朝にまとめる（held）」を確かめる。
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const net = require("net");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 3476);
const MOCK_PORT = Number(process.env.MOCK_PORT || 3477);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = "local-test-kitchen-0002";
const CRON = "local-test-cron-0002";
const NOTIFY = "local-test-notify-0002";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`✓ ${name}`); }
  else { fail++; console.error(`✗ ${name}${detail !== "" ? ` … ${(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 900)}` : ""}`); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sake-watch-"));
const dbFile = path.join(dir, "sake.db").replace(/\\/g, "/");
let child = null, mock = null, cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { if (child && child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* */ }
  try { if (mock) mock.close(); } catch { /* */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { cleanup(); process.exit(130); });
process.on("exit", cleanup);
const portFree = (port) => new Promise((resolve) => { const s = net.createServer(); s.once("error", () => resolve(false)); s.once("listening", () => s.close(() => resolve(true))); s.listen(port, "127.0.0.1"); });

// 日本時間でいま LINE をすぐ送る時間か（lib/watch-store.ts の inLineHours と同じ）
const jst = () => { const d = new Date(Date.now() + 9 * 3600_000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const LINE_NOW = () => jst() >= 600 && jst() <= 23 * 60 + 30;

// ---- にせものの AI と LINE ----
const aiCalls = [];
const reports = []; // 内容チェック（report の道具）の答え（呼ばれた順）
const lines = []; // LINE（OS の窓口）に届いた本文
let notifyFail = false;
const sysText = (j) => (typeof j.system === "string" ? j.system : Array.isArray(j.system) ? j.system.map((b) => b.text || "").join("") : "");
function startMock() {
  mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      let j = {};
      try { j = JSON.parse(body); } catch { /* */ }
      if (req.method === "GET" && req.url.startsWith("/food")) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, items: [] })); return; }
      if (req.url.startsWith("/notify")) {
        if (notifyFail) { res.writeHead(500); res.end("{}"); return; }
        lines.push({ token: j.token, target: j.target, text: j.text });
        res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); return;
      }
      if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) { res.writeHead(404); res.end("{}"); return; }
      aiCalls.push({ beta: String(req.headers["anthropic-beta"] || ""), body: j });
      const sys = sysText(j);
      const reply = (content, stop = "end_turn", usage = { input_tokens: 10, output_tokens: 10 }) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "msg_local", type: "message", role: "assistant", model: j.model || "x", content, stop_reason: stop, stop_sequence: null, usage }));
      };
      if (Array.isArray(j.tools) && j.tools.some((t) => t.name === "report")) {
        const r = reports.shift();
        if (!r) { res.writeHead(500); res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "答えが無い" } })); return; }
        return reply([{ type: "tool_use", id: "toolu_local", name: "report", input: r }], "tool_use",
          { input_tokens: 100000, output_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 3 } });
      }
      if (sys.includes("確かめる係")) return reply([{ type: "text", text: JSON.stringify({ brewery: "", prefecture: "", sure: false, note: "見つからない" }) }]);
      if (sys.includes("コピーライター")) return reply([{ type: "text", text: "テストの紹介文です。" }]);
      if (sys.includes("translator")) return reply([{ type: "text", text: "[]" }]);
      // ラベル読み取り
      return reply([{ type: "text", text: JSON.stringify({ brand: "テスト銘柄", sub_name: "", brewery: "テスト酒造", prefecture: "高知県", grade: "純米", taste_tags: ["辛口"], pairings: [], taste_chart: { sweet: 2, acid: 2, aroma: 2, sharp: 3 }, description: "x", label_color: "#123456", confidence: 0.9, bbox: { x: 0, y: 0, w: 1, h: 1 } }) }]);
    });
  });
  return new Promise((resolve) => mock.listen(MOCK_PORT, "127.0.0.1", resolve));
}

let cookie = "";
async function call(pathname, opt = {}) {
  for (let i = 0; i < 8; i++) {
    const r = await fetch(BASE + pathname, { redirect: "manual", ...opt, headers: { ...(opt.headers || {}), ...(cookie ? { cookie } : {}) } }).catch(() => null);
    if (r) {
      const text = await r.text();
      if (!(r.status === 500 && !text.trim().startsWith("{"))) { let j = {}; try { j = JSON.parse(text); } catch { /* */ } return { status: r.status, j, headers: r.headers, text }; }
    }
    await sleep(1500);
  }
  return { status: 0, j: {}, headers: new Headers(), text: "" };
}
const W = (body) => call("/api/admin/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const PATCH = (id, body) => call(`/api/admin/sakes/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const MO = (orderId, items) => call(`/api/order/consume?token=${TOKEN}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId, table: "5", items }) });
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn().catch(() => false)) return true; await sleep(400); } return false; };

const report = (fields, claims = []) => ({
  label_text: "テストのラベル",
  fields: ["brand", "sub_name", "brewery", "prefecture", "grade", "rice", "nama", "season"].map((k) => ({
    field: k, verdict: "ok", current: "", correct: "", evidence: "", source: "label", url: "", need_back_label: false, ...(fields[k] || {}),
  })),
  claims,
});

(async () => {
  if (!(await portFree(PORT)) || !(await portFree(MOCK_PORT))) { console.error(`✗ ポート ${PORT} か ${MOCK_PORT} が使われています`); process.exit(2); }
  await startMock();
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME || os.homedir(), NEXT_TELEMETRY_DISABLED: "1",
    TURSO_DATABASE_URL: "file:" + dbFile, TURSO_AUTH_TOKEN: "local-test-unused",
    MO_KITCHEN_TOKEN: TOKEN, SAKE_BRIDGE_SECRET: "local-test-bridge-0002",
    ANTHROPIC_API_KEY: "local-test-ai-key-0002", ANTHROPIC_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`, ANTHROPIC_AUTH_TOKEN: "",
    CRON_SECRET: CRON, MO_FOOD_SOLDOUT_URL: `http://127.0.0.1:${MOCK_PORT}/food`,
    OFFICE_NOTIFY_TOKEN: NOTIFY, OFFICE_NOTIFY_URL: `http://127.0.0.1:${MOCK_PORT}/notify`, SAKE_NOTIFY_TARGET: "group",
    BLOB_READ_WRITE_TOKEN: "", SMAREGI_CLIENT_ID: "", SMAREGI_CLIENT_SECRET: "",
  };
  const log = fs.createWriteStream(path.join(dir, "dev.log"));
  child = spawn("npx", ["next", "dev", "-p", String(PORT), "-H", "127.0.0.1"], { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(log); child.stderr.pipe(log);
  let up = false;
  for (let i = 0; i < 90 && !up; i++) { await sleep(2000); const r = await fetch(`${BASE}/api/admin/login`).catch(() => null); up = !!r && r.status === 200; }
  if (!up) { console.error("✗ dev サーバーが立ち上がらない"); console.error(fs.readFileSync(path.join(dir, "dev.log"), "utf8").slice(-2000)); process.exit(1); }
  if (!fs.existsSync(dbFile)) { console.error("✗ 使い捨ての DB が出来ていない（本物の DB につないでいるおそれ）。止める"); process.exit(1); }
  const { createClient } = require(path.join(ROOT, "node_modules", "@libsql", "client"));
  const db = createClient({ url: "file:" + dbFile });
  await db.execute("PRAGMA busy_timeout = 5000").catch(() => {});
  const q2 = (x) => q(typeof x === "string" ? x : x.sql, typeof x === "string" ? [] : x.args);
  // サーバーが同時に書いていると SQLITE_BUSY になる → 少し待って、やり直す
  const q = async (sql, args = []) => {
    for (let i = 0; ; i++) {
      try { return (await db.execute({ sql, args })).rows; }
      catch (e) { if (!/SQLITE_BUSY/.test(String(e && e.code)) || i >= 20) throw e; await sleep(250); }
    }
  };
  if (Number((await q("SELECT COUNT(*) AS n FROM sakes"))[0].n) !== 0) { console.error("✗ 空のはずの DB に日本酒がある。止める"); process.exit(1); }

  // ---- ログイン（オーナー「杉本」。パスワードなしの設定）----
  const lg = await fetch(`${BASE}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "杉本" }) });
  cookie = (lg.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  check("準備: オーナーでログイン", lg.ok && cookie.includes("sksl_staff"), lg.status);

  // ---- 見本のお酒 ----
  const ins = (id, brand, sub, o = {}) => db.execute({
    sql: `INSERT INTO sakes (id, brand, sub_name, brewery, prefecture, grade, price, status, archived, stock_count, sort_order, bottle_size, delivered_at, description, smaregi_product_id)
          VALUES (?, ?, ?, ?, ?, ?, 900, ?, 0, ?, ?, ?, datetime('now','localtime','-${o.deliveredDaysAgo ?? 1} days'), ?, ?)`,
    args: [id, brand, sub, o.brewery ?? "テスト酒造", o.pref ?? "高知県", o.grade ?? "純米", o.status || "available", o.stock ?? null, id, o.size || "1.8L", o.desc || "", o.pid ?? ""],
  });
  await ins(1, "成龍", "然", { brewery: "成龍酒造", pref: "愛知県", grade: "純米吟醸", pid: "P1" });
  await ins(2, "テスト神奈川", "", { pref: "神奈川" });
  await ins(3, "テスト栃木", "", { pref: "栃木県さくら市" });
  await ins(4, "義侠", "", { brewery: "山忠本家譲造", pref: "愛知県" });
  await ins(5, "川口納豆", "ササニシキ", { brewery: "金の井酒造", pref: "宮城県", grade: "ササニシキ" });
  await ins(6, "真澄", "奥伝寒造り", { brewery: "宮坂醸造", pref: "長野県" });
  await ins(7, "真澄", "奥伝寒造り", { brewery: "宮坂醸造", pref: "長野県" });
  await ins(8, "酔鯨", "吟麗", { brewery: "酔鯨酒造", pref: "高知県" });
  await ins(9, "酔鯨", "特別純米", { brewery: "酔鯨酒造", pref: "高知県" });
  await ins(10, "酔鯨", "純米", { brewery: "酔鯨酒造", pref: "北海道" });
  await ins(11, "空欄テスト", "", { brewery: "", pref: "" });
  await ins(12, "残数テスト", "", { stock: 2 });
  await ins(13, "720テスト", "", { size: "720ml", deliveredDaysAgo: 2 });
  await ins(14, "売切テストA", "");
  await ins(15, "売切テストB", "");
  await ins(16, "売切テストC", "");
  await ins(17, "戻しテスト", "");
  await ins(18, "残数入りテスト", "");
  await ins(19, "天狗舞", "旨醇", { brewery: "車多酒造", pref: "石川県", grade: "特別純米" });
  // 720ml の瓶（8 杯分）に、もう 8 杯出ている（瓶の始まり＝納品日の後）
  await q2({ sql: "INSERT INTO audit_logs (store_id, action, payload, created_at) VALUES (1, 'order.placed', ?, datetime('now','localtime','-1 hours'))", args: [JSON.stringify({ source: "mo", items: [{ sakeId: 13, quantity: 8, cups: 8 }] })] });

  // ---- ① AI を使わないチェック（今すぐ見張りを回す）----
  const run1 = await W({ action: "run" });
  check("①ルール: 今すぐ見張りを回す（AI は使わない）", run1.status === 200 && run1.j.ok, run1);
  const open1 = await call("/api/admin/watch");
  const F = (pred) => (open1.j.open || []).find(pred);
  const fPref2 = F((f) => f.kind === "pref" && f.sakeId === 2);
  const fPref3 = F((f) => f.kind === "pref" && f.sakeId === 3);
  check("①ルール: 「神奈川」→「神奈川県」を出す", fPref2 && fPref2.detail.proposed === "神奈川県" && /今：神奈川 → 正しくは：神奈川県/.test(fPref2.reason), fPref2);
  check("①ルール: 「栃木県さくら市」→「栃木県」を出す", fPref3 && fPref3.detail.proposed === "栃木県", fPref3);
  check("①ルール: 誤字「譲造 → 醸造」", !!F((f) => f.kind === "typo" && f.sakeId === 4 && f.detail.proposed === "山忠本家醸造"), open1.j.open);
  check("①ルール: 特定名称の欄に米の名前（ササニシキ）", !!F((f) => f.kind === "grade_mixed" && f.sakeId === 5), open1.j.open);
  check("①ルール: 同じ酒が2つ販売中（真澄 奥伝寒造り）", !!F((f) => f.kind === "dup" && JSON.stringify(f.detail.ids) === "[6,7]"), open1.j.open);
  const fBp = F((f) => f.kind === "brewery_pref" && f.sakeId === 10);
  check("①ルール: 同じ蔵元なのに県がちがう（多いのは高知県）", fBp && fBp.detail.proposed === "高知県", fBp);
  check("①ルール: 蔵元・県が空（要確認）", !!F((f) => f.kind === "empty" && f.sakeId === 11 && f.detail.field === "brewery") && !!F((f) => f.kind === "empty" && f.sakeId === 11 && f.detail.field === "prefecture"));
  check("①ルール: 正しいお酒（天狗舞・酔鯨 吟麗）には何も出さない", !F((f) => f.sakeId === 19 || f.sakeId === 8));
  const firstLine = await q("SELECT text, state FROM watch_line WHERE key LIKE 'rules-first:%'");
  check("LINE: はじめての全部チェックは 1 通にまとめる（1 本ずつ送らない）", firstLine.length === 1 && /はじめての全部チェック/.test(firstLine[0].text) && (await q("SELECT COUNT(*) AS n FROM watch_line"))[0].n === 1, firstLine);
  check(`LINE: いまは${LINE_NOW() ? "10:00〜23:30＝すぐ送る" : "時間外＝朝にまとめる（held）"}`, firstLine[0] && firstLine[0].state === (LINE_NOW() ? "sent" : "held"), firstLine);
  if (LINE_NOW()) check("LINE: 宛先はオーナー個人（日報の設定が group でも）・4 行まで", lines.length >= 1 && lines[0].target === "owner" && lines[0].text.split("\n").length <= 4, lines);
  const run2 = await W({ action: "run" });
  check("①ルール: もう一度回しても、同じことを 2 回作らない", run2.j.result && run2.j.result.rules === 0, run2.j);

  // 直す（県名）
  const fix2 = await W({ action: "fix", findingId: fPref2.id });
  const s2 = (await q("SELECT prefecture FROM sakes WHERE id = 2"))[0];
  check("直す: 1 回押したら、その項目だけ直る（神奈川県）", fix2.status === 200 && s2.prefecture === "神奈川県", [fix2, s2]);
  check("直す: 直した要確認は閉じる・記録が残る", Number((await q("SELECT COUNT(*) AS n FROM sake_watch WHERE id = ? AND status = 'resolved' AND resolution = 'fixed'", [fPref2.id]))[0].n) === 1 && (await q("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'watch.fix'"))[0].n >= 1);
  const fix2b = await W({ action: "fix", findingId: fPref2.id });
  check("直す: 2 回押しても、2 回書かない（もう済んでいます）", fix2b.status === 409, fix2b);
  // 合っている（同じ酒が 2 つ）
  const fDup = F((f) => f.kind === "dup");
  const ok1 = await W({ action: "ok", findingId: fDup.id });
  await W({ action: "run" });
  check("合っている: 押したら、内容が変わるまで聞かない", ok1.status === 200 && Number((await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'dup' AND status = 'open'"))[0].n) === 0);
  // 特定名称を直す（スマレジの番号でつながっていない＝先に知らせる）
  const fG = F((f) => f.kind === "grade_mixed");
  check("①ルール: 特定名称の欄の案（米の名前だけ＝分からない）", fG && fG.detail.proposed === "", fG);
  await q2("UPDATE sakes SET grade = '特別純米 ササニシキ' WHERE id = 5");
  await W({ action: "run" });
  const fG2 = (await call("/api/admin/watch")).j.open.find((f) => f.kind === "grade_mixed" && f.sakeId === 5);
  check("①ルール: 「特別純米 ササニシキ」→ 案は「特別純米」・前の要確認は閉じる", fG2 && fG2.detail.proposed === "特別純米" && Number((await q("SELECT COUNT(*) AS n FROM sake_watch WHERE id = ? AND status = 'resolved'", [fG.id]))[0].n) === 1, fG2);
  const g1 = await W({ action: "fix", findingId: fG2.id });
  check("直す: 銘柄・特定名称は、スマレジのメニュー名が変わると先に知らせる（まだ書かない）", g1.status === 409 && g1.j.needConfirm && /スマレジ/.test(g1.j.error) && (await q("SELECT grade FROM sakes WHERE id = 5"))[0].grade === "特別純米 ササニシキ", g1);
  const g2 = await W({ action: "fix", findingId: fG2.id, confirm: true });
  check("直す: 「それでも直す」で書く", g2.status === 200 && (await q("SELECT grade FROM sakes WHERE id = 5"))[0].grade === "特別純米", g2);

  // ---- ② 売切の見張り ----
  const before = lines.length;
  const mo1 = await MO(9001, [{ sakeId: 12, quantity: 2 }]);
  check("準備: MO の注文で残数 2 → 0", mo1.status === 200 && (await q("SELECT status, stock_count FROM sakes WHERE id = 12"))[0].status === "soldout", mo1);
  const chg12 = await until(async () => (await q("SELECT * FROM sake_changes WHERE sake_id = 12")).length >= 1);
  const c12 = (await q("SELECT * FROM sake_changes WHERE sake_id = 12 ORDER BY id DESC"))[0];
  check("記録: いつ・だれ・どこから・前と後の残数（注文で残数0）", chg12 && c12.source === "order" && c12.who === "お客様（MO）" && Number(c12.prev_stock) === 2 && Number(c12.next_stock) === 0 && c12.next_status === "soldout", c12);
  const fS12 = await until(async () => (await q("SELECT * FROM sake_watch WHERE kind = 'soldout' AND sake_id = 12")).length === 1);
  const s12 = (await q("SELECT * FROM sake_watch WHERE kind = 'soldout' AND sake_id = 12"))[0];
  check("②: 注文で残数0の自動売切＝「売切でいいですか？」（20杯分のうち2杯）", fS12 && /20杯分のうち、出たのは2杯です/.test(s12.reason) && /注文で残数が0/.test(s12.reason), s12);
  if (LINE_NOW()) check("②: すぐ LINE（売切になりました・理由・リンク）", await until(async () => lines.slice(before).some((l) => /売切になりました：残数テスト/.test(l.text) && /\/admin\/watch\/12/.test(l.text))), lines.slice(before));
  // 在庫ボードで売切（0 杯）→ 戻す（見張りの画面）
  const p14 = await PATCH(14, { status: "soldout" });
  const ok14 = await until(async () => (await q("SELECT * FROM sake_watch WHERE kind = 'soldout' AND sake_id = 14")).length === 1);
  const w14 = (await q("SELECT * FROM sake_watch WHERE kind = 'soldout' AND sake_id = 14"))[0];
  check("②: 在庫ボードの売切でも、出た杯数が少なければ聞く", p14.status === 200 && ok14 && /出たのは0杯です（在庫ボードの売切）/.test(w14.reason), w14);
  const bs14 = (await q("SELECT bottle_started_ms FROM sakes WHERE id = 14"))[0].bottle_started_ms;
  const r14 = await W({ action: "restore", findingId: w14.id });
  const s14 = (await q("SELECT status, bottle_started_ms FROM sakes WHERE id = 14"))[0];
  check("販売中に戻す: 1 回押したら戻る・同じ瓶のまま（瓶の始まりは変えない）", r14.status === 200 && s14.status === "available" && s14.bottle_started_ms === bs14, [r14, s14]);
  check("販売中に戻す: 記録に「見張りの画面」", (await q("SELECT COUNT(*) AS n FROM sake_changes WHERE sake_id = 14 AND source = 'watch_restore'"))[0].n === 1);
  // 30 分以内に戻された（在庫ボード）
  await PATCH(17, { status: "soldout" });
  await sleep(300);
  await PATCH(17, { status: "available" });
  check("②: 売切になって30分以内に在庫ボードで戻された", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'quick_restore' AND sake_id = 17"))[0].n === 1));
  check("瓶: 売切 → 販売中（在庫ボード）は新しい瓶", (await q("SELECT bottle_started_ms FROM sakes WHERE id = 17"))[0].bottle_started_ms != null);
  check("②: 戻ったら「売切でいいですか？」は自動で閉じる", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'soldout' AND sake_id = 17 AND status = 'open'"))[0].n === 0));
  // 残数を管理していない酒に、急に残数
  await PATCH(18, { stock: 5 });
  check("②: 残数を管理していない酒に、急に残数が入った", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'stock_new' AND sake_id = 18"))[0].n === 1));
  const fN = (await q("SELECT id FROM sake_watch WHERE kind = 'stock_new' AND sake_id = 18"))[0];
  await W({ action: "unmanage", findingId: fN.id });
  check("残数の管理をやめる: 1 回押したら残数なしに戻る", (await q("SELECT stock_count FROM sakes WHERE id = 18"))[0].stock_count === null);
  // 5 分以内に 3 本以上まとめて売切（KM の一覧から）
  for (const id of [15, 16, 19]) await call(`/api/kitchen/soldout?token=${TOKEN}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "soldout", sakeId: id }) });
  check("②: 5分以内に3本以上まとめて売切（KM の一覧）", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'soldout' AND sake_id IN (15,16,19) AND reason LIKE '%5分以内に%'"))[0].n >= 1));
  check("記録: KM の一覧（だれ＝KM）", (await q("SELECT COUNT(*) AS n FROM sake_changes WHERE sake_id = 15 AND source = 'km_list' AND who = 'KM'"))[0].n === 1);

  // ---- ③ ----
  // 瓶の始まりが記録されていない（見張りを入れる前からの瓶）＝数えない（納品日から数えると前の瓶まで足して、まちがって出る）
  await MO(9011, [{ sakeId: 13, quantity: 1 }]);
  await sleep(2500);
  check("③: 瓶の始まりが無いお酒には「押し忘れかも」を出さない", (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'over_bottle' AND sake_id = 13"))[0].n === 0);
  await q2({ sql: "UPDATE sakes SET bottle_started_ms = ? WHERE id = 13", args: [Date.now() - 2 * 86400000] });
  await MO(9002, [{ sakeId: 13, quantity: 1 }]);
  check("③: 瓶の量より多く出ているのに販売中（720ml で 10 杯）", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'over_bottle' AND sake_id = 13"))[0].n === 1));
  const fO = (await q("SELECT id FROM sake_watch WHERE kind = 'over_bottle' AND sake_id = 13"))[0];
  const nb = await W({ action: "newbottle", findingId: fO.id });
  check("2本目を開けた: 瓶の始まりを今にする（売切にはしない）", nb.status === 200 && (await q("SELECT status FROM sakes WHERE id = 13"))[0].status === "available" && (await q("SELECT bottle_started_ms FROM sakes WHERE id = 13"))[0].bottle_started_ms > Date.now() - 60000);
  await MO(9003, [{ sakeId: 8, quantity: 10 }]);
  check("③: 1回の注文が10杯以上", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'big_order' AND sake_id = 8"))[0].n === 1));
  await q2("UPDATE sakes SET delivered_at = datetime('now','localtime','-20 days'), bottle_started_ms = NULL WHERE id = 9");
  await W({ action: "run" });
  check("③: 販売中なのに14日間0杯（入荷7日より前）", (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'no_sales' AND sake_id = 9"))[0].n === 1);
  check("③: 入荷7日以内は出さない", (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'no_sales' AND sake_id = 2"))[0].n === 0);

  // ---- ① AI のチェック ----
  const callsBefore = aiCalls.length;
  await PATCH(19, { details: { brand: "天狗舞", sub_name: "旨醇", brewery: "車多酒造", prefecture: "石川県", grade: "純米", description: "x" } });
  await sleep(2500);
  check("AI: 試しのあいだ（設定 off）は、編集しても AI を呼ばない", aiCalls.filter((c) => (c.body.tools || []).some((t) => t.name === "report")).length === 0 && aiCalls.length - callsBefore <= 1, aiCalls.length - callsBefore);
  reports.push(report({ prefecture: { verdict: "wrong", correct: "愛媛県", evidence: "所在地：愛媛県西予市", source: "official", url: "https://example.com/seiryu" } }, [{ text: "全国新酒鑑評会金賞", reason: "公式サイトに記載なし" }]));
  const lb = lines.length;
  const ck = await W({ action: "check", sakeId: 1, cause: "trial" });
  check("AI: 1 本調べる（5本だけ調べる）・料金が出る", ck.status === 200 && ck.j.ok && ck.j.costUsd > 0.5 && ck.j.costUsd < 0.6, ck);
  const req = aiCalls.filter((c) => (c.body.tools || []).some((t) => t.name === "report")).pop();
  check("AI: claude-opus-5-5・Web 検索と Web の読み取り・report（strict）・断られたら回す", req && req.body.model === "claude-opus-5-5" && req.body.tools.some((t) => t.type === "web_search_20260318") && req.body.tools.some((t) => t.type === "web_fetch_20260318") && req.body.tools.some((t) => t.name === "report" && t.strict === true) && /server-side-fallback/.test(req.beta), req && { model: req.body.model, beta: req.beta });
  const fc = (await q("SELECT * FROM sake_watch WHERE kind = 'content' AND sake_id = 1"))[0];
  check("AI: 「今：愛知県 → 正しくは：愛媛県（蔵元の公式サイト）」", fc && fc.reason === "今：愛知県 → 正しくは：愛媛県（蔵元の公式サイト）" && /産地が違うかもしれません：成龍 然/.test(fc.title), fc);
  check("AI: 紹介文の確かめられない受賞歴", (await q("SELECT COUNT(*) AS n FROM sake_watch WHERE kind = 'claim' AND sake_id = 1"))[0].n === 1);
  check("AI: 試しは 1 本ずつ LINE を送らない", lines.length === lb && (await q("SELECT COUNT(*) AS n FROM watch_line WHERE key LIKE 'check:%'"))[0].n === 0);
  const sm = await W({ action: "summary", checkIds: [ck.j.checkId], label: "試しの5本" });
  check("AI: 最後に 1 通にまとめる", sm.status === 200 && (await q("SELECT text FROM watch_line WHERE key LIKE 'bulk:%'"))[0].text.includes("違うかもしれない 1件（都道府県1）"), sm);
  const d1before = JSON.stringify(await q("SELECT * FROM sakes WHERE id = 1"));
  const det = await call("/api/admin/watch?sakeId=1");
  check("確認画面: 開くだけでは何も変わらない・AI の結果と根拠が出る", det.status === 200 && JSON.stringify(await q("SELECT * FROM sakes WHERE id = 1")) === d1before && det.j.check.report.fields.find((f) => f.field === "prefecture").url === "https://example.com/seiryu", det.j.check);
  const fx = await W({ action: "fix", findingId: fc.id });
  check("直す（AI の結果）: 愛媛県になる（商品番号でつながっているので、そのまま）", fx.status === 200 && (await q("SELECT prefecture FROM sakes WHERE id = 1"))[0].prefecture === "愛媛県", fx);
  check("直す: 英語の訳を作り直す（AI の翻訳を呼ぶ）", await until(async () => aiCalls.some((c) => sysText(c.body).includes("translator"))));
  // 裏ラベル
  reports.push(report({ grade: { verdict: "unknown", evidence: "表ラベルに特定名称が無い", source: "none", need_back_label: true } }));
  const ck2 = await W({ action: "check", sakeId: 4, cause: "manual" });
  const fb = (await q("SELECT * FROM sake_watch WHERE kind = 'content' AND sake_id = 4"))[0];
  check("AI: 決めつけず「裏ラベルを撮ってください」", ck2.status === 200 && fb && /裏ラベルを撮ってください/.test(fb.title), fb);
  reports.push(report({}));
  const IMG = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=";
  const bl = await W({ action: "backlabel", sakeId: 4, image: IMG, media_type: "image/jpeg" });
  const blReq = aiCalls.filter((c) => (c.body.tools || []).some((t) => t.name === "report")).pop();
  check("裏ラベル: 写真を AI に読ませる（写真は残さない）", bl.status === 200 && JSON.stringify(blReq.body.messages[0].content).includes(IMG.slice(0, 30)), bl);
  check("裏ラベル: 読めたら、前の「裏ラベルを撮ってください」は閉じる", (await q("SELECT status FROM sake_watch WHERE id = ?", [fb.id]))[0].status === "resolved");
  // 自動で調べる（オーナーの OK のあと）・変わっていない酒は調べ直さない
  const md = await W({ action: "mode", on: true });
  check("設定: オーナーが「OK」で自動にする", md.status === 200 && (await q("SELECT value FROM settings WHERE key = 'watch_ai_mode'"))[0].value === "on");
  reports.push(report({}));
  await PATCH(6, { details: { brand: "真澄", sub_name: "奥伝寒造り", brewery: "宮坂醸造", prefecture: "長野県", grade: "純米", description: "変えた" } });
  check("AI: 自動のあいだは、内容を変えたら調べる", await until(async () => (await q("SELECT COUNT(*) AS n FROM sake_checks WHERE sake_id = 6 AND state = 'done'"))[0].n === 1, 30000));
  const n6 = aiCalls.length;
  await PATCH(6, { details: { brand: "真澄", sub_name: "奥伝寒造り", brewery: "宮坂醸造", prefecture: "長野県", grade: "純米", description: "変えた" } });
  await sleep(3000);
  check("AI: 内容が変わっていなければ、調べ直さない", (await q("SELECT COUNT(*) AS n FROM sake_checks WHERE sake_id = 6"))[0].n === 1 && aiCalls.filter((c, i) => i >= n6 && (c.body.tools || []).some((t) => t.name === "report")).length === 0);
  // 1 日 20 本
  for (let i = 0; i < 20; i++) await q2({ sql: "INSERT INTO sake_checks (sake_id, started_ms, state, cause) VALUES (99, ?, 'done', 'x')", args: [Date.now()] });
  const lim = await W({ action: "check", sakeId: 3, cause: "manual" });
  check("AI: 1日20本まで", lim.status === 429 && lim.j.limit, lim);

  // ---- LINE の決まり ----
  notifyFail = true;
  await q2("DELETE FROM watch_line WHERE state = 'sent'");
  await PATCH(16, { status: "available" }); // 戻す（新しい瓶）
  await PATCH(16, { status: "soldout" });
  if (LINE_NOW()) {
    check("LINE: 送れなかったら failed・在庫ボードに「LINEが送れていません」", await until(async () => (await call("/api/admin/watch")).j.line.failed >= 1));
  }
  notifyFail = false;
  const brief = await call(`/api/cron/daily-brief?dry=1&token=${CRON}`);
  const sec = (brief.j.text || "").split("■ 日本酒の見張り")[1] || "";
  check("日報: 「■ 日本酒の見張り」は最大5行・内容の間違いが一番上", brief.status === 200 && sec && sec.trim().split("\n").filter((l) => l.startsWith("・")).length <= 5 && /内容|産地|県名|誤字|特定名称|蔵元|同じ酒|空/.test(sec.trim().split("\n")[0]), brief.j.text);
  const cron = await call("/api/cron/watch", { headers: { authorization: `Bearer ${CRON}` } });
  check("朝10時: 見張りの定期実行が動く", cron.status === 200 && cron.j.ok, cron);
  if (!LINE_NOW()) check("朝10時: ためていた分を 1 通にまとめた（時間外なので、まとめもためる）", (await q("SELECT COUNT(*) AS n FROM watch_line WHERE state = 'held'"))[0].n >= 1);
  // 10 通まで
  if (LINE_NOW()) {
    for (let i = 0; i < 10; i++) await q2({ sql: "INSERT INTO watch_line (key, text, state, created_ms, sent_ms) VALUES (?, 'x', 'sent', ?, ?)", args: [`cap:${i}`, Date.now(), Date.now()] });
    await PATCH(15, { status: "available" });
    await PATCH(15, { status: "soldout" });
    check("LINE: 1日10通を超えた分は日報へ（brief）", await until(async () => (await q("SELECT COUNT(*) AS n FROM watch_line WHERE state = 'brief'"))[0].n >= 1));
  }
  // ログインしていない人が LINE のリンクを開く → ログインのあとで、その画面へ
  const saved = cookie; cookie = "";
  const red = await call("/admin/watch/12");
  cookie = saved;
  check("リンク: ログインしていなければ、ログインへ（戻り先つき）", (red.status === 307 || red.status === 308) && /\/admin\/login\?next=%2Fadmin%2Fwatch%2F12/.test(red.headers.get("location") || ""), [red.status, red.headers.get("location")]);
  // 登録の AI: 蔵元・県を確かめられなかったら空にして要確認
  const rec = await call("/api/admin/recognize", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image: IMG, media_type: "image/jpeg" }) });
  check("登録の AI: 蔵元・県を確かめられなければ空にして要確認", rec.status === 200 && rec.j.brewery === "" && rec.j.prefecture === "" && JSON.stringify(rec.j.needsCheck) === '["brewery","prefecture"]', rec.j);
  const labelReq = aiCalls.find((c) => /ラベル写真から日本酒を特定/.test(sysText(c.body)));
  check("登録の AI: 特定名称の選択肢に 大吟醸・吟醸・特別本醸造・表示なし", labelReq && /大吟醸\/吟醸\/特別本醸造\/本醸造\/普通酒\/表示なし/.test(sysText(labelReq.body)));
  // 見張りが失敗しても、操作は止めない（見張りの表を消してみる）
  await q2("DROP TABLE sake_watch");
  const p9 = await PATCH(9, { status: "soldout" });
  const mo9 = await MO(9004, [{ sakeId: 8, quantity: 1 }]);
  check("見張りが失敗しても、売切と注文は止めない", p9.status === 200 && mo9.status === 200 && (await q("SELECT status FROM sakes WHERE id = 9"))[0].status === "soldout", [p9.status, mo9.status]);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.error(fs.readFileSync(path.join(dir, "dev.log"), "utf8").split("\n").filter((l) => /error|Error|⨯/.test(l)).slice(-20).join("\n"));
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
