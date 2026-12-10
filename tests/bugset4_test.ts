import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import {
  ASSIGNMENT_ACCEPT,
  ASSIGNMENT_REJECT,
  ASSIGNMENT_RETURN_DELETE,
  assignmentBlocks,
} from "../delebot/slack/notifications.ts";
import {
  COLLAB_REJECT,
  COLLAB_REJECT_REASON,
  participationBlockActionHandler,
  REQUEST_APPROVE,
  REQUEST_REJECT,
} from "../delebot/slack/participation_messages.ts";
import { parseTaskCommand } from "../delebot/tasks/commands.ts";
import { formatTask } from "../delebot/slack/messages.ts";
import { resetTaskDatabase } from "../delebot/tasks/reset.ts";
import { queueMessageAction } from "../delebot/slack/action_feedback.ts";

Deno.test("BS4 deletion updates cards and sends one top-level DM per participant without a thread duplicate", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Remove assign <@UALICE>");
  const originals = [...f.posts];
  const count = f.posts.length;
  const result = await f.command("UCREATOR", `${f.task().number} delete`);
  assert("outputs" in result, JSON.stringify(result));
  const notices = f.posts.slice(count);
  assert(
    notices.length === 0,
    JSON.stringify(notices),
  );
  assert(
    f.updates.some((post) =>
      post.channel === "DUALICE" && post.text.includes("Deleted by <@UCREATOR>")
    ),
  );
  assert(!notices.some((post) => post.channel === "DUCREATOR"));
  assert(notices.every((post) => post.text.includes("Deleted by <@UCREATOR>")));
  for (const original of originals) {
    assert(
      f.updates.some((post) =>
        post.ts === original.ts && post.text.includes("Deleted by <@UCREATOR>")
      ),
    );
  }
});

Deno.test("BS4 amendments identify the editor and notify participants outside their threads", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Amend assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const count = f.posts.length;
  await f.command("UALICE", `${f.task().number} desc Updated details`);
  const notices = f.posts.slice(count).filter((post) => !post.thread_ts);
  assert(
    notices.length === 1 && notices[0].channel === "DUCREATOR" &&
      notices[0].text.includes("📝") &&
      notices[0].text.includes("Amended by <@UALICE>"),
    JSON.stringify(notices),
  );
  assert(f.task().description === "Updated details");
  const notice = {
    eventKey: "retry",
    text: "Amendment",
    directMessage: true,
    actorId: "UALICE",
    sourceChannel: "DUALICE",
    sourceThread: "1.1",
  };
  assert(await f.displays.refresh(f.task(), notice) === 0);
  const sent = f.posts.length;
  assert(await f.displays.refresh(f.task(), notice) === 0 && f.posts.length === sent);
});

Deno.test("BS4 accepted owner can invite collaborators without Access and completion/deletion remain requests", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Collaborate assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const task = f.task();
  task.assignmentResponses!.UALICE.status = "pending";
  await f.repository.save(task);
  await f.command("UALICE", `${task.number} collab <@UCREATOR>`);
  assert(f.task().participation?.collaborators.UCREATOR.status === "pending");
  for (const command of ["complete", "delete"]) {
    await f.command("UALICE", `${task.number} ${command}`);
  }
  assert(!f.task().deleted && !f.task().completed);
  assert(Object.values(f.task().participation!.requests).length === 2);
  assert(f.task().editPerms?.join() === "UCREATOR");
});

Deno.test("BS4 block persists field restrictions, covers replace and clear, and respects granted Access", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Blocked assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const number = f.task().number;
  await f.command("UCREATOR", `${number} block p due desc name`);
  assert(f.task().blockedFields?.join() === "priority,dueDate,description,name");
  for (
    const command of [
      "p 1",
      "edit desc replacement",
      "delete due",
      'edit name "Changed"',
      "unblock p",
    ]
  ) {
    await f.command("UALICE", `${number} ${command}`);
    assert(f.posts.at(-1)!.text.includes("You need Access"), command);
  }
  await f.command("UALICE", `${number} link https://example.com`);
  assert(f.task().links.includes("https://example.com"));
  await f.command("UCREATOR", `${number} unblock desc`);
  await f.command("UALICE", `${number} desc allowed`);
  assert(f.task().description === "allowed");
  await f.command("UCREATOR", `${number} access <@UALICE>`);
  await f.command("UALICE", `${number} p 1`);
  assert(f.task().priority === 1);
  for (const command of ["block", "block nonsense", "123 block p nonsense"]) {
    assert(parseTaskCommand(command).kind === "error");
  }
});

Deno.test("BS4 mixed responses to four tasks return each rejection independently with live creator controls", async () => {
  const f = slackFixture(true);
  for (let n = 1; n <= 4; n++) await f.command("UCREATOR", `task t${n} assign <@UALICE>`);
  const tasks = [...f.repository.rows.values()];
  for (let n = 0; n < 4; n++) {
    const result = await f.assignment(
      "UALICE",
      n === 0 || n === 3 ? ASSIGNMENT_ACCEPT : ASSIGNMENT_REJECT,
      tasks[n].id,
    );
    assert(result.ok, JSON.stringify(result));
  }
  for (const task of [tasks[1], tasks[2]]) {
    const returned = f.posts.find((post) =>
      post.channel === "DUCREATOR" && post.text.includes(`*${task.name}*`) &&
      JSON.stringify(post.blocks ?? []).includes(ASSIGNMENT_RETURN_DELETE)
    );
    assert(returned, task.name);
    await f.command("UCREATOR", "ls", returned.ts);
    assert((await f.assignment("UCREATOR", ASSIGNMENT_ACCEPT, task.id)).ok);
    assert(f.repository.rows.get(task.id)!.assignmentTree?.acceptedBy === "UCREATOR");
  }
});

Deno.test("BS4 final rejection still reaches the original creation thread after newer creator cards exist", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Branches assign <@UALICE> <@UBOB>");
  const original = f.task().threadTs;
  assert((await f.assignment("UALICE", ASSIGNMENT_REJECT)).ok);
  await f.command("UCREATOR", "ls");
  const count = f.posts.length;
  assert((await f.assignment("UBOB", ASSIGNMENT_REJECT)).ok);
  const relevant = f.posts.slice(count);
  const rejectionIndex = relevant.findIndex((post) =>
    post.thread_ts === original && post.text.includes("<@UBOB>") &&
    post.text.includes("rejected")
  );
  const returnIndex = relevant.findIndex((post) =>
    JSON.stringify(post.blocks ?? []).includes(ASSIGNMENT_RETURN_DELETE)
  );
  assert(
    rejectionIndex >= 0 && returnIndex > rejectionIndex,
    "The rejection must precede the returned-task decision",
  );
  assert(
    f.posts.slice(count).some((post) =>
      post.channel === "DUCREATOR" && post.thread_ts === original &&
      post.text.includes("<@UBOB>") && post.text.includes("rejected")
    ),
  );
  assert(
    f.updates.some((post) =>
      post.channel === "DUBOB" && post.text.includes("You rejected this task")
    ),
  );
});

Deno.test("BS4 collaboration and approval rejections leave personal DM confirmations", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Decisions assign me");
  await f.command("UCREATOR", `${f.task().number} collab <@UALICE>`);
  assert((await f.participation("UALICE", COLLAB_REJECT)).ok);
  assert(
    f.updates.some((post) =>
      post.channel === "DUALICE" && post.text.includes("rejected by you")
    ),
  );
  await f.command("UALICE", `${f.task().number} delete`);
  assert((await f.participation("UCREATOR", REQUEST_REJECT)).ok);
  assert(
    f.updates.some((post) =>
      post.channel === "DUCREATOR" && post.text.includes("You rejected this request")
    ),
  );
});

Deno.test("BS4 queued responses hide buttons before handoff and coalesce repeated clicks", async () => {
  const updates: Array<{ text: string; blocks: unknown[] }> = [];
  let sends = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => release = resolve);
  const client = {
    chat: {
      update: (args: { text: string; blocks: unknown[] }) => {
        updates.push(args);
        return Promise.resolve({ ok: true });
      },
    },
  };
  const message = {
    text: "Task",
    blocks: [{
      type: "actions" as const,
      elements: [{
        type: "button" as const,
        action_id: "accept",
        text: { type: "plain_text" as const, text: "Accept" },
      }],
    }],
  };
  const dispatch = () => {
    sends++;
    assert(!JSON.stringify(updates.at(-1)).includes('"type":"actions"'));
    return pending;
  };
  const first = queueMessageAction(client, "DTEST", "901.1", message, dispatch);
  await queueMessageAction(client, "DTEST", "901.1", message, dispatch);
  release();
  await first;
  assert(sends === 1 && updates.length === 1);
  let failed = false;
  try {
    await queueMessageAction(
      client,
      "DTEST",
      "901.2",
      message,
      () => Promise.reject(new Error("handoff")),
    );
  } catch {
    failed = true;
  }
  assert(failed && JSON.stringify(updates.at(-1)).includes('"type":"actions"'));
});

Deno.test("BS4 duplicate assignment clicks mutate once and retain the saved first response", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Rapid assign <@UALICE>");
  const results = await Promise.all(
    Array.from({ length: 5 }, () => f.assignment("UALICE", ASSIGNMENT_REJECT)),
  );
  assert(results.every((result) => result.ok), JSON.stringify(results));
  assert(
    f.posts.filter((post) =>
      JSON.stringify(post.blocks ?? []).includes(ASSIGNMENT_RETURN_DELETE)
    ).length === 1,
  );
  assert(f.task().assignmentResponses?.UALICE.status === "rejected");
});

Deno.test("BS4 space is blank and tall; priority markers only appear on p1 and p2", async () => {
  const f = slackFixture();
  await f.command("UCREATOR", "space");
  const post = f.posts.at(-1)!;
  assert(
    /^[⠀\n]+$/.test(post.text) && post.text.split("\n").length >= 160 && !post.thread_ts,
  );
  await f.command("UCREATOR", 'task "Priority"');
  for (const priority of [1, 2, 3, 4, 5] as const) {
    const line = formatTask({ ...f.task(), priority }).split("\n").find((line) =>
      line.startsWith("*Priority:*")
    )!;
    assert(
      line ===
        `*Priority:* ${priority}${
          priority === 1 ? " ❗❗" : priority === 2 ? " ❗" : ""
        }`,
      line,
    );
  }
});

Deno.test("BS4 reset batches 25 records, retries only partial failures, and clears stale contexts", async () => {
  const stores = new Map(
    ["tasks", "assignment_notifications", "task_conversations", "task_displays"].map((
      name,
    ) => [name, Array.from({ length: 27 }, (_, n) => `${name}-${n}`)]),
  );
  const calls: Array<{ datastore: string; ids: string[] }> = [];
  const result = await resetTaskDatabase({
    apps: {
      datastore: {
        query: ({ datastore }) =>
          Promise.resolve({
            ok: true,
            items: stores.get(datastore)!.map((id) => ({ id })),
          }),
        delete: () => {
          throw new Error("Use bulk deletion");
        },
        bulkDelete: (args) => {
          calls.push(args);
          if (calls.length === 1) {
            return Promise.resolve({
              ok: false,
              error: "partial_failure",
              failed_items: [args.ids[0]],
            });
          }
          return Promise.resolve({ ok: true, failed_items: [] });
        },
      },
    },
  });
  assert(result.tasks === 27 && result.notifications === 27);
  assert(calls.length === 9 && calls.every((call) => call.ids.length <= 25));
  assert(calls[1].ids.join() === "tasks-0");
  assert(new Set(calls.map((call) => call.datastore)).size === 4);
});

Deno.test("BS4 long assignment cards split into valid sections and keep one set of controls", async () => {
  const f = slackFixture(true);
  await f.command(
    "UCREATOR",
    `task Long desc "${"details ".repeat(250)}" assign <@UALICE>`,
  );
  const batchRecord = [...f.table("assignment_notifications").values()][0];
  const batch = f.dependencies.store.fromRecord(batchRecord, batchRecord.id as string);
  const text = formatTask({ ...f.task(), description: "&".repeat(2000) });
  const blocks = assignmentBlocks(text, batch, batch.invitations!.UALICE);
  const sections = blocks.filter((block) => block.type === "section");
  assert(sections.length > 1);
  assert(
    sections.every((block) =>
      block.type === "section" && (block.text?.text.length ?? 0) <= 3000
    ),
  );
  assert(blocks.filter((block) => block.type === "actions").length === 1);
});

Deno.test("BS4 approved deletions send top-level DMs and refresh original approval messages", async () => {
  for (const button of [false, true]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Approval assign <@UALICE>");
    await f.command("UALICE", `${f.task().number} delete`);
    const count = f.posts.length;
    if (button) assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
    else await f.command("UCREATOR", `${f.task().number} approve delete`);
    assert(f.task().deleted && f.task().deletedBy === "UCREATOR");
    const notices = f.posts.slice(count);
    assert(
      notices.length === 0 &&
        f.updates.some((post) =>
          post.channel === "DUALICE" && /deleted/i.test(post.text)
        ),
      JSON.stringify(notices),
    );
  }
});

Deno.test("BS4 blocking assignees also restricts delegation while allowing a response", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Locked assign <@UALICE>");
  await f.command("UCREATOR", `${f.task().number} block assign`);
  await f.command("UALICE", `${f.task().number} delegate <@UBOB>`);
  assert(f.task().assignees.join() === "UALICE");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
});

Deno.test("BS4 Reject hands off immediately and only Reject with reason opens a form", async () => {
  const updates: unknown[] = [],
    forms: Array<{ view: { private_metadata?: string } }> = [];
  let sends = 0;
  const client = {
    apps: {
      datastore: {
        get: () =>
          Promise.resolve({
            ok: true,
            item: { url: "https://hooks.slack.com/triggers/TEST" },
          }),
      },
    },
    chat: {
      update: (args: unknown) => {
        updates.push(args);
        return Promise.resolve({ ok: true });
      },
      postEphemeral: () => {
        throw new Error("Response should succeed");
      },
    },
    views: {
      open: (args: { view: { private_metadata?: string } }) => {
        forms.push(args);
        return Promise.resolve({ ok: true });
      },
    },
  };
  const value = JSON.stringify({
    taskId: "DORIGIN:1.1",
    eventKey: "DORIGIN:2.1",
    recipientId: "UALICE",
    bindingId: crypto.randomUUID(),
  });
  const context = {
    body: {
      user: { id: "UALICE" },
      container: { channel_id: "DUALICE", message_ts: "903.1" },
      interactivity: { interactivity_pointer: "pointer" },
      function_data: { execution_id: "FXTEST" },
      message: { text: "Request", blocks: [{ type: "actions", elements: [] }] },
    },
    action: { action_id: COLLAB_REJECT, value },
    client,
  } as unknown as Parameters<typeof participationBlockActionHandler>[0];
  const dispatch = () => {
    sends++;
    assert(updates.length === 1);
    return Promise.resolve();
  };
  await participationBlockActionHandler(context, dispatch);
  assert(sends === 1 && forms.length === 0);
  context.action.action_id = COLLAB_REJECT_REASON;
  await participationBlockActionHandler(context, dispatch);
  assert(sends === 1 && Number(forms.length) === 1);
  assert(JSON.parse(forms[0].view.private_metadata!).action.actionId === COLLAB_REJECT);
});
