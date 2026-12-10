import { Suspense } from "react";
import { CopySelection } from "@/components/copy-workspace";
import CopyLoading from "./loading";

export const metadata = { title: "My Copy Trading" };
export default function CopyPage() {
  return <Suspense fallback={<CopyLoading />}><CopySelection /></Suspense>;
}
