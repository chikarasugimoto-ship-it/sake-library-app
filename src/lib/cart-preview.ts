"use client";

// カートの先読みを KM へ（2026-12-10 オーナー指示「日本酒アプリからも日本酒注文してるのが事前にわかるようにしてほしい」）。
// カートが変わったら 0.3 秒待って /api/cart-preview へ送る（→ MO → KM の「うすい灰色の札」）。卓の QR から開いた端末だけ。
// 注文してカートが空になったら、空を送る（KM の札が消える）。送れなくても、お客様の画面には何も出さない。
import { useEffect, useRef } from "react";
import { useCart, currentTable, orderingUiEnabled } from "./cart";

const CID_KEY = "sksl.cid";
function cartId(): string {
  try {
    let v = localStorage.getItem(CID_KEY);
    if (!v || !/^[A-Za-z0-9_-]{8,40}$/.test(v)) {
      v = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
      localStorage.setItem(CID_KEY, v);
    }
    return v;
  } catch {
    return "";
  }
}

let lastSeq = 0;
export function useCartPreview() {
  const { lines } = useCart();
  const sig = JSON.stringify(lines.map((l) => [l.item.id, l.item.size, l.qty]));
  const sent = useRef<string | null>(null);
  useEffect(() => {
    if (!orderingUiEnabled() || !currentTable()) return;
    // 開いたばかりで空のカートは送らない（空→空を送らない）。中身が変わったときだけ
    if (sent.current === null && sig === "[]") { sent.current = sig; return; }
    if (sent.current === sig) return;
    const t = setTimeout(() => {
      const cid = cartId();
      if (!cid) return;
      lastSeq = Math.max(lastSeq + 1, Date.now());
      const sakes = lines.map((l) => ({ id: l.item.id, qty: l.qty, size: l.item.size }));
      sent.current = sig;
      fetch("/api/cart-preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cid, seq: lastSeq, sakes }), keepalive: true }).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [sig, lines]);
}
