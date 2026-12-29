import { route } from "@/lib/server/http";
import { deliver } from "@/lib/server/services";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params }) => deliver(caller.owner, params.id));
