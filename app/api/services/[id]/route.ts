import { route } from "@/lib/server/http";
import { archiveService } from "@/lib/server/services";

export const DELETE = route<{ id: string }>(({ caller, params }) => archiveService(caller.owner, params.id), { manage: true });
