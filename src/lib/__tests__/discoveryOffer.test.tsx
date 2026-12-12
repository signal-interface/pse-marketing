import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSchedulingUrl } from "@/lib/commercial/scheduling";

// Some sections build JSX while importing, so React must exist first.
vi.stubGlobal("React", await import("react"));
const { default: Home } = await import("@/app/page");

const DEMO = "https://cal.com/founder/30min";
const DISCOVERY = "https://cal.com/founder/pse-discovery-call";
const lead = { id: 42, email: "jane@acme.com", firstName: "Jane", lastName: "Smith" };

afterEach(() => vi.unstubAllEnvs());

describe("the offer on the live home page, before anything is submitted", () => {
  it("is only the 15-minute call in discovery mode", () => {
    vi.stubEnv("PSE_BOOKING_MODE", "discovery");
    const page = renderToStaticMarkup(<Home />);
    expect(page).toContain("Request a Discovery Call");
    expect(page).toContain("15-minute session");
    expect(page).not.toContain("Request a Demo");
    expect(page).not.toMatch(/30[- ]minute/);
  });

  it("is only the 30-minute demo otherwise", () => {
    vi.stubEnv("PSE_BOOKING_MODE", "");
    const page = renderToStaticMarkup(<Home />);
    expect(page).toContain("Request a Demo");
    expect(page).toContain("30-minute session");
    expect(page).not.toContain("Discovery Call");
    expect(page).not.toMatch(/15[- ]minute/);
  });
});

// The real signer, configured as production is: no signing or webhook secret.
describe("booking links without any secret", () => {
  it.each([["discovery", DISCOVERY], ["", DEMO]])("mode %j links to its own event", (mode, expected) => {
    vi.stubEnv("PSE_BOOKING_MODE", mode);
    vi.stubEnv("CALCOM_EVENT_URL", DEMO);
    vi.stubEnv("CALCOM_DISCOVERY_EVENT_URL", DISCOVERY);
    vi.stubEnv("LINK_SIGNING_SECRET", undefined);
    vi.stubEnv("CALCOM_WEBHOOK_SECRET", undefined);
    const url = new URL(buildSchedulingUrl(lead)!);
    expect(url.origin + url.pathname).toBe(expected);
    expect([...url.searchParams]).toEqual([["name", "Jane Smith"], ["email", "jane@acme.com"]]);
  });
});
