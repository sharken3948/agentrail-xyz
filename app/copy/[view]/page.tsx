import { notFound } from "next/navigation";
import { CopyWorkspace } from "@/components/copy-workspace";

export function generateStaticParams() {
  return [{ view: "portfolio" }, { view: "activity" }, { view: "account" }];
}

export default async function WorkspacePage({ params }: { params: Promise<{ view: string }> }) {
  const { view } = await params;
  if (view !== "portfolio" && view !== "activity" && view !== "account") notFound();
  return <CopyWorkspace key={view} view={view} />;
}
