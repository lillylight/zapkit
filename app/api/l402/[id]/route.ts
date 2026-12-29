import { serveL402 } from "@/lib/server/services";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Paying is the access control here, so there is no identity check. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const input = new URL(request.url).searchParams.get("input")?.trim() ?? "";
  return serveL402(id, input, request.headers.get("authorization"));
}
