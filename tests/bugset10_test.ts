import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import { parseTaskCommand } from "../delebot/tasks/commands.ts";
import { taskRequestFields } from "../delebot/tasks/access.ts";
import { ASSIGNMENT_ACCEPT, ASSIGNMENT_REJECT } from "../delebot/slack/notifications.ts";
import {
  participationBlockActionHandler,
  REQUEST_REJECT_REASON,
} from "../delebot/slack/participation_messages.ts";

Deno.test("BS10 singular request and remove block aliases preserve numbered commands", () => {
  for (
    const [alias, original] of [
      ["request link due", "requests link due"],
      ["123 REQUEST all", "123 requests all"],
      ["remove request link", "remove requests link"],
      ["remove request", "remove requests"],
      ["123 REMOVE BLOCK due", "123 unblock due"],
      ["remove block all", "unblock all"],
      ["view request", "view requests"],
    ]
  ) {
    assert(
      JSON.stringify(parseTaskCommand(alias)) ===
        JSON.stringify(parseTaskCommand(original)),
      alias,
    );
  }
  assert(parseTaskCommand("remove request owners").kind === "error");
  assert(parseTaskCommand("remove block nonsense").kind === "error");
});

Deno.test("BS10 creation accepts restrictions alongside ordinary field values", () => {
  for (
    const text of [
      "task Example assign <@UALICE> block p due request link",
      "task Example block p due request link assign <@UALICE>",
      "task Example block p due assign <@UALICE> request link",
    ]
  ) {
    const command = parseTaskCommand(text);
    assert(command.kind === "create", JSON.stringify(command));
    if (command.kind !== "create") continue;
    assert(command.patch.assignees?.join() === "UALICE");
    assert(command.patch.block?.join() === "priority,dueDate");
    assert(command.patch.requestFields?.join() === "links");
  }
  for (
    const text of [
      "task Example block all assign all",
      "task Example request due due tomorrow",
    ]
  ) {
    assert(parseTaskCommand(text).kind === "create", text);
  }
  for (
    const text of [
      "task Example block nonsense",
      "task Example request",
      "task Example block due request due",
    ]
  ) {
    assert(parseTaskCommand(text).kind === "error", text);
  }
});

Deno.test("BS10 creation policies survive storage and enforce blocks and approval requests", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Protected assign <@UALICE> block due request link");
  assert(f.task().blockedFields?.join() === "dueDate");
  assert(
    taskRequestFields(f.task()).includes("links") &&
      taskRequestFields(f.task()).includes("owners"),
  );
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UALICE", `${f.task().number} due tomorrow`);
  assert(f.task().dueDate === null);
  await f.command("UALICE", `${f.task().number} link https://example.com`);
  const requests = Object.values(f.task().participation!.fieldRequests!);
  assert(requests.length === 1 && requests[0].status === "pending");
  assert(f.task().links.length === 0);
  await f.command("UCREATOR", `${f.task().number} remove block due`);
  await f.command("UALICE", `${f.task().number} due tomorrow`);
  assert(f.task().dueDate !== null);
});

Deno.test("BS10 blocking owners at creation preserves the mandatory policy after unblocking", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Ownership block owners");
  assert(
    f.task().blockedFields?.includes("owners") &&
      !taskRequestFields(f.task()).includes("owners"),
  );
  await f.command("UCREATOR", `${f.task().number} remove block owners`);
  assert(taskRequestFields(f.task()).includes("owners"));
});

for (
  const [action, outcome] of [[ASSIGNMENT_ACCEPT, "accepted the assignment"], [
    ASSIGNMENT_REJECT,
    "rejected the assignment",
  ]]
) {
  Deno.test(`BS10 original assignment confirmation reflects ${outcome}`, async () => {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Invitation assign <@UBOB>");
    assert((await f.assignment("UBOB", ASSIGNMENT_ACCEPT)).ok);
    await f.command("UCREATOR", `${f.task().number} edit assign <@UALICE> p 2`);
    const original = f.posts.findLast((post) =>
      post.channel === "DUCREATOR" && post.text.includes("Invited <@UALICE>")
    )!;
    assert(!!original, JSON.stringify(f.posts));
    assert((await f.assignment("UALICE", action)).ok);
    const updated = f.updates.findLast((post) =>
      post.channel === original.channel && post.ts === original.ts
    );
    assert(
      updated && updated.text.includes("<@UALICE>") && updated.text.includes(outcome),
      JSON.stringify(updated),
    );
    assert(
      !updated.text.includes("Invited") && updated.text.includes("Priority updated to 2"),
    );
    assert(!JSON.stringify(updated.blocks).includes("*Access:*"));
    assert(updated.text.includes("Unassigned <@UBOB>"));
    if (action === ASSIGNMENT_ACCEPT) {
      assert(
        f.posts.some((post) =>
          post.channel === "DUCREATOR" && !post.thread_ts &&
          post.text.includes("<@UALICE>") && /accept/i.test(post.text)
        ),
      );
    }
  });
}

Deno.test("BS10 restriction views update in place and unchanged views skip Slack writes", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Policies assign <@UALICE> request link");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  await f.command("UALICE", `${f.task().number} view requests`);
  const original = f.posts.at(-1)!;
  await f.command("UALICE", `${f.task().number} view blocked`);
  const blocked = f.posts.at(-1)!;
  let offset = f.updates.length;
  await f.command("UCREATOR", `${f.task().number} p 2`);
  assert(
    !f.updates.slice(offset).some((post) => [original.ts, blocked.ts].includes(post.ts)),
  );
  offset = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} request due`);
  assert(!f.posts.slice(offset).some((post) => post.channel === "DUALICE"));
  let updated = f.updates.findLast((post) => post.ts === original.ts)!;
  assert(
    updated.text.includes("Links") && updated.text.includes("Due date") &&
      updated.text.includes("Owners"),
  );
  await f.command("UCREATOR", `${f.task().number} remove request link`);
  updated = f.updates.findLast((post) => post.ts === original.ts)!;
  assert(!updated.text.includes("Links") && updated.text.includes("Due date"));
  await f.command("UCREATOR", `${f.task().number} block owners`);
  assert(!f.updates.findLast((post) => post.ts === original.ts)!.text.includes("Owners"));
  assert(
    f.updates.findLast((post) => post.ts === blocked.ts)!.text.includes(
      "Blocked fields: Owners",
    ),
  );
});

for (const separator of ["clear", "space"]) {
  Deno.test(`BS10 ${separator} freezes older summaries only in that person's DM`, async () => {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Separation assign <@UALICE>");
    await f.command("UALICE", `${f.task().number} view requests`);
    const older = f.posts.at(-1)!;
    await f.command("UCREATOR", `${f.task().number} view requests`);
    const ownerView = f.posts.at(-1)!;
    await f.command("UALICE", separator);
    let offset = f.updates.length;
    await f.command("UCREATOR", `${f.task().number} request link`);
    assert(!f.updates.slice(offset).some((post) => post.ts === older.ts));
    assert(
      f.updates.slice(offset).some((post) =>
        post.ts === ownerView.ts && post.text.includes("Links")
      ),
    );
    await f.command("UALICE", `${f.task().number} view requests`, older.thread_ts);
    const newer = f.posts.at(-1)!;
    offset = f.updates.length;
    await f.command("UCREATOR", `${f.task().number} request due`);
    assert(!f.updates.slice(offset).some((post) => post.ts === older.ts));
    assert(
      f.updates.slice(offset).some((post) =>
        post.ts === newer.ts && post.text.includes("Due date")
      ),
    );
    await f.command("UCREATOR", `${f.task().number} edit viewPerms me`);
    assert(
      f.removed.has(`${older.channel}:${older.ts}`) &&
        f.removed.has(`${newer.channel}:${newer.ts}`),
    );
  });
}

Deno.test("BS10 rejection form lets Slack supply the optional label", async () => {
  let view: { blocks: Array<{ optional: boolean; label: { text: string } }> } | undefined;
  const context = {
    body: {
      user: { id: "UALICE" },
      container: { channel_id: "DUALICE", message_ts: "100.1" },
      interactivity: { interactivity_pointer: "pointer" },
      function_data: { execution_id: "FXTEST" },
    },
    action: { action_id: REQUEST_REJECT_REASON, value: "{}" },
    client: {
      apps: {
        datastore: {
          get: () =>
            Promise.resolve({
              ok: true,
              item: { url: "https://hooks.slack.com/triggers/TEST" },
            }),
        },
      },
      views: {
        open: (args: { view: NonNullable<typeof view> }) => {
          view = args.view;
          return Promise.resolve({ ok: true });
        },
      },
    },
  } as unknown as Parameters<typeof participationBlockActionHandler>[0];
  await participationBlockActionHandler(context);
  assert(view?.blocks[0].optional === true && view.blocks[0].label.text === "Reason");
});

for (const kind of ["assignment", "restrictions"]) {
  Deno.test(`BS10 a ${kind} reply catches changes made while Slack posts it`, async () => {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Race");
    let release!: () => void, ready!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const post = f.dependencies.client.chat.postMessage;
    let heldTs = "";
    f.dependencies.client.chat.postMessage = async (args) => {
      const response = await post(args);
      if (
        !heldTs &&
        args.text.includes(
          kind === "assignment" ? "Invited <@UALICE>" : "Request-only fields:",
        )
      ) {
        heldTs = response.ts!;
        ready();
        await blocked;
      }
      return response;
    };
    const pending = f.command(
      "UCREATOR",
      `${f.task().number} ${
        kind === "assignment" ? "assign <@UALICE>" : "view requests"
      }`,
    );
    await started;
    try {
      if (kind === "assignment") {
        assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
      } else await f.command("UCREATOR", `${f.task().number} request due`);
    } finally {
      release();
    }
    await pending;
    const updated = f.updates.findLast((message) => message.ts === heldTs);
    assert(
      updated?.text.includes(
        kind === "assignment" ? "accepted the assignment" : "Due date",
      ),
      JSON.stringify(updated),
    );
  });
}
