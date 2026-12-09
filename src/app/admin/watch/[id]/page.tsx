import { redirect } from "next/navigation";
import { isAdmin } from "@/lib/auth";
import { WatchDetail } from "../WatchDetail";

export const dynamic = "force-dynamic";

// 1 本の確認画面（LINE のリンクもここ）。開くだけでは何も変わらない
export default async function WatchSakePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const n = Math.floor(Number(id) || 0);
  if (!(await isAdmin())) redirect(`/admin/login?next=${encodeURIComponent(`/admin/watch/${n}`)}`);
  return <WatchDetail sakeId={n} />;
}
