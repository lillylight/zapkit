import { createAgent } from "@/lib/server/agents";
import { route } from "@/lib/server/http";

export const maxDuration = 60;

export const POST = route(({ caller, body }) => createAgent(caller.owner, body), { manage: true });
