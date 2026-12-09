import { get, run } from "./db";
import { currentStaff } from "./auth";

// ============================================================================
// 販売中⇔売切・残数・削除の変更の記録（2026-12-09 オーナー指示「日本酒の見張り」②）
//
//  記録するのは「いつ・だれ・どこから・前と後（状態・残数・削除）」。売切・残数を変える道は、
//  ぜんぶ変える前に snapSake() で前を取り、変えたあとに logSakeChange() を呼ぶ。
//  ⚠ ここで失敗しても、売切・残数・注文の操作は止めない（記録は try/catch で黙って飛ばす）。
//  見張り（lib/sake-watch.ts）は、この記録を読んで「おかしい売切」を見つける。
//
//  瓶の始まり（sakes.bottle_started_ms）も、ここで入れる: 売切 → 販売中に戻った（元に戻す・見張りから戻すを除く）・納品・新しく登録。
//  杯数は「この瓶」＝瓶の始まりから数える（前は納品日から数えていたので、売切から戻すと前の瓶の杯数が混ざった）。
// ============================================================================

export type ChangeSource =
  | "board_status" // 在庫ボードの売切・提供中・残少
  | "board_stock" // 在庫ボードの残数
  | "edit" // 編集画面の保存（残数もいっしょに送られる）
  | "order" // お客様の注文（酒コレ・MO）で残数が減った・0 で売切
  | "km_photo" // KM の写真 AI が自動で売切
  | "km_list" // KM の一覧・候補から、スタッフが押して売切
  | "km_undo" // KM の「元に戻す」
  | "invoice" // 納品の取込
  | "bulk_release" // 一括解除（自動売切の全解除）
  | "archive" // 削除
  | "restore" // 削除から戻す
  | "archive_page" // 売切・削除の一覧から戻す
  | "watch_ok" // 見張りの画面「売切でOK」など（状態は変えない）
  | "watch_restore" // 見張りの画面「販売中に戻す」
  | "watch_soldout" // 見張りの画面「売切にする」
  | "watch_bottle" // 見張りの画面「2 本目を開けた」
  | "create"; // 新しく登録

/** 画面・LINE に出す名前（オーナーの言い方） */
export const SOURCE_LABEL: Record<ChangeSource, string> = {
  board_status: "在庫ボードの売切",
  board_stock: "在庫ボードの残数",
  edit: "編集画面の保存",
  order: "お客様の注文で残数0",
  km_photo: "KMの写真AI",
  km_list: "KMの一覧",
  km_undo: "KMの「元に戻す」",
  invoice: "納品の取込",
  bulk_release: "一括解除",
  archive: "削除",
  restore: "削除から戻す",
  archive_page: "売切・削除の一覧から戻す",
  watch_ok: "見張りの画面",
  watch_restore: "見張りの画面「販売中に戻す」",
  watch_soldout: "見張りの画面「売切にする」",
  watch_bottle: "見張りの画面「2本目を開けた」",
  create: "新しく登録",
};

/** 戻しても「新しい瓶」にしない道（まちがえた売切を戻しただけ＝同じ瓶） */
const SAME_BOTTLE_SOURCES = new Set<ChangeSource>(["km_undo", "watch_restore"]);

export type SakeSnap = { id: number; status: string; stock: number | null; archived: number };

export async function snapSake(sakeId: number): Promise<SakeSnap | null> {
  try {
    const r = await get<{ id: number; status: string; stock_count: number | null; archived: number }>(
      "SELECT id, status, stock_count, COALESCE(archived,0) AS archived FROM sakes WHERE id = ?",
      [sakeId]
    );
    if (!r) return null;
    return { id: Number(r.id), status: String(r.status || ""), stock: r.stock_count == null ? null : Number(r.stock_count), archived: Number(r.archived) ? 1 : 0 };
  } catch {
    return null;
  }
}

/** いまログインしているスタッフの名前（見つからなければ空） */
export async function staffName(): Promise<string> {
  try {
    const s = await currentStaff();
    if (!s) return "";
    const r = await get<{ name: string }>("SELECT name FROM staff WHERE id = ?", [s.id]);
    return String(r?.name || "");
  } catch {
    return "";
  }
}

export type ChangeRecord = {
  id: number;
  sakeId: number;
  atMs: number;
  who: string;
  source: ChangeSource;
  prev: SakeSnap;
  next: SakeSnap;
  detail: string;
};

/**
 * 前と後をくらべて、変わっていれば 1 行残す（変わっていなければ何もしない）。返り値は残した記録（無ければ null）。
 * 売切 → 販売中に戻ったら、瓶の始まりを入れる（同じ瓶に戻すだけの道を除く）。
 * 失敗しても例外を出さない（呼んだ操作を止めない）。
 */
export async function logSakeChange(
  prev: SakeSnap | null,
  sakeId: number,
  ctx: { source: ChangeSource; who?: string; detail?: unknown; atMs?: number }
): Promise<ChangeRecord | null> {
  try {
    if (!prev) return null;
    const next = await snapSake(sakeId);
    if (!next) return null;
    const changed = prev.status !== next.status || prev.stock !== next.stock || prev.archived !== next.archived;
    if (!changed) return null;
    const atMs = ctx.atMs ?? Date.now();
    const who = ctx.who ?? (await staffName());
    const detail = ctx.detail == null ? "" : (typeof ctx.detail === "string" ? ctx.detail : JSON.stringify(ctx.detail)).slice(0, 500);
    const ins = await run(
      `INSERT INTO sake_changes (sake_id, at_ms, who, source, prev_status, next_status, prev_stock, next_stock, prev_archived, next_archived, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [sakeId, atMs, who.slice(0, 40), ctx.source, prev.status, next.status, prev.stock, next.stock, prev.archived, next.archived, detail]
    );
    // 売切 → 販売中（残少もふくむ）＝新しい瓶（まちがえた売切を戻しただけの道は、同じ瓶のまま）
    if (prev.status === "soldout" && next.status !== "soldout" && !next.archived && !SAME_BOTTLE_SOURCES.has(ctx.source)) {
      await startBottle(sakeId, atMs);
    }
    return { id: Number(ins.lastInsertRowid) || 0, sakeId, atMs, who, source: ctx.source, prev, next, detail };
  } catch {
    return null;
  }
}

/** 瓶の始まりを入れる（新しく登録・納品・売切から戻した・「2 本目を開けた」）。失敗しても黙る */
export async function startBottle(sakeId: number, atMs = Date.now()): Promise<void> {
  try {
    await run("UPDATE sakes SET bottle_started_ms = ? WHERE id = ?", [atMs, sakeId]);
  } catch {
    /* 記録の失敗で操作を止めない */
  }
}
