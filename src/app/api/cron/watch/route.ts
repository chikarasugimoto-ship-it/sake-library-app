import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { runDaily } from "@/lib/sake-watch";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// 日本酒の見張り: 毎朝 10:00 JST（vercel.json "0 1 * * *" = 1:00 UTC）。
//   夜のあいだにためた LINE を 1 通にまとめて送る → AI を使わない毎日のチェック → 出ていない酒・早く出したい生酒 →
//   AI の残り（見張りの設定が「全部」のときだけ・1 日 20 本まで・時間の中で）
// 認証は日報と同じ（Vercel Cron の Authorization: Bearer <CRON_SECRET>、または管理画面のログイン）
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET || "";
  const auth = req.headers.get("authorization") || "";
  const okSecret = !!secret && (auth === `Bearer ${secret}` || req.nextUrl.searchParams.get("token") === secret);
  if (!okSecret && !(await isAdmin())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = await runDaily(Date.now(), { aiBudgetMs: 240_000 });
  return NextResponse.json({ ok: true, result });
}
