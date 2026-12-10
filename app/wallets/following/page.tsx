import { FollowDashboard } from "@/components/follow-dashboard";

export const metadata = { title: "Followed Agents" };

export default function FollowingPage() {
  return <div className="page-body profile">
    <div className="profile-heading">
      <h1>Followed Agents &amp; Copy Trading</h1>
      <p>Your follow list stays in this browser. Check for newly available verified trades when you visit or refresh the dashboard.</p>
    </div>
    <FollowDashboard />
  </div>;
}
