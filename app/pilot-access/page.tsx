import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { publicIngressAllowed } from "@/lib/storage/request-boundary";
import { deployment } from "@/lib/storage/runtime";

export const metadata = { title: "Pilot sign-in", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function PilotAccessPage() {
  if (deployment.kind !== "hosted" || !deployment.pilotKeys.size || !publicIngressAllowed(await headers(), deployment)) {
    notFound();
  }
  return <div className="page-body"><section className="panel standalone">
    <h1>Pilot sign-in</h1>
    <form action="/api/v1/pilot-session" method="post">
      <label htmlFor="pilot-credential">Pilot credential</label>{" "}
      <input id="pilot-credential" name="credential" type="password" autoComplete="off" required maxLength={105} />{" "}
      <button type="submit" className="button primary">Sign in</button>
    </form>
  </section></div>;
}
