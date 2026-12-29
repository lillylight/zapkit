export class ApiError extends Error {}

export async function api<T>(path: string, method: "GET" | "POST" | "PATCH" | "DELETE" = "GET", body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: method === "GET" ? undefined : { "Content-Type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError("Could not reach ZapKit. Check your internet connection.");
  }
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (response.status === 401) throw new ApiError("You are signed out. Reload the page to sign in again.");
  if (!response.ok || data === null) throw new ApiError(data?.error ?? `The server answered ${response.status}`);
  return data;
}

export const formatSats = (sats: number) => `${sats.toLocaleString("en")} ${sats === 1 ? "sat" : "sats"}`;
