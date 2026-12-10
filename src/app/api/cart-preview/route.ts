import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { rateLimit } from "@/lib/ratelimit";

// カートの先読みを、モバイルオーダー（MO）の KM へ渡す（2026-12-10 オーナー指示「日本酒アプリからも日本酒注文してるのが事前にわかるようにしてほしい」
// →「アプリで選んでいる段階で KM に出す」）。お客様の端末 → ここ（卓は cookie で確かめる）→ MO /api/kitchen/sake-cart（鍵つき）。
//   POST { cid, seq, sakes: [{ id, qty, size }] }  … sakes が空なら KM の写しを空にする（注文した・カートを空にした）
//   見るだけの写し: 注文・会計・在庫・スマレジには何も書かない。MO に届かなくても、お客様の画面には何も出さない（返事は ok）
//   鍵・送り先は注文の橋渡しと同じ（MO_KITCHEN_INGEST_URL / MO_KITCHEN_TOKEN）。未設定なら何もしない
const TABLE_COOKIE = "sksl_table";
const normTable = (v: string) => String(v ?? "").trim().toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 12);

export async function POST(req: NextRequest) {
  const ingestUrl = process.env.MO_KITCHEN_INGEST_URL;
  const token = process.env.MO_KITCHEN_TOKEN;
  if (!ingestUrl || !token) return NextResponse.json({ ok: true, skipped: "off" });
  const table = normTable((await cookies()).get(TABLE_COOKIE)?.value || "");
  if (!table) return NextResponse.json({ ok: true, skipped: "no_table" });
  const b = (await req.json().catch(() => ({}))) as { cid?: unknown; seq?: unknown; sakes?: unknown };
  const cid = String(b.cid ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  const seq = Math.floor(Number(b.seq));
  if (cid.length < 8 || !Number.isSafeInteger(seq) || seq <= 0) return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
  if (!rateLimit(`cartp:${table}:${cid}`, 6, 2_000)) return NextResponse.json({ ok: false, error: "rate_limited" }, { status: 429 });
  const sakes = (Array.isArray(b.sakes) ? b.sakes : []).slice(0, 20).flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const o = x as { id?: unknown; qty?: unknown; size?: unknown };
    const id = Math.floor(Number(o.id)), qty = Math.floor(Number(o.qty));
    if (!(id > 0) || !(qty > 0)) return [];
    const size = o.size === "go" || o.size === "kan" ? o.size : "glass";
    return [{ sakeId: id, ref: String(id), qty: Math.min(99, qty), size }];
  });
  const url = ingestUrl.replace(/\/api\/kitchen\/ingest\/?$/, "/api/kitchen/sake-cart");
  try {
    const r = await fetch(`${url}?token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ store: "sugidama", table, cid, seq, sakes }),
      signal: AbortSignal.timeout(4000),
    });
    return NextResponse.json({ ok: true, sent: r.ok });
  } catch {
    return NextResponse.json({ ok: true, sent: false });
  }
}
