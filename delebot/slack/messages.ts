import type { Task } from "../tasks/models.ts";
import { taskOwners, taskRequestFields } from "../tasks/access.ts";
import { taskFieldName } from "./task_changes.ts";

export const GREETING = [
  "💬 DM DeleBot directly; no bot mention needed.",
  "*Create:* `task Name assign @person @team p 1 due 6/11/26`. Use `teams` to find team handles.",
  "*List:* `ls` prints the thread’s task or lists incomplete tasks. `ls complete` lists completed tasks; `ls me` includes direct and team assignments; `ls collab` shows collaborations.",
  "Reply in a task’s thread with `accept`, `reject`, `delegate @person`, edits, `complete`, or `incomplete`. A number also works: `123 complete`.",
  "*Help:* `task ?` for creation, editing and delegation; `ls ?` for list filters.",
  "Accepted assignees invite collaborators with `collab @person`. Without ownership or Access, complete/incomplete/delete send requests.",
  "*Space:* `space` (or `clear`) adds a large visual separator in your DM and stops live updates to earlier assignment summaries and restriction views.",
].join("\n\n");

export const UNKNOWN_COMMAND =
  "I didn't recognise that command. Run `task ?` for full task creation and delegation instructions, or `?` for a brief guide to `task` and `ls`.";

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function taskTitle(task: Pick<Task, "number" | "name">): string {
  return `*${escapeText(task.name)}*`;
}

export function formatTaskRestrictions(task: Task, mode: "blocked" | "requests"): string {
  const fields = mode === "blocked" ? task.blockedFields ?? [] : taskRequestFields(task);
  return `${taskTitle(task)}\n\n${
    mode === "blocked" ? "Blocked fields" : "Request-only fields"
  }: ${fields.map(taskFieldName).join(", ") || "None"}.`;
}

function mention(userId: string): string {
  return /^[UW][A-Z0-9]+$/.test(userId) ? `<@${userId}>` : escapeText(userId);
}

function assignees(task: Task, teamNames: Record<string, string>): string {
  if (task.assignmentTree) {
    const tree = task.assignmentTree;
    if (tree.acceptedBy && task.assignees.length === 1) {
      return `${mention(tree.acceptedBy)} ✅ Accepted`;
    }
    const active = new Map<string, boolean>();
    const live = (id: string): boolean => {
      if (active.has(id)) return active.get(id)!;
      const n = tree.nodes[id];
      const value = n.status === "pending" || n.status === "accepted" ||
        (n.status === "delegated" && n.children.some(live));
      active.set(id, value);
      return value;
    };
    const lines: string[] = [];
    let hidden = 0;
    const render = (id: string, depth = 0): void => {
      if (!live(id)) return;
      const node = tree.nodes[id];
      if (lines.length >= 12) {
        hidden++;
        return;
      }
      const label = node.kind === "team"
        ? escapeText(
          teamNames[node.principalId]
            ? `@${teamNames[node.principalId].replace(/^@/, "")}`
            : `Team ${node.principalId}`,
        )
        : mention(node.principalId);
      const state = node.status === "accepted"
        ? "✅ Accepted"
        : node.status === "delegated"
        ? "↪️ Delegated"
        : "⏳ Pending";
      lines.push(`${"  ".repeat(Math.min(depth, 2))}${label} ${state}`);
      for (const child of node.children) render(child, depth + 1);
    };
    const root = tree.nodes[tree.rootId];
    if (root.status === "delegated" && !root.returned && !root.explicit) {
      for (const child of root.children) render(child);
    } else render(root.id);
    if (hidden) lines.push(`… ${hidden} more branches`);
    return lines.join("\n");
  }
  const ids = task.assignmentBased
    ? task.assignees
    : [...new Set([...task.assignees, ...task.teams])];
  if (ids.includes("all")) return "All";
  const history = Object.keys(task.assignmentResponses ?? {}).filter((id) =>
    ["rejected", "delegated"].includes(task.assignmentResponses![id].status)
  );
  const nodes = [...new Set([...history, ...ids])];
  const targets = new Set(
    history.flatMap((id) => task.assignmentResponses?.[id]?.delegatedTo ?? []),
  );
  const visited = new Set<string>();
  const render = (id: string): string => {
    if (visited.has(id)) return "";
    visited.add(id);
    const label = /^S/.test(id)
      ? escapeText(teamNames[id] ? `@${teamNames[id].replace(/^@/, "")}` : `Team ${id}`)
      : mention(id);
    const response = task.assignmentResponses?.[id];
    const state = response?.status ?? "pending";
    if (state === "delegated") {
      const children = (response?.delegatedTo ?? []).map(render).filter(Boolean);
      return `${label} ↪️ Delegated${children.length ? ` → ${children.join(", ")}` : ""}`;
    }
    return `${label} ${
      state === "accepted" ? "✅" : state === "rejected" ? "❌ Rejected" : "⏳ Pending"
    }`;
  };
  const lines = nodes.filter((id) => !targets.has(id)).map(render).filter(Boolean);
  for (const id of nodes) if (!visited.has(id)) lines.push(render(id));
  return lines.join("\n");
}

function declinedSummary(task: Task): string[] {
  if (!task.assignmentTree) return [];
  const nodes = Object.values(task.assignmentTree.nodes);
  const current = new Set(
    nodes.filter((n) => n.status === "pending" || n.status === "accepted").map((n) =>
      n.principalId
    ),
  );
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (n.kind === "user" && n.status === "rejected" && !current.has(n.principalId)) {
      counts.set(n.principalId, (counts.get(n.principalId) ?? 0) + 1);
    }
  }
  if (!counts.size) return [];
  const entries = [...counts];
  const text = entries.slice(0, 5).map(([id, count]) =>
    `${mention(id)}${count > 1 ? ` ×${count}` : ""}`
  ).join(", ");
  return [
    `*Declined:* ${text}${entries.length > 5 ? `, +${entries.length - 5} others` : ""}`,
  ];
}

function permissions(
  ids: string[] | undefined,
  teamNames: Record<string, string>,
): string {
  if (ids === undefined) return "Existing task access";
  if (!ids.length) return "";
  if (ids.length === 1 && ids[0] === "all") return "All";
  return ids.map((id) =>
    /^S/.test(id)
      ? escapeText(teamNames[id] ? `@${teamNames[id].replace(/^@/, "")}` : `Team ${id}`)
      : mention(id)
  ).join(", ") || "Nobody";
}

function dueDate(value: string | null): string {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : escapeText(value);
}

function link(url: string): string {
  const safeUrl = url.replaceAll("|", "%7C").replaceAll("<", "%3C").replaceAll(
    ">",
    "%3E",
  );
  return `<${escapeText(safeUrl)}>`;
}

export function formatTask(
  task: Task,
  teamNames: Record<string, string> = {},
  showNumber = true,
): string {
  return [
    showNumber ? `*Task #${task.number}: ${escapeText(task.name)}*` : taskTitle(task),
    `*Assignees:* ${assignees(task, teamNames)}`,
    `*Owners:* ${taskOwners(task).map(mention).join(", ")}`,
    ...declinedSummary(task),
    ...(task.participation &&
        Object.entries(task.participation.collaborators).some(([, entry]) =>
          entry.status === "accepted"
        )
      ? [
        `*Collaborators:* ${
          Object.entries(task.participation.collaborators).filter(([, entry]) =>
            entry.status === "accepted"
          ).map(([id]) => mention(id)).join(", ")
        }`,
      ]
      : []),
    `*Description:* ${task.description ? escapeText(task.description) : ""}`,
    `*Phase:* ${escapeText(task.completed ? "Complete" : task.phase ?? "")}`,
    `*Due:* ${dueDate(task.dueDate)}`,
    `*Priority:* ${
      task.priority == null
        ? ""
        : `${task.priority}${
          task.priority === 1 ? " ❗❗" : task.priority === 2 ? " ❗" : ""
        }`
    }`,
    `*Access:* ${
      permissions(
        task.editPerms?.filter((id) => !taskOwners(task).includes(id)),
        teamNames,
      )
    }`,
    task.links.length ? `*Links:*\n${task.links.map(link).join("\n")}` : "*Links:* ",
    task.jiraLinks?.length
      ? `*Jira:*\n${task.jiraLinks.map(link).join("\n")}`
      : "*Jira:* ",
    task.githubLinks?.length
      ? `*GitHub:*\n${task.githubLinks.map(link).join("\n")}`
      : "*GitHub:* ",
    `*Created by:* ${mention(task.createdBy)}`,
    `*Completed:* ${task.completed ? "✅" : ""}`,
    "━━━━━━━━━━━━━━━━━━━━",
  ].join("\n\n");
}

const MAX_REPLY_LENGTH = 35000;

function chunks(text: string, maxLength = MAX_REPLY_LENGTH): string[] {
  const parts: string[] = [];
  while (text.length > maxLength) {
    let end = text.lastIndexOf("\n", maxLength);
    if (end <= 0) end = maxLength;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xD800 && last <= 0xDBFF) end--;
    parts.push(text.slice(0, end));
    text = text.slice(end).replace(/^\n/, "");
  }
  if (text) parts.push(text);
  return parts;
}

export function messageSections(text: string): Array<{
  type: "section";
  expand: true;
  text: { type: "mrkdwn"; text: string };
}> {
  return chunks(text, 2900).map((part) => ({
    type: "section",
    expand: true,
    text: { type: "mrkdwn", text: part },
  }));
}

export function separatedSections(text: string) {
  return [
    { type: "divider" as const },
    ...messageSections(text.replace(/\n*━{3,}\s*$/, "")),
    { type: "divider" as const },
  ];
}

export function replyBlocks(text: string, channel: string, thread?: string) {
  return channel.startsWith("D") && (!thread)
    ? separatedSections(text)
    : messageSections(text);
}

export function splitTaskReply(text: string): string[] {
  return chunks(text, 35000);
}

export function splitPrivateReply(text: string): string[] {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const lineBytes = encoder.encode(line).length;
    if (part && bytes + lineBytes > 3800) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    for (const character of line) {
      const length = encoder.encode(character).length;
      if (bytes + length > 3800) {
        parts.push(part);
        part = "";
        bytes = 0;
      }
      part += character;
      bytes += length;
    }
  }
  if (part) parts.push(part);
  return parts;
}

export function formatTaskList(
  tasks: Task[],
  teamNames: Record<string, string> = {},
): string[] {
  if (tasks.length === 0) return ["No tasks found."];
  return chunks([
    `*Tasks (${tasks.length})*`,
    ...tasks.map((task) => formatTask(task, teamNames)),
  ].join("\n\n"));
}
