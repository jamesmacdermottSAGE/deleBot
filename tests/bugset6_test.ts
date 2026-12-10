import { resetTaskDatabase } from "../delebot/tasks/reset.ts";
import { prepareTaskReset } from "../delebot/slack/events.ts";
import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import { parseDueDate, parseTaskCommand } from "../delebot/tasks/commands.ts";
import { formatTask } from "../delebot/slack/messages.ts";
import { SlackDmContexts } from "../delebot/slack/dm_context.ts";
import {
  ASSIGNMENT_ACCEPT,
  ASSIGNMENT_DELEGATE,
  ASSIGNMENT_REJECT,
  assignmentBlocks,
} from "../delebot/slack/notifications.ts";
import {
  REQUEST_APPROVE,
  REQUEST_REJECT,
} from "../delebot/slack/participation_messages.ts";
import {
  assignmentBlockActionHandler,
  assignmentViewClosedHandler,
  handleAssignmentAction,
  runQueuedDelegation,
} from "../delebot/slack/actions.ts";

Deno.test("BS6 relative due dates use London calendar days and preserve custom text", () => {
  const beforeMidnight = new Date("2026-03-28T23:30:00Z");
  assert(parseDueDate("tomorrow", beforeMidnight) === "2026-03-29");
  assert(parseDueDate("3 days", beforeMidnight) === "2026-03-31");
  assert(parseDueDate("in 1 day", new Date("2026-12-31T23:00:00Z")) === "2027-01-01");
  assert(parseDueDate("today", new Date("2026-06-30T23:30:00Z")) === "2026-07-01");
  assert(parseDueDate("Monday", beforeMidnight) === "2026-03-30");
  assert(parseDueDate("soonish", beforeMidnight) === undefined);
  const custom = parseTaskCommand("due soonish");
  assert(custom.kind === "update" && custom.patch.dueDate === "soonish");
});

Deno.test("BS6 capitalised keywords form names and clear aliases space", async () => {
  for (const name of ["Assign", "Due Soon", "Priority Review", "Edit", "Complete"]) {
    const parsed = parseTaskCommand(`task ${name} assign <@UALICE>`);
    assert(
      parsed.kind === "create" && parsed.name === name &&
        parsed.patch.assignees?.join() === "UALICE",
      JSON.stringify(parsed),
    );
  }
  const f = slackFixture(true);
  await f.command("UCREATOR", "clear");
  const clear = f.posts.at(-1)!;
  await f.command("UCREATOR", "space");
  assert(clear.text === f.posts.at(-1)!.text && !clear.thread_ts);
  assert(clear.text.replace(/[⠀\s]/g, "") === "");
});

Deno.test("BS6 rejected assignees receive no new deletion or amendment notifications", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Returned assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_REJECT)).ok);
  const count = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} desc Revised`);
  await f.command("UCREATOR", `${f.task().number} delete`);
  assert(
    !f.posts.slice(count).some((post) => post.channel === "DUALICE"),
    JSON.stringify(f.posts.slice(count)),
  );
});

Deno.test("BS6 assign me preserves accepted owners and edit assign replaces them", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Shared assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const count = f.posts.filter((post) =>
    post.channel === "DUALICE" &&
    !!post.blocks?.some((block) => block.type === "actions")
  ).length;
  await f.command("UCREATOR", `${f.task().number} assign me`);
  assert(
    f.task().assignees.slice().sort().join() === "UALICE,UCREATOR",
    JSON.stringify(f.task()),
  );
  assert(f.task().assignmentResponses?.UALICE.status === "accepted");
  assert(f.task().assignmentResponses?.UCREATOR.status === "accepted");
  assert(
    f.posts.filter((post) =>
      post.channel === "DUALICE" &&
      !!post.blocks?.some((block) => block.type === "actions")
    ).length === count,
  );
  await f.command("UCREATOR", `${f.task().number} edit assign <@UBOB>`);
  assert(f.task().assignees.join() === "UBOB");
  assert(f.task().assignmentResponses?.UBOB.status === "pending");
});

Deno.test("BS6 added invitations can be accepted alongside an existing owner", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Shared later assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} assign <@UBOB>`);
  assert((await f.assignment("UBOB", ASSIGNMENT_ACCEPT)).ok);
  assert(f.task().assignees.slice().sort().join() === "UALICE,UBOB");
  assert(
    f.updates.some((post) =>
      post.channel === "DUBOB" && post.text.includes("Accepted") &&
      !post.text.includes("Accepted by <@UALICE>")
    ),
  );
  await f.command("UBOB", `${f.task().number} p 1`);
  assert(f.task().priority === 1);
  assert(formatTask(f.task()).includes("<@UALICE> ✅ Accepted"));
  assert(formatTask(f.task()).includes("<@UBOB> ✅ Accepted"));
});

Deno.test("BS6 own confirmations omit editor attribution and new Access gets a personal notice", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Permissions assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const count = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} access <@UALICE>`);
  const posts = f.posts.slice(count);
  assert(
    posts.some((post) =>
      post.channel === "DUALICE" &&
      post.text.includes("You have been granted Access to *Permissions*")
    ),
    JSON.stringify(posts),
  );
  assert(
    posts.some((post) =>
      post.channel === "DUCREATOR" && !post.text.includes("Amended by")
    ),
  );
  await f.command("UALICE", `${f.task().number} p 1`);
  const creation = f.posts.find((post) => post.text.includes("Created task #"))!;
  assert(
    f.updates.findLast((post) =>
      post.channel === creation.channel && post.ts === creation.ts
    )?.text.includes("*Priority:* 1"),
  );
  assert(
    !f.updates.findLast((post) =>
      post.channel === creation.channel && post.ts === creation.ts
    )?.text.includes("Pending"),
  );
});

Deno.test("BS6 block stays visible, requests requires approval, and restrictions can be removed", async () => {
  const f = slackFixture(true);
  await f.command(
    "UCREATOR",
    "task Restrictions assign <@UALICE> p 2 link https://example.com",
  );
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const n = f.task().number;
  await f.command("UCREATOR", `${n} block p`);
  assert(formatTask(f.task()).includes("*Priority:* 2"));
  await f.command("UALICE", `${n} p 1`);
  assert(f.task().priority === 2);
  await f.command("UCREATOR", `${n} requests link p`);
  assert(f.task().requestFields?.join() === "links,priority");
  assert(!f.task().blockedFields?.includes("priority"));
  await f.command("UALICE", `${n} edit link https://new.example p 1`);
  assert(f.task().priority === 2 && f.task().links.join() === "https://example.com");
  const field = Object.values(f.task().participation!.fieldRequests!)[0];
  assert(field.status === "pending" && !!field.patch);
  assert(
    f.posts.some((post) =>
      post.channel === "DUCREATOR" && post.text.includes("Proposed changes") &&
      !!post.blocks?.some((block) => block.type === "actions")
    ),
  );
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().priority === 1 && f.task().links.join() === "https://new.example");
  await f.command("UCREATOR", `${n} remove requests link p`);
  assert(f.task().requestFields?.length === 0);
  await f.command("UALICE", `${n} p 3`);
  assert(f.task().priority === 3);
  await f.command("UCREATOR", `${n} block due`);
  await f.command("UCREATOR", `${n} unblock due`);
  assert(f.task().blockedFields?.length === 0);
});

Deno.test("BS6 rejecting a deletion request survives optional context failures", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Keep assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} delete`);
  f.setFailContext();
  const result = await f.participation("UCREATOR", REQUEST_REJECT);
  assert(result.ok, JSON.stringify(result));
  assert(!f.task().deleted);
  assert(Object.values(f.task().participation!.requests)[0].status === "rejected");
});

Deno.test("BS6 deletion closes all previously delivered assignment and approval controls", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Close assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} delete`);
  const controls = f.posts.filter((post) =>
    post.blocks?.some((block) => block.type === "actions")
  );
  await f.command("UCREATOR", `${f.task().number} delete`);
  for (const message of controls) {
    assert(
      f.removed.has(`${message.channel}:${message.ts}`) ||
        f.updates.findLast((post) =>
          post.channel === message.channel && post.ts === message.ts
        )?.blocks?.every((block) => block.type !== "actions"),
      JSON.stringify(message),
    );
  }
  await f.assignment("UALICE", ASSIGNMENT_ACCEPT);
  assert(f.task().deleted);
});

Deno.test("BS6 fast responses on separate tasks are saved without cross-task interference", async () => {
  const f = slackFixture(true);
  await Promise.all([
    f.command("UCREATOR", "task Fast one assign <@UALICE>"),
    f.command("UCREATOR", "task Fast two assign <@UALICE>"),
  ]);
  const tasks = [...f.repository.rows.values()];
  const results = await Promise.all([
    f.assignment("UALICE", ASSIGNMENT_ACCEPT, tasks[0].id),
    f.assignment("UALICE", ASSIGNMENT_REJECT, tasks[1].id),
  ]);
  assert(results.every((result) => result.ok), JSON.stringify(results));
  assert(
    f.repository.rows.get(tasks[0].id)?.assignmentResponses?.UALICE.status === "accepted",
  );
  assert(
    f.repository.rows.get(tasks[1].id)?.assignmentResponses?.UALICE.status === "rejected",
  );
});

Deno.test("BS6 same-name creation and rename show the existing task without changing it", async () => {
  const f = slackFixture(true);
  await Promise.all([
    f.command("UCREATOR", "task Same"),
    f.command("UCREATOR", "task Same p 1"),
  ]);
  assert(f.repository.rows.size === 1);
  assert(f.posts.some((post) => post.text.includes("already exists")));
  await f.command("UCREATOR", "task Other");
  const other = [...f.repository.rows.values()].find((task) => task.name === "Other")!;
  await f.command("UCREATOR", `${other.number} edit name Same`);
  assert(f.repository.rows.get(other.id)?.name === "Other");
  assert(
    f.posts.at(-1)!.text.includes("already exists") &&
      f.posts.at(-1)!.text.includes("Same"),
  );
});

Deno.test("BS6 repeated context saves coalesce and quota failures do not flood Slack", async () => {
  let calls = 0, fail = false;
  const client = {
    apps: {
      datastore: {
        get: () => Promise.resolve({ ok: true }),
        put: () => {
          calls++;
          return Promise.resolve(
            fail ? { ok: false, error: "team_quota_exceeded" } : { ok: true },
          );
        },
      },
    },
  };
  const a = new SlackDmContexts(client), b = new SlackDmContexts(client);
  await Promise.all([
    a.save("DU", "1.1", "UU", ["D:1.1"]),
    b.save("DU", "1.1", "UU", ["D:1.1"]),
  ]);
  assert(calls === 1);
  fail = true;
  await a.save("DU", "1.2", "UU", ["D:1.1"]).catch(() => undefined);
  await b.save("DU", "1.3", "UU", ["D:1.1"]).catch(() => undefined);
  assert(Number(calls) === 2);
});

Deno.test("BS6 deleted historical task cards collapse consecutive copies in place", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task One assign <@UALICE> p 1");
  await f.command("UCREATOR", "task Two assign <@UALICE> p 2");
  const [one, two] = [...f.repository.rows.values()];
  for (const task of [one, two, one, one, one, two, one, one, one, one]) {
    await f.command("UALICE", `ls p${task.priority}`);
  }
  const before = f.posts.length;
  await f.command("UCREATOR", `${one.number} delete`);
  assert(
    !f.posts.slice(before).some((post) =>
      post.channel === "DUALICE" && post.text.includes("Deleted")
    ),
  );
  const cards = f.posts.filter((post) =>
    post.channel === "DUALICE" && post.text.includes(`Task #${one.number}:`)
  );
  assert(
    cards.filter((post) => !f.removed.has(`${post.channel}:${post.ts}`)).length === 3,
    JSON.stringify(cards),
  );
});

Deno.test("BS6 Delegate opens synchronously, Cancel restores fresh controls, and stale Reject is ignored", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Dialog assign <@UALICE>");
  f.table("delegation_dispatch").set("worker", {
    id: "worker",
    url: "https://hooks.slack.com/triggers/TTEST/FTEST/TOKEN",
  });
  const record = [...f.table("assignment_notifications").values()][0];
  const batch = f.dependencies.store.fromRecord(record, record.id as string);
  const invitation = batch.invitations!.UALICE;
  const value = JSON.stringify({
    batchId: batch.id,
    recipientId: "UALICE",
    invitationId: invitation.id,
  });
  let modal: { private_metadata?: string } | undefined;
  const client = {
    ...f.client,
    views: {
      open: (args: { view: unknown }) => {
        modal = args.view as { private_metadata?: string };
        return Promise.resolve({ ok: true, view: { id: "VMODAL" } });
      },
    },
  };
  const message = {
    text: "Dialog",
    blocks: assignmentBlocks("Dialog", batch, invitation),
  };
  let dispatched = false;
  await assignmentBlockActionHandler({
    client,
    action: { action_id: ASSIGNMENT_DELEGATE, value, action_ts: "30.1" },
    body: {
      user: { id: "UALICE" },
      container: { channel_id: invitation.channelId, message_ts: invitation.messageTs },
      function_data: { execution_id: "FXTEST" },
      interactivity: { interactivity_pointer: "POINTER" },
      message,
    },
  } as never, () => {
    dispatched = true;
    return Promise.resolve();
  });
  assert(
    modal && !dispatched,
    "Opening Delegate must use the original interactivity pointer, without queueing.",
  );
  assert(
    f.updates.some((post) =>
      post.ts === invitation.messageTs && post.text === "Dialog" &&
      !post.blocks?.some((block) => block.type === "actions")
    ),
  );
  const staleVersion =
    (message.blocks.find((block) => block.type === "actions") as { block_id: string })
      .block_id;
  await assignmentViewClosedHandler(
    {
      client,
      body: { user: { id: "UALICE" }, function_data: { execution_id: "FXTEST" } },
      view: { id: "VMODAL", private_metadata: modal.private_metadata },
    } as never,
  );
  const stale = await handleAssignmentAction({
    actionId: ASSIGNMENT_REJECT,
    value,
    userId: "UALICE",
    channelId: invitation.channelId!,
    messageTs: invitation.messageTs!,
    executionId: "FXTEST",
    actionTs: "30.2",
    messageVersion: staleVersion,
  }, { ...f.dependencies, client });
  assert(stale.ok && f.task().assignmentResponses?.UALICE.status === "pending");
  const restored = f.updates.findLast((post) => post.ts === invitation.messageTs)!;
  const restoredVersion =
    (restored.blocks!.find((block) => block.type === "actions") as { block_id: string })
      .block_id;
  assert(restoredVersion !== staleVersion);
  const reopened = await handleAssignmentAction({
    actionId: ASSIGNMENT_DELEGATE,
    value,
    userId: "UALICE",
    channelId: invitation.channelId!,
    messageTs: invitation.messageTs!,
    executionId: "FXTEST",
    interactivityPointer: "SECOND",
    messageVersion: restoredVersion,
  }, {
    ...f.dependencies,
    client,
    delegationEndpoint: () =>
      Promise.resolve("https://hooks.slack.com/triggers/TTEST/FTEST/TOKEN"),
  });
  assert(reopened.ok);
  const submission = {
    userId: "UALICE",
    executionId: "FXTEST",
    viewId: "VMODAL",
    privateMetadata: modal.private_metadata!,
    selectedUsers: ["UBOB"],
  };
  const delegated = await runQueuedDelegation(submission, {
    ...f.dependencies,
    client,
    deliveryExecutionId: "FXWORKER",
  });
  assert(delegated.ok && f.task().assignees.join() === "UBOB", JSON.stringify(delegated));
});

Deno.test("BS6 assignment and approval handlers finish all storage and message calls before completing", async () => {
  for (const approval of [false, true]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Token lifetime assign <@UALICE>");
    if (approval) {
      await f.command("UALICE", `${f.task().number} accept`);
      await f.command("UALICE", `${f.task().number} delete`);
    }
    let revoked = false, callsAfterCompletion = 0;
    const put = f.client.apps.datastore.put, update = f.client.chat.update;
    f.client.apps.datastore.put = (args) => {
      if (revoked) {
        callsAfterCompletion++;
        return Promise.resolve({ ok: false });
      }
      return put(args);
    };
    f.client.chat.update = (args) => {
      if (revoked) {
        callsAfterCompletion++;
        return Promise.resolve({ ok: false });
      }
      return update(args);
    };
    f.client.functions.completeSuccess = () => {
      revoked = true;
      return Promise.resolve({ ok: true });
    };
    const result = approval
      ? await f.participation("UCREATOR", REQUEST_REJECT)
      : await f.assignment("UALICE", ASSIGNMENT_ACCEPT);
    assert(
      result.ok && revoked && callsAfterCompletion === 0,
      JSON.stringify({ approval, result, callsAfterCompletion }),
    );
  }
});

Deno.test("BS6 a creation card posted after acceptance is refreshed to the saved state", async () => {
  const f = slackFixture(true);
  let confirm!: () => void, release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const postMessage = f.client.chat.postMessage;
  f.client.chat.postMessage = async (args) => {
    if (args.text.startsWith("Created task #")) {
      confirm();
      await gate;
    }
    return await postMessage(args);
  };
  const creating = f.command("UCREATOR", "task Racing card assign <@UALICE>");
  await waiting;
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  release();
  await creating;
  const creation = f.posts.find((post) => post.text.startsWith("Created task #"))!;
  const updated = f.updates.findLast((post) =>
    post.channel === creation.channel && post.ts === creation.ts
  );
  assert(
    updated && updated.text.includes("<@UALICE> ✅ Accepted") &&
      !updated.text.includes("Pending"),
  );
});

Deno.test("BS6 field proposals retain requester self references and notify new assignees", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Requested assignment assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UCREATOR", `${f.task().number} requests assign`);
  await f.command("UBOB", `${f.task().number} assign me`);
  const confirmation = f.posts.at(-1)!;
  assert(f.task().assignees.join() === "UALICE");
  const result = await f.participation("UCREATOR", REQUEST_APPROVE);
  assert(
    result.ok && f.task().assignees.join() === "UALICE,UBOB",
    JSON.stringify(result),
  );
  assert(
    f.posts.some((post) =>
      post.channel === "DUBOB" && post.blocks?.some((block) => block.type === "actions")
    ),
  );
  assert(
    f.updates.some((post) =>
      post.ts === confirmation.ts && post.text.includes("✅ Changes approved")
    ),
  );
});

Deno.test("BS6 field proposal rejection leaves values unchanged and updates requester confirmation", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Requested Priority p 2");
  await f.command("UCREATOR", `${f.task().number} requests p`);
  await f.command("UALICE", `${f.task().number} p 1`);
  const confirmation = f.posts.at(-1)!;
  assert((await f.participation("UCREATOR", REQUEST_REJECT)).ok);
  assert(f.task().priority === 2);
  assert(
    f.updates.some((post) =>
      post.ts === confirmation.ts && post.text.includes("❌ Changes rejected")
    ),
  );
});

Deno.test("BS6 failed proposal approval saves neither partial values nor resolved status", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Atomic desc Original");
  await f.command("UCREATOR", `${f.task().number} requests desc`);
  await f.command("UALICE", `${f.task().number} desc Proposed`);
  const save = f.repository.save;
  f.repository.save = (task) =>
    task.description.includes("Proposed")
      ? Promise.reject(new Error("save failed"))
      : save(task);
  assert(!(await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().description === "Original");
  assert(Object.values(f.task().participation!.fieldRequests!)[0].status === "pending");
  f.repository.save = save;
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().description === "Original\n\nProposed");
});

Deno.test("BS6 a direct thread edit avoids scanning unrelated tasks for team membership", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Direct");
  const creation = f.posts.at(-1)!;
  let scans = 0;
  f.repository.referencedTeamIds = () => {
    scans++;
    return Promise.reject(new Error("unrelated scan"));
  };
  await f.command("UCREATOR", "p 1", creation.ts);
  assert(f.task().priority === 1 && scans === 0);
});

Deno.test("BS6 delete all reconciles assignment and collaboration controls before clearing records", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Reset owner assign me");
  const owner = f.task();
  await f.command("UCREATOR", `${owner.number} collab <@UBOB>`);
  await f.command("UCREATOR", "task Reset pending assign <@UALICE>");
  const controls = f.posts.filter((post) =>
    post.blocks?.some((block) => block.type === "actions")
  );
  const count = f.posts.length;
  await resetTaskDatabase(
    f.client,
    (id) =>
      prepareTaskReset(id, "UCREATOR", f.repository, f.client, f.dependencies.store, {
        loadAccess: f.dependencies.loadAccess,
        rememberTask: f.dependencies.rememberTask,
      }, f.displays),
  );
  for (const message of controls) {
    assert(
      f.removed.has(`${message.channel}:${message.ts}`) ||
        !f.updates.findLast((post) =>
          post.channel === message.channel && post.ts === message.ts
        )?.blocks?.some((block) => block.type === "actions"),
    );
  }
  assert(f.table("tasks").size === 0 && f.table("assignment_notifications").size === 0);
  assert(!f.posts.slice(count).some((post) => post.channel === "DUCREATOR"));
});
