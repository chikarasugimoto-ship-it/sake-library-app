import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth";
import { aiAvailable, recognizeLabel, describeSake, verifyBreweryPref } from "@/lib/ai";

export const maxDuration = 120; // ラベル読み取り＋紹介文＋蔵元・県の確かめ（Web 検索）
import { audit } from "@/lib/db";

export async function POST(req: NextRequest) {
  if (!(await isAdmin())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!aiAvailable()) {
    return NextResponse.json({ error: "AIキーが未設定です（ANTHROPIC_API_KEY）" }, { status: 503 });
  }
  const { image, media_type } = (await req.json()) as { image?: string; media_type?: string };
  if (!image) return NextResponse.json({ error: "画像がありません" }, { status: 400 });
  if (image.length > 2_400_000) return NextResponse.json({ error: "画像が大きすぎます" }, { status: 400 });
  try {
    const result = await recognizeLabel(image, media_type || "image/jpeg");
    // 要確認（2026-12-09 見張り）: 蔵元・都道府県を Web で確かめられなかったら空にして、画面に「要確認」と出す
    const needsCheck: string[] = [];
    let checkNote = "";
    // 銘柄を特定できたら、複数サイトをWeb検索して魅力的な紹介文に差し替え（失敗時は元の説明を維持）。蔵元・県の確かめも同時に
    if (result.brand) {
      const [researched, bp] = await Promise.all([
        describeSake({ brand: result.brand, subName: result.sub_name, brewery: result.brewery, prefecture: result.prefecture, grade: result.grade }),
        verifyBreweryPref({ brand: result.brand, subName: result.sub_name, brewery: result.brewery, prefecture: result.prefecture }),
      ]);
      if (researched) result.description = researched;
      if (bp.sure && bp.brewery && bp.prefecture) {
        result.brewery = bp.brewery;
        result.prefecture = bp.prefecture;
        checkNote = bp.note;
      } else if (bp.failed) {
        // 調べられなかった（時間切れなど）: ラベルで読んだ値は消さない。確かめてもらう
        needsCheck.push("brewery", "prefecture");
        checkNote = "Webで確かめられませんでした（ラベルで読んだまま）。蔵元と県を確かめてください";
      } else {
        // 調べたが確かでない: 推測で埋めない（空にして要確認）
        result.brewery = "";
        result.prefecture = "";
        needsCheck.push("brewery", "prefecture");
        checkNote = bp.note;
      }
    }
    await audit("sake.recognize", { brand: result.brand, confidence: result.confidence, needsCheck });
    return NextResponse.json({ ...result, needsCheck, checkNote });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "AI認識に失敗しました" },
      { status: 500 }
    );
  }
}
