import { PublicKey } from "@hiero-ledger/sdk";
import { z } from "zod";
import type { Mirror } from "./mirror/failover.ts";

/**
 * Phase 1 security check: "The ledger topic has no admin key. Confirm on the mirror." Also checks
 * that the submit key is exactly the KMS ledger key, that no fee-schedule key or custom fee can be
 * attached (HIP-991), that the topic is not deleted, and that the memo is the plan's.
 */
export const LEDGER_TOPIC_MEMO = "restaker:ledger:v1";

const KeySchema = z.object({ _type: z.string(), key: z.string() }).nullable();
const TopicSchema = z.object({
  topic_id: z.string(),
  admin_key: KeySchema,
  submit_key: KeySchema,
  fee_schedule_key: KeySchema,
  fee_exempt_key_list: z.array(z.unknown()),
  custom_fees: z.object({ fixed_fees: z.array(z.unknown()) }),
  deleted: z.boolean(),
  memo: z.string(),
});

export const topicPath = (id: string) => `/api/v1/topics/${id}`;

export interface TopicCheck {
  ok: boolean;
  problems: string[];
}

/** Mirror `{_type, key}` → the same key as Hedera DER, for exact comparison. */
function mirrorKeyDer(k: { _type: string; key: string }): string {
  if (k._type === "ED25519") return PublicKey.fromStringED25519(k.key).toStringDer();
  if (k._type === "ECDSA_SECP256K1") return PublicKey.fromStringECDSA(k.key).toStringDer();
  return `${k._type}:${k.key}`;
}

export async function checkLedgerTopic(
  mirror: Mirror,
  topicId: string,
  submitKeyDer: string,
  memo: string = LEDGER_TOPIC_MEMO,
): Promise<TopicCheck> {
  const t = TopicSchema.parse(JSON.parse((await mirror.get(topicPath(topicId))).text));
  const problems: string[] = [];
  if (t.topic_id !== topicId) problems.push(`mirror answered for ${t.topic_id}`);
  if (t.admin_key) problems.push(`has an admin key (${t.admin_key._type})`);
  if (!t.submit_key) problems.push("has no submit key: anyone could write to it");
  else if (mirrorKeyDer(t.submit_key) !== PublicKey.fromString(submitKeyDer).toStringDer())
    problems.push("submit key is not the ledger key");
  if (t.fee_schedule_key) problems.push("has a fee-schedule key");
  if (t.custom_fees.fixed_fees.length > 0) problems.push("has custom fees");
  if (t.fee_exempt_key_list.length > 0) problems.push("has fee-exempt keys");
  if (t.deleted) problems.push("is deleted");
  if (t.memo !== memo) problems.push(`memo is "${t.memo}", expected "${memo}"`);
  return { ok: problems.length === 0, problems };
}
