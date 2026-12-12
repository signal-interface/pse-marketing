// Which call the site offers: the 30-minute demo, or temporarily the 15-minute
// discovery call. PSE_BOOKING_MODE is inlined at build time (next.config.ts),
// so this is safe in server and client components.

export function isDiscoveryMode(): boolean {
  return process.env.PSE_BOOKING_MODE === "discovery";
}

export function bookingCta(): string {
  return isDiscoveryMode() ? "Request a Discovery Call" : "Request a Demo";
}
