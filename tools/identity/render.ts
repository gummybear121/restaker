// Prints the two Restaker identity documents (build plan Phase 2 task H, V16). No network access.
//
//   node tools/identity/render.ts [profile|well-known|both] [--key value ...]
//
// Every value comes from a flag or the matching RESTAKER_* environment variable. Nothing that lives on chain is
// defaulted: a missing required value is an error. Pass "none" for the profile topic or UAID while they do not exist.
//
//   --network        RESTAKER_NETWORK            mainnet | testnet
//   --agent          RESTAKER_AGENT_ACCOUNT      0.0.N (well-known)
//   --ledger-topic   RESTAKER_LEDGER_TOPIC       0.0.N
//   --profile-topic  RESTAKER_HCS11_TOPIC        0.0.N or "none" (well-known)
//   --uaid           RESTAKER_UAID               uaid:… (required for the profile; "none" allowed in well-known)
//   --website        RESTAKER_WEBSITE_URL        https://… (profile)
//   --terms          RESTAKER_TERMS_URL          https://…
//   --image          RESTAKER_PROFILE_IMAGE      optional: hcs://1/0.0.N, ipfs://, ar:// or https://
//   --github         RESTAKER_GITHUB             optional GitHub handle (profile socials)
//   --creator        RESTAKER_CREATOR            optional aiAgent.creator
import {
  type RestakerProfileInput,
  restakerHcs11Profile,
  type WellKnownInput,
  wellKnownRestaker,
} from "../../packages/core/src/identity.ts";

const FLAGS: Record<string, string> = {
  network: "RESTAKER_NETWORK",
  agent: "RESTAKER_AGENT_ACCOUNT",
  "ledger-topic": "RESTAKER_LEDGER_TOPIC",
  "profile-topic": "RESTAKER_HCS11_TOPIC",
  uaid: "RESTAKER_UAID",
  website: "RESTAKER_WEBSITE_URL",
  terms: "RESTAKER_TERMS_URL",
  image: "RESTAKER_PROFILE_IMAGE",
  github: "RESTAKER_GITHUB",
  creator: "RESTAKER_CREATOR",
};

function parseArgs(argv: string[]): { what: string; values: Map<string, string> } {
  const values = new Map<string, string>();
  let what = "both";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const value = argv[i + 1];
      if (!(key in FLAGS) || value === undefined) throw new Error(`unknown flag or missing value: ${a}`);
      values.set(key, value);
      i++;
    } else {
      what = a;
    }
  }
  for (const [key, env] of Object.entries(FLAGS)) {
    const v = process.env[env];
    if (!values.has(key) && v !== undefined && v !== "") values.set(key, v);
  }
  if (!["profile", "well-known", "both"].includes(what)) throw new Error(`unknown document: ${what}`);
  return { what, values };
}

function need(values: Map<string, string>, key: string): string {
  const v = values.get(key);
  if (v === undefined) throw new Error(`missing --${key} (or ${FLAGS[key]})`);
  return v;
}

const orNull = (v: string): string | null => (v === "none" ? null : v);

function main(): void {
  const { what, values } = parseArgs(process.argv.slice(2));
  const out: Record<string, unknown> = {};

  if (what !== "well-known") {
    const github = values.get("github");
    const image = values.get("image");
    const creator = values.get("creator");
    const input: RestakerProfileInput = {
      network: need(values, "network") as RestakerProfileInput["network"],
      uaid: need(values, "uaid"),
      ledgerTopicId: need(values, "ledger-topic"),
      websiteUrl: need(values, "website"),
      termsUrl: need(values, "terms"),
      ...(image ? { profileImage: image } : {}),
      ...(github ? { socials: [{ platform: "github" as const, handle: github }] } : {}),
      ...(creator ? { creator } : {}),
    };
    out["hcs11Profile"] = restakerHcs11Profile(input);
  }

  if (what !== "profile") {
    const input: WellKnownInput = {
      network: need(values, "network") as WellKnownInput["network"],
      agentAccountId: need(values, "agent"),
      ledgerTopicId: need(values, "ledger-topic"),
      termsUrl: need(values, "terms"),
      hcs11ProfileTopicId: orNull(need(values, "profile-topic")),
      uaid: orNull(need(values, "uaid")),
    };
    out["wellKnown"] = wellKnownRestaker(input);
  }

  const single = Object.values(out);
  process.stdout.write(`${JSON.stringify(single.length === 1 ? single[0] : out, null, 2)}\n`);
}

try {
  main();
} catch (e) {
  // A zod error carries `issues`; print one line per issue instead of its JSON message.
  const issues = (e as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
  const text = issues
    ? issues.map((i) => `${i.path.map(String).join(".") || "(input)"}: ${i.message}`).join("\n")
    : e instanceof Error
      ? e.message
      : String(e);
  process.stderr.write(`render: ${text}\n`);
  process.exitCode = 1;
}
