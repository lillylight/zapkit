import { route } from "@/lib/server/http";
import { agentBalance } from "@/lib/server/payments";

export const maxDuration = 60;

export const GET = route<{ id: string }>(({ caller, params }) => agentBalance(caller.owner, params.id));
