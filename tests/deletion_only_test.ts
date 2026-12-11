import type { SlackAPIClient } from "deno-slack-api/types.ts";
import { assert, teamDirectory } from "./task_fixtures.ts";
import { slackFixture } from "./slack_fixture.ts";
import { parseTaskCommand, TASK_CREATE_USAGE } from "../delebot/tasks/commands.ts";
import { handleMessage } from "../delebot/slack/events.ts";
import { SlackTaskDisplays } from "../delebot/slack/task_displays.ts";
import { SlackTaskRepository } from "../delebot/tasks/repository.ts";
import {
  type MaintenanceDependencies,
  type MaintenanceSubmission,
  type MessageMaintenance,
  messageMaintenance,
  runMaintenance,
  startMaintenance,
} from "../delebot/slack/maintenance.ts";
import {
  handleParticipationAction,
  REQUEST_APPROVE,
  REQUEST_REJECT,
} from "../delebot/slack/participation_messages.ts";

function fixture() {
  const f = slackFixture(true);
  // Both command handling and cleanup read persisted records, not an in-memory
  // task cache. In particular, numeric lookup must find a saved tombstone.
  const repository = new SlackTaskRepository(f.client);
  const displays = new SlackTaskDisplays(
    f.client,
    f.dependencies.loadAccess,
    (id) => repository.findById(id),
  );
  const task = async () => {
    const id = f.table("tasks").keys().next().value;
    assert(id);
    const value = await repository.findById(id);
    assert(value);
    return value;
  };
  const queue: Array<{ payload: MaintenanceSubmission; user: string; channel: string }> =
    [];
  const deps: MaintenanceDependencies = {
    client: f.client,
    repository,
    loadAccess: f.dependencies.loadAccess,
    dispatch: (payload, channel, user) => {
      queue.push({ payload, channel, user });
      return Promise.resolve();
    },
  };
  const maintenance: MessageMaintenance = {
    delete: (task, context, ts) => startMaintenance("delete", context, deps, task, ts),
  };
  let clock = 0;
  const command = (text: string, user = "UCREATOR", thread?: string) =>
    handleMessage(
      {
        channel_id: `D${user}`,
        channel_type: "dm",
        user_id: user,
        message_ts: `910.${String(++clock).padStart(6, "0")}`,
        ...(thread ? { thread_ts: thread } : {}),
        text,
      },
      f.client,
      repository,
      teamDirectory,
      {
        client: f.client,
        store: f.dependencies.store,
        context: {
          executionId: "FXDELETEONLY",
          loadAccess: f.dependencies.loadAccess,
          rememberTask: f.dependencies.rememberTask,
        },
      },
      f.contexts,
      displays,
      maintenance,
    );
  const drain = async () => {
    let workers = 0;
    while (queue.length) {
      assert(++workers < 100, "Single-task deletion must converge");
      const item = queue.shift()!;
      await runMaintenance(item.payload, item.user, item.channel, deps);
    }
  };
  const job = () =>
    JSON.parse(
      String(
        f.table("task_maintenance").get(`delete:${f.table("tasks").keys().next().value}`)!
          .state,
      ),
    );
  return {
    ...f,
    repository,
    displays,
    task,
    deps,
    maintenance,
    command,
    queue,
    drain,
    job,
  };
}

Deno.test("delete all and numbered bulk-deletion variants cannot delete a task or start cleanup", async () => {
  assert(!TASK_CREATE_USAGE.includes("delete all"));
  for (const text of ["delete all", "DELETE   ALL", "123 delete all", "delete all due"]) {
    assert(parseTaskCommand(text).kind === "error", text);
    const f = fixture();
    await f.command("task Keep this task");
    const before = JSON.stringify([...f.table("tasks")]);
    const result = await f.command(text);
    assert("outputs" in result && !result.outputs.ignored);
    assert(f.posts.at(-1)!.text.includes("Bulk deletion has been removed"));
    assert(JSON.stringify([...f.table("tasks")]) === before);
    assert(f.queue.length === 0 && f.table("task_maintenance").size === 0);
  }
  assert(parseTaskCommand('task "delete all"').kind === "create");
  assert(parseTaskCommand("delete").kind === "delete");
  assert(parseTaskCommand("123 delete").kind === "delete");
  assert(parseTaskCommand("delete due").kind === "update");
});

Deno.test("task creation never consults or waits for an old reset checkpoint", async () => {
  for (
    const phase of [
      "next",
      "mark",
      "requests",
      "displays",
      "sweep",
      "reset-remove",
      "done",
      "corrupt",
    ]
  ) {
    const f = slackFixture(true);
    const state = phase === "corrupt" ? "{" : JSON.stringify({
      id: "reset",
      kind: "reset",
      phase,
      nonce: crypto.randomUUID(),
      revision: 30,
      taskId: "DOLD:1.000001",
      actorId: "UCREATOR",
      channelId: "DUCREATOR",
    });
    f.table("task_maintenance").set("reset", { id: "reset", state });
    const get = f.client.apps.datastore.get;
    f.client.apps.datastore.get = (args) => {
      assert(
        args.datastore !== "task_maintenance",
        "Creation must not load cleanup jobs",
      );
      return get(args);
    };
    const result = await handleMessage(
      {
        channel_id: "DUCREATOR",
        channel_type: "dm",
        user_id: "UCREATOR",
        message_ts: "901.000001",
        text: `task Unblocked${phase}`,
      },
      f.client,
      f.repository,
      teamDirectory,
      {
        client: f.client,
        store: f.dependencies.store,
        context: { executionId: "FXCREATION", loadAccess: f.dependencies.loadAccess },
      },
      f.contexts,
      f.displays,
      messageMaintenance(f.client as unknown as SlackAPIClient),
    );
    assert("outputs" in result && !result.outputs.ignored);
    assert(f.task()?.name === `Unblocked${phase}` && !f.task().deleted);
    assert(f.posts.some((post) => post.text.includes("Created task")));
    assert(f.table("task_maintenance").get("reset")!.state === state);
  }
});

Deno.test("callbacks from retired reset jobs perform no datastore, message, or dispatch work", async () => {
  const f = fixture();
  await f.command("task Survives an old callback");
  for (
    const phase of [
      "next",
      "mark",
      "assignments",
      "displays",
      "sweep",
      "notify-next",
      "reset-remove",
    ]
  ) {
    const nonce = crypto.randomUUID();
    const row = {
      id: "reset",
      state: JSON.stringify({
        id: "reset",
        kind: "reset",
        phase,
        nonce,
        revision: 12,
        actorId: "UCREATOR",
        channelId: "DUCREATOR",
        taskId: (await f.task()).id,
        bulk: {
          datastore: "tasks",
          ids: [(await f.task()).id],
          pending: [(await f.task()).id],
        },
      }),
    };
    f.table("task_maintenance").set("reset", row);
    const before = JSON.stringify([...f.table("tasks")]);
    const get = f.client.apps.datastore.get;
    f.client.apps.datastore.get = () => {
      throw new Error("A retired job must not be loaded");
    };
    await runMaintenance(
      { kind: "maintenance", jobId: "reset", nonce, revision: 12 },
      "UCREATOR",
      "DUCREATOR",
      f.deps,
    );
    f.client.apps.datastore.get = get;
    assert(f.queue.length === 0 && f.removed.size === 0);
    assert(JSON.stringify([...f.table("tasks")]) === before);
    assert(f.table("task_maintenance").get("reset") === row);
  }
});

Deno.test("single-task deletion retries by number and by its progress thread without touching other tasks", async () => {
  for (const retryByThread of [false, true]) {
    const f = fixture();
    await f.command("task Delete this assign <@UALICE>");
    const task = await f.task();
    const result = await f.command(`${task.number} delete`);
    assert("outputs" in result && result.outputs.reply_ts);
    assert((await f.repository.findById(task.id))?.deleted);
    const progressTs = result.outputs.reply_ts;
    // New selections and invalid unrelated records must not change the retry's target.
    await f.command("task Keep the new selection");
    const live = (await f.repository.list({ userId: "UCREATOR", teamIds: [] }))[0];
    assert(live.name === "Keep the new selection");
    const before = JSON.stringify(f.table("tasks").get(live.id));
    f.table("tasks").set("DUOLD:1.000001", {
      ...f.table("tasks").get(live.id)!,
      id: "DUOLD:1.000001",
      number: 1,
      number_text: "1",
      workflow_state: "{",
    });
    const remove = f.client.chat.delete;
    f.client.chat.delete = () => Promise.resolve({ ok: false, error: "ratelimited" });
    await f.drain();
    assert(f.job().phase !== "done" && f.updates.at(-1)!.text.includes("ratelimited"));
    f.client.chat.delete = remove;
    const retry = await f.command(
      retryByThread ? "delete" : `${task.number} delete`,
      "UCREATOR",
      retryByThread ? progressTs : undefined,
    );
    assert("outputs" in retry && retry.outputs.reply_ts === progressTs);
    await f.drain();
    assert(f.job().phase === "done");
    assert(JSON.stringify(f.table("tasks").get(live.id)) === before);
    assert((await f.repository.findById(task.id))?.deleted);
    assert(!f.removed.has(`DUCREATOR:${progressTs}`));
    const final = f.updates.findLast((post) => post.ts === progressTs)!;
    assert(final.text.includes(task.name) && final.text.includes("Deleted"));
    assert(!final.blocks?.some((block) => block.type === "actions"));
    const posts = f.posts.length;
    await f.command(`${task.number} delete`);
    assert(
      f.queue.length === 0 && f.posts.length === posts,
      "A repeated delete must not send duplicates",
    );
    await f.command(`${task.number} assign me`);
    assert(
      (await f.repository.findById(task.id))?.deleted,
      "Other edits cannot revive the task",
    );
  }
});

for (const actionId of [REQUEST_APPROVE, REQUEST_REJECT]) {
  Deno.test(`a deletion request ${actionId === REQUEST_APPROVE ? "approval" : "rejection"} preserves Access and closes its controls`, async () => {
    const f = fixture();
    await f.command('task "Needs owner approval" assign <@UALICE>');
    const task = await f.task();
    await f.command(`${task.number} delete`, "UALICE");
    const pending = (await f.repository.findById(task.id))!;
    assert(!pending.deleted && f.queue.length === 0);
    const [eventKey, event] = Object.entries(pending.participation!.deliveryEvents)
      .find(([, delivery]) => delivery.kind === "approval")!;
    const binding = event.deliveries!.UCREATOR;
    const result = await handleParticipationAction({
      actionId,
      userId: "UCREATOR",
      channelId: binding.channelId!,
      messageTs: binding.messageTs!,
      executionId: binding.executionId,
      actionTs: "920.000001",
      value: JSON.stringify({
        taskId: task.id,
        eventKey,
        recipientId: "UCREATOR",
        bindingId: binding.id,
      }),
    }, {
      ...f.dependencies,
      repository: f.repository,
      notificationStore: f.dependencies.store,
      queueDeletion: f.maintenance.delete,
    });
    assert(result.ok, JSON.stringify(result));
    await f.drain();
    const saved = (await f.repository.findById(task.id))!;
    const approved = actionId === REQUEST_APPROVE;
    assert(!!saved.deleted === approved);
    if (approved) assert(f.job().phase === "done");
    else assert(f.table("task_maintenance").size === 0);
    assert(!f.removed.has(`${binding.channelId}:${binding.messageTs}`));
    const outcome = f.updates.findLast((post) => post.ts === binding.messageTs)!;
    assert(!outcome.blocks?.some((block) => block.type === "actions"));
    assert(outcome.text.includes(approved ? "approved" : "rejected"));
    const before = f.posts.length;
    await handleParticipationAction({
      actionId,
      userId: "UCREATOR",
      channelId: binding.channelId!,
      messageTs: binding.messageTs!,
      executionId: binding.executionId,
      actionTs: "920.000002",
      value: JSON.stringify({
        taskId: task.id,
        eventKey,
        recipientId: "UCREATOR",
        bindingId: binding.id,
      }),
    }, {
      ...f.dependencies,
      repository: f.repository,
      notificationStore: f.dependencies.store,
      queueDeletion: f.maintenance.delete,
    });
    assert(
      f.posts.length === before,
      "Stale approval buttons cannot send another notification",
    );
  });
}
