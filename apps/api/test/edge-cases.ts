import type { StakeMoveParams } from "@restaker/core";

/** Encoding edge cases for the cross-SDK byte check: zeros, maxima, large IDs, non-zero shard/realm. */
export function edgeCaseParams(base: StakeMoveParams): StakeMoveParams[] {
  return [
    {
      ...base,
      targetNodeId: 0,
      submitNodeAccountId: "0.0.3",
      validStart: { seconds: base.validStart.seconds, nanos: 0 },
    },
    { ...base, validStart: { seconds: base.validStart.seconds, nanos: 999_999_999 } },
    { ...base, holder: "0.0.987654321", targetNodeId: 31, submitNodeAccountId: "0.0.34" },
    { ...base, holder: "1.2.345", submitNodeAccountId: "1.2.4" },
    { ...base, maxFeeTinybar: "1" },
  ];
}
