"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

// ============================================================================
// 在庫ボードのいちばん上: 日本酒の見張り（2026-12-09）
//   「要確認 ◯件」と、最後に見張りが動いた時刻。LINE が送れていなければ、そう出す。
//   「売切でいいですか？」は、ここで答えられる（大きいボタン 2 つ: 売切でOK／販売中に戻す）。
//   ほかの要確認は 1 行ずつ。押すと、そのお酒の確認画面（開くだけでは何も変わらない）。
//   スタッフが読んで、すぐ分かる言葉で書く（2026-12-09 オーナー「読んでわかりやすい状態にして、ストレス緩和」）。
// ============================================================================

type F = { id: number; sakeId: number; kind: string; title: string; reason: string; sakeName: string; sakeStatus: string; urgent: boolean };
type W = { open: F[]; count: number; lastMs: number | null; line: { failed: number; configured: boolean } };

const hm = (ms: number) => new Date(ms).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit" });
const md = (ms: number) => new Date(ms).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric" });

export function WatchBanner({ onStatus }: { onStatus?: (sakeId: number, status: "available" | "soldout") => void }) {
  const [w, setW] = useState<W | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [msg, setMsg] = useState("");

  async function load() {
    try {
      const r = await fetch("/api/admin/watch", { cache: "no-store" });
      if (r.ok) setW(await r.json());
    } catch {
      /* 見張りが読めなくても、在庫ボードはそのまま使える */
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);

  async function act(f: F, action: "ok" | "restore") {
    setBusy(f.id);
    setMsg("");
    try {
      const r = await fetch("/api/admin/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, findingId: f.id }) });
      const j = await r.json().catch(() => ({}));
      setMsg(j.message || j.error || (r.ok ? "済みました" : "うまくいきませんでした"));
      if (r.ok && action === "restore") onStatus?.(f.sakeId, "available");
    } catch {
      setMsg("つながりませんでした。もう一度押してください");
    }
    setBusy(null);
    load();
  }

  if (!w) return null;
  const soldouts = w.open.filter((f) => f.kind === "soldout" && f.sakeStatus === "soldout").slice(0, 3);
  const others = w.open.filter((f) => !soldouts.includes(f)).slice(0, 3);
  const lineBad = w.line.failed > 0 || !w.line.configured;
  const today = w.lastMs && md(w.lastMs) === md(Date.now());

  return (
    <section className="mx-4 mt-4 rounded-2xl border border-[#e6c98a] bg-[#fffaf0] px-4 py-3" aria-label="日本酒の見張り">
      <div className="flex items-center justify-between gap-2">
        <Link href="/admin/watch" className="text-[15px] font-bold text-[#7a5200]">
          {w.count > 0 ? `⚠ 要確認 ${w.count}件` : "✓ 要確認はありません"}
        </Link>
        <span className="text-[11px] text-ink-soft">見張り {w.lastMs ? (today ? hm(w.lastMs) : `${md(w.lastMs)} ${hm(w.lastMs)}`) : "まだ"}</span>
      </div>
      {lineBad && (
        <p className="mt-2 rounded-lg bg-[#b3261e] px-3 py-1.5 text-[12px] font-bold text-white">
          {w.line.configured ? "LINEが送れていません（夜の日報でもう一度送ります）" : "LINEの設定がありません（OFFICE_NOTIFY_TOKEN）"}
        </p>
      )}
      {soldouts.map((f) => (
        <div key={f.id} className="mt-3 rounded-xl bg-white px-3 py-3 ring-1 ring-[#e6c98a]">
          <p className="text-[15px] font-bold">売切でいいですか？　{f.sakeName}</p>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-soft">{f.reason}</p>
          <div className="mt-2.5 grid grid-cols-2 gap-2">
            <button disabled={busy === f.id} onClick={() => act(f, "ok")} className="rounded-xl bg-[#80868c] py-3 text-[14px] font-bold text-white disabled:opacity-50">
              売切でOK
            </button>
            <button disabled={busy === f.id} onClick={() => act(f, "restore")} className="rounded-xl bg-moss py-3 text-[14px] font-bold text-white disabled:opacity-50">
              販売中に戻す
            </button>
          </div>
        </div>
      ))}
      {others.map((f) => (
        <Link key={f.id} href={`/admin/watch/${f.sakeId}`} className="mt-2 block rounded-xl bg-white px-3 py-2.5 ring-1 ring-hairline">
          <span className="block text-[13.5px] font-bold">{f.title}</span>
          <span className="block text-[12px] text-ink-soft">{f.reason}</span>
          <span className="mt-0.5 block text-[12px] font-bold text-moss-deep">確認する →</span>
        </Link>
      ))}
      {w.count > soldouts.length + others.length && (
        <Link href="/admin/watch" className="mt-2 block text-center text-[12.5px] font-bold text-moss-deep underline">
          ほかに {w.count - soldouts.length - others.length}件 → 全部見る
        </Link>
      )}
      {msg && <p className="mt-2 text-[12px] font-bold text-moss-deep">{msg}</p>}
    </section>
  );
}
