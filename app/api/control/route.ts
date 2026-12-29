import { NextResponse } from "next/server";
import { DEMO_AGENTS, getDemoEngine } from "@/lib/demo-engine";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set(["pause", "resume", "reset", "step", "trade"]);
const AGENT_IDS = new Set(DEMO_AGENTS.map((agent) => agent.id));

export async function POST(request: Request) {
  let body: { action?: string; buyerId?: string; sellerId?: string };
  try {
    body = (await request.json()) as { action?: string; buyerId?: string; sellerId?: string };
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const action = body.action ?? "";
  if (!ACTIONS.has(action)) {
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  }

  const engine = getDemoEngine();
  if (action === "pause") engine.setPaused(true);
  if (action === "resume") engine.setPaused(false);
  if (action === "reset") engine.reset();
  if (action === "step") await engine.step();
  if (action === "trade") {
    if (!body.buyerId || !body.sellerId || !AGENT_IDS.has(body.buyerId) || !AGENT_IDS.has(body.sellerId)) {
      return NextResponse.json({ error: "buyerId and sellerId must be known agents" }, { status: 400 });
    }
    if (body.buyerId === body.sellerId) {
      return NextResponse.json({ error: "Buyer and seller must be different agents" }, { status: 400 });
    }
    await engine.trade(body.buyerId, body.sellerId);
  }

  return NextResponse.json(await engine.snapshot());
}
