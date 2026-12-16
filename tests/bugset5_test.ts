import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import { ASSIGNMENT_REJECT, type MessageBlocks } from "../delebot/slack/notifications.ts";
import { assignmentBlockActionHandler } from "../delebot/slack/actions.ts";

Deno.test("requests configures restrictions and remove requests releases them", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Protected assign <@UALICE>");
  const number = f.task().number;
  await f.command("UCREATOR", `${number} requests link`);
  assert(f.task().requestFields?.join() === "owners,links");
  await f.command("UALICE", `${number} requests due`);
  assert(f.task().requestFields?.join() === "owners,links");
  await f.command("UCREATOR", `${number} remove requests link`);
  assert(f.task().requestFields?.join() === "owners");
});

Deno.test("repeated deletion refreshes update existing DMs without a new notification", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task One assign <@UALICE>");
  const deleted = { ...f.task(), deleted: true, deletedBy: "UCREATOR" };
  await f.repository.save(deleted);
  const count = f.posts.length;
  for (let index = 0; index < 4; index++) {
    await f.displays.refresh(deleted, {
      eventKey: `delete-${index}`,
      text: "*One* Deleted by <@UCREATOR>.",
      directMessage: true,
      actorId: "UCREATOR",
      sourceChannel: deleted.channelId,
      sourceThread: deleted.threadTs,
    });
  }
  assert(f.posts.length === count);
  assert(
    f.updates.some((post) =>
      post.channel === "DUALICE" && post.text.includes("Deleted by <@UCREATOR>")
    ),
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

Deno.test("Reject hides the original action buttons before it dispatches", async () => {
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
        action_id: ASSIGNMENT_REJECT,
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
              action_id: ASSIGNMENT_REJECT,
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
