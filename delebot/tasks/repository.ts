import { TasksDatastore } from "../db.ts";
import { taskNumber } from "./service.ts";
import {
  canAccessTask,
  isTaskAssignees,
  isTaskPermissions,
  isTaskTeams,
} from "./access.ts";
import { type Task, TASK_FIELDS, type TaskAccess } from "./models.ts";
import { validateAssignmentTree } from "./assignment_tree.ts";
import { parseParticipation } from "./participation.ts";
import { deletedTask } from "./lifecycle.ts";
import { isSlackConnectionFailure, retrySlack } from "../slack/retry.ts";

function workflowState(
  value: unknown,
): Pick<
  Task,
  | "assignmentTree"
  | "assignmentEventNodes"
  | "participation"
  | "blockedFields"
  | "requestFields"
> {
  if (value === undefined) return {};
  if (typeof value !== "string") throw new Error("Invalid task workflow state.");
  const state = JSON.parse(value);
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("Invalid task workflow state.");
  }
  if (
    state.requestFields !== undefined &&
    (!Array.isArray(state.requestFields) ||
      !state.requestFields.every((field: unknown) =>
        TASK_FIELDS.includes(field as typeof TASK_FIELDS[number])
      ))
  ) {
    throw new Error("Invalid request-only task fields.");
  }
  if (
    state.blockedFields !== undefined &&
    (!Array.isArray(state.blockedFields) ||
      !state.blockedFields.every((field: unknown) =>
        TASK_FIELDS.includes(field as typeof TASK_FIELDS[number])
      ))
  ) throw new Error("Invalid blocked task fields.");
  if (
    state.assignmentEventNodes !== undefined &&
    (!state.assignmentEventNodes || typeof state.assignmentEventNodes !== "object" ||
      Array.isArray(state.assignmentEventNodes) ||
      !Object.values(state.assignmentEventNodes).every((keys) =>
        Array.isArray(keys) &&
        keys.every((key) => typeof key === "string" && /^n\d+:\d+$/.test(key))
      ))
  ) throw new Error("Invalid assignment event bindings.");
  return {
    ...(state.requestFields
      ? { requestFields: [...new Set(state.requestFields)] as Task["requestFields"] }
      : {}),
    ...(state.blockedFields
      ? { blockedFields: [...new Set(state.blockedFields)] as Task["blockedFields"] }
      : {}),
    ...(state.assignmentTree
      ? { assignmentTree: validateAssignmentTree(state.assignmentTree) }
      : {}),
    ...(state.assignmentEventNodes
      ? { assignmentEventNodes: state.assignmentEventNodes }
      : {}),
    ...(state.participation
      ? { participation: parseParticipation(state.participation) }
      : {}),
  };
}

export interface TaskRepository {
  findBySource(channelId: string, messageTs: string): Promise<Task | null>;

  findById(id: string): Promise<Task | null>;
  findByNumber?(
    number: number,
    access: TaskAccess,
    includeDeleted?: boolean,
  ): Promise<Task[]>;
  findInThread(
    channelId: string,
    threadTs: string,
    includeDeleted?: boolean,
  ): Promise<Task[]>;
  save(task: Task): Promise<void>;
  delete(task: Task): Promise<void>;
  list(access: TaskAccess, includeDeleted?: boolean): Promise<Task[]>;
  referencedTeamIds(): Promise<string[]>;
}

export class TaskReferenceError extends Error {}

export class TaskStorageError extends Error {
  constructor(readonly operation: "read" | "save", readonly code: string) {
    super(`Cannot ${operation} task: ${/^[a-z_]+$/.test(code) ? code : "unknown_error"}`);
    this.name = "TaskStorageError";
  }
}

// Distinguish malformed persisted data from failed Slack reads. Reset may clear
// the former; authentication, permissions and network failures must still pause.
export class TaskRecordError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TaskRecordError";
  }
}

function recordError(error: unknown): Error {
  if (error instanceof TaskRecordError || error instanceof TaskStorageError) return error;
  return new TaskRecordError(error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

interface DatastoreResult {
  ok: boolean;
  error?: string;
  item?: Record<string, unknown>;
  items?: Record<string, unknown>[];
  next_cursor?: string;
  response_metadata?: { next_cursor?: string; warnings?: string[]; messages?: string[] };
}

export interface DatastoreClient {
  apps: {
    datastore: {
      get(args: { datastore: string; id: string }): Promise<DatastoreResult>;
      put(args: {
        datastore: string;
        item: Record<string, unknown>;
      }): Promise<DatastoreResult>;
      query(args: {
        datastore: string;
        expression: string;
        expression_attributes: Record<string, string>;
        expression_values: Record<string, string | number>;
        limit: number;
        cursor?: string;
      }): Promise<DatastoreResult>;
    };
  };
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.trim().length > 0);
}

function isDueDate(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function fromRecord(row: Record<string, unknown>): Task {
  try {
    return parseRecord(row);
  } catch (error) {
    throw recordError(error);
  }
}

function parseRecord(row: Record<string, unknown>): Task {
  if (!Number.isSafeInteger(row.number) || (row.number as number) < 1) {
    throw new Error("Task datastore contains an invalid record.");
  }
  if (row.number_text !== undefined) {
    if (
      typeof row.number_text !== "string" || !/^[1-9][0-9]*$/.test(row.number_text) ||
      !Number.isSafeInteger(Number(row.number_text))
    ) throw new Error("Invalid task number.");
    row = { ...row, number: Number(row.number_text) };
  }
  const teams = row.teams === undefined ? [] : row.teams;
  const assignmentBased = row.assignment_version === 2;
  const assignees = assignmentBased ? row.assigned_to : row.assignees;
  const completed = row.completed === undefined
    ? row.status === "completed"
    : row.completed;
  const priority = row.priority ?? row.urgency ?? null;
  const dueDate = row.due_date === "" || row.due_date === undefined ? null : row.due_date;
  const strings = [
    "id",
    "name",
    "created_by",
    "created_at",
    "channel_id",
    "message_ts",
  ];
  if (
    !strings.every((key) => typeof row[key] === "string" && row[key].trim()) ||
    !Number.isSafeInteger(row.number) || (row.number as number) < 1 ||
    (priority !== null &&
      (!Number.isInteger(priority) || (priority as number) < 1 ||
        (priority as number) > 5)) ||
    typeof row.description !== "string" ||
    (row.owners !== undefined &&
      (!stringArray(row.owners) || row.owners.length < 1 || row.owners.length > 20 ||
        row.owners.some((id) => !/^[UW][A-Z0-9]+$/.test(id)))) ||
    (row.phase !== undefined &&
      (typeof row.phase !== "string" || row.phase.length > 200)) ||
    !stringArray(row.links) || !stringArray(row.assignees) ||
    (row.jira_links !== undefined && !stringArray(row.jira_links)) ||
    (row.github_links !== undefined && !stringArray(row.github_links)) ||
    (assignmentBased && !isTaskAssignees(assignees)) ||
    (row.assignment_version !== undefined && !assignmentBased) ||
    (row.assigned_to !== undefined && !assignmentBased) ||
    typeof completed !== "boolean" ||
    (row.deleted !== undefined && typeof row.deleted !== "boolean") ||
    (row.deleted_by !== undefined &&
      (typeof row.deleted_by !== "string" || !/^[UW][A-Z0-9]+$/.test(row.deleted_by))) ||
    (row.view_perms !== undefined && !isTaskPermissions(row.view_perms)) ||
    (row.edit_perms !== undefined && !isTaskPermissions(row.edit_perms)) ||
    (row.thread_ts !== undefined &&
      (typeof row.thread_ts !== "string" || !row.thread_ts.trim())) ||
    !isTaskTeams(teams) ||
    (dueDate !== null && !isDueDate(dueDate)) ||
    Number.isNaN(Date.parse(row.created_at as string)) ||
    !["open", "completed"].includes(row.status as string) ||
    (completed !== (row.status === "completed")) ||
    row.id !== `${row.channel_id}:${row.message_ts}`
  ) {
    throw new Error("Task datastore contains an invalid record.");
  }
  if (assignmentBased) {
    const expectedTeams = (assignees as string[]).filter((id) =>
      /^S/.test(id) || id === "all"
    );
    if (
      JSON.stringify([...new Set(teams)].sort()) !==
        JSON.stringify([...new Set(expectedTeams)].sort())
    ) {
      throw new Error("Task datastore contains an invalid assignment policy.");
    }
  }
  return {
    id: row.id as string,
    ...workflowState(row.workflow_state),
    number: row.number as number,
    name: row.name as string,
    owners: row.owners === undefined
      ? [row.created_by as string]
      : [...row.owners as string[]],
    links: [...row.links],
    ...(row.jira_links === undefined
      ? {}
      : { jiraLinks: [...row.jira_links as string[]] }),
    ...(row.github_links === undefined
      ? {}
      : { githubLinks: [...row.github_links as string[]] }),
    ...(row.assignment_responses === undefined
      ? {}
      : { assignmentResponses: parseResponses(row.assignment_responses) }),
    assignees: [...assignees as string[]],
    assignmentBased,
    completed,
    ...(row.deleted === undefined ? {} : { deleted: row.deleted as boolean }),
    ...(typeof row.deleted_by === "string" ? { deletedBy: row.deleted_by } : {}),
    ...(row.view_perms === undefined
      ? {}
      : { viewPerms: [...row.view_perms as string[]] }),
    ...(row.edit_perms === undefined
      ? {}
      : { editPerms: [...row.edit_perms as string[]] }),
    description: row.description as string,
    phase: completed ? "Complete" : row.phase as string | undefined ?? "",
    dueDate: dueDate as string | null,
    priority: priority as Task["priority"],
    teams: [...teams],
    createdBy: row.created_by as string,
    createdAt: row.created_at as string,
    channelId: row.channel_id as string,
    messageTs: row.message_ts as string,
    threadTs: typeof row.thread_ts === "string" && row.thread_ts
      ? row.thread_ts
      : row.message_ts as string,
    ...(row.applied_events === undefined
      ? {}
      : { appliedEvents: parseAppliedEvents(row.applied_events) }),
    ...(row.assignment_events === undefined
      ? {}
      : { assignmentEvents: parseAssignmentEvents(row.assignment_events) }),
    status: row.status as Task["status"],
  };
}

async function restoreLegacyNumber(
  row: Record<string, unknown>,
  task: Task,
): Promise<Task> {
  try {
    if (row.number_text === undefined && task.number > 1_000_000_000_000) {
      const original = await taskNumber(task.channelId, task.messageTs);
      if (Math.abs(original - task.number) < 1000) task.number = original;
    }
    return task;
  } catch (error) {
    throw recordError(error);
  }
}

function parseResponses(value: unknown): NonNullable<Task["assignmentResponses"]> {
  if (typeof value !== "string") throw new Error("Invalid assignment responses.");
  const parsed = JSON.parse(value);
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
    !Object.entries(parsed).every(([id, raw]) => {
      const entry = raw as {
        status?: unknown;
        delegatedTo?: unknown;
        returnTo?: unknown;
        returnedBy?: unknown;
        note?: unknown;
      };
      return /^[UWS][A-Z0-9]+$/.test(id) && entry && typeof entry === "object" &&
        ["pending", "accepted", "rejected", "delegated"].includes(
          entry.status as string,
        ) && (entry.delegatedTo === undefined || isTaskAssignees(entry.delegatedTo)) &&
        (entry.returnTo === undefined ||
          (Array.isArray(entry.returnTo) &&
            entry.returnTo.every((parent) =>
              typeof parent === "string" && /^[UW][A-Z0-9]+$/.test(parent)
            ) &&
            new Set(entry.returnTo).size === entry.returnTo.length)) &&
        (entry.note === undefined ||
          (typeof entry.note === "string" && entry.note.length <= 2000)) &&
        (entry.returnedBy === undefined ||
          (typeof entry.returnedBy === "string" &&
            /^[UW][A-Z0-9]+$/.test(entry.returnedBy)));
    })
  ) throw new Error("Invalid assignment responses.");
  return parsed;
}

function parseAppliedEvents(value: unknown): string[] {
  if (!stringArray(value)) throw new Error("Invalid applied task events.");
  return [...value];
}
function parseAssignmentEvents(value: unknown): Record<string, string[]> {
  if (typeof value !== "string") throw new Error("Invalid assignment events.");
  const parsed = JSON.parse(value);
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
    !Object.values(parsed).every((ids) =>
      Array.isArray(ids) &&
      ids.every((id) => typeof id === "string" && /^(all|[UWS][A-Z0-9]+)$/.test(id))
    )
  ) {
    throw new Error("Invalid assignment events.");
  }
  return parsed;
}

function toRecord(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    ...((task.assignmentTree || task.participation || task.assignmentEventNodes ||
        task.blockedFields || task.requestFields)
      ? {
        workflow_state: JSON.stringify({
          assignmentTree: task.assignmentTree,
          blockedFields: task.blockedFields,
          requestFields: task.requestFields,
          participation: task.participation,
          assignmentEventNodes: task.assignmentEventNodes,
        }),
      }
      : {}),
    number: task.number,
    number_text: String(task.number),
    name: task.name,
    owners: task.owners ?? [task.createdBy],
    links: task.links,
    ...(task.jiraLinks === undefined ? {} : { jira_links: task.jiraLinks }),
    ...(task.githubLinks === undefined ? {} : { github_links: task.githubLinks }),
    ...(task.assignmentResponses === undefined
      ? {}
      : { assignment_responses: JSON.stringify(task.assignmentResponses) }),
    assignees: task.assignees.filter((id) => /^[UW]/.test(id)),
    ...(task.assignmentBased
      ? { assigned_to: task.assignees, assignment_version: 2 }
      : {}),
    completed: task.completed,
    ...(task.deleted === undefined ? {} : { deleted: task.deleted }),
    ...(task.deletedBy ? { deleted_by: task.deletedBy } : {}),
    ...(task.viewPerms === undefined ? {} : { view_perms: task.viewPerms }),
    ...(task.editPerms === undefined ? {} : { edit_perms: task.editPerms }),
    description: task.description,
    phase: task.completed ? "Complete" : task.phase ?? "",
    due_date: task.dueDate ?? "",
    ...(task.priority === null
      ? {}
      : { priority: task.priority, urgency: task.priority }),
    teams: task.teams,
    created_by: task.createdBy,
    created_at: task.createdAt,
    channel_id: task.channelId,
    message_ts: task.messageTs,
    thread_ts: task.threadTs,
    ...(task.appliedEvents ? { applied_events: task.appliedEvents } : {}),
    ...(task.assignmentEvents
      ? { assignment_events: JSON.stringify(task.assignmentEvents) }
      : {}),
    status: task.status,
  };
}

export class SlackTaskRepository implements TaskRepository {
  constructor(private readonly client: DatastoreClient) {}

  async referencedTeamIds(): Promise<string[]> {
    const teams = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.client.apps.datastore.query({
        datastore: TasksDatastore.name,
        expression:
          "(attribute_exists(#teams) AND size(#teams) >= :zero) OR (attribute_exists(#view) AND size(#view) >= :zero) OR (attribute_exists(#edit) AND size(#edit) >= :zero)",
        expression_attributes: {
          "#teams": "teams",
          "#view": "view_perms",
          "#edit": "edit_perms",
        },
        expression_values: { ":zero": 0 },
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok || !Array.isArray(result.items)) {
        throw new TaskReferenceError(
          `Cannot read task team references: ${result.error ?? "invalid_response"}`,
        );
      }
      for (const row of result.items) {
        if (row.deleted === true) continue;
        for (
          const [field, valid] of [["teams", isTaskTeams], [
            "view_perms",
            isTaskPermissions,
          ], ["edit_perms", isTaskPermissions]] as const
        ) {
          if (row[field] === undefined) continue;
          if (!valid(row[field])) {
            throw new TaskReferenceError("Invalid task team policy.");
          }
          for (const id of row[field] as string[]) if (/^S/.test(id)) teams.add(id);
        }
      }
      cursor = result.next_cursor || result.response_metadata?.next_cursor || undefined;
      if (cursor && cursors.has(cursor)) {
        throw new TaskReferenceError("Repeated task team cursor.");
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return [...teams];
  }

  async findBySource(channelId: string, messageTs: string): Promise<Task | null> {
    const result = await retrySlack("tasks.get", () =>
      this.client.apps.datastore.get({
        datastore: TasksDatastore.name,
        id: `${channelId}:${messageTs}`,
      })).catch((error) => {
        throw new TaskStorageError(
          "read",
          isSlackConnectionFailure(error) ? String(error.code) : "network_error",
        );
      });
    if (!result.ok) {
      throw new TaskStorageError("read", result.error ?? "unknown_error");
    }
    if (!result.item || Object.keys(result.item).length === 0) return null;
    const task = await restoreLegacyNumber(result.item, fromRecord(result.item));
    if (task.channelId !== channelId || task.messageTs !== messageTs) {
      throw new TaskRecordError("Task datastore returned a task from another message.");
    }
    return task;
  }

  async findById(id: string): Promise<Task | null> {
    const match = /^([^:]+):([^:]+)$/.exec(id);
    if (!match) throw new TaskRecordError("Invalid task reference.");
    return await this.findBySource(match[1], match[2]);
  }

  async findByNumber(
    number: number,
    access: TaskAccess,
    includeDeleted = false,
  ): Promise<Task[]> {
    const tasks: Task[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.client.apps.datastore.query({
        datastore: TasksDatastore.name,
        expression:
          "#text = :text OR #number = :number OR (attribute_not_exists(#text) AND #number BETWEEN :low AND :high)",
        expression_attributes: { "#text": "number_text", "#number": "number" },
        expression_values: {
          ":text": String(number),
          ":number": number,
          ":low": number - 999,
          ":high": number + 999,
        },
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok || !Array.isArray(result.items)) {
        throw new TaskStorageError("read", result.error ?? "invalid_response");
      }
      for (const row of result.items) {
        const matches = row.number_text === String(number) || row.number === number ||
          row.number_text === undefined && typeof row.number === "number" &&
            number > 1_000_000_000_000 && Math.abs(row.number - number) < 1000;
        // Parse only matching records. A corrupt unrelated task must not prevent
        // a task-number delete or the retry of an already-deleted task.
        if (!matches) continue;
        const task = await restoreLegacyNumber(row, fromRecord(row));
        if (
          task.number === number &&
          canAccessTask(includeDeleted ? { ...task, deleted: false } : task, access)
        ) tasks.push(task);
      }
      cursor = result.next_cursor || result.response_metadata?.next_cursor || undefined;
      if (cursor && cursors.has(cursor)) {
        throw new TaskStorageError("read", "repeated_cursor");
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tasks;
  }

  async findInThread(
    channelId: string,
    threadTs: string,
    includeDeleted = false,
  ): Promise<Task[]> {
    const tasks: Task[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.client.apps.datastore.query({
        datastore: TasksDatastore.name,
        expression:
          "#channel = :channel AND (#thread = :thread OR (attribute_not_exists(#thread) AND #message = :thread))",
        expression_attributes: {
          "#channel": "channel_id",
          "#thread": "thread_ts",
          "#message": "message_ts",
        },
        expression_values: { ":channel": channelId, ":thread": threadTs },
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok || !Array.isArray(result.items)) {
        throw new Error("Cannot find tasks in this thread.");
      }
      for (const row of result.items) {
        const task = await restoreLegacyNumber(row, fromRecord(row));
        if (
          (includeDeleted || !task.deleted) && task.channelId === channelId &&
          task.threadTs === threadTs
        ) {
          tasks.push(task);
        }
      }
      cursor = result.next_cursor || result.response_metadata?.next_cursor || undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Repeated thread query cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tasks;
  }

  async save(task: Task): Promise<void> {
    const item = toRecord(task.deleted ? deletedTask(task) : task);
    fromRecord(item);
    const result = await retrySlack("tasks.put", () =>
      this.client.apps.datastore.put({
        datastore: TasksDatastore.name,
        item,
      })).catch((error) => {
        throw new TaskStorageError(
          "save",
          isSlackConnectionFailure(error) ? String(error.code) : "network_error",
        );
      });
    if (!result.ok) {
      throw new TaskStorageError("save", result.error ?? "unknown_error");
    }
  }

  async delete(task: Task): Promise<void> {
    await this.save({ ...task, deleted: true });
  }

  async list(access: TaskAccess, includeDeleted = false): Promise<Task[]> {
    const expressionValues: Record<string, string | number> = {
      ":all": "all",
      ":zero": 0,
      ":user": access.userId,
      ":version": 2,
    };
    const legacyPermissions = [
      "contains(#teams, :all)",
      "(#version = :version AND contains(#assigned, :user))",
      "(#version = :version AND #creator = :user)",
    ];
    const viewingPermissions = ["contains(#view, :all)", "contains(#view, :user)"];
    for (const [index, team] of [...new Set(access.teamIds)].entries()) {
      const parameter = `:team${index}`;
      expressionValues[parameter] = team;
      legacyPermissions.push(`contains(#teams, ${parameter})`);
      viewingPermissions.push(`contains(#view, ${parameter})`);
    }
    legacyPermissions.push(
      "((attribute_not_exists(#teams) OR size(#teams) = :zero) AND #creator = :user)",
    );
    const tasks: Task[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.client.apps.datastore.query({
        datastore: TasksDatastore.name,
        expression: `(${
          viewingPermissions.join(" OR ")
        }) OR contains(#owners, :user) OR (attribute_not_exists(#owners) AND #creator = :user) OR (attribute_not_exists(#view) AND (${
          legacyPermissions.join(" OR ")
        }))`,
        expression_attributes: {
          "#teams": "teams",
          "#creator": "created_by",
          "#version": "assignment_version",
          "#assigned": "assigned_to",
          "#view": "view_perms",
          "#owners": "owners",
        },
        expression_values: expressionValues,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok) {
        throw new Error(`Cannot list tasks: ${result.error ?? "unknown_error"}`);
      }
      if (!Array.isArray(result.items)) {
        throw new Error("Task datastore returned an invalid task list.");
      }
      for (const row of result.items) {
        const task = await restoreLegacyNumber(row, fromRecord(row));
        if (canAccessTask(includeDeleted ? { ...task, deleted: false } : task, access)) {
          tasks.push(task);
        }
      }
      cursor = result.next_cursor || result.response_metadata?.next_cursor || undefined;
      if (cursor) {
        if (seenCursors.has(cursor)) {
          throw new Error("Task datastore repeated a pagination cursor.");
        }
        seenCursors.add(cursor);
      }
    } while (cursor);
    return tasks;
  }
}
