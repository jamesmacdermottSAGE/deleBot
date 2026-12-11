import { SlackTaskRepository } from "../delebot/tasks/repository.ts";
import { handleMessage, type MessageClient } from "../delebot/slack/events.ts";
import { SlackDmContexts } from "../delebot/slack/dm_context.ts";
import { SlackTaskDisplays } from "../delebot/slack/task_displays.ts";
import {
  type MessageBlocks,
  type NotificationClient,
  SlackNotificationStore,
} from "../delebot/slack/notifications.ts";
import { handleAssignmentAction } from "../delebot/slack/actions.ts";
import { handleParticipationAction } from "../delebot/slack/participation_messages.ts";
import { MemoryTaskRepository, teamDirectory } from "./task_fixtures.ts";
export function slackFixture(roundTrip = false) {
  const repository = new MemoryTaskRepository();
  const records = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (name: string) => {
    if (!records.has(name)) records.set(name, new Map());
    return records.get(name)!;
  };
  type Post = {
    channel: string;
    text: string;
    ts: string;
    thread_ts?: string;
    blocks?: MessageBlocks;
    client_msg_id?: string;
  };
  const posts: Post[] = [], updates: Post[] = [];
  const removed = new Set<string>();
  let failContext = false, refuseDm = false, clock = 0;
  const client = {
    auth: { test: () => Promise.resolve({ ok: true, user_id: "UBOT" }) },
    users: {
      info: ({ user }: { user: string }) =>
        Promise.resolve({
          ok: true,
          user: { id: user, is_bot: false, team_id: "TTEST" },
        }),
    },
    conversations: {
      info: () => Promise.resolve({ ok: true, channel: { context_team_id: "TTEST" } }),
      open: ({ users }: { users: string }) =>
        Promise.resolve({ ok: true, channel: { id: `D${users}` } }),
    },
    usergroups: {
      list: () => Promise.resolve({ ok: true, usergroups: [] }),
      users: { list: () => Promise.resolve({ ok: true, users: [] }) },
    },
    functions: { completeSuccess: () => Promise.resolve({ ok: true }) },
    apps: {
      datastore: {
        delete: ({ datastore, id }: { datastore: string; id: string }) => {
          table(datastore).delete(id);
          return Promise.resolve({ ok: true });
        },
        get: ({ datastore, id }: { datastore: string; id: string }) =>
          Promise.resolve({ ok: true, item: table(datastore).get(id) ?? {} }),
        put: (
          { datastore, item }: { datastore: string; item: Record<string, unknown> },
        ) => {
          if (failContext && datastore === "task_conversations") {
            return Promise.resolve({
              ok: false,
              error: "internal_error",
            });
          }
          table(datastore).set(item.id as string, structuredClone(item));
          return Promise.resolve({ ok: true });
        },
        query: (
          { datastore, expression_values = {}, limit = 100, cursor }: {
            datastore: string;
            expression_values?: Record<string, string | number>;
            limit?: number;
            cursor?: string;
          },
        ) => {
          const remaining = [...table(datastore).values()].sort((a, b) =>
            String(a.id).localeCompare(String(b.id))
          ).filter((item) => !cursor || String(item.id).localeCompare(cursor) > 0);
          const evaluated = remaining.slice(0, limit);
          const items = evaluated.filter((item) => {
            if (
              expression_values[":notice"] !== undefined &&
              item.kind === expression_values[":notice"]
            ) return false;
            if (expression_values[":channel"] !== undefined) {
              return item.channel_id === expression_values[":channel"];
            }
            if (expression_values[":task"] !== undefined) {
              return datastore === "task_conversations"
                ? (item.task_ids as string[] | undefined)?.includes(
                  String(expression_values[":task"]),
                )
                : item.task_id === expression_values[":task"];
            }
            return true;
          });
          return Promise.resolve({
            ok: true,
            items,
            ...(limit < remaining.length
              ? { next_cursor: String(evaluated.at(-1)!.id) }
              : {}),
          });
        },
      },
    },
    chat: {
      postEphemeral: () => Promise.resolve({ ok: true }),
      postMessage: (
        args: Parameters<MessageClient["chat"]["postMessage"]>[0] & {
          blocks?: MessageBlocks;
          client_msg_id?: string;
        },
      ): Promise<{ ok: boolean; error?: string; ts?: string }> => {
        const previous = args.client_msg_id
          ? posts.find((post) => post.client_msg_id === args.client_msg_id)
          : undefined;
        if (previous) return Promise.resolve({ ok: true, ts: previous.ts });
        if (refuseDm && args.channel === "DOLD") {
          return Promise.resolve({
            ok: false,
            error: "restricted_action_read_only_channel",
          });
        }
        if (args.thread_ts && removed.has(`${args.channel}:${args.thread_ts}`)) {
          return Promise.resolve({ ok: false, error: "thread_not_found" });
        }
        const post = { ...args, ts: `100.${String(++clock).padStart(6, "0")}` };
        posts.push(post);
        return Promise.resolve({ ok: true, ts: post.ts });
      },
      update: (
        args: { channel: string; ts: string; text: string; blocks: MessageBlocks },
      ) => {
        updates.push(args);
        return Promise.resolve({ ok: true });
      },
      delete: ({ channel, ts }: { channel: string; ts: string }) => {
        removed.add(`${channel}:${ts}`);
        return Promise.resolve({ ok: true });
      },
    },
  };
  if (roundTrip) {
    const persisted = new SlackTaskRepository(client);
    repository.save = async (task) => {
      await persisted.save(task);
      const restored = await persisted.findById(task.id);
      if (!restored) throw new Error("Saved task disappeared");
      repository.writes++;
      repository.rows.set(task.id, restored);
    };
    repository.delete = (task) => repository.save({ ...task, deleted: true });
  }
  const contexts = new SlackDmContexts(client),
    store = new SlackNotificationStore(client);
  const loadAccess = (_task: unknown, userId: string) =>
    Promise.resolve({ userId, teamIds: [] });
  const rememberTask = async (
    channel: string,
    ts: string,
    user: string,
    taskId: string,
  ) => {
    await contexts.save(channel, ts, user, [taskId], "invitation");
    await displays.track(taskId, channel, ts, user, 0, ts, "invitation");
  };
  const displays = new SlackTaskDisplays(
    client,
    loadAccess,
    (id) => repository.findById(id),
    rememberTask,
  );
  const dependencies = { client, repository, store, loadAccess, displays, rememberTask };
  async function command(
    user: string,
    text: string,
    thread?: string,
    channel = `D${user}`,
  ) {
    return await handleMessage(
      {
        channel_id: channel,
        channel_type: "dm",
        user_id: user,
        message_ts: `100.${String(++clock).padStart(6, "0")}`,
        text,
        ...(thread ? { thread_ts: thread } : {}),
      },
      client,
      repository,
      teamDirectory,
      {
        client: client as NotificationClient,
        store,
        context: { executionId: "FXTEST", loadAccess, rememberTask },
      },
      contexts,
      displays,
    );
  }
  const task = () => [...repository.rows.values()][0];
  async function assignment(user: string, actionId: string, taskId = task().id) {
    const batches = [...table("assignment_notifications").values()].map((item) =>
      store.fromRecord(item, item.id as string)
    );
    const batch = batches.findLast((batch) =>
        batch.taskId === taskId && batch.invitations?.[user]
      )!,
      invitation = batch.invitations![user];
    return await handleAssignmentAction({
      actionId,
      value: JSON.stringify({
        batchId: batch.id,
        recipientId: user,
        invitationId: invitation.id,
      }),
      userId: user,
      channelId: invitation.channelId!,
      messageTs: invitation.messageTs!,
      executionId: invitation.executionId,
      actionTs: `100.${String(++clock).padStart(6, "0")}`,
    }, {
      ...dependencies,
      client: { ...client, views: { open: () => Promise.resolve({ ok: true }) } },
    });
  }
  async function participation(user: string, actionId: string, note?: string) {
    const delivery = Object.values(task().participation!.deliveryEvents).findLast((
      delivery,
    ) => delivery.deliveries?.[user])!;
    const binding = delivery.deliveries![user];
    const eventKey =
      Object.entries(task().participation!.deliveryEvents).find(([, value]) =>
        value.reference === delivery.reference
      )![0];
    return await handleParticipationAction({
      actionId,
      userId: user,
      channelId: binding.channelId!,
      messageTs: binding.messageTs!,
      executionId: binding.executionId,
      value: JSON.stringify({
        taskId: task().id,
        eventKey,
        recipientId: user,
        bindingId: binding.id,
      }),
      actionTs: `100.${String(++clock).padStart(6, "0")}`,
      note,
    }, { ...dependencies, notificationStore: store });
  }
  return {
    command,
    repository,
    table,
    dependencies,
    task,
    posts,
    updates,
    removed,
    assignment,
    participation,
    contexts,
    client,
    displays,
    setFailContext: () => {
      failContext = true;
    },
    setRefuseDm: () => {
      refuseDm = true;
    },
  };
}
