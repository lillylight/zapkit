import { route } from "@/lib/server/http";
import { refreshUnsettled } from "@/lib/server/payments";

export const maxDuration = 60;

export const POST = route(({ caller }) => refreshUnsettled(caller.owner));
