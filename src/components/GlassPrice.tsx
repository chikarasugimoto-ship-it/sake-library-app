import { T } from "./T";

// 「グラス(90ml) ── 800」。値段は数字だけ（2026-12-09 オーナー指示「値段を気にしなくしたい」）。
// サイズ選び・カートは「¥」のまま（払う金額は、はっきり見せる）
export function GlassPrice({ price, volume, large = false, compact = false, className = "" }: { price: number; volume?: string | null; large?: boolean; compact?: boolean; className?: string }) {
  const v = volume || "90ml";
  return (
    <p className={`flex items-center whitespace-nowrap text-ink-soft ${large ? "gap-2.5 text-[13px]" : compact ? "gap-1 text-[10px]" : "gap-2 text-[11px]"} ${className}`}>
      <span className="min-w-0 truncate"><T ja={`グラス(${v})`} en={`glass (${v})`} /></span>
      <span aria-hidden className={`h-px shrink-0 bg-[rgba(160,125,60,0.5)] ${large ? "w-7" : compact ? "w-2.5" : "w-3 min-[400px]:w-5"}`} />
      <span className={`shrink-0 font-medium text-[#3d423e] ${large ? "text-[16px]" : "text-[13px]"}`} style={{ fontFamily: '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif' }}>
        {price.toLocaleString()}
      </span>
    </p>
  );
}
