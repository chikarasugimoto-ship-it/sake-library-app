import { NextRequest, NextResponse, after } from "next/server";
import { revalidatePath } from "next/cache";
import { get, run, audit, SAKE_COLUMNS, type SakeRow } from "@/lib/db";
import { isAdmin } from "@/lib/auth";
import { toSake } from "@/lib/types";
import { createSakeProduct, smaregiConfigured } from "@/lib/smaregi";
import { snapSake, logSakeChange, startBottle, staffName, type ChangeRecord } from "@/lib/sake-log";
import { afterSakeChanges, afterContentChange } from "@/lib/sake-watch";

export const maxDuration = 300; // 新しく登録したお酒の内容チェック（見張り）を、返事のあとで動かすことがある

type ApplyItem = {
  brand: string;
  bottle_size: string;
  cost_excl_tax: number | null;
  kubun: string;
  price: number;
  sakeId: number | null;
};

// 納品書スキャンの確認内容を反映：既存は価格更新、新規は登録（売価は自動算出済み）
export async function POST(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { items } = (await req.json()) as { items?: ApplyItem[] };
  if (!Array.isArray(items) || !items.length) return NextResponse.json({ error: "対象がありません" }, { status: 400 });

  let created = 0;
  let updated = 0;
  const who = await staffName();
  const recs: (ChangeRecord | null)[] = [];
  const createdIds: number[] = [];
  for (const it of items) {
    const brand = (it.brand ?? "").trim().slice(0, 60);
    if (!brand || !it.price || it.price <= 0) continue;
    const size = /750/.test(it.bottle_size) ? "750ml" : "1.8L";
    const kubun = ["プレミア・希少", "期間限定"].includes(it.kubun) ? it.kubun : "通常";

    if (it.sakeId) {
      const before = await snapSake(it.sakeId); // 見張りの記録（前）
      // 再納品＝新しい在庫が届いた：納品日を更新し、売切記録をリセットして提供中に戻す
      // （納品→売切の消化サイクルをこの納品から数え直す）
      await run(
        "UPDATE sakes SET price = ?, cost_excl_tax = ?, bottle_size = ?, kubun = ?, delivered_at = datetime('now','localtime'), soldout_at = '', status = 'available', updated_at = datetime('now','localtime') WHERE id = ?",
        [it.price, it.cost_excl_tax ?? null, size, kubun, it.sakeId]
      );
      updated++;
      // 見張り: 記録（どこから＝納品の取込）・新しい瓶の始まり（杯数はここから数える）
      recs.push(await logSakeChange(before, it.sakeId, { source: "invoice", who }));
      await startBottle(it.sakeId);
    } else {
      const { lastInsertRowid } = await run(
        // kan_ok=1: 新規銘柄は既定で熱燗可（2026-08-18 オーナー指示「すべての銘柄で熱燗できるように」。不可にしたい銘柄だけ在庫ボードで個別OFF）
        `INSERT INTO sakes (store_id, brand, price, cost_excl_tax, bottle_size, kubun, kan_ok, delivered_at, sort_order)
         VALUES (1, ?, ?, ?, ?, ?, 1, datetime('now','localtime'), (SELECT COALESCE(MAX(sort_order),0)+1 FROM sakes))`,
        [brand, it.price, it.cost_excl_tax ?? null, size, kubun]
      );
      created++;
      if (lastInsertRowid) { await startBottle(lastInsertRowid); createdIds.push(lastInsertRowid); }
      // スマレジ商品も作成（注文連携用）。失敗しても登録は維持
      if (smaregiConfigured() && lastInsertRowid) {
        try {
          const row = await get<SakeRow>(`SELECT ${SAKE_COLUMNS} FROM sakes WHERE id = ?`, [lastInsertRowid]);
          if (row) {
            const pid = await createSakeProduct(toSake(row));
            await run("UPDATE sakes SET smaregi_product_id = ? WHERE id = ?", [pid, lastInsertRowid]);
          }
        } catch {}
      }
    }
  }
  await audit("invoice.apply", { created, updated, ids: items.map((x) => x.sakeId).filter(Boolean), createdIds });
  after(async () => {
    await afterSakeChanges(recs); // 納品 1 回で、LINE は 1 通
    for (const id of createdIds) await afterContentChange(id, "create");
  });
  revalidatePath("/");
  return NextResponse.json({ ok: true, created, updated });
}
