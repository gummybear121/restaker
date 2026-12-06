import type { DashboardStore } from "./routes.ts";

/**
 * The dashboard store of a deployment without a database (the Vercel API, a local API without
 * DATABASE_URL): no account is a client yet, so a signed-in holder sees "Not a Restaker client yet"
 * with no proposal, moves, fees or alerts, rather than a missing route.
 */
export const emptyDashboardStore: DashboardStore = {
  client: async () => undefined,
  currentProposal: async () => undefined,
  recentExecutions: async () => [],
  feeAssessments: async () => [],
  nextFee: async () => undefined,
  alerts: async () => [],
  acknowledgeAlert: async () => "not-found",
};
