import { checkSlackConnection, stopAfterSlackFailure } from "./retry.ts";
import { delegationEndpoint, dispatchDelegation } from "./delegation_dispatch.ts";
import { describeTaskChanges } from "./task_changes.ts";
import { queueMessageAction } from "./action_feedback.ts";
import { messageSections, replyBlocks, taskTitle } from "./messages.ts";
import { validateHumanRecipients } from "./recipients.ts";
import {
  canAccessTask,
  canManageTask,
  isTaskOwner,
  taskOwners,
  taskRequestFields,
} from "../tasks/access.ts";
import type { Task, TaskAccess } from "../tasks/models.ts";
import { TaskLockTimeoutError, withKeyLock } from "../tasks/mutation.ts";
import {
  parseParticipation,
  type ParticipationBinding,
  type ParticipationDelivery,
  respondToCollaboration,
  respondToTaskAction,
  respondToTaskFields,
  taskActionApprovers,
  type TaskActionRequest,
  taskCanCollaborate,
  type TaskFieldRequest,
  type TaskParticipation,
} from "../tasks/participation.ts";
import type { TaskRepository } from "../tasks/repository.ts";
import { TaskAccessError, TaskCommandError, type TaskContext } from "../tasks/service.ts";
import type { TaskDisplays } from "./task_displays.ts";
import {
  escapeNotificationText as escape,
  type MessageBlocks,
  type NotificationClient,
  type NotificationContext,
  type NotificationResult,
  type NotificationStore,
  notifyTaskAssignments,
} from "./notifications.ts";

export const COLLAB_ACCEPT = "delebot_collab_accept";
export const COLLAB_REJECT = "delebot_collab_reject";
export const REQUEST_APPROVE = "delebot_request_approve";
export const REQUEST_REJECT = "delebot_request_reject";
export const COLLAB_REJECT_REASON = "delebot_collab_reject_reason";
export const REQUEST_REJECT_REASON = "delebot_request_reject_reason";
export const PARTICIPATION_ACTION_IDS = [
  COLLAB_ACCEPT,
  COLLAB_REJECT,
  REQUEST_APPROVE,
  REQUEST_REJECT,
  COLLAB_REJECT_REASON,
  REQUEST_REJECT_REASON,
];

export interface ParticipationClient extends NotificationClient {
  chat: NotificationClient["chat"] & {
    update(
      args: { channel: string; ts: string; text: string; blocks: MessageBlocks },
    ): Promise<{ ok: boolean; error?: string }>;
  };
}
type ParticipatingTask = Task & { participation?: TaskParticipation };
interface ActionReference {
  taskId: string;
  eventKey: string;
  recipientId: string;
  bindingId: string;
}
export interface ParticipationAction {
  actionId: string;
  value: string;
  userId: string;
  channelId: string;
  messageTs: string;
  executionId: string;
  actionTs?: string;
  note?: string;
}
export interface ParticipationDependencies {
  queueDeletion?: (
    task: Task,
    context: TaskContext,
    messageTs?: string,
  ) => Promise<unknown>;
  deliveryExecutionId?: string;
  client: ParticipationClient;
  repository: TaskRepository;
  loadAccess: NonNullable<NotificationContext["loadAccess"]>;
  rememberTask?: NotificationContext["rememberTask"];
  displays?: TaskDisplays;
  notificationStore?: NotificationStore;
}

function reference(value: string): ActionReference | undefined {
  try {
    const ref = JSON.parse(value);
    if (
      typeof ref.taskId === "string" && ref.taskId.length <= 400 &&
      typeof ref.eventKey === "string" && ref.eventKey.length <= 400 &&
      /^[UW][A-Z0-9]+$/.test(ref.recipientId) && /^[a-f0-9-]{36}$/.test(ref.bindingId)
    ) return ref;
  } catch (error) {
    stopAfterSlackFailure(error);
    return undefined;
  }
}
function blocks(
  task: Task,
  eventKey: string,
  recipientId: string,
  binding: ParticipationBinding,
  delivery: ParticipationDelivery,
  text: string,
): MessageBlocks {
  if (
    delivery.kind === "field" &&
    !task.participation?.fieldRequests?.[delivery.reference]?.patch
  ) return replyBlocks(text, "D");
  const value = JSON.stringify({
    taskId: task.id,
    eventKey,
    recipientId,
    bindingId: binding.id,
  });
  return [
    { type: "divider" },
    ...messageSections(text),
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: delivery.kind === "collaboration" ? COLLAB_ACCEPT : REQUEST_APPROVE,
          text: {
            type: "plain_text",
            text: delivery.kind === "collaboration"
              ? "Accept collaboration"
              : "Approve request",
          },
          value,
          style: "primary",
        },
        {
          type: "button",
          action_id: delivery.kind === "collaboration" ? COLLAB_REJECT : REQUEST_REJECT,
          text: {
            type: "plain_text",
            text: delivery.kind === "collaboration"
              ? "Reject collaboration"
              : "Reject request",
          },
          value,
        },
        ...[{
          type: "button" as const,
          action_id: delivery.kind === "collaboration"
            ? COLLAB_REJECT_REASON
            : REQUEST_REJECT_REASON,
          text: { type: "plain_text" as const, text: "Reject with reason…" },
          value,
        }],
      ],
    },
    { type: "divider" },
  ];
}

function state(
  task: ParticipatingTask,
  eventKey: string,
  delivery: ParticipationDelivery,
  userId: string,
): ParticipationBinding["status"] {
  if (delivery.kind === "collaboration") {
    if (task.deleted) return "cancelled";
    const invitation = task.participation?.collaborators[userId];
    if (
      !invitation || invitation.eventKey !== eventKey ||
      !taskCanCollaborate(task, invitation.invitedBy)
    ) return "cancelled";
    return invitation.status;
  }
  if (delivery.kind === "field") {
    const request = task.participation?.fieldRequests?.[delivery.reference];
    if (!request || task.deleted) return "cancelled";
    return request.status;
  }
  const request = task.participation?.requests[delivery.reference];
  if (!request) return "cancelled";
  if (task.deleted && request.status === "pending") return "cancelled";
  return request.status;
}

export function requestStatusText(task: Task, request: TaskActionRequest): string {
  const kind = request.kind === "complete"
    ? "Completion"
    : request.kind === "incomplete"
    ? "Reopening"
    : "Deletion";
  const withdrawn = request.status === "cancelled" &&
    request.resolvedBy === request.requestedBy && !task.deleted;
  const status = request.status === "pending"
    ? "requested"
    : `request ${withdrawn ? "withdrawn" : request.status}`;
  const emoji = request.status === "approved"
    ? "✅"
    : request.status === "rejected" || request.status === "cancelled"
    ? "❌"
    : "⏳";
  return `${taskTitle(task)}\n\n${emoji} ${kind} ${status}${
    request.status === "pending"
      ? ` by <@${request.requestedBy}>`
      : request.resolvedBy
      ? ` by <@${request.resolvedBy}>`
      : ""
  }.${
    request.status === "approved" && request.kind === "delete"
      ? ` Task deleted by <@${request.resolvedBy}>.`
      : ""
  }${request.rejectionNote ? `\n\n*Reason:* ${escape(request.rejectionNote)}` : ""}`;
}

export function collaborationStatusText(
  task: Task,
  delivery: ParticipationDelivery,
): string {
  if (
    delivery.recipients.every((user) =>
      task.participation?.collaborators[user]?.eventKey === delivery.reference &&
      task.participation.collaborators[user].status === "cancelled"
    )
  ) {
    return `${taskTitle(task)}\n\n↩️ Collaboration request withdrawn.`;
  }
  const statuses = delivery.recipients.map((user) => {
    const invitation = task.participation?.collaborators[user];
    const status = invitation?.eventKey === delivery.reference
      ? invitation.status
      : "cancelled";
    return `<@${user}> ${
      status === "accepted" ? "✅" : status === "pending" ? "⏳" : "❌"
    } ${status}${
      invitation?.eventKey === delivery.reference && invitation.rejectionNote
        ? ` — ${escape(invitation.rejectionNote)}`
        : ""
    }`;
  });
  return `${taskTitle(task)}\n\nCollaboration requested.\n${statuses.join("\n")}`;
}

export function fieldRequestStatusText(
  task: Task,
  request: TaskFieldRequest,
): string {
  const fields = request.fields.map((field) =>
    ({
      name: "name",
      owners: "owners",
      assignees: "assign",
      description: "description",
      phase: "phase",
      priority: "priority",
      dueDate: "due date",
      links: "links",
      jiraLinks: "Jira links",
      githubLinks: "GitHub links",
      completed: "completion",
      viewPerms: "view permissions",
      editPerms: "Access",
    })[field]
  ).join(", ");
  const withdrawn = request.status === "cancelled" &&
    request.resolvedBy === request.requestedBy && !task.deleted;
  const status = request.status === "pending"
    ? `⏳ Changes requested by <@${request.requestedBy}>: *${fields}*`
    : request.status === "approved"
    ? `✅ Changes approved${
      request.resolvedBy ? ` by <@${request.resolvedBy}>` : ""
    }: *${fields}*`
    : request.status === "rejected"
    ? `❌ Changes rejected${
      request.resolvedBy ? ` by <@${request.resolvedBy}>` : ""
    }: *${fields}*`
    : `↩️ Change request ${withdrawn ? "withdrawn" : "cancelled"}${
      request.resolvedBy ? ` by <@${request.resolvedBy}>` : ""
    }: *${fields}*`;
  return `${taskTitle(task)}\n\n${status}.${
    request.rejectionNote ? `\n\n*Reason:* ${escape(request.rejectionNote)}` : ""
  }`;
}

function textFor(
  task: ParticipatingTask,
  delivery: ParticipationDelivery,
  userId: string,
): string {
  const title = taskTitle(task);
  if (delivery.kind === "collaboration") {
    const invitation = task.participation!.collaborators[userId];
    return `<@${invitation.invitedBy}> invited you to collaborate on task ${title}.\n\nAccept or reject below, or reply with \`collab accept\` or \`collab reject\`. Collaboration does not change the assignee.`;
  }
  if (delivery.kind === "field") {
    const request = task.participation!.fieldRequests![delivery.reference];
    const fields = request.fields.map((field) =>
      ({
        name: "name",
        owners: "owners",
        assignees: "assign",
        description: "description",
        phase: "phase",
        priority: "priority",
        dueDate: "due date",
        links: "links",
        jiraLinks: "Jira links",
        githubLinks: "GitHub links",
        completed: "completion",
        viewPerms: "view permissions",
        editPerms: "Access",
      })[field]
    ).join(", ");
    return `<@${request.requestedBy}> requests changes to fields: ${fields}.` +
      (request.patch
        ? `\n\n*Proposed changes:*\n${
          Object.entries({ ...request.patch, ...request.patch.set }).filter(([key]) =>
            !["set", "clear"].includes(key)
          ).map(([key, value]) =>
            `${escape(key)}: ${
              escape(Array.isArray(value) ? value.join(", ") : String(value))
            }`
          ).join("\n")
        }${
          request.patch.clear?.length
            ? `\nClear: ${request.patch.clear.map(escape).join(", ")}`
            : ""
        }`
        : "");
  }
  const request = task.participation!.requests[delivery.reference];
  return `<@${request.requestedBy}> requests ${
    request.kind === "complete"
      ? "completion"
      : request.kind === "incomplete"
      ? "reopening"
      : "deletion"
  } of task ${title}.\n\nOnly someone in the task's Access field can approve this request.`;
}

async function accessFor(
  task: Task,
  userId: string,
  workspaceId: string | undefined,
  context: NotificationContext,
): Promise<TaskAccess> {
  const access = context.loadAccess
    ? await context.loadAccess(task, userId, workspaceId)
    : { userId, teamIds: [] };
  if (access.userId !== userId) throw new Error("Recipient identity mismatch.");
  return access;
}

export async function notifyParticipation(
  task: ParticipatingTask,
  workspaceId: string | undefined,
  client: ParticipationClient,
  context: NotificationContext,
  repository: TaskRepository,
): Promise<NotificationResult> {
  return await withKeyLock(task.id, async () => {
    const current = await repository.findById(task.id) as ParticipatingTask | null;
    if (!current?.participation) return { failed: [], interactive: false };
    current.participation = parseParticipation(current.participation);
    let closedRequests = false;
    for (const request of Object.values(current.participation.requests)) {
      if (
        request.status === "pending" &&
        (current.deleted || (current.completed && request.kind === "complete") ||
          (!current.completed && request.kind === "incomplete"))
      ) {
        request.status = "cancelled";
        closedRequests = true;
      }
    }
    for (const request of Object.values(current.participation.fieldRequests ?? {})) {
      if (request.status !== "pending") continue;
      if (current.deleted) {
        request.status = "cancelled";
        closedRequests = true;
      } else if (
        request.fields.every((field) =>
          !current.blockedFields?.includes(field) &&
          !taskRequestFields(current).includes(field)
        )
      ) {
        request.status = request.patch ? "cancelled" : "approved";
        closedRequests = true;
      }
    }
    if (closedRequests) await repository.save(current);
    const updateMessage = async (
      args: Parameters<ParticipationClient["chat"]["update"]>[0],
    ) => {
      const result = await client.chat.update(args);
      checkSlackConnection(result, "update request message");
      return result;
    };
    const failed = new Set<string>();
    let confirmationsChanged = false;
    const originalLoadAccess = context.loadAccess;
    const accessCache = new Map<string, ReturnType<typeof accessFor>>();
    context = {
      ...context,
      loadAccess: (subject, user, workspace) => {
        const key = `${user}:${workspace ?? ""}`;
        if (!accessCache.has(key)) {
          accessCache.set(
            key,
            originalLoadAccess
              ? originalLoadAccess(subject, user, workspace)
              : Promise.resolve({ userId: user, teamIds: [] }),
          );
        }
        return accessCache.get(key)!;
      },
    };
    for (const request of Object.values(current.participation.fieldRequests ?? {})) {
      for (const message of request.confirmations ?? []) {
        try {
          const access = await accessFor(current, message.userId, workspaceId, context);
          const text = canAccessTask({ ...current, deleted: false }, access)
            ? fieldRequestStatusText(current, request)
            : "This task is no longer available.";
          if (message.renderedText === text) continue;
          const updated = await updateMessage({
            channel: message.channelId,
            ts: message.messageTs,
            text,
            blocks: replyBlocks(
              text,
              message.channelId,
              message.threadTs === message.messageTs
                ? undefined
                : message.threadTs ?? message.messageTs,
            ),
          });
          if (
            !updated.ok &&
            !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
          ) failed.add(message.userId);
          else {
            message.renderedText = text;
            confirmationsChanged = true;
          }
        } catch (error) {
          stopAfterSlackFailure(error);
          failed.add(message.userId);
        }
      }
    }
    for (const request of Object.values(current.participation.requests)) {
      for (const message of request.confirmations ?? []) {
        try {
          const access = await accessFor(current, message.userId, workspaceId, context);
          const visible = canAccessTask({ ...current, deleted: false }, access);
          const text = visible
            ? requestStatusText(current, request)
            : "This task is no longer available.";
          if (message.renderedText === text) continue;
          const updated = await updateMessage({
            channel: message.channelId,
            ts: message.messageTs,
            text,
            blocks: replyBlocks(
              text,
              message.channelId,
              message.threadTs === message.messageTs
                ? undefined
                : message.threadTs ?? message.messageTs,
            ),
          });
          if (
            !updated.ok &&
            !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
          ) failed.add(message.userId);
          else {
            message.renderedText = text;
            confirmationsChanged = true;
          }
        } catch (error) {
          stopAfterSlackFailure(error);
          failed.add(message.userId);
        }
      }
    }
    let interactive = false;
    for (
      const [eventKey, delivery] of Object.entries(current.participation.deliveryEvents)
    ) {
      delivery.workspaceId ??= workspaceId;
      const workspace = delivery.workspaceId;
      delivery.deliveries ??= {};
      for (const message of delivery.confirmations ?? []) {
        try {
          const access = await accessFor(current, message.userId, workspace, context);
          const text = canAccessTask(current, access)
            ? collaborationStatusText(current, delivery)
            : "This task is no longer available.";
          if (message.renderedText === text) continue;
          const updated = await updateMessage({
            channel: message.channelId,
            ts: message.messageTs,
            text,
            blocks: replyBlocks(
              text,
              message.channelId,
              message.threadTs === message.messageTs
                ? undefined
                : message.threadTs ?? message.messageTs,
            ),
          });
          if (
            !updated.ok &&
            !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
          ) failed.add(message.userId);
          else {
            message.renderedText = text;
            confirmationsChanged = true;
          }
        } catch (error) {
          stopAfterSlackFailure(error);
          failed.add(message.userId);
        }
      }
      const users = new Set<string>();
      const request = current.participation.requests[delivery.reference];
      const principals = delivery.kind === "approval" || delivery.kind === "field"
        ? delivery.kind === "field" &&
            current.participation.fieldRequests?.[delivery.reference]?.fields.includes(
              "owners",
            )
          ? taskOwners(current)
          : taskActionApprovers(current)
        : delivery.recipients;
      const active = !current.deleted &&
        (delivery.kind === "approval"
          ? request?.status === "pending"
          : delivery.kind === "field"
          ? current.participation.fieldRequests?.[delivery.reference]?.status ===
            "pending"
          : !current.completed);
      if (active) {
        for (const principal of principals) {
          if (/^[UW][A-Z0-9]+$/.test(principal)) {
            users.add(principal);
            continue;
          }
          if (!/^S[A-Z0-9]+$/.test(principal)) continue;
          try {
            const group = await client.usergroups.users.list({
              usergroup: principal,
              include_disabled: false,
              ...(workspace ? { team_id: workspace } : {}),
            });
            if (
              !group.ok || !Array.isArray(group.users) ||
              !group.users.every((user) =>
                typeof user === "string" && /^[UW][A-Z0-9]+$/.test(user)
              )
            ) {
              failed.add(principal);
              continue;
            }
            for (const user of group.users) users.add(user);
          } catch (error) {
            stopAfterSlackFailure(error);
            failed.add(principal);
          }
        }
      }
      for (const [userId, binding] of Object.entries(delivery.deliveries)) {
        if (!binding.messageTs || !binding.channelId || binding.messageRemoved) continue;
        try {
          const access = await accessFor(current, userId, workspace, context);
          let nextStatus = state(current, eventKey, delivery, userId);
          if (
            !canAccessTask({ ...current, deleted: false }, access) ||
            ((delivery.kind === "approval" || delivery.kind === "field") &&
              nextStatus === "pending" &&
              (!canManageTask(current, access) ||
                (delivery.kind === "field" &&
                  current.participation.fieldRequests?.[delivery.reference]?.fields
                    .includes("owners") &&
                  !isTaskOwner(current, userId))))
          ) nextStatus = "cancelled";
          if (nextStatus === "pending") {
            const text = textFor(current, delivery, userId);
            if (binding.renderedText !== text || binding.status !== "pending") {
              const updated = await updateMessage({
                channel: binding.channelId,
                ts: binding.messageTs,
                text,
                blocks: blocks(current, eventKey, userId, binding, delivery, text),
              });
              if (
                !updated.ok &&
                !["message_not_found", "message_not_modified"].includes(
                  updated.error ?? "",
                )
              ) {
                failed.add(userId);
                continue;
              }
              binding.renderedText = text;
              binding.status = "pending";
              await repository.save(current);
            }
            continue;
          }
          const previousStatus = binding.status;
          binding.status = nextStatus;
          const withdrawn = !current.deleted &&
            (delivery.kind === "collaboration"
              ? current.participation.collaborators[userId]?.status === "cancelled" &&
                current.participation.collaborators[userId].eventKey === eventKey
              : delivery.kind === "field"
              ? current.participation.fieldRequests?.[delivery.reference]?.status ===
                  "cancelled" &&
                current.participation.fieldRequests[delivery.reference].resolvedBy ===
                  current.participation.fieldRequests[delivery.reference].requestedBy
              : request?.status === "cancelled" &&
                request.resolvedBy === request.requestedBy);
          if (
            (withdrawn || (current.deleted && nextStatus === "cancelled")) &&
            client.chat.delete
          ) {
            const removed = await client.chat.delete({
              channel: binding.channelId,
              ts: binding.messageTs,
            });
            if (!removed.ok && removed.error !== "message_not_found") {
              failed.add(userId);
              binding.status = previousStatus;
              continue;
            }
            binding.messageRemoved = true;
            await repository.save(current);
            continue;
          }
          const visible = canAccessTask({ ...current, deleted: false }, access);
          const text = !visible
            ? "This task is no longer available."
            : delivery.kind === "field"
            ? fieldRequestStatusText(
              current,
              current.participation.fieldRequests![delivery.reference],
            )
            : delivery.kind === "approval" && request
            ? requestStatusText(current, request) +
              (request.status === "rejected" && request.resolvedBy === userId
                ? "\n\nYou rejected this request."
                : "")
            : `${taskTitle(current)}\n\n${
              nextStatus === "accepted" ? "✅" : "❌"
            } Collaboration ${nextStatus} by <@${userId}>.${
              current.participation.collaborators[userId]?.rejectionNote
                ? `\n\n*Reason:* ${
                  escape(current.participation.collaborators[userId].rejectionNote!)
                }`
                : ""
            }`;
          if (previousStatus === nextStatus && binding.renderedText === text) continue;
          const updated = await updateMessage({
            channel: binding.channelId,
            ts: binding.messageTs,
            text,
            blocks: replyBlocks(text, binding.channelId),
          });
          if (
            !updated.ok &&
            !["message_not_found", "message_not_modified"].includes(updated.error ?? "")
          ) {
            failed.add(userId);
            binding.status = previousStatus;
            continue;
          }
          binding.renderedText = text;
          try {
            if (visible && context.rememberTask && !binding.contextSaved) {
              binding.contextSaved = await context.rememberTask(
                binding.channelId,
                binding.messageTs,
                userId,
                current.id,
              ).then(() => true).catch(() => false);
            }
          } catch (error) {
            stopAfterSlackFailure(error);
            console.warn(
              JSON.stringify({
                event: "participation_context_save_failed",
                taskId: current.id,
              }),
            );
          }
          await repository.save(current);
        } catch (error) {
          stopAfterSlackFailure(error);
          failed.add(userId);
        }
      }
      for (const userId of users) {
        if (state(current, eventKey, delivery, userId) !== "pending") continue;
        try {
          const access = await accessFor(current, userId, workspace, context);
          if (
            !canAccessTask(current, access) ||
            ((delivery.kind === "approval" || delivery.kind === "field") &&
              !canManageTask(current, access))
          ) {
            continue;
          }
          let binding = delivery.deliveries[userId];
          if (binding?.messageTs) {
            if (context.rememberTask && !binding.contextSaved && binding.channelId) {
              binding.contextSaved = await context.rememberTask(
                binding.channelId,
                binding.messageTs,
                userId,
                current.id,
              ).then(() => true).catch(() => false);
              await repository.save(current);
            }
            continue;
          }
          binding ??= {
            id: crypto.randomUUID(),
            executionId: context.executionId ?? "commands",
            status: "pending",
          };
          if (context.executionId) binding.executionId = context.executionId;
          delivery.deliveries[userId] = binding;
          await repository.save(current);
          const dm = await client.conversations.open({ users: userId });
          if (!dm.ok || !dm.channel?.id || !/^D[A-Z0-9]+$/.test(dm.channel.id)) {
            checkSlackConnection(dm, "open direct message");
            failed.add(userId);
            continue;
          }
          if (
            context.executionId &&
            (delivery.kind !== "field" ||
              !!current.participation.fieldRequests?.[delivery.reference]?.patch)
          ) {
            await context.prepareInteractivity?.();
          }
          const text = textFor(current, delivery, userId);
          const sent = await client.chat.postMessage(
            {
              channel: dm.channel.id,
              text,
              unfurl_links: false,
              unfurl_media: false,
              ...(context.executionId &&
                  (delivery.kind !== "field" ||
                    !!current.participation.fieldRequests?.[delivery.reference]?.patch)
                ? { blocks: blocks(current, eventKey, userId, binding, delivery, text) }
                : { blocks: replyBlocks(text, dm.channel.id) }),
              client_msg_id: binding.id,
            } as Parameters<ParticipationClient["chat"]["postMessage"]>[0],
          );
          if (!sent.ok || !sent.ts) {
            checkSlackConnection(sent, "send notification");
            failed.add(userId);
            continue;
          }
          binding.channelId = dm.channel.id;
          binding.messageTs = sent.ts;
          binding.renderedText = text;
          await repository.save(current);
          if (context.rememberTask) {
            binding.contextSaved = await context.rememberTask(
              dm.channel.id,
              sent.ts,
              userId,
              current.id,
            ).then(() => true).catch(() => false);
            await repository.save(current);
          }
          if (
            context.executionId &&
            (delivery.kind !== "field" ||
              !!current.participation.fieldRequests?.[delivery.reference]?.patch)
          ) interactive = true;
        } catch (error) {
          stopAfterSlackFailure(error);
          failed.add(userId);
        }
      }
    }
    if (confirmationsChanged) await repository.save(current);
    return { failed: [...failed], interactive };
  });
}

export async function handleParticipationAction(
  action: ParticipationAction,
  dependencies: ParticipationDependencies,
): Promise<{ ok: boolean; error?: string; interactive?: boolean }> {
  const ref = reference(action.value);
  if (!ref) return { ok: false, error: "This control is not available." };
  try {
    return await withKeyLock(
      `response:${ref.taskId}`,
      () => handleParticipationActionUnlocked(action, dependencies),
    );
  } catch (error) {
    return {
      ok: false,
      error: error instanceof TaskLockTimeoutError
        ? error.message
        : "I could not load this request. Please retry.",
    };
  }
}

async function handleParticipationActionUnlocked(
  action: ParticipationAction,
  dependencies: ParticipationDependencies,
): Promise<{ ok: boolean; error?: string; interactive?: boolean }> {
  try {
    const ref = reference(action.value);
    if (
      !ref || ref.recipientId !== action.userId ||
      !PARTICIPATION_ACTION_IDS.includes(action.actionId)
    ) return { ok: false, error: "This control is not available." };
    const task = await dependencies.repository.findById(ref.taskId) as
      | ParticipatingTask
      | null;
    const delivery = task?.participation?.deliveryEvents[ref.eventKey];
    const binding = delivery?.deliveries?.[action.userId];
    if (
      !task || !delivery || !binding || binding.id !== ref.bindingId ||
      binding.executionId !== action.executionId ||
      binding.channelId !== action.channelId || binding.messageTs !== action.messageTs
    ) return { ok: false, error: "This control is not available." };
    const isCollaboration = action.actionId === COLLAB_ACCEPT ||
      action.actionId === COLLAB_REJECT;
    if ((delivery.kind === "collaboration") !== isCollaboration) {
      return { ok: false, error: "This control does not match the request." };
    }
    const context: TaskContext = {
      userId: action.userId,
      channelId: action.channelId,
      messageTs: action.actionTs ??
        `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(3, "0")}`,
    };
    let current = task;
    if (
      binding.status === "pending" &&
      state(task, ref.eventKey, delivery, action.userId) === "pending"
    ) {
      const access = await dependencies.loadAccess(
        task,
        action.userId,
        delivery.workspaceId,
      );
      if (delivery.kind === "field" && action.actionId === REQUEST_APPROVE) {
        const patch = task.participation!.fieldRequests?.[delivery.reference]?.patch;
        await validateHumanRecipients(dependencies.client, [
          ...patch?.assignees ?? [],
          ...patch?.set?.assignees ?? [],
          ...patch?.owners ?? [],
          ...patch?.set?.owners ?? [],
        ], delivery.workspaceId);
        const groups = [
          ...new Set(
            [...patch?.assignees ?? [], ...patch?.set?.assignees ?? []].filter((id) =>
              /^S[A-Z0-9]+$/.test(id)
            ),
          ),
        ];
        context.groupMembers = {};
        for (const group of groups) {
          const members = await dependencies.client.usergroups.users.list({
            usergroup: group,
            include_disabled: false,
            ...(delivery.workspaceId ? { team_id: delivery.workspaceId } : {}),
          });
          if (
            !members.ok || !Array.isArray(members.users) || !members.users.length ||
            !members.users.every((id) =>
              typeof id === "string" && /^[UW][A-Z0-9]+$/.test(id)
            )
          ) {
            throw new TaskCommandError(
              "The proposed team could not be verified. Please retry.",
            );
          }
          context.groupMembers[group] = members.users as string[];
        }
      }
      const result = delivery.kind === "field"
        ? await respondToTaskFields(
          task,
          delivery.reference,
          action.actionId === REQUEST_APPROVE,
          context,
          dependencies.repository,
          access,
          action.note,
        )
        : isCollaboration
        ? await respondToCollaboration(
          task,
          action.actionId === COLLAB_ACCEPT ? "accept" : "reject",
          context,
          dependencies.repository,
          access,
          ref.eventKey,
          action.note,
        )
        : await respondToTaskAction(
          task,
          delivery.reference,
          action.actionId === REQUEST_APPROVE ? "approve" : "reject",
          context,
          dependencies.repository,
          access,
          action.note,
        );
      current = result.task;
    }
    if (current.deleted && dependencies.queueDeletion) {
      await dependencies.queueDeletion(current, {
        ...context,
        threadTs: action.messageTs,
      }, action.messageTs);
      return { ok: true };
    }
    const assignments =
      (current.deleted || current.completed || delivery.kind === "field") &&
        dependencies.notificationStore
        ? await notifyTaskAssignments(
          current,
          delivery.workspaceId,
          dependencies.client,
          dependencies.notificationStore,
          {
            loadAccess: dependencies.loadAccess,
            executionId: dependencies.deliveryExecutionId ?? action.executionId,
          },
        )
        : { failed: [], interactive: false };
    const notifications = await notifyParticipation(
      current,
      delivery.workspaceId,
      dependencies.client,
      {
        loadAccess: dependencies.loadAccess,
        rememberTask: dependencies.rememberTask,
        executionId: dependencies.deliveryExecutionId ?? action.executionId,
      },
      dependencies.repository,
    );
    notifications.failed = [...new Set([...notifications.failed, ...assignments.failed])];
    if (dependencies.displays) {
      try {
        await dependencies.displays.refresh(
          current,
          current.deleted
            ? {
              eventKey: `${context.channelId}:${context.messageTs}`,
              text: requestStatusText(
                current,
                current.participation!.requests[delivery.reference],
              ),
              sourceChannel: action.channelId,
              sourceThread: action.messageTs,
              directMessage: true,
              actorId: action.userId,
            }
            : delivery.kind === "field" &&
                current.participation?.fieldRequests?.[delivery.reference]?.status ===
                  "approved"
            ? {
              eventKey: `${context.channelId}:${context.messageTs}`,
              before: task,
              directMessage: true,
              actorId: action.userId,
              sourceChannel: action.channelId,
              sourceThread: action.messageTs,
              text: `📝 ${taskTitle(current)} ${
                describeTaskChanges(task, current)
              }. Amended by <@${action.userId}>.`,
            }
            : undefined,
        );
      } catch (error) {
        stopAfterSlackFailure(error);
        console.warn(
          JSON.stringify({
            event: "participation_display_refresh_failed",
            taskId: current.id,
          }),
        );
      }
    }
    if (
      dependencies.notificationStore && dependencies.client.functions &&
      !notifications.failed.length &&
      (!dependencies.deliveryExecutionId ||
        dependencies.deliveryExecutionId === action.executionId)
    ) {
      await withKeyLock(task.id, async () => {
        const final = await dependencies.repository.findById(task.id) as
          | ParticipatingTask
          | null;
        if (
          !final?.participation ||
          final.participation.completedExecutions?.includes(action.executionId)
        ) return;
        const pendingParticipation = Object.values(final.participation.deliveryEvents)
          .some((event) =>
            (event.kind !== "field" ||
              !!final.participation!.fieldRequests?.[event.reference]?.patch) &&
            Object.values(event.deliveries ?? {}).some((item) =>
              item.executionId === action.executionId && item.status === "pending"
            )
          );
        if (pendingParticipation) return;
        for (const key of Object.keys(final.assignmentEvents ?? {})) {
          const batch = await dependencies.notificationStore!.get(`${final.id}:${key}`);
          if (
            Object.values(batch?.invitations ?? {}).some((item) =>
              item.executionId === action.executionId && item.status === "pending" &&
              !item.messageRemoved
            )
          ) return;
        }
        final.participation.completedExecutions = [
          ...new Set([
            ...final.participation.completedExecutions ?? [],
            action.executionId,
          ]),
        ];
        await dependencies.repository.save(final);
        const completed = await dependencies.client.functions!.completeSuccess({
          function_execution_id: action.executionId,
          outputs: { ignored: false },
        });
        if (
          !completed.ok &&
          !["already_complete", "function_execution_already_completed"].includes(
            completed.error ?? "",
          )
        ) {
          final.participation.completedExecutions = final.participation
            .completedExecutions.filter((id) => id !== action.executionId);
          await dependencies.repository.save(final);
          throw new Error("Cannot finish participation interaction.");
        }
      });
    }
    return {
      ok: !notifications.failed.length,
      ...(notifications.failed.length
        ? {
          error:
            "The response was saved, but some messages could not be updated. Try again.",
        }
        : {}),
      interactive: notifications.interactive || assignments.interactive,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof TaskAccessError || error instanceof TaskCommandError
        ? error.message
        : "I could not apply this response. Please try again.",
    };
  }
}

export const PARTICIPATION_REJECT_VIEW = "delebot_participation_reject";

export async function participationBlockActionHandler(
  { body, action, client }:
    import("deno-slack-sdk/functions/interactivity/types.ts").ActionContext<
      Record<string, unknown>
    >,
  dispatch = dispatchDelegation,
) {
  const raw = action as unknown as {
    action_id: string;
    value: string;
    action_ts?: string;
  };
  const container = body.container as { channel_id?: string; message_ts?: string };
  const submitted: ParticipationAction = {
    actionId: raw.action_id,
    value: raw.value,
    actionTs: raw.action_ts,
    userId: body.user.id,
    channelId: container.channel_id ?? "",
    messageTs: container.message_ts ?? "",
    executionId: body.function_data.execution_id,
  };
  try {
    const workerUrl = await delegationEndpoint(client);
    if ([COLLAB_REJECT_REASON, REQUEST_REJECT_REASON].includes(submitted.actionId)) {
      submitted.actionId = submitted.actionId === COLLAB_REJECT_REASON
        ? COLLAB_REJECT
        : REQUEST_REJECT;
      const opened = await client.views.open({
        interactivity_pointer: body.interactivity.interactivity_pointer,
        view: {
          type: "modal",
          callback_id: PARTICIPATION_REJECT_VIEW,
          title: { type: "plain_text", text: "Reject request" },
          submit: { type: "plain_text", text: "Reject" },
          close: { type: "plain_text", text: "Cancel" },
          private_metadata: JSON.stringify({
            action: submitted,
            workerUrl,
          }),
          blocks: [{
            type: "input",
            block_id: "rejection_note",
            optional: true,
            label: { type: "plain_text", text: "Reason (optional)" },
            element: {
              type: "plain_text_input",
              action_id: "note",
              multiline: true,
              max_length: 2000,
            },
          }],
        },
      });
      if (!opened.ok) throw new Error("Cannot open rejection form.");
    } else {
      const ref = reference(submitted.value);
      if (ref?.recipientId !== submitted.userId) throw new Error("Invalid recipient.");
      await queueMessageAction(
        client,
        submitted.channelId,
        submitted.messageTs,
        body.message as { text?: string; blocks?: MessageBlocks } | undefined,
        () =>
          dispatch(
            workerUrl,
            { kind: "participation_action", action: submitted },
            submitted.channelId,
            submitted.userId,
          ),
      );
    }
  } catch (error) {
    stopAfterSlackFailure(error);
    await client.chat.postEphemeral({
      channel: submitted.channelId,
      user: submitted.userId,
      text: "Slack could not receive your response. Please retry.",
    });
  }
}

export async function participationViewSubmissionHandler(
  { body, view, client }:
    import("deno-slack-sdk/functions/interactivity/types.ts").ViewSubmissionContext<
      Record<string, unknown>
    >,
  dispatch = dispatchDelegation,
) {
  try {
    const metadata = JSON.parse(view.private_metadata ?? "");
    const action = metadata.action as ParticipationAction;
    const note = view.state.values.rejection_note?.note?.value ?? "";
    if (
      action?.userId !== body.user.id ||
      ![COLLAB_REJECT, REQUEST_REJECT].includes(action.actionId) || note.length > 2000
    ) throw new Error("Invalid rejection.");
    const send = () =>
      dispatch(
        metadata.workerUrl,
        { kind: "participation_action", action: { ...action, note } },
        action.channelId,
        action.userId,
      );
    if (client) {
      await queueMessageAction(
        client,
        action.channelId,
        action.messageTs,
        metadata.message,
        send,
      );
    } else await send();
    return { response_action: "clear" as const };
  } catch (error) {
    stopAfterSlackFailure(error);
    return {
      response_action: "errors" as const,
      errors: { rejection_note: "Slack could not receive your rejection. Please retry." },
    };
  }
}
