import type { TaskQuery } from "./models.ts";
import { TASK_FIELDS, type TaskField } from "./models.ts";

export type Priority = 1 | 2 | 3 | 4 | 5;
export interface TaskSet {
  name?: string;
  owners?: string[];
  assignees?: string[];
  description?: string;
  phase?: string;
  priority?: Priority | null;
  dueDate?: string | null;
  links?: string[];
  jiraLinks?: string[];
  githubLinks?: string[];
  completed?: boolean;
  viewPerms?: string[];
  editPerms?: string[];
}
export type ClearField = Exclude<keyof TaskSet, "name" | "owners">;
export interface TaskPatch {
  owners?: string[];
  assignees?: string[];
  description?: string;
  phase?: string;
  priority?: Priority;
  dueDate?: string | null;
  links?: string[];
  jiraLinks?: string[];
  githubLinks?: string[];
  completed?: boolean;
  viewPerms?: string[];
  editPerms?: string[];
  set?: TaskSet;
  clear?: ClearField[];
  matchPerms?: boolean;
  block?: TaskField[];
  unblock?: TaskField[];
  requestFields?: TaskField[];
  unrequestFields?: TaskField[];
  keptOwnerRequests?: boolean;
}

export const TASK_CREATE_USAGE = [
  "Use print in a task's thread to reprint its latest details, or 123 print elsewhere. Thread edits use short confirmations and update existing cards automatically.",
  "💬 *Create:* `task Name` in your DM with DeleBot; no bot mention needed. In a channel, start with @DeleBot. A name is required; other fields are optional and tasks start unassigned. Example: `task Review PRs assign @person @team p 1 due 6/11/26`.",
  "*Fields:* `assign @person @team`, `desc text`, `phase In testing`, `p 1` (highest) through `p 5`, `due 6/11/26` (day/month/year) relative phrases such as `due tomorrow` / `due 3 days`, or custom text, `link https://…`, `jira https://…`, `git https://…` (or `github https://…`), and `access @person @team` or `access all`. Edit keywords ignore case. Completion automatically sets Phase to Complete.",
  "*Assignments:* `assign @person @team` adds assignees, `assign me` (or `assign -`) assigns yourself and accepts automatically; assigning your own team stays pending, and `assign all` replaces specific assignees with everyone. Select people from Slack's @ menu; type `teams` to find team handles you can type directly. Assigning a team sends each current member who can view the task an invitation DM; overlapping recipients receive one invitation per assignment event. Assigning all does not send invitations to everyone.",
  "*Respond and delegate:* reply with `accept`, `reject`, `delegate @person @team`, or use the Accept / Reject / Delegate buttons. A number also works, e.g. `123 accept`. Assignment status: ⏳ pending, ✅ accepted, ❌ rejected, ↪️ delegated. Delegation changes only your branch; siblings stay pending. A squad snapshots its members when invited and returns only after every member's branch rejects. Returns unwind one delegator at a time; the creator receives a distinct return message with Accept / Delete / Delegate choices. One acceptance selects an assignee within that invitation round and closes its competing invitations. Adding recipients later retains accepted assignees. Other people cannot claim an accepted assignment. Task owners and Access holders can change assignments; an assignee delegates their own branch.",
  "Links, Jira links and GitHub links are separate fields. Repeat a field to add links. `edit jira https://…` replaces that field; `delete jira github` clears those fields.",
  '*Replace:* `edit name "New name"`, `edit assign @person`, `edit due 10/11/26 p 2 desc "New text"`, `edit access @team`, or `edit completed no` to reopen.',
  "*Clear:* `delete due p desc` clears only those fields. `delete` alone deletes the task. A task must keep its name.",
  "*Delegate dialog:* select people and teams from the pickers; at least one recipient is required (up to 20). The optional note is sent with their invitations and omitted when blank.",
  "*Space:* `space` (or `clear`) prints a large visual separator in your DM and stops live updates to earlier assignment summaries and restriction views. New views receive live updates again.",
  "*Block and request fields:* Restrictions work at creation: `task Name assign @person block due request link`. `request` aliases `requests`; `remove block p` aliases `unblock p`. `block all` blocks every field; `requests all` makes every field request-only. `unblock all` and `remove requests all` remove optional restrictions; Owners always returns to request-only after unblocking. `block p due desc` restricts those fields to Access holders; `unblock p` removes a restriction. `requests link due` sets fields to request-only. Edits from users without Access send a proposal for Access holders to approve or reject. `remove requests link` removes that restriction; `remove requests` removes all optional request-only restrictions. Owners cannot be made unrestricted. Use `view blocked` or `view requests` in a task thread to inspect restrictions. Blocked fields stay visible. Restriction changes are confirmed only to their editor.",
  "*Complete:* `complete` completes a task. `incomplete` (or `reopen`) requests reopening it when you lack Access. Reply in the task's thread or specify its number, e.g. `123 complete`. Bare complete also works after selecting a single task; if several tasks were shown, use a thread or number. Numbers are automatic and non-consecutive.",
  "*Access:* `access me` adds yourself; `edit access me` replaces Access with yourself. `access @person @team` adds people allowed to complete or delete the task; `edit access @person` replaces that policy. The creator starts as a task owner; additional Access starts empty. Task owners always have management rights and are omitted from Access. Use `access all` for everyone. Task owners, accepted assignees, accepted collaborators, and anyone with Access can edit task details. Access changes require ownership or current Access. A viewer without ownership or Access using complete, incomplete, or delete sends a request to owners and Access holders; they approve/decline using its buttons, or `approve complete`, `approve incomplete`, `approve delete`, or the matching `deny` command in the task thread. Add an optional explanation, e.g. `deny reopen More testing is needed`. `viewPerms` separately controls visibility; assignments never grant private viewing permission.",
  "*Owners:* `owner @person` adds task owners; `edit owner @person` replaces them. Current owners can change ownership directly. Other viewers request owner changes for a current owner to approve; blocking Owners prevents those requests. At least one owner must remain. `owner me` selects yourself. Owners and additional Access holders can complete, reopen and delete tasks, subject to viewing permission.",
  "*Collaborate:* an accepted assignee can use `collab @person` to send a separate collaboration invitation. Recipients use its buttons or `collab accept` / `collab reject` in the task thread. `ls collab` lists accepted collaborations; collaborators are not assignees.",
  "*Withdraw requests:* `close` withdraws all your open completion, reopening, deletion, field-change and collaboration requests across tasks you can view. It removes pending request messages from recipients and updates your confirmations. Accepted collaborations and task assignments are kept. Bots cannot receive assignments or delegation.",
  "*List:* `ls me` includes your direct and current team assignments; `ls @person` shows direct assignments and `ls @team` shows team assignments. Each task arrives as a separate DM message. Reply to its thread to update it. Run `ls ?` for all filters or `?` for a brief introduction.",
  "Quote names and descriptions containing field words. In a new task use fields directly instead of edit. New assignees who can access the task receive an invitation DM.",
  "*Flow notation:* `*` blocks a field, `**` marks a request-only field, and `||` separates task trees that remain related.",
].join("\n\n");

export const TASK_LIST_USAGE = [
  "*List:* `ls` in a task thread prints that task. Elsewhere, `@DeleBot ls` shows incomplete tasks available to you; add `complete` to show only completed tasks, e.g. `ls complete` or `ls me complete`. All list results are sent to you in a DM. `ls me` includes direct assignments and assignments to your current teams; `ls @person` shows direct assignments, `ls @team` selects one team, and `ls team` selects all your current teams. Select people and teams from Slack's @ menu, or type a team handle found with `teams`.",
  "*Filters:* `ls 1` (or `ls (1)`), `ls p1`, `ls 6/11/26` (or `ls date (6/11/26)`), and `ls soon` filter your assigned tasks. Priority 1 is highest. Dates use day/month/year. Soon means due from today through the next three calendar days, inclusive, using London dates.",
  "Combine targets and filters: `ls @person soon`, `ls 1 soon`, `ls me p1`, or `ls team priority 1`. Multiple people or teams match any selected target; priority and due filters apply together. Use either soon or one exact date.",
  "*Lookup:* `ls task 5` or `ls task Clean PRs`. Existing forms also work: `ls tasks`, `tasks ls`, `ls tasks @person`, `ls tasks @team`, `ls tasks team all`, `ls tasks priority 1`, `ls tasks due 6/11/26`, and `ls tasks completed no`.",
].join("\n\n");
export const TASK_USAGE = `${TASK_CREATE_USAGE}\n\n${TASK_LIST_USAGE}`;

export type TaskCommand =
  | {
    kind: "response";
    number?: number;
    decision: { kind: "accept" | "reject" | "delegate"; assignees?: string[] };
  }
  | { kind: "print"; number?: number }
  | { kind: "restrictions"; number?: number; mode: "blocked" | "requests" }
  | { kind: "close" }
  | { kind: "space" }
  | { kind: "collaborate"; number?: number; users: string[] }
  | { kind: "collaboration-response"; number?: number; accept: boolean; note?: string }
  | { kind: "field-request"; number?: number; fields: TaskField[] }
  | {
    kind: "approval-response";
    number?: number;
    kindOfAction: "complete" | "incomplete" | "delete";
    approve: boolean;
    requestId?: string;
    note?: string;
  }
  | { kind: "help"; topic: "general" | "create" | "list" }
  | { kind: "create"; name: string; patch: TaskPatch }
  | { kind: "update"; number?: number; patch: TaskPatch }
  | { kind: "delete"; number?: number }
  | { kind: "list"; query: TaskQuery }
  | { kind: "error"; message: string }
  | { kind: "unknown" };

function invalid(message: string): TaskCommand {
  return { kind: "error", message: `${message} Run task ? for help.` };
}

function parseAssignees(value: string, allowMe = false): string[] | undefined {
  if (value === "-") return [];
  if (/^all$/i.test(value)) return ["all"];
  const pattern = /<@([UW][A-Z0-9]+)(?:\|[^>]+)?>|<!subteam\^(S[A-Z0-9]+)(?:\|[^>]+)?>/g;
  const matches = [...value.matchAll(pattern)];
  const rest = value.replace(pattern, "");
  const self = allowMe && /\bme\b/i.test(rest);
  if (
    (!matches.length && !self) ||
    !/^[\s,]*$/.test(self ? rest.replace(/\bme\b/gi, "") : rest)
  ) return undefined;
  return [
    ...new Set([
      ...matches.map((match) => match[1] ?? match[2]),
      ...(self ? ["me"] : []),
    ]),
  ];
}

function parseCompleted(value: string): boolean | undefined {
  if (/^(yes|true|1)$/i.test(value)) return true;
  if (/^(no|false|0)$/i.test(value)) return false;
  return undefined;
}

function parseTeams(value: string): string[] | undefined {
  if (/^all$/i.test(value)) return ["all"];
  const pattern = /<!subteam\^(S[A-Z0-9]+)(?:\|[^>]+)?>/g;
  const groups = [...value.matchAll(pattern)];
  if (!groups.length || !/^[\s,]*$/.test(value.replace(pattern, ""))) return undefined;
  return [...new Set(groups.map((group) => group[1]))];
}

export function parseDueDate(value: string, now = new Date()): string | undefined {
  const relative = /^(today|tomorrow|(?:in )?([0-9]+) days?)$/i.exec(value.trim());
  const weekday = /^(next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i
    .exec(value.trim());
  if (relative || weekday) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const part = (type: string) => parts.find((item) => item.type === type)!.value;
    const date = new Date(`${part("year")}-${part("month")}-${part("day")}T00:00:00Z`);
    const days = weekday
      ? ((["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
            .indexOf(weekday[2].toLowerCase()) - date.getUTCDay() + 7) % 7 || 7)
      : relative![2] !== undefined
      ? Number(relative![2])
      : /^tomorrow$/i.test(relative![1])
      ? 1
      : 0;
    if (!Number.isSafeInteger(days) || days > 365000) return undefined;
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(value);
  if (!match) return undefined;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]) + (match[3].length === 2 ? 2000 : 0);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return undefined;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function formatDueDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const [, year, month, day] = match;
  return `${Number(day)}/${Number(month)}/${year}`;
}

function parsePriority(value: string): Priority | undefined {
  return /^[1-5]$/.test(value) ? Number(value) as Priority : undefined;
}

interface Token {
  value: string;
  quoted: boolean;
}
type Field =
  | "assign"
  | "owners"
  | "describe"
  | "phase"
  | "priority"
  | "due"
  | "jiraLinks"
  | "githubLinks"
  | "link"
  | "done"
  | "incomplete"
  | "delete"
  | "edit"
  | "name"
  | "completed"
  | "viewPerms"
  | "editPerms"
  | "block"
  | "requestFields"
  | "matchPerms";
interface Operation {
  field: Field;
  size: number;
}

function tokenize(text: string): Token[] | string {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index])) {
      index++;
      continue;
    }
    const start = index;
    const quote = text[index];
    const closeQuote = quote === '"'
      ? '"'
      : quote === "'"
      ? "'"
      : quote === "“"
      ? "”"
      : quote === "‘"
      ? "’"
      : undefined;
    if (closeQuote) {
      index++;
      let value = "";
      let closed = false;
      while (index < text.length) {
        const character = text[index++];
        if (character === closeQuote) {
          closed = true;
          break;
        }
        if (
          character === "\\" && index < text.length &&
          [closeQuote, "\\"].includes(text[index])
        ) value += text[index++];
        else value += character;
      }
      if (!closed) {
        return "Close the quoted name or description before sending the command.";
      }
      if (index < text.length && !/\s/.test(text[index])) {
        return "Put a space after a closing quote.";
      }
      tokens.push({ value, quoted: true });
      continue;
    }
    if (text[index] === "(" && tokens.length === 1 && /^task$/i.test(tokens[0].value)) {
      let depth = 1;
      index++;
      const nameStart = index;
      while (index < text.length && depth) {
        if (text[index] === "(") depth++;
        if (text[index] === ")") depth--;
        index++;
      }
      if (depth) return "Close the parentheses around the task name.";
      if (index < text.length && !/\s/.test(text[index])) {
        return "Put a space after the task name's closing parenthesis.";
      }
      tokens.push({ value: text.slice(nameStart, index - 1), quoted: true });
      continue;
    }
    if (
      text[index] === "<" && /^<(?:https?:\/\/|@|!subteam\^)/i.test(text.slice(index))
    ) {
      const end = text.indexOf(">", index);
      if (end < 0) return "Close the Slack mention or link before sending the command.";
      index = end + 1;
      tokens.push({ value: text.slice(start, index), quoted: false });
      continue;
    }
    while (index < text.length && !/\s/.test(text[index])) index++;
    tokens.push({ value: text.slice(start, index), quoted: false });
  }
  return tokens;
}

function operationAt(
  tokens: Token[],
  index: number,
  editFields = false,
): Operation | undefined {
  const token = tokens[index];
  if (!token || token.quoted) return undefined;
  const word = token.value.toLowerCase();
  if (word === "block") return { field: "block", size: 1 };
  if (word === "request" || word === "requests") {
    return { field: "requestFields", size: 1 };
  }
  if (word === "owner" || word === "owners") return { field: "owners", size: 1 };
  if (["assign", "assignee", "assignees"].includes(word)) {
    return { field: "assign", size: 1 };
  }
  if (["describe", "descibe", "description", "desc"].includes(word)) {
    return { field: "describe", size: 1 };
  }
  if (["p", "priority", "urgency"].includes(word)) return { field: "priority", size: 1 };
  if (word === "due") return { field: "due", size: 1 };
  if (word === "phase") return { field: "phase", size: 1 };
  if (["link", "links"].includes(word)) return { field: "link", size: 1 };
  if (["jira", "jiralink", "jiralinks"].includes(word)) {
    return { field: "jiraLinks", size: 1 };
  }
  if (["git", "github", "githublink", "githublinks"].includes(word)) {
    return { field: "githubLinks", size: 1 };
  }
  if (["complete", "done"].includes(word)) return { field: "done", size: 1 };
  if (word === "incomplete" || word === "reopen") return { field: "incomplete", size: 1 };
  if (word === "delete") return { field: "delete", size: 1 };
  if (word === "edit") return { field: "edit", size: 1 };
  if (word === "viewperms") return { field: "viewPerms", size: 1 };
  if (["access", "editaccess", "editperms"].includes(word)) {
    return { field: "editPerms", size: 1 };
  }
  if (word === "perms") {
    return {
      field: "matchPerms",
      size: !tokens[index + 1]?.quoted && /^match$/i.test(tokens[index + 1]?.value ?? "")
        ? 2
        : 1,
    };
  }
  if (editFields && word === "name") return { field: "name", size: 1 };
  if (editFields && word === "completed") return { field: "completed", size: 1 };
  if (
    word === "work" && !tokens[index + 1]?.quoted &&
    /^done$/i.test(tokens[index + 1]?.value ?? "")
  ) return { field: "done", size: 2 };
  return undefined;
}

function textOf(tokens: Token[]): string {
  return tokens.map((token) => token.value).join(" ").trim();
}

function parseLinks(tokens: Token[], allowBareDomain = false): string[] | undefined {
  if (!tokens.length) return undefined;
  const links: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index].value;
    if (token === ",") continue;
    if (token.startsWith("<")) {
      if (!/^<https?:\/\/[^>]+>$/i.test(token)) return undefined;
      token = token.slice(1, -1).split("|")[0];
    } else if (
      token.endsWith(",") && /^(?:<)?https?:\/\//i.test(tokens[index + 1]?.value ?? "")
    ) {
      token = token.slice(0, -1);
    }
    token = token.replaceAll("&amp;", "&");
    if (
      allowBareDomain &&
      /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#][^\s<>]*)?$/i.test(token)
    ) token = `https://${token}`;
    if (/[\s<>]/.test(token) || token.length > 1000) return undefined;
    try {
      const url = new URL(token);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return undefined;
    } catch {
      return undefined;
    }
    links.push(token);
  }
  return links.length ? [...new Set(links)] : undefined;
}

function parsePatch(tokens: Token[], start: number): TaskPatch | string {
  const patch: TaskPatch = {};
  let selfAssignment = false;
  let replacing = false;
  let index = start;
  while (index < tokens.length) {
    const operation = operationAt(tokens, index, replacing);
    if (!operation) {
      return `Unrecognised field '${
        tokens[index].value
      }'. Use assign, describe, p, due, link, viewPerms, editPerms, perms match, or edit.`;
    }
    index += operation.size;
    if (operation.field === "edit") {
      if (replacing) {
        return "Use edit once, followed by the fields and replacement values.";
      }
      if (index === tokens.length) {
        return "After edit, include a field and its replacement value, e.g. edit due 6/11/26 p 1.";
      }
      replacing = true;
      continue;
    }
    if (operation.field === "block" || operation.field === "requestFields") {
      const start = index;
      while (index < tokens.length) {
        const next = operationAt(tokens, index, replacing);
        if (next?.field === "block" || next?.field === "requestFields") break;
        // Field names also serve as commands. A following value starts a new edit.
        if (next && index + 1 < tokens.length && !operationAt(tokens, index + 1)) {
          const field = parseTaskCommand(`block ${tokens[index + 1].value}`);
          if (field.kind !== "update" || /^all$/i.test(tokens[index + 1].value)) break;
        }
        index++;
      }
      const restriction = parseTaskCommand(
        `${operation.field === "block" ? "block" : "requests"} ${
          textOf(tokens.slice(start, index))
        }`,
      );
      if (restriction.kind !== "update") {
        return "Choose task fields after block or request, e.g. block p due request link.";
      }
      const key = operation.field;
      patch[key] = [...new Set([...patch[key] ?? [], ...restriction.patch[key] ?? []])];
      if (patch.block?.some((field) => patch.requestFields?.includes(field))) {
        return "Choose either blocked or request-only for each field.";
      }
      continue;
    }
    const valueStart = index;
    while (index < tokens.length && !operationAt(tokens, index, replacing)) index++;
    const values = tokens.slice(valueStart, index);
    const value = textOf(values);
    if (operation.field === "matchPerms") {
      if (operation.size !== 2 || values.length) {
        return "Use perms match without a value to copy the current view permissions to edit permissions.";
      }
      if (patch.editPerms !== undefined || patch.set?.editPerms !== undefined) {
        return "Use either perms match or editPerms in one command, not both.";
      }
      patch.matchPerms = true;
      continue;
    }
    const keys: Partial<Record<Field, keyof TaskSet>> = {
      assign: "assignees",
      owners: "owners",
      describe: "description",
      phase: "phase",
      priority: "priority",
      due: "dueDate",
      link: "links",
      jiraLinks: "jiraLinks",
      githubLinks: "githubLinks",
      done: "completed",
      incomplete: "completed",
      completed: "completed",
      name: "name",
      viewPerms: "viewPerms",
      editPerms: "editPerms",
    };
    const key = keys[operation.field];
    if (key && Object.hasOwn(replacing ? patch : patch.set ?? {}, key)) {
      return `Use one operation style for ${key}; do not combine adding and replacing the same field in one command.`;
    }
    const target: TaskSet = replacing && key ? patch.set ??= {} : patch;
    switch (operation.field) {
      case "owners": {
        const owners = parseAssignees(value, true);
        if (
          !owners?.length || owners.length > 20 ||
          owners.some((id) => id !== "me" && !/^[UW]/.test(id))
        ) {
          return "Choose one or more people as task owners, or use owner me. A task must keep at least one owner.";
        }
        target.owners = [...new Set([...target.owners ?? [], ...owners])];
        break;
      }
      case "phase": {
        if (!value || value.length > 200) {
          return "Use a phase of 1–200 characters, e.g. phase In testing.";
        }
        target.phase = value;
        break;
      }
      case "assign": {
        const people = /^me$/i.test(value) ? [] : parseAssignees(value);
        if (!people) {
          return "After assign, select one or more people or teams from Slack's @ menu, use 'me' for yourself, or 'all'.";
        }
        if (
          (!people.length && target.assignees?.length) ||
          (people.length && selfAssignment)
        ) {
          return "Use your own Slack mention when combining yourself with other assignees; do not mix assign me or assign - with other assignment values in one command.";
        }
        selfAssignment ||= people.length === 0;
        target.assignees = [...new Set([...(target.assignees ?? []), ...people])];
        if (target.assignees.includes("all") && target.assignees.length > 1) {
          return "Use assign all by itself; do not combine all with people or teams.";
        }
        if (target.assignees.length > 20) {
          return "Assign at most 20 people or teams in one command.";
        }
        break;
      }
      case "describe": {
        if (!value) {
          return "Add description text after describe; quote text containing field words.";
        }
        target.description = [target.description, value].filter(Boolean).join("\n\n");
        if (target.description.length > 2000) {
          return "Keep the description to 2,000 characters or fewer.";
        }
        break;
      }
      case "priority": {
        const priority = values.length === 1 ? parsePriority(value) : undefined;
        if (!priority) {
          return "Priority must be a whole number from 1 (highest) to 5 (lowest), e.g. p 1.";
        }
        if (target.priority !== undefined && target.priority !== priority) {
          return "Use one priority value per command; conflicting repeated values are not allowed.";
        }
        target.priority = priority;
        break;
      }
      case "due": {
        const dueDate = value === "-"
          ? null
          : values.length
          ? parseDueDate(value) ?? value
          : undefined;
        if (dueDate === undefined) {
          return "After due, enter a date or description such as tomorrow, or use due - to clear it.";
        }
        if (target.dueDate !== undefined && target.dueDate !== dueDate) {
          return "Use one due date per command; conflicting repeated dates are not allowed.";
        }
        target.dueDate = dueDate;
        break;
      }
      case "jiraLinks":
      case "githubLinks":
      case "link": {
        const links = parseLinks(values, operation.field === "githubLinks");
        if (!links) {
          return "After link, include one or more valid http:// or https:// URLs, each at most 1,000 characters.";
        }
        const field = operation.field === "link" ? "links" : operation.field;
        target[field] = [...new Set([...(target[field] ?? []), ...links])];
        if (target[field]!.length > 10) {
          return "Add at most 10 different links in one command.";
        }
        break;
      }
      case "incomplete":
      case "done":
        if (values.length) {
          return "Use complete or incomplete without a value. Put other changes after their field keyword.";
        }
        if (
          target.completed !== undefined &&
          target.completed !== (operation.field !== "incomplete")
        ) return "Use one completed value per command.";
        target.completed = operation.field !== "incomplete";
        break;
      case "name":
        if (!value || value.length > 200) {
          return "After edit name, include a task name of 1–200 characters; quote names containing field words.";
        }
        if (target.name !== undefined && target.name !== value) {
          return "Use one replacement name per command.";
        }
        target.name = value;
        break;
      case "completed": {
        const completed = values.length === 1 ? parseCompleted(value) : undefined;
        if (completed === undefined) {
          return "After edit completed, use yes/no or true/false.";
        }
        if (target.completed !== undefined && target.completed !== completed) {
          return "Use one completed value per command.";
        }
        target.completed = completed;
        break;
      }
      case "viewPerms":
      case "editPerms": {
        if (operation.field === "editPerms" && patch.matchPerms) {
          return "Use either perms match or editPerms in one command, not both.";
        }
        const permissions = value === "-" ? undefined : parseAssignees(value, true);
        if (!permissions?.length) {
          return "After access or viewPerms, use me, Slack mentions, or all.";
        }
        const combined = [
          ...new Set([...(target[operation.field] ?? []), ...permissions]),
        ];
        if (combined.includes("all") && combined.length > 1) {
          return "Use all by itself in a permission field; do not combine it with people or teams.";
        }
        if (combined.length > 20) {
          return "Choose at most 20 people or teams in each permission field.";
        }
        target[operation.field] = combined;
        break;
      }
      case "delete":
        return "Use delete on its own to delete the task, or delete followed only by field names to clear fields. Send edits separately.";
    }
  }
  return patch;
}

function numberValue(text: string): number | undefined {
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function parseClearFields(tokens: Token[]): TaskPatch | string {
  const aliases: Record<string, ClearField> = {
    assign: "assignees",
    assignee: "assignees",
    assignees: "assignees",
    describe: "description",
    descibe: "description",
    description: "description",
    phase: "phase",
    desc: "description",
    p: "priority",
    priority: "priority",
    urgency: "priority",
    due: "dueDate",
    link: "links",
    links: "links",
    jira: "jiraLinks",
    jiralinks: "jiraLinks",
    git: "githubLinks",
    github: "githubLinks",
    githublinks: "githubLinks",
    access: "editPerms",
    editaccess: "editPerms",
    complete: "completed",
    done: "completed",
    completed: "completed",
    viewperms: "viewPerms",
    editperms: "editPerms",
  };
  const clear: ClearField[] = [];
  for (const token of tokens) {
    const field = !token.quoted ? aliases[token.value.toLowerCase()] : undefined;
    if (!field) {
      return /^name$/i.test(token.value)
        ? "A task must keep its name. Use edit name followed by a new name."
        : "After delete, include only field names to clear, e.g. delete due p desc. Use delete alone to delete the whole task.";
    }
    if (!clear.includes(field)) clear.push(field);
  }
  return { clear };
}

type FilterQuery = Extract<TaskQuery, { kind: "filters" }>;
type ListTarget = NonNullable<FilterQuery["targets"]>[number];

function unwrapped(value: string): string | undefined {
  if (!value.includes("(") && !value.includes(")")) return value;
  return /^\([^()]+\)$/.test(value) ? value.slice(1, -1) : undefined;
}

function parseListFilters(text: string): TaskCommand {
  const tokens = tokenize(text);
  if (typeof tokens === "string") return invalid(tokens);
  if (!tokens.length) return { kind: "list", query: { kind: "all" } };
  const query: FilterQuery = { kind: "filters" };
  const targets: ListTarget[] = [];
  const addTarget = (target: ListTarget) => {
    if (!targets.some((item) => JSON.stringify(item) === JSON.stringify(target))) {
      targets.push(target);
    }
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.quoted) {
      return invalid(
        "Use list filters without quotes; select people and teams from Slack's @ menu.",
      );
    }
    const value = unwrapped(token.value);
    if (value === undefined) {
      return invalid(
        "Close parentheses around a priority or date, e.g. ls (1) or ls date (6/11/26).",
      );
    }
    const word = value.toLowerCase();
    if (word === "me") {
      addTarget({ kind: "me" });
      continue;
    }
    if (word === "team" || word === "teams") {
      const next = tokens[index + 1];
      const groups = next && !next.quoted ? parseTeams(next.value) : undefined;
      if (groups?.length === 1) {
        addTarget({ kind: "team", teamId: groups[0] });
        index++;
      } else addTarget({ kind: "my-teams" });
      continue;
    }
    const people = parseAssignees(token.value);
    if (people?.length === 1 && people[0] !== "all") {
      addTarget(
        /^S/.test(people[0])
          ? { kind: "team", teamId: people[0] }
          : { kind: "user", userId: people[0] },
      );
      continue;
    }
    if (word === "soon") {
      if (query.dueDate !== undefined) {
        return invalid("Use either soon or an exact date in one list command, not both.");
      }
      query.soon = true;
      continue;
    }
    if (word === "date" || word === "due" || value.includes("/")) {
      const next = word === "date" || word === "due" ? tokens[++index] : token;
      const dateText = next && !next.quoted ? unwrapped(next.value) : undefined;
      const dueDate = dateText === undefined ? undefined : parseDueDate(dateText);
      if (!dueDate) {
        return invalid(
          "Use a valid due date in day/month/year format, e.g. ls date 6/11/26.",
        );
      }
      if (query.soon) {
        return invalid("Use either soon or an exact date in one list command, not both.");
      }
      if (query.dueDate !== undefined && query.dueDate !== dueDate) {
        return invalid(
          "Use one exact date per list command; conflicting dates are not allowed.",
        );
      }
      query.dueDate = dueDate;
      continue;
    }
    let priorityText = value;
    if (["p", "priority", "urgency"].includes(word)) {
      const next = tokens[++index];
      priorityText = next && !next.quoted ? unwrapped(next.value) ?? "" : "";
    } else {
      const attached = /^(?:p|priority|urgency)(\d+)$/i.exec(value);
      if (attached) priorityText = attached[1];
      else if (!/^\d+$/.test(value)) {
        return invalid(
          `Unrecognised list filter '${token.value}'. Use me, @person, @team, team, priority 1, date 6/11/26, or soon.`,
        );
      }
    }
    const priority = parsePriority(priorityText);
    if (!priority) return invalid("Priority must be a whole number from 1 to 5.");
    if (query.priority !== undefined && query.priority !== priority) {
      return invalid(
        "Use one priority per list command; conflicting priorities are not allowed.",
      );
    }
    query.priority = priority;
  }
  query.targets = targets.length ? targets : [{ kind: "me" }];
  return { kind: "list", query };
}

function parseList(command: string): TaskCommand {
  const tokens = tokenize(command);
  const isStatus = (token: Token) => !token.quoted && /^complete$/i.test(token.value);
  if (Array.isArray(tokens) && tokens.some(isStatus)) {
    const parsed = parseList(
      tokens.filter((token) => !isStatus(token)).map((token) =>
        token.quoted ? JSON.stringify(token.value) : token.value
      ).join(" "),
    );
    if (parsed.kind === "list" && parsed.query.completed === false) {
      return invalid("Use one completion filter per list command.");
    }
    return parsed.kind === "list"
      ? { ...parsed, query: { ...parsed.query, completed: true } }
      : parsed;
  }
  if (/^ls\s+(?:tasks\s+)?collab$/i.test(command)) {
    return { kind: "list", query: { kind: "collaborator" } };
  }
  const single = /^ls\s+task\s+([\s\S]+)$/i.exec(command);
  if (single) {
    let selector = single[1].trim();
    if (/^[+-]?\d+$/.test(selector)) {
      const number = numberValue(selector);
      return number
        ? { kind: "list", query: { kind: "number", number } }
        : invalid("Task numbers must be positive whole numbers.");
    }
    selector = selector.replace(/^\*(.*)\*$/, "$1").trim();
    if (
      (selector.startsWith('"') && selector.endsWith('"')) ||
      (selector.startsWith("'") && selector.endsWith("'"))
    ) selector = selector.slice(1, -1).trim();
    return selector
      ? { kind: "list", query: { kind: "name", name: selector } }
      : invalid("Provide a task number or name.");
  }
  if (/^ls\s+task$/i.test(command)) {
    return invalid("Provide a task number or name after ls task.");
  }
  const many = /^ls\s+tasks(?:\s+([\s\S]+))?$/i.exec(command);
  if (!many) return parseListFilters(command.replace(/^ls(?:\s+|$)/i, ""));
  const filter = many[1]?.trim();
  if (!filter) return { kind: "list", query: { kind: "all" } };
  const teams = parseTeams(filter.replace(/^team\s+/i, ""));
  if (teams?.length === 1) {
    return { kind: "list", query: { kind: "team", teamId: teams[0] } };
  }
  const completedMatch = /^completed\s+(\S+)$/i.exec(filter);
  if (completedMatch) {
    const completed = parseCompleted(completedMatch[1]);
    return completed === undefined
      ? invalid("Completed must be yes/no or true/false.")
      : { kind: "list", query: { kind: "completed", completed } };
  }
  const people = parseAssignees(filter);
  if (people?.length === 1 && /^[UW]/.test(people[0])) {
    return { kind: "list", query: { kind: "assignee", userId: people[0] } };
  }
  return parseListFilters(filter);
}

export function parseTaskCommand(text: string): TaskCommand {
  const command = text.trim().replace(/^ls(?=<@|@)/i, "ls ").replace(
    /^tasks\s+ls(?=\s|$)/i,
    "ls tasks",
  )
    .replace(/^#(\d+)(?=\s|$)/, "$1")
    .replace(/^\((\d+)\)(?=\s|$)/, "$1");
  if (command === "?") return { kind: "help", topic: "general" };
  if (/^(space|clear)$/i.test(command)) return { kind: "space" };
  const restrictionView = /^(?:(\d+)\s+)?view\s+(blocked|requests?)$/i.exec(command);
  if (restrictionView) {
    const number = restrictionView[1] ? numberValue(restrictionView[1]) : undefined;
    if (restrictionView[1] && !number) return invalid("Use a valid task number.");
    return {
      kind: "restrictions",
      ...(number ? { number } : {}),
      mode: /^blocked$/i.test(restrictionView[2]) ? "blocked" : "requests",
    };
  }
  if (/^close$/i.test(command)) return { kind: "close" };
  if (/^ls\s+collab$/i.test(command)) {
    return { kind: "list", query: { kind: "collaborator" } };
  }
  const participation = /^(?:(\d+)\s+)?(collab|approve|deny)\s+([\s\S]+)$/i.exec(command);
  if (participation) {
    const number = participation[1] ? numberValue(participation[1]) : undefined;
    if (participation[1] && !number) return invalid("Use a valid task number.");
    const word = participation[2].toLowerCase(), value = participation[3].trim();
    if (word === "collab") {
      if (/^(accept|reject(?:\s+[\s\S]+)?)$/i.test(value)) {
        return {
          kind: "collaboration-response",
          ...(number ? { number } : {}),
          accept: /^accept(?:\s|$)/i.test(value),
          ...(/^reject\s/i.test(value) ? { note: value.replace(/^reject\s+/i, "") } : {}),
        };
      }
      const users = parseAssignees(value);
      if (!users?.length || users.some((id) => !/^[UW]/.test(id))) {
        return invalid(
          "Use collab followed by one or more Slack people mentions, or collab accept / collab reject.",
        );
      }
      return { kind: "collaborate", ...(number ? { number } : {}), users };
    }
    const request = /^(complete|incomplete|reopen|done|delete)(?:\s+([\s\S]+))?$/i.exec(
      value,
    );
    if (!request) {
      return invalid(
        "Use approve complete, approve delete, deny complete, or deny delete in the task thread.",
      );
    }
    const tail = request[2]?.trim();
    const explicitId = tail && /^([CDG][A-Z0-9]+:\d+\.\d+)(?:\s+([\s\S]+))?$/.exec(tail);
    if (word === "approve" && tail && /\s/.test(tail)) {
      return invalid(
        "Use one request ID after approve, or omit it for the only pending request.",
      );
    }
    return {
      kind: "approval-response",
      ...(number ? { number } : {}),
      kindOfAction: /^delete$/i.test(request[1])
        ? "delete"
        : /^(incomplete|reopen)$/i.test(request[1])
        ? "incomplete"
        : "complete",
      approve: word === "approve",
      ...(word === "approve" && tail ? { requestId: tail } : {}),
      ...(word === "deny" && explicitId ? { requestId: explicitId[1] } : {}),
      ...(word === "deny" && (explicitId ? explicitId[2] : tail)
        ? { note: (explicitId ? explicitId[2] : tail)!.replace(/^"([\s\S]*)"$/, "$1") }
        : {}),
    };
  }
  if (/^(?:[0-9]+\s+)?delete\s+all(?:\s|$)/i.test(command)) {
    return invalid(
      "Bulk deletion has been removed. Use delete in a task thread or 123 delete to delete one task.",
    );
  }
  const fieldRequest = /^(?:(\d+)\s+)?(requests?|remove\s+requests?)(?:\s+([\s\S]+))?$/i
    .exec(
      command,
    );
  if (fieldRequest) {
    const number = fieldRequest[1] ? numberValue(fieldRequest[1]) : undefined;
    if (fieldRequest[1] && !number) return invalid("Use a valid task number.");
    const aliases: Record<string, TaskField> = {
      name: "name",
      owner: "owners",
      owners: "owners",
      assign: "assignees",
      assignee: "assignees",
      assignees: "assignees",
      desc: "description",
      describe: "description",
      description: "description",
      phase: "phase",
      p: "priority",
      priority: "priority",
      due: "dueDate",
      duedate: "dueDate",
      link: "links",
      links: "links",
      jira: "jiraLinks",
      jiralinks: "jiraLinks",
      git: "githubLinks",
      github: "githubLinks",
      githublinks: "githubLinks",
      complete: "completed",
      completed: "completed",
      viewperms: "viewPerms",
      access: "editPerms",
      editperms: "editPerms",
    };
    const removing = /^remove\s+requests?$/i.test(fieldRequest[2]);
    const words = (fieldRequest[3] ?? "").trim().split(/[\s,]+/).filter(Boolean);
    const fields =
      (removing && !words.length) || (words.length === 1 && /^all$/i.test(words[0]))
        ? [...TASK_FIELDS]
        : words.map((word) => aliases[word.toLowerCase()]);
    if (!fields.length || fields.some((field) => !field)) {
      return invalid("Choose fields to request, e.g. requests link due.");
    }
    const allFields = removing &&
      (!words.length || (words.length === 1 && /^all$/i.test(words[0])));
    if (removing && !allFields && fields.includes("owners")) {
      return invalid(
        "Owners must remain request-only. Use block owners to prevent requests.",
      );
    }
    return {
      kind: "update",
      ...(number ? { number } : {}),
      patch: {
        [
          !removing ? "requestFields" : "unrequestFields"
        ]: [...new Set(fields as TaskField[])].filter((field) =>
          !removing || field !== "owners"
        ),
        ...(allFields ? { keptOwnerRequests: true } : {}),
      },
    };
  }
  const blocking = /^(?:(\d+)\s+)?(block|unblock|remove\s+block)(?:\s+([\s\S]+))?$/i.exec(
    command,
  );
  if (blocking) {
    const number = blocking[1] ? numberValue(blocking[1]) : undefined;
    if (blocking[1] && !number) return invalid("Use a valid task number.");
    const aliases: Record<string, TaskField> = {
      assign: "assignees",
      owner: "owners",
      owners: "owners",
      assignee: "assignees",
      desc: "description",
      describe: "description",
      p: "priority",
      due: "dueDate",
      link: "links",
      jira: "jiraLinks",
      git: "githubLinks",
      github: "githubLinks",
      complete: "completed",
      incomplete: "completed",
      reopen: "completed",
      access: "editPerms",
      viewperms: "viewPerms",
      editperms: "editPerms",
    };
    const fields = /^all$/i.test((blocking[3] ?? "").trim())
      ? [...TASK_FIELDS]
      : (blocking[3] ?? "").trim().split(/[\s,]+/).map((word) =>
        aliases[word.toLowerCase()] ??
          TASK_FIELDS.find((field) => field.toLowerCase() === word.toLowerCase())
      );
    if (!fields.length || fields.some((field) => !field)) {
      return invalid("Choose task fields, e.g. block p due desc, or unblock p.");
    }
    return {
      kind: "update",
      ...(number ? { number } : {}),
      patch: {
        [/^block$/i.test(blocking[2]) ? "block" : "unblock"]: [...new Set(fields)],
      },
    };
  }
  if (/^task\s+\?$/i.test(command)) return { kind: "help", topic: "create" };
  if (/^ls(?:\s+tasks?)?\s+\?$/i.test(command)) return { kind: "help", topic: "list" };
  if (/^ls(?:\s|$)/i.test(command)) return parseList(command);
  const tokens = tokenize(command);
  if (typeof tokens === "string") return invalid(tokens);
  if (!tokens.length) return { kind: "unknown" };
  if (!tokens[0].quoted && /^task$/i.test(tokens[0].value)) {
    let end = 1;
    while (
      end < tokens.length &&
      (/^[A-Z]/.test(tokens[end].value) || !operationAt(tokens, end))
    ) end++;
    const name = textOf(tokens.slice(1, end));
    if (tokens.slice(1, end).some((token) => !token.quoted && token.value === ".")) {
      return invalid(
        "Use field keywords instead of the old dotted format, e.g. task Errands assign @person describe text p 2 due 6/11/26.",
      );
    }
    if (!name) {
      return invalid(
        'A task needs a name immediately after task. Quote names containing field words, e.g. task "Review due dates".',
      );
    }
    if (name.length > 200) {
      return invalid("Keep the task name to 200 characters or fewer.");
    }
    const patch = parsePatch(tokens, end);
    if (typeof patch !== "string" && patch.set) {
      return invalid(
        "Use field values directly when creating a task; use edit in its thread after creation.",
      );
    }
    return typeof patch === "string" ? invalid(patch) : { kind: "create", name, patch };
  }
  let start = 0;
  let number: number | undefined;
  if (!tokens[0].quoted && /^[+-]?\d+$/.test(tokens[0].value)) {
    number = numberValue(tokens[0].value);
    if (!number) return invalid("Task numbers must be positive whole numbers.");
    start = 1;
    if (start === tokens.length) {
      return invalid("Add a change after the task number, e.g. 123 complete.");
    }
  } else if (
    !operationAt(tokens, 0) &&
    !/^(accept|reject|delegate|reassign|print)$/i.test(tokens[0].value)
  ) return { kind: "unknown" };
  if (!tokens[start].quoted && /^print$/i.test(tokens[start].value)) {
    return tokens.length === start + 1
      ? { kind: "print", ...(number ? { number } : {}) }
      : invalid("Use print by itself, or put a task number before print.");
  }
  if (
    !tokens[start].quoted &&
    /^(accept|reject|delegate|reassign)$/i.test(tokens[start].value)
  ) {
    const word = tokens[start].value.toLowerCase();
    const kind = word === "reassign"
      ? "delegate"
      : word as "accept" | "reject" | "delegate";
    if (kind !== "delegate" && tokens.length !== start + 1) {
      return invalid("Use accept or reject without a value.");
    }
    const assignees = kind === "delegate"
      ? parseAssignees(textOf(tokens.slice(start + 1)))
      : undefined;
    if (kind === "delegate" && (!assignees?.length || assignees.includes("all"))) {
      return invalid("Choose a person or team after delegate.");
    }
    return {
      kind: "response",
      ...(number ? { number } : {}),
      decision: { kind, ...(assignees ? { assignees } : {}) },
    };
  }
  if (!tokens[start].quoted && /^delete$/i.test(tokens[start].value)) {
    if (tokens.length === start + 1) {
      return { kind: "delete", ...(number ? { number } : {}) };
    }
    const patch = parseClearFields(tokens.slice(start + 1));
    return typeof patch === "string" ? invalid(patch) : {
      kind: "update",
      ...(number ? { number } : {}),
      patch,
    };
  }
  const patch = parsePatch(tokens, start);
  return typeof patch === "string"
    ? invalid(patch)
    : { kind: "update", ...(number ? { number } : {}), patch };
}
