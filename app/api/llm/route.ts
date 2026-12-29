import { listProviders } from "@/lib/server/llm";
import { route } from "@/lib/server/http";

export const GET = route(async () => ({ providers: listProviders() }));
