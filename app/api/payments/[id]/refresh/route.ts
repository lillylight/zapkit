import { route } from "@/lib/server/http";
import { refreshPayment } from "@/lib/server/payments";

export const maxDuration = 60;

export const POST = route<{ id: string }>(({ caller, params }) => refreshPayment(caller.owner, params.id));
