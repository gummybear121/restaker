import { Suspense } from "react";
import { DashboardWithWallet } from "./dashboard-wallet.tsx";

export const metadata = { title: "Dashboard · Restaker" };

export default function DashboardPage() {
  return (
    <main>
      <h1>Your dashboard</h1>
      <p className="lede">
        Sign in with the account&apos;s own wallet to see its alerts, its open proposal, its moves, the fees
        assessed and collected, and the allowance on record. Nothing is stored in this browser: the session
        lives in this tab and ends when you close it.
      </p>
      <Suspense>
        <DashboardWithWallet />
      </Suspense>
    </main>
  );
}
