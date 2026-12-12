// GET /api/cron/calendar-replay — hourly Vercel Cron (vercel.json).
// Cal.com may never redeliver, so an interrupted booking must not depend on
// another webhook arriving. Vercel sends CRON_SECRET as a bearer token.

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { replayCalendarDeliveries } from "@/lib/commercial/scheduling";

export const dynamic = "force-dynamic";

function authorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const requestId = crypto.randomUUID();
  try {
    const open = await replayCalendarDeliveries(requestId);
    if (open.pending || open.review) {
      console.warn(`[calendar-replay:${requestId}] open deliveries: ${open.pending} pending, ${open.review} review`);
    }
    return NextResponse.json({ ok: true, ...open });
  } catch (error) {
    console.error(`[calendar-replay:${requestId}] error:`, error);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}
