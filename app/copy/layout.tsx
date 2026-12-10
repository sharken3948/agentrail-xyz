import { CopyReadsProvider } from "@/components/copy-reads";
import { CopyHeading } from "@/components/copy-heading";
import type { ReactNode } from "react";

export default function CopyLayout({ children }: { children: ReactNode }) {
  return <CopyReadsProvider><div className="product copy-page"><CopyHeading />{children}</div></CopyReadsProvider>;
}
