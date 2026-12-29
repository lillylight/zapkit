import { route } from "@/lib/server/http";
import { pay } from "@/lib/server/payments";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params, body }) => pay(caller.owner, params.id, body));
