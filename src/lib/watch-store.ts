import { all, get, run } from "./db";

// ============================================================================
// 日本酒の見張り（2026-12-09）の台帳: 見つけたこと（sake_watch）・設定・時刻の道具。
// 見張りの部品（sake-watch / sake-check / watch-line）は、ここを通して読み書きする。
// ⚠ どの関数も、失敗しても例外を外に出さない（見張りの失敗で、注文・売切の操作を止めない）。
// ============================================================================

export const SITE = process.env.SAKE_SITE_URL || "https://sake-library-plum.vercel.app";
/** その酒の確認画面（開くだけでは何も変わらない。直すのは画面のボタン） */
export const watchLink = (sakeId?: number) => (sakeId ? `${SITE}/admin/watch/${sakeId}` : `${SITE}/admin/watch`);

export type FindingKind =
  // ① 内容
  | "content" // AI: 内容が違うかもしれない／分からない（裏ラベル）
  | "claim" // AI: 紹介文に、確かめられない受賞歴・数字・産地
  | "pref" // 県名の書き方（47 の正しい名前でない）
  | "empty" // 蔵元・県が空
  | "typo" // 誤字（譲造 → 醸造 など）
  | "grade_mixed" // 特定名称の欄に、米の名前・生酒など
  | "brewery_pref" // 同じ蔵元なのに県が違う
  | "dup" // 同じ酒が 2 つ販売中
  // ② 売切
  | "soldout" // 売切でいいですか？
  | "stock_new" // 残数を管理していない酒に、急に残数が入った
  | "quick_restore" // 売切になって 30 分以内に戻された
  // ③ 出なさすぎ・速すぎ
  | "over_bottle" // 瓶の量より多く出ているのに販売中
  | "no_sales" // 14 日間 0 杯
  | "fresh_old" // 生酒で、開けてから 7 日以上
  | "too_fast" // 1.8L が 3 日以内に終わった
  | "big_order"; // 1 回の注文が 10 杯以上

/** すぐ LINE する種類（オーナー指示: 勝手に売り切れ・内容の間違い・瓶の量より多く出ているのに販売中） */
//（内容の間違いは、AI の結果も、AI を使わないチェックも、すぐ。紹介文の確かめられない話・③ は 22:30 の日報）
export const URGENT_KINDS = new Set<FindingKind>([
  "content", "pref", "empty", "typo", "grade_mixed", "brewery_pref", "dup",
  "soldout", "stock_new", "quick_restore", "over_bottle",
]);
/** 内容の種類（LINE・日報で、いちばん上に出す） */
export const CONTENT_KINDS = new Set<FindingKind>(["content", "claim", "pref", "empty", "typo", "grade_mixed", "brewery_pref", "dup"]);

export type Finding = {
  id: number;
  key: string;
  sakeId: number;
  kind: FindingKind;
  urgent: boolean;
  title: string;
  reason: string;
  detail: Record<string, unknown>;
  status: "open" | "resolved";
  resolution: string;
  resolvedBy: string;
  createdMs: number;
  resolvedMs: number | null;
};

type Row = {
  id: number; key: string; sake_id: number; kind: string; urgent: number; title: string; reason: string; detail: string;
  status: string; resolution: string; resolved_by: string; created_ms: number; resolved_ms: number | null;
};
const toFinding = (r: Row): Finding => {
  let detail: Record<string, unknown> = {};
  try { detail = JSON.parse(r.detail || "{}"); } catch { /* こわれた行 */ }
  return {
    id: Number(r.id), key: String(r.key), sakeId: Number(r.sake_id), kind: r.kind as FindingKind, urgent: !!Number(r.urgent),
    title: String(r.title || ""), reason: String(r.reason || ""), detail, status: r.status === "resolved" ? "resolved" : "open",
    resolution: String(r.resolution || ""), resolvedBy: String(r.resolved_by || ""), createdMs: Number(r.created_ms) || 0,
    resolvedMs: r.resolved_ms == null ? null : Number(r.resolved_ms),
  };
};

export type NewFinding = { key: string; sakeId: number; kind: FindingKind; title: string; reason: string; detail?: Record<string, unknown>; atMs?: number };

/**
 * 見つけたことを 1 行足す。同じ key がもうあれば、何もしない（同じことを 2 回聞かない・2 回送らない）。
 * 返り値は新しく足した行（もうあれば null）
 */
export async function addFinding(f: NewFinding): Promise<Finding | null> {
  try {
    const r = await run(
      `INSERT INTO sake_watch (key, sake_id, kind, urgent, title, reason, detail, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO NOTHING`,
      [f.key.slice(0, 200), f.sakeId, f.kind, URGENT_KINDS.has(f.kind) ? 1 : 0, f.title.slice(0, 120), f.reason.slice(0, 300), JSON.stringify(f.detail ?? {}).slice(0, 4000), f.atMs ?? Date.now()]
    );
    if (r.rowsAffected < 1) return null;
    const row = await get<Row>("SELECT * FROM sake_watch WHERE key = ?", [f.key.slice(0, 200)]);
    return row ? toFinding(row) : null;
  } catch {
    return null;
  }
}

export async function findingById(id: number): Promise<Finding | null> {
  try {
    const r = await get<Row>("SELECT * FROM sake_watch WHERE id = ?", [id]);
    return r ? toFinding(r) : null;
  } catch {
    return null;
  }
}

/** まだだれも押していない要確認（新しい順） */
export async function openFindings(sakeId?: number): Promise<Finding[]> {
  try {
    const rows = sakeId
      ? await all<Row>("SELECT * FROM sake_watch WHERE status = 'open' AND sake_id = ? ORDER BY id DESC LIMIT 100", [sakeId])
      : await all<Row>("SELECT * FROM sake_watch WHERE status = 'open' ORDER BY id DESC LIMIT 300");
    return rows.map(toFinding);
  } catch {
    return [];
  }
}

export async function recentFindings(sinceMs: number): Promise<Finding[]> {
  try {
    return (await all<Row>("SELECT * FROM sake_watch WHERE created_ms >= ? ORDER BY id DESC LIMIT 300", [sinceMs])).map(toFinding);
  } catch {
    return [];
  }
}

/** 押した（直した・合っている・売切でOK など）。まだ開いているときだけ閉じる。閉じたら true */
export async function resolveFinding(id: number, resolution: string, who: string): Promise<boolean> {
  try {
    const r = await run(
      "UPDATE sake_watch SET status = 'resolved', resolution = ?, resolved_by = ?, resolved_ms = ? WHERE id = ? AND status = 'open'",
      [resolution.slice(0, 40), who.slice(0, 40), Date.now(), id]
    );
    return r.rowsAffected > 0;
  } catch {
    return false;
  }
}

/** 条件が消えた（直った・売れた・売切にした）ものを、だまって閉じる */
export async function autoResolve(where: { sakeId?: number; kind: FindingKind; keyPrefix?: string; exceptKeys?: string[] }): Promise<number> {
  try {
    const args: (string | number)[] = [Date.now(), where.kind];
    let sql = "UPDATE sake_watch SET status = 'resolved', resolution = 'cleared', resolved_by = '見張り', resolved_ms = ? WHERE status = 'open' AND kind = ?";
    if (where.sakeId) { sql += " AND sake_id = ?"; args.push(where.sakeId); }
    if (where.keyPrefix) { sql += " AND key LIKE ?"; args.push(where.keyPrefix.replace(/[%_]/g, "") + "%"); }
    if (where.exceptKeys?.length) { sql += ` AND key NOT IN (${where.exceptKeys.map(() => "?").join(",")})`; args.push(...where.exceptKeys); }
    const r = await run(sql, args);
    return r.rowsAffected;
  } catch {
    return 0;
  }
}

// --- 設定（settings の key/value）---
export async function getSetting(key: string): Promise<string> {
  try {
    const r = await get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [key]);
    return String(r?.value ?? "");
  } catch {
    return "";
  }
}
export async function setSetting(key: string, value: string): Promise<void> {
  try {
    await run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
  } catch {
    /* 黙る */
  }
}
/** 見張りが最後に動いた時刻（在庫ボードに小さく出す） */
export const markWatchRan = () => setSetting("watch_last_ms", String(Date.now()));

// --- 時刻（日本時間）---
const JST = 9 * 3600_000;
export function jstParts(ms: number) {
  const d = new Date(ms + JST);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() };
}
/** 日本時間のその日の 0 時（ミリ秒） */
export function jstDayStart(ms: number): number {
  return Math.floor((ms + JST) / 86_400_000) * 86_400_000 - JST;
}
export const jstHm = (ms: number) => { const p = jstParts(ms); return `${p.h}:${String(p.mi).padStart(2, "0")}`; };
export const jstMdHm = (ms: number) => { const p = jstParts(ms); return `${p.mo}/${p.d} ${p.h}:${String(p.mi).padStart(2, "0")}`; };
/** 営業時間（見張りの「営業時間外の売切」の判定。11:00〜24:00。昼の営業〜夜の閉店まで） */
export function inBusinessHours(ms: number): boolean {
  const h = jstParts(ms).h;
  return h >= 11;
}
/** LINE をすぐ送ってよい時間（10:00〜23:30） */
export function inLineHours(ms: number): boolean {
  const p = jstParts(ms);
  const m = p.h * 60 + p.mi;
  return m >= 10 * 60 && m <= 23 * 60 + 30;
}

/** DB の日時の文字（datetime('now','localtime')）→ ミリ秒。lib/cups.ts と同じ読み方（サーバーの時計で読む） */
export function dbTs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const d = new Date(String(ts).replace(" ", "T"));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

/** お酒の見せる名前（銘柄＋サブ名。例「真澄 奥伝寒造り」） */
export const sakeName = (s: { brand?: string; sub_name?: string }) =>
  [s.brand, s.sub_name].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
