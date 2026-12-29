import { route } from "@/lib/server/http";
import { purchase } from "@/lib/server/services";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params, body }) => purchase(caller.owner, params.id, body));
