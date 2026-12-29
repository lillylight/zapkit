import { readVisitorKey } from "@/lib/server/llm";
import { route } from "@/lib/server/http";
import { runAgent } from "@/lib/server/runs";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params, body, request }) =>
  runAgent(caller.owner, params.id, body, readVisitorKey(request)),
);
