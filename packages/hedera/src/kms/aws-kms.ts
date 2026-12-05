import { GetPublicKeyCommand, KMSClient, SignCommand } from "@aws-sdk/client-kms";
import type { KmsLike } from "./kms-signer.ts";

/**
 * KmsLike over AWS KMS. Credentials come from the default AWS chain (environment, ~/.aws, or the
 * runtime's IAM role); the IAM policy needs only kms:Sign and kms:GetPublicKey on the key ARNs
 * (Section 3.6). No key material passes through here.
 */
export function awsKms(region: string, client: KMSClient = new KMSClient({ region })): KmsLike {
  return {
    async sign(input) {
      const out = await client.send(new SignCommand(input));
      return { Signature: out.Signature };
    },
    async getPublicKey({ KeyId }) {
      const out = await client.send(new GetPublicKeyCommand({ KeyId }));
      return { PublicKey: out.PublicKey, KeySpec: out.KeySpec };
    },
  };
}
