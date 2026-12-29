import { NextResponse } from "next/server";
import { getDemoEngine } from "@/lib/demo-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const engine = getDemoEngine();
  await engine.advanceIfDue();
  return NextResponse.json(await engine.snapshot());
}
