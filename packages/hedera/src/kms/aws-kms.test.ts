import { GetPublicKeyCommand, KMSClient, SignCommand } from "@aws-sdk/client-kms";
import { describe, expect, it } from "vitest";
import { awsKms } from "./aws-kms.ts";

/** Checks the request shapes sent to AWS without a network call: send() is intercepted. */
describe("awsKms", () => {
  it("sends SignCommand and GetPublicKeyCommand with the recipe's exact parameters", async () => {
    const sent: unknown[] = [];
    const client = new KMSClient({ region: "us-east-1" });
    client.send = (async (cmd: unknown) => {
      sent.push(cmd);
      if (cmd instanceof SignCommand) return { Signature: Uint8Array.from([1, 2, 3]) };
      if (cmd instanceof GetPublicKeyCommand)
        return { PublicKey: Uint8Array.from([4]), KeySpec: "ECC_NIST_EDWARDS25519" };
      throw new Error("unexpected command");
    }) as KMSClient["send"];

    const kms = awsKms("us-east-1", client);
    const msg = Uint8Array.from([9, 9]);
    const sig = await kms.sign({
      KeyId: "alias/restaker-operator",
      Message: msg,
      MessageType: "RAW",
      SigningAlgorithm: "ED25519_SHA_512",
    });
    expect(sig.Signature).toEqual(Uint8Array.from([1, 2, 3]));
    expect((sent[0] as SignCommand).input).toEqual({
      KeyId: "alias/restaker-operator",
      Message: msg,
      MessageType: "RAW",
      SigningAlgorithm: "ED25519_SHA_512",
    });
    expect(await kms.getPublicKey({ KeyId: "alias/restaker-operator" })).toEqual({
      PublicKey: Uint8Array.from([4]),
      KeySpec: "ECC_NIST_EDWARDS25519",
    });
  });
});
