import { deletedTask } from "../delebot/tasks/lifecycle.ts";
import { slackFixture } from "./slack_fixture.ts";
import { assert, teamDirectory } from "./task_fixtures.ts";
import {
  ASSIGNMENT_ACCEPT,
  ASSIGNMENT_RETURN_DELETE,
} from "../delebot/slack/notifications.ts";
import { handleAssignmentAction } from "../delebot/slack/actions.ts";
import { handleMessage } from "../delebot/slack/events.ts";
import {
  handleParticipationAction,
  REQUEST_APPROVE,
  REQUEST_REJECT,
  REQUEST_REJECT_REASON,
} from "../delebot/slack/participation_messages.ts";
import { parseTaskCommand } from "../delebot/tasks/commands.ts";
import { TASK_FIELDS } from "../delebot/tasks/models.ts";
import { canManageTask } from "../delebot/tasks/access.ts";
import { SlackTaskRepository } from "../delebot/tasks/repository.ts";
import { formatTask } from "../delebot/slack/messages.ts";
import {
  type RecipientClient,
  validateHumanRecipients,
} from "../delebot/slack/recipients.ts";
import {
  type MaintenanceDependencies,
  type MaintenanceJob,
  type MaintenanceSubmission,
  type MessageMaintenance,
  runMaintenance,
  startMaintenance,
} from "../delebot/slack/maintenance.ts";
import manifest from "../manifest.ts";

async function tombstone(f: ReturnType<typeof backgroundFixture>) {
  const task = deletedTask(f.task(), f.context.userId);
  await f.repository.save(task);
  return task;
}
function backgroundFixture() {
  const f = slackFixture(true);
  const queue: Array<{ payload: MaintenanceSubmission; channel: string; user: string }> =
    [];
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
    channelId: "DUCREATOR",
    messageTs: "200.000001",
    threadTs: "200.000001",
    userId: "UCREATOR",
  };
  const maintenance: MessageMaintenance = {
    delete: (task, ctx, messageTs) =>
      startMaintenance("delete", ctx, deps, task, messageTs),
  };
  async function next() {
    const item = queue.shift();
    assert(item, "Expected a cleanup continuation");
    await runMaintenance(item.payload, item.user, item.channel, deps);
    return item;
  }
  async function drain() {
    let steps = 0;
    while (queue.length) {
      assert(++steps < 3000, "Cleanup did not converge");
      await next();
    }
  }
  const job = (id = `delete:${f.task().id}`): MaintenanceJob =>
    JSON.parse(String(f.table("task_maintenance").get(id)!.state));
  return { ...f, queue, deps, context, maintenance, next, drain, job };
}

Deno.test("BS8 creators are owners and do not need redundant explicit Access", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Ownership");
  assert(f.task().owners?.join() === "UCREATOR" && f.task().editPerms?.length === 0);
  assert(formatTask(f.task()).includes("*Owners:* <@UCREATOR>"));
  assert(formatTask(f.task()).includes("*Access:* \n"));
  await f.command("UCREATOR", `${f.task().number} access me`);
  assert(
    f.task().editPerms?.length === 0 &&
      f.posts.at(-1)!.text.includes("already a task owner"),
  );
  await f.command("UCREATOR", `${f.task().number} complete`);
  assert(f.task().completed);
  await f.command("UCREATOR", `${f.task().number} delete`);
  assert(f.task().deleted);
});

Deno.test("BS8 additional Access permits editing without granting task ownership", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Managers access <@UALICE>");
  assert(
    f.task().owners?.join() === "UCREATOR" && f.task().editPerms?.join() === "UALICE",
  );
  await f.command("UALICE", `${f.task().number} p 1`);
  assert(f.task().priority === 1);
  await f.command("UALICE", `${f.task().number} owner me`);
  assert(
    f.task().owners?.join() === "UCREATOR" &&
      f.posts.at(-1)!.text.includes("Changes requested"),
  );
  await f.command("UALICE", `${f.task().number} complete`);
  assert(f.task().completed);
});

Deno.test("BS8 owners can add and transfer ownership while a task retains an owner", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Transfer");
  await f.command("UCREATOR", `${f.task().number} owner <@UALICE>`);
  assert(f.task().owners?.join() === "UCREATOR,UALICE");
  await f.command("UALICE", `${f.task().number} edit owner me`);
  assert(f.task().owners?.join() === "UALICE");
  assert(!canManageTask(f.task(), { userId: "UCREATOR", teamIds: [] }));
  await f.command("UCREATOR", `${f.task().number} p 1`);
  assert(f.task().priority === null);
  assert(parseTaskCommand("edit owner all").kind === "error");
  assert(parseTaskCommand("delete owner").kind === "error");
});

Deno.test("BS8 legacy records gain a creator owner without bypassing viewing restrictions", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Legacy");
  const row = f.table("tasks").get(f.task().id)!;
  delete row.owners;
  const restored = await new SlackTaskRepository(f.client).findById(f.task().id);
  assert(restored?.owners?.join() === "UCREATOR");
  await f.command("UCREATOR", `${f.task().number} edit viewPerms <@UALICE>`);
  assert(!canManageTask(f.task(), { userId: "UCREATOR", teamIds: [] }));
});

Deno.test("BS8 replacement tells the former assignee they are unassigned and ends amendment DMs", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Replacement assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const before = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} edit assign <@UBOB>`);
  const alice = f.posts.slice(before).filter((post) => post.channel === "DUALICE");
  assert(
    alice.length === 1 && alice[0].text.includes("You have been unassigned"),
    JSON.stringify(alice),
  );
  const after = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} desc Changed`);
  assert(!f.posts.slice(after).some((post) => post.channel === "DUALICE"));
});

Deno.test("BS8 a new accepted assignee is introduced to existing assignees", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Shared assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} assign <@UBOB>`);
  assert((await f.assignment("UBOB", ASSIGNMENT_ACCEPT)).ok);
  assert(
    f.updates.some((post) =>
      post.channel === "DUALICE" && post.text.includes("<@UBOB>") &&
      post.text.includes("is also an assignee")
    ),
  );
});

Deno.test("BS8 Access-only users and collaborators do not get ordinary amendment DMs", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Audience assign <@UALICE> access <@UBOB>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UALICE", `${f.task().number} collab <@UCAROL>`);
  await f.command("UCAROL", `${f.task().number} collab accept`);
  const before = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} p 1`);
  assert(f.posts.slice(before).some((post) => post.channel === "DUALICE"));
  assert(
    !f.posts.slice(before).some((post) => ["DUBOB", "DUCAROL"].includes(post.channel)),
  );
});

Deno.test("BS8 field proposals produce one requester confirmation and allow rejection reasons", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Proposal assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} requests due`);
  const before = f.posts.length;
  await f.command("UALICE", `${f.task().number} due 3 days`);
  const confirmations = f.posts.slice(before).filter((post) =>
    post.channel === "DUALICE"
  );
  assert(
    confirmations.length === 1 && confirmations[0].text.includes("Changes requested"),
  );
  assert(
    !f.posts.slice(before).some((post) =>
      post.text.includes("Field change requested; awaiting")
    ),
  );
  const request = f.posts.slice(before).find((post) => post.channel === "DUCREATOR")!;
  assert(JSON.stringify(request.blocks).includes(REQUEST_REJECT_REASON));
  assert(
    (await f.participation("UCREATOR", REQUEST_REJECT, "Wait for the release plan")).ok,
  );
  assert(!f.task().dueDate);
  assert(
    f.updates.findLast((post) => post.ts === confirmations[0].ts)?.text.includes(
      "Wait for the release plan",
    ),
  );
});

Deno.test("BS8 all-field restriction commands include every field and remain removable", async () => {
  for (const verb of ["block", "unblock", "requests", "remove requests"]) {
    const command = parseTaskCommand(`${verb.toUpperCase()} ALL`);
    assert(command.kind === "update");
    const values = Object.values(command.patch)[0];
    assert(
      Array.isArray(values) &&
        values.length === TASK_FIELDS.length - (verb === "remove requests" ? 1 : 0),
    );
  }
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Restricted assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} block all`);
  await f.command("UALICE", `${f.task().number} p 1`);
  assert(f.task().priority === null);
  await f.command("UCREATOR", `${f.task().number} requests all`);
  await f.command("UALICE", `${f.task().number} p 1`);
  assert(f.task().priority === null);
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().priority === 1);
  await f.command("UCREATOR", `${f.task().number} remove requests all`);
  assert(f.task().requestFields?.join() === "owners");
});

Deno.test("BS8 recipients must be active human workspace members, excluding Slack system accounts", async () => {
  const profiles: Record<
    string,
    NonNullable<
      Awaited<ReturnType<NonNullable<RecipientClient["users"]>["info"]>>["user"]
    >
  > = {
    UHUMAN: { team_id: "TLOCAL" },
    UENTERPRISE: { team_id: "TOTHER", enterprise_user: { teams: ["TLOCAL"] } },
    UFOREIGN: { team_id: "TOTHER" },
    USTRANGER: { team_id: "TLOCAL", is_stranger: true },
    UEXTERNAL: { team_id: "TLOCAL", is_external: true },
    UPROFILE: { team_id: "TLOCAL", is_profile_only_user: true },
    UDELETED: { team_id: "TLOCAL", deleted: true },
    UBOT: { team_id: "TLOCAL", is_bot: true },
  };
  const client: RecipientClient = {
    users: { info: ({ user }) => Promise.resolve({ ok: true, user: profiles[user] }) },
  };
  await validateHumanRecipients(client, ["UHUMAN", "UENTERPRISE"], "TLOCAL");
  for (
    const user of [
      "USLACK",
      "USLACKBOT",
      "USLACKSECURITY",
      "UFOREIGN",
      "USTRANGER",
      "UEXTERNAL",
      "UPROFILE",
      "UDELETED",
      "UBOT",
      "UMISSING",
    ]
  ) {
    let rejected = false;
    try {
      await validateHumanRecipients(client, [user], "TLOCAL");
    } catch {
      rejected = true;
    }
    assert(rejected, user);
  }
});

Deno.test("BS8 deletion cleanup runs in bounded continuations and closes every recorded invitation", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Background assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const controls = f.posts.filter((post) =>
    post.blocks?.some((block) => block.type === "actions")
  );
  const result = await handleMessage(
    {
      channel_id: "DUCREATOR",
      channel_type: "dm",
      user_id: "UCREATOR",
      message_ts: f.context.messageTs,
      thread_ts: f.task().threadTs,
      text: "delete",
    },
    f.client,
    f.repository,
    teamDirectory,
    {
      client: f.client,
      store: f.dependencies.store,
      context: { executionId: "FXDELETE", loadAccess: f.dependencies.loadAccess },
    },
    f.contexts,
    f.displays,
    f.maintenance,
  );
  assert("outputs" in result && f.task().deleted && f.queue.length === 1);
  assert(f.job(`delete:${f.task().id}`).phase !== "done");
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  assert(controls.every((post) => f.removed.has(`${post.channel}:${post.ts}`)));
  assert(f.table("tasks").has(f.task().id), "Regular deletion must retain its tombstone");
  const progress = f.posts.find((post) =>
    post.ts === ("outputs" in result ? result.outputs.reply_ts : "")
  )!;
  assert(
    f.updates.findLast((post) => post.ts === progress.ts)?.text.includes("Deleted by"),
  );
  assert(!f.removed.has(`${progress.channel}:${progress.ts}`));
});

Deno.test("BS8 revoked workflow connections stop immediately and a fresh invocation resumes deletion", async () => {
  const f = backgroundFixture();
  f.deps.maxSteps = 1;
  await f.command("UCREATOR", "task Resume");
  f.deps.repository = new SlackTaskRepository(f.client);
  await f.maintenance.delete(await tombstone(f), f.context);
  const read = f.client.apps.datastore.get;
  let revokedCalls = 0;
  f.client.apps.datastore.get = (args) => {
    if (args.datastore === "tasks") {
      revokedCalls++;
      return Promise.resolve({ ok: false, error: "token_revoked", item: {} });
    }
    return read(args);
  };
  const updates = f.updates.length;
  await f.next();
  assert(revokedCalls === 1 && f.queue.length === 0 && f.updates.length === updates);
  f.client.apps.datastore.get = read;
  await f.maintenance.delete(await tombstone(f), f.context);
  await f.drain();
  assert(f.job().phase === "done" && f.table("tasks").size === 1 && f.task().deleted);
});

Deno.test("BS8 quota failures pause instead of cascading and preserve the cleanup checkpoint", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Quota");
  await f.maintenance.delete(await tombstone(f), f.context);
  const query = f.client.apps.datastore.query;
  let failures = 0;
  f.client.apps.datastore.query = () => {
    failures++;
    return Promise.resolve({ ok: false, items: [], error: "team_quota_exceeded" });
  };
  await f.next();
  assert(failures === 1 && f.queue.length === 0 && f.job().phase === "copies");
  assert(f.updates.at(-1)!.text.includes("team_quota_exceeded"));
  f.client.apps.datastore.query = query;
  await f.maintenance.delete(await tombstone(f), f.context);
  await f.drain();
  assert(f.job().phase === "done");
});

Deno.test("BS8 failed Slack message removal can resume without clearing unfinished task records", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Retry assign <@UALICE>");
  await f.maintenance.delete(await tombstone(f), f.context);
  const remove = f.client.chat.delete;
  f.client.chat.delete = () => Promise.resolve({ ok: false, error: "ratelimited" });
  await f.drain();
  assert(f.job().phase !== "done" && f.table("tasks").size === 1 && f.task().deleted);
  f.client.chat.delete = remove;
  await f.maintenance.delete(await tombstone(f), f.context);
  await f.drain();
  assert(f.job().phase === "done" && f.table("tasks").size === 1 && f.task().deleted);
});

Deno.test("BS8 forged and stale cleanup continuations cannot advance jobs or duplicate notifications", async () => {
  const f = backgroundFixture();
  f.deps.maxSteps = 1;
  await f.command("UCREATOR", "task Secure assign <@UALICE>");
  await f.maintenance.delete(await tombstone(f), f.context);
  const original = f.queue[0];
  const revision = f.job().revision;
  await runMaintenance(original.payload, "UATTACKER", original.channel, f.deps);
  await runMaintenance(
    { ...original.payload, nonce: crypto.randomUUID() },
    original.user,
    original.channel,
    f.deps,
  );
  assert(f.job().revision === revision);
  await f.next();
  const advanced = f.job().revision;
  assert(advanced > revision);
  await runMaintenance(original.payload, original.user, original.channel, f.deps);
  assert(f.job().revision === advanced);
  await f.drain();
  const count = f.posts.length;
  await runMaintenance(original.payload, original.user, original.channel, f.deps);
  assert(f.posts.length === count);
});

Deno.test("BS8 cleanup handles a large task history without scanning complete channel timelines", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task History");
  for (let i = 0; i < 150; i++) {
    await f.client.apps.datastore.put({
      datastore: "task_displays",
      item: {
        id: `history:${i}`,
        task_id: f.task().id,
        channel_id: "DUCREATOR",
        message_ts: `300.${String(i).padStart(6, "0")}`,
        user_id: "UCREATOR",
        thread_ts: "300.000001",
        kind: "notice",
        part: 0,
      },
    });
  }
  const query = f.client.apps.datastore.query;
  const queries = new Map<string, number>();
  f.client.apps.datastore.query = (args) => {
    assert(
      args.expression_values?.[":channel"] === undefined,
      "Cleanup must not scan the whole DM timeline",
    );
    queries.set(args.datastore, (queries.get(args.datastore) ?? 0) + 1);
    return query(args);
  };
  await f.maintenance.delete(await tombstone(f), f.context);
  let workers = 0;
  while (f.queue.length) {
    await f.next();
    assert(++workers <= 5, "History cleanup must batch recorded messages");
  }
  assert(f.job().phase === "done" && f.removed.size >= 150);
  assert(
    (queries.get("task_displays") ?? 0) <= 6,
    "Deletion should use at most three paginated display passes",
  );
  assert(
    [...queries.values()].reduce((sum, count) => sum + count, 0) <= 9,
    "Deletion must not scan metadata once per message",
  );
});

Deno.test("BS8 cleanup datastore and existing continuation workflow are registered", () => {
  assert(manifest.datastores?.task_maintenance && manifest.workflows?.delebot_delegate);
});

Deno.test("BS8 team-restricted cleanup bounds membership checks and preserves only visible deletion cards", async () => {
  for (const allowed of [true, false]) {
    const f = backgroundFixture();
    await f.command(
      "UCREATOR",
      "task TeamVisibility assign <@UALICE> viewPerms <!subteam^SFRONTEND> <!subteam^SBACKEND>",
    );
    // The fixture's command handler has no team memberships and has already
    // hidden the creator's group-restricted copies. Add a live recipient card
    // so these checks exercise cleanup rather than that earlier refresh.
    const card = await f.client.chat.postMessage({
      channel: "DUALICE",
      text: "TeamVisibility",
      unfurl_links: false,
      unfurl_media: false,
    });
    assert(card.ts);
    await f.displays.track(
      f.task().id,
      "DUALICE",
      card.ts,
      "UALICE",
      0,
      card.ts,
      "card",
    );
    const postsBefore = f.posts.length;
    const checks: Array<{ group: string; user: string }> = [];
    f.deps.checkTeamMembership = (_task, group, user) => {
      checks.push({ group, user });
      return Promise.resolve(allowed && group === "SBACKEND");
    };
    await f.maintenance.delete(await tombstone(f), f.context);
    let workers = 0;
    while (f.queue.length) {
      await f.next();
      assert(++workers <= 2, "Team visibility must not force a worker per group");
    }
    assert(f.job().phase === "done");
    assert(
      checks.length <= 4,
      "Two recipients should need at most two group checks each",
    );
    for (const user of ["UCREATOR", "UALICE"]) {
      assert(checks.some((check) => check.user === user && check.group === "SBACKEND"));
    }
    assert(
      f.updates.some((post) => post.ts === card.ts && post.text.includes("Deleted")) ===
        allowed,
    );
    assert(
      f.removed.has(`DUALICE:${card.ts}`) === !allowed,
      "Visible recipient cards should survive; hidden cards should be removed",
    );
    assert(
      !f.posts.slice(postsBefore).some((post) =>
        post.channel === "DUALICE" && post.text.includes("Deleted")
      ),
      "An existing visible card avoids another deletion DM; hidden tasks send none",
    );
  }
});

Deno.test("BS8 repeated identical field proposals reuse the original request and confirmation", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Deduplicated assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} requests due`);
  await f.command("UALICE", `${f.task().number} due tomorrow`);
  const count = f.posts.length;
  await f.command("UALICE", `${f.task().number} due tomorrow`);
  assert(Object.values(f.task().participation!.fieldRequests!).length === 1);
  assert(f.posts.length === count);
});

Deno.test("BS8 requesting owner me refers to the requester and requires a task owner's approval", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task OwnershipProposal assign <@UALICE> access <@UBOB>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} requests owner`);
  await f.command("UALICE", `${f.task().number} owner me`);
  const request = Object.values(f.task().participation!.fieldRequests!)[0];
  assert(request.patch?.owners?.join() === "UALICE");
  const delivery = f.task().participation!.deliveryEvents[request.eventKey];
  assert(delivery.recipients.join() === "UCREATOR");
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().owners?.join() === "UCREATOR,UALICE");
});

Deno.test("BS8 deletion approvals reuse the request message and its real thread timestamp", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Approved deletion assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} delete`);
  const [eventKey, delivery] = Object.entries(f.task().participation!.deliveryEvents)[0];
  const binding = delivery.deliveries!.UCREATOR;
  const before = f.posts.length;
  const result = await handleParticipationAction({
    actionId: REQUEST_APPROVE,
    userId: "UCREATOR",
    channelId: binding.channelId!,
    messageTs: binding.messageTs!,
    executionId: binding.executionId,
    actionTs: "900.000001",
    value: JSON.stringify({
      taskId: f.task().id,
      eventKey,
      recipientId: "UCREATOR",
      bindingId: binding.id,
    }),
  }, {
    ...f.dependencies,
    notificationStore: f.dependencies.store,
    queueDeletion: f.maintenance.delete,
  });
  assert(result.ok && f.task().deleted, JSON.stringify(result));
  assert(f.posts.length === before, "The approval message must be updated in place");
  const job = f.job(`delete:${f.task().id}`);
  assert(job.progressTs === binding.messageTs && job.threadTs === binding.messageTs);
  await f.drain();
  assert(!f.removed.has(`${binding.channelId}:${binding.messageTs}`));
  const final = f.updates.findLast((post) => post.ts === binding.messageTs)!;
  assert(
    final.text.includes("Deletion request approved") &&
      !final.blocks?.some((block) => block.type === "actions"),
  );
});

Deno.test("BS8 returned-task Delete buttons use the same background cleanup as thread deletion", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Returned assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} reject`);
  const batch = [...f.table("assignment_notifications").values()].map((row) =>
    f.dependencies.store.fromRecord(row, String(row.id))
  ).findLast((entry) => entry.invitations?.UCREATOR)!;
  const invitation = batch.invitations!.UCREATOR;
  const result = await handleAssignmentAction({
    actionId: ASSIGNMENT_RETURN_DELETE,
    userId: "UCREATOR",
    channelId: invitation.channelId!,
    messageTs: invitation.messageTs!,
    executionId: invitation.executionId,
    actionTs: "900.000001",
    value: JSON.stringify({
      batchId: batch.id,
      recipientId: "UCREATOR",
      invitationId: invitation.id,
    }),
  }, {
    ...f.dependencies,
    client: { ...f.client, views: { open: () => Promise.resolve({ ok: true }) } },
    queueDeletion: f.maintenance.delete,
  });
  assert(result.ok && f.task().deleted);
  assert(f.job(`delete:${f.task().id}`).progressTs === invitation.messageTs);
  await f.drain();
  assert(f.job(`delete:${f.task().id}`).phase === "done");
  assert(!f.removed.has(`${invitation.channelId}:${invitation.messageTs}`));
  const final = f.updates.findLast((post) => post.ts === invitation.messageTs)!;
  assert(
    final.text.includes("Returned") && final.text.includes("Deleted by"),
    final.text,
  );
  assert(!final.blocks?.some((block) => block.type === "actions"));
});

Deno.test("BS8 dispatch failures leave one resumable progress message", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Dispatch");
  const dispatch = f.deps.dispatch;
  f.deps.dispatch = () => Promise.reject(new Error("cannot dispatch"));
  await f.maintenance.delete(await tombstone(f), f.context);
  const progress = f.job().progressTs;
  assert(f.updates.at(-1)!.text.includes("could not start"));
  f.deps.dispatch = dispatch;
  const count = f.posts.length;
  await f.maintenance.delete(await tombstone(f), f.context);
  assert(f.job().progressTs === progress && f.posts.length === count);
  await f.drain();
  assert(f.job().phase === "done");
});

Deno.test("BS8 filtered empty query pages and preserved notices do not hide later cleanup records", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Cursor assign <@UALICE>");
  for (let i = 0; i < 201; i++) {
    await f.client.apps.datastore.put({
      datastore: "task_displays",
      item: {
        id: `000-keep-${String(i).padStart(3, "0")}`,
        task_id: "COTHER:1.1",
        kind: "deletion-notice",
      },
    });
  }
  await f.maintenance.delete(await tombstone(f), f.context);
  await f.drain();
  assert(f.job().phase === "done" && f.table("tasks").size === 1 && f.task().deleted);
  assert(
    [...f.table("task_displays").values()].every((row) => row.kind === "deletion-notice"),
  );
});

Deno.test("BS8 background deletion never prints a private task's identity in a public channel", async () => {
  const f = backgroundFixture();
  await f.command("UCREATOR", "task Confidential viewPerms me");
  await f.client.apps.datastore.put({
    datastore: "task_displays",
    item: {
      id: "old-public-card",
      task_id: f.task().id,
      channel_id: "CTEST",
      message_ts: "2.1",
      user_id: "UCREATOR",
      kind: "card",
      part: 0,
    },
  });
  const before = f.posts.length;
  const response = await handleMessage(
    {
      channel_id: "CTEST",
      channel_type: "public",
      user_id: "UCREATOR",
      message_ts: "200.000001",
      text: `<@UBOT> ${f.task().number} delete`,
    },
    f.client,
    f.repository,
    teamDirectory,
    { client: f.client, store: f.dependencies.store },
    f.contexts,
    f.displays,
    f.maintenance,
  );
  assert("outputs" in response && f.task().deleted);
  await f.drain();
  assert(f.posts.slice(before).every((post) => post.channel !== "CTEST"));
  assert(
    !f.updates.some((post) =>
      post.channel === "CTEST" && post.text.includes("Confidential")
    ),
  );
  assert(f.removed.has("CTEST:2.1"));
});
