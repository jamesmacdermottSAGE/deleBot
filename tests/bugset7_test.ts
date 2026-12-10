import { parseTaskCommand } from "../delebot/tasks/commands.ts";
import { TASK_FIELDS } from "../delebot/tasks/models.ts";
import { resetTaskDatabase } from "../delebot/tasks/reset.ts";
import { closeTaskRequests, requestTaskAction } from "../delebot/tasks/participation.ts";
import { prepareTaskReset } from "../delebot/slack/events.ts";
import { handleAssignmentSubmission } from "../delebot/slack/actions.ts";
import { formatTask, messageSections } from "../delebot/slack/messages.ts";
import { ASSIGNMENT_ACCEPT } from "../delebot/slack/notifications.ts";
import {
  COLLAB_ACCEPT,
  REQUEST_APPROVE,
  REQUEST_REJECT,
} from "../delebot/slack/participation_messages.ts";
import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";

function hasActions(post: { blocks?: Array<{ type: string }> } | undefined): boolean {
  return post?.blocks?.some((block) => block.type === "actions") ?? false;
}

Deno.test("BS7 close withdraws only the sender's requests across tasks and removes approver messages", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task First assign <@UALICE>");
  const first = f.task();
  await f.command("UALICE", `${first.number} complete`);
  await f.command("UALICE", `${first.number} delete`);
  await f.command("UBOB", `${first.number} delete`);
  await f.command("UCREATOR", "task Second assign <@UALICE>");
  const second = [...f.repository.rows.values()][1];
  await f.command("UALICE", `${second.number} delete`);
  const ownBindings = [...f.repository.rows.values()].flatMap((task) =>
    Object.values(task.participation?.deliveryEvents ?? {}).filter((delivery) =>
      task.participation!.requests[delivery.reference]?.requestedBy === "UALICE"
    ).flatMap((delivery) => Object.values(delivery.deliveries ?? {}))
  );
  await f.command("UALICE", "close");
  assert(f.posts.at(-1)!.text.includes("Withdrew 3 open requests"));
  for (const task of f.repository.rows.values()) {
    for (const request of Object.values(task.participation?.requests ?? {})) {
      assert(
        request.status === (request.requestedBy === "UALICE" ? "cancelled" : "pending"),
      );
    }
  }
  assert(
    ownBindings.length === 3 &&
      ownBindings.every((binding) =>
        f.removed.has(`${binding.channelId}:${binding.messageTs}`)
      ),
  );
  assert(!f.task().completed && !f.task().deleted);
});

Deno.test("BS7 close cancels pending collaboration and field requests but retains accepted collaborators", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Together assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UALICE", `${f.task().number} collab <@UBOB> <@UCAROL>`);
  assert((await f.participation("UBOB", COLLAB_ACCEPT)).ok);
  const carol =
    Object.values(f.task().participation!.deliveryEvents)[0].deliveries!.UCAROL;
  await f.command("UCREATOR", `${f.task().number} requests due`);
  await f.command("UALICE", `${f.task().number} due soonish`);
  await f.command("UALICE", "CLOSE");
  assert(f.task().participation!.collaborators.UBOB.status === "accepted");
  assert(f.task().participation!.collaborators.UCAROL.status === "cancelled");
  assert(Object.values(f.task().participation!.fieldRequests!)[0].status === "cancelled");
  assert(f.removed.has(`${carol.channelId}:${carol.messageTs}`));
  assert(!f.task().dueDate);
  const oldApproval = await f.participation("UCREATOR", REQUEST_APPROVE);
  assert(!oldApproval.ok || !f.task().dueDate);
});

Deno.test("BS7 withdrawn approvals cannot complete a task and cleanup can be retried", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Withdraw assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const binding =
    Object.values(f.task().participation!.deliveryEvents)[0].deliveries!.UCREATOR;
  const remove = f.client.chat.delete;
  f.client.chat.delete = () => Promise.resolve({ ok: false });
  await f.command("UALICE", "close");
  assert(Object.values(f.task().participation!.requests)[0].status === "cancelled");
  assert(f.posts.at(-1)!.text.includes("could not be removed"));
  await f.participation("UCREATOR", REQUEST_APPROVE);
  assert(!f.task().completed);
  f.client.chat.delete = remove;
  await f.command("UALICE", "close");
  assert(f.removed.has(`${binding.channelId}:${binding.messageTs}`));
});

Deno.test("BS7 request-only restrictions can be removed individually or all at once", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Restrictions assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const n = f.task().number;
  await f.command("UCREATOR", `${n} requests link due phase`);
  await f.command("UCREATOR", `${n} remove requests LINK`);
  assert(f.task().requestFields?.join() === "dueDate,phase");
  await f.command("UALICE", `${n} remove requests`);
  assert(f.task().requestFields?.length === 2);
  await f.command("UCREATOR", `${n} REMOVE REQUESTS`);
  assert(f.task().requestFields?.length === 0);
  await f.command("UALICE", `${n} phase In testing`);
  assert(f.task().phase === "In testing");
  const parsed = parseTaskCommand("REMOVE  REQUESTS");
  assert(
    parsed.kind === "update" &&
      parsed.patch.unrequestFields?.length === TASK_FIELDS.length,
  );
});

Deno.test("BS7 restriction changes have short field-specific confirmations and no participant DMs", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Private rules assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const n = f.task().number;
  const before = f.posts.length;
  for (
    const command of [
      "block links",
      "requests due",
      "unblock links",
      "remove requests due",
    ]
  ) {
    await f.command("UCREATOR", `${n} ${command}`);
  }
  assert(!f.posts.slice(before).some((post) => post.channel !== "DUCREATOR"));
  assert(f.posts.slice(before).some((post) => post.text.includes("Links blocked")));
  assert(
    f.posts.slice(before).some((post) =>
      post.text.includes("Due date set to request-only")
    ),
  );
  assert(
    f.posts.slice(before).every((post) =>
      !post.text.includes("Blocked fields updated") && !post.text.includes("Amended by")
    ),
  );
});

Deno.test("BS7 pending assignees receive invitations and card refreshes without amendment DMs", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Invitation");
  const n = f.task().number;
  const before = f.posts.length;
  await f.command("UCREATOR", `${n} assign <@UALICE>`);
  await f.command("UCREATOR", `${n} desc Added detail`);
  const alice = f.posts.slice(before).filter((post) => post.channel === "DUALICE");
  assert(alice.length === 1 && hasActions(alice[0]), JSON.stringify(alice));
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const accepted = f.posts.length;
  await f.command("UCREATOR", `${n} p 1`);
  assert(
    f.posts.slice(accepted).some((post) =>
      post.channel === "DUALICE" && post.text.includes("Priority updated") &&
      post.text.includes("Amended by")
    ),
  );
});

Deno.test("BS7 DM messages have top and bottom borders and thread confirmations have none", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Layout assign <@UALICE>");
  const invitation = f.posts.find((post) => post.channel === "DUALICE")!;
  assert(
    invitation.blocks?.[0].type === "divider" &&
      invitation.blocks.at(-1)?.type === "divider",
  );
  const creation = f.posts.at(-1)!;
  await f.command("UCREATOR", "block due", creation.ts);
  const confirmation = f.posts.at(-1)!;
  assert(!confirmation.blocks?.some((block) => block.type === "divider"));
  await f.command("UCREATOR", "?");
  assert(!f.posts.at(-1)!.blocks?.some((block) => block.type === "divider"));
  await f.command("UCREATOR", "ls");
  const list = f.posts.at(-1)!;
  assert(
    !list.thread_ts && list.blocks?.[0].type === "divider" &&
      list.blocks.at(-1)?.type === "divider",
  );
  assert(
    list.blocks.filter((block) => block.type === "section").every((block) =>
      "expand" in block && block.expand === true
    ),
  );
});

Deno.test("BS7 long task cards stay fully expanded before and after refresh", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", `task Long desc "${"Long text. ".repeat(150)}"`);
  await f.command("UCREATOR", "ls");
  const list = f.posts.at(-1)!;
  await f.command("UCREATOR", `${f.task().number} p 1`);
  const refreshed = f.updates.findLast((post) => post.ts === list.ts)!;
  assert(refreshed.text.includes("*Completed:*"));
  assert(refreshed.blocks?.some((block) => block.type === "section"));
  assert(
    refreshed.blocks?.every((block) =>
      block.type !== "section" || ("expand" in block && block.expand === true)
    ),
  );
  assert(
    messageSections("x".repeat(9000)).every((block) =>
      block.expand && block.text.text.length <= 3000
    ),
  );
});

Deno.test("BS7 field request decisions identify the task and fields with clear status icons", async () => {
  for (const approve of [true, false]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Proposal due soonish");
    await f.command("UCREATOR", `${f.task().number} requests due`);
    await f.command("UALICE", `${f.task().number} due tomorrow`);
    const confirmation = f.posts.at(-1)!;
    assert(
      (await f.participation("UCREATOR", approve ? REQUEST_APPROVE : REQUEST_REJECT)).ok,
    );
    const message = f.updates.findLast((post) => post.ts === confirmation.ts)!;
    assert(message.text.includes("*Proposal*") && message.text.includes("*due date*"));
    assert(
      message.text.includes(approve ? "✅ Changes approved" : "❌ Changes rejected"),
    );
    assert(!message.blocks?.some((block) => block.type === "divider"));
  }
});

Deno.test("BS7 phase and git edits are case insensitive and survive datastore round trips", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Phases phase To do GIT github.com/example/repo");
  assert(
    f.task().phase === "To do" &&
      f.task().githubLinks?.join() === "https://github.com/example/repo",
  );
  await f.command(
    "UCREATOR",
    `${f.task().number} EDIT PhAsE In testing GiThUb https://github.com/example/new`,
  );
  assert(
    f.task().phase === "In testing" &&
      f.task().githubLinks?.join() === "https://github.com/example/new",
  );
  assert(formatTask(f.task()).includes("*Phase:* In testing"));
  await f.command("UCREATOR", `${f.task().number} DELETE GIT PHASE`);
  assert(f.task().phase === "" && f.task().githubLinks?.length === 0);
});

Deno.test("BS7 both direct and approved completion set phase to Complete", async () => {
  for (const requested of [true, false]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Delivery phase In testing");
    await f.command(requested ? "UALICE" : "UCREATOR", `${f.task().number} complete`);
    if (requested) assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
    assert(f.task().completed && f.task().phase === "Complete");
    await f.command("UCREATOR", `${f.task().number} reopen`);
    assert(!f.task().completed && f.task().phase === "");
  }
});

Deno.test("BS7 phase supports request-only edits and rejects oversized values", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Review phase To do");
  await f.command("UCREATOR", `${f.task().number} requests phase`);
  await f.command("UALICE", `${f.task().number} phase In testing`);
  assert(f.task().phase === "To do");
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().phase === "In testing");
  await f.command("UCREATOR", `${f.task().number} phase ${"x".repeat(201)}`);
  assert(f.task().phase === "In testing" && f.posts.at(-1)!.text.includes("1–200"));
});

Deno.test("BS7 text assignments and delegation refuse bot accounts without saving changes", async () => {
  const f = slackFixture(true);
  f.client.users.info = (({ user }: { user: string }) =>
    Promise.resolve({
      ok: true,
      user: { is_bot: user === "UBOT", is_app_user: user === "UAPP" },
    })) as typeof f.client.users.info;
  await f.command("UCREATOR", "task Invalid assign <@UBOT>");
  assert(
    f.repository.rows.size === 0 &&
      f.posts.at(-1)!.text.includes("Bots cannot receive tasks"),
  );
  await f.command("UCREATOR", "task Human assign <@UALICE>");
  for (const target of ["UBOT", "UAPP", "USLACKBOT"]) {
    const writes = f.repository.writes;
    await f.command("UALICE", `${f.task().number} delegate <@${target}>`);
    assert(f.repository.writes === writes && f.task().assignees.join() === "UALICE");
    assert(
      f.posts.at(-1)!.text.includes(
        target === "USLACKBOT" ? "Slackbot cannot" : "Bots cannot",
      ),
    );
  }
});

Deno.test("BS7 the delegation dialog also refuses bots and leaves the invitation usable", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Modal assign <@UALICE>");
  const item = [...f.table("assignment_notifications").values()][0];
  const batch = f.dependencies.store.fromRecord(item, item.id as string)!;
  const invitation = batch.invitations!.UALICE;
  invitation.modalNonce = crypto.randomUUID();
  invitation.modalId = "VTEST";
  await f.dependencies.store.save(batch);
  const result = await handleAssignmentSubmission({
    privateMetadata: JSON.stringify({
      batchId: batch.id,
      recipientId: "UALICE",
      invitationId: invitation.id,
      nonce: invitation.modalNonce,
    }),
    userId: "UALICE",
    viewId: "VTEST",
    executionId: invitation.executionId,
    selectedUsers: ["UBOT"],
  }, {
    ...f.dependencies,
    client: {
      ...f.client,
      users: { info: () => Promise.resolve({ ok: true, user: { is_bot: true } }) },
      views: { open: () => Promise.resolve({ ok: true }) },
    },
  });
  assert(!result.ok && result.error?.includes("Bots cannot"), JSON.stringify(result));
  assert(f.task().assignees.join() === "UALICE");
  assert(!(await f.dependencies.store.get(batch.id))!.invitations!.UALICE.decision);
});

Deno.test("BS7 deletion retries transient datastore failures and closes pending requests atomically", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Delete safely assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const put = f.client.apps.datastore.put;
  let attempts = 0;
  f.client.apps.datastore.put = (args) => {
    if (args.datastore === "tasks" && args.item.deleted && ++attempts === 1) {
      return Promise.resolve({ ok: false, error: "internal_error" });
    }
    return put(args);
  };
  await f.command("UCREATOR", `${f.task().number} delete`);
  assert(f.task().deleted && attempts >= 2);
  assert(
    Object.values(f.task().participation!.requests).every((request) =>
      request.status === "cancelled"
    ),
  );
  const latest = f.task();
  await f.participation("UCREATOR", REQUEST_APPROVE);
  assert(f.task().deleted && f.task().completed === latest.completed);
});

Deno.test("BS7 deletion reports a datastore permission error without claiming the task was saved", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Keep");
  const put = f.client.apps.datastore.put;
  f.client.apps.datastore.put = (args) =>
    args.datastore === "tasks" && args.item.deleted
      ? Promise.resolve({ ok: false, error: "missing_scope" })
      : put(args);
  await f.command("UCREATOR", `${f.task().number} delete`);
  assert(!f.task().deleted);
  assert(
    f.posts.at(-1)!.text.includes("Slack denied datastore permission") &&
      f.posts.at(-1)!.text.includes("*Keep*"),
  );
});

Deno.test("BS7 deletion cleanup failures do not resurrect tasks and can be retried in their thread", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Retry cleanup assign <@UALICE>");
  const creation = f.posts.at(-1)!;
  const update = f.client.chat.update;
  f.client.chat.update = (args) =>
    args.ts === creation.ts
      ? Promise.resolve({ ok: false, error: "ratelimited" })
      : update(args);
  await f.command("UCREATOR", "delete", creation.ts);
  assert(f.task().deleted);
  assert(
    f.posts.at(-1)!.text.includes("is deleted") &&
      !f.posts.at(-1)!.text.includes("Task saved"),
  );
  f.client.chat.update = update;
  await f.command("UCREATOR", "delete", creation.ts);
  assert(f.updates.findLast((post) => post.ts === creation.ts)?.text.includes("Deleted"));
  await f.assignment("UALICE", ASSIGNMENT_ACCEPT);
  assert(f.task().deleted && !f.task().completed);
});

Deno.test("BS7 delete all bypasses task Access in development and clears requests before records", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Private viewPerms me");
  const result = await resetTaskDatabase(
    f.client,
    (id) =>
      prepareTaskReset(id, "UOTHER", f.repository, f.client, f.dependencies.store, {
        executionId: "FXRESET",
        loadAccess: f.dependencies.loadAccess,
      }, f.displays),
  );
  assert(result.tasks === 1 && !result.pending && f.table("tasks").size === 0);
  assert(f.task().deleted && f.task().deletedBy === "UOTHER");
});

Deno.test("BS7 delete all continues across cleanup failures and retains durable records for retry", async () => {
  const rows = new Map([["first", { id: "first" }], ["second", { id: "second" }]]);
  const prepared: string[] = [], removed: string[] = [];
  let fail = true;
  const client = {
    apps: {
      datastore: {
        query: ({ datastore }: { datastore: string; limit: number; cursor?: string }) =>
          Promise.resolve({
            ok: true,
            items: datastore === "tasks" ? [...rows.values()] : [],
          }),
        delete: ({ datastore, id }: { datastore: string; id: string }) => {
          removed.push(`${datastore}:${id}`);
          return Promise.resolve({ ok: true });
        },
      },
    },
  };
  const prepare = (id: string) => {
    prepared.push(id);
    return fail && id === "first"
      ? Promise.reject(new Error("cleanup unavailable"))
      : Promise.resolve();
  };
  const partial = await resetTaskDatabase(client, prepare);
  assert(
    partial.pending === 1 && prepared.join() === "first,second" && removed.length === 0,
  );
  fail = false;
  const done = await resetTaskDatabase(client, prepare);
  assert(
    !done.pending && done.tasks === 2 && removed.join() === "tasks:first,tasks:second",
  );
});

Deno.test("BS7 reset also clears records created while sending deletion notifications", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Reset tracking");
  await resetTaskDatabase(f.client, async () => {
    await f.client.apps.datastore.put({
      datastore: "task_conversations",
      item: { id: "late-context" },
    });
    await f.client.apps.datastore.put({
      datastore: "task_displays",
      item: { id: "late-notice", kind: "update" },
    });
  });
  assert(
    !f.table("task_conversations").has("late-context") &&
      !f.table("task_displays").has("late-notice"),
  );
});

Deno.test("BS7 reset retries only failed IDs in a partial bulk response", async () => {
  for (const ok of [true, false]) {
    const calls: string[][] = [];
    const result = await resetTaskDatabase({
      apps: {
        datastore: {
          query: ({ datastore }) =>
            Promise.resolve({
              ok: true,
              items: datastore === "tasks" ? [{ id: "first" }, { id: "second" }] : [],
            }),
          delete: () => Promise.resolve({ ok: true }),
          bulkDelete: ({ ids }) => {
            calls.push(ids);
            return Promise.resolve(
              calls.length === 1
                ? {
                  ok,
                  error: ok ? undefined : "partial_failure",
                  failed_items: ["second"],
                }
                : { ok: true },
            );
          },
        },
      },
    });
    assert(result.tasks === 2 && calls.length === 2 && calls[1].join() === "second");
  }
});

Deno.test("BS7 delivery failures explain the failed Slack operation and preserve task state", async () => {
  const f = slackFixture(true);
  const post = f.client.chat.postMessage;
  f.client.chat.postMessage = (args) =>
    args.channel === "DUALICE"
      ? Promise.resolve({ ok: false, error: "cannot_dm_user" })
      : post(args);
  await f.command("UCREATOR", "task Undelivered assign <@UALICE>");
  assert(f.task().name === "Undelivered");
  assert(
    f.posts.at(-1)!.text.includes("<@UALICE>") &&
      f.posts.at(-1)!.text.includes("send assignment invitation (cannot_dm_user)"),
  );
  f.client.chat.postMessage = post;
  await f.command("UCREATOR", `${f.task().number} assign <@UALICE>`);
  assert(
    f.posts.filter((message) => message.channel === "DUALICE" && hasActions(message))
      .length === 1,
  );
});

Deno.test("BS7 replaying an applied close event preserves requests created afterwards", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Replay");
  const access = { userId: "UALICE", teamIds: [] };
  const context = { channelId: "DUALICE", messageTs: "40.1", userId: "UALICE" };
  await requestTaskAction(f.task(), "complete", context, f.repository, access);
  await closeTaskRequests(
    f.task(),
    { ...context, messageTs: "40.0" },
    f.repository,
    access,
  );
  assert(f.task().participation!.requests["DUALICE:40.1"].status === "pending");
  const close = { ...context, messageTs: "40.2" };
  await closeTaskRequests(f.task(), close, f.repository, access);
  await requestTaskAction(
    f.task(),
    "complete",
    { ...context, messageTs: "40.3" },
    f.repository,
    access,
  );
  await closeTaskRequests(f.task(), close, f.repository, access);
  assert(f.task().participation!.requests["DUALICE:40.1"].status === "cancelled");
  assert(f.task().participation!.requests["DUALICE:40.3"].status === "pending");
});

Deno.test("BS7 deleting an unassigned task in its thread updates its card without a second message", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Unassigned");
  const creation = f.posts.at(-1)!;
  const count = f.posts.length;
  await f.command("UCREATOR", "delete", creation.ts);
  assert(f.task().deleted && f.posts.length === count);
  const deleted = f.updates.findLast((post) => post.ts === creation.ts)!;
  assert(
    deleted.text.includes("*Unassigned*") &&
      deleted.text.includes("Deleted by <@UCREATOR>"),
  );
  assert(!hasActions(deleted));
});

Deno.test("BS7 reset still clears invitation controls when approval-message cleanup fails", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Best effort assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const invitation = f.posts.find((post) =>
    post.channel === "DUALICE" && hasActions(post)
  )!;
  f.client.chat.delete = () => Promise.resolve({ ok: false });
  let failed = false;
  try {
    await prepareTaskReset(
      f.task().id,
      "UCREATOR",
      f.repository,
      f.client,
      f.dependencies.store,
      { executionId: "FXRESET", loadAccess: f.dependencies.loadAccess },
      f.displays,
    );
  } catch {
    failed = true;
  }
  assert(failed && f.task().deleted);
  const updated = f.updates.findLast((post) => post.ts === invitation.ts)!;
  assert(updated.text.includes("Deleted") && !hasActions(updated));
  assert(
    Object.values(f.task().participation!.requests).every((request) =>
      request.status === "cancelled"
    ),
  );
});

Deno.test("BS7 connection failures during deletion give a useful response without exposing exception contents", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Connection");
  const put = f.client.apps.datastore.put;
  f.client.apps.datastore.put = (args) =>
    args.datastore === "tasks" && args.item.deleted
      ? Promise.reject(new Error("private transport details"))
      : put(args);
  await f.command("UCREATOR", `${f.task().number} delete`);
  assert(!f.task().deleted);
  assert(f.posts.at(-1)!.text.includes("connection to Slack failed"));
  assert(!f.posts.at(-1)!.text.includes("private transport details"));
});
