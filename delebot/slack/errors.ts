import type { TaskStorageError } from "../tasks/repository.ts";
import type { NotificationResult } from "./notifications.ts";

export function deliveryFailureText(result: NotificationResult): string {
  const targets = result.failed.slice(0, 4).map((target) =>
    /^[UW][A-Z0-9]+$/.test(target)
      ? `<@${target}>`
      : /^S[A-Z0-9]+$/.test(target)
      ? `<!subteam^${target}>`
      : target === "delivery_state"
      ? "saved invitation records"
      : "assignment recipients"
  ).join(", ");
  const issue = result.issues?.[0];
  const reason = issue
    ? ` Slack could not ${issue.operation} (${issue.code}).`
    : " Delivery or message refresh could not be confirmed.";
  const advice = issue?.code === "missing_scope" || issue?.code === "access_denied"
    ? " Check the installed app's permissions."
    : issue?.code === "restricted_action_read_only_channel"
    ? " Slack is refusing messages in that DM; restart the local app and check its Messages settings."
    : issue?.code === "ratelimited" || issue?.code === "team_quota_exceeded"
    ? " Wait briefly before retrying."
    : " Update the task to retry the pending delivery.";
  return `The task change is saved. Assignment delivery needs attention for ${
    targets || "some recipients"
  }.${reason}${advice}`;
}

export function storageFailureText(error: TaskStorageError): string {
  const action = error.operation === "read" ? "load" : "save";
  switch (error.code) {
    case "network_error":
      return `The connection to Slack failed while trying to ${action} this task. Retry the command; the change has not been confirmed.`;
    case "team_quota_exceeded":
    case "ratelimited":
      return `Slack's datastore request limit prevented this task ${action}. Wait briefly and retry; I have not confirmed the change.`;
    case "token_revoked":
    case "invalid_auth":
    case "token_expired":
      return `Slack rejected the app's connection while trying to ${action} the task. Restart the local app and retry.`;
    case "missing_scope":
    case "access_denied":
      return `Slack denied datastore permission to ${action} this task. Check the installed app's datastore scopes and reinstall it.`;
    default:
      return `Slack could not ${action} this task (${
        /^[a-z_]+$/.test(error.code) ? error.code : "unknown_error"
      }). Retry the command; the change has not been confirmed.`;
  }
}
