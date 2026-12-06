import { describe, expect, it } from "vitest";
import { countryOptions, moveHref, moveRoute } from "./onboarding.ts";

describe("onboarding helpers", () => {
  it("prefills the move page through query parameters", () => {
    expect(moveHref("0.0.10223690", 3)).toBe("/move?holder=0.0.10223690&node=3");
    expect(moveHref("0.0.5", 0)).toBe("/move?holder=0.0.5&node=0");
  });

  it("routes Ledger-secured accounts to the manual path", () => {
    expect(moveRoute("yes")).toBe("manual");
    expect(moveRoute("unsure")).toBe("direct-then-manual");
    expect(moveRoute("no")).toBe("direct");
  });

  it("lists every assigned country once, by name", () => {
    const opts = countryOptions("en");
    expect(opts).toHaveLength(249);
    expect(new Set(opts.map((o) => o.code)).size).toBe(249);
    expect(opts.find((o) => o.code === "NG")?.name).toBe("Nigeria");
    expect(opts.find((o) => o.code === "GB")?.name).toBe("United Kingdom");
    const names = opts.map((o) => o.name);
    expect([...names].sort((a, b) => a.localeCompare(b, "en"))).toEqual(names);
  });
});
