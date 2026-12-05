import type { Account } from "@restaker/core";
import { AccountSchema, parseMirrorJson } from "@restaker/core";
import type { Mirror } from "./mirror/failover.ts";
import type { ArchivedFile } from "./snapshot.ts";
import { sha256Hex } from "./snapshot.ts";

/** 0.0.800, the staking reward account whose unreserved balance sets b (HIP-782). */
export const STAKING_REWARD_ACCOUNT = "0.0.800";

export function accountPath(id: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(id)) throw new Error(`account ID must be in 0.0.x form: ${id}`);
  return `/api/v1/accounts/${id}?transactions=false`;
}

export interface FetchedAccount {
  account: Account;
  file: ArchivedFile;
}

/** Reads one account. Aliases are rejected (Section 5 Phase 2 security checks). */
export async function fetchAccount(mirror: Mirror, id: string): Promise<FetchedAccount> {
  const res = await mirror.get(accountPath(id));
  const account = AccountSchema.parse(parseMirrorJson(res.text));
  if (account.account !== id) throw new Error(`asked for ${id}, mirror answered ${account.account}`);
  return {
    account,
    file: {
      name: `account-${id}.json`,
      url: res.url,
      source: res.source,
      fetchedAt: res.fetchedAt.toISOString(),
      sha256: sha256Hex(res.text),
      text: res.text,
    },
  };
}
