import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Fixed at build time so prerendered pages and the API can never disagree
  // about which booking is on offer. Changing it requires a new build.
  env: { PSE_BOOKING_MODE: process.env.PSE_BOOKING_MODE ?? "" },
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.payrollsynergyexperts.com" }],
        destination: "https://payrollsynergyexperts.com/:path*",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
