import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import { deletedTask } from "../delebot/tasks/lifecycle.ts";
import { ASSIGNMENT_ACCEPT } from "../delebot/slack/notifications.ts";
import {
  type MaintenanceDependencies,
  type MaintenanceJob,
  type MaintenanceSubmission,
  runMaintenance,
  startMaintenance,
} from "../delebot/slack/maintenance.ts";

function cleanupFixture() {
  // This fixture evaluates the query limit before filtering, as Slack does. A page
  // with no matching items can therefore still have a continuation cursor.
  const f = slackFixture(true);
  const queue: Array<{ payload: MaintenanceSubmission; channel: string; user: string }> =
    [];
  const stats = { queries: 0, bulkDeletes: 0, bulkGets: 0, workers: 0 };
  const query = f.client.apps.datastore.query;
  f.client.apps.datastore.query = (args) => {
    stats.queries++;
    return query(args);
  };
  Object.assign(f.client.apps.datastore, {
    bulkGet: ({ datastore, ids }: { datastore: string; ids: string[] }) => {
      assert(ids.length > 0 && ids.length <= 25, "Invalid Slack read batch size");
      stats.bulkGets++;
      return Promise.resolve({
        ok: true,
        items: ids.flatMap((id) => {
          const item = f.table(datastore).get(id);
          return item ? [structuredClone(item)] : [];
        }),
      });
    },
    bulkDelete: ({ datastore, ids }: { datastore: string; ids: string[] }) => {
      assert(ids.length > 0 && ids.length <= 25, "Invalid Slack deletion batch size");
      stats.bulkDeletes++;
      for (const id of ids) f.table(datastore).delete(id);
      return Promise.resolve({ ok: true });
    },
  });
  const deps: MaintenanceDependencies = {
    client: f.client,
    repository: f.repository,
    loadAccess: f.dependencies.loadAccess,
    dispatch: (payload, channel, user) => {
      queue.push({ payload, channel, user });
      return Promise.resolve();
    },
  };
  const context = {
    userId: "UCREATOR",
    channelId: "DUCREATOR",
    messageTs: "900.000001",
    threadTs: "900.000001",
  };
  async function drain(limit = 80) {
    while (queue.length) {
      assert(
        ++stats.workers < limit,
        `Cleanup needs too many workflow continuations (${stats.workers}; ${stats.queries} datastore queries)`,
      );
      const item = queue.shift()!;
      await runMaintenance(item.payload, item.user, item.channel, deps);
    }
  }
  async function deleteTask() {
    await f.repository.save(deletedTask(f.task(), context.userId));
    await startMaintenance("delete", context, deps, f.task());
  }
  const job = (id = `delete:${f.task().id}`): MaintenanceJob =>
    JSON.parse(String(f.table("task_maintenance").get(id)!.state));
  return { ...f, deps, queue, stats, context, drain, deleteTask, job };
}

function historicalRows(f: ReturnType<typeof cleanupFixture>, count: number) {
  const ids: Array<{ table: string; id: string }> = [];
  for (let i = 0; i < count; i++) {
    const suffix = String(i).padStart(6, "0"), taskId = "COLD:1.000001";
    const eventKey = `history${suffix}`, batchId = `${taskId}:${eventKey}`;
    const rows = [
      {
        table: "task_displays",
        row: {
          id: `000-history-${suffix}`,
          task_id: taskId,
          channel_id: "DUOLD",
          message_ts: `300.${suffix}`,
          user_id: "UOLD",
          kind: "notice",
          part: 0,
        },
      },
      {
        table: "task_conversations",
        row: {
          id: `D000HISTORY:300.${suffix}:UOLD`,
          user_id: "UOLD",
          task_ids: [taskId],
          message_kind: "context",
        },
      },
      {
        table: "assignment_notifications",
        row: {
          id: batchId,
          task_id: taskId,
          event_key: eventKey,
          state: JSON.stringify({
            id: batchId,
            taskId,
            eventKey,
            assigned: [],
            recipients: [],
            delivered: [],
            cancelled: [],
            resolvedGroups: [],
            invitations: {},
          }),
        },
      },
    ];
    for (const { table, row } of rows) {
      f.table(table).set(row.id, row);
      ids.push({ table, id: row.id });
    }
  }
  return ids;
}

Deno.test("deletion recovery: thousands of card copies keep cleanup checkpoints within Slack's item size", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Huge card history");
  f.table("task_displays").clear();
  f.table("task_conversations").clear();
  for (let i = 0; i < 3000; i++) {
    f.table("task_displays").set(`copy${i}`, {
      id: `copy${i}`,
      task_id: f.task().id,
      channel_id: "DUCREATOR",
      message_ts: `700.${String(i).padStart(6, "0")}`,
      user_id: "UCREATOR",
      kind: "card",
      part: 0,
    });
  }
  let largestCheckpoint = 0;
  const put = f.deps.client.apps.datastore.put;
  f.deps.client.apps.datastore.put = (args) => {
    if (args.datastore === "task_maintenance") {
      largestCheckpoint = Math.max(
        largestCheckpoint,
        new TextEncoder().encode(String(args.item.state)).length,
      );
    }
    return put(args);
  };
  await f.deleteTask();
  await f.drain(120);
  const job = f.job(`delete:${f.task().id}`);
  assert(job.phase === "done" && f.task().deleted && f.table("tasks").has(f.task().id));
  assert(
    job.copyLimitReached,
    "Huge histories should use the bounded copy-plan fallback",
  );
  assert(
    largestCheckpoint <= 250000,
    `Cleanup checkpoint grew to ${largestCheckpoint} bytes`,
  );
  const finalMessages = new Map(
    f.updates.map((post) => [`${post.channel}:${post.ts}`, post]),
  );
  for (let i = 0; i < 3000; i++) {
    const key = `DUCREATOR:700.${String(i).padStart(6, "0")}`;
    const message = finalMessages.get(key);
    assert(
      f.removed.has(key) ||
        (message?.text.includes("Deleted") &&
          !message.blocks?.some((block) => block.type === "actions")),
      `Historical copy ${key} retained its live task controls`,
    );
  }
});

Deno.test("deletion recovery: missing supplied progress is replaced and private redirects never reuse public timestamps", async () => {
  for (const privateRedirect of [false, true]) {
    const f = cleanupFixture();
    await f.command(
      "UCREATOR",
      `task Progress fallback${privateRedirect ? " viewPerms me" : ""}`,
    );
    await f.repository.save(deletedTask(f.task(), f.context.userId));
    const sourceTs = "404.000001";
    const attempts: string[] = [];
    const update = f.deps.client.chat.update;
    f.deps.client.chat.update = (args) => {
      attempts.push(`${args.channel}:${args.ts}`);
      if (!privateRedirect && args.channel === "DUCREATOR" && args.ts === sourceTs) {
        return Promise.resolve({ ok: false, error: "message_not_found" });
      }
      return update(args);
    };
    const before = f.posts.length;
    await startMaintenance(
      "delete",
      privateRedirect ? { ...f.context, channelId: "CGENERAL" } : f.context,
      f.deps,
      f.task(),
      sourceTs,
    );
    const job = f.job(`delete:${f.task().id}`);
    assert(
      job.channelId === "DUCREATOR" && job.progressTs && job.progressTs !== sourceTs,
    );
    const fresh = f.posts.slice(before).filter((post) => post.ts === job.progressTs);
    assert(fresh.length === 1 && fresh[0].channel === "DUCREATOR");
    if (privateRedirect) {
      assert(
        !attempts.includes(`DUCREATOR:${sourceTs}`),
        "A public timestamp was used to update a different DM message",
      );
      assert(
        !fresh[0].thread_ts,
        "A DM progress message must not use a public thread timestamp",
      );
    } else {
      assert(
        attempts.includes(`DUCREATOR:${sourceTs}`),
        "Missing supplied progress was not checked",
      );
    }
    f.table("task_displays").set("new-progress-reference", {
      id: "new-progress-reference",
      task_id: f.task().id,
      channel_id: job.channelId,
      message_ts: job.progressTs,
      user_id: "UCREATOR",
      kind: "notice",
      part: 0,
    });
    await f.drain();
    assert(f.job(job.id).phase === "done" && f.task().deleted);
    assert(!f.removed.has(`${job.channelId}:${job.progressTs}`));
    const final = f.updates.findLast((post) =>
      post.channel === job.channelId && post.ts === job.progressTs
    );
    assert(final?.text.includes("Deleted") && !final.text.includes("Cleaning up"));
    assert(f.posts.slice(before).every((post) => post.channel !== "CGENERAL"));
    assert(!f.updates.some((post) => post.channel === "CGENERAL"));
  }
});

Deno.test("deletion recovery: partial bulk reads pause without discarding pending message references", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Partial reads");
  historicalRows(f, 120);
  for (const row of f.table("task_displays").values()) row.task_id = f.task().id;
  f.deps.maxSteps = 1;
  await f.deleteTask();
  let workers = 0;
  while (f.queue.length) {
    assert(++workers < 40, "Did not reach the first display page");
    const item = f.queue.shift()!;
    await runMaintenance(item.payload, item.user, item.channel, f.deps);
    if (f.job().phase === "displays" && f.job().pendingIds?.length) break;
  }
  assert(f.queue.length === 1 && f.job().pendingIds!.length >= 25);
  delete f.deps.maxSteps;
  const bulkGet = f.deps.client.apps.datastore.bulkGet!;
  let failedIds: string[] = [], requestedIds: string[] = [];
  f.deps.client.apps.datastore.bulkGet = async (args) => {
    const result = await bulkGet(args);
    if (!requestedIds.length && args.datastore === "task_displays") {
      requestedIds = [...args.ids];
      failedIds = args.ids.slice(5);
      return {
        ok: true,
        items: result.items!.slice(0, 5),
        failed_items: failedIds,
      };
    }
    return result;
  };
  const removed = f.removed.size;
  await f.drain();
  assert(requestedIds.length === 25 && failedIds.length === 20);
  assert(f.job().phase === "displays" && f.job().phase !== "done");
  assert(
    f.removed.size === removed,
    "Failed reads must not be interpreted as missing messages",
  );
  assert(failedIds.every((id) => f.table("task_displays").has(id)));
  assert(f.updates.at(-1)!.text.includes("partial_failure"));
  let retried = false;
  f.deps.client.apps.datastore.bulkGet = (args) => {
    if (!retried && args.datastore === "task_displays") {
      retried = true;
      assert(
        args.ids.join() === requestedIds.join(),
        "Resume must retry the unread page",
      );
    }
    return bulkGet(args);
  };
  await f.deleteTask();
  await f.drain();
  assert(
    retried && f.job().phase === "done" && f.table("tasks").size === 1 &&
      f.task().deleted,
  );
  for (const id of failedIds) {
    assert(
      f.removed.has(`DUOLD:300.${id.slice(-6)}`),
      `Unread reference ${id} was skipped`,
    );
  }
});

Deno.test("deletion recovery: partial metadata batches resume without losing rows or completion counts", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Partial metadata");
  historicalRows(f, 60);
  for (const row of f.table("assignment_notifications").values()) {
    row.task_id = f.task().id;
  }
  const bulkDelete = f.deps.client.apps.datastore.bulkDelete!;
  let failed = false;
  const succeeded = new Set<string>();
  f.deps.client.apps.datastore.bulkDelete = (args) => {
    if (!failed && args.datastore === "assignment_notifications") {
      failed = true;
      assert(args.ids.length === 25);
      for (const id of args.ids.slice(0, 5)) {
        f.table(args.datastore).delete(id);
        succeeded.add(id);
      }
      return Promise.resolve({
        ok: false,
        error: "partial_failure",
        failed_items: args.ids.slice(5),
      });
    }
    if (failed && args.datastore === "assignment_notifications") {
      assert(
        args.ids.every((id) => !succeeded.has(id)),
        "Retry only failed metadata IDs",
      );
    }
    return bulkDelete(args);
  };
  await f.deleteTask();
  await f.drain();
  assert(failed && f.job().phase !== "done");
  assert(f.table("assignment_notifications").size === 55);
  assert(f.table("tasks").size === 1, "A paused metadata pass must retain tasks");
  await f.deleteTask();
  await f.drain();
  assert(f.job().phase === "done" && f.job().tasks === 1);
  assert(f.job().notifications === 60, "Partial successes must count exactly once");
  assert(f.table("assignment_notifications").size === 0);
  assert(
    f.table("task_conversations").size > 0 && f.table("tasks").size === 1 &&
      f.task().deleted,
  );
});

Deno.test("deletion recovery: saved legacy ordinary-deletion checkpoints restart safely", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Legacy deletion assign <@UALICE>");
  await f.deleteTask();
  const id = `delete:${f.task().id}`, job = f.job(id);
  delete job.version;
  job.phase = "displays";
  job.cursor = "zzzz-obsolete-cursor";
  job.pendingIds = ["already-removed-display"];
  job.recordId = "already-removed-record";
  f.table("task_maintenance").set(id, { id, state: JSON.stringify(job) });
  await f.drain();
  assert(f.job(id).version === 2 && f.job(id).phase === "done");
  assert(f.task().deleted && f.table("tasks").has(f.task().id));
  assert(f.table("assignment_notifications").size === 0);
  assert(
    f.posts.filter((post) => post.channel === "DUALICE" && post.text.includes("Deleted"))
      .length === 1,
  );
});

Deno.test("deletion recovery: API latency respects the worker time budget and batches useful work", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Timed cleanup assign <@UALICE>");
  historicalRows(f, 120);
  let clock = 0;
  const tick = () => {
    clock += 200;
  };
  const datastore = f.deps.client.apps.datastore;
  const get = datastore.get, put = datastore.put, query = datastore.query;
  const remove = datastore.delete,
    bulkDelete = datastore.bulkDelete!,
    bulkGet = datastore.bulkGet!;
  datastore.get = (args) => {
    tick();
    return get(args);
  };
  datastore.put = (args) => {
    tick();
    return put(args);
  };
  datastore.query = (args) => {
    tick();
    return query(args);
  };
  datastore.delete = (args) => {
    tick();
    return remove(args);
  };
  datastore.bulkDelete = (args) => {
    tick();
    return bulkDelete(args);
  };
  datastore.bulkGet = (args) => {
    tick();
    return bulkGet(args);
  };
  const chat = f.deps.client.chat;
  const post = chat.postMessage, update = chat.update, deleteMessage = chat.delete;
  chat.postMessage = (args) => {
    tick();
    return post(args);
  };
  chat.update = (args) => {
    tick();
    return update(args);
  };
  chat.delete = (args) => {
    tick();
    return deleteMessage(args);
  };
  const open = f.deps.client.conversations.open;
  f.deps.client.conversations.open = (args) => {
    tick();
    return open(args);
  };
  f.deps.now = () => clock;
  await f.deleteTask();
  let workers = 0, largestRevisionStep = 0;
  while (f.queue.length) {
    assert(++workers < 80, "Timed cleanup did not converge");
    const before = clock, revision = f.job().revision;
    const item = f.queue.shift()!;
    await runMaintenance(item.payload, item.user, item.channel, f.deps);
    assert(clock - before <= 7500, `A worker ran for ${clock - before}ms`);
    largestRevisionStep = Math.max(largestRevisionStep, f.job().revision - revision);
  }
  assert(workers > 1, "The fake latency should force at least one continuation");
  assert(largestRevisionStep > 1, "Workers should process more than one cleanup step");
  assert(f.job().phase === "done" && f.table("tasks").size === 1 && f.task().deleted);
});

Deno.test("deletion recovery: missing old cards and receipts do not suppress an assignee's deletion DM", async () => {
  for (const staleReceipt of [false, true]) {
    const f = cleanupFixture();
    await f.command("UCREATOR", "task Missing card assign <@UALICE>");
    assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
    for (const [id, row] of f.table("task_displays")) {
      if (row.user_id === "UALICE") f.table("task_displays").delete(id);
    }
    const row = {
      id: "DUALICE:400.000001",
      task_id: f.task().id,
      channel_id: "DUALICE",
      message_ts: "400.000001",
      user_id: "UALICE",
      kind: "card",
      part: 0,
    };
    f.table("task_displays").set(row.id, row);
    const receiptId = `deletion:${f.task().id}:UALICE`;
    if (staleReceipt) {
      f.table("task_displays").set(receiptId, {
        ...row,
        id: receiptId,
        kind: "deletion-notice",
      });
    }
    const update = f.deps.client.chat.update;
    f.deps.client.chat.update = (args) =>
      args.channel === "DUALICE" && args.ts === row.message_ts
        ? Promise.resolve({ ok: false, error: "message_not_found" })
        : update(args);
    const before = f.posts.length;
    await f.deleteTask();
    await f.drain();
    const notices = f.posts.slice(before).filter((post) =>
      post.channel === "DUALICE" && post.text.includes("Deleted")
    );
    assert(
      notices.length === 1,
      `Missing card lost its deletion DM (stale receipt: ${staleReceipt})`,
    );
    assert(f.table("task_displays").get(receiptId)?.message_ts === notices[0].ts);
  }
});

Deno.test("deletion recovery: reused progress survives assignment, request, display and legacy references", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Progress references assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const request = Object.values(f.task().participation!.deliveryEvents).find((event) =>
    event.deliveries?.UCREATOR
  )!;
  const progress = request.deliveries!.UCREATOR;
  assert(progress.messageTs && progress.channelId);
  for (
    const [index, kind] of ["card", "invitation", "notice", "update", undefined].entries()
  ) {
    f.table("task_displays").set(`progress-kind-${index}`, {
      id: `progress-kind-${index}`,
      task_id: f.task().id,
      channel_id: progress.channelId,
      message_ts: progress.messageTs,
      user_id: "UCREATOR",
      ...(kind ? { kind } : {}),
      part: 0,
    });
  }
  f.table("task_conversations").set(
    `${progress.channelId}:${progress.messageTs}:UCREATOR`,
    {
      id: `${progress.channelId}:${progress.messageTs}:UCREATOR`,
      user_id: "UCREATOR",
      task_ids: [f.task().id],
      message_kind: "card",
    },
  );
  const batchId = `${f.task().id}:progress`;
  f.table("assignment_notifications").set(batchId, {
    id: batchId,
    task_id: f.task().id,
    event_key: "progress",
    state: JSON.stringify({
      id: batchId,
      taskId: f.task().id,
      eventKey: "progress",
      assigned: ["UCREATOR"],
      recipients: ["UCREATOR"],
      delivered: ["UCREATOR"],
      cancelled: [],
      resolvedGroups: [],
      invitations: {
        UCREATOR: {
          id: crypto.randomUUID(),
          recipientId: "UCREATOR",
          status: "pending",
          executionId: "FXPROGRESS",
          channelId: progress.channelId,
          messageTs: progress.messageTs,
        },
      },
    }),
  });
  await f.repository.save(deletedTask(f.task(), f.context.userId));
  await startMaintenance("delete", f.context, f.deps, f.task(), progress.messageTs);
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  assert(!f.removed.has(`${progress.channelId}:${progress.messageTs}`));
  const final = f.updates.findLast((post) =>
    post.channel === progress.channelId && post.ts === progress.messageTs
  );
  assert(final?.text.includes("Deleted") && !final.text.includes("Cleaning up"));
  assert(!final?.blocks?.some((block) => block.type === "actions"));
});

Deno.test("deletion recovery: ordinary deletion summarizes consecutive copies and preserves interleaved tasks", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Duplicate history");
  const taskId = f.task().id;
  await f.command("UCREATOR", "task Interleaved task");
  const otherTask = [...f.repository.rows.values()].find((task) => task.id !== taskId)!;
  f.table("task_displays").clear();
  f.table("task_conversations").clear();
  const order = [7, 2, 5, 1, 6, 3, 4];
  for (const n of order) {
    f.table("task_displays").set(`unordered-${String(8 - n)}`, {
      id: `unordered-${String(8 - n)}`,
      task_id: [3, 6].includes(n) ? otherTask.id : taskId,
      channel_id: "DUCREATOR",
      message_ts: `410.00000${n}`,
      user_id: "UCREATOR",
      kind: "card",
      part: 0,
    });
  }
  await f.deleteTask();
  await f.drain();
  for (const n of [1, 4, 7]) {
    assert(!f.removed.has(`DUCREATOR:410.00000${n}`));
    assert(
      f.updates.some((post) =>
        post.ts === `410.00000${n}` && post.text.includes("Deleted")
      ),
    );
  }
  for (const n of [2, 5]) assert(f.removed.has(`DUCREATOR:410.00000${n}`));
  for (const n of [3, 6]) {
    assert(!f.removed.has(`DUCREATOR:410.00000${n}`));
    assert(!f.updates.some((post) => post.ts === `410.00000${n}`));
    assert(f.table("task_displays").has(`unordered-${String(8 - n)}`));
  }
});

Deno.test("deletion recovery: ordinary deletion crosses empty filtered pages without deleting other tasks' history", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Isolated deletion assign <@UALICE>");
  const unrelated = historicalRows(f, 1000);
  const invitation = f.posts.find((post) => post.channel === "DUALICE")!;
  f.stats.queries = 0;
  await f.deleteTask();
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  assert(f.task().deleted && f.table("tasks").has(f.task().id));
  assert(f.removed.has(`${invitation.channel}:${invitation.ts}`));
  assert(unrelated.every(({ table, id }) => f.table(table).has(id)));
  assert(!f.removed.has("DUOLD:300.000999"));
  assert(f.stats.queries < 80, `Too many filtered scans: ${f.stats.queries}`);
});

Deno.test("deletion recovery: legacy bot cards are recovered from task_conversations without task_displays", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Legacy card");
  const card = f.posts.find((post) => post.text.includes("Created task"))!;
  assert(card);
  f.table("task_displays").clear();
  f.table("task_conversations").clear();
  f.table("task_conversations").set(`${card.channel}:${card.ts}:UCREATOR`, {
    id: `${card.channel}:${card.ts}:UCREATOR`,
    user_id: "UCREATOR",
    task_ids: [f.task().id],
    message_kind: "card",
  });
  f.table("task_conversations").set("DUALICE:301.000001:UALICE", {
    id: "DUALICE:301.000001:UALICE",
    user_id: "UALICE",
    task_ids: [f.task().id],
    // Older bot cards predate message_kind.
  });
  await f.deleteTask();
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  for (const [channel, ts] of [[card.channel, card.ts], ["DUALICE", "301.000001"]]) {
    const update = f.updates.findLast((post) =>
      post.channel === channel && post.ts === ts
    );
    assert(
      update && update.text.includes("Deleted"),
      `Legacy card ${channel}:${ts} stayed live`,
    );
    assert(!update.blocks?.some((block) => block.type === "actions"));
  }
});

Deno.test("deletion recovery: inaccessible and user-authored legacy messages cannot wedge deletion", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Old messages viewPerms me");
  const errors = [
    "is_archived",
    "message_not_found",
    "channel_not_found",
  ];
  for (let i = 0; i < errors.length; i++) {
    f.table("task_displays").set(`legacy-error-${i}`, {
      id: `legacy-error-${i}`,
      task_id: f.task().id,
      channel_id: "DUOLD",
      message_ts: `305.00000${i}`,
      user_id: "UOLD",
      kind: "notice",
      part: 0,
    });
  }
  f.table("task_conversations").set("DUOLD:306.000001:UOLD", {
    id: "DUOLD:306.000001:UOLD",
    user_id: "UOLD",
    task_ids: [f.task().id],
  });
  f.table("task_conversations").set("DUOLD:306.000002:UCREATOR", {
    id: "DUOLD:306.000002:UCREATOR",
    user_id: "UCREATOR",
    task_ids: [f.task().id],
  });
  const attempted = new Set<string>();
  const attemptedUpdates = new Set<string>();
  const remove = f.client.chat.delete, update = f.client.chat.update;
  f.client.chat.delete = (args) => {
    if (args.channel === "DUOLD") {
      attempted.add(args.ts);
      const index = Number(args.ts.slice(-1));
      return Promise.resolve({
        ok: false,
        error: args.ts.startsWith("305.") ? errors[index] : "cant_delete_message",
      });
    }
    return remove(args);
  };
  f.client.chat.update = (args) => {
    if (args.channel === "DUOLD") {
      attemptedUpdates.add(args.ts);
      return Promise.resolve({ ok: false, error: "cant_update_message" });
    }
    return update(args);
  };
  await f.deleteTask();
  await f.drain();
  assert(f.job().phase === "done", "An undeletable legacy message paused deletion");
  assert(
    f.table("tasks").size === 1 && f.task().deleted &&
      f.table("task_conversations").size > 0,
  );
  assert(errors.every((_, i) => attempted.has(`305.00000${i}`)));
  assert(attempted.has("306.000001"));
  assert(attemptedUpdates.has("306.000002"));
});

Deno.test("deletion recovery: a legacy card reused for progress survives its own cleanup", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Keep progress");
  const card = f.posts.find((post) => post.text.includes("Created task"))!;
  f.table("task_displays").clear();
  await f.repository.save(deletedTask(f.task(), f.context.userId));
  await startMaintenance("delete", f.context, f.deps, f.task(), card.ts);
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  assert(!f.removed.has(`${card.channel}:${card.ts}`));
  const final = f.updates.findLast((post) =>
    post.channel === card.channel && post.ts === card.ts
  );
  assert(final?.text.includes("Deleted") && !final.text.includes("Cleaning up"));
  assert(!final?.blocks?.some((block) => block.type === "actions"));
});

Deno.test("deletion recovery: regular deletion closes pending requests and notifies only the current task audience", async () => {
  const f = cleanupFixture();
  await f.command("UCREATOR", "task Audience assign <@UALICE> access <@UACCESS>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} edit assign <@UBOB>`);
  assert((await f.assignment("UBOB", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UBOB", `${f.task().number} collab <@UCAROL>`);
  await f.command("UCREATOR", `${f.task().number} requests due`);
  await f.command("UBOB", `${f.task().number} due tomorrow`);
  await f.command("UREQUESTER", `${f.task().number} complete`);
  const pending = f.task().participation!;
  assert(Object.values(pending.requests).some((request) => request.status === "pending"));
  assert(
    Object.values(pending.fieldRequests ?? {}).some((request) =>
      request.status === "pending"
    ),
  );
  assert(pending.collaborators.UCAROL.status === "pending");
  const before = f.posts.length;
  const controls = f.posts.filter((post) =>
    post.blocks?.some((block) => block.type === "actions")
  );
  await f.deleteTask();
  await f.drain();
  const participation = f.task().participation!;
  assert(
    Object.values(participation.requests).every((request) =>
      request.status !== "pending"
    ),
  );
  assert(
    Object.values(participation.fieldRequests ?? {}).every((request) =>
      request.status !== "pending"
    ),
  );
  assert(participation.collaborators.UCAROL.status === "cancelled");
  for (const control of controls) {
    const final = f.updates.findLast((post) =>
      post.channel === control.channel && post.ts === control.ts
    );
    assert(
      f.removed.has(`${control.channel}:${control.ts}`) ||
        (final && !final.blocks?.some((block) => block.type === "actions")),
      `A deleted task retained active controls at ${control.channel}:${control.ts}`,
    );
  }
  const deletionMessages = [...f.posts.slice(before), ...f.updates].filter((post) =>
    post.text.includes("Deleted")
  );
  assert(deletionMessages.some((post) => post.channel === "DUBOB"));
  assert(
    !deletionMessages.some((post) =>
      ["DUALICE", "DUCAROL", "DUACCESS"].includes(post.channel)
    ),
    "Former assignees, pending collaborators and Access-only users must not receive deletion DMs",
  );
  assert(f.table("tasks").has(f.task().id), "Ordinary deletion keeps its tombstone");
});
