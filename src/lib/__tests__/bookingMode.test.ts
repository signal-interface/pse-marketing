import { afterEach, describe, expect, it, vi } from "vitest";
import { bookingCta, isDiscoveryMode } from "../bookingMode";

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe("booking mode", () => {
  it("offers the discovery call only for the exact flag value", () => {
    for (const value of ["", "demo", "DISCOVERY", "true"]) {
      vi.stubEnv("PSE_BOOKING_MODE", value);
      expect(isDiscoveryMode()).toBe(false);
      expect(bookingCta()).toBe("Request a Demo");
    }
    vi.stubEnv("PSE_BOOKING_MODE", "discovery");
    expect(bookingCta()).toBe("Request a Discovery Call");
  });

  it("is fixed at build time so pages and API cannot disagree", async () => {
    vi.stubEnv("PSE_BOOKING_MODE", "discovery");
    const { default: config } = await import("../../../next.config");
    expect(config.env?.PSE_BOOKING_MODE).toBe("discovery");
  });
});
