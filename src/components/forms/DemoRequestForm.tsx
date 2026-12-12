"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Calendar, Clock, Lock } from "lucide-react";
import RevealOnScroll from "@/components/ui/RevealOnScroll";
import { revealSuccessPanel } from "@/lib/ui/revealSuccessPanel";

interface DemoRequestFormProps {
  initialDiscoveryOnly?: boolean;
  source?: string;
  heading?: string;
  submitLabel?: string;
  confirmationMessage?: string;
  anchorId?: string;
}

export default function DemoRequestForm({
  source = 'pse-marketing',
  heading = 'Request a Demo',
  submitLabel = 'Request a Demo',
  confirmationMessage = "We'll reach out within one business day to schedule your walkthrough.",
  anchorId = 'demo',
  initialDiscoveryOnly = false,
}: DemoRequestFormProps) {
  const [formData, setFormData] = useState({
    firstName: "",
    lastName: "",
    email: "",
    company: "",
    jobTitle: "",
    employees: "",
    ref_120: "",
  });
  const [submitted, setSubmitted] = useState(false);
  const [schedulingUrl, setSchedulingUrl] = useState<string | null>(null);
  const [discoveryOnly, setDiscoveryOnly] = useState(initialDiscoveryOnly);
  const [submitting, setSubmitting] = useState(false);
  const successPanelRef = useRef<HTMLDivElement>(null);
  const successHeadingRef = useRef<HTMLHeadingElement>(null);

  // MOB-01: once the confirmation replaces the (much taller) form, bring it
  // and the scheduling CTA into view and move focus to its heading.
  useEffect(() => {
    if (!submitted) return;
    revealSuccessPanel(
      successPanelRef.current,
      successHeadingRef.current,
      typeof window !== "undefined" ? window.matchMedia?.bind(window) : undefined,
    );
  }, [submitted]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (formData.ref_120) return; // honeypot

    setSubmitting(true);
    try {
      const res = await fetch("/api/demo-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: formData.firstName,
          lastName: formData.lastName,
          email: formData.email,
          company: formData.company,
          jobTitle: formData.jobTitle,
          employees: formData.employees,
          website: formData.ref_120, // honeypot
          source,
        }),
      });
      if (res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { schedulingUrl?: unknown; discoveryOnly?: unknown };
        setDiscoveryOnly(initialDiscoveryOnly || payload.discoveryOnly === true);
        // The server supplies this only for a new, validated lead and only
        // when secure scheduling is configured. Do not invent a booking URL.
        const candidate = payload.schedulingUrl;
        setSchedulingUrl(
          typeof candidate === "string" && candidate.startsWith("https://")
            ? candidate
            : null
        );
        setSubmitted(true);
      } else {
        alert(
          "Something went wrong. Please try again or email info@payrollsynergyexperts.com."
        );
      }
    } catch {
      alert(
        "Network error. Please try again or email info@payrollsynergyexperts.com."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section id={anchorId} className="py-28 px-8 bg-ice">
      <div className="max-w-[1100px] mx-auto">
        {submitted ? (
          <div
            ref={successPanelRef}
            data-testid="demo-success-panel"
            className="scroll-mt-24"
          >
            <RevealOnScroll>
              <div className="max-w-[640px] mx-auto px-8 py-10 bg-white rounded-2xl border-2 border-green text-center shadow-md">
                <div className="w-[52px] h-[52px] rounded-full bg-green-bg flex items-center justify-center mx-auto mb-4">
                  <Check
                    size={24}
                    strokeWidth={3}
                    className="text-green"
                    aria-hidden="true"
                  />
                </div>
                <h2
                  ref={successHeadingRef}
                  tabIndex={-1}
                  className="text-xl font-bold text-text mb-1.5 outline-none"
                >
                  {source.endsWith('-interest') ? 'You\u2019re on the list' : discoveryOnly ? 'Request received' : 'Demo request received'}
                </h2>
                <div className="text-[15px] text-text-secondary">
                  {schedulingUrl
                    ? discoveryOnly ? "Your request is in. Book a 15-minute discovery call to tell us what you need." : "Your request is in. You can schedule your PSE demonstration now."
                    : discoveryOnly ? "Your request is in. We’ll follow up with scheduling details." : confirmationMessage}
                </div>
                {schedulingUrl && (
                  <a
                    href={schedulingUrl}
                    rel="noopener noreferrer"
                    className="mt-6 inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-lg bg-navy text-white font-semibold hover:bg-navy-dark"
                  >
                    {discoveryOnly ? "Book a 15-minute PSE discovery call" : "Schedule your PSE demonstration"}
                    <ArrowRight size={17} aria-hidden="true" />
                  </a>
                )}
              </div>
            </RevealOnScroll>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-16 items-start">
            {/* Left: Feature bullets */}
            <RevealOnScroll>
              <span className="inline-block text-xs font-semibold text-steel uppercase tracking-[0.08em] mb-3">
                Get Started
              </span>
              <h2 className="text-[clamp(2rem,4vw,2.75rem)] font-bold tracking-[-0.02em] text-text mb-4">
                {heading}
              </h2>
              <p className="text-[17px] text-text-secondary leading-[1.7] mb-8 max-w-[440px]">
                Explore how PSE approaches payroll governance and validation
                {discoveryOnly ? "during a short discovery conversation. No employee data is needed." : "through a guided demonstration using fixed synthetic data."}
              </p>

              <div className="flex flex-col gap-4">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-ice flex items-center justify-center shrink-0">
                    <Calendar
                      size={18}
                      strokeWidth={1.5}
                      className="text-steel"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-text">
                      {discoveryOnly ? "15-minute discovery call" : "Guided PSE demonstration"}
                    </div>
                    <div className="text-[13px] text-text-secondary">
                      {discoveryOnly ? "Talk through your current payroll review process" : "Predefined scenarios using synthetic payroll data"}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-ice flex items-center justify-center shrink-0">
                    <Clock
                      size={18}
                      strokeWidth={1.5}
                      className="text-steel"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-text">
                      {discoveryOnly ? "15-minute session" : "30-minute session"}
                    </div>
                    <div className="text-[13px] text-text-secondary">
                      {discoveryOnly ? "Discuss what you want to improve" : "Quick overview with live Q&A"}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-lg bg-ice flex items-center justify-center shrink-0">
                    <Lock
                      size={18}
                      strokeWidth={1.5}
                      className="text-steel"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-text">
                      {discoveryOnly ? "No product demo" : "Governed demonstration"}
                    </div>
                    <div className="text-[13px] text-text-secondary">
                      No customer payroll records are required
                    </div>
                  </div>
                </div>
              </div>
            </RevealOnScroll>

            {/* Right: Form card */}
            <RevealOnScroll delay="reveal-d1">
              <form
                onSubmit={handleSubmit}
                className="bg-white rounded-2xl p-8 sm:p-9 shadow-lg border border-border"
              >
                <h3 className="text-xl font-bold text-text mb-6">
                  {heading}
                </h3>

                {/* Honeypot */}
                <input
                  type="text"
                  name="ref_120"
                  value={formData.ref_120}
                  onChange={(e) =>
                    setFormData({ ...formData, ref_120: e.target.value })
                  }
                  className="absolute -left-[9999px] opacity-0 h-0"
                  tabIndex={-1}
                  autoComplete="off"
                  aria-hidden="true"
                />

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                  <div>
                    <label
                      htmlFor="firstName"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      First Name *
                    </label>
                    <input
                      id="firstName"
                      name="firstName"
                      type="text"
                      placeholder="Jane"
                      required
                      autoComplete="given-name"
                      value={formData.firstName}
                      onChange={(e) =>
                        setFormData({ ...formData, firstName: e.target.value })
                      }
                      className="w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white placeholder:text-text-tertiary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="lastName"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      Last Name
                    </label>
                    <input
                      id="lastName"
                      name="lastName"
                      type="text"
                      placeholder="Smith"
                      autoComplete="family-name"
                      value={formData.lastName}
                      onChange={(e) =>
                        setFormData({ ...formData, lastName: e.target.value })
                      }
                      className="w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white placeholder:text-text-tertiary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="email"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      Work Email *
                    </label>
                    <input
                      id="email"
                      name="email"
                      type="email"
                      placeholder="jane@company.com"
                      required
                      value={formData.email}
                      onChange={(e) =>
                        setFormData({ ...formData, email: e.target.value })
                      }
                      className="w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white placeholder:text-text-tertiary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="company"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      Company
                    </label>
                    <input
                      id="company"
                      name="company"
                      type="text"
                      placeholder="Acme Corp"
                      autoComplete="organization"
                      value={formData.company}
                      onChange={(e) =>
                        setFormData({ ...formData, company: e.target.value })
                      }
                      className="w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white placeholder:text-text-tertiary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="jobTitle"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      Job Title
                    </label>
                    <input
                      id="jobTitle"
                      name="jobTitle"
                      type="text"
                      placeholder="Payroll Director"
                      autoComplete="organization-title"
                      value={formData.jobTitle}
                      onChange={(e) =>
                        setFormData({ ...formData, jobTitle: e.target.value })
                      }
                      className="w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white placeholder:text-text-tertiary"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="employees"
                      className="block text-[13px] font-semibold text-text mb-1.5"
                    >
                      Employees
                    </label>
                    <select
                      id="employees"
                      name="employees"
                      value={formData.employees}
                      onChange={(e) =>
                        setFormData({ ...formData, employees: e.target.value })
                      }
                      className={`w-full px-4 py-3 border border-border rounded-lg text-[15px] font-sans outline-none focus:border-steel-light focus:ring-1 focus:ring-steel-light transition-colors bg-white ${
                        formData.employees ? "text-text" : "text-text-tertiary"
                      }`}
                    >
                      <option value="">Select range</option>
                      <option value="1-50">1 – 50</option>
                      <option value="51-200">51 – 200</option>
                      <option value="201-500">201 – 500</option>
                      <option value="500+">500+</option>
                    </select>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full flex items-center justify-center gap-2 px-6 py-3.5 rounded-lg text-[15px] font-semibold bg-navy text-white hover:bg-navy-dark hover:-translate-y-px hover:shadow-md transition-all disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:translate-y-0"
                >
                  {submitting ? "Submitting..." : submitLabel}
                  {!submitting && (
                    <ArrowRight
                      size={15}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  )}
                </button>

                <div className="text-center mt-3.5 text-[13px] text-text-tertiary">
                  We&apos;ll reach out within one business day.
                </div>
              </form>
            </RevealOnScroll>
          </div>
        )}
      </div>
    </section>
  );
}
