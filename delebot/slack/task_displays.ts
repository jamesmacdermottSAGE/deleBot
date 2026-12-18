import { checkSlackConnection, retrySlack, stopAfterSlackFailure } from "./retry.ts";
import {
  assignmentNoticeKeys,
  assignmentNoticeSubjects,
  assignmentUpdateText,
} from "./assignment_updates.ts";
import { withKeyLock } from "../tasks/mutation.ts";
import { SlackTaskRepository } from "../tasks/repository.ts";
import { SlackDmContexts } from "./dm_context.ts";
import { DefineDatastore, Schema } from "deno-slack-sdk/mod.ts";
import {
  canAccessTask,
  canManageTask,
  isActiveAssignee,
  isPublicTask,
  isTaskOwner,
  taskOwners,
} from "../tasks/access.ts";
import type { Task, TaskAccess } from "../tasks/models.ts";
import {
  formatTask,
  formatTaskRestrictions,
  replyBlocks,
  separatedSections,
  splitTaskReply,
  taskTitle,
} from "./messages.ts";
import type { SlackAPIClient } from "deno-slack-api/types.ts";
import { taskAccessLoader } from "./access_context.ts";
import {
  assignmentAcceptedBy,
  assignmentBlocks,
  type AssignmentInvitation,
  assignmentInvitationDetails,
  assignmentNotificationText,
  currentBinding,
  type MessageBlocks,
  type NotificationBatch,
  SlackNotificationStore,
} from "./notifications.ts";

export function taskDisplays(client: SlackAPIClient): TaskDisplays {
  return new SlackTaskDisplays(
    client,
    taskAccessLoader(client),
    (id) => new SlackTaskRepository(client).findById(id),
    async (channel, ts, user, taskId) => {
      const contexts = new SlackDmContexts(client);
      await contexts.save(channel, ts, user, [taskId], "context");
      if (!channel.startsWith("D")) {
        await contexts.save(channel, ts, "*", [taskId], "context");
      }
    },
  );
}

export const TaskDisplaysDatastore = DefineDatastore({
  name: "task_displays",
  primary_key: "id",
  attributes: {
    id: { type: Schema.types.string },
    task_id: { type: Schema.types.string },
    channel_id: { type: Schema.types.string },
    message_ts: { type: Schema.types.string },
    user_id: { type: Schema.types.string },
    part: { type: Schema.types.integer },
    thread_ts: { type: Schema.types.string },
    kind: { type: Schema.types.string },
    assignment_keys: { type: Schema.types.array, items: { type: Schema.types.string } },
    notice_actor: { type: Schema.types.string },
    assignment_detail: { type: Schema.types.string },
    rendered_text: { type: Schema.types.string },
    rendered_hash: { type: Schema.types.string },
  },
});
export interface TaskUpdateNotice {
  before?: Task;
  acceptedUserId?: string;
  respondedUserId?: string;
  eventKey: string;
  text: string;
  sourceChannel: string;
  sourceThread: string;
  notifyNewAssignees?: boolean;
  directMessage?: boolean;
  actorId?: string;
  preserveCreationThread?: boolean;
  accessGrantedTo?: string[];
}
type TrackedMessageKind =
  | "card"
  | "notice"
  | "invitation"
  | "assignment-confirmation"
  | "blocked-fields"
  | "request-fields";
export interface TaskDisplays {
  track(
    taskId: string,
    channel: string,
    ts: string,
    user: string,
    part?: number,
    threadTs?: string,
    kind?: TrackedMessageKind,
    summary?: { assignmentKeys?: string[]; detail?: string; text: string },
  ): Promise<void>;
  stopThreadUpdates?(channel: string, user: string, ts: string): Promise<void>;
  refresh(task: Task, notice?: TaskUpdateNotice): Promise<number>;
}
interface Client {
  conversations?: {
    open(args: { users: string }): Promise<{ ok: boolean; channel?: { id?: string } }>;
  };
  apps: {
    datastore: {
      get(
        args: { datastore: string; id: string },
      ): Promise<{ ok: boolean; item?: Record<string, unknown> }>;
      put(
        args: { datastore: string; item: Record<string, unknown> },
      ): Promise<{ ok: boolean }>;
      query(
        args: {
          datastore: string;
          expression: string;
          expression_attributes: Record<string, string>;
          expression_values: Record<string, string>;
          limit: number;
          cursor?: string;
        },
      ): Promise<
        {
          ok: boolean;
          items?: Record<string, unknown>[];
          next_cursor?: string;
          response_metadata?: { next_cursor?: string };
        }
      >;
    };
  };
  chat: {
    postMessage?(
      args: {
        channel: string;
        thread_ts?: string;
        text: string;
        client_msg_id: string;
        blocks?: MessageBlocks;
        unfurl_links: boolean;
        unfurl_media: boolean;
      },
    ): Promise<{ ok: boolean; ts?: string; error?: string }>;
    update(
      args: {
        channel: string;
        ts: string;
        text: string;
        blocks: MessageBlocks;
        unfurl_links: boolean;
        unfurl_media: boolean;
      },
    ): Promise<{ ok: boolean; error?: string }>;
    delete(
      args: { channel: string; ts: string },
    ): Promise<{ ok: boolean; error?: string }>;
  };
}
export class SlackTaskDisplays implements TaskDisplays {
  constructor(
    private client: Client,
    private loadAccess: (
      task: Task,
      user: string,
      workspaceId?: string,
    ) => Promise<TaskAccess & { teamNames?: Record<string, string> }>,
    private loadTask?: (id: string) => Promise<Task | null>,
    private rememberTask?: (
      channel: string,
      ts: string,
      user: string,
      taskId: string,
    ) => Promise<void>,
  ) {}
  async track(
    taskId: string,
    channel: string,
    ts: string,
    user: string,
    part = 0,
    threadTs = ts,
    kind: TrackedMessageKind = "card",
    summary?: { assignmentKeys?: string[]; detail?: string; text: string },
  ) {
    const result = await retrySlack(
      "task_displays.put",
      () =>
        this.client.apps.datastore.put({
          datastore: TaskDisplaysDatastore.name,
          item: {
            id: `${channel}:${ts}`,
            task_id: taskId,
            channel_id: channel,
            message_ts: ts,
            user_id: user,
            part,
            thread_ts: threadTs,
            kind,
            ...(summary
              ? {
                rendered_text: summary.text,
                ...(summary.assignmentKeys
                  ? { assignment_keys: summary.assignmentKeys }
                  : {}),
                ...(summary.detail ? { assignment_detail: summary.detail } : {}),
              }
              : {}),
          },
        }),
    );
    if (!result.ok) throw new Error("Cannot track task message.");
  }
  async stopThreadUpdates(channel: string, user: string, ts: string): Promise<void> {
    const id = `separator:${channel}:${user}`;
    await withKeyLock(id, async () => {
      const previous = await retrySlack(
        "task_displays.get",
        () =>
          this.client.apps.datastore.get({ datastore: TaskDisplaysDatastore.name, id }),
      );
      if (!previous.ok) throw new Error("Cannot load the last separator.");
      if (Number(previous.item?.message_ts ?? 0) >= Number(ts)) return;
      const saved = await retrySlack(
        "task_displays.put",
        () =>
          this.client.apps.datastore.put({
            datastore: TaskDisplaysDatastore.name,
            item: {
              id,
              channel_id: channel,
              user_id: user,
              message_ts: ts,
              kind: "separator",
            },
          }),
      );
      if (!saved.ok) throw new Error("Cannot remember the separator.");
    });
  }
  async refresh(task: Task, notice?: TaskUpdateNotice): Promise<number> {
    return await withKeyLock(task.id, async () => {
      const current = this.loadTask ? await this.loadTask(task.id) : task;
      if (!current) return 0;
      return await this.refreshUnlocked(current, notice);
    });
  }
  private async refreshUnlocked(task: Task, notice?: TaskUpdateNotice): Promise<number> {
    const invitations = new Map<
      string,
      { batch: NotificationBatch; invitation: AssignmentInvitation }
    >();
    const store = new SlackNotificationStore(this.client);
    let recoverLegacy = true;
    const notificationCursors = new Set<string>();
    let notificationCursor: string | undefined;
    do {
      const page = await retrySlack(
        "task_displays.query",
        () =>
          this.client.apps.datastore.query({
            datastore: "assignment_notifications",
            expression: "#task = :task",
            expression_attributes: { "#task": "task_id" },
            expression_values: { ":task": task.id },
            limit: 1000,
            ...(notificationCursor ? { cursor: notificationCursor } : {}),
          }),
      );
      if (!page.ok || !Array.isArray(page.items)) {
        recoverLegacy = false;
        console.warn(
          JSON.stringify({ event: "invitation_query_failed", taskId: task.id }),
        );
        break;
      }
      for (const item of page.items) {
        if (typeof item.id !== "string") throw new Error("Invalid assignment record.");
        let batch: NotificationBatch | null;
        try {
          batch = store.fromRecord(item, item.id);
        } catch (error) {
          stopAfterSlackFailure(error);
          recoverLegacy = false;
          continue;
        }
        if (!batch || batch.taskId !== task.id) continue;
        for (const invitation of Object.values(batch.invitations ?? {})) {
          if (invitation.channelId && invitation.messageTs) {
            invitations.set(`${invitation.channelId}:${invitation.messageTs}`, {
              batch,
              invitation,
            });
          }
        }
      }
      notificationCursor = page.next_cursor || page.response_metadata?.next_cursor ||
        undefined;
      if (notificationCursor && notificationCursors.has(notificationCursor)) {
        throw new Error("Repeated invitation cursor.");
      }
      if (notificationCursor) notificationCursors.add(notificationCursor);
    } while (notificationCursor);
    const workspaceId = [...invitations.values()].find(({ batch }) => batch.workspaceId)
      ?.batch.workspaceId;
    const rows: Record<string, unknown>[] = [];
    let legacyMigrated = false, legacyComplete = true;
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await retrySlack(
        "task_displays.query",
        () =>
          this.client.apps.datastore.query({
            datastore: TaskDisplaysDatastore.name,
            expression: "#task = :task",
            expression_attributes: { "#task": "task_id" },
            expression_values: { ":task": task.id },
            limit: 1000,
            ...(cursor ? { cursor } : {}),
          }),
      );
      if (!page.ok || !Array.isArray(page.items)) {
        throw new Error("Cannot load displayed task messages.");
      }
      legacyMigrated ||= page.items.some((row) =>
        row.id === `legacy:${task.id}` && row.kind === "migration"
      );
      rows.push(
        ...page.items.filter((row) =>
          row.kind !== "deletion-notice" && row.kind !== "removed" &&
          row.kind !== "migration" && typeof row.channel_id === "string"
        ),
      );
      cursor = page.next_cursor || page.response_metadata?.next_cursor || undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Repeated display cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    cursor = undefined;
    cursors.clear();
    if (!legacyMigrated && recoverLegacy) {
      do {
        const page = await retrySlack(
          "task_displays.query",
          () =>
            this.client.apps.datastore.query({
              datastore: "task_conversations",
              expression: "contains(#tasks, :task)",
              expression_attributes: { "#tasks": "task_ids" },
              expression_values: { ":task": task.id },
              limit: 1000,
              ...(cursor ? { cursor } : {}),
            }),
        );
        if (!page.ok || !Array.isArray(page.items)) {
          legacyComplete = false;
          console.warn(
            JSON.stringify({ event: "legacy_context_query_failed", taskId: task.id }),
          );
          break;
        }
        for (const context of recoverLegacy ? page.items : []) {
          if (context.message_kind !== undefined && context.message_kind !== "card") {
            continue;
          }
          if (
            typeof context.id !== "string" || !Array.isArray(context.task_ids) ||
            !context.task_ids.includes(task.id)
          ) continue;
          const match = /^([DG][A-Z0-9]+):(\d+\.\d+):([UW][A-Z0-9]+)$/.exec(context.id);
          if (
            !match || context.user_id !== match[3] ||
            rows.some((row) => row.channel_id === match[1] && row.message_ts === match[2])
          ) continue;
          rows.push({
            task_id: task.id,
            channel_id: match[1],
            message_ts: match[2],
            user_id: match[3],
            part: 0,
            legacy: true,
            combined: context.task_ids.length > 1,
          });
        }
        cursor = page.next_cursor || page.response_metadata?.next_cursor || undefined;
        if (cursor && cursors.has(cursor)) {
          throw new Error("Repeated task context cursor.");
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    const accessCache = new Map<string, ReturnType<typeof this.loadAccess>>();
    const loadAccess = (user: string, workspace = workspaceId) => {
      const key = `${user}:${workspace ?? ""}`;
      if (!accessCache.has(key)) {
        accessCache.set(key, this.loadAccess(task, user, workspace));
      }
      return accessCache.get(key)!;
    };
    let failed = 0;
    const reflected = new Set<string>();
    const separators = new Map<string, number>();
    const threadKinds = ["assignment-confirmation", "blocked-fields", "request-fields"];
    for (const row of rows) {
      if (
        task.deleted ||
        !["assignment-update", ...threadKinds].includes(String(row.kind)) ||
        typeof row.channel_id !== "string" || typeof row.message_ts !== "string" ||
        typeof row.user_id !== "string" || !row.channel_id.startsWith("D")
      ) continue;
      try {
        const access = await loadAccess(row.user_id);
        if (!canAccessTask(task, access)) {
          const removed = await this.client.chat.delete({
            channel: row.channel_id,
            ts: row.message_ts,
          });
          if (!removed.ok && removed.error !== "message_not_found") failed++;
          continue;
        }
        if (threadKinds.includes(String(row.kind))) {
          const id = `separator:${row.channel_id}:${row.user_id}`;
          if (!separators.has(id)) {
            const result = await retrySlack(
              "task_displays.get",
              () =>
                this.client.apps.datastore.get({
                  datastore: TaskDisplaysDatastore.name,
                  id,
                }),
            );
            if (!result.ok) throw new Error("Cannot load the last separator.");
            separators.set(id, Number(result.item?.message_ts ?? 0));
          }
          if (Number(row.message_ts) <= separators.get(id)!) continue;
        }
        if (
          row.kind === "assignment-update" &&
          !isTaskOwner(task, access.userId) && !isActiveAssignee(task, access, true)
        ) {
          continue;
        }
        const keys = Array.isArray(row.assignment_keys)
          ? row.assignment_keys.filter((key): key is string => typeof key === "string")
          : [];
        const policy = row.kind === "blocked-fields" || row.kind === "request-fields";
        let text = policy
          ? formatTaskRestrictions(
            task,
            row.kind === "blocked-fields" ? "blocked" : "requests",
          )
          : assignmentUpdateText(
            task,
            keys,
            row.user_id,
            row.kind === "assignment-update" && isActiveAssignee(task, access, true),
            typeof row.notice_actor === "string" ? row.notice_actor : undefined,
          );
        if (!text) continue;
        if (
          row.kind === "assignment-confirmation" &&
          typeof row.assignment_detail === "string"
        ) {
          text += `\n\n${row.assignment_detail}`;
        }
        if (row.rendered_text !== text) {
          const result = await this.client.chat.update({
            channel: row.channel_id,
            ts: row.message_ts,
            text,
            blocks: replyBlocks(
              text,
              row.channel_id,
              typeof row.thread_ts === "string" && row.thread_ts !== row.message_ts
                ? row.thread_ts
                : undefined,
            ),
            unfurl_links: false,
            unfurl_media: false,
          });
          if (
            !result.ok && result.error !== "message_not_modified" &&
            result.error !== "message_not_found"
          ) {
            failed++;
            continue;
          }
          if (result.error === "message_not_found") continue;
          const saved = await this.client.apps.datastore.put({
            datastore: TaskDisplaysDatastore.name,
            item: { ...row, rendered_text: text },
          });
          if (!saved.ok) failed++;
        }
        if (
          row.kind === "assignment-update" && notice?.respondedUserId &&
          assignmentNoticeSubjects(task, keys).some((subject) =>
            subject.user === notice.respondedUserId
          )
        ) reflected.add(row.user_id);
      } catch (error) {
        stopAfterSlackFailure(error);
        failed++;
      }
    }
    const suppressed = task.deleted
      ? await this.collapseDeletedCopies(task, rows)
      : new Set<string>();
    for (const row of rows) {
      if (suppressed.has(`${row.channel_id}:${row.message_ts}`)) continue;
      if (
        !task.deleted &&
        ["update", "notice", "invitation", "assignment-update", ...threadKinds].includes(
          String(row.kind),
        )
      ) continue;
      if (invitations.has(`${row.channel_id}:${row.message_ts}`)) continue;
      if (
        row.task_id !== task.id || typeof row.channel_id !== "string" ||
        typeof row.message_ts !== "string" || typeof row.user_id !== "string" ||
        !Number.isInteger(row.part) || (row.part as number) < 0
      ) {
        failed++;
        continue;
      }
      try {
        const access = task.deleted
          ? await loadAccess(row.user_id).catch(() => undefined)
          : await loadAccess(row.user_id);
        const maySeeIdentity = !!access &&
          canAccessTask({ ...task, deleted: false }, access) &&
          (row.channel_id.startsWith("D") || isPublicTask(task));
        const visible = !!access && canAccessTask(task, access) &&
          (row.channel_id.startsWith("D") || isPublicTask(task));
        const parts = visible ? splitTaskReply(formatTask(task, access?.teamNames)) : [];
        const text = row.combined
          ? "This task list has changed. Send ls again for current task cards."
          : parts[row.part as number];
        const hash = text ? await messageHash(text) : undefined;
        if (hash && row.rendered_hash === hash && !row.legacy) continue;
        const deletionText = maySeeIdentity
          ? `${taskTitle(task)}\n\n🗑️ Deleted${
            task.deletedBy ? ` by <@${task.deletedBy}>` : ""
          }.`
          : `🗑️ Task deleted${task.deletedBy ? ` by <@${task.deletedBy}>` : ""}.`;
        const result = text
          ? await this.client.chat.update({
            channel: row.channel_id,
            ts: row.message_ts,
            text,
            blocks: separatedSections(text),
            unfurl_links: false,
            unfurl_media: false,
          })
          : task.deleted
          ? await this.client.chat.update({
            channel: row.channel_id,
            ts: row.message_ts,
            text: deletionText,
            blocks: replyBlocks(
              deletionText,
              row.channel_id,
              row.thread_ts !== row.message_ts
                ? row.thread_ts as string | undefined
                : undefined,
            ),
            unfurl_links: false,
            unfurl_media: false,
          })
          : await this.client.chat.delete({
            channel: row.channel_id,
            ts: row.message_ts,
          });
        const ignored = [
          "message_not_found",
          "message_not_modified",
          ...(row.legacy ? ["cant_update_message", "cant_delete_message"] : []),
        ];
        if (!result.ok && !ignored.includes(result.error ?? "")) {
          checkSlackConnection(result, "refresh task card");
          failed++;
          console.warn(
            JSON.stringify({
              event: "task_display_update_failed",
              taskId: task.id,
              error: result.error ?? "unknown_error",
              channel: row.channel_id,
              messageTs: row.message_ts,
            }),
          );
        }
        if (
          hash && typeof row.id === "string" &&
          (result.ok || result.error === "message_not_modified")
        ) {
          const saved = await this.client.apps.datastore.put({
            datastore: TaskDisplaysDatastore.name,
            item: { ...row, rendered_hash: hash },
          });
          if (!saved.ok) failed++;
        }
        if (result.ok && row.legacy && !row.combined && visible && text) {
          await this.track(
            task.id,
            row.channel_id,
            row.message_ts,
            row.user_id,
            row.part as number,
          );
        }
      } catch (error) {
        stopAfterSlackFailure(error);
        failed++;
      }
    }
    const changedBatches = new Map<string, NotificationBatch>();
    for (const { batch, invitation } of invitations.values()) {
      if (suppressed.has(`${invitation.channelId}:${invitation.messageTs}`)) continue;
      if (invitation.status !== "pending" || invitation.messageRemoved) continue;
      if (invitation.modalId) continue;
      try {
        if (task.deleted) {
          const access = await loadAccess(invitation.recipientId, batch.workspaceId)
            .catch(() => undefined);
          const visible = !!access && canAccessTask({ ...task, deleted: false }, access);
          const text = `${visible ? taskTitle(task) : "Task"}\n\n🗑️ Deleted${
            task.deletedBy ? ` by <@${task.deletedBy}>` : ""
          }.`;
          const removed = await this.client.chat.update({
            channel: invitation.channelId!,
            ts: invitation.messageTs!,
            text,
            blocks: replyBlocks(text, invitation.channelId!),
            unfurl_links: false,
            unfurl_media: false,
          });
          if (
            !removed.ok &&
            !["message_not_found", "message_not_modified"].includes(removed.error ?? "")
          ) failed++;
          continue;
        }
        const access = await loadAccess(invitation.recipientId, batch.workspaceId);
        if (!canAccessTask(task, access)) {
          const removed = await this.client.chat.delete({
            channel: invitation.channelId!,
            ts: invitation.messageTs!,
          });
          if (!removed.ok && removed.error !== "message_not_found") failed++;
          continue;
        }
        if (
          (task.assignmentTree?.acceptedBy &&
            (!currentBinding(task, batch, invitation.recipientId) ||
              task.assignmentResponses?.[invitation.recipientId]?.status ===
                "accepted")) || task.completed
        ) {
          const acceptedBy = assignmentAcceptedBy(task, batch, invitation.recipientId);
          const text = task.completed
            ? `${taskTitle(task)}\n\n✅ Completed.`
            : `${taskTitle(task)}\n\n✅ Accepted by <@${acceptedBy}>. ${
              invitation.recipientId === acceptedBy
                ? "You are assigned to this task."
                : "This invitation is closed."
            }`;
          const result = await this.client.chat.update({
            channel: invitation.channelId!,
            ts: invitation.messageTs!,
            text,
            blocks: replyBlocks(text, invitation.channelId!),
            unfurl_links: false,
            unfurl_media: false,
          });
          if (
            !result.ok && result.error !== "message_not_modified" &&
            result.error !== "message_not_found"
          ) failed++;
          continue;
        }
        const assigned = task.assignees.includes(invitation.recipientId) ||
          task.assignees.some((id) => /^S/.test(id) && access.teamIds.includes(id));
        if (task.deleted || !canAccessTask(task, access) || !assigned) {
          const result = await this.client.chat.delete({
            channel: invitation.channelId!,
            ts: invitation.messageTs!,
          });
          if (!result.ok && result.error !== "message_not_found") failed++;
          continue;
        }
        const details = assignmentInvitationDetails(
          task,
          invitation.recipientId,
          batch.invitationKeys,
        );
        const contextualInvitation = { ...invitation, ...details };
        const text = assignmentNotificationText(
          task,
          invitation.recipientId,
          contextualInvitation,
          access.teamNames,
        );
        const hash = await messageHash(`${text}:${invitation.modalNonce ?? ""}`);
        if (notice && invitation.renderedHash === hash) continue;
        const result = await this.client.chat.update({
          channel: invitation.channelId!,
          ts: invitation.messageTs!,
          text,
          blocks: assignmentBlocks(text, batch, contextualInvitation),
          unfurl_links: false,
          unfurl_media: false,
        });
        if (
          !result.ok &&
          !["message_not_modified", "message_not_found"].includes(result.error ?? "")
        ) failed++;
        else {
          const changed = invitation.renderedHash !== hash ||
            result.error === "message_not_found";
          invitation.renderedHash = hash;
          if (result.error === "message_not_found") invitation.messageRemoved = true;
          if (changed) changedBatches.set(batch.id, batch);
        }
      } catch (error) {
        stopAfterSlackFailure(error);
        failed++;
      }
    }
    for (const batch of changedBatches.values()) await store.save(batch);
    if (notice && this.client.chat.postMessage) {
      const destinations = new Map<
        string,
        { channel: string; thread: string; user: string }
      >();
      const add = (channel: unknown, thread: unknown, user: unknown) => {
        if (
          typeof channel !== "string" || !/^[CDG][A-Z0-9]+$/.test(channel) ||
          (!channel.startsWith("D") && !isPublicTask(task)) ||
          typeof thread !== "string" || !/^\d+\.\d+$/.test(thread) ||
          typeof user !== "string" || !/^[UW][A-Z0-9]+$/.test(user)
        ) return;
        const key = `${channel}:${user}`;
        const previous = destinations.get(key);
        if (!previous || Number(thread) > Number(previous.thread)) {
          destinations.set(key, { channel, thread, user });
        }
      };
      add(task.channelId, task.threadTs, task.createdBy);
      for (const row of rows) {
        if (!row.combined) {
          add(row.channel_id, row.thread_ts ?? row.message_ts, row.user_id);
        }
      }
      const newlyInvited = new Set<string>();
      for (const { batch, invitation } of invitations.values()) {
        if (batch.eventKey === notice.eventKey && invitation.status === "pending") {
          newlyInvited.add(invitation.recipientId);
        }
        if (!invitation.messageRemoved) {
          add(invitation.channelId, invitation.messageTs, invitation.recipientId);
        }
      }
      for (const delivery of Object.values(task.participation?.deliveryEvents ?? {})) {
        for (const message of delivery.confirmations ?? []) {
          add(message.channelId, message.messageTs, message.userId);
        }
        for (const [user, binding] of Object.entries(delivery.deliveries ?? {})) {
          add(binding.channelId, binding.messageTs, user);
        }
      }
      if (notice.preserveCreationThread) {
        const original = {
          channel: task.channelId,
          thread: task.threadTs,
          user: task.createdBy,
        };
        if (original.channel.startsWith("D") || isPublicTask(task)) {
          destinations.set(`${original.channel}:${original.user}:original`, original);
        }
      }
      if (notice.directMessage && this.client.conversations) {
        const users = new Set([
          ...taskOwners(task),
          ...(notice.before ? taskOwners(notice.before) : []),
          ...task.assignees.filter((id) => /^[UW]/.test(id)),
          ...[...destinations.values()].map((d) => d.user),
          ...Object.keys(task.assignmentResponses ?? {}).filter((id) => /^[UW]/.test(id)),
          ...Object.keys(task.participation?.collaborators ?? {}),
          ...notice.accessGrantedTo ?? [],
        ]);
        if (notice.actorId) users.delete(notice.actorId);
        destinations.clear();
        for (const user of users) {
          try {
            const access = await loadAccess(user);
            if (
              access.userId !== user ||
              !canAccessTask({ ...task, deleted: false }, access)
            ) continue;
            const removed = !!notice.before &&
              isActiveAssignee(notice.before, access, true) &&
              !isActiveAssignee(task, access);
            const involved = isTaskOwner(task, user) ||
              isActiveAssignee(task, access, !task.deleted) || removed ||
              notice.accessGrantedTo?.includes(user);
            if (!involved) continue;
            const dm = await this.client.conversations.open({ users: user });
            if (!dm.ok || !dm.channel?.id || !/^D[A-Z0-9]+$/.test(dm.channel.id)) {
              throw new Error("Cannot open update DM.");
            }
            destinations.set(user, { channel: dm.channel.id, thread: "", user });
          } catch (error) {
            stopAfterSlackFailure(error);
            failed++;
          }
        }
      }
      const sentDestinations = new Set<string>();
      for (const destination of destinations.values()) {
        if (notice.actorId === destination.user) continue;
        if (reflected.has(destination.user)) continue;
        if (
          !notice.directMessage && newlyInvited.has(destination.user) &&
          !notice.notifyNewAssignees
        ) continue;
        if (
          !notice.directMessage && destination.channel === notice.sourceChannel &&
          destination.thread === notice.sourceThread
        ) continue;
        try {
          const access = await loadAccess(destination.user);
          const assignmentKeys = notice.before
            ? assignmentNoticeKeys(task, notice.before, notice.eventKey)
            : [];
          const assignmentText = assignmentKeys.length
            ? assignmentUpdateText(
              task,
              assignmentKeys,
              destination.user,
              isActiveAssignee(task, access, true),
              notice.actorId,
            )
            : "";
          const newOwner = notice.before &&
            !isTaskOwner(notice.before, destination.user) &&
            isTaskOwner(task, destination.user);
          const noticeText = newOwner
            ? `👑 You have been added as an owner of ${taskTitle(task)}${
              notice.actorId ? ` by <@${notice.actorId}>` : ""
            }.`
            : notice.accessGrantedTo?.includes(destination.user) &&
                canManageTask({ ...task, deleted: false }, access)
            ? `🔑 You have been granted Access to ${taskTitle(task)}.`
            : notice.before && isActiveAssignee(notice.before, access, true) &&
                !isActiveAssignee(task, access)
            ? `↪️ You have been unassigned from ${taskTitle(task)}${
              notice.actorId ? ` by <@${notice.actorId}>` : ""
            }.`
            : notice.acceptedUserId && isActiveAssignee(task, access, true) &&
                destination.user !== notice.acceptedUserId
            ? `👥 <@${notice.acceptedUserId}> accepted ${
              taskTitle(task)
            } and joined you as a fellow assignee.`
            : assignmentText
            ? assignmentText
            : notice.text;
          if (
            task.deleted && notice.directMessage &&
            rows.some((row) =>
              row.channel_id === destination.channel &&
              (!row.thread_ts || row.thread_ts === row.message_ts)
            )
          ) continue;
          if (!canAccessTask({ ...task, deleted: false }, access)) continue;
          if (
            !notice.directMessage && !isTaskOwner(task, destination.user) &&
            !isActiveAssignee(task, access, true)
          ) continue;
          const destinationKey =
            `${destination.channel}:${destination.thread}:${destination.user}`;
          if (sentDestinations.has(destinationKey)) continue;
          sentDestinations.add(destinationKey);
          const deletionNotice = notice.directMessage && !!task.deleted;
          const id = deletionNotice
            ? `deletion:${destination.user}`
            : `update:${task.id}:${notice.eventKey}:${destinationKey}`;
          const saved = await retrySlack(
            "task_displays.get",
            () =>
              this.client.apps.datastore.get({
                datastore: TaskDisplaysDatastore.name,
                id,
              }),
          );
          if (!saved.ok) throw new Error("Cannot check update delivery.");
          if (
            !deletionNotice &&
            ["update", "assignment-update"].includes(String(saved.item?.kind))
          ) continue;
          if (
            deletionNotice && saved.item?.kind === "deletion-notice" &&
            saved.item.task_id === task.id &&
            typeof saved.item.channel_id === "string" &&
            typeof saved.item.message_ts === "string"
          ) {
            const updated = await this.client.chat.update({
              channel: saved.item.channel_id,
              ts: saved.item.message_ts,
              text: noticeText,
              blocks: replyBlocks(noticeText, saved.item.channel_id),
              unfurl_links: false,
              unfurl_media: false,
            });
            if (
              updated.ok ||
              ["message_not_found", "message_not_modified"].includes(updated.error ?? "")
            ) {
              if (updated.ok || updated.error === "message_not_modified") continue;
            } else {
              throw new Error("Cannot update deletion notification.");
            }
          }
          const messageId = `update:${task.id}:${notice.eventKey}:${destinationKey}`;
          const bytes = new Uint8Array(
            await crypto.subtle.digest("SHA-256", new TextEncoder().encode(messageId)),
          );
          const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
          const clientId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${
            hex.slice(13, 16)
          }-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
          const result = await this.client.chat.postMessage({
            channel: destination.channel,
            ...(destination.thread ? { thread_ts: destination.thread } : {}),
            text: noticeText,
            blocks: replyBlocks(
              noticeText,
              destination.channel,
              destination.thread || undefined,
            ),
            client_msg_id: clientId,
            unfurl_links: false,
            unfurl_media: false,
          });
          if (
            !result.ok &&
            [
              "message_not_found",
              "thread_not_found",
              "channel_not_found",
              "is_archived",
              "restricted_action_read_only_channel",
            ].includes(result.error ?? "")
          ) {
            if (notice.directMessage) failed++;
            continue;
          }
          if (!result.ok || !result.ts) {
            throw new Error(
              `Cannot send task update: ${result.error ?? "missing_timestamp"}`,
            );
          }
          const stored = await retrySlack(
            "task_displays.put",
            () =>
              this.client.apps.datastore.put({
                datastore: TaskDisplaysDatastore.name,
                item: deletionNotice
                  ? {
                    id,
                    task_id: task.id,
                    channel_id: destination.channel,
                    message_ts: result.ts,
                    user_id: destination.user,
                    kind: "deletion-notice",
                  }
                  : {
                    id,
                    task_id: task.id,
                    kind: assignmentText && !newOwner ? "assignment-update" : "update",
                    ...(assignmentText && !newOwner
                      ? {
                        assignment_keys: assignmentKeys,
                        notice_actor: notice.actorId ?? "",
                        rendered_text: noticeText,
                      }
                      : {}),
                    channel_id: destination.channel,
                    message_ts: result.ts,
                    user_id: destination.user,
                    thread_ts: destination.thread || result.ts,
                    part: 0,
                  },
              }),
          );
          if (!stored.ok) throw new Error("Cannot save update delivery.");
          try {
            if (this.rememberTask) {
              await this.rememberTask(
                destination.channel,
                result.ts,
                destination.user,
                task.id,
              );
            }
          } catch (error) {
            stopAfterSlackFailure(error);
            console.warn(
              JSON.stringify({ event: "update_context_save_failed", taskId: task.id }),
            );
          }
        } catch (error) {
          stopAfterSlackFailure(error);
          failed++;
        }
      }
    }
    if (!failed && !legacyMigrated && legacyComplete && recoverLegacy) {
      await this.client.apps.datastore.put({
        datastore: TaskDisplaysDatastore.name,
        item: { id: `legacy:${task.id}`, task_id: task.id, kind: "migration" },
      });
    }
    return failed;
  }

  private async collapseDeletedCopies(
    task: Task,
    rows: Record<string, unknown>[],
  ): Promise<Set<string>> {
    const suppressed = new Set<string>();
    const channels = new Set(
      rows.map((row) => row.channel_id).filter((channel): channel is string =>
        typeof channel === "string" && /^D[A-Z0-9]+$/.test(channel)
      ),
    );
    for (const channel of channels) {
      const timeline: Record<string, unknown>[] = [];
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await retrySlack(
          "task_displays.timeline",
          () =>
            this.client.apps.datastore.query({
              datastore: TaskDisplaysDatastore.name,
              expression: "#channel = :channel",
              expression_attributes: { "#channel": "channel_id" },
              expression_values: { ":channel": channel },
              limit: 1000,
              ...(cursor ? { cursor } : {}),
            }),
        );
        if (!page.ok || !Array.isArray(page.items)) {
          throw new Error("Cannot read tracked task messages.");
        }
        timeline.push(
          ...page.items.filter((row) =>
            row.channel_id === channel && row.kind !== "removed"
          ),
        );
        cursor = page.next_cursor || page.response_metadata?.next_cursor || undefined;
        if (cursor && cursors.has(cursor)) {
          throw new Error("Repeated task timeline cursor.");
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);
      const previous = new Map<string, string>();
      for (
        const entry of timeline.sort((a, b) =>
          Number(a.message_ts) - Number(b.message_ts)
        )
      ) {
        if (typeof entry.message_ts !== "string" || typeof entry.task_id !== "string") {
          continue;
        }
        const thread = entry.thread_ts && entry.thread_ts !== entry.message_ts
          ? String(entry.thread_ts)
          : "top";
        const tracked = rows.find((row) =>
          row.id === entry.id && row.task_id === task.id && row.channel_id === channel &&
          row.message_ts === entry.message_ts
        );
        if (tracked && previous.get(thread) === task.id) {
          const result = await this.client.chat.delete({ channel, ts: entry.message_ts });
          if (!result.ok && result.error !== "message_not_found") {
            throw new Error("Cannot remove a duplicate deleted-task message.");
          }
          suppressed.add(`${channel}:${entry.message_ts}`);
          const saved = await this.client.apps.datastore.put({
            datastore: TaskDisplaysDatastore.name,
            item: { ...tracked, kind: "removed" },
          });
          if (!saved.ok) throw new Error("Cannot remember duplicate message cleanup.");
        }
        previous.set(thread, entry.task_id);
      }
    }
    return suppressed;
  }
}

async function messageHash(text: string): Promise<string> {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  ].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
