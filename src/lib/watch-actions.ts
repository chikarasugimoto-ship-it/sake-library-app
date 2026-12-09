import { revalidatePath } from "next/cache";
import { all, get, run, audit } from "./db";
import { translateSakesToEn } from "./ai";
import { waiterMenuName } from "./smaregi";
import { recordSoldoutEvent } from "./notify";
import { snapSake, logSakeChange, startBottle, type ChangeSource } from "./sake-log";
import { findingById, resolveFinding, openFindings, markWatchRan, type Finding } from "./watch-store";
import { FIELD_COLUMN, type CheckField } from "./sake-check";
import { runRules, afterSakeChange } from "./sake-watch";

// ============================================================================
// 見張りの画面（/admin/watch）のボタン。人が 1 回押したら直る（AI は押さない）。
//   fix       … 「直す」: 見張りが出した正しい値を、その項目だけに書く（いまの値が、見張りが見たときと同じときだけ）
//               銘柄・特定名称はスマレジのメニュー名の照合（waiterMenuName）に使っている＝商品の番号でつながっていないお酒は、
//               直すと名前で合わなくなり、注文が「日本酒」の共通メニューに落ちる → 先に知らせて、もう 1 回押してもらう（confirm）
//               直したら、英語の訳も作り直す
//   ok        … 「今のままで合っている」「売切でOK」「これでいい」: 内容は変えない。内容の項目は、その値を覚えて、変わるまで聞かない
//   restore   … 「販売中に戻す」（勝手に売切かも）: 同じ瓶に戻す（瓶の始まりは変えない）。残数 0 なら、残数の管理もやめる（また 0 で売切にならないように）
//   soldout   … 「売切にする」（押し忘れ・30 分以内に戻された・同じ酒が 2 つの片方）
//   newbottle … 「2 本目を開けた」（瓶の量より多く出ている）: 瓶の始まりを今にする
//   unmanage  … 「残数の管理をやめる」（急に残数が入った）
// ============================================================================

export type ActionResult = { ok: true; message: string } | { ok: false; status: number; error: string; needConfirm?: boolean };

const CONTENT_FIELD_KINDS = new Set(["content", "pref", "typo", "grade_mixed", "brewery_pref", "empty", "claim"]);

async function sakeRow(id: number) {
  return get<{ id: number; brand: string; sub_name: string; grade: string; brewery: string; prefecture: string; season_label: string; description: string;
    taste_tags: string; pairings: string; smaregi_product_id: string; status: string; stock_count: number | null; archived: number }>(
    `SELECT id, brand, COALESCE(sub_name,'') AS sub_name, COALESCE(grade,'') AS grade, COALESCE(brewery,'') AS brewery, COALESCE(prefecture,'') AS prefecture,
            COALESCE(season_label,'') AS season_label, COALESCE(description,'') AS description, COALESCE(taste_tags,'[]') AS taste_tags,
            COALESCE(pairings,'[]') AS pairings, COALESCE(smaregi_product_id,'') AS smaregi_product_id, status, stock_count, COALESCE(archived,0) AS archived
       FROM sakes WHERE id = ?`, [id]
  );
}

const arr = (s: string): string[] => { try { const a = JSON.parse(s || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

/** 英語の訳を作り直す（直したあと。失敗しても、直したことは残る） */
export async function retranslate(sakeId: number): Promise<boolean> {
  try {
    const r = await sakeRow(sakeId);
    if (!r) return false;
    const outs = await translateSakesToEn([{ id: r.id, brand: r.brand, subName: r.sub_name, brewery: r.brewery, prefecture: r.prefecture, grade: r.grade, description: r.description, tasteTags: arr(r.taste_tags), pairings: arr(r.pairings) }]);
    const o = outs.find((x) => x.id === r.id);
    if (!o) return false;
    await run("UPDATE sakes SET i18n = ? WHERE id = ?", [JSON.stringify({ en: o.en }), r.id]);
    revalidatePath("/");
    return true;
  } catch {
    return false;
  }
}

/** 「直す」で書く列（AI の項目・ルールの項目） */
function columnOf(f: Finding): string | null {
  const field = String(f.detail.field || "");
  if (f.kind === "content") return FIELD_COLUMN[field as CheckField] ?? null;
  if (["prefecture", "brewery", "brand", "sub_name", "grade"].includes(field)) return field;
  return null;
}

export async function fixFinding(id: number, who: string, confirm: boolean): Promise<ActionResult & { retranslate?: number }> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  const col = columnOf(f);
  const proposed = String(f.detail.proposed ?? "").trim();
  if (!col || !proposed) return { ok: false, status: 400, error: "この項目は、ここでは直せません。編集画面で直してください" };
  const s = await sakeRow(f.sakeId);
  if (!s) return { ok: false, status: 404, error: "お酒が見つかりません" };
  const now = String((s as unknown as Record<string, unknown>)[col] ?? "");
  const seen = String(f.detail.current ?? "");
  // AI の「米」「季節」などの current は表示用の文（（記載なし））なので、列の値と比べるのは実際の列の項目だけ
  if (now !== seen) return { ok: false, status: 409, error: `内容が変わっています（今：${now || "空"}）。画面を開き直してください` };
  // 銘柄・特定名称は、スマレジのメニュー名の照合に使っている（brand + grade）。
  // 商品番号でつながっていても、ウェイターのメニューにその番号がまだ無いときは名前で合わせるので、名前が変わるときは必ず聞く
  if (col === "brand" || col === "grade") {
    const before = waiterMenuName({ brand: s.brand, grade: s.grade });
    const after = waiterMenuName({ brand: col === "brand" ? proposed : s.brand, grade: col === "grade" ? proposed : s.grade });
    if (before !== after && !confirm) {
      return {
        ok: false, status: 409, needConfirm: true,
        error: s.smaregi_product_id
          ? `直すと、注文の名前が「${before}」→「${after}」になります。スマレジの商品番号でつながっているので、ふつうは注文に困りません。ただ、ウェイターのメニューにこの番号がまだ無いときは名前で合わせるので、合わなくなります（そのときも注文は「日本酒」の共通メニューで通ります）。よければ、もう一度「直す」を押してください`
          : `このお酒はスマレジの商品番号でつながっていません。直すと、注文の名前が「${before}」→「${after}」になり、スマレジのメニュー名と合わなくなります（注文は「日本酒」の共通メニューで通ります）。スマレジのメニュー名も同じに直すなら、もう一度「直す」を押してください`,
      };
    }
  }
  await run(`UPDATE sakes SET ${col} = ?, updated_at = datetime('now','localtime') WHERE id = ?`, [proposed.slice(0, col === "prefecture" ? 10 : 60), s.id]);
  await audit("watch.fix", { id: s.id, findingId: f.id, field: col, from: now, to: proposed, by: who });
  await resolveFinding(f.id, "fixed", who);
  // 同じ項目の、ほかの要確認も閉じる（直したので）
  for (const o of await openFindings(s.id)) {
    if (o.id !== f.id && CONTENT_FIELD_KINDS.has(o.kind) && (columnOf(o) === col)) await resolveFinding(o.id, "fixed", who);
  }
  revalidatePath("/");
  return { ok: true, message: "直しました。英語の訳も作り直します", retranslate: s.id };
}

export async function okFinding(id: number, who: string): Promise<ActionResult> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  // 内容の項目は「この値で合っている」を覚える（値が変わるまで聞かない）
  const field = f.kind === "dup" ? "dup" : f.kind === "brewery_pref" ? "brewery_pref" : f.kind === "claim" ? "claim" : String(f.detail.field || "");
  if (CONTENT_FIELD_KINDS.has(f.kind) || f.kind === "dup") {
    let value = String(f.detail.current ?? "");
    let sakeId = f.sakeId;
    if (f.kind === "dup") { const ids = (f.detail.ids as number[]) || []; value = ids.join(","); sakeId = ids[0] || f.sakeId; }
    if (f.kind === "brewery_pref") { const s = await sakeRow(f.sakeId); value = `${s?.brewery ?? ""}|${s?.prefecture ?? ""}`; }
    if (f.kind === "claim") value = String(f.detail.claim ?? "");
    await run(
      "INSERT INTO sake_acks (sake_id, field, value, at_ms, who) VALUES (?, ?, ?, ?, ?) ON CONFLICT(sake_id, field) DO UPDATE SET value = excluded.value, at_ms = excluded.at_ms, who = excluded.who",
      [sakeId, field, value, Date.now(), who]
    ).catch(() => {});
  }
  const resolution = f.kind === "soldout" ? "soldout_ok" : "ok";
  await resolveFinding(f.id, resolution, who);
  await audit("watch.ok", { findingId: f.id, kind: f.kind, sakeId: f.sakeId, by: who });
  return { ok: true, message: f.kind === "soldout" ? "売切のままにしました" : "このままにしました（内容が変わるまで聞きません）" };
}

async function setStatus(sakeId: number, status: "available" | "soldout", source: ChangeSource, who: string, extra?: () => Promise<void>) {
  const before = await snapSake(sakeId);
  if (status === "soldout") {
    await run("UPDATE sakes SET status = 'soldout', opened_at = '', soldout_at = CASE WHEN soldout_at IS NULL OR soldout_at = '' THEN datetime('now','localtime') ELSE soldout_at END, updated_at = datetime('now','localtime') WHERE id = ? AND status != 'soldout'", [sakeId]);
  } else {
    await run("UPDATE sakes SET status = 'available', soldout_at = '', updated_at = datetime('now','localtime') WHERE id = ? AND status = 'soldout'", [sakeId]);
  }
  if (extra) await extra();
  const rec = await logSakeChange(before, sakeId, { source, who });
  if (status === "soldout" && rec && rec.prev.status !== "soldout") await recordSoldoutEvent(sakeId);
  revalidatePath("/");
  revalidatePath(`/sake/${sakeId}`);
  return rec;
}

export async function restoreFinding(id: number, who: string): Promise<ActionResult> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  const s = await sakeRow(f.sakeId);
  if (!s) return { ok: false, status: 404, error: "お酒が見つかりません" };
  if (s.status !== "soldout") { await resolveFinding(f.id, "restored", who); return { ok: true, message: "もう販売中です" }; }
  // 残数 0 のまま戻すと、次の注文でまた売切になる＝残数の管理もやめる
  const rec = await setStatus(s.id, "available", "watch_restore", who, async () => {
    if (s.stock_count === 0) await run("UPDATE sakes SET stock_count = NULL WHERE id = ?", [s.id]);
  });
  await resolveFinding(f.id, "restored", who);
  await audit("watch.restore", { findingId: f.id, sakeId: s.id, by: who, unmanaged: s.stock_count === 0 });
  await afterSakeChange(rec);
  return { ok: true, message: s.stock_count === 0 ? "販売中に戻しました（残数の管理もやめました）" : "販売中に戻しました" };
}

export async function soldoutFinding(id: number, who: string, targetSakeId?: number): Promise<ActionResult> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  const sakeId = targetSakeId && f.kind === "dup" && ((f.detail.ids as number[]) || []).includes(targetSakeId) ? targetSakeId : f.sakeId;
  const rec = await setStatus(sakeId, "soldout", "watch_soldout", who);
  await resolveFinding(f.id, "soldout", who);
  await audit("watch.soldout", { findingId: f.id, sakeId, by: who });
  await afterSakeChange(rec);
  return { ok: true, message: "売切にしました" };
}

export async function newBottleFinding(id: number, who: string): Promise<ActionResult> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  await startBottle(f.sakeId);
  await resolveFinding(f.id, "new_bottle", who);
  await audit("watch.newbottle", { findingId: f.id, sakeId: f.sakeId, by: who });
  return { ok: true, message: "2本目として数え直します（杯数は今から）" };
}

export async function unmanageFinding(id: number, who: string): Promise<ActionResult> {
  const f = await findingById(id);
  if (!f || f.status !== "open") return { ok: false, status: 409, error: "もう済んでいます（だれかが押しました）" };
  const before = await snapSake(f.sakeId);
  await run("UPDATE sakes SET stock_count = NULL, updated_at = datetime('now','localtime') WHERE id = ?", [f.sakeId]);
  await logSakeChange(before, f.sakeId, { source: "watch_ok", who, detail: "残数の管理をやめる" });
  await resolveFinding(f.id, "unmanaged", who);
  await audit("watch.unmanage", { findingId: f.id, sakeId: f.sakeId, by: who });
  return { ok: true, message: "残数の管理をやめました（自動で売切になりません）" };
}

/** 直したあとの後片付け（返事のあとで）: 英語の訳・ルールの見直し */
export async function afterFix(sakeId: number): Promise<void> {
  try {
    await retranslate(sakeId);
    await runRules(); // 直った項目のルールの要確認は、ここで閉じる
    await markWatchRan();
  } catch {
    /* 黙る */
  }
}

export async function recentChanges(sakeId: number, limit = 12) {
  try {
    return await all<{ id: number; at_ms: number; who: string; source: string; prev_status: string; next_status: string; prev_stock: number | null; next_stock: number | null; prev_archived: number; next_archived: number; detail: string }>(
      "SELECT * FROM sake_changes WHERE sake_id = ? ORDER BY at_ms DESC LIMIT ?", [sakeId, limit]
    );
  } catch {
    return [];
  }
}
