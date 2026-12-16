import { formatTask, messageSections, replyBlocks } from "./messages.ts";
import {
  checkSlackConnection,
  isSlackConnectionFailure,
  retrySlack,
  SlackOperationError,
  stopAfterSlackFailure,
} from "./retry.ts";
import { DefineDatastore, Schema } from "deno-slack-sdk/mod.ts";
import type { SlackAPIClient } from "deno-slack-api/types.ts";
import { canViewTask } from "../tasks/access.ts";
import type { Task, TaskAccess } from "../tasks/models.ts";
import { withKeyLock } from "../tasks/mutation.ts";
import { assignmentInvitationKey } from "../tasks/assignment_tree.ts";

export type NotificationTask =
  & Pick<
    Task,
    "id" | "name" | "number" | "assignees" | "channelId" | "messageTs"
  >
  & Partial<
    Pick<
      Task,
      | "viewPerms"
      | "editPerms"
      | "teams"
      | "assignmentBased"
      | "createdBy"
      | "owners"
      | "deleted"
      | "deletedBy"
      | "assignmentResponses"
      | "assignmentTree"
      | "assignmentEventNodes"
      | "completed"
      | "description"
      | "phase"
      | "dueDate"
      | "priority"
      | "links"
      | "jiraLinks"
      | "githubLinks"
      | "participation"
    >
  >;

export const ASSIGNMENT_ACCEPT = "delebot_assignment_accept";
export const ASSIGNMENT_REJECT = "delebot_assignment_reject";
export const ASSIGNMENT_RETURN_DELETE = "delebot_assignment_return_delete";
export const ASSIGNMENT_DELEGATE = "delebot_assignment_delegate";
export const ASSIGNMENT_ACTION_IDS = [
  ASSIGNMENT_ACCEPT,
  ASSIGNMENT_REJECT,
  ASSIGNMENT_RETURN_DELETE,
  ASSIGNMENT_DELEGATE,
];
export type MessageBlocks = NonNullable<
  Parameters<SlackAPIClient["chat"]["postMessage"]>[0]["blocks"]
>;
export interface NotificationContext {
  reportFailure?: (operation: string, code: string, target: string) => void;
  prepareInteractivity?: () => Promise<void>;
  loadTask?: (taskId: string) => Promise<Task | null>;
  rememberTask?: (
    channel: string,
    messageTs: string,
    user: string,
    taskId: string,
  ) => Promise<void>;
  executionId?: string;
  loadAccess?: (
    task: Task,
    recipientId: string,
    workspaceId?: string,
  ) => Promise<TaskAccess & { teamNames?: Record<string, string> }>;
}
export interface NotificationResult {
  failed: string[];
  interactive: boolean;
  issues?: Array<{ operation: string; code: string; target: string }>;
}

export interface AssignmentInvitation {
  renderedHash?: string;
  id: string;
  recipientId: string;
  status: "pending" | "accepted" | "rejected" | "delegated" | "cancelled";
  executionId: string;
  channelId?: string;
  messageTs?: string;
  messageRemoved?: boolean;
  delegatedTo?: string[];
  returnedBy?: string;
  creatorReturn?: boolean;
  note?: string;
  closedBy?: string;
  completionNotified?: boolean;
  deletionNotified?: boolean;
  rejectionNotified?: boolean;
  rejectionText?: string;
  reassigned?: boolean;
  modalNonce?: string;
  modalId?: string;
  decision?: {
    kind: "accept" | "reject" | "delegate";
    assignees?: string[];
    note?: string;
    messageTs: string;
  };
}

export const AssignmentNotificationsDatastore = DefineDatastore({
  name: "assignment_notifications",
  primary_key: "id",
  attributes: {
    id: { type: Schema.types.string },
    task_id: { type: Schema.types.string },
    event_key: { type: Schema.types.string },
    state: { type: Schema.types.string },
  },
});

export interface NotificationBatch {
  id: string;
  taskId: string;
  eventKey: string;
  assigned: string[];
  recipients: string[];
  delivered: string[];
  cancelled: string[];
  resolvedGroups: string[];
  workspaceId?: string;
  sourceChannelId?: string;
  sourceMessageTs?: string;
  invitations?: Record<string, AssignmentInvitation>;
  invitationKeys?: string[];
  completedExecutions?: string[];
}

export interface NotificationStore {
  get(id: string): Promise<NotificationBatch | null>;
  save(batch: NotificationBatch): Promise<void>;
}

interface ApiResult {
  ok: boolean;
  error?: string;
}

export interface NotificationClient {
  users?: import("./recipients.ts").RecipientClient["users"];
  conversations: {
    open(args: { users: string }): Promise<ApiResult & { channel?: { id?: string } }>;
    history?(
      args: { channel: string; limit: number; include_all_metadata: boolean },
    ): Promise<ApiResult & { messages?: unknown[] }>;
  };
  chat: {
    postMessage(args: {
      channel: string;
      thread_ts?: string;
      text: string;
      unfurl_links: boolean;
      unfurl_media: boolean;
      blocks?: MessageBlocks;
      metadata?: { event_type: string; event_payload: Record<string, string> };
      client_msg_id?: string;
    }): Promise<ApiResult & { ts?: string }>;
    getPermalink?(args: { channel: string; message_ts: string }): Promise<
      ApiResult & { permalink?: string }
    >;
    delete?(
      args: { channel: string; ts: string },
    ): Promise<{ ok: boolean; error?: string }>;
    update?(
      args: { channel: string; ts: string; text: string; blocks: MessageBlocks },
    ): Promise<ApiResult>;
  };
  usergroups: {
    users: {
      list(args: {
        usergroup: string;
        include_disabled: boolean;
        team_id?: string;
      }): Promise<ApiResult & { users?: unknown }>;
    };
  };
  functions?: {
    completeSuccess(
      args: { function_execution_id: string; outputs: { ignored: boolean } },
    ): Promise<{ ok: boolean; error?: string }>;
  };
}

interface NotificationDatastoreClient {
  apps: {
    datastore: {
      get(args: { datastore: string; id: string }): Promise<
        ApiResult & { item?: Record<string, unknown> }
      >;
      put(args: { datastore: string; item: Record<string, unknown> }): Promise<ApiResult>;
    };
  };
}

function strings(value: unknown, pattern: RegExp): value is string[] {
  return Array.isArray(value) &&
    value.every((id) => typeof id === "string" && pattern.test(id)) &&
    new Set(value).size === value.length;
}

function validateBatch(value: unknown, expectedId: string): NotificationBatch {
  if (!value || typeof value !== "object") throw new Error("Invalid notification state.");
  const batch = value as Record<string, unknown>;
  if (
    batch.id !== expectedId || typeof batch.taskId !== "string" || !batch.taskId ||
    typeof batch.eventKey !== "string" || !batch.eventKey ||
    batch.id !== `${batch.taskId}:${batch.eventKey}` ||
    !strings(batch.assigned, /^[UWS][A-Z0-9]+$/) ||
    !strings(batch.recipients, /^[UW][A-Z0-9]+$/) ||
    !strings(batch.delivered, /^[UW][A-Z0-9]+$/) ||
    !strings(batch.cancelled, /^[UW][A-Z0-9]+$/) ||
    !strings(batch.resolvedGroups, /^S[A-Z0-9]+$/)
  ) throw new Error("Invalid notification state.");
  const recipients = batch.recipients;
  const assigned = batch.assigned;
  if (
    !batch.delivered.every((id) => recipients.includes(id)) ||
    !batch.cancelled.every((id) => recipients.includes(id)) ||
    !batch.resolvedGroups.every((id) => assigned.includes(id))
  ) {
    throw new Error("Invalid notification state.");
  }
  if (
    batch.workspaceId !== undefined &&
    (typeof batch.workspaceId !== "string" || !/^T[A-Z0-9]+$/.test(batch.workspaceId))
  ) throw new Error("Invalid notification workspace.");
  if (
    batch.sourceChannelId !== undefined &&
    (typeof batch.sourceChannelId !== "string" ||
      !/^[CDG][A-Z0-9]+$/.test(batch.sourceChannelId))
  ) throw new Error("Invalid notification source.");
  if (
    batch.sourceMessageTs !== undefined &&
    (typeof batch.sourceMessageTs !== "string" ||
      !/^\d+\.\d+$/.test(batch.sourceMessageTs))
  ) throw new Error("Invalid notification source.");
  if (batch.invitations !== undefined) {
    if (
      !batch.invitations || typeof batch.invitations !== "object" ||
      Array.isArray(batch.invitations)
    ) throw new Error("Invalid invitations.");
    for (const [recipient, raw] of Object.entries(batch.invitations)) {
      const invitation = raw as AssignmentInvitation;
      if (
        !invitation || typeof invitation !== "object" ||
        !recipients.includes(recipient) || invitation.recipientId !== recipient ||
        typeof invitation.id !== "string" || !/^[a-f0-9-]{36}$/.test(invitation.id) ||
        typeof invitation.executionId !== "string" || !invitation.executionId ||
        !["pending", "accepted", "rejected", "delegated", "cancelled"].includes(
          invitation.status,
        ) ||
        (invitation.channelId !== undefined &&
          !/^D[A-Z0-9]+$/.test(invitation.channelId)) ||
        (invitation.messageTs !== undefined &&
          !/^\d+\.\d+$/.test(invitation.messageTs)) ||
        (invitation.messageRemoved !== undefined &&
          typeof invitation.messageRemoved !== "boolean") ||
        (invitation.reassigned !== undefined &&
          typeof invitation.reassigned !== "boolean") ||
        (invitation.rejectionNotified !== undefined &&
          typeof invitation.rejectionNotified !== "boolean") ||
        (invitation.rejectionText !== undefined &&
          typeof invitation.rejectionText !== "string") ||
        (invitation.delegatedTo !== undefined &&
          !strings(invitation.delegatedTo, /^[UWS][A-Z0-9]+$/)) ||
        (invitation.returnedBy !== undefined &&
          (typeof invitation.returnedBy !== "string" ||
            !/^[UW][A-Z0-9]+$/.test(invitation.returnedBy))) ||
        (invitation.creatorReturn !== undefined &&
          typeof invitation.creatorReturn !== "boolean") ||
        (invitation.note !== undefined &&
          (typeof invitation.note !== "string" || invitation.note.length > 2000)) ||
        (invitation.modalNonce !== undefined &&
          !/^[a-f0-9-]{36}$/.test(invitation.modalNonce)) ||
        (invitation.modalId !== undefined &&
          (typeof invitation.modalId !== "string" || !invitation.modalId))
      ) throw new Error("Invalid invitation.");
      if (
        invitation.decision &&
        (!["accept", "reject", "delegate"].includes(invitation.decision.kind) ||
          !/^\d+\.\d+$/.test(invitation.decision.messageTs) ||
          (invitation.decision.assignees !== undefined &&
            !strings(invitation.decision.assignees, /^[UWS][A-Z0-9]+$/)) ||
          (invitation.decision.note !== undefined &&
            (typeof invitation.decision.note !== "string" ||
              invitation.decision.note.length > 2000)))
      ) throw new Error("Invalid invitation decision.");
    }
  }
  if (
    batch.completedExecutions !== undefined && !strings(batch.completedExecutions, /^.+$/)
  ) throw new Error("Invalid completed executions.");
  return structuredClone(batch) as unknown as NotificationBatch;
}

export class SlackNotificationStore implements NotificationStore {
  private saved = new Map<string, string>();
  constructor(private readonly client: NotificationDatastoreClient) {}

  async get(id: string): Promise<NotificationBatch | null> {
    const result = await retrySlack(
      "assignment_notifications.get",
      () =>
        this.client.apps.datastore.get({
          datastore: AssignmentNotificationsDatastore.name,
          id,
        }),
    );
    if (!result.ok) throw new Error("Cannot read assignment notification state.");
    if (!result.item || Object.keys(result.item).length === 0) return null;
    const batch = this.fromRecord(result.item, id);
    this.saved.set(id, JSON.stringify(batch));
    return batch;
  }

  fromRecord(item: Record<string, unknown>, id: string): NotificationBatch {
    if (item.id !== id || typeof item.state !== "string") {
      throw new Error("Invalid notification state.");
    }
    const state = JSON.parse(item.state);
    return validateBatch({
      ...state,
      id: item.id,
      taskId: item.task_id,
      eventKey: item.event_key,
    }, id);
  }

  async save(batch: NotificationBatch): Promise<void> {
    const valid = validateBatch(batch, batch.id);
    const signature = JSON.stringify(valid);
    if (this.saved.get(batch.id) === signature) return;
    const { id, taskId, eventKey, ...state } = valid;
    const result = await retrySlack(
      "assignment_notifications.put",
      () =>
        this.client.apps.datastore.put({
          datastore: AssignmentNotificationsDatastore.name,
          item: {
            id,
            task_id: taskId,
            event_key: eventKey,
            state: JSON.stringify(state),
          },
        }),
    );
    if (!result.ok) throw new Error("Cannot save assignment notification state.");
    this.saved.set(batch.id, signature);
  }
}

export function escapeNotificationText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
const escape = escapeNotificationText;

export function invitationValue(
  batch: NotificationBatch,
  invitation: AssignmentInvitation,
): string {
  return JSON.stringify({
    batchId: batch.id,
    recipientId: invitation.recipientId,
    invitationId: invitation.id,
  });
}

function isCurrentAssignment(task: NotificationTask, access: TaskAccess): boolean {
  if (task.assignmentTree) {
    return Object.values(task.assignmentTree.nodes).some((node) =>
      node.kind === "user" && node.principalId === access.userId &&
      ["pending", "accepted"].includes(node.status)
    );
  }
  return task.assignees.some((id) =>
    id === access.userId || (/^S/.test(id) && access.teamIds.includes(id))
  );
}

export function currentBinding(
  task: NotificationTask,
  batch: NotificationBatch,
  userId: string,
  pendingOnly = false,
): boolean {
  if (!task.assignmentTree || !batch.invitationKeys?.length) {
    return !pendingOnly || task.assignmentResponses?.[userId]?.status !== "accepted";
  }
  return Object.values(task.assignmentTree.nodes).some((node) =>
    node.principalId === userId && (pendingOnly
      ? node.status === "pending"
      : ["pending", "accepted"].includes(node.status)) &&
    batch.invitationKeys!.includes(assignmentInvitationKey(node))
  );
}

export function assignmentAcceptedBy(
  task: NotificationTask,
  batch: NotificationBatch,
  userId: string,
): string | undefined {
  const tree = task.assignmentTree;
  if (!tree) return undefined;
  const bindings = Object.values(tree.nodes).filter((node) =>
    node.principalId === userId &&
    (!batch.invitationKeys?.length ||
      batch.invitationKeys.includes(assignmentInvitationKey(node)))
  );
  return Object.values(tree.nodes).find((node) =>
    node.status === "accepted" &&
    bindings.some((binding) => (binding.round ?? 0) === (node.round ?? 0))
  )?.principalId ?? tree.acceptedBy;
}

async function updateInvitation(
  client: NotificationClient,
  args: Parameters<NonNullable<NotificationClient["chat"]["update"]>>[0],
  context: NotificationContext,
  target: string,
) {
  const result = await retrySlack("assignment.update", async () => {
    const result = await client.chat.update!({
      ...args,
      blocks: args.blocks.length ? args.blocks : replyBlocks(args.text, args.channel),
    });
    return ["message_not_found", "message_not_modified"].includes(result.error ?? "")
      ? { ...result, ok: true }
      : result;
  });
  if (!result.ok) {
    context.reportFailure?.(
      "update assignment message",
      result.error ?? "unknown_error",
      target,
    );
  }
  return result;
}

async function reconcileInvitations(
  task: NotificationTask,
  batch: NotificationBatch,
  client: NotificationClient,
  store: NotificationStore,
  context: NotificationContext,
): Promise<string[]> {
  const failed = new Set<string>();
  for (const invitation of Object.values(batch.invitations ?? {})) {
    if (!invitation.channelId || !invitation.messageTs || invitation.messageRemoved) {
      continue;
    }
    try {
      if (invitation.status === "rejected" && !task.deleted && client.chat.update) {
        const access = context.loadAccess
          ? await context.loadAccess(
            task as Task,
            invitation.recipientId,
            batch.workspaceId,
          )
          : { userId: invitation.recipientId, teamIds: [] };
        const visible = access.userId === invitation.recipientId &&
          canViewTask(task as Task, access);
        const text = `${
          visible ? `*${escape(task.name)}*` : "Task"
        }\n\n❌ You rejected this task.`;
        if (invitation.rejectionNotified && invitation.rejectionText === text) continue;
        const updated = await updateInvitation(
          client,
          {
            channel: invitation.channelId,
            ts: invitation.messageTs,
            text,
            blocks: [],
          },
          context,
          invitation.recipientId,
        );
        if (
          !updated.ok &&
          !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
        ) failed.add(invitation.recipientId);
        else {
          invitation.rejectionNotified = true;
          invitation.rejectionText = text;
          await store.save(batch);
        }
        continue;
      }
      if (task.completed && !task.deleted && client.chat.update) {
        const access = context.loadAccess
          ? await context.loadAccess(
            task as Task,
            invitation.recipientId,
            batch.workspaceId,
          )
          : { userId: invitation.recipientId, teamIds: [] };
        if (canViewTask(task as Task, access)) {
          if (!invitation.completionNotified) {
            const result = await updateInvitation(
              client,
              {
                channel: invitation.channelId,
                ts: invitation.messageTs,
                text: `*${
                  escape(task.name)
                }*\n\n✅ Completed. This invitation is closed.`,
                blocks: [],
              },
              context,
              invitation.recipientId,
            );
            if (
              !result.ok &&
              !["message_not_found", "message_not_modified"].includes(result.error ?? "")
            ) {
              failed.add(invitation.recipientId);
              continue;
            }
            invitation.completionNotified = true;
            invitation.status = "cancelled";
            batch.cancelled = [...new Set([...batch.cancelled, invitation.recipientId])];
            await store.save(batch);
          }
          continue;
        }
      }
      if (
        task.assignmentTree?.acceptedBy &&
        (!currentBinding(task, batch, invitation.recipientId) ||
          !isCurrentAssignment(task, { userId: invitation.recipientId, teamIds: [] }) ||
          (invitation.status === "pending" &&
            task.assignmentResponses?.[invitation.recipientId]?.status === "accepted")) &&
        !task.deleted &&
        client.chat.update
      ) {
        const access = context.loadAccess
          ? await context.loadAccess(
            task as Task,
            invitation.recipientId,
            batch.workspaceId,
          )
          : { userId: invitation.recipientId, teamIds: [] };
        if (
          access.userId === invitation.recipientId && canViewTask(task as Task, access)
        ) {
          const acceptedBy = assignmentAcceptedBy(task, batch, invitation.recipientId)!;
          if (invitation.closedBy !== acceptedBy) {
            const result = await updateInvitation(
              client,
              {
                channel: invitation.channelId,
                ts: invitation.messageTs,
                text: `*${escape(task.name)}*\n\n✅ Accepted by <@${acceptedBy}>. ${
                  invitation.recipientId === acceptedBy
                    ? "You are assigned to this task."
                    : "This invitation is closed."
                }`,
                blocks: [],
              },
              context,
              invitation.recipientId,
            );
            if (
              !result.ok &&
              !["message_not_found", "message_not_modified"].includes(result.error ?? "")
            ) {
              failed.add(invitation.recipientId);
              continue;
            }
            invitation.closedBy = acceptedBy;
            invitation.status = invitation.recipientId === acceptedBy
              ? "accepted"
              : "cancelled";
            batch.cancelled = [...new Set([...batch.cancelled, invitation.recipientId])];
            await store.save(batch);
          }
          continue;
        }
      }
      if (
        !task.deleted && !task.completed && client.chat.update &&
        (invitation.reassigned ||
          (["pending", "accepted"].includes(invitation.status) &&
            !currentBinding(task, batch, invitation.recipientId)))
      ) {
        const access = context.loadAccess
          ? await context.loadAccess(
            task as Task,
            invitation.recipientId,
            batch.workspaceId,
          )
          : { userId: invitation.recipientId, teamIds: [] };
        if (
          access.userId === invitation.recipientId && canViewTask(task as Task, access)
        ) {
          const text = `*${escape(task.name)}*\n\n↪️ ${
            invitation.status === "accepted"
              ? "You have been unassigned from this task."
              : "Assignment changed. This invitation has been replaced; no further response is needed here."
          }`;
          const result = await updateInvitation(
            client,
            {
              channel: invitation.channelId,
              ts: invitation.messageTs,
              text,
              blocks: [],
            },
            context,
            invitation.recipientId,
          );
          if (
            !result.ok &&
            !["message_not_found", "message_not_modified"].includes(result.error ?? "")
          ) {
            failed.add(invitation.recipientId);
            continue;
          }
          invitation.reassigned = true;
          invitation.status = "cancelled";
          batch.cancelled = [...new Set([...batch.cancelled, invitation.recipientId])];
          await store.save(batch);
          continue;
        }
      }
      if (task.deleted && client.chat.update) {
        if (!invitation.deletionNotified) {
          const access = context.loadAccess
            ? await context.loadAccess(
              { ...task, deleted: false } as Task,
              invitation.recipientId,
              batch.workspaceId,
            ).catch(() => undefined)
            : { userId: invitation.recipientId, teamIds: [] };
          const visible = !!access && access.userId === invitation.recipientId &&
            canViewTask({ ...task, deleted: false } as Task, access);
          const updated = await updateInvitation(
            client,
            {
              channel: invitation.channelId,
              ts: invitation.messageTs,
              text: `${visible ? `*${escape(task.name)}*` : "Task"}\n\n🗑️ Deleted${
                task.deletedBy ? ` by <@${task.deletedBy}>` : ""
              }.`,
              blocks: [],
            },
            context,
            invitation.recipientId,
          );
          if (
            !updated.ok &&
            !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
          ) {
            failed.add(invitation.recipientId);
            continue;
          }
          invitation.deletionNotified = true;
          invitation.status = "cancelled";
          batch.cancelled = [...new Set([...batch.cancelled, invitation.recipientId])];
          await store.save(batch);
        }
        continue;
      }
      let remove = task.deleted || invitation.status === "cancelled" ||
        invitation.status === "rejected";
      if (!remove) {
        if (context.loadAccess) {
          const access = await context.loadAccess(
            task as Task,
            invitation.recipientId,
            batch.workspaceId,
          );
          if (access.userId !== invitation.recipientId) {
            failed.add(invitation.recipientId);
            continue;
          }
          remove = !canViewTask(task as Task, access) ||
            ((invitation.status === "pending" || invitation.status === "accepted") &&
              (!isCurrentAssignment(task, access) ||
                !currentBinding(task, batch, invitation.recipientId)));
        } else if (
          task.viewPerms !== undefined &&
          !(task.viewPerms.length === 1 && task.viewPerms[0] === "all")
        ) {
          remove = true;
        }
      }
      if (!remove) continue;
      if (invitation.status !== "rejected") invitation.status = "cancelled";
      batch.cancelled = [...new Set([...batch.cancelled, invitation.recipientId])];
      await store.save(batch);
      if (!client.chat.delete) {
        failed.add(invitation.recipientId);
        continue;
      }
      const deleted = await client.chat.delete({
        channel: invitation.channelId,
        ts: invitation.messageTs,
      });
      if (!deleted.ok && deleted.error !== "message_not_found") {
        failed.add(invitation.recipientId);
        continue;
      }
      invitation.messageRemoved = true;
      await store.save(batch);
    } catch (error) {
      stopAfterSlackFailure(error);
      failed.add(invitation.recipientId);
    }
  }
  return [...failed];
}

export function assignmentBlocks(
  text: string,
  batch: NotificationBatch,
  invitation: AssignmentInvitation,
): MessageBlocks {
  const value = invitationValue(batch, invitation);
  return [
    { type: "divider" },
    ...messageSections(text),
    {
      type: "actions",
      block_id: `assignment:${invitation.id}:${invitation.modalNonce ?? "initial"}`,
      elements: [
        {
          type: "button",
          action_id: ASSIGNMENT_ACCEPT,
          text: { type: "plain_text", text: "Accept" },
          style: "primary",
          value,
        },
        {
          type: "button",
          action_id: invitation.creatorReturn
            ? ASSIGNMENT_RETURN_DELETE
            : ASSIGNMENT_REJECT,
          text: {
            type: "plain_text",
            text: invitation.creatorReturn ? "Delete" : "Reject",
          },
          style: "danger",
          value,
        },
        {
          type: "button",
          action_id: ASSIGNMENT_DELEGATE,
          text: { type: "plain_text", text: "Delegate" },
          value,
        },
      ],
    },
    { type: "divider" },
  ];
}

export function assignmentInvitationDetails(
  task: NotificationTask,
  recipientId: string,
  keys?: string[],
): Pick<AssignmentInvitation, "returnedBy" | "note" | "creatorReturn"> {
  const tree = task.assignmentTree;
  const node = tree &&
    Object.values(tree.nodes).find((n) =>
      n.kind === "user" && n.principalId === recipientId && n.status === "pending" &&
      (!keys?.length || keys.includes(assignmentInvitationKey(n)))
    );
  if (!node) {
    return {
      returnedBy: task.assignmentResponses?.[recipientId]?.returnedBy,
      note: task.assignmentResponses?.[recipientId]?.note,
    };
  }
  return {
    returnedBy: node.returnedBy,
    note: node.note,
    creatorReturn: node.id === tree!.rootId && node.returned === true &&
      recipientId === task.createdBy,
  };
}

export function assignmentNotificationText(
  task: NotificationTask,
  recipientId: string,
  invitation: Pick<AssignmentInvitation, "returnedBy" | "note" | "creatorReturn"> = {},
  teamNames: Record<string, string> = {},
): string {
  const creatorReturn = invitation.creatorReturn ??
    assignmentInvitationDetails(task, recipientId).creatorReturn;
  const returnedBy = invitation.returnedBy ??
    task.assignmentResponses?.[recipientId]?.returnedBy;
  const note = invitation.note ?? task.assignmentResponses?.[recipientId]?.note;
  if (!creatorReturn && !returnedBy) {
    const card: Task = {
      teams: [],
      assignmentBased: true,
      links: [],
      description: "",
      dueDate: null,
      priority: null,
      createdBy: "",
      createdAt: "",
      threadTs: task.messageTs,
      status: task.completed ? "completed" : "open",
      completed: false,
      ...task,
    };
    return formatTask(card, teamNames, false) +
      (note?.trim() ? `\n\n*Note:* ${escape(note.trim())}` : "");
  }
  return [
    creatorReturn
      ? `Your task *${
        escape(task.name)
      }* has come back to you because its delegation branches were rejected.`
      : returnedBy
      ? `Task *${
        escape(task.name)
      }* was returned to you after <@${returnedBy}> rejected it.`
      : `You have been assigned task *${escape(task.name)}*.`,
    creatorReturn
      ? "Choose *Accept*, *Delete*, or *Delegate*. You can also reply here with `accept`, `delete`, or `delegate @person @team`."
      : `Reply here with \`accept\`, \`reject\`, \`delegate @person\`, or \`complete\`. `,
    ...(!creatorReturn && note?.trim() ? [`*Note:* ${escape(note.trim())}`] : []),
  ].join("\n\n");
}

async function notifyAssignmentsUnlocked(
  task: NotificationTask,
  assigned: string[],
  eventKey: string,
  workspaceId: string | undefined,
  client: NotificationClient,
  store: NotificationStore,
  context: NotificationContext = {},
): Promise<NotificationResult> {
  if (context.loadTask) {
    const current = await context.loadTask(task.id);
    if (!current) return { failed: [], interactive: false };
    task = current;
  }
  let interactive = false;
  const id = `${task.id}:${eventKey}`;
  let batch: NotificationBatch;
  try {
    const saved = await store.get(id);
    if (saved) {
      batch = validateBatch(saved, id);
      if (batch.taskId !== task.id || batch.eventKey !== eventKey) {
        return { failed: ["delivery_state"], interactive };
      }
    } else {
      const targets = [...new Set(assigned.filter((target) => target !== "all"))];
      if (!targets.length) return { failed: [], interactive };
      if (!strings(targets, /^[UWS][A-Z0-9]+$/)) {
        return { failed: ["assignment_targets"], interactive };
      }
      batch = {
        id,
        taskId: task.id,
        eventKey,
        assigned: targets,
        recipients: targets.filter((target) => /^[UW]/.test(target)),
        delivered: [],
        cancelled: [],
        resolvedGroups: [],
        ...(task.assignmentEventNodes?.[eventKey]
          ? { invitationKeys: task.assignmentEventNodes[eventKey] }
          : {}),
        ...(workspaceId ? { workspaceId } : {}),
        sourceChannelId: task.channelId,
        sourceMessageTs: task.messageTs,
      };
      await store.save(batch);
    }
  } catch (error) {
    stopAfterSlackFailure(error);
    return { failed: ["delivery_state"], interactive };
  }

  const failed = new Set(await reconcileInvitations(task, batch, client, store, context));
  if (task.deleted || task.completed) {
    batch.cancelled = [
      ...new Set([
        ...batch.cancelled,
        ...batch.recipients.filter((id) => !batch.delivered.includes(id)),
      ]),
    ];
    try {
      await store.save(batch);
    } catch (error) {
      stopAfterSlackFailure(error);
      failed.add("delivery_state");
    }
    return { failed: [...failed], interactive };
  }
  const unresolvedGroup = batch.assigned.some((target) =>
    /^S/.test(target) &&
    task.assignees.includes(target) && !batch.resolvedGroups.includes(target)
  );
  if (
    !unresolvedGroup &&
    batch.recipients.every((recipient) =>
      batch.delivered.includes(recipient) || batch.cancelled.includes(recipient)
    )
  ) {
    return { failed: [...failed], interactive };
  }

  const eligible = new Set<string>();
  const activeTargets = batch.assigned.filter((target) =>
    task.assignmentTree
      ? isCurrentAssignment(task, { userId: target, teamIds: [] }) &&
        currentBinding(task, batch, target)
      : task.assignees.includes(target)
  );
  for (const target of activeTargets) {
    if (/^[UW]/.test(target)) {
      eligible.add(target);
      continue;
    }
    try {
      const response = await client.usergroups.users.list({
        usergroup: target,
        include_disabled: false,
        ...(workspaceId && /^T[A-Z0-9]+$/.test(workspaceId)
          ? { team_id: workspaceId }
          : {}),
      });
      if (!response.ok || !strings(response.users, /^[UW][A-Z0-9]+$/)) {
        context.reportFailure?.(
          "load team members",
          response.error ?? "invalid_membership",
          target,
        );
        failed.add(target);
        continue;
      }
      for (const member of response.users) eligible.add(member);
      if (!batch.resolvedGroups.includes(target)) {
        batch.recipients = [...new Set([...batch.recipients, ...response.users])];
        batch.resolvedGroups.push(target);
      }
    } catch (error) {
      stopAfterSlackFailure(error);
      failed.add(target);
    }
  }
  if (!failed.size) {
    batch.cancelled = [
      ...new Set([
        ...batch.cancelled,
        ...batch.recipients.filter((recipient) =>
          !eligible.has(recipient) && !batch.delivered.includes(recipient)
        ),
      ]),
    ];
  }
  try {
    await store.save(batch);
  } catch (error) {
    stopAfterSlackFailure(error);
    return { failed: [...new Set([...failed, "delivery_state"])], interactive };
  }

  for (const recipient of batch.recipients) {
    if (batch.delivered.includes(recipient) || batch.cancelled.includes(recipient)) {
      continue;
    }
    if (!eligible.has(recipient)) {
      if (failed.size) failed.add(recipient);
      continue;
    }
    try {
      if (task.deleted) {
        failed.add(recipient);
        continue;
      }
      let teamNames: Record<string, string> = {};
      if (context.loadAccess) {
        const access = await context.loadAccess(
          task as Task,
          recipient,
          batch.workspaceId ?? workspaceId,
        );
        teamNames = access.teamNames ?? {};
        if (access.userId !== recipient || !canViewTask(task as Task, access)) {
          failed.add(recipient);
          continue;
        }
        if (
          !isCurrentAssignment(task, access) || !currentBinding(task, batch, recipient)
        ) {
          batch.cancelled = [...new Set([...batch.cancelled, recipient])];
          await store.save(batch);
          continue;
        }
      } else if (
        task.viewPerms !== undefined &&
        !(task.viewPerms.length === 1 && task.viewPerms[0] === "all")
      ) {
        failed.add(recipient);
        continue;
      }
      if (context.executionId) await context.prepareInteractivity?.();
      const dm = await client.conversations.open({ users: recipient });
      if (!dm.ok || !dm.channel?.id || !/^D[A-Z0-9]+$/.test(dm.channel.id)) {
        checkSlackConnection(dm, "open direct message");
        context.reportFailure?.("open recipient DM", dm.error ?? "missing_dm", recipient);
        failed.add(recipient);
        continue;
      }
      let invitation: AssignmentInvitation | undefined;
      let retrying = false;
      const details = assignmentInvitationDetails(task, recipient, batch.invitationKeys);
      const returnedBy = details.returnedBy;
      const note = details.creatorReturn ? undefined : details.note ??
        batch.assigned.map((id) => task.assignmentResponses?.[id]?.note).find((
          value,
        ) => value?.trim());
      if (context.executionId) {
        batch.invitations ??= {};
        invitation = batch.invitations[recipient];
        retrying = !!invitation;
        if (!invitation) {
          invitation = {
            id: crypto.randomUUID(),
            recipientId: recipient,
            status: "pending",
            executionId: context.executionId,
            ...(returnedBy ? { returnedBy } : {}),
            ...(details.creatorReturn ? { creatorReturn: true } : {}),
            ...(note ? { note } : {}),
          };
          batch.invitations[recipient] = invitation;
        } else if (invitation.status !== "pending") continue;
      }
      const text = assignmentNotificationText(
        task,
        recipient,
        invitation ?? { returnedBy, note, creatorReturn: details.creatorReturn },
        teamNames,
      );
      const deliveryKey = `${batch.id}:${recipient}`;
      if (retrying && invitation && client.conversations.history) {
        const history = await client.conversations.history({
          channel: dm.channel.id,
          limit: 100,
          include_all_metadata: true,
        });
        if (!history.ok || !Array.isArray(history.messages)) {
          failed.add(recipient);
          continue;
        }
        const sent = history.messages.find((entry) => {
          if (!entry || typeof entry !== "object") return false;
          const message = entry as {
            metadata?: { event_type?: string; event_payload?: { key?: string } };
            ts?: string;
          };
          return message.metadata?.event_type === "delebot_assignment" &&
            message.metadata.event_payload?.key === deliveryKey &&
            typeof message.ts === "string";
        }) as { ts: string } | undefined;
        if (sent) {
          invitation.channelId = dm.channel.id;
          invitation.messageTs = sent.ts;
          batch.delivered = [...new Set([...batch.delivered, recipient])];
          await store.save(batch);
          interactive ||= invitation.executionId === context.executionId;
          if (context.rememberTask) {
            await context.rememberTask(dm.channel.id, sent.ts, recipient, task.id).catch(
              () => undefined,
            );
          }
          continue;
        }
      }
      if (invitation && context.executionId) {
        invitation.executionId = context.executionId;
        await store.save(batch);
      }
      if (context.loadTask) {
        const latest = await context.loadTask(task.id);
        const freshAccess = latest && context.loadAccess
          ? await context.loadAccess(latest, recipient, batch.workspaceId)
          : { userId: recipient, teamIds: [] };
        if (
          !latest || latest.deleted || latest.completed ||
          !isCurrentAssignment(latest, freshAccess) ||
          !currentBinding(latest, batch, recipient, true)
        ) {
          batch.cancelled = [...new Set([...batch.cancelled, recipient])];
          if (invitation) invitation.status = "cancelled";
          await store.save(batch);
          continue;
        }
      }
      const sent = await client.chat.postMessage({
        channel: dm.channel.id,
        ...(invitation ? { client_msg_id: invitation.id } : {}),
        text,
        metadata: {
          event_type: "delebot_assignment",
          event_payload: { key: deliveryKey },
        },
        unfurl_links: false,
        unfurl_media: false,
        ...(invitation
          ? {
            blocks: assignmentBlocks(
              text,
              batch,
              invitation,
            ),
          }
          : { blocks: replyBlocks(text, dm.channel.id) }),
      });
      if (!sent.ok || !sent.ts) {
        context.reportFailure?.(
          "send assignment invitation",
          sent.error ?? "missing_timestamp",
          recipient,
        );
        checkSlackConnection(sent, "send notification");
        failed.add(recipient);
        continue;
      }
      if (invitation) {
        invitation.channelId = dm.channel.id;
        invitation.messageTs = sent.ts;
        interactive = true;
      }
      batch.delivered.push(recipient);
      if (context.rememberTask) {
        try {
          await context.rememberTask(dm.channel.id, sent.ts, recipient, task.id);
        } catch (error) {
          stopAfterSlackFailure(error);
          console.warn(
            JSON.stringify({ event: "assignment_context_save_failed", taskId: task.id }),
          );
        }
      }
      try {
        await store.save(batch);
      } catch (error) {
        stopAfterSlackFailure(error);
        return {
          failed: [
            ...new Set([
              ...failed,
              ...batch.recipients.filter((person) =>
                !batch.cancelled.includes(person) &&
                (person === recipient || !batch.delivered.includes(person))
              ),
            ]),
          ],
          interactive,
        };
      }
    } catch (error) {
      if (isSlackConnectionFailure(error)) {
        return {
          failed: [
            ...new Set([
              ...failed,
              recipient,
              ...batch.recipients.filter((user) =>
                !batch.delivered.includes(user) && !batch.cancelled.includes(user)
              ),
            ]),
          ],
          interactive,
          issues: [{
            operation: error instanceof SlackOperationError
              ? error.operation
              : "deliver assignment",
            code: String((error as { code: string }).code),
            target: recipient,
          }],
        };
      }
      failed.add(recipient);
    }
  }
  return { failed: [...failed], interactive };
}

export async function notifyAssignments(
  task: NotificationTask,
  assigned: string[],
  eventKey: string,
  workspaceId: string | undefined,
  client: NotificationClient,
  store: NotificationStore,
  context: NotificationContext = {},
): Promise<NotificationResult> {
  try {
    return await withKeyLock(task.id, () =>
      withKeyLock(
        `delivery:${task.id}:${eventKey}`,
        () =>
          notifyAssignmentsUnlocked(
            task,
            assigned,
            eventKey,
            workspaceId,
            client,
            store,
            context,
          ),
      ));
  } catch (error) {
    if (!isSlackConnectionFailure(error)) throw error;
    return {
      failed: ["delivery_state"],
      interactive: !!context.executionId,
      issues: [{
        operation: error instanceof SlackOperationError
          ? error.operation
          : "read assignment state",
        code: String((error as { code: string }).code),
        target: "delivery_state",
      }],
    };
  }
}

export async function notifyTaskAssignments(
  task: Task,
  workspaceId: string | undefined,
  client: NotificationClient,
  store: NotificationStore,
  context: NotificationContext = {},
): Promise<NotificationResult> {
  const failed = new Set<string>();
  const issues: NonNullable<NotificationResult["issues"]> = [];
  const deliveryContext = {
    ...context,
    reportFailure: (operation: string, code: string, target: string) => {
      issues.push({
        operation,
        code: /^[a-z_]+$/.test(code) ? code : "unknown_error",
        target,
      });
      context.reportFailure?.(operation, code, target);
    },
  };
  let interactive = false;
  for (const [eventKey, assigned] of Object.entries(task.assignmentEvents ?? {})) {
    if (!assigned.some((target) => target !== "all")) continue;
    const delivery = await notifyAssignments(
      task,
      assigned,
      eventKey,
      workspaceId,
      client,
      store,
      deliveryContext,
    );
    interactive ||= delivery.interactive;
    for (const target of delivery.failed) failed.add(target);
    for (const issue of delivery.issues ?? []) {
      if (
        !issues.some((item) =>
          item.operation === issue.operation && item.code === issue.code &&
          item.target === issue.target
        )
      ) issues.push(issue);
    }
    if (delivery.issues?.some(isSlackConnectionFailure)) break;
  }
  return { failed: [...failed], interactive, ...(issues.length ? { issues } : {}) };
}
