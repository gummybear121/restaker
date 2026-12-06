import { WELL_KNOWN_MAX_AGE, wellKnownFromEnv } from "../../../lib/well-known.ts";

// Read the environment per request, never at build time: the values are set where the site runs.
export const dynamic = "force-dynamic";

export function GET(): Response {
  const doc = wellKnownFromEnv(process.env);
  if (doc === null) {
    return Response.json(
      { error: "not configured" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
  return Response.json(doc, {
    headers: {
      "Cache-Control": `public, max-age=${WELL_KNOWN_MAX_AGE}`,
      // A public discovery document: registries and agents may fetch it from another origin.
      "Access-Control-Allow-Origin": "*",
    },
  });
}
