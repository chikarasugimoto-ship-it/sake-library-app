import { all, get } from "./db";
import { collectCupStats, cupsSinceMany } from "./cups";
import { bottleCups, isFreshSensitive } from "./types";
import { SOURCE_LABEL, type ChangeRecord } from "./sake-log";
import {
  addFinding, autoResolve, markWatchRan, inBusinessHours, dbTs, sakeName, jstHm, URGENT_KINDS, openFindings, jstDayStart, CONTENT_KINDS, getSetting, setSetting,
  type Finding, type FindingKind, type NewFinding,
} from "./watch-store";
import { lineNow, flushMorning, lineForBrief, type LineMsg } from "./watch-line";
import { maybeRunCheck, hasBeenChecked, runQueuedChecks } from "./sake-check";

// ============================================================================
// 日本酒の見張り（2026-12-09 オーナー指示）。大事な順に ①内容が正しいか ②勝手に売り切れになっていないか ③出なさすぎ・速すぎ。
//
//  ⚠ 見張りは、内容も売り切れも、自分で変えない。見つけて、根拠を出して、人が 1 回押したら直る形にする（直すのは /admin/watch の画面）。
//  ⚠ 見張りが失敗しても、注文と売切の操作は止めない。ここの入口（after… / runDaily）は、どれも例外を外に出さない。
//    呼ぶ側は、返事を返したあと（next/server の after）で呼ぶ。
//
//  入口:
//   afterSakeChanges(記録)   … 売切・残数・削除が変わったあと（lib/sake-log.ts の記録）→ ②（＋1.8L が 3 日以内に終わった＝③）
//   afterOrder(品, どこから) … 注文のあと → ③ 1 回 10 杯以上・瓶の量より多く出ているのに販売中
//   afterContentChange(id)   … 新しく登録・内容や写真を変えた → ① AI を使わないチェック＋AI のチェック（見張りの設定しだい）
//   runDaily()               … 毎朝 10:00（/api/cron/watch）→ ① AI を使わない毎日のチェック・③ 出ていない・早く出したい生酒・朝の LINE のまとめ・AI の残り
//
//  杯数は、MO と酒コレの注文だけ（ハンディには日本酒が無い。レジ・ウェイターで直接打った日本酒は数えられない）。画面にもそう書く。
// ============================================================================

const DAY = 86_400_000;
const MIN = 60_000;

type S = {
  id: number; brand: string; sub_name: string; brewery: string; prefecture: string; grade: string; description: string;
  taste_tags: string; status: string; stock_count: number | null; archived: number; bottle_size: string; delivered_at: string;
  bottle_started_ms: number | null; opened_at: string; created_at: string; smaregi_product_id: string;
};
const COLS = `id, brand, COALESCE(sub_name,'') AS sub_name, COALESCE(brewery,'') AS brewery, COALESCE(prefecture,'') AS prefecture,
  COALESCE(grade,'') AS grade, COALESCE(description,'') AS description, COALESCE(taste_tags,'[]') AS taste_tags, status, stock_count,
  COALESCE(archived,0) AS archived, COALESCE(bottle_size,'1.8L') AS bottle_size, COALESCE(delivered_at,'') AS delivered_at,
  bottle_started_ms, COALESCE(opened_at,'') AS opened_at, COALESCE(created_at,'') AS created_at, COALESCE(smaregi_product_id,'') AS smaregi_product_id`;

async function loadSake(id: number): Promise<S | null> {
  try { return await get<S>(`SELECT ${COLS} FROM sakes WHERE id = ?`, [id]); } catch { return null; }
}
async function loadLive(): Promise<S[]> {
  try { return await all<S>(`SELECT ${COLS} FROM sakes WHERE COALESCE(archived,0) = 0 ORDER BY sort_order, id`); } catch { return []; }
}

/** この瓶の始まり（ミリ秒）。瓶の始まりが無い前のお酒は、納品日から */
export const bottleStartOf = (s: { bottle_started_ms: number | null; delivered_at: string; created_at?: string }) =>
  s.bottle_started_ms != null ? Number(s.bottle_started_ms) : dbTs(s.delivered_at) ?? dbTs(s.created_at || "");

const tags = (s: S): string[] => { try { const t = JSON.parse(s.taste_tags || "[]"); return Array.isArray(t) ? t.map(String) : []; } catch { return []; } };

/** 新しく足した見張りのうち、すぐ LINE するものを、1 通（何件もあれば 1 通にまとめて）送る */
async function notifyNew(found: (Finding | null)[], key: string, groupHead?: string): Promise<void> {
  const urgent = found.filter((f): f is Finding => !!f && URGENT_KINDS.has(f.kind));
  if (!urgent.length) return;
  // 内容の間違いを先に
  urgent.sort((a, b) => (a.kind === "content" ? -1 : 0) - (b.kind === "content" ? -1 : 0));
  const msgs: LineMsg[] = urgent.map((f) => ({ key: f.key, head: `⚠️ ${f.title}`, reason: f.reason, sakeId: f.sakeId || undefined }));
  await lineNow(key, msgs, groupHead);
}

// ============================================================================
// ② 売切の見張り（＋③ 1.8L が 3 日以内に終わった）
// ============================================================================

export async function afterSakeChange(rec: ChangeRecord | null): Promise<void> {
  await afterSakeChanges(rec ? [rec] : []);
}

/** 1 回の操作（1 つのリクエスト）で変わった分をまとめて調べ、すぐ知らせるものは 1 通にまとめる */
export async function afterSakeChanges(recs: (ChangeRecord | null)[]): Promise<void> {
  try {
    const list = recs.filter((r): r is ChangeRecord => !!r);
    if (!list.length) return;
    const aiQueue: number[] = [];
    const found = await changeFindings(list, aiQueue);
    const n = found.filter((f) => !!f && URGENT_KINDS.has(f.kind)).length; // LINE に入る分だけ数える
    await notifyNew(found, `chg:${list.map((r) => r.id).join(",")}`.slice(0, 190), n > 1 ? `⚠️ 売切の見張り：${n}件` : undefined);
    await markWatchRan();
    await runAiQueue(aiQueue);
  } catch {
    /* 見張りの失敗で、操作は止めない */
  }
}

/** aiQueue: 内容の AI チェックをするお酒（LINE を送ってから調べる。AI を待って LINE が遅れないように） */
async function changeFindings(list: ChangeRecord[], aiQueue: number[] = []): Promise<(Finding | null)[]> {
    const found: (Finding | null)[] = [];
    // 1 本ずつ try（1 本の失敗で、同じ操作のほかのお酒の知らせを止めない）
    for (const rec of list) try {
      const s = await loadSake(rec.sakeId);
      if (!s) continue;
      const name = sakeName(s);
      const via = SOURCE_LABEL[rec.source] || rec.source;
      const became = rec.prev.status !== "soldout" && rec.next.status === "soldout";
      const back = rec.prev.status === "soldout" && rec.next.status !== "soldout" && !rec.next.archived;

      if (became) {
        const bc = bottleCups(s.bottle_size);
        const start = bottleStartOf(s);
        const cups = (await cupsSinceMany(new Map([[s.id, start]]))).get(s.id) ?? 0;
        const why: string[] = [];
        if (rec.source === "order" && rec.next.stock === 0) why.push("注文で残数が0になり、自動で売切");
        if (rec.source === "km_photo") why.push("KMの写真AIが自動で売切");
        if (!inBusinessHours(rec.atMs)) why.push(`営業時間外（${jstHm(rec.atMs)}）に売切`);
        const burst = await soldoutsAround(rec.atMs);
        if (burst.length >= 3) why.push(`5分以内に${burst.length}本まとめて売切`);
        const low = cups < bc * 0.8;
        if (low || why.length) {
          const reason = low
            ? `${bc}杯分のうち、出たのは${cups}杯です（${why.length ? why.join("・") : via}）`
            : `${why.join("・")}（${bc}杯分のうち${cups}杯）`;
          found.push(await addFinding({
            key: `soldout:${s.id}:${rec.id}`, sakeId: s.id, kind: "soldout", atMs: rec.atMs,
            title: `売切になりました：${name}`, reason,
            detail: { changeId: rec.id, cups, bottleCups: bc, source: rec.source, via, who: rec.who, why, low, at: rec.atMs, prevStock: rec.prev.stock, nextStock: rec.next.stock },
          }));
        }
        // 5 分以内にまとめて売切: まだ聞いていない、ほかのお酒にも聞く
        if (burst.length >= 3) {
          for (const b of burst) {
            if (b.sakeId === s.id) continue;
            const o = await loadSake(b.sakeId);
            if (!o || o.status !== "soldout") continue;
            found.push(await addFinding({
              key: `soldout:${o.id}:${b.changeId}`, sakeId: o.id, kind: "soldout", atMs: b.atMs,
              title: `売切になりました：${sakeName(o)}`, reason: `5分以内に${burst.length}本まとめて売切（${SOURCE_LABEL[b.source as keyof typeof SOURCE_LABEL] || b.source}）`,
              detail: { changeId: b.changeId, source: b.source, why: ["burst"], at: b.atMs },
            }));
          }
        }
        // ③ 速すぎる: 1.8L が 3 日以内に終わった（日報）
        if (!/7[25]0/.test(s.bottle_size) && start != null && rec.atMs - start <= 3 * DAY && rec.atMs >= start) {
          const d = Math.max(0, Math.round((rec.atMs - start) / DAY * 10) / 10);
          found.push(await addFinding({
            key: `fast:${s.id}:${rec.id}`, sakeId: s.id, kind: "too_fast", atMs: rec.atMs,
            title: `速く出ています：${name}`, reason: `1.8Lが${d}日で終わりました（次は多めに）`, detail: { days: d, cups },
          }));
        }
        // 売切になった＝「押し忘れかも」「出ていない」「早く出したい」は、もう要らない
        await autoResolve({ sakeId: s.id, kind: "over_bottle" });
        await autoResolve({ sakeId: s.id, kind: "no_sales" });
        await autoResolve({ sakeId: s.id, kind: "fresh_old" });
      }

      // 残数を管理していなかったお酒に、急に残数が入った（前の「勝手に売切」の事故の原因）
      if (rec.prev.stock == null && rec.next.stock != null && rec.source !== "order") {
        found.push(await addFinding({
          key: `stocknew:${s.id}:${rec.id}`, sakeId: s.id, kind: "stock_new", atMs: rec.atMs,
          title: `残数が急に入りました：${name}`,
          reason: `残数を管理していなかったのに「残${rec.next.stock}」が入りました（${via}）。0になると自動で売切になります`,
          detail: { changeId: rec.id, stock: rec.next.stock, source: rec.source, who: rec.who },
        }));
      }

      if (back) {
        // 売切になって 30 分以内に戻された（まちがえて売切にした・まちがえて戻した、のどちらか）
        if (rec.source !== "km_undo" && rec.source !== "watch_restore") {
          const last = await lastSoldoutBefore(s.id, rec.atMs);
          if (last && rec.atMs - last.atMs <= 30 * MIN) {
            const m = Math.max(1, Math.round((rec.atMs - last.atMs) / MIN));
            found.push(await addFinding({
              key: `quick:${s.id}:${rec.id}`, sakeId: s.id, kind: "quick_restore", atMs: rec.atMs,
              title: `売切からすぐ戻されました：${name}`,
              reason: `売切にしてから${m}分で、販売中に戻されました（${via}）`,
              detail: { changeId: rec.id, soldChangeId: last.changeId, minutes: m, source: rec.source, soldSource: last.source },
            }));
          }
        }
        // 販売中に戻った＝「売切でいいですか？」には、もう答えが出ている
        await autoResolve({ sakeId: s.id, kind: "soldout" });
        // まちがえた売切を戻した（同じ瓶）＝瓶は終わっていない → 「速く出ています」も取り消す
        if (rec.source === "km_undo" || rec.source === "watch_restore") await autoResolve({ sakeId: s.id, kind: "too_fast" });
        // まだ内容を調べていないお酒が、売切から戻った → 内容のチェック（AI。見張りの設定しだい）
        if (!(await hasBeenChecked(s.id))) aiQueue.push(s.id);
      }
    } catch {
      /* 1 本の失敗で、ほかのお酒の分は止めない */
    }
    return found;
}

/** LINE を送ったあとで、内容の AI チェック（見張りの設定が「自動」のときだけ。maybeRunCheck が見る） */
async function runAiQueue(ids: number[]): Promise<void> {
  for (const id of ids) {
    try { await maybeRunCheck(id, "restock"); } catch { /* */ }
  }
}

/** この時刻までの 5 分に、売切になったお酒（同じお酒は 1 回。前だけを見る＝0 分・4.9 分・9.8 分を「5 分以内に 3 本」にしない） */
async function soldoutsAround(atMs: number): Promise<{ sakeId: number; changeId: number; atMs: number; source: string }[]> {
  try {
    const rows = await all<{ id: number; sake_id: number; at_ms: number; source: string }>(
      `SELECT id, sake_id, at_ms, source FROM sake_changes WHERE at_ms BETWEEN ? AND ? AND next_status = 'soldout' AND prev_status != 'soldout' ORDER BY at_ms`,
      [atMs - 5 * MIN, atMs]
    );
    const seen = new Map<number, { sakeId: number; changeId: number; atMs: number; source: string }>();
    for (const r of rows) if (!seen.has(Number(r.sake_id))) seen.set(Number(r.sake_id), { sakeId: Number(r.sake_id), changeId: Number(r.id), atMs: Number(r.at_ms), source: String(r.source) });
    return [...seen.values()];
  } catch {
    return [];
  }
}

async function lastSoldoutBefore(sakeId: number, atMs: number): Promise<{ changeId: number; atMs: number; source: string } | null> {
  try {
    const r = await get<{ id: number; at_ms: number; source: string }>(
      "SELECT id, at_ms, source FROM sake_changes WHERE sake_id = ? AND at_ms <= ? AND next_status = 'soldout' AND prev_status != 'soldout' ORDER BY at_ms DESC LIMIT 1",
      [sakeId, atMs]
    );
    return r ? { changeId: Number(r.id), atMs: Number(r.at_ms), source: String(r.source) } : null;
  } catch {
    return null;
  }
}

// ============================================================================
// ③ 注文のあと: 1 回 10 杯以上（日報）・瓶の量より多く出ているのに販売中（すぐ LINE）
// ============================================================================

type OrderVia = { from: "mo" | "app"; table?: string; orderRef?: string };
export async function afterOrder(items: { sakeId: number; cups: number }[], via: OrderVia): Promise<void> {
  await afterOrderAll([], items, via);
}

/** 注文 1 回ぶん: 残数・売切の変化（記録）と、注文そのもの（10 杯以上・瓶の量より多い）を、まとめて 1 通に */
export async function afterOrderAll(recs: (ChangeRecord | null)[], items: { sakeId: number; cups: number }[], via: OrderVia): Promise<void> {
  try {
    const list = recs.filter((r): r is ChangeRecord => !!r);
    let found: (Finding | null)[] = [];
    const aiQueue: number[] = []; // お客様の注文からは AI を呼ばない（ここに入っても使わない）
    try { if (list.length) found = await changeFindings(list, aiQueue); } catch { /* 片方の失敗で、もう片方は止めない */ }
    try { if (items.length) found = found.concat(await orderFindings(items, via)); } catch { /* */ }
    if (!list.length && !items.length) return;
    const n = found.filter((f) => !!f && URGENT_KINDS.has(f.kind)).length;
    await notifyNew(found, `ord:${via.from}:${via.orderRef || list.map((r) => r.id).join(",") || Date.now()}`.slice(0, 190), n > 1 ? `⚠️ 日本酒の見張り（注文のあと）：${n}件` : undefined);
    await markWatchRan();
  } catch {
    /* 見張りの失敗で、注文は止めない */
  }
}

async function orderFindings(items: { sakeId: number; cups: number }[], via: OrderVia): Promise<(Finding | null)[]> {
    const found: (Finding | null)[] = [];
    const per = new Map<number, number>();
    for (const it of items) per.set(it.sakeId, (per.get(it.sakeId) ?? 0) + it.cups);
    const sakes = new Map<number, S>();
    for (const id of per.keys()) { const s = await loadSake(id); if (s) sakes.set(id, s); }
    for (const [id, cups] of per) {
      const s = sakes.get(id);
      if (!s || cups < 10) continue;
      found.push(await addFinding({
        key: `big:${id}:${via.from}:${via.orderRef || Date.now()}`, sakeId: id, kind: "big_order",
        title: `1回で${cups}杯の注文：${sakeName(s)}`, reason: `${via.table ? via.table + "卓・" : ""}${via.from === "mo" ? "MO" : "酒コレ"}の1回の注文で${cups}杯（打ちまちがいでないか）`,
        detail: { cups, table: via.table || "", ref: via.orderRef || "" },
      }));
    }
    // 瓶の始まりが記録されていないお酒（見張りを入れる前からの瓶）は、数えない。
    // 納品日から数えると、売切→販売中に戻した前の瓶まで足してしまい、「押し忘れかも」がまちがって出る（次の瓶から数える）
    const live = [...sakes.values()].filter((s) => s.status !== "soldout" && !Number(s.archived) && s.bottle_started_ms != null);
    const starts = new Map<number, number | null>(live.map((s) => [s.id, bottleStartOf(s)]));
    const counts = await cupsSinceMany(starts);
    for (const s of live) {
      const bc = bottleCups(s.bottle_size);
      const cups = counts.get(s.id) ?? 0;
      if (cups <= bc) continue;
      found.push(await addFinding({
        key: `over:${s.id}:${starts.get(s.id) ?? 0}`, sakeId: s.id, kind: "over_bottle",
        title: `売切の押し忘れかもしれません：${sakeName(s)}`,
        reason: `${bc}杯分の瓶で、もう${cups}杯出ています（販売中のまま）`,
        detail: { cups, bottleCups: bc, bottleStart: starts.get(s.id) ?? null },
      }));
    }
    return found;
}

// ============================================================================
// ① 内容: AI を使わない毎日のチェック
// ============================================================================

export const PREFECTURES = [
  "北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県",
  "新潟県", "富山県", "石川県", "福井県", "山梨県", "長野県", "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府", "兵庫県",
  "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県", "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県",
  "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県",
];
const PREF_SET = new Set(PREFECTURES);
const prefStem = (p: string) => (p === "北海道" ? "北海道" : p.replace(/[都府県]$/, ""));
/** 県名の書き方を直す案（「神奈川」→「神奈川県」・「栃木県さくら市」→「栃木県」）。直せなければ null */
export function normalizePref(v: string): string | null {
  const t = String(v || "").normalize("NFKC").replace(/\s+/g, "");
  if (!t) return null;
  if (PREF_SET.has(t)) return t;
  // 長い名前から（「京都」が「東京都」に当たらないよう、頭から合わせる）
  for (const p of [...PREFECTURES].sort((a, b) => b.length - a.length)) {
    if (t.startsWith(p) || t.startsWith(prefStem(p))) return p;
  }
  return null;
}

/** 特定名称の正しい書き方（登録の AI の選択肢と同じ。2026-12-09 に 大吟醸・吟醸・特別本醸造・表示なし を足した） */
export const GRADES = ["純米大吟醸", "純米吟醸", "特別純米", "純米", "大吟醸", "吟醸", "特別本醸造", "本醸造", "普通酒", "表示なし"];
// 特定名称の欄に入っていたらおかしい言葉（米の名前・生酒など）
const RICE = ["山田錦", "雄町", "五百万石", "美山錦", "愛山", "八反錦", "八反", "亀の尾", "亀ノ尾", "ササニシキ", "ひとごこち", "出羽燦々", "出羽の里", "吟風", "彗星", "華吹雪", "秋田酒こまち", "吟吹雪", "神力", "愛国", "強力", "朝日", "白鶴錦", "千本錦", "山恵錦", "百万石乃白", "越淡麗", "結の香", "蔵の華", "夢の香", "ひだほまれ", "改良信交", "日本晴", "玉栄", "渡船", "穀良都", "山酒4号", "きたしずく", "コシヒカリ", "ゆきの精", "酒こまち"];
const NOT_GRADE = /(生酒|生詰|生貯|生原酒|本生|^生|無濾過|原酒|しぼりたて|搾りたて|おりがらみ|にごり|ひやおろし|生酛|山廃|速醸|火入れ|[0-9０-９]+%|精米)/;
/** 特定名称の欄から、正しい特定名称だけを取り出す（無ければ ""）。長いものから当てる（「純米大吟醸」を「純米」にしない） */
export function gradeIn(v: string): string {
  const t = String(v || "").normalize("NFKC").replace(/\s+/g, "");
  for (const g of [...GRADES].sort((a, b) => b.length - a.length)) if (t.includes(g)) return g;
  return "";
}
const TYPOS: [RegExp, string, string][] = [
  [/譲造/g, "醸造", "譲造 → 醸造"],
  [/銘譲/g, "銘醸", "銘譲 → 銘醸"],
  [/酒蔵造/g, "酒造", "酒蔵造 → 酒造"],
  [/濁造/g, "醸造", "濁造 → 醸造"],
];
const normKey = (s: string) => String(s || "").normalize("NFKC").replace(/[【\[(「『〔<《][^】\])」』〕>》]*[】\])」』〕>》]/g, "").replace(/[\s・　]/g, "").toLowerCase();
const normBrewery = (s: string) => normKey(s).replace(/(株式会社|\(株\)|有限会社|合資会社|合名会社)/g, "");

/** 「今のままで合っている」を押したか（値が同じあいだは聞かない） */
async function acked(sakeId: number, field: string, value: string): Promise<boolean> {
  try {
    const r = await get<{ value: string }>("SELECT value FROM sake_acks WHERE sake_id = ? AND field = ?", [sakeId, field]);
    return !!r && String(r.value) === value;
  } catch {
    return false;
  }
}

type RuleHit = NewFinding;
/** AI を使わないチェック（全部の在庫のお酒。いま当てはまるものだけを返す） */
export async function ruleHits(list?: S[]): Promise<RuleHit[]> {
  const sakes = list ?? (await loadLive());
  const hits: RuleHit[] = [];
  for (const s of sakes) {
    const name = sakeName(s);
    // 県名の書き方
    const pref = String(s.prefecture || "").trim();
    if (pref && !PREF_SET.has(pref)) {
      const fix = normalizePref(pref);
      if (!(await acked(s.id, "prefecture", pref))) hits.push({
        key: `pref:${s.id}:${pref}`, sakeId: s.id, kind: "pref", title: `県名の書き方：${name}`,
        reason: fix ? `今：${pref} → 正しくは：${fix}（47都道府県の名前）` : `今：${pref}（47都道府県の名前ではありません）`,
        detail: { field: "prefecture", current: pref, proposed: fix || "", source: "rule" },
      });
    }
    // 空欄
    for (const [field, label] of [["brewery", "蔵元"], ["prefecture", "都道府県"]] as const) {
      if (String(s[field] || "").trim()) continue;
      if (await acked(s.id, field, "")) continue;
      hits.push({
        key: `empty:${s.id}:${field}`, sakeId: s.id, kind: "empty", title: `${label}が空です：${name}`,
        reason: `${label}が入っていません（要確認）`, detail: { field, current: "", proposed: "", source: "rule" },
      });
    }
    // 誤字
    for (const field of ["brewery", "brand", "sub_name"] as const) {
      const v = String(s[field] || "");
      for (const [re, to, label] of TYPOS) {
        if (!re.test(v)) continue;
        re.lastIndex = 0;
        const fixed = v.replace(re, to);
        re.lastIndex = 0;
        if (await acked(s.id, field, v)) continue;
        hits.push({
          key: `typo:${s.id}:${field}:${v}`, sakeId: s.id, kind: "typo", title: `誤字かもしれません：${name}`,
          reason: `今：${v} → 正しくは：${fixed}（${label}）`, detail: { field, current: v, proposed: fixed, source: "rule" },
        });
      }
    }
    // 特定名称の欄に、米の名前・生酒など
    const g = String(s.grade || "").trim();
    if (g && !GRADES.includes(g)) {
      const rice = RICE.find((r) => g.includes(r));
      const other = g.match(NOT_GRADE)?.[0];
      if ((rice || other) && !(await acked(s.id, "grade", g))) {
        const fix = gradeIn(g);
        hits.push({
          key: `grade:${s.id}:${g}`, sakeId: s.id, kind: "grade_mixed", title: `特定名称の欄：${name}`,
          reason: `今：${g} → ${fix ? `正しくは：${fix}` : "特定名称が分かりません"}（「${rice || other}」は特定名称ではありません）`,
          detail: { field: "grade", current: g, proposed: fix, source: "rule", word: rice || other },
        });
      }
    }
  }
  // 同じ蔵元なのに県が違う（多いほうを正しい案にする。同じ数なら案を出さない）
  const byBrew = new Map<string, S[]>();
  for (const s of sakes) { const k = normBrewery(s.brewery); if (k) byBrew.set(k, [...(byBrew.get(k) ?? []), s]); }
  for (const group of byBrew.values()) {
    const prefs = new Map<string, number>();
    for (const s of group) { const p = normalizePref(s.prefecture) || String(s.prefecture || "").trim(); if (p) prefs.set(p, (prefs.get(p) ?? 0) + 1); }
    if (prefs.size < 2) continue;
    const sorted = [...prefs].sort((a, b) => b[1] - a[1]);
    const major = sorted[0][1] > sorted[1][1] ? sorted[0][0] : "";
    for (const s of group) {
      const p = normalizePref(s.prefecture) || String(s.prefecture || "").trim();
      if (!p || p === major) continue;
      if (await acked(s.id, "brewery_pref", `${s.brewery}|${s.prefecture}`)) continue;
      const others = group.filter((o) => o.id !== s.id && (normalizePref(o.prefecture) || o.prefecture) !== p).map((o) => `${sakeName(o)}（${o.prefecture}）`).slice(0, 2).join("・");
      hits.push({
        key: `brewpref:${s.id}:${s.brewery}:${s.prefecture}`, sakeId: s.id, kind: "brewery_pref", title: `蔵元と県が合いません：${sakeName(s)}`,
        reason: `同じ蔵元「${s.brewery}」の${others}と県が違います${major ? `（多いのは${major}）` : ""}`,
        detail: { field: "prefecture", current: s.prefecture, proposed: major, source: "rule", others },
      });
    }
  }
  // 同じ酒が 2 つ販売中（売切は数えない）
  const byName = new Map<string, S[]>();
  for (const s of sakes) { if (s.status === "soldout") continue; const k = normKey(s.brand) + "|" + normKey(s.sub_name); byName.set(k, [...(byName.get(k) ?? []), s]); }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const ids = group.map((s) => s.id).sort((a, b) => a - b);
    const idsKey = ids.join(",");
    if (await acked(ids[0], "dup", idsKey)) continue;
    hits.push({
      key: `dup:${idsKey}`, sakeId: ids[ids.length - 1], kind: "dup", title: `同じ酒が${group.length}つ販売中：${sakeName(group[0])}`,
      reason: `在庫ボードに同じ名前のお酒が${group.length}つあります（片方を売切にするか、別のお酒ならそのまま）`,
      detail: { ids, source: "rule" },
    });
  }
  return hits;
}

const RULE_KINDS: FindingKind[] = ["pref", "empty", "typo", "grade_mixed", "brewery_pref", "dup"];

/** AI を使わないチェックを回す: 新しく当てはまったものを足し、もう当てはまらないものを閉じる。新しく足したものを返す */
export async function runRules(): Promise<Finding[]> {
  try {
    const hits = await ruleHits();
    const added: Finding[] = [];
    for (const h of hits) { const f = await addFinding(h); if (f) added.push(f); }
    const keys = new Set(hits.map((h) => h.key));
    for (const k of RULE_KINDS) await autoResolve({ kind: k, exceptKeys: [...keys].filter((x) => x.startsWith(k === "grade_mixed" ? "grade:" : k === "brewery_pref" ? "brewpref:" : `${k}:`)).concat("__none__") });
    return added;
  } catch {
    return [];
  }
}

/**
 * ルールを回して、新しく見つけたものを知らせる。はじめて回したとき（デプロイのあとの最初）は、1 本ずつ送らず 1 通にまとめる
 * （オーナー指示「最初の全部チェックの結果は1本ずつ送らず、1通にまとめる」）。focus = そのお酒だけ知らせる（編集のあと）
 */
async function runRulesAndNotify(key: string, focus?: number): Promise<Finding[]> {
  const first = !(await getSetting("watch_rules_seeded"));
  const added = await runRules();
  if (first) {
    await setSetting("watch_rules_seeded", String(Date.now()));
    const n = added.filter((f) => URGENT_KINDS.has(f.kind)).length;
    if (n) {
      const kinds = new Map<string, number>();
      const LABEL: Partial<Record<FindingKind, string>> = { pref: "県名の書き方", empty: "空欄", typo: "誤字", grade_mixed: "特定名称の欄", brewery_pref: "蔵元と県", dup: "同じ酒が2つ" };
      for (const f of added) if (LABEL[f.kind]) kinds.set(LABEL[f.kind]!, (kinds.get(LABEL[f.kind]!) ?? 0) + 1);
      await lineNow(`rules-first:${Date.now()}`, [{ key: "rules-first", head: `📋 日本酒の内容の見直し（はじめての全部チェック）：${n}件`, reason: [...kinds].map(([k, c]) => `${k}${c}`).join("・") }]);
    }
    return added;
  }
  const notify = focus ? added.filter((f) => f.sakeId === focus || f.kind === "dup" || f.kind === "brewery_pref") : added;
  const urgent = notify.filter((f) => URGENT_KINDS.has(f.kind)).length;
  await notifyNew(notify, key, urgent > 1 ? `⚠️ 日本酒の内容の見直し：${urgent}件` : undefined);
  return added;
}

// ============================================================================
// ① 内容が変わった（新しく登録・内容や写真を変えた）
// ============================================================================

export async function afterContentChange(sakeId: number, cause: "create" | "edit" | "photo"): Promise<void> {
  try {
    await runRulesAndNotify(`content:${sakeId}:${Date.now()}`, sakeId);
    await maybeRunCheck(sakeId, cause);
    await markWatchRan();
  } catch {
    /* 見張りの失敗で、保存は止めない */
  }
}

// ============================================================================
// 毎朝 10:00（/api/cron/watch）
// ============================================================================

export type DailyResult = { rules: number; noSales: number; freshOld: number; morning: { count: number; state: string }; checks: number };

export async function runDaily(now = Date.now(), opts: { aiBudgetMs?: number } = {}): Promise<DailyResult> {
  const res: DailyResult = { rules: 0, noSales: 0, freshOld: 0, morning: { count: 0, state: "none" }, checks: 0 };
  try {
    // 夜のあいだにためた LINE を、先に 1 通にまとめて送る
    res.morning = await flushMorning(now);
    // ① AI を使わないチェック（新しく見つけたものは 1 通にまとめて）
    const added = await runRulesAndNotify(`daily:${Math.floor(now / DAY)}:${now}`);
    res.rules = added.length;
    // ③ 出ていない・早く出したい生酒（日報）
    const sakes = await loadLive();
    const stats = await collectCupStats();
    for (const s of sakes) {
      if (s.status === "soldout") continue;
      const start = bottleStartOf(s);
      const d14 = (stats.get(s.id)?.d7 ?? 0) + (stats.get(s.id)?.prev7 ?? 0);
      if (start != null && now - start >= 7 * DAY && d14 === 0) {
        const f = await addFinding({
          key: `nosales:${s.id}:${start}`, sakeId: s.id, kind: "no_sales", title: `出ていません：${sakeName(s)}`,
          reason: "販売中なのに、14日間1杯も出ていません（MOと酒コレの注文だけ）", detail: { since: start },
        });
        if (f) res.noSales++;
      } else if (d14 > 0) {
        await autoResolve({ sakeId: s.id, kind: "no_sales" });
      }
      const opened = dbTs(s.opened_at);
      if (opened != null && now - opened >= 7 * DAY && isFreshSensitive({ grade: s.grade, subName: s.sub_name, brand: s.brand, tasteTags: tags(s) })) {
        const days = Math.floor((now - opened) / DAY);
        const f = await addFinding({
          key: `fresh:${s.id}:${s.opened_at}`, sakeId: s.id, kind: "fresh_old", title: `早く出したい生酒：${sakeName(s)}`,
          reason: `生酒で、開けてから${days}日たっています（早めにおすすめ）`, detail: { days, openedAt: s.opened_at },
        });
        if (f) res.freshOld++;
      }
    }
    // AI の残り（見張りの設定が「全部」のときだけ。1 日 20 本まで・時間の中で）
    res.checks = await runQueuedChecks(opts.aiBudgetMs ?? 200_000);
    await markWatchRan();
  } catch {
    /* 黙る（cron の返事に出す） */
  }
  return res;
}

// ============================================================================
// 22:30 の日報に足す「■ 日本酒の見張り」（最大 5 行・内容の間違いを一番上・何もない日は出さない・同じ話は繰り返さない）
//   ・その日に見つけた内容の間違い（まだ押されていないもの）
//   ・③ 出ていない・早く出したい生酒・速すぎる・1 回 10 杯以上・紹介文の確かめられない話
//   ・その日の要確認で、まだだれも押していないものの数
//   ・LINE で送れなかった分・1 日 10 通を超えた分（もう一度）
// ============================================================================

export async function watchBriefSection(sent: Set<string>, now = Date.now()): Promise<{ lines: string[]; keys: string[]; lineIds: number[] }> {
  const out = { lines: [] as string[], keys: [] as string[], lineIds: [] as number[] };
  try {
    const open = await openFindings();
    const fresh = open.filter((f) => !sent.has(`watch:${f.id}`));
    const content = fresh.filter((f) => CONTENT_KINDS.has(f.kind) && f.kind !== "claim");
    const slow = fresh.filter((f) => ["no_sales", "fresh_old", "too_fast", "big_order", "claim"].includes(f.kind));
    const MAX = 5;
    for (const f of [...content, ...slow]) {
      if (out.lines.length >= MAX - 1) break;
      out.lines.push(`・${f.title}${f.kind === "content" || f.kind === "pref" ? `（${f.reason.replace(/^今：/, "").slice(0, 40)}）` : ""}`);
      out.keys.push(`watch:${f.id}`);
    }
    const lb = await lineForBrief();
    if (lb.heads.length && out.lines.length < MAX) {
      out.lines.push(`・LINEで送れなかった分：${lb.heads.slice(0, 2).join("／").slice(0, 80)}${lb.heads.length > 2 ? ` ほか${lb.heads.length - 2}件` : ""}`);
      out.lineIds = lb.ids;
    }
    const today = open.filter((f) => f.createdMs >= jstDayStart(now));
    const dayKey = `watchopen:${jstDayStart(now)}`;
    if (today.length && out.lines.length < MAX && !sent.has(dayKey)) {
      out.lines.push(`・きょうの要確認で、まだだれも押していないもの：${today.length}件（在庫ボードの一番上）`);
      out.keys.push(dayKey);
    }
  } catch {
    /* 日報の本体は止めない */
  }
  return out;
}
