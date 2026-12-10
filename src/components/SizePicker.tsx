"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useCart, addToCart, setQty, cartKey, type CartSake } from "@/lib/cart";
import { type SakeSize, priceFor, sizeLabel } from "@/lib/sizes";
import { T } from "@/components/T";
import { haptic } from "@/lib/haptics";

// サイズ選択シート（グラス90ml / 1合180ml / 熱燗1合）。
// ＋タップで毎回このシートを開く＝サイズの取り違え・誤注文を防ぐ。
// 熱燗は kanOk の銘柄だけに出す（1合徳利のみ・価格はグラス×2）。
// 一覧カードでは <Link> の中に置かれるため、シート内のタップは preventDefault/stopPropagation で
// 親リンクのページ遷移を止める（止めないと「＋を押したら詳細ページに飛ぶ」事故になる）。
export function SizePicker({
  sake,
  kanOk = false,
  open,
  onClose,
  onDone,
}: {
  sake: CartSake;
  kanOk?: boolean;
  open: boolean;
  onClose: () => void;
  // 「OK（カートへ）」を押したとき。引数はこの銘柄のカート内の杯数（サイズ横断）。
  // 省略時は onClose と同じ。詳細シートからは「追加できたら一覧へ戻る」に使う（2026-10-30）
  onDone?: (count: number) => void;
}) {
  const { lines } = useCart();
  // 数を選ばずに「OK」を押したときの案内（2026-12-10 オーナー指示「日本酒の注文個数設定しないと注文できないようにしてほしい」）
  const [needQty, setNeedQty] = useState(false);
  useEffect(() => { if (!open) setNeedQty(false); }, [open]);
  if (!open) return null;

  const sizes: SakeSize[] = kanOk ? ["glass", "go", "kan"] : ["glass", "go"];
  const qtyOf = (size: SakeSize) => lines.find((l) => l.key === cartKey(sake.id, size))?.qty ?? 0;
  const total = sizes.reduce((n, size) => n + qtyOf(size), 0);

  const stop = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const add = (e: React.MouseEvent, size: SakeSize) => {
    stop(e);
    haptic(14);
    setNeedQty(false);
    addToCart({ ...sake, size });
  };
  const dec = (e: React.MouseEvent, size: SakeSize) => {
    stop(e);
    haptic(8);
    setQty(cartKey(sake.id, size), qtyOf(size) - 1);
  };

  // 【重要】document.body へのポータル描画にする。
  // 一覧カード（<Link>内・transformを持つ祖先の中）でそのまま描画すると、CSSの仕様で
  // fixed が「画面」ではなく変形された祖先を基準にしてしまい、シートがカード内に
  // 押し込まれて縦に潰れる（2026-08-18 実機で発生）。ポータルなら常に画面最上位に出る。
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/40"
      onClick={(e) => {
        stop(e);
        onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-t-3xl bg-paper px-5 pb-[calc(env(safe-area-inset-bottom)_+_24px)] pt-5" onClick={stop}>
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-hairline" />
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 className="min-w-0 truncate text-[16px] font-bold">
            🍶 {sake.brand}
            {sake.grade ? <span className="ml-1 text-xs font-normal text-ink-soft">{sake.grade}</span> : null}
          </h2>
          <button
            onClick={(e) => {
              stop(e);
              onClose();
            }}
            className="shrink-0 text-sm text-ink-soft"
          >
            <T ja="閉じる" en="Close" />
          </button>
        </div>
        <p className="mb-2 text-[11.5px] text-ink-soft">
          <T ja="サイズをお選びください（1合はグラス2杯ぶん）" en="Choose a size (one gō = two glasses)" />
        </p>

        <div className="space-y-2">
          {sizes.map((size) => {
            const qty = qtyOf(size);
            const price = sake.price != null ? priceFor(sake.price, size) : null;
            return (
              <div key={size} className="flex items-center gap-3 rounded-xl bg-card px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold">
                    {size === "kan" ? "🔥 " : ""}
                    <T ja={sizeLabel(size, "ja")} en={sizeLabel(size, "en")} />
                  </p>
                  {size === "kan" && (
                    <p className="text-[10.5px] text-ink-soft">
                      <T ja="1合徳利でのご提供です" en="Served warm in a gō tokkuri" />
                    </p>
                  )}
                </div>
                <span className="shrink-0 text-sm font-bold">{price != null ? `¥${price.toLocaleString()}` : "¥—"}</span>
                {qty === 0 ? (
                  <button
                    onClick={(e) => add(e, size)}
                    aria-label={`${sake.brand}（${sizeLabel(size, "ja")}）を注文に追加`}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-moss text-lg leading-none text-white active:scale-90"
                  >
                    ＋
                  </button>
                ) : (
                  <div className="flex shrink-0 items-center rounded-full bg-moss px-1 text-white">
                    <button onClick={(e) => dec(e, size)} aria-label="1つ減らす" className="flex h-9 w-8 items-center justify-center text-lg leading-none active:scale-90">
                      −
                    </button>
                    <span className="min-w-[1.1ch] px-0.5 text-center text-sm font-bold tabular-nums">{qty}</span>
                    <button onClick={(e) => add(e, size)} aria-label="1つ増やす" className="flex h-9 w-8 items-center justify-center text-lg leading-none active:scale-90">
                      ＋
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* 数が 0 のあいだは進めない（2026-12-10 オーナー指示）。押したら、＋を押すよう案内する（押せないボタンは、なぜ押せないかが分からないため） */}
        {needQty && total === 0 && (
          <p role="alert" data-need-qty className="mt-3 rounded-lg bg-[#fbeceb] px-3 py-2 text-center text-[12.5px] font-bold text-[#b3261e]">
            <T ja="サイズの「＋」を押して、数をお選びください" en="Tap ＋ to choose how many" />
          </p>
        )}
        <button
          onClick={(e) => {
            stop(e);
            if (total === 0) {
              haptic(30);
              setNeedQty(true);
              return;
            }
            if (onDone) onDone(total);
            else onClose();
          }}
          aria-disabled={total === 0}
          data-sizepicker-ok
          className={`mt-4 w-full rounded-full py-3.5 text-[14px] font-bold active:scale-[0.99] ${total === 0 ? "bg-hairline text-ink-soft" : "bg-moss-deep text-white"}`}
        >
          {total === 0 ? <T ja="数を選んでください" en="Choose how many" /> : <T ja={`OK（カートへ・${total}点）`} en={`Done (${total})`} />}
        </button>
      </div>
    </div>,
    document.body
  );
}
