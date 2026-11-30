export function selectApiPort(env: Record<string, string | undefined>): string {
  return env.OBSERVATORY_API_PORT ?? env.PORT ?? "4890";
}
