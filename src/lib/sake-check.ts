import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { all, get, run } from "./db";
import { aiAvailable } from "./ai";
import { isFreshSensitive } from "./types";
import { addFinding, autoResolve, getSetting, jstDayStart, sakeName, URGENT_KINDS, type Finding } from "./watch-store";
import { lineNow, type LineMsg } from "./watch-line";

// ============================================================================
// 日本酒の見張り ① 内容の AI チェック（2026-12-09 オーナー指示。いちばん大事）
//
//  見る項目: 銘柄・サブ名・蔵元・都道府県・特定名称・米・生酒／火入れ・季節（＋紹介文の、確かめられない受賞歴・数字・産地）
//  根拠の順番: ラベル写真 → 蔵元の公式サイト → 酒販店。ラベルに書いてあることを一番に信じる。
//  都道府県は「蔵の所在地」。お米の産地と混ぜない（北海道産の米を使う高知の酒は、高知県）。
//  ラベルとサイトが食い違う・表ラベルで読めない → 決めつけず「分からない」＋「裏ラベルを撮ってください」。
//  項目ごとに「合っている／違う／分からない」と根拠（読めた文字・URL）を残す（sake_checks.result）。
//
//  ⚠ AI は内容を変えない。違うものは「要確認」（sake_watch）にするだけ。直すのは /admin/watch の画面で人が押す。
//  ⚠ お客様の操作では呼ばない。1 日 20 本まで（DAILY_AI_MAX）。内容が変わっていないお酒は調べ直さない（content_hash）。
//  ⚠ はじめは「試し」: 見張りの設定（settings.watch_ai_mode）が "on" になるまで、自動では動かない（新しく登録・編集・売切から戻す、でも動かない）。
//     動くのは、/admin/watch の「5本だけ調べる」「残りも調べる」「裏ラベルを読ませる」を押したときだけ。
//
//  AI の呼び方: claude-opus-5-5（断られたら API の側で claude-opus-4-8 に回す）。Web 検索・Web の読み取り（サーバーの道具）と、
//  結果を返す道具（report・strict）。料金は返事の usage から計算して sake_checks.cost_usd に残す（オーナーに 1 本いくらか報告する）。
// ============================================================================

export const CHECK_MODEL = "claude-opus-5-5";
const FALLBACK_MODEL = "claude-opus-4-8";
export const DAILY_AI_MAX = 20;
const TOTAL_MS = 240_000; // 1 本の上限（ルートの maxDuration 300 秒の中）

// 料金（米ドル・100 万トークンあたり。Web 検索は 1 回 0.01 ドル）
const PRICE: Record<string, { in: number; out: number; cr: number; cw: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cr: 0.2, cw: 5 },
  "claude-opus-4-8": { in: 5, out: 25, cr: 0.5, cw: 6.25 },
};
const SEARCH_USD = 0.01;

export const CHECK_FIELDS = ["brand", "sub_name", "brewery", "prefecture", "grade", "rice", "nama", "season"] as const;
export type CheckField = (typeof CHECK_FIELDS)[number];
export const FIELD_LABEL: Record<CheckField, string> = {
  brand: "銘柄", sub_name: "サブ名", brewery: "蔵元", prefecture: "都道府県", grade: "特定名称", rice: "米", nama: "生酒・火入れ", season: "季節",
};
/** 「直す」で書きかえる列（米・生酒は列が無い＝編集画面で直す） */
export const FIELD_COLUMN: Partial<Record<CheckField, string>> = {
  brand: "brand", sub_name: "sub_name", brewery: "brewery", prefecture: "prefecture", grade: "grade", season: "season_label",
};
const SOURCE_LABEL: Record<string, string> = { label: "ラベル", back_label: "裏ラベル", official: "蔵元の公式サイト", shop: "酒販店のサイト", none: "根拠なし" };

export type FieldResult = {
  field: CheckField; verdict: "ok" | "wrong" | "unknown"; current: string; correct: string; evidence: string;
  source: "label" | "back_label" | "official" | "shop" | "none"; url: string; need_back_label: boolean;
};
export type CheckReport = { label_text: string; fields: FieldResult[]; claims: { text: string; reason: string }[] };
export type CheckOutcome =
  | { ok: true; checkId: number; costUsd: number; model: string; report: CheckReport; findings: Finding[]; searches: number }
  | { ok: false; checkId: number; error: string; skipped?: boolean };

type S = {
  id: number; brand: string; sub_name: string; brewery: string; prefecture: string; grade: string; description: string;
  taste_tags: string; season_label: string; photo_url: string; has_photo: number; photo_type: string; updated_at: string; status: string;
};
const COLS = `id, brand, COALESCE(sub_name,'') AS sub_name, COALESCE(brewery,'') AS brewery, COALESCE(prefecture,'') AS prefecture,
  COALESCE(grade,'') AS grade, COALESCE(description,'') AS description, COALESCE(taste_tags,'[]') AS taste_tags,
  COALESCE(season_label,'') AS season_label, COALESCE(photo_url,'') AS photo_url, (photo IS NOT NULL) AS has_photo,
  COALESCE(photo_type,'') AS photo_type, COALESCE(updated_at,'') AS updated_at, status`;

const tagsOf = (s: S): string[] => { try { const t = JSON.parse(s.taste_tags || "[]"); return Array.isArray(t) ? t.map(String) : []; } catch { return []; } };
const RICE_WORDS = ["山田錦", "雄町", "五百万石", "美山錦", "愛山", "八反錦", "亀の尾", "亀ノ尾", "ササニシキ", "ひとごこち", "出羽燦々", "吟風", "彗星", "華吹雪", "秋田酒こまち", "神力", "愛国", "強力", "朝日", "白鶴錦", "千本錦", "山恵錦", "越淡麗", "きたしずく", "コシヒカリ", "玉栄", "渡船", "穀良都"];
/** いまの記録が言っている「米」「生酒」（列は無いので、名前・タグ・紹介文から） */
function currentValues(s: S): Record<CheckField, string> {
  const hay = [s.brand, s.sub_name, s.grade, s.description, tagsOf(s).join(" ")].join(" ");
  const rice = RICE_WORDS.filter((r) => hay.includes(r));
  return {
    brand: s.brand, sub_name: s.sub_name, brewery: s.brewery, prefecture: s.prefecture, grade: s.grade,
    rice: rice.length ? rice.join("・") : "（記載なし）",
    nama: isFreshSensitive({ grade: s.grade, subName: s.sub_name, brand: s.brand, tasteTags: tagsOf(s) }) ? "生酒（名前・タグから）" : "（記載なし）",
    season: s.season_label || "（記載なし）",
  };
}

/** 内容のしるし（これが変わらなければ、調べ直さない）。写真の撮り直しは URL が同じなので、ここでは見ない（写真を変えたときは force で調べる） */
export function contentHash(s: S): string {
  return createHash("sha256").update(JSON.stringify([s.brand, s.sub_name, s.brewery, s.prefecture, s.grade, s.description, s.taste_tags, s.season_label])).digest("hex").slice(0, 32);
}

async function loadSake(id: number): Promise<S | null> {
  try { return await get<S>(`SELECT ${COLS} FROM sakes WHERE id = ? AND COALESCE(archived,0) = 0`, [id]); } catch { return null; }
}

export async function aiMode(): Promise<"off" | "on"> {
  return (await getSetting("watch_ai_mode")) === "on" ? "on" : "off";
}
/** きょう（日本時間）AI を呼んだ本数（失敗もふくむ） */
export async function usedToday(now = Date.now()): Promise<number> {
  try {
    const r = await get<{ n: number }>("SELECT COUNT(*) AS n FROM sake_checks WHERE started_ms >= ? AND state != 'skipped'", [jstDayStart(now)]);
    return Number(r?.n ?? 0);
  } catch {
    return DAILY_AI_MAX;
  }
}
export async function hasBeenChecked(sakeId: number): Promise<boolean> {
  try { return !!(await get("SELECT 1 FROM sake_checks WHERE sake_id = ? AND state = 'done' LIMIT 1", [sakeId])); } catch { return true; }
}
async function lastDoneHash(sakeId: number): Promise<string> {
  try { return String((await get<{ h: string }>("SELECT content_hash AS h FROM sake_checks WHERE sake_id = ? AND state = 'done' ORDER BY id DESC LIMIT 1", [sakeId]))?.h ?? ""); } catch { return ""; }
}
export async function latestCheck(sakeId: number): Promise<{ id: number; state: string; finishedMs: number | null; costUsd: number; model: string; report: CheckReport | null; error: string; cause: string } | null> {
  try {
    const r = await get<{ id: number; state: string; finished_ms: number | null; cost_usd: number; model: string; result: string; error: string; cause: string }>(
      "SELECT id, state, finished_ms, cost_usd, model, result, error, cause FROM sake_checks WHERE sake_id = ? ORDER BY id DESC LIMIT 1", [sakeId]
    );
    if (!r) return null;
    let report: CheckReport | null = null;
    try { report = r.result ? (JSON.parse(r.result) as CheckReport) : null; } catch { /* */ }
    return { id: Number(r.id), state: r.state, finishedMs: r.finished_ms == null ? null : Number(r.finished_ms), costUsd: Number(r.cost_usd) || 0, model: r.model, report, error: r.error, cause: r.cause };
  } catch {
    return null;
  }
}

/**
 * 自動のきっかけ（新しく登録・内容や写真を変えた・売切から戻した）。見張りの設定が "on" のときだけ。
 * 内容が前に調べたときと同じなら、調べ直さない。きょう 20 本を超えたら、あすの朝（runQueuedChecks）に回す
 */
export async function maybeRunCheck(sakeId: number, cause: string): Promise<void> {
  try {
    if ((await aiMode()) !== "on" || !aiAvailable()) return;
    const s = await loadSake(sakeId);
    if (!s) return;
    if (cause !== "photo" && (await lastDoneHash(sakeId)) === contentHash(s)) return; // 写真を撮り直したときは、内容が同じでも調べる
    if ((await usedToday()) >= DAILY_AI_MAX) return; // 朝の見張りが拾う
    await runCheck(sakeId, cause);
  } catch {
    /* 見張りの失敗で、操作は止めない */
  }
}

/** まだ調べていない・内容が変わった販売中のお酒（調べる順） */
export async function pendingSakeIds(): Promise<number[]> {
  try {
    const rows = await all<S>(`SELECT ${COLS} FROM sakes WHERE COALESCE(archived,0) = 0 AND status != 'soldout' ORDER BY sort_order, id`);
    const out: number[] = [];
    for (const s of rows) if ((await lastDoneHash(s.id)) !== contentHash(s)) out.push(s.id);
    return out;
  } catch {
    return [];
  }
}

/** 朝の見張りから: 残り（まだ調べていない・内容が変わった）を、時間とその日の上限の中で調べる。調べた本数を返す */
export async function runQueuedChecks(budgetMs: number): Promise<number> {
  if ((await aiMode()) !== "on" || !aiAvailable()) return 0;
  const started = Date.now();
  let n = 0;
  for (const id of await pendingSakeIds()) {
    if (Date.now() - started > budgetMs - TOTAL_MS / 2) break;
    if ((await usedToday()) >= DAILY_AI_MAX) break;
    await runCheck(id, "daily");
    n++;
  }
  return n;
}

const SYSTEM = `あなたは日本酒の表示に詳しい、正確さを最優先する確認係です。居酒屋の日本酒メニュー（お客様が見る画面）の1本について、登録された内容が正しいかを確かめます。

根拠の順番（この順に信じる）:
1. ラベル写真（表ラベル・裏ラベル）に書いてある文字。いちばん信じる
2. 蔵元の公式サイト（web_search で探し、web_fetch で中身を読む）
3. 酒販店のサイト
推測・記憶だけで「違う」と言わない。

項目ごとの決まり:
- brand（銘柄）・sub_name（サブ名）: ラベルの表記と同じか。表記ゆれ（全角半角・旧字）は ok
- brewery（蔵元）: 酒を造っている蔵の正式な名前（例: 寒菊銘醸）。銘柄名と蔵元名を取りちがえない
- prefecture（都道府県）: 蔵の所在地の都道府県。お米の産地と混ぜない（北海道産の米を使う高知の蔵の酒は「高知県」）。「県」まで付けた47都道府県の名前で答える
- grade（特定名称）: 純米大吟醸／純米吟醸／特別純米／純米／大吟醸／吟醸／特別本醸造／本醸造／普通酒 のどれか。ラベルに無ければ「表示なし」。米の名前や「生酒」は特定名称ではない
- rice（米）・nama（生酒・火入れ）・season（季節）: 登録が「（記載なし）」なら ok（足りないだけで、まちがいではない）。登録が根拠と食いちがうときだけ wrong
- 同じ銘柄で中身のちがう商品（季節品・限定品）があるので、写真のラベルとサブ名に合う商品のページを根拠にする

判定:
- ok: 根拠があり、登録と同じ
- wrong: 根拠があり、登録とちがう。correct に正しい値、evidence に読めた文字や根拠の文、url にページ（ラベルなら空）
- unknown: 確かめられない。ラベルとサイトが食いちがう、または表ラベルで読めないときは unknown にして need_back_label を true（決めつけない）
- current には、渡した登録の値をそのまま入れる

紹介文（description）: ラベルや公式サイトで確かめられない受賞歴・数字（精米歩合・日本酒度・アルコール度数など）・産地があれば claims に入れる（確かめられたものは入れない）。
label_text: 写真から読めたラベルの文字（読めた分だけ）。

調べ終えたら、必ず report の道具を1回だけ呼んで結果を返す。8項目（brand, sub_name, brewery, prefecture, grade, rice, nama, season）を全部入れる。`;

const REPORT_TOOL = {
  name: "report",
  description: "調べた結果を返す。8 項目すべての判定・根拠と、紹介文の確かめられない記述を入れる。調べ終えたら必ず 1 回だけ呼ぶ。",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["label_text", "fields", "claims"],
    properties: {
      label_text: { type: "string" },
      fields: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["field", "verdict", "current", "correct", "evidence", "source", "url", "need_back_label"],
          properties: {
            field: { type: "string", enum: [...CHECK_FIELDS] },
            verdict: { type: "string", enum: ["ok", "wrong", "unknown"] },
            current: { type: "string" },
            correct: { type: "string" },
            evidence: { type: "string" },
            source: { type: "string", enum: ["label", "back_label", "official", "shop", "none"] },
            url: { type: "string" },
            need_back_label: { type: "boolean" },
          },
        },
      },
      claims: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["text", "reason"], properties: { text: { type: "string" }, reason: { type: "string" } } },
      },
    },
  },
};

type Img = { data?: string; type?: string; url?: string };
async function labelImage(s: S): Promise<Img | null> {
  if (/^https:\/\//.test(s.photo_url)) return { url: s.photo_url };
  if (!Number(s.has_photo)) return null;
  try {
    const r = await get<{ photo: ArrayBuffer | Uint8Array | null; photo_type: string }>("SELECT photo, photo_type FROM sakes WHERE id = ?", [s.id]);
    if (!r?.photo) return null;
    const buf = Buffer.from(r.photo instanceof ArrayBuffer ? new Uint8Array(r.photo) : r.photo);
    if (buf.length > 4_500_000) return null;
    return { data: buf.toString("base64"), type: /png/.test(r.photo_type) ? "image/png" : /webp/.test(r.photo_type) ? "image/webp" : "image/jpeg" };
  } catch {
    return null;
  }
}
const imgBlock = (i: Img) =>
  i.url
    ? ({ type: "image" as const, source: { type: "url" as const, url: i.url } })
    : ({ type: "image" as const, source: { type: "base64" as const, media_type: (i.type || "image/jpeg") as "image/jpeg" | "image/png" | "image/webp", data: i.data || "" } });

function costOf(model: string, u: Anthropic.Beta.BetaUsage | undefined, searches: number): number {
  const p = PRICE[model] ?? PRICE[CHECK_MODEL];
  if (!u) return searches * SEARCH_USD;
  const usd = (Number(u.input_tokens) || 0) * p.in + (Number(u.output_tokens) || 0) * p.out +
    (Number(u.cache_read_input_tokens) || 0) * p.cr + (Number(u.cache_creation_input_tokens) || 0) * p.cw;
  return usd / 1_000_000 + searches * SEARCH_USD;
}

function normalizeReport(raw: unknown, cur: Record<CheckField, string>): CheckReport {
  const r = (raw ?? {}) as Partial<CheckReport>;
  const byField = new Map<CheckField, FieldResult>();
  for (const f of Array.isArray(r.fields) ? r.fields : []) {
    if (!f || !CHECK_FIELDS.includes(f.field as CheckField)) continue;
    const field = f.field as CheckField;
    byField.set(field, {
      field,
      verdict: f.verdict === "wrong" || f.verdict === "unknown" ? f.verdict : "ok",
      current: cur[field], // 渡した登録の値（AI の写し間違いを使わない）
      correct: String(f.correct || "").trim().slice(0, 80),
      evidence: String(f.evidence || "").trim().slice(0, 300),
      source: (["label", "back_label", "official", "shop", "none"].includes(String(f.source)) ? f.source : "none") as FieldResult["source"],
      url: /^https?:\/\//.test(String(f.url || "")) ? String(f.url).slice(0, 300) : "",
      need_back_label: !!f.need_back_label,
    });
  }
  // 「違う」なのに正しい値が無い・今と同じ ＝ 判定できていない（分からない）
  for (const f of byField.values()) {
    if (f.verdict === "wrong" && (!f.correct || f.correct === f.current)) f.verdict = "unknown";
  }
  const fields = CHECK_FIELDS.map((k) => byField.get(k) ?? { field: k, verdict: "unknown" as const, current: cur[k], correct: "", evidence: "答えが無かった", source: "none" as const, url: "", need_back_label: false });
  const claims = (Array.isArray(r.claims) ? r.claims : []).slice(0, 6).map((c) => ({ text: String(c?.text || "").slice(0, 120), reason: String(c?.reason || "").slice(0, 160) })).filter((c) => c.text);
  return { label_text: String(r.label_text || "").slice(0, 600), fields, claims };
}

const TITLE: Record<CheckField, string> = {
  brand: "銘柄名が違うかもしれません", sub_name: "サブ名が違うかもしれません", brewery: "蔵元が違うかもしれません", prefecture: "産地が違うかもしれません",
  grade: "特定名称が違うかもしれません", rice: "米が違うかもしれません", nama: "生酒・火入れが違うかもしれません", season: "季節が違うかもしれません",
};

/** 「今のままで合っている」を押したか（値が同じあいだは聞かない） */
async function acked(sakeId: number, field: string, value: string): Promise<boolean> {
  try { const r = await get<{ value: string }>("SELECT value FROM sake_acks WHERE sake_id = ? AND field = ?", [sakeId, field]); return !!r && String(r.value) === value; } catch { return false; }
}

/** 結果から、要確認を作る（違う・裏ラベルが要る・紹介文の確かめられない記述）。前の結果の要確認で、もう当てはまらないものは閉じる */
async function findingsFrom(s: S, report: CheckReport, checkId: number): Promise<Finding[]> {
  const name = sakeName(s);
  const added: Finding[] = [];
  const keep: string[] = [];
  for (const f of report.fields) {
    if (f.verdict === "ok") continue;
    if (await acked(s.id, f.field, f.current)) continue;
    const back = f.verdict === "unknown" && f.need_back_label;
    if (f.verdict === "unknown" && !back) continue; // 分からないだけ（根拠が見つからない）は、要確認にしない（画面の結果には出す）
    const key = `content:${s.id}:${f.field}:${f.current}:${back ? "back" : f.correct}`.slice(0, 200);
    keep.push(key);
    const label = FIELD_LABEL[f.field];
    const f2 = await addFinding({
      key, sakeId: s.id, kind: "content",
      title: back ? `裏ラベルを撮ってください：${name}` : `${TITLE[f.field]}：${name}`,
      reason: back
        ? `${label}を表ラベルで確かめられません（${f.evidence || "ラベルとサイトが食いちがう"}）`
        : `今：${f.current || "（空）"} → 正しくは：${f.correct}（${SOURCE_LABEL[f.source] || "根拠"}）`,
      detail: { field: f.field, current: f.current, proposed: back ? "" : f.correct, evidence: f.evidence, source: f.source, url: f.url, verdict: f.verdict, needBack: back, checkId },
    });
    if (f2) added.push(f2);
  }
  for (const c of report.claims) {
    const key = `claim:${s.id}:${c.text}`.slice(0, 200);
    keep.push(key);
    if (await acked(s.id, "claim", c.text)) continue;
    const f2 = await addFinding({
      key, sakeId: s.id, kind: "claim", title: `紹介文に確かめられない話：${name}`,
      reason: `「${c.text}」（${c.reason || "ラベル・公式サイトで確かめられない"}）`, detail: { field: "description", claim: c.text, checkId },
    });
    if (f2) added.push(f2);
  }
  // この酒の前の AI の結果で、今回もう当てはまらないもの（直った・内容が変わった）は閉じる
  await autoResolve({ sakeId: s.id, kind: "content", exceptKeys: keep.length ? keep : ["__none__"] });
  await autoResolve({ sakeId: s.id, kind: "claim", exceptKeys: keep.length ? keep : ["__none__"] });
  return added;
}

/**
 * 1 本調べる（AI を呼ぶ）。backLabel = 裏ラベルの写真（その場で読ませるだけ・残さない）。
 * silent = LINE を送らない（「5本だけ調べる」「残りも調べる」は、最後に 1 通にまとめるため）
 */
export async function runCheck(sakeId: number, cause: string, opts: { backLabel?: { data: string; type: string }; silent?: boolean } = {}): Promise<CheckOutcome> {
  const s = await loadSake(sakeId);
  if (!s) return { ok: false, checkId: 0, error: "not_found", skipped: true };
  if (!aiAvailable()) return { ok: false, checkId: 0, error: "AIキーが未設定です（ANTHROPIC_API_KEY）", skipped: true };
  const startedMs = Date.now();
  const hash = contentHash(s);
  let checkId = 0;
  try {
    // 1 日 20 本まで: 数えるのと入れるのを 1 つの文で（2 台が同時に押しても、20 本を超えない）
    const ins = await run(
      `INSERT INTO sake_checks (sake_id, content_hash, started_ms, cause, model)
       SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM sake_checks WHERE started_ms >= ? AND state != 'skipped') < ?`,
      [s.id, hash, startedMs, cause.slice(0, 20), CHECK_MODEL, jstDayStart(startedMs), DAILY_AI_MAX]
    );
    if (ins.rowsAffected < 1) return { ok: false, checkId: 0, error: `きょうはもう${DAILY_AI_MAX}本調べました（あすの朝、残りを調べます）`, skipped: true };
    checkId = Number(ins.lastInsertRowid) || 0;
  } catch {
    return { ok: false, checkId: 0, error: "db_error", skipped: true };
  }
  const cur = currentValues(s);
  const front = await labelImage(s);
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (front) content.push(imgBlock(front));
  if (opts.backLabel) content.push(imgBlock({ data: opts.backLabel.data, type: opts.backLabel.type }));
  content.push({
    type: "text",
    text: [
      front ? (opts.backLabel ? "1枚目が登録写真（表ラベル）、2枚目が裏ラベルです。" : "写真は登録写真（表ラベル）です。") : (opts.backLabel ? "写真は裏ラベルです（表ラベルの写真はありません）。" : "ラベル写真はありません。サイトで確かめてください。"),
      "登録されている内容:",
      JSON.stringify({ ...cur, description: s.description }, null, 1),
      "この1本を確かめて、report で返してください。",
    ].join("\n"),
  });

  const client = new Anthropic();
  const tools = [
    { type: "web_search_20260318", name: "web_search", max_uses: 6 },
    { type: "web_fetch_20260318", name: "web_fetch", max_uses: 4 },
    REPORT_TOOL,
  ] as unknown as Anthropic.Beta.BetaToolUnion[];
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content }];
  let costUsd = 0;
  let searches = 0;
  let model = CHECK_MODEL;
  const usageLog: unknown[] = [];
  let raw: unknown = null;
  try {
    for (let turn = 0; turn < 6 && raw == null; turn++) {
      const left = TOTAL_MS - (Date.now() - startedMs);
      if (left < 10_000) throw new Error("時間切れ");
      const res = await client.beta.messages.create(
        {
          model: CHECK_MODEL,
          max_tokens: 16000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: [{ model: FALLBACK_MODEL }],
          output_config: { effort: "medium" },
          system: SYSTEM,
          tools,
          messages,
        },
        { timeout: left, maxRetries: 0 }
      );
      model = res.model || model;
      const n = Number((res.usage as { server_tool_use?: { web_search_requests?: number } })?.server_tool_use?.web_search_requests) || 0;
      searches += n;
      costUsd += costOf(model, res.usage, n);
      usageLog.push({ in: res.usage?.input_tokens, out: res.usage?.output_tokens, cr: res.usage?.cache_read_input_tokens, cw: res.usage?.cache_creation_input_tokens, search: n, stop: res.stop_reason, model: res.model });
      if (res.stop_reason === "refusal") throw new Error("AI に断られた");
      const rep = res.content.find((b) => b.type === "tool_use" && (b as { name?: string }).name === "report") as { input?: unknown } | undefined;
      if (rep) { raw = rep.input; break; }
      messages.push({ role: "assistant", content: res.content as unknown as Anthropic.Beta.BetaContentBlockParam[] });
      if (res.stop_reason === "pause_turn") continue;
      // 道具を呼ばずに終わった＝もう 1 回だけ頼む
      messages.push({ role: "user", content: "調べた結果を report の道具で返してください（8項目すべて）。" });
    }
    if (raw == null) throw new Error("結果が返ってこなかった");
  } catch (e) {
    const msg = e instanceof Anthropic.APIError ? `API ${e.status ?? ""} ${String(e.message).slice(0, 160)}` : String((e as Error)?.message || e).slice(0, 200);
    await run("UPDATE sake_checks SET state = 'error', finished_ms = ?, error = ?, cost_usd = ?, usage = ?, model = ? WHERE id = ?", [Date.now(), msg, costUsd, JSON.stringify(usageLog).slice(0, 4000), model, checkId]).catch(() => {});
    return { ok: false, checkId, error: msg };
  }
  const report = normalizeReport(raw, cur);
  await run("UPDATE sake_checks SET state = 'done', finished_ms = ?, cost_usd = ?, usage = ?, result = ?, model = ? WHERE id = ?", [
    Date.now(), costUsd, JSON.stringify(usageLog).slice(0, 4000), JSON.stringify(report).slice(0, 20000), model, checkId,
  ]).catch(() => {});
  let findings: Finding[] = [];
  try { findings = await findingsFrom(s, report, checkId); } catch { /* */ }
  if (!opts.silent) {
    // 内容の間違い（違う）だけ、すぐ LINE（裏ラベルのお願い・紹介文は、画面と日報）
    const msgs: LineMsg[] = findings.filter((f) => URGENT_KINDS.has(f.kind) && f.detail.verdict === "wrong").map((f) => ({ key: f.key, head: `⚠️ ${f.title}`, reason: f.reason, sakeId: f.sakeId }));
    if (msgs.length) await lineNow(`check:${checkId}`, msgs, msgs.length > 1 ? `⚠️ 内容が違うかもしれません：${s.brand}（${msgs.length}か所）` : undefined);
  }
  return { ok: true, checkId, costUsd, model, report, findings, searches };
}

/** 「5本だけ調べる」「残りも調べる」の最後: 結果を 1 通にまとめて送る（1 本ずつ送らない） */
export async function sendBulkSummary(checkIds: number[], label: string): Promise<string> {
  try {
    if (!checkIds.length) return "none";
    const rows = await all<{ sake_id: number; result: string; state: string }>(`SELECT sake_id, result, state FROM sake_checks WHERE id IN (${checkIds.map(() => "?").join(",")})`, checkIds);
    let wrong = 0, back = 0;
    const kinds = new Map<string, number>();
    for (const r of rows) {
      let rep: CheckReport | null = null;
      try { rep = JSON.parse(r.result || "null"); } catch { /* */ }
      for (const f of rep?.fields ?? []) {
        if (f.verdict === "wrong") { wrong++; kinds.set(FIELD_LABEL[f.field], (kinds.get(FIELD_LABEL[f.field]) ?? 0) + 1); }
        else if (f.verdict === "unknown" && f.need_back_label) back++;
      }
    }
    const errs = rows.filter((r) => r.state === "error").length;
    const what = [...kinds].map(([k, n]) => `${k}${n}`).join("・");
    return await lineNow(`bulk:${checkIds.join(",")}`.slice(0, 190), [{
      key: "bulk", head: `📋 日本酒の内容チェック（${label}）：${rows.length}本`,
      reason: `違うかもしれない ${wrong}件${what ? `（${what}）` : ""}・裏ラベルが要る ${back}件${errs ? `・調べられなかった ${errs}本` : ""}`,
    }]);
  } catch {
    return "error";
  }
}

