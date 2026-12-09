"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

// ============================================================================
// 日本酒の見張り（/admin/watch）: 要確認の全部・LINE の具合・AI の確かめ（5 本だけ／残りも）。
// ============================================================================

type F = { id: number; sakeId: number; kind: string; title: string; reason: string; sakeName: string; createdMs: number };
type C = { id: number; sake_id: number; state: string; cost_usd: number; started_ms: number; finished_ms: number | null; cause: string; error: string; name: string };
type W = {
  open: F[]; count: number; lastMs: number | null; line: { failed: number; configured: boolean };
  ai: { configured: boolean; mode: "off" | "on"; usedToday: number; dailyMax: number; pending: number };
  checks: C[]; owner: boolean;
};

const at = (ms: number) => new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
const yen = (usd: number) => `約${Math.round(usd * 155)}円`;
const usd = (v: number) => `$${v.toFixed(3)}`;

const GROUP: { title: string; kinds: string[] }[] = [
  { title: "売切でいいですか？", kinds: ["soldout", "stock_new", "quick_restore", "over_bottle"] },
  { title: "内容が違うかもしれません", kinds: ["content", "pref", "typo", "grade_mixed", "brewery_pref", "empty", "dup"] },
  { title: "出なさすぎ・速すぎ・紹介文", kinds: ["no_sales", "fresh_old", "too_fast", "big_order", "claim"] },
];

export function WatchList() {
  const [w, setW] = useState<W | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [progress, setProgress] = useState("");

  async function load() {
    try {
      const r = await fetch("/api/admin/watch", { cache: "no-store" });
      if (r.ok) setW(await r.json());
    } catch { /* */ }
  }
  useEffect(() => { load(); }, []);

  async function post(body: Record<string, unknown>) {
    const r = await fetch("/api/admin/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { ok: r.ok, j: await r.json().catch(() => ({})) };
  }

  /** AI で調べる（1 本ずつ。LINE は最後に 1 通にまとめる） */
  async function runAI(limit: number, cause: "trial" | "bulk", label: string) {
    setBusy(true);
    setMsg("");
    const p = await post({ action: "pending" });
    const ids: number[] = (p.j.ids || []).slice(0, limit);
    if (!ids.length) { setMsg("調べるお酒がありません（全部調べてあります）"); setBusy(false); return; }
    const done: number[] = [];
    let cost = 0;
    for (let i = 0; i < ids.length; i++) {
      setProgress(`${i + 1} / ${ids.length} 本目を調べています…（1本 1〜3分）`);
      const r = await post({ action: "check", sakeId: ids[i], cause });
      if (r.j.checkId) done.push(r.j.checkId);
      if (r.ok) cost += Number(r.j.costUsd) || 0;
      if (r.j.limit) { setMsg(r.j.error); break; }
    }
    setProgress("");
    if (done.length) await post({ action: "summary", checkIds: done, label });
    setMsg(`${done.length}本調べました（料金 ${usd(cost)}・${yen(cost)}）`);
    setBusy(false);
    load();
  }

  async function simple(action: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    setMsg("");
    const r = await post({ action, ...extra });
    setMsg(r.j.message || (r.ok ? "済みました" : r.j.error || "うまくいきませんでした"));
    setBusy(false);
    load();
  }

  if (!w) return <p className="px-6 py-16 text-center text-sm text-ink-soft">読んでいます…</p>;
  const doneChecks = w.checks.filter((c) => c.state === "done");
  const avg = doneChecks.length ? doneChecks.reduce((n, c) => n + c.cost_usd, 0) / doneChecks.length : 0;

  return (
    <main className="mx-auto max-w-lg px-4 pb-32 pt-6">
      <Link href="/admin" className="text-[12.5px] font-bold text-moss-deep">← 在庫ボード</Link>
      <h1 className="mt-2 text-2xl font-bold">日本酒の見張り</h1>
      <p className="mt-1 text-[12.5px] text-ink-soft">
        見張りは、内容も売切も自分では変えません。見つけたことを出すだけです。直すのは、下のボタンです。
      </p>
      <p className="mt-1 text-[12px] text-ink-soft">最後に見張りが動いた時刻：{w.lastMs ? at(w.lastMs) : "まだ"}</p>
      {(w.line.failed > 0 || !w.line.configured) && (
        <p className="mt-2 rounded-lg bg-[#b3261e] px-3 py-2 text-[12.5px] font-bold text-white">
          {w.line.configured ? `LINEが送れていません（${w.line.failed}件。夜の日報でもう一度送ります）` : "LINEの設定がありません（Vercel の OFFICE_NOTIFY_TOKEN）"}
        </p>
      )}
      {msg && <p className="mt-3 rounded-xl bg-[#e7f3ea] px-3 py-2 text-[13px] font-bold text-[#24603a]">{msg}</p>}
      {progress && <p className="mt-3 rounded-xl bg-[#fff4e5] px-3 py-2 text-[13px] font-bold">{progress}</p>}

      {GROUP.map((g) => {
        const list = w.open.filter((f) => g.kinds.includes(f.kind));
        if (!list.length) return null;
        return (
          <section key={g.title} className="mt-6">
            <h2 className="text-[15px] font-bold">{g.title}（{list.length}件）</h2>
            {list.map((f) => (
              <Link key={f.id} href={`/admin/watch/${f.sakeId}`} className="mt-2 block rounded-2xl bg-card px-4 py-3 ring-1 ring-hairline">
                <span className="block text-[14.5px] font-bold">{f.title}</span>
                <span className="mt-0.5 block text-[12.5px] text-ink-soft">{f.reason}</span>
                <span className="mt-1 block text-[12.5px] font-bold text-moss-deep">確認する →</span>
              </Link>
            ))}
          </section>
        );
      })}
      {w.count === 0 && <p className="mt-6 rounded-2xl bg-card px-4 py-6 text-center text-[14px] ring-1 ring-hairline">✓ いま確認することはありません</p>}

      <section className="mt-8 rounded-2xl bg-card px-4 py-4 ring-1 ring-hairline">
        <h2 className="text-[15px] font-bold">AI で内容を確かめる</h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">
          ラベル写真 → 蔵元の公式サイト → 酒販店の順に確かめます。1日{w.ai.dailyMax}本まで（きょう {w.ai.usedToday}本）。まだ調べていない販売中のお酒：{w.ai.pending}本。
        </p>
        {!w.ai.configured && <p className="mt-2 text-[12.5px] font-bold text-[#b3261e]">AI のキー（ANTHROPIC_API_KEY）がありません</p>}
        <p className="mt-2 text-[12.5px]">
          いまの設定：<b>{w.ai.mode === "on" ? "自動で調べる（新しく登録・内容や写真を変えた・売切から戻した・毎朝の残り）" : "試し（ボタンを押したときだけ）"}</b>
        </p>
        <div className="mt-3 grid gap-2">
          <button disabled={busy || !w.ai.configured} onClick={() => runAI(5, "trial", "試しの5本")} className="rounded-xl bg-moss py-3 text-[14px] font-bold text-white disabled:opacity-50">
            🔍 5本だけ調べる（試し）
          </button>
          {w.owner && (
            <button
              disabled={busy || !w.ai.configured}
              onClick={async () => {
                if (!confirm(`OK にすると、残りの販売中を全部調べます（1日${w.ai.dailyMax}本まで。残りは毎朝）。新しく登録・内容を変えたときも自動で調べます。よろしいですか？`)) return;
                await post({ action: "mode", on: true });
                await runAI(w.ai.dailyMax, "bulk", "全部");
              }}
              className="rounded-xl bg-[#3d4a5c] py-3 text-[14px] font-bold text-white disabled:opacity-50"
            >
              OK・残りも全部調べる（オーナー）
            </button>
          )}
          {w.owner && w.ai.mode === "on" && (
            <button disabled={busy} onClick={() => simple("mode", { on: false })} className="rounded-xl bg-[#eceae4] py-2.5 text-[13px] font-bold text-ink disabled:opacity-50">
              自動で調べるのをやめる（試しに戻す）
            </button>
          )}
        </div>
        {w.checks.length > 0 && (
          <div className="mt-4">
            <p className="text-[12.5px] font-bold">これまでに調べた分（新しい順）　1本の平均：{usd(avg)}（{yen(avg)}）</p>
            <div className="mt-1.5 space-y-1">
              {w.checks.slice(0, 15).map((c) => (
                <Link key={c.id} href={`/admin/watch/${c.sake_id}`} className="flex justify-between gap-2 text-[12.5px]">
                  <span className="truncate">{c.name || `番号${c.sake_id}`}{c.state === "error" ? "（調べられなかった）" : c.state === "running" ? "（調べている）" : ""}</span>
                  <span className="shrink-0 text-ink-soft">{usd(c.cost_usd)}</span>
                </Link>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="mt-6 grid gap-2">
        <button disabled={busy} onClick={() => simple("run")} className="rounded-xl bg-[#eceae4] py-3 text-[13.5px] font-bold text-ink disabled:opacity-50">
          今すぐ見張りを回す（AI は使いません）
        </button>
        {w.owner && (
          <button disabled={busy} onClick={() => simple("testline")} className="rounded-xl bg-[#eceae4] py-3 text-[13.5px] font-bold text-ink disabled:opacity-50">
            テストのLINEを1通送る（オーナーへ）
          </button>
        )}
        <p className="text-[11px] text-ink-soft">杯数は MO と酒コレの注文だけです（ハンディには日本酒がありません。レジ・ウェイターで直接打った分は入りません）。</p>
      </section>
    </main>
  );
}
