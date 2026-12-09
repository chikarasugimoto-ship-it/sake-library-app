import { all, get, run } from "./db";
import { notifyConfigured, notifyOffice } from "./notify";
import { inLineHours, jstDayStart, watchLink } from "./watch-store";

// ============================================================================
// 見張りの LINE（2026-12-09 オーナー指示。2026-08-14「売切の即時通知はしない」の例外）
//
//  すぐ送るのは、見張りが「おかしい」と見たものだけ（勝手に売切かも・内容の間違い・瓶の量より多く出ているのに販売中）。
//  ふつうの売切は、いままでどおり送らない（夜の日報だけ）。
//  決まり:
//   ・宛先はオーナー個人（notifyOffice の owner。SAKE_NOTIFY_TARGET が group でも、見張りは owner に送る）
//   ・1 通は 4 行まで（何が起きたか・理由・開くリンク）。同じ操作で何本も出たら 1 通にまとめる
//   ・すぐ送るのは 10:00〜23:30。それ以外の時間の分は、翌朝 10:00 に 1 通にまとめる（held）
//   ・1 日 10 通まで。超えた分は 22:30 の日報に入れる（brief）
//   ・送れなかったら failed。在庫ボードに「LINEが送れていません」と出し、日報でもう一度送る
//  状態: sent（送れた＝1 日 10 通に数える）／held（朝にまとめる）／brief（日報に入れる）／failed（送れなかった）
//        merged（朝のまとめ 1 通に入った。数えない＝朝のまとめの行が 1 通と数える）／briefed（日報で送った。数えない）／done（もう済んだので送らない）
// ============================================================================

export const LINE_DAILY_MAX = 10;
const MAX_LINES = 4;

export type LineMsg = { key: string; head: string; reason?: string; sakeId?: number };

const clip4 = (lines: string[]) => lines.filter(Boolean).slice(0, MAX_LINES).join("\n");

/** 1 通の本文を作る（1 件なら「何が・理由・リンク」、何件もあれば 1 通にまとめる） */
export function composeLine(msgs: LineMsg[], groupHead?: string): string {
  if (msgs.length === 1) {
    const m = msgs[0];
    return clip4([m.head, m.reason || "", `確認する → ${watchLink(m.sakeId)}`]);
  }
  const head = groupHead || `⚠️ 日本酒の見張り：${msgs.length}件`;
  const names = msgs.map((m) => m.head.replace(/^⚠️\s*/, "")).slice(0, 3).join("／");
  return clip4([head, names.length > 120 ? names.slice(0, 118) + "…" : names, `確認する → ${watchLink()}`]);
}

/** きょう（日本時間）送れた数 */
async function sentToday(now: number): Promise<number> {
  try {
    const r = await get<{ n: number }>("SELECT COUNT(*) AS n FROM watch_line WHERE state = 'sent' AND sent_ms >= ?", [jstDayStart(now)]);
    return Number(r?.n ?? 0);
  } catch {
    return LINE_DAILY_MAX; // 数えられない＝送らない（日報に回す）
  }
}

async function send(text: string): Promise<boolean> {
  if (!notifyConfigured()) return false;
  // 見張りは、オーナー個人へ（グループには送らない）
  return notifyOffice(text, { target: "owner" });
}

/**
 * すぐ知らせる。時間外なら朝にまとめる・上限を超えたら日報へ・送れなければ failed。
 * key が同じ通知は 2 回作らない。返り値は、その通知の状態
 */
export async function lineNow(key: string, msgs: LineMsg[], groupHead?: string, now = Date.now()): Promise<string> {
  if (!msgs.length) return "none";
  const text = composeLine(msgs, groupHead);
  let state = "held";
  try {
    const fkeys = JSON.stringify(msgs.map((m) => m.key).filter((k) => k.includes(":")).slice(0, 50));
    const ins = await run("INSERT INTO watch_line (key, text, state, created_ms, fkeys) VALUES (?, ?, 'pending', ?, ?) ON CONFLICT(key) DO NOTHING", [key.slice(0, 200), text, now, fkeys]);
    if (ins.rowsAffected < 1) return "duplicate";
    if (!inLineHours(now)) state = "held";
    else if ((await sentToday(now)) >= LINE_DAILY_MAX) state = "brief";
    else state = (await send(text)) ? "sent" : "failed";
    await run("UPDATE watch_line SET state = ?, sent_ms = ?, tries = tries + 1 WHERE key = ?", [state, state === "sent" ? now : null, key.slice(0, 200)]);
  } catch {
    return "error";
  }
  return state;
}

/**
 * まだ送る意味があるか: その LINE の要確認が、1 つでもまだ開いているか（要確認の無い LINE＝まとめ・テストは、いつも送る）。
 * もう済んだ（だれかが押した・自動で閉じた）ものは、朝・日報で送り直さない（done にする）
 */
async function stillOpen<T extends { id: number; fkeys?: string }>(rows: T[]): Promise<T[]> {
  const out: T[] = [];
  for (const r of rows) {
    let keys: string[] = [];
    try { keys = JSON.parse(r.fkeys || "[]"); } catch { /* */ }
    if (!keys.length) { out.push(r); continue; }
    const open = await get<{ n: number }>(`SELECT COUNT(*) AS n FROM sake_watch WHERE status = 'open' AND key IN (${keys.map(() => "?").join(",")})`, keys).catch(() => ({ n: 1 }));
    if (Number(open?.n ?? 1) > 0) out.push(r);
    else await run("UPDATE watch_line SET state = 'done' WHERE id = ?", [r.id]).catch(() => {});
  }
  return out;
}

/** 朝 10:00: 夜のあいだにためた分（held）を 1 通にまとめて送る */
export async function flushMorning(now = Date.now()): Promise<{ count: number; state: string }> {
  // 夜中に「今すぐ見張りを回す」を押しても、夜中には送らない（10:00〜23:30 だけ）
  if (!inLineHours(now)) return { count: 0, state: "later" };
  try {
    const rows = await stillOpen(await all<{ id: number; text: string; fkeys: string }>("SELECT id, text, COALESCE(fkeys,'[]') AS fkeys FROM watch_line WHERE state = 'held' ORDER BY id LIMIT 50"));
    if (!rows.length) return { count: 0, state: "none" };
    if ((await sentToday(now)) >= LINE_DAILY_MAX) {
      await run(`UPDATE watch_line SET state = 'brief' WHERE id IN (${rows.map(() => "?").join(",")})`, rows.map((r) => r.id));
      return { count: rows.length, state: "brief" };
    }
    const heads = rows.map((r) => String(r.text).split("\n")[0].replace(/^⚠️\s*/, ""));
    const text = clip4([
      `⚠️ 夜のあいだの日本酒の見張り：${rows.length}件`,
      heads.slice(0, 2).join("／").slice(0, 120) + (heads.length > 2 ? ` ほか${heads.length - 2}件` : ""),
      `確認する → ${watchLink()}`,
    ]);
    const ok = await send(text);
    await run(`UPDATE watch_line SET state = ?, sent_ms = ?, tries = tries + 1 WHERE id IN (${rows.map(() => "?").join(",")})`, [ok ? "merged" : "failed", ok ? now : null, ...rows.map((r) => r.id)]);
    // 朝のまとめも 1 通と数える
    if (ok) await run("INSERT INTO watch_line (key, text, state, created_ms, sent_ms, tries) VALUES (?, ?, 'sent', ?, ?, 1) ON CONFLICT(key) DO NOTHING", [`morning:${jstDayStart(now)}`, text, now, now]);
    return { count: rows.length, state: ok ? "sent" : "failed" };
  } catch {
    return { count: 0, state: "error" };
  }
}

/** 日報に入れる分（上限を超えた・送れなかった）。日報が送れたら markBriefed で閉じる */
export async function lineForBrief(): Promise<{ ids: number[]; heads: string[] }> {
  try {
    const rows = await stillOpen(await all<{ id: number; text: string; fkeys: string }>("SELECT id, text, COALESCE(fkeys,'[]') AS fkeys FROM watch_line WHERE state IN ('brief','failed') ORDER BY id LIMIT 30"));
    return { ids: rows.map((r) => Number(r.id)), heads: rows.map((r) => String(r.text).split("\n")[0].replace(/^⚠️\s*/, "")) };
  } catch {
    return { ids: [], heads: [] };
  }
}
export async function markBriefed(ids: number[], now = Date.now()): Promise<void> {
  if (!ids.length) return;
  try {
    await run(`UPDATE watch_line SET state = 'briefed', sent_ms = ? WHERE id IN (${ids.map(() => "?").join(",")}) AND state IN ('brief','failed')`, [now, ...ids]);
  } catch {
    /* 黙る */
  }
}

/** 在庫ボードの「LINEが送れていません」（直近 2 日に送れなかった分があるか。設定が無いときも） */
export async function lineTrouble(now = Date.now()): Promise<{ failed: number; configured: boolean }> {
  const configured = notifyConfigured();
  try {
    const r = await get<{ n: number }>("SELECT COUNT(*) AS n FROM watch_line WHERE state = 'failed' AND created_ms >= ?", [now - 2 * 86_400_000]);
    return { failed: Number(r?.n ?? 0), configured };
  } catch {
    return { failed: 0, configured };
  }
}

/** 「テスト」と分かる LINE を 1 通（デプロイのあとの確かめ用。オーナーが画面のボタンで送る） */
export async function sendTestLine(who: string, now = Date.now()): Promise<boolean> {
  const text = clip4(["【テスト】日本酒の見張りのLINEです", `これは確かめのための1通です（押した人：${who || "不明"}）`, `見張りの画面 → ${watchLink()}`]);
  const ok = await send(text);
  try {
    await run("INSERT INTO watch_line (key, text, state, created_ms, sent_ms, tries) VALUES (?, ?, ?, ?, ?, 1)", [`test:${now}`, text, ok ? "sent" : "failed", now, ok ? now : null]);
  } catch { /* 黙る */ }
  return ok;
}
