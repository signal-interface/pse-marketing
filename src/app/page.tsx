import Navbar from "@/components/layout/Navbar";
import Footer from "@/components/layout/Footer";
import Hero from "@/components/sections/Hero";
import TrustBar from "@/components/sections/TrustBar";
import { IndustryBar } from "@/components/sections/IndustryBar";
import Services from "@/components/sections/Services";
import ChapAI from "@/components/sections/ChapAI";
import { InsightCarousel } from "@/components/sections/InsightCarousel";
import { CredibilityStrip } from "@/components/sections/CredibilityStrip";
import InvestorInterest from "@/components/sections/InvestorInterest";
import DemoRequestForm from "@/components/forms/DemoRequestForm";

export default function Home() {
  const discoveryOnly = process.env.PSE_BOOKING_MODE === "discovery";
  const bookingLabel = discoveryOnly ? "Request a Discovery Call" : undefined;
  return (
    <div>
      <Navbar bookingLabel={bookingLabel} />
      <main>
        <Hero bookingLabel={bookingLabel} />
        <TrustBar />
        <CredibilityStrip />
        <IndustryBar />
        <Services />
        <ChapAI />
        <InsightCarousel />
        <InvestorInterest />
        <DemoRequestForm heading={bookingLabel} submitLabel={bookingLabel} initialDiscoveryOnly={discoveryOnly} />
      </main>
      <Footer bookingLabel={bookingLabel} />
    </div>
  );
}
