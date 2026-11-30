import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import {
  ASSIGNMENT_DELEGATE,
  type MessageBlocks,
} from "../delebot/slack/notifications.ts";
import { assignmentBlockActionHandler } from "../delebot/slack/actions.ts";

Deno.test("requests link DMs Access holders without controls and closes when unblocked", async () => {
  const f = slackFixture(true);
  await f.command(
    "UCREATOR",
    "task Protected links https://example.com assign <@UALICE>",
  );
  const number = f.task().number;
  await f.command("UCREATOR", `${number} block link`);
  const request = await f.command("UALICE", `${number} requests link`);
  assert("outputs" in request);
  const requestMessage = f.posts.find((post) =>
    post.channel === "DUCREATOR" &&
    post.text.includes("requests changes to blocked fields")
  );
  assert(requestMessage && requestMessage.text.includes("links"));
  assert(!requestMessage.blocks?.some((block) => block.type === "actions"));
  const fieldRequest = Object.values(f.task().participation!.fieldRequests ?? {})[0];
  assert(fieldRequest?.status === "pending");

  await f.command("UCREATOR", `${number} unblock link`);
  assert(
    Object.values(f.task().participation!.fieldRequests ?? {})[0].status === "approved",
  );
  assert(
    f.updates.some((post) =>
      post.channel === "DUCREATOR" && post.text.includes("was fulfilled") &&
      post.blocks?.length === 0
    ),
  );
});

Deno.test("delete notices update consecutive same-task messages and never DM the actor", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task One assign <@UALICE>");
  await f.command("UCREATOR", "task Two assign <@UALICE>");
  const tasks = [...f.repository.rows.values()];
  for (const task of tasks) {
    await f.repository.save({ ...task, deleted: true, deletedBy: "UCREATOR" });
  }
  const postedBefore = f.posts.length;
  const sequence = [
    tasks[0],
    tasks[1],
    tasks[0],
    tasks[0],
    tasks[0],
    tasks[1],
    ...Array(4)
      .fill(tasks[0]),
  ];
  for (const [index, task] of sequence.entries()) {
    await f.displays.refresh(task, {
      eventKey: `deletion-${index}`,
      text: `*${task.name}*\n\n🗑️ Deleted by <@UCREATOR>.`,
      directMessage: true,
      actorId: "UCREATOR",
      sourceChannel: task.channelId,
      sourceThread: task.threadTs,
    });
  }
  const notices = f.posts.slice(postedBefore).filter((post) =>
    post.channel === "DUALICE" && !post.thread_ts && post.text.includes("Deleted by")
  );
  assert(
    notices.map((post) => post.text.match(/\*(One|Two)\*/)?.[1]).join() ===
      "One,Two,One,Two,One",
    JSON.stringify(notices),
  );
  assert(!f.posts.slice(postedBefore).some((post) => post.channel === "DUCREATOR"));
  assert(
    f.table("task_displays").has("deletion:UALICE"),
    "The most recent deletion notice is persisted for an in-place update.",
  );
});

Deno.test("space produces only the requesting user's blank separator message", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Quiet assign <@UALICE>");
  const before = f.posts.length;
  await f.command("UCREATOR", "space");
  const posts = f.posts.slice(before);
  assert(posts.length === 1 && posts[0].channel === "DUCREATOR");
  assert(posts[0].text.includes("\n"));
  assert(!posts.some((post) => post.channel === "DUALICE"));
});

Deno.test("quick task commands from separate messages are both confirmed and persisted", async () => {
  const f = slackFixture(true);
  const results = await Promise.all([
    f.command("UCREATOR", "task First"),
    f.command("UCREATOR", "task Second"),
  ]);
  assert(results.every((result) => "outputs" in result));
  assert(f.repository.rows.size === 2);
  assert(
    f.posts.filter((post) => /Created task #\d+/.test(post.text)).length === 2,
    JSON.stringify(f.posts),
  );
});

Deno.test("Delegate hides the original action buttons before it dispatches", async () => {
  const updates: Array<{ blocks: MessageBlocks }> = [];
  let dispatched = false;
  const client = {
    apps: {
      datastore: {
        get: () =>
          Promise.resolve({
            ok: true,
            item: { url: "https://hooks.slack.com/triggers/TTEST/FTEST/TOKEN" },
          }),
      },
    },
    chat: {
      update: (args: { blocks: MessageBlocks }) => {
        updates.push(args);
        return Promise.resolve({ ok: true });
      },
      postEphemeral: () => Promise.resolve({ ok: true }),
    },
  };
  await assignmentBlockActionHandler(
    {
      client,
      action: {
        action_id: ASSIGNMENT_DELEGATE,
        value: JSON.stringify({
          batchId: "CTEST:1.1",
          recipientId: "UALICE",
          invitationId: "11111111-1111-4111-8111-111111111111",
        }),
      },
      body: {
        user: { id: "UALICE" },
        container: { channel_id: "DUALICE", message_ts: "2.1" },
        function_data: { execution_id: "FXTEST" },
        interactivity: { interactivity_pointer: "pointer" },
        message: {
          text: "Task",
          blocks: [{
            type: "actions",
            elements: [{
              type: "button",
              action_id: ASSIGNMENT_DELEGATE,
              text: { type: "plain_text", text: "Delegate" },
              value: "value",
            }],
          }],
        },
      },
    } as never,
    () => {
      dispatched = true;
      assert(updates.length === 1);
      assert(!updates[0].blocks.some((block) => block.type === "actions"));
      return Promise.resolve();
    },
  );
  assert(dispatched);
});
