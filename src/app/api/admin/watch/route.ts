import { NextRequest, NextResponse, after } from "next/server";
import { all, get } from "@/lib/db";
import { isAdmin, isOwner } from "@/lib/auth";
import { aiAvailable } from "@/lib/ai";
import { bottleCups } from "@/lib/types";
import { cupsSinceMany } from "@/lib/cups";
import { staffName, SOURCE_LABEL, type ChangeSource } from "@/lib/sake-log";
import { openFindings, getSetting, setSetting, sakeName, URGENT_KINDS, CONTENT_KINDS, type Finding } from "@/lib/watch-store";
import { lineTrouble, sendTestLine } from "@/lib/watch-line";
import { aiMode, usedToday, DAILY_AI_MAX, latestCheck, pendingSakeIds, runCheck, sendBulkSummary, FIELD_LABEL } from "@/lib/sake-check";
import { runDaily, bottleStartOf } from "@/lib/sake-watch";
import { fixFinding, okFinding, restoreFinding, soldoutFinding, newBottleFinding, unmanageFinding, afterFix, recentChanges } from "@/lib/watch-actions";

// ============================================================================
// 日本酒の見張りの口（/admin/watch の画面・在庫ボードのいちばん上）。
//   GET                 … 要確認の一覧・数・最後に見張りが動いた時刻・LINE の具合・AI の具合（在庫ボードもここを見る）
//   GET ?sakeId=        … 1 本の確認画面（要確認・AI の結果と根拠・変更の記録・この瓶の杯数）。開くだけでは何も変わらない
//   POST { action, … }  … ボタン（直す・合っている・売切でOK・販売中に戻す・売切にする・2本目・残数の管理をやめる・AI で調べる・裏ラベル…）
// AI を呼ぶのは、スタッフがボタンを押したときだけ（1 日 20 本まで）。お客様の操作では呼ばない。
// ============================================================================

export const dynamic = "force-dynamic";
export const maxDuration = 300; // AI で 1 本調べる（Web 検索をふくむ）

type FindingOut = Finding & { sakeName: string; sakeStatus: string };

async function withNames(list: Finding[]): Promise<FindingOut[]> {
  const ids = [...new Set(list.map((f) => f.sakeId).filter(Boolean))];
  const rows = ids.length
    ? await all<{ id: number; brand: string; sub_name: string; status: string }>(`SELECT id, brand, COALESCE(sub_name,'') AS sub_name, status FROM sakes WHERE id IN (${ids.map(() => "?").join(",")})`, ids)
    : [];
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return list.map((f) => ({ ...f, sakeName: byId.get(f.sakeId) ? sakeName(byId.get(f.sakeId)!) : "", sakeStatus: byId.get(f.sakeId)?.status ?? "" }));
}

/** 並べる順: 売切でいいですか？ → 内容の間違い → そのほか（新しい順） */
const rank = (f: Finding) => (f.kind === "soldout" ? 0 : URGENT_KINDS.has(f.kind) && !CONTENT_KINDS.has(f.kind) ? 1 : f.kind === "content" ? 2 : CONTENT_KINDS.has(f.kind) ? 3 : 4);

export async function GET(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const sakeId = Number(req.nextUrl.searchParams.get("sakeId") || 0);
  if (sakeId) {
    const sake = await get<Record<string, unknown>>(
      `SELECT id, brand, COALESCE(sub_name,'') AS sub_name, COALESCE(brewery,'') AS brewery, COALESCE(prefecture,'') AS prefecture, COALESCE(grade,'') AS grade,
              COALESCE(season_label,'') AS season_label, COALESCE(description,'') AS description, status, stock_count, COALESCE(archived,0) AS archived,
              COALESCE(bottle_size,'1.8L') AS bottle_size, COALESCE(delivered_at,'') AS delivered_at, bottle_started_ms, COALESCE(created_at,'') AS created_at,
              COALESCE(photo_url,'') AS photo_url, (photo IS NOT NULL) AS has_photo, COALESCE(smaregi_product_id,'') AS smaregi_product_id
         FROM sakes WHERE id = ?`, [sakeId]
    );
    if (!sake) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const start = bottleStartOf(sake as { bottle_started_ms: number | null; delivered_at: string; created_at: string });
    const cups = (await cupsSinceMany(new Map([[sakeId, start]]))).get(sakeId) ?? 0;
    const changes = (await recentChanges(sakeId)).map((c) => ({ ...c, sourceLabel: SOURCE_LABEL[c.source as ChangeSource] || c.source }));
    return NextResponse.json({
      ok: true,
      sake: { ...sake, name: sakeName(sake as { brand: string; sub_name: string }) },
      findings: (await withNames(await openFindings(sakeId))).sort((a, b) => rank(a) - rank(b) || b.id - a.id),
      check: await latestCheck(sakeId),
      fieldLabel: FIELD_LABEL,
      bottle: { start, cups, bottleCups: bottleCups(String(sake.bottle_size || "")) },
      changes,
      note: "杯数は MO と酒コレの注文だけです（ハンディには日本酒がありません。レジ・ウェイターで直接打った分は入りません）",
    });
  }
  const open = (await withNames(await openFindings())).sort((a, b) => rank(a) - rank(b) || b.id - a.id);
  const line = await lineTrouble();
  const lastMs = Number(await getSetting("watch_last_ms")) || null;
  // 「5本だけ調べる」の結果（料金の報告用）: 直近の AI の結果
  const checks = await all<{ id: number; sake_id: number; state: string; cost_usd: number; started_ms: number; finished_ms: number | null; cause: string; error: string; brand: string; sub_name: string }>(
    `SELECT c.id, c.sake_id, c.state, c.cost_usd, c.started_ms, c.finished_ms, c.cause, c.error, s.brand, COALESCE(s.sub_name,'') AS sub_name
       FROM sake_checks c LEFT JOIN sakes s ON s.id = c.sake_id ORDER BY c.id DESC LIMIT 40`
  ).catch(() => []);
  return NextResponse.json({
    ok: true,
    open,
    count: open.length,
    urgent: open.filter((f) => f.urgent).length,
    lastMs,
    line,
    ai: { configured: aiAvailable(), mode: await aiMode(), usedToday: await usedToday(), dailyMax: DAILY_AI_MAX, pending: (await pendingSakeIds()).length },
    checks: checks.map((c) => ({ ...c, name: sakeName(c) })),
    owner: await isOwner(),
  });
}

type Body = { action?: string; findingId?: number; confirm?: boolean; sakeId?: number; image?: string; media_type?: string; checkIds?: number[]; label?: string; on?: boolean; cause?: string };

export async function POST(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const b = (await req.json().catch(() => ({}))) as Body;
  const who = (await staffName()) || "スタッフ";
  const id = Math.floor(Number(b.findingId) || 0);
  const reply = (r: { ok: boolean; status?: number; error?: string; message?: string; needConfirm?: boolean }) =>
    r.ok ? NextResponse.json(r) : NextResponse.json(r, { status: r.status || 400 });

  switch (b.action) {
    case "fix": {
      const r = await fixFinding(id, who, !!b.confirm);
      if (r.ok && r.retranslate) { const sid = r.retranslate; after(() => afterFix(sid)); }
      return reply(r);
    }
    case "ok": return reply(await okFinding(id, who));
    case "restore": return reply(await restoreFinding(id, who));
    case "soldout": return reply(await soldoutFinding(id, who, Number(b.sakeId) || undefined));
    case "newbottle": return reply(await newBottleFinding(id, who));
    case "unmanage": return reply(await unmanageFinding(id, who));

    // AI で 1 本調べる（「5本だけ調べる」「残りも調べる」は、画面が 1 本ずつ呼ぶ。LINE はまとめて最後に 1 通）
    case "check": {
      if (!aiAvailable()) return NextResponse.json({ ok: false, error: "AIキーが未設定です（ANTHROPIC_API_KEY）" }, { status: 503 });
      if ((await usedToday()) >= DAILY_AI_MAX) return NextResponse.json({ ok: false, error: `きょうはもう${DAILY_AI_MAX}本調べました（あすの朝、残りを調べます）`, limit: true }, { status: 429 });
      const sid = Math.floor(Number(b.sakeId) || 0);
      if (!sid) return NextResponse.json({ ok: false, error: "お酒がありません" }, { status: 400 });
      const cause = b.cause === "bulk" ? "bulk" : b.cause === "trial" ? "trial" : "manual";
      const r = await runCheck(sid, cause, { silent: cause !== "manual" });
      return NextResponse.json(r.ok
        ? { ok: true, checkId: r.checkId, costUsd: r.costUsd, searches: r.searches, model: r.model, wrong: r.report.fields.filter((f) => f.verdict === "wrong").length, findings: r.findings.length }
        : { ok: false, checkId: r.checkId, error: r.error }, { status: r.ok ? 200 : 502 });
    }
    // 裏ラベルを撮って読ませる（写真は残さない）
    case "backlabel": {
      if (!aiAvailable()) return NextResponse.json({ ok: false, error: "AIキーが未設定です（ANTHROPIC_API_KEY）" }, { status: 503 });
      if ((await usedToday()) >= DAILY_AI_MAX) return NextResponse.json({ ok: false, error: `きょうはもう${DAILY_AI_MAX}本調べました` }, { status: 429 });
      const sid = Math.floor(Number(b.sakeId) || 0);
      const image = String(b.image || "");
      if (!sid || !image || image.length > 6_000_000) return NextResponse.json({ ok: false, error: "写真がありません（または大きすぎます）" }, { status: 400 });
      const type = /png/.test(String(b.media_type)) ? "image/png" : "image/jpeg";
      const r = await runCheck(sid, "backlabel", { backLabel: { data: image, type } });
      return NextResponse.json(r.ok ? { ok: true, checkId: r.checkId, costUsd: r.costUsd, findings: r.findings.length } : { ok: false, error: r.error }, { status: r.ok ? 200 : 502 });
    }
    // 次に調べるお酒（まだ調べていない・内容が変わった販売中）
    case "pending": return NextResponse.json({ ok: true, ids: await pendingSakeIds(), usedToday: await usedToday(), dailyMax: DAILY_AI_MAX });
    // まとめて調べたあとの LINE（1 本ずつ送らず 1 通）
    case "summary": {
      const ids = (Array.isArray(b.checkIds) ? b.checkIds : []).map((x) => Math.floor(Number(x))).filter((x) => x > 0).slice(0, 60);
      return NextResponse.json({ ok: true, state: await sendBulkSummary(ids, String(b.label || "まとめて").slice(0, 20)) });
    }
    // 「OK・残りも全部調べる」= 自動で調べる（新しく登録・内容や写真を変えた・売切から戻した・毎朝の残り）を始める。オーナーだけ
    case "mode": {
      if (!(await isOwner())) return NextResponse.json({ ok: false, error: "オーナーだけが切り替えられます" }, { status: 403 });
      await setSetting("watch_ai_mode", b.on ? "on" : "off");
      return NextResponse.json({ ok: true, mode: b.on ? "on" : "off" });
    }
    // 今すぐ見張りを回す（AI は使わない: 県名・空欄・誤字・同じ酒が 2 つ・出ていない…）
    case "run": {
      const r = await runDaily(Date.now(), { aiBudgetMs: 0 });
      return NextResponse.json({ ok: true, result: r });
    }
    // 「テスト」と分かる LINE を 1 通（デプロイのあとの確かめ）。オーナーだけ
    case "testline": {
      if (!(await isOwner())) return NextResponse.json({ ok: false, error: "オーナーだけが送れます" }, { status: 403 });
      const ok = await sendTestLine(who);
      return NextResponse.json({ ok, message: ok ? "テストのLINEを送りました。届いたか見てください" : "送れませんでした（OFFICE_NOTIFY_TOKEN が無いか、OS が受け付けませんでした）" }, { status: ok ? 200 : 502 });
    }
  }
  return NextResponse.json({ ok: false, error: "unknown_action" }, { status: 400 });
}
