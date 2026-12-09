"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

// 編集画面のいちばん上: そのお酒の「見張りからのお知らせ」（2026-12-09 オーナー「スタッフが編集とか、読んでわかりやすい状態にして、ストレス緩和」）。
// 何が違うかもしれないかを 1 行ずつ。直すのは確認画面のボタン（1 回押せば直る）。読めなければ何も出さない（編集はそのまま使える）
type F = { id: number; title: string; reason: string };

export function WatchNotice({ sakeId }: { sakeId: number }) {
  const [list, setList] = useState<F[] | null>(null);
  useEffect(() => {
    fetch(`/api/admin/watch?sakeId=${sakeId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setList(Array.isArray(j?.findings) ? j.findings : []))
      .catch(() => setList([]));
  }, [sakeId]);
  if (!list || list.length === 0) return null;
  return (
    <section className="mx-4 mt-4 rounded-2xl border border-[#e6c98a] bg-[#fffaf0] px-4 py-3" aria-label="見張りからのお知らせ">
      <p className="text-[14px] font-bold text-[#7a5200]">見張りからのお知らせ（{list.length}件）</p>
      {list.slice(0, 4).map((f) => (
        <div key={f.id} className="mt-2">
          <p className="text-[13.5px] font-bold">{f.title}</p>
          <p className="text-[12.5px] text-ink-soft">{f.reason}</p>
        </div>
      ))}
      <Link href={`/admin/watch/${sakeId}`} className="mt-3 block rounded-xl bg-moss py-3 text-center text-[14px] font-bold text-white">
        確認して直す（ボタン 1 回で直ります）
      </Link>
    </section>
  );
}
