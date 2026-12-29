import { route } from "@/lib/server/http";
import { createInvoice } from "@/lib/server/payments";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params, body }) => createInvoice(caller.owner, params.id, body));
