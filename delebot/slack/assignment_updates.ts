import type { Task } from "../tasks/models.ts";
import { taskTitle } from "./messages.ts";

export function assignmentNoticeKeys(
  task: Task,
  before: Task,
  eventKey: string,
): string[] {
  const keys = task.assignmentEventNodes?.[eventKey] ?? [];
  if (keys.length) return keys;
  return task.assignees.filter((id) => !before.assignees.includes(id)).map((id) =>
    `user:${id}`
  );
}

export function assignmentNoticeSubjects(
  task: Task,
  keys: string[],
): Array<{ user: string; status: string }> {
  return keys.flatMap((key) => {
    if (key.startsWith("user:")) {
      const user = key.slice(5);
      if (!/^[UWS][A-Z0-9]+$/.test(user) && user !== "all") return [];
      return [{
        user,
        status: task.assignees.includes(user)
          ? task.assignmentResponses?.[user]?.status ?? "pending"
          : task.assignmentResponses?.[user]?.status === "rejected"
          ? "rejected"
          : "cancelled",
      }];
    }
    const [id, generation] = key.split(":");
    const node = task.assignmentTree?.nodes[id];
    return node?.kind === "user"
      ? [{
        user: node.principalId,
        status: node.generation === Number(generation) ? node.status : "cancelled",
      }]
      : [];
  });
}

export function assignmentUpdateText(
  task: Task,
  keys: string[],
  recipient: string,
  remainsAssigned: boolean,
  actor?: string,
): string {
  const subjects = assignmentNoticeSubjects(task, keys).filter((subject, index, values) =>
    subject.user !== recipient &&
    values.findIndex((other) => other.user === subject.user) === index
  );
  const lines = subjects.slice(0, 12).map(({ user, status }) => {
    const name = user === "all"
      ? "Everyone"
      : user.startsWith("S")
      ? `<!subteam^${user}>`
      : `<@${user}>`;
    if (status === "accepted") {
      return `👥 ${name} ${
        remainsAssigned ? "is also an assignee on" : "accepted the assignment on"
      } ${taskTitle(task)}.`;
    }
    if (status === "rejected") {
      return `❌ ${name} was invited to ${taskTitle(task)} and rejected the assignment.`;
    }
    if (status === "delegated") {
      return `↪️ ${name} delegated the assignment on ${taskTitle(task)}.`;
    }
    if (status === "cancelled") {
      return `↩️ The invitation for ${name} to ${taskTitle(task)} is closed.`;
    }
    return `👥 ${name} has been invited to ${taskTitle(task)}${
      actor ? ` by <@${actor}>` : ""
    }.`;
  });
  if (subjects.length > 12) lines.push(`… and ${subjects.length - 12} other recipients.`);
  if (remainsAssigned && lines.length) lines.push("You remain assigned.");
  return lines.join("\n\n");
}
