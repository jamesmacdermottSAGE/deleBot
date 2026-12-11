import { type Task, TASK_FIELDS } from "../tasks/models.ts";
import { formatDueDate } from "../tasks/commands.ts";
import { taskOwners } from "../tasks/access.ts";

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
    if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
    if (
      field === "phase" &&
      ((!before.phase && !after.phase) || before.completed !== after.completed)
    ) continue;
    if (field === "blockedFields" || field === "requestFields") {
      const previous = before[field] ?? [], current = after[field] ?? [];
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
    } else changes.push(`${label} updated`);
  }
  return changes.length ? changes.join(". ") : "No fields changed";
}
