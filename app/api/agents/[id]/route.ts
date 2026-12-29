import { archiveAgent, updateAgent } from "@/lib/server/agents";
import { route } from "@/lib/server/http";

export const maxDuration = 60;

export const PATCH = route<{ id: string }>(({ caller, params, body }) => updateAgent(caller.owner, params.id, body), {
  manage: true,
});

export const DELETE = route<{ id: string }>(({ caller, params }) => archiveAgent(caller.owner, params.id), { manage: true });
