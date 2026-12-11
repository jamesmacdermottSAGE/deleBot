import { DefineDatastore, Schema } from "deno-slack-sdk/mod.ts";
import type { SlackAPIClient } from "deno-slack-api/types.ts";
import type { Task, TaskAccess } from "../tasks/models.ts";
import type { TaskContext } from "../tasks/service.ts";
import type { TaskRepository } from "../tasks/repository.ts";
import { effectiveTaskViewPerms, isPublicTask, taskOwners } from "../tasks/access.ts";
import { deletedTask } from "../tasks/lifecycle.ts";
import { withKeyLock } from "../tasks/mutation.ts";
import { SlackTaskRepository, TaskStorageError } from "../tasks/repository.ts";
import { taskAccessLoader } from "./access_context.ts";
import { resolveWorkspace } from "./workspace.ts";
import { SlackDmContexts } from "./dm_context.ts";
import { delegationEndpoint, dispatchDelegation } from "./delegation_dispatch.ts";
import { replyBlocks, taskTitle } from "./messages.ts";
import type { MessageBlocks } from "./notifications.ts";
import { fieldRequestStatusText, requestStatusText } from "./participation_messages.ts";
import {
  type DeletionCopiesState,
  initDeletionCopies,
  observeDeletionCopies,
  suppressedDeletionCopies,
} from "./deletion_copies.ts";

export const MaintenanceDatastore = DefineDatastore({
  name: "task_maintenance",
  primary_key: "id",
  attributes: { id: { type: Schema.types.string }, state: { type: Schema.types.string } },
});

type Phase =
  | "mark"
  | "requests"
  | "copies"
  | "history"
  | "assignments"
  | "displays"
  | "notify"
  | "remove"
  | "sweep"
  | "finish"
  | "done";
export interface MaintenanceJob {
  version?: number;
  id: string;
  nonce: string;
  revision: number;
  kind: "delete";
  actorId: string;
  channelId: string;
  threadTs?: string;
  sourceTs: string;
  progressTs?: string;
  phase: Phase;
  taskId: string;
  recordId?: string;
  index: number;
  cursor?: string;
  pendingIds?: string[];
  disposableIds?: string[];
  exhausted?: boolean;
  visibility?: { taskId?: string; userId: string; groupIndex: number; allowed?: boolean };
  tasks: number;
  notifications: number;
  copies?: DeletionCopiesState;
  copyLimitReached?: boolean;
  suppressed?: string[];
  bulk?: { datastore: string; ids: string[]; pending: string[] };
  cleanedDisplays?: string[];
}
export interface MaintenanceSubmission {
  kind: "maintenance";
  jobId: string;
  nonce: string;
  revision: number;
}
type Result = { ok: boolean; error?: string };
export interface MaintenanceClient {
  apps: {
    datastore: {
      get(
        args: { datastore: string; id: string },
      ): Promise<Result & { item?: Record<string, unknown> }>;
      put(args: { datastore: string; item: Record<string, unknown> }): Promise<Result>;
      delete(args: { datastore: string; id: string }): Promise<Result>;
      bulkDelete?(args: { datastore: string; ids: string[] }): Promise<
        Result & { failed_items?: string[]; ids?: string[] }
      >;
      bulkGet?(args: { datastore: string; ids: string[] }): Promise<
        Result & {
          items?: Record<string, unknown>[];
          failed_items?: unknown[];
          ids?: string[];
        }
      >;
      query(
        args: {
          datastore: string;
          limit: number;
          cursor?: string;
          expression?: string;
          expression_attributes?: Record<string, string>;
          expression_values?: Record<string, string | number>;
        },
      ): Promise<
        Result & {
          items?: Record<string, unknown>[];
          next_cursor?: string;
          response_metadata?: { next_cursor?: string };
        }
      >;
    };
  };
  conversations: {
    open(args: { users: string }): Promise<Result & { channel?: { id?: string } }>;
  };
  chat: {
    postMessage(
      args: {
        channel: string;
        thread_ts?: string;
        text: string;
        blocks: MessageBlocks;
        client_msg_id?: string;
        unfurl_links: boolean;
        unfurl_media: boolean;
      },
    ): Promise<Result & { ts?: string }>;
    update(
      args: { channel: string; ts: string; text: string; blocks: MessageBlocks },
    ): Promise<Result>;
    delete(args: { channel: string; ts: string }): Promise<Result>;
  };
}
export interface MaintenanceDependencies {
  client: MaintenanceClient;
  repository: TaskRepository;
  loadAccess(task: Task, user: string): Promise<TaskAccess>;
  checkTeamMembership?(task: Task, group: string, user: string): Promise<boolean>;
  dispatch(
    submission: MaintenanceSubmission,
    channel: string,
    user: string,
  ): Promise<void>;
  now?: () => number;
  maxSteps?: number;
}
export interface MessageMaintenance {
  delete(
    task: Task,
    context: TaskContext,
    messageTs?: string,
  ): Promise<{ outputs: { ignored: boolean; reply_ts?: string } }>;
}

class MaintenanceError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
async function checked<T extends Result>(
  call: Promise<T>,
  ignored: string[] = [],
): Promise<T> {
  const result = await call;
  if (!result.ok && !ignored.includes(result.error ?? "")) {
    throw new MaintenanceError(
      /^[a-z_]+$/.test(result.error ?? "") ? result.error! : "unknown_error",
    );
  }
  return result;
}
function readJob(row?: Record<string, unknown>): MaintenanceJob | undefined {
  if (!row?.state) return undefined;
  const job: MaintenanceJob = JSON.parse(String(row.state));
  // Old global-reset checkpoints are inert. Only a named task can be cleaned up.
  if (job.kind !== "delete") return undefined;
  if (
    job.id !== row.id || job.id !== `delete:${job.taskId}` ||
    !/^[CDG][A-Z0-9]+:\d+\.\d+$/.test(job.taskId) ||
    !/^[UW][A-Z0-9]+$/.test(job.actorId) || !/^[CDG][A-Z0-9]+$/.test(job.channelId) ||
    (job.threadTs !== undefined && !/^\d+\.\d+$/.test(job.threadTs)) ||
    !/^[a-f0-9-]{36}$/.test(job.nonce) ||
    !Number.isSafeInteger(job.revision) ||
    ![
      "mark",
      "requests",
      "copies",
      "history",
      "assignments",
      "displays",
      "notify",
      "remove",
      "sweep",
      "finish",
      "done",
    ].includes(job.phase)
  ) throw new MaintenanceError("invalid_cleanup_job");
  return job;
}
async function loadJob(client: MaintenanceClient, id: string) {
  return readJob(
    (await checked(
      client.apps.datastore.get({ datastore: MaintenanceDatastore.name, id }),
    )).item,
  );
}
async function saveJob(client: MaintenanceClient, job: MaintenanceJob) {
  await checked(
    client.apps.datastore.put({
      datastore: MaintenanceDatastore.name,
      item: { id: job.id, state: JSON.stringify(job) },
    }),
  );
}
function submission(job: MaintenanceJob): MaintenanceSubmission {
  return { kind: "maintenance", jobId: job.id, nonce: job.nonce, revision: job.revision };
}
function deletionText(task: Task): string {
  const approved = Object.values(task.participation?.requests ?? {}).some((request) =>
    request.kind === "delete" && request.status === "approved"
  );
  return `🗑️ ${taskTitle(task)} ${approved ? "Deletion request approved. " : ""}Deleted${
    task.deletedBy ? ` by <@${task.deletedBy}>` : ""
  }.`;
}
async function stableId(key: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  );
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${
    hex.slice(17, 20)
  }-${hex.slice(20, 32)}`;
}
function go(job: MaintenanceJob, phase: Phase) {
  job.phase = phase;
  job.index = 0;
  delete job.cursor;
  delete job.recordId;
  delete job.pendingIds;
  delete job.disposableIds;
  delete job.exhausted;
  delete job.visibility;
}
function finished(job: MaintenanceJob): boolean {
  return job.phase === "done";
}
async function removeMessage(
  client: MaintenanceClient,
  channel: unknown,
  ts: unknown,
  legacy = false,
) {
  if (
    typeof channel !== "string" || !/^[CDG][A-Z0-9]+$/.test(channel) ||
    typeof ts !== "string" || !/^\d+\.\d+$/.test(ts)
  ) return;
  await checked(client.chat.delete({ channel, ts }), [
    "message_not_found",
    "channel_not_found",
    "is_archived",
    ...(legacy ? ["cant_delete_message"] : []),
  ]);
}
async function updateMessage(
  client: MaintenanceClient,
  channel: string,
  ts: string,
  text: string,
  thread?: string,
  legacy = false,
) {
  if (!/^[CDG][A-Z0-9]+$/.test(channel) || !/^\d+\.\d+$/.test(ts)) return false;
  const result = await checked(
    client.chat.update({ channel, ts, text, blocks: replyBlocks(text, channel, thread) }),
    [
      "message_not_found",
      "message_not_modified",
      "channel_not_found",
      "is_archived",
      ...(legacy ? ["cant_update_message", "cant_delete_message"] : []),
    ],
  );
  return result.ok || result.error === "message_not_modified";
}

export async function startMaintenance(
  kind: "delete",
  context: TaskContext,
  deps: MaintenanceDependencies,
  task: Task,
  messageTs?: string,
) {
  if (kind !== "delete" || !task?.deleted || !task.id) {
    throw new MaintenanceError("task_not_deleted");
  }
  const redirected = !context.channelId.startsWith("D") &&
    !isPublicTask(task);
  if (redirected) {
    const dm = await checked(deps.client.conversations.open({ users: context.userId }));
    if (!dm.channel?.id?.startsWith("D")) throw new MaintenanceError("missing_dm");
    context = { ...context, channelId: dm.channel.id };
    messageTs = undefined;
  }
  const id = `delete:${task.id}`;
  return await withKeyLock(`maintenance:${id}`, async () => {
    let job = await loadJob(deps.client, id);
    if (!job) {
      job = {
        version: 2,
        id,
        kind,
        nonce: crypto.randomUUID(),
        revision: 0,
        actorId: context.userId,
        channelId: context.channelId,
        ...(redirected ? {} : { threadTs: context.threadTs ?? context.messageTs }),
        sourceTs: context.messageTs,
        phase: "mark",
        taskId: task.id,
        index: 0,
        tasks: 0,
        notifications: 0,
        ...(messageTs ? { progressTs: messageTs } : {}),
      };
      await saveJob(deps.client, job);
      if (messageTs) {
        const updated = await updateMessage(
          deps.client,
          job.channelId,
          messageTs,
          `${deletionText(task)} Cleaning up its messages…`,
        );
        if (!updated) {
          delete job.progressTs;
          await saveJob(deps.client, job);
        }
      }
    }
    if (!job.progressTs) {
      const text = `${deletionText(task)} Cleaning up its messages…`;
      const posted = await checked(
        deps.client.chat.postMessage({
          channel: job.channelId,
          thread_ts: job.threadTs,
          text,
          blocks: replyBlocks(text, job.channelId, job.threadTs),
          client_msg_id: job.nonce,
          unfurl_links: false,
          unfurl_media: false,
        }),
      );
      if (!posted.ts) throw new MaintenanceError("missing_timestamp");
      job.progressTs = posted.ts;
      await saveJob(deps.client, job);
    }
    if (job.phase !== "done") {
      // The progress message is also a task-related thread. Keep its task binding
      // so replying `delete` can resume cleanup even after a numeric command.
      try {
        const contexts = new SlackDmContexts(deps.client);
        for (const ts of new Set([job.progressTs!, job.threadTs ?? job.progressTs!])) {
          await contexts.save(job.channelId, ts, job.actorId, [task.id], "context");
          if (!job.channelId.startsWith("D")) {
            await contexts.save(job.channelId, ts, "*", [task.id], "context");
          }
        }
      } catch {
        console.warn(
          JSON.stringify({ event: "deletion_context_save_failed", taskId: task.id }),
        );
      }
      try {
        await deps.dispatch(submission(job), job.channelId, job.actorId);
      } catch {
        await updateMessage(
          deps.client,
          job.channelId,
          job.progressTs!,
          `${
            deletionText(task)
          } Cleanup is queued, but Slack could not start it. Reply delete in the task's thread to resume.`,
          job.threadTs,
        );
      }
    }
    return { outputs: { ignored: false, reply_ts: job.progressTs } };
  });
}

// Caches live only for this invocation. Durable checkpoints contain IDs, never whole
// task/notification records (which can exceed Slack's datastore item size).
interface WorkDependencies extends MaintenanceDependencies {
  records: Map<string, Record<string, unknown>>;
  tasksById: Map<string, Task | null>;
  visibilityCache: Map<string, boolean>;
}
async function taskFor(deps: WorkDependencies, id?: string): Promise<Task | null> {
  if (!id) return null;
  if (!deps.tasksById.has(id)) deps.tasksById.set(id, await deps.repository.findById(id));
  return deps.tasksById.get(id)!;
}
async function recordFor(deps: WorkDependencies, datastore: string, id: string) {
  const key = `${datastore}:${id}`;
  if (!deps.records.has(key)) {
    deps.records.set(
      key,
      (await checked(deps.client.apps.datastore.get({ datastore, id })))
        .item ?? {},
    );
  }
  const row = deps.records.get(key)!;
  return Object.keys(row).length ? row : undefined;
}
async function firstRecord(
  job: MaintenanceJob,
  deps: WorkDependencies,
  datastore: string,
  scoped = true,
  excludeNotices = true,
): Promise<{ row?: Record<string, unknown>; ended: boolean }> {
  if (job.pendingIds?.length) {
    if (
      deps.client.apps.datastore.bulkGet &&
      !deps.records.has(`${datastore}:${job.pendingIds[0]}`)
    ) {
      const ids = job.pendingIds.slice(0, 25);
      const page = await checked(deps.client.apps.datastore.bulkGet({ datastore, ids }));
      if (!Array.isArray(page.items)) throw new MaintenanceError("invalid_bulk_response");
      if (page.failed_items?.length || page.ids?.length) {
        throw new MaintenanceError("partial_failure");
      }
      for (const id of ids) deps.records.set(`${datastore}:${id}`, {});
      for (const item of page.items) {
        if (typeof item.id !== "string" || !ids.includes(item.id)) {
          throw new MaintenanceError("invalid_bulk_response");
        }
        deps.records.set(`${datastore}:${item.id}`, item);
      }
    }
    const id = job.pendingIds.shift()!;
    const row = await recordFor(deps, datastore, id);
    return { ...(row && Object.keys(row).length ? { row } : {}), ended: false };
  }
  if (job.exhausted) return { ended: true };
  const taskId = scoped ? job.taskId : undefined;
  const displays = datastore === "task_displays" && excludeNotices;
  const contexts = datastore === "task_conversations";
  const expression = [
    taskId ? contexts ? "contains(#tasks, :task)" : "#task = :task" : "",
    displays ? "(attribute_not_exists(#kind) OR #kind <> :notice)" : "",
  ].filter(Boolean).join(" AND ");
  const page = await checked(deps.client.apps.datastore.query({
    datastore,
    limit: 100,
    ...(job.cursor ? { cursor: job.cursor } : {}),
    ...(expression
      ? {
        expression,
        expression_attributes: {
          ...(taskId ? contexts ? { "#tasks": "task_ids" } : { "#task": "task_id" } : {}),
          ...(displays ? { "#kind": "kind" } : {}),
        },
        expression_values: {
          ...(taskId ? { ":task": taskId } : {}),
          ...(displays ? { ":notice": "deletion-notice" } : {}),
        },
      }
      : {}),
  }));
  if (!Array.isArray(page.items)) throw new MaintenanceError("invalid_query_response");
  const cursor = page.next_cursor || page.response_metadata?.next_cursor;
  if (cursor && cursor === job.cursor) {
    throw new MaintenanceError("repeated_cleanup_cursor");
  }
  job.cursor = cursor;
  job.exhausted = !cursor;
  for (const item of page.items) {
    if (typeof item.id !== "string" || !item.id) {
      throw new MaintenanceError("invalid_cleanup_record");
    }
    deps.records.set(`${datastore}:${item.id}`, item);
  }
  job.disposableIds = page.items.filter((item) =>
    datastore === "assignment_notifications" && emptyAssignment(item)
  ).map((item) => String(item.id));
  const row = page.items[0];
  if (row) {
    if (typeof row.id !== "string" || !row.id) {
      throw new MaintenanceError("invalid_cleanup_record");
    }
    job.pendingIds = page.items.slice(1).map((item) => {
      if (typeof item.id !== "string" || !item.id) {
        throw new MaintenanceError("invalid_cleanup_record");
      }
      return item.id;
    });
    return { row, ended: false };
  }
  return { ended: !cursor };
}

// Datastore scans evaluate before filtering. Drain a whole page of metadata, in
// Slack's 25-ID batches, rather than starting a workflow for every stale ID.
async function advanceBulk(job: MaintenanceJob, deps: WorkDependencies) {
  const batch = job.bulk!;
  if (!["assignment_notifications", "task_displays"].includes(batch.datastore)) {
    throw new MaintenanceError("invalid_cleanup_batch");
  }
  if (batch.pending.length) {
    if (deps.client.apps.datastore.bulkDelete) {
      const result = await deps.client.apps.datastore.bulkDelete({
        datastore: batch.datastore,
        ids: batch.pending,
      });
      // Current API uses failed_items; older SDK descriptions call these ids.
      const failed = [
        ...new Set([...(result.failed_items ?? []), ...(result.ids ?? [])]),
      ];
      if (failed.some((id) => !batch.pending.includes(id))) {
        throw new MaintenanceError("invalid_bulk_response");
      }
      if (!result.ok && (result.error !== "partial_failure" || !failed.length)) {
        throw new MaintenanceError(result.error ?? "unknown_error");
      }
      for (const id of batch.pending.filter((id) => !failed.includes(id))) {
        deps.records.delete(`${batch.datastore}:${id}`);
      }
      batch.pending = failed;
      if (failed.length) {
        // Persist successful IDs and the original count even if the process
        // stops here. A retry must not lose records/counts or retry successful IDs.
        await saveJob(deps.client, job);
        throw new MaintenanceError("partial_failure");
      }
    } else {
      const id = batch.pending[0];
      await checked(
        deps.client.apps.datastore.delete({ datastore: batch.datastore, id }),
      );
      deps.records.delete(`${batch.datastore}:${id}`);
      batch.pending.shift();
      if (batch.pending.length) return;
    }
  }
  if (job.phase === "assignments") job.notifications += batch.ids.length;
  delete job.bulk;
  delete job.recordId;
  job.index = 0;
}
async function removeRows(
  job: MaintenanceJob,
  deps: WorkDependencies,
  datastore: string,
  row: Record<string, unknown>,
  disposable: (row: Record<string, unknown>) => boolean,
) {
  const ids = [String(row.id)];
  while (ids.length < 25 && job.pendingIds?.length) {
    const id = job.pendingIds[0];
    const candidate = deps.records.get(`${datastore}:${id}`);
    if (!job.disposableIds?.includes(id) && (!candidate || !disposable(candidate))) break;
    ids.push(id);
    job.pendingIds.shift();
  }
  // Save the intent before deleting data. This also makes a partially completed
  // bulk response recoverable when its first (current) row has already gone.
  await scheduleRemoval(job, deps, datastore, ids);
}
async function scheduleRemoval(
  job: MaintenanceJob,
  deps: WorkDependencies,
  datastore: string,
  ids: string[],
) {
  job.bulk = { datastore, ids, pending: [...ids] };
  await saveJob(deps.client, job);
  await advanceBulk(job, deps);
}
async function flushDisplays(job: MaintenanceJob, deps: WorkDependencies) {
  const ids = job.cleanedDisplays!.splice(0, 25);
  await scheduleRemoval(job, deps, "task_displays", ids);
}

type MessageRef = {
  channelId: string;
  messageTs: string;
  text?: string;
  threadTs?: string;
  userId?: string;
};
function participationMessages(task: Task): MessageRef[] {
  const refs = new Map<string, MessageRef>();
  for (const request of Object.values(task.participation?.requests ?? {})) {
    for (const message of request.confirmations ?? []) {
      refs.set(`${message.channelId}:${message.messageTs}`, {
        ...message,
        text: requestStatusText(task, request),
      });
    }
  }
  for (const request of Object.values(task.participation?.fieldRequests ?? {})) {
    for (const message of request.confirmations ?? []) {
      refs.set(`${message.channelId}:${message.messageTs}`, {
        ...message,
        text: fieldRequestStatusText(task, request),
      });
    }
  }
  for (const delivery of Object.values(task.participation?.deliveryEvents ?? {})) {
    for (const [userId, binding] of Object.entries(delivery.deliveries ?? {})) {
      if (!binding.channelId || !binding.messageTs || binding.messageRemoved) continue;
      const request = delivery.kind === "approval"
        ? task.participation?.requests[delivery.reference]
        : undefined;
      refs.set(`${binding.channelId}:${binding.messageTs}`, {
        channelId: binding.channelId,
        messageTs: binding.messageTs,
        userId,
        ...(request?.status === "approved"
          ? { text: requestStatusText(task, request) }
          : {}),
      });
    }
  }
  return [...refs.values()];
}

function deletionRecipients(task: Task): string[] {
  const users = task.assignmentTree
    ? Object.values(task.assignmentTree.nodes).filter((n) =>
      n.kind === "user" && ["pending", "accepted"].includes(n.status)
    ).map((n) => n.principalId)
    : task.assignees.filter((id) =>
      /^[UW]/.test(id) &&
      !["rejected", "delegated"].includes(task.assignmentResponses?.[id]?.status ?? "")
    );
  return [...new Set([...taskOwners(task), ...users])].sort();
}
async function rememberDeletion(
  deps: MaintenanceDependencies,
  task: Task,
  user: string,
  channel: string,
  ts: string,
) {
  await checked(
    deps.client.apps.datastore.put({
      datastore: "task_displays",
      item: {
        id: `deletion:${task.id}:${user}`,
        task_id: task.id,
        channel_id: channel,
        message_ts: ts,
        user_id: user,
        kind: "deletion-notice",
      },
    }),
  );
}

async function visibleForStep(
  job: MaintenanceJob,
  task: Task,
  userId: string,
  deps: WorkDependencies,
): Promise<boolean | undefined> {
  const policy = effectiveTaskViewPerms({ ...task, deleted: false });
  if (policy.includes("all") || policy.includes(userId)) return true;
  const groups = policy.filter((id) => /^S/.test(id));
  if (!groups.length) return false;
  if (job.visibility?.userId !== userId || job.visibility.taskId !== task.id) {
    job.visibility = { taskId: task.id, userId, groupIndex: 0 };
  }
  const check = job.visibility;
  if (check.allowed !== undefined) return check.allowed;
  const group = groups[check.groupIndex];
  if (!group) return false;
  const key = `${task.id}:${group}:${userId}`;
  if (!deps.visibilityCache.has(key)) {
    deps.visibilityCache.set(
      key,
      deps.checkTeamMembership
        ? await deps.checkTeamMembership(task, group, userId)
        : (await deps.loadAccess(task, userId)).teamIds.includes(group),
    );
  }
  const allowed = deps.visibilityCache.get(key)!;
  check.groupIndex++;
  if (allowed) check.allowed = true;
  else if (check.groupIndex >= groups.length) check.allowed = false;
  return undefined;
}

function keepProgress(job: MaintenanceJob, channel: unknown, ts: unknown) {
  return channel === job.channelId && ts === job.progressTs;
}
function legacyCard(row: Record<string, unknown>) {
  if (row.message_kind !== undefined && row.message_kind !== "card") return;
  if (typeof row.id !== "string" || !Array.isArray(row.task_ids)) return;
  const match = /^([DG][A-Z0-9]+):(\d+\.\d+):([UW][A-Z0-9]+)$/.exec(row.id);
  if (!match || row.user_id !== match[3]) return;
  return {
    channel_id: match[1],
    message_ts: match[2],
    user_id: match[3],
    kind: "card",
    legacy: true,
    combined: row.task_ids.length > 1,
  };
}
function cachedPage(
  job: MaintenanceJob,
  deps: WorkDependencies,
  datastore: string,
  first: Record<string, unknown>,
) {
  const rows = [first];
  while (job.pendingIds?.length) {
    const next = deps.records.get(`${datastore}:${job.pendingIds[0]}`);
    if (!next) break;
    rows.push(next);
    job.pendingIds.shift();
  }
  return rows;
}
async function closeCard(
  job: MaintenanceJob,
  deps: WorkDependencies,
  row: Record<string, unknown>,
  task: Task | null,
) {
  const channel = String(row.channel_id ?? ""), ts = String(row.message_ts ?? "");
  if (keepProgress(job, channel, ts)) return true;
  if (job.suppressed?.includes(`${channel}:${ts}`)) {
    await removeMessage(deps.client, channel, ts, !!row.legacy);
    return true;
  }
  if (row.combined && task) {
    await updateMessage(
      deps.client,
      channel,
      ts,
      "This task list has changed. Send ls again for current task cards.",
      undefined,
      !!row.legacy,
    );
    return true;
  }
  if ((row.kind === "card" || row.kind === undefined) && task && !row.combined) {
    const user = String(row.user_id ?? "");
    const visible = channel.startsWith("D") || isPublicTask(task)
      ? await visibleForStep(job, task, user, deps)
      : false;
    if (visible === undefined) return false;
    if (visible) {
      const updated = await updateMessage(
        deps.client,
        channel,
        ts,
        deletionText(task),
        row.thread_ts !== ts ? String(row.thread_ts ?? "") || undefined : undefined,
        !!row.legacy,
      );
      if (
        updated && channel.startsWith("D") && (!row.thread_ts || row.thread_ts === ts)
      ) {
        await rememberDeletion(deps, task, user, channel, ts);
      }
    } else await removeMessage(deps.client, channel, ts, !!row.legacy);
  } else await removeMessage(deps.client, channel, ts, !!row.legacy);
  return true;
}
function assignmentInvitations(row: Record<string, unknown>): Record<string, unknown>[] {
  try {
    if (typeof row.state !== "string") throw new Error("Invalid assignment state");
    const batch = JSON.parse(row.state);
    if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
      throw new Error("Invalid assignment state");
    }
    return Object.values(batch.invitations ?? {}).filter((
      value,
    ): value is Record<string, unknown> =>
      !!value && typeof value === "object" && !Array.isArray(value)
    );
  } catch {
    // The task's tombstone already disables these controls. Other recorded
    // message references still allow cleanup of a corrupt legacy batch.
    return [];
  }
}
function emptyAssignment(row: Record<string, unknown>) {
  return !assignmentInvitations(row).length;
}
async function advance(job: MaintenanceJob, deps: WorkDependencies) {
  const { client } = deps;
  if (job.bulk) {
    await advanceBulk(job, deps);
    return;
  }
  if (job.phase === "copies" || job.phase === "history") {
    const phase = job.phase;
    const { row, ended } = await firstRecord(
      job,
      deps,
      "task_displays",
      phase === "copies",
      phase === "copies",
    );
    if (row) {
      const page = cachedPage(job, deps, "task_displays", row);
      if (phase === "copies") {
        const fresh = initDeletionCopies(job.taskId!, page);
        job.copies ??= { taskId: job.taskId!, candidates: [] };
        const keys = new Set(job.copies.candidates.map((c) => `${c.channel}:${c.ts}`));
        job.copies.candidates.push(
          ...fresh.candidates.filter((c) => !keys.has(`${c.channel}:${c.ts}`)),
        );
      } else if (job.copies) observeDeletionCopies(job.copies, page);
      if (
        job.copies && new TextEncoder().encode(JSON.stringify(job.copies)).length > 196608
      ) {
        // Coalescing is cosmetic. Very large histories must still be deletable
        // without overflowing the single durable checkpoint item. In that case
        // close each card normally, with no new copies or active controls.
        delete job.copies;
        job.copyLimitReached = true;
        go(job, "assignments");
      }
    } else if (ended) {
      if (phase === "copies" && (job.copies?.candidates.length ?? 0) > 1) {
        go(job, "history");
      } else {
        job.suppressed = job.copies ? [...suppressedDeletionCopies(job.copies)] : [];
        delete job.copies;
        go(job, "assignments");
      }
    }
    return;
  }
  if (job.phase === "sweep") {
    const { row, ended } = job.recordId
      ? { row: await recordFor(deps, "task_conversations", job.recordId), ended: false }
      : await firstRecord(job, deps, "task_conversations");
    if (!row) {
      delete job.recordId;
      if (ended) go(job, "notify");
      return;
    }
    job.recordId = String(row.id);
    const card = legacyCard(row);
    if (card) {
      const task = await taskFor(deps, job.taskId);
      if (!await closeCard(job, deps, card, task)) return;
    }
    delete job.recordId;
    return;
  }
  if (job.phase === "finish") {
    if (job.progressTs) {
      const task = await taskFor(deps, job.taskId);
      const text = task
        ? deletionText(task)
        : "🗑️ Task deleted. Its requests and invitations are closed.";
      await updateMessage(client, job.channelId, job.progressTs, text, job.threadTs);
    }
    go(job, "done");
    return;
  }
  if (job.phase === "assignments") {
    const row = job.recordId
      ? await recordFor(deps, "assignment_notifications", job.recordId)
      : (await firstRecord(job, deps, "assignment_notifications"))
        .row;
    if (!row) {
      delete job.recordId;
      job.index = 0;
      if (job.exhausted && !job.pendingIds?.length) go(job, "displays");
      return;
    }
    const invitation = assignmentInvitations(row)[job.index] as {
      channelId?: string;
      messageTs?: string;
    } | undefined;
    job.recordId = String(row.id);
    if (invitation) {
      if (!keepProgress(job, invitation.channelId, invitation.messageTs)) {
        await removeMessage(client, invitation.channelId, invitation.messageTs);
      }
      job.index++;
    } else {
      await removeRows(
        job,
        deps,
        "assignment_notifications",
        row,
        emptyAssignment,
      );
    }
    return;
  }
  if (job.phase === "displays") {
    const { row, ended } = job.recordId
      ? { row: await recordFor(deps, "task_displays", job.recordId), ended: false }
      : await firstRecord(job, deps, "task_displays");
    if (!row) {
      delete job.recordId;
      if (ended) {
        if (job.cleanedDisplays?.length) await flushDisplays(job, deps);
        else go(job, "sweep");
      }
      return;
    }
    job.recordId = String(row.id);
    // Old migrations/removed markers describe no remaining Slack message.
    if (!["removed", "migration"].includes(String(row.kind))) {
      const task = await taskFor(deps, job.taskId);
      if (!await closeCard(job, deps, row, task)) return;
    }
    job.cleanedDisplays ??= [];
    if (!job.cleanedDisplays.includes(String(row.id))) {
      job.cleanedDisplays.push(String(row.id));
    }
    delete job.recordId;
    if (job.cleanedDisplays.length === 25) await flushDisplays(job, deps);
    return;
  }
  const task = await taskFor(deps, job.taskId);
  if (job.phase === "mark") {
    if (!task) {
      go(job, "finish");
      return;
    }
    const deleted = deletedTask(task, task.deletedBy ?? job.actorId);
    if (JSON.stringify(deleted) !== JSON.stringify(task)) {
      await deps.repository.save(deleted);
    }
    deps.tasksById.set(task.id, deleted);
    go(job, "requests");
  } else if (job.phase === "requests") {
    const ref = task ? participationMessages(task)[job.index] : undefined;
    if (!ref) {
      go(job, "copies");
    } else {
      if (!keepProgress(job, ref.channelId, ref.messageTs)) {
        if (ref.text) {
          const visible = ref.channelId.startsWith("D") || isPublicTask(task!)
            ? await visibleForStep(job, task!, ref.userId ?? "", deps)
            : false;
          if (visible === undefined) return;
          if (visible) {
            await updateMessage(
              client,
              ref.channelId,
              ref.messageTs,
              ref.text,
              ref.threadTs,
            );
          } else await removeMessage(client, ref.channelId, ref.messageTs);
        } else await removeMessage(client, ref.channelId, ref.messageTs);
      }
      job.index++;
    }
  } else if (job.phase === "notify") {
    const user = task ? deletionRecipients(task)[job.index] : undefined;
    if (!user || !task) {
      go(job, "remove");
      return;
    }
    const visible = user === job.actorId
      ? false
      : await visibleForStep(job, task, user, deps);
    if (visible === undefined) return;
    if (visible) {
      const dm = await checked(client.conversations.open({ users: user }));
      if (!dm.channel?.id?.startsWith("D")) throw new MaintenanceError("missing_dm");
      let receipt = (await checked(client.apps.datastore.get({
        datastore: "task_displays",
        id: `deletion:${task.id}:${user}`,
      }))).item;
      if (!receipt?.message_ts) {
        const prior = (await checked(client.apps.datastore.get({
          datastore: "task_displays",
          id: `deletion:${user}`,
        }))).item;
        if (prior?.task_id === task.id) receipt = prior;
      }
      const text = deletionText(task);
      const delivered = receipt?.message_ts && receipt.user_id === user &&
          receipt.channel_id === dm.channel.id
        ? await updateMessage(
          client,
          receipt.channel_id,
          String(receipt.message_ts),
          text,
        )
        : false;
      if (!delivered) {
        const posted = await checked(client.chat.postMessage({
          channel: dm.channel.id,
          text,
          blocks: replyBlocks(text, dm.channel.id),
          client_msg_id: await stableId(`deleted:${task.id}:${user}`),
          unfurl_links: false,
          unfurl_media: false,
        }));
        if (!posted.ts) throw new MaintenanceError("missing_timestamp");
        await rememberDeletion(deps, task, user, dm.channel.id, posted.ts);
      }
    }
    job.index++;
  } else if (job.phase === "remove") {
    job.tasks++;
    go(job, "finish");
  }
}

export async function runMaintenance(
  payload: MaintenanceSubmission,
  user: string,
  channel: string,
  deps: MaintenanceDependencies,
): Promise<void> {
  // Ignore callbacks left behind by the removed global reset. In particular,
  // never load its checkpoint, dispatch it again, or touch newly created tasks.
  if (!/^delete:[CDG][A-Z0-9]+:\d+\.\d+$/.test(payload.jobId)) return;
  await withKeyLock(`maintenance:${payload.jobId}`, async () => {
    const job = await loadJob(deps.client, payload.jobId);
    if (
      !job || job.nonce !== payload.nonce || job.revision !== payload.revision ||
      job.actorId !== user || job.channelId !== channel || job.phase === "done"
    ) return;
    const now = deps.now ?? Date.now, started = now();
    const work: WorkDependencies = {
      ...deps,
      records: new Map(),
      tasksById: new Map(),
      visibilityCache: new Map(),
    };
    try {
      // Resume jobs created by the earlier per-task scanner without asking the
      // user to clear checkpoints. Removed messages/rows are safe to revisit.
      if (job.version !== 2) {
        job.version = 2;
        go(job, "mark");
        job.revision++;
        await saveJob(deps.client, job);
      }
      for (
        let step = 0;
        step < (deps.maxSteps ?? 64) && now() - started < 6000 && !finished(job);
        step++
      ) {
        const phase: Phase = job.phase;
        await advance(job, work);
        job.revision++;
        // Slack message operations are idempotent, so checkpoint a short group
        // together. Bulk-removal intents are still saved before data is removed.
        // This avoids one datastore write for every old message in a long DM.
        if (job.phase !== phase || (step + 1) % 4 === 0 || finished(job)) {
          await saveJob(deps.client, job);
        }
      }
      await saveJob(deps.client, job);
      if (!finished(job)) {
        await deps.dispatch(submission(job), job.channelId, job.actorId);
      }
    } catch (error) {
      const code = error instanceof MaintenanceError || error instanceof TaskStorageError
        ? error.code
        : "connection_error";
      console.warn(
        JSON.stringify({
          event: "task_cleanup_paused",
          jobId: job.id,
          phase: job.phase,
          code,
        }),
      );
      if (["token_revoked", "token_expired", "invalid_auth"].includes(code)) return;
      if (job.progressTs) {
        const task = work.tasksById.get(job.taskId);
        const text = `${
          task ? deletionText(task) : "Task deletion"
        } Cleanup paused (${code}). Saved deletions remain in effect. Reply delete in the task's thread to resume${
          code === "team_quota_exceeded" || code === "ratelimited"
            ? " after Slack's request limit clears"
            : ""
        }.`;
        await updateMessage(
          deps.client,
          job.channelId,
          job.progressTs,
          text,
          job.threadTs,
        ).catch(() => undefined);
      }
    }
  });
}

export function maintenanceDependencies(client: SlackAPIClient): MaintenanceDependencies {
  return {
    client,
    repository: new SlackTaskRepository(client),
    loadAccess: taskAccessLoader(client),
    checkTeamMembership: async (task, group, user) => {
      const teamId = await resolveWorkspace(client, task.channelId, {});
      const members = await checked(
        client.usergroups.users.list({
          usergroup: group,
          include_disabled: false,
          team_id: teamId,
        }),
        ["usergroup_not_found", "invalid_usergroup", "subteam_not_found"],
      );
      return !!members.ok && !!members.users?.includes(user);
    },
    dispatch: async (payload, channel, user) =>
      dispatchDelegation(await delegationEndpoint(client), payload, channel, user),
  };
}
export function messageMaintenance(client: SlackAPIClient): MessageMaintenance {
  const deps = maintenanceDependencies(client);
  return {
    delete: (task, context, messageTs) =>
      startMaintenance("delete", context, deps, task, messageTs),
  };
}
