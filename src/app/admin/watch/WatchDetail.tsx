"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { resizeForAI } from "@/lib/photo";

// ============================================================================
// 1 本の確認画面（/admin/watch/[id]）。LINE のリンクもここに来る。開くだけでは何も変わらない。
//   見張りが見つけたこと（要確認）ごとに、大きいボタンを 2 つ（直す／今のままで合っている など）。
//   AI の結果（項目ごとに 合っている／違う／分からない と根拠）、この瓶の杯数、売切・残数の記録。
// ============================================================================

type F = { id: number; sakeId: number; kind: string; title: string; reason: string; detail: Record<string, unknown> };
type FieldResult = { field: string; verdict: "ok" | "wrong" | "unknown"; current: string; correct: string; evidence: string; source: string; url: string; need_back_label: boolean };
type Detail = {
  sake: { id: number; name: string; brand: string; sub_name: string; brewery: string; prefecture: string; grade: string; status: string; stock_count: number | null; bottle_size: string; photo_url: string; has_photo: number };
  findings: F[];
  check: { state: string; finishedMs: number | null; costUsd: number; report: { label_text: string; fields: FieldResult[]; claims: { text: string; reason: string }[] } | null; error: string } | null;
  fieldLabel: Record<string, string>;
  bottle: { start: number | null; cups: number; bottleCups: number };
  changes: { id: number; at_ms: number; who: string; sourceLabel: string; prev_status: string; next_status: string; prev_stock: number | null; next_stock: number | null; prev_archived: number; next_archived: number }[];
  note: string;
};

const ST: Record<string, string> = { available: "販売中", low: "残少", soldout: "売切" };
const SRC: Record<string, string> = { label: "ラベル", back_label: "裏ラベル", official: "蔵元の公式サイト", shop: "酒販店のサイト", none: "根拠なし" };
const VERDICT: Record<string, { t: string; c: string }> = {
  ok: { t: "合っている", c: "bg-[#e7f3ea] text-[#24603a]" },
  wrong: { t: "違う", c: "bg-[#fde8e6] text-[#b3261e]" },
  unknown: { t: "分からない", c: "bg-[#f1f1ef] text-[#6b6b66]" },
};
const at = (ms: number) => new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
const stockTxt = (n: number | null) => (n == null ? "管理なし" : `残${n}`);

type Btn = { label: string; action: string; tone: "main" | "sub"; sakeId?: number; href?: string };
/** 要確認の種類ごとのボタン（2 つまで。同じ酒が 2 つ、だけ 3 つ） */
function buttonsFor(f: F, sakeId: number, dupNames: Record<number, string>): Btn[] {
  const proposed = String(f.detail.proposed ?? "");
  const edit = `/admin/sake/${sakeId}/edit`;
  switch (f.kind) {
    case "soldout": return [{ label: "売切でOK", action: "ok", tone: "sub" }, { label: "販売中に戻す", action: "restore", tone: "main" }];
    case "stock_new": return [{ label: "これでいい", action: "ok", tone: "sub" }, { label: "残数の管理をやめる", action: "unmanage", tone: "main" }];
    case "quick_restore": return [{ label: "これでいい（新しい瓶）", action: "ok", tone: "sub" }, { label: "売切に戻す", action: "soldout", tone: "main" }];
    case "over_bottle": return [{ label: "売切にする", action: "soldout", tone: "main" }, { label: "2本目を開けた", action: "newbottle", tone: "sub" }];
    case "dup": {
      const ids = ((f.detail.ids as number[]) || []).slice(0, 2);
      return [
        ...ids.map((id) => ({ label: `「${dupNames[id] || id}」を売切にする`, action: "soldout", tone: "sub" as const, sakeId: id })),
        { label: "別のお酒なので、このままでいい", action: "ok", tone: "sub" },
      ];
    }
    case "no_sales": case "fresh_old": case "too_fast": case "big_order": return [{ label: "見ました", action: "ok", tone: "main" }];
    case "claim": return [{ label: "紹介文を直す（編集画面）", action: "", tone: "main", href: edit }, { label: "今のままで合っている", action: "ok", tone: "sub" }];
    case "content":
      if (f.detail.needBack) return [{ label: "今のままで合っている", action: "ok", tone: "sub" }];
      if (["rice", "nama"].includes(String(f.detail.field))) return [{ label: "直す（編集画面）", action: "", tone: "main", href: edit }, { label: "今のままで合っている", action: "ok", tone: "sub" }];
      return [{ label: "直す", action: "fix", tone: "main" }, { label: "今のままで合っている", action: "ok", tone: "sub" }];
    default:
      return proposed
        ? [{ label: "直す", action: "fix", tone: "main" }, { label: "今のままで合っている", action: "ok", tone: "sub" }]
        : [{ label: "直す（編集画面）", action: "", tone: "main", href: edit }, { label: "今のままで合っている", action: "ok", tone: "sub" }];
  }
}

export function WatchDetail({ sakeId }: { sakeId: number }) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [confirmFor, setConfirmFor] = useState<{ id: number; text: string } | null>(null);
  const [dupNames, setDupNames] = useState<Record<number, string>>({});
  const backRef = useRef<HTMLInputElement>(null);

  async function load() {
    try {
      const r = await fetch(`/api/admin/watch?sakeId=${sakeId}`, { cache: "no-store" });
      const j = await r.json();
      if (!r.ok) { setErr(j.error === "not_found" ? "このお酒は見つかりません（削除されたかもしれません）" : "読めませんでした"); return; }
      setD(j);
      // 同じ酒が 2 つ: ボタンに名前を出す
      const ids = new Set<number>();
      for (const f of j.findings as F[]) if (f.kind === "dup") for (const id of (f.detail.ids as number[]) || []) ids.add(id);
      if (ids.size) {
        const names: Record<number, string> = {};
        await Promise.all([...ids].map(async (id) => {
          const rr = await fetch(`/api/admin/watch?sakeId=${id}`, { cache: "no-store" }).then((x) => x.json()).catch(() => null);
          if (rr?.sake) names[id] = `${rr.sake.name}（${ST[rr.sake.status] || rr.sake.status}・番号${id}）`;
        }));
        setDupNames(names);
      }
    } catch {
      setErr("つながりませんでした");
    }
  }
  useEffect(() => { load(); }, [sakeId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function press(f: F, b: Btn, confirm = false) {
    setBusy(`${f.id}:${b.action}:${b.sakeId ?? ""}`);
    setMsg("");
    try {
      const r = await fetch("/api/admin/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: b.action, findingId: f.id, sakeId: b.sakeId, confirm }) });
      const j = await r.json().catch(() => ({}));
      if (j.needConfirm) setConfirmFor({ id: f.id, text: j.error });
      else { setConfirmFor(null); setMsg(j.message || j.error || (r.ok ? "済みました" : "うまくいきませんでした")); }
    } catch {
      setMsg("つながりませんでした。もう一度押してください");
    }
    setBusy("");
    load();
  }

  async function onBack(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy("back");
    setMsg("裏ラベルを読んでいます…（1〜3分）");
    try {
      const bitmap = await createImageBitmap(file);
      const ai = resizeForAI(bitmap);
      const r = await fetch("/api/admin/watch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "backlabel", sakeId, image: ai.base64, media_type: "image/jpeg" }) });
      const j = await r.json().catch(() => ({}));
      setMsg(r.ok ? "読みました。下の結果を見てください" : j.error || "読めませんでした");
    } catch {
      setMsg("写真を読めませんでした");
    }
    setBusy("");
    load();
  }

  if (err) return <p className="px-6 py-16 text-center text-sm text-ink-soft">{err}</p>;
  if (!d) return <p className="px-6 py-16 text-center text-sm text-ink-soft">読んでいます…</p>;
  const s = d.sake;
  const rep = d.check?.report;
  const needBack = d.findings.some((f) => f.kind === "content" && f.detail.needBack) || rep?.fields.some((f) => f.need_back_label);

  return (
    <main className="mx-auto max-w-lg px-4 pb-32 pt-6">
      <Link href="/admin/watch" className="text-[12.5px] font-bold text-moss-deep">← 要確認の一覧</Link>
      <h1 className="mt-2 text-[22px] font-bold leading-tight">{s.name}</h1>
      <p className="mt-1 text-[13px] text-ink-soft">
        {[s.brewery || "蔵元なし", s.prefecture || "県なし", s.grade || "特定名称なし"].join("・")}
        <span className="mx-1.5 text-ink-soft">｜</span>
        <b className="text-ink">{ST[s.status] || s.status}</b>・{stockTxt(s.stock_count)}
      </p>
      <p className="mt-1 text-[12.5px] text-ink-soft">
        この瓶で出た杯数：<b className="text-ink">{d.bottle.cups}杯</b>（{s.bottle_size || "1.8L"}＝約{d.bottle.bottleCups}杯分{d.bottle.start ? `・${at(d.bottle.start)}から` : ""}）
      </p>
      <p className="mt-0.5 text-[11px] text-ink-soft">{d.note}</p>

      {msg && <p className="mt-3 rounded-xl bg-[#e7f3ea] px-3 py-2 text-[13px] font-bold text-[#24603a]">{msg}</p>}
      {confirmFor && (
        <div className="mt-3 rounded-xl bg-[#fff4e5] px-3 py-3 ring-1 ring-[#e6c98a]">
          <p className="text-[13px] leading-relaxed">{confirmFor.text}</p>
          <button
            onClick={() => { const f = d.findings.find((x) => x.id === confirmFor.id); if (f) press(f, { label: "", action: "fix", tone: "main" }, true); }}
            className="mt-2 w-full rounded-xl bg-[#b45309] py-3 text-[14px] font-bold text-white"
          >
            それでも直す
          </button>
        </div>
      )}

      <h2 className="mt-6 text-[14px] font-bold">要確認 {d.findings.length}件</h2>
      {d.findings.length === 0 && <p className="mt-2 text-[13px] text-ink-soft">このお酒に、いま確認することはありません。</p>}
      {d.findings.map((f) => (
        <div key={f.id} className="mt-3 rounded-2xl bg-card px-4 py-3 ring-1 ring-hairline">
          <p className="text-[15px] font-bold leading-snug">{f.title}</p>
          <p className="mt-1 text-[13.5px] leading-relaxed">{f.reason}</p>
          {typeof f.detail.url === "string" && f.detail.url && (
            <a href={f.detail.url} target="_blank" rel="noreferrer" className="mt-1 block break-all text-[12px] text-moss-deep underline">根拠のページを開く</a>
          )}
          {typeof f.detail.evidence === "string" && f.detail.evidence && <p className="mt-1 text-[12px] text-ink-soft">根拠：{f.detail.evidence}</p>}
          <div className={`mt-3 grid gap-2 ${buttonsFor(f, s.id, dupNames).length === 2 ? "grid-cols-2" : "grid-cols-1"}`}>
            {buttonsFor(f, s.id, dupNames).map((b) =>
              b.href ? (
                <Link key={b.label} href={b.href} className={`rounded-xl py-3 text-center text-[14px] font-bold ${b.tone === "main" ? "bg-moss text-white" : "bg-[#eceae4] text-ink"}`}>{b.label}</Link>
              ) : (
                <button key={b.label} disabled={!!busy} onClick={() => press(f, b)} className={`rounded-xl py-3 text-[14px] font-bold disabled:opacity-50 ${b.tone === "main" ? "bg-moss text-white" : "bg-[#eceae4] text-ink"}`}>
                  {b.label}
                </button>
              )
            )}
          </div>
        </div>
      ))}

      <div className="mt-6 rounded-2xl bg-card px-4 py-3 ring-1 ring-hairline">
        <p className="text-[14px] font-bold">{needBack ? "裏ラベルを撮ってください" : "裏ラベルで確かめる"}</p>
        <p className="mt-1 text-[12.5px] text-ink-soft">表ラベルで読めないところを、裏ラベルの写真で AI が読みます（写真は残しません。AI の 1 本として数えます）。</p>
        <button disabled={!!busy} onClick={() => backRef.current?.click()} className="mt-2 w-full rounded-xl bg-moss py-3 text-[14px] font-bold text-white disabled:opacity-50">
          📷 裏ラベルを撮って読ませる
        </button>
        <input ref={backRef} type="file" accept="image/*" capture="environment" hidden onChange={onBack} />
      </div>

      <h2 className="mt-6 text-[14px] font-bold">AI の確かめ</h2>
      {!d.check && <p className="mt-2 text-[13px] text-ink-soft">まだ調べていません。</p>}
      {d.check && d.check.state === "error" && <p className="mt-2 text-[13px] text-[#b3261e]">調べられませんでした（{d.check.error}）</p>}
      {d.check && d.check.state === "running" && <p className="mt-2 text-[13px] text-ink-soft">いま調べています…</p>}
      {rep && (
        <>
          <p className="mt-1 text-[11.5px] text-ink-soft">{d.check?.finishedMs ? `${at(d.check.finishedMs)}に調べました` : ""}</p>
          <div className="mt-2 divide-y divide-hairline rounded-2xl bg-card ring-1 ring-hairline">
            {rep.fields.map((f) => (
              <div key={f.field} className="px-4 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-bold">{d.fieldLabel[f.field] || f.field}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[11.5px] font-bold ${VERDICT[f.verdict]?.c}`}>{VERDICT[f.verdict]?.t}</span>
                </div>
                <p className="mt-0.5 text-[12.5px]">今：{f.current || "（空）"}{f.verdict === "wrong" && f.correct ? ` → 正しくは：${f.correct}` : ""}</p>
                {f.evidence && <p className="text-[11.5px] text-ink-soft">根拠（{SRC[f.source] || f.source}）：{f.evidence}</p>}
                {f.url && <a href={f.url} target="_blank" rel="noreferrer" className="block break-all text-[11.5px] text-moss-deep underline">{f.url}</a>}
              </div>
            ))}
          </div>
          {rep.claims.length > 0 && (
            <div className="mt-2 rounded-2xl bg-[#fff8ec] px-4 py-2.5 ring-1 ring-[#e6c98a]">
              <p className="text-[12.5px] font-bold">紹介文の、確かめられない話</p>
              {rep.claims.map((c) => <p key={c.text} className="mt-1 text-[12px]">「{c.text}」— {c.reason}</p>)}
            </div>
          )}
          {rep.label_text && <p className="mt-2 text-[11px] text-ink-soft">ラベルから読めた文字：{rep.label_text}</p>}
        </>
      )}

      <h2 className="mt-6 text-[14px] font-bold">売切・残数の記録</h2>
      {d.changes.length === 0 && <p className="mt-2 text-[13px] text-ink-soft">まだ記録がありません。</p>}
      <div className="mt-2 space-y-1.5">
        {d.changes.map((c) => (
          <p key={c.id} className="text-[12.5px]">
            <b>{at(c.at_ms)}</b>　{c.sourceLabel}{c.who ? `（${c.who}）` : ""}：
            {c.prev_archived !== c.next_archived ? (c.next_archived ? "削除" : "削除から戻す") : ""}
            {c.prev_status !== c.next_status ? `${ST[c.prev_status] || c.prev_status} → ${ST[c.next_status] || c.next_status}` : ""}
            {c.prev_stock !== c.next_stock ? `　${stockTxt(c.prev_stock)} → ${stockTxt(c.next_stock)}` : ""}
          </p>
        ))}
      </div>
    </main>
  );
}
