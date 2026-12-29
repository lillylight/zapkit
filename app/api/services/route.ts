import { route } from "@/lib/server/http";
import { createService } from "@/lib/server/services";

export const POST = route(({ caller, body }) => createService(caller.owner, body), { manage: true });
