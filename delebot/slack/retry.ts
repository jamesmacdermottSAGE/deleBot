const connectionFailures = [
  "token_revoked",
  "token_expired",
  "invalid_auth",
  "team_quota_exceeded",
  "ratelimited",
];

export class SlackOperationError extends Error {
  constructor(readonly operation: string, readonly code: string) {
    super(`Slack could not ${operation}: ${code}`);
  }
}

export function isSlackConnectionFailure(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error &&
    connectionFailures.includes(String(error.code));
}

export function stopAfterSlackFailure(error: unknown): void {
  if (isSlackConnectionFailure(error)) throw error;
}

export function checkSlackConnection(
  result: { ok: boolean; error?: string },
  operation: string,
): void {
  if (!result.ok && connectionFailures.includes(result.error ?? "")) {
    throw new SlackOperationError(operation, result.error!);
  }
}

export async function retrySlack<T extends { ok: boolean; error?: string }>(
  operation: string,
  call: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try {
      const result = await call();
      if (result.ok) return result;
      if (!operation.startsWith("dm_context.")) checkSlackConnection(result, operation);
      console.warn(
        JSON.stringify({
          event: "slack_call_failed",
          operation,
          error: result.error ?? "invalid_response",
        }),
      );
      if (
        attempt ||
        !["internal_error", "service_unavailable", "fatal_error", "request_timeout"]
          .includes(result.error ?? "")
      ) return result;
    } catch (error) {
      stopAfterSlackFailure(error);
      if (attempt) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
