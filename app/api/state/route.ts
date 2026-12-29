import { listAgents } from "@/lib/server/agents";
import { route } from "@/lib/server/http";
import { listPayments } from "@/lib/server/payments";
import { listRuns } from "@/lib/server/runs";
import { listServices } from "@/lib/server/services";
import type { StateView } from "@/lib/types";

export const dynamic = "force-dynamic";

export const GET = route(async ({ caller }): Promise<StateView> => {
  const [agents, services, payments, runs] = await Promise.all([
    listAgents(caller.owner),
    listServices(caller.owner),
    listPayments(caller.owner),
    listRuns(caller.owner),
  ]);
  return { viewer: { name: caller.name, canManage: caller.isPerson }, agents, services, payments, runs };
});
