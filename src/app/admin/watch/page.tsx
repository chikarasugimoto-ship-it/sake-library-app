import { redirect } from "next/navigation";
import { isAdmin } from "@/lib/auth";
import { WatchList } from "./WatchList";

export const dynamic = "force-dynamic";

// 日本酒の見張り（要確認の全部・AI の確かめ）
export default async function WatchPage() {
  if (!(await isAdmin())) redirect("/admin/login?next=%2Fadmin%2Fwatch");
  return <WatchList />;
}
