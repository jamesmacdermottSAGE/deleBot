import { type Task, TASK_FIELDS } from "../tasks/models.ts";
import { formatDueDate } from "../tasks/commands.ts";
import { taskOwners, taskRequestFields } from "../tasks/access.ts";

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function taskFieldValue(field: string, value: unknown): string {
  if (
    value === null || value === undefined || value === "" ||
    (Array.isArray(value) && !value.length)
  ) return "";
  if (
    ["owners", "assignees", "editPerms", "viewPerms"].includes(field) &&
    Array.isArray(value)
  ) {
    return value.map((id) =>
      id === "all"
        ? "everyone"
        : /^[UW][A-Z0-9]+$/.test(id)
        ? `<@${id}>`
        : /^S[A-Z0-9]+$/.test(id)
        ? `<!subteam^${id}>`
        : escape(String(id))
    ).join(", ");
  }
  if (field === "dueDate") return escape(formatDueDate(String(value)));
  const text = Array.isArray(value) ? value.join(", ") : String(value);
  return escape(text.length > 1000 ? text.slice(0, 1000) + "…" : text);
}

export function taskFieldName(field: string): string {
  return ({
    name: "Name",
    owners: "Owners",
    assignees: "Assignees",
    description: "Description",
    phase: "Phase",
    priority: "Priority",
    dueDate: "Due date",
    links: "Links",
    jiraLinks: "Jira links",
    githubLinks: "GitHub links",
    completed: "Completion",
    viewPerms: "Viewing permissions",
    editPerms: "Access",
  } as Record<string, string>)[field] ?? field;
}

export function changesOnlyRestrictions(before: Task, after: Task): boolean {
  const fields = ["blockedFields", "requestFields"] as const;
  return fields.some((field) =>
    JSON.stringify(before[field]) !== JSON.stringify(after[field])
  ) &&
    TASK_FIELDS.every((field) =>
      JSON.stringify(before[field]) === JSON.stringify(after[field]) ||
      (field === "owners" && taskOwners(before).join() === taskOwners(after).join()) ||
      (field === "phase" && !before.phase && !after.phase)
    );
}

export function describeTaskChanges(before: Task, after: Task): string {
  const fields: Array<[keyof Task, string]> = [
    ["name", "Name"],
    ["owners", "Owners"],
    ["description", "Description"],
    ["phase", "Phase"],
    ["assignees", "Assignees"],
    ["priority", "Priority"],
    ["dueDate", "Due date"],
    ["links", "Links"],
    ["jiraLinks", "Jira links"],
    ["githubLinks", "GitHub links"],
    ["viewPerms", "Viewing permissions"],
    ["editPerms", "Access"],
    ["completed", "Completion"],
    ["blockedFields", "Blocked fields"],
    ["requestFields", "Request-only fields"],
  ];
  const changes: string[] = [];
  for (const [field, label] of fields) {
    if (field === "owners" && taskOwners(before).join() === taskOwners(after).join()) {
      continue;
    }
    if (
      field === "editPerms" &&
      JSON.stringify(
          (before.editPerms ?? []).filter((id) => !taskOwners(after).includes(id)),
        ) === JSON.stringify(after.editPerms ?? [])
    ) continue;
    if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
    if (
      field === "phase" &&
      ((!before.phase && !after.phase) || before.completed !== after.completed)
    ) continue;
    if (field === "blockedFields" || field === "requestFields") {
      const previous = field === "requestFields"
        ? taskRequestFields(before)
        : before[field] ?? [];
      const current = field === "requestFields"
        ? taskRequestFields(after)
        : after[field] ?? [];
      const added = current.filter((f) => !previous.includes(f)).map(taskFieldName).join(
        ", ",
      );
      const removed = previous.filter((f) => !current.includes(f)).map(taskFieldName)
        .join(", ");
      if (added) {
        changes.push(
          `${added} ${field === "blockedFields" ? "blocked" : "set to request-only"}`,
        );
      }
      if (removed) {
        changes.push(
          `${removed} ${
            field === "blockedFields" ? "unblocked" : "no longer request-only"
          }`,
        );
      }
      continue;
    }
    if (field === "completed") {
      changes.push(after.completed ? "Completed" : "Marked incomplete");
    } else if (field === "priority") {
      changes.push(
        after.priority === null
          ? "Priority cleared"
          : `Priority updated to ${after.priority}`,
      );
    } else if (field === "dueDate") {
      changes.push(
        after.dueDate
          ? `Due date updated to ${formatDueDate(after.dueDate)}`
          : "Due date cleared",
      );
    } else if (field === "assignees") {
      const added = after.assignees.filter((id) => !before.assignees.includes(id));
      const removed = before.assignees.filter((id) => !after.assignees.includes(id));
      const accepted = added.filter((id) =>
        after.assignmentResponses?.[id]?.status === "accepted"
      );
      const pending = added.filter((id) => !accepted.includes(id));
      if (accepted.length) changes.push(`Assigned to ${taskFieldValue(field, accepted)}`);
      if (pending.length) {
        changes.push(
          `Invited ${taskFieldValue(field, pending)} to accept the assignment`,
        );
      }
      if (removed.length) changes.push(`Unassigned ${taskFieldValue(field, removed)}`);
    } else if (field === "owners") {
      const added = taskOwners(after).filter((id) => !taskOwners(before).includes(id));
      const removed = taskOwners(before).filter((id) => !taskOwners(after).includes(id));
      if (added.length) {
        changes.push(
          `Added ${taskFieldValue(field, added)} as ${
            added.length === 1 ? "an owner" : "owners"
          }`,
        );
      }
      if (removed.length) {
        changes.push(`Removed ${taskFieldValue(field, removed)} from ownership`);
      }
    } else {
      const value = taskFieldValue(field, after[field]);
      changes.push(value ? `${label} set to ${value}` : `${label} cleared`);
    }
  }
  return changes.length ? changes.join(". ") : "No fields changed";
}
