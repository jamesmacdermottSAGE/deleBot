import type { Task } from "./models.ts";

export function deletedTask(task: Task, actor = task.deletedBy): Task {
  const next = structuredClone(task);
  next.deleted = true;
  if (actor) next.deletedBy = actor;
  if (!next.participation) return next;
  for (
    const request of [
      ...Object.values(next.participation.requests),
      ...Object.values(next.participation.fieldRequests ?? {}),
    ]
  ) {
    if (request.status !== "pending") continue;
    request.status = "cancelled";
    if (actor) request.resolvedBy = actor;
  }
  for (const invitation of Object.values(next.participation.collaborators)) {
    if (invitation.status === "pending") invitation.status = "cancelled";
  }
  return next;
}
