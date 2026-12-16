import { slackFixture } from "./slack_fixture.ts";
import { assert, teamDirectory } from "./task_fixtures.ts";
import { ASSIGNMENT_ACCEPT, ASSIGNMENT_REJECT } from "../delebot/slack/notifications.ts";
import {
  REQUEST_APPROVE,
  REQUEST_REJECT,
} from "../delebot/slack/participation_messages.ts";
import { formatTask } from "../delebot/slack/messages.ts";
import { parseTaskCommand } from "../delebot/tasks/commands.ts";
import { taskRequestFields } from "../delebot/tasks/access.ts";
import { handleMessage } from "../delebot/slack/events.ts";
import { respondToTaskFields } from "../delebot/tasks/participation.ts";
import { retrySlack, SlackOperationError } from "../delebot/slack/retry.ts";

Deno.test("BS9 Access prints blank and restriction views expose policy without editing", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Policies assign <@UALICE>");
  assert(
    formatTask(f.task()).includes("*Access:* \n") &&
      !formatTask(f.task()).includes("None"),
  );
  await f.command("UCREATOR", `${f.task().number} block p due`);
  await f.command("UCREATOR", `${f.task().number} requests link`);
  const before = JSON.stringify(f.task()), writes = f.repository.writes;
  await f.command("UALICE", `${f.task().number} view blocked`);
  assert(f.posts.at(-1)!.text.includes("Blocked fields: Priority, Due date"));
  await f.command("UALICE", `${f.task().number} view requests`);
  assert(
    f.posts.at(-1)!.text.includes("Owners") && f.posts.at(-1)!.text.includes("Links"),
  );
  assert(JSON.stringify(f.task()) === before && f.repository.writes === writes);
  assert(parseTaskCommand("VIEW REQUESTS").kind === "restrictions");
});

Deno.test("BS9 ownership is request-only by default and cannot be opened by restriction removal", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Mandatory Owners assign <@UALICE> access <@UBOB>");
  const n = f.task().number;
  assert(taskRequestFields(f.task()).includes("owners"));
  await f.command("UALICE", `${n} owner me`);
  const request = Object.values(f.task().participation!.fieldRequests!)[0];
  assert(request?.patch?.owners?.join() === "UALICE");
  assert(
    f.task().participation!.deliveryEvents[request.eventKey].recipients.join() ===
      "UCREATOR",
  );
  assert(
    !f.posts.some((post) =>
      post.channel === "DUBOB" && post.text.includes("requests changes")
    ),
  );
  let rejected = false;
  try {
    await respondToTaskFields(
      f.task(),
      request.eventKey,
      false,
      { userId: "UBOB", channelId: "DUBOB", messageTs: "900.1" },
      f.repository,
      { userId: "UBOB", teamIds: [] },
    );
  } catch {
    rejected = true;
  }
  assert(
    rejected &&
      Object.values(f.task().participation!.fieldRequests!)[0].status === "pending",
  );
  assert((await f.participation("UCREATOR", REQUEST_APPROVE)).ok);
  assert(f.task().owners?.includes("UALICE"));
  await f.command("UCREATOR", `${n} remove requests owners`);
  assert(f.posts.at(-1)!.text.includes("must remain request-only"));
  await f.command("UCREATOR", `${n} requests link`);
  await f.command("UCREATOR", `${n} remove requests all`);
  assert(
    taskRequestFields(f.task()).join() === "owners" &&
      f.posts.at(-1)!.text.includes("Owners remain request-only"),
  );
});

Deno.test("BS9 blocking owners refuses proposals and unblocking restores request-only changes", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Blocked ownership assign <@UALICE>");
  const n = f.task().number;
  await f.command("UCREATOR", `${n} block owners`);
  await f.command("UALICE", `${n} owner me`);
  assert(
    !f.task().participation?.fieldRequests ||
      !Object.keys(f.task().participation!.fieldRequests!).length,
  );
  await f.command("UCREATOR", `${n} unblock owners`);
  assert(taskRequestFields(f.task()).includes("owners"));
  await f.command("UALICE", `${n} owner me`);
  assert(Object.values(f.task().participation!.fieldRequests!)[0].status === "pending");
});

Deno.test("BS9 adding an owner sends a personal role notice without an automatic Access amendment", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task New Owner access <@UALICE>");
  const count = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} owner <@UALICE>`);
  const notices = f.posts.slice(count).filter((post) => post.channel === "DUALICE");
  assert(
    notices.length === 1 &&
      notices[0].text.includes("added as an owner of *New Owner* by <@UCREATOR>"),
    JSON.stringify(notices),
  );
  assert(
    !f.posts.slice(count).some((post) => /Owners updated|Access updated/.test(post.text)),
  );
});

Deno.test("BS9 field amendments show their new values to the editor and other affected users", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Values assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const count = f.posts.length;
  await f.command(
    "UCREATOR",
    `${f.task().number} edit link https://example.com/new phase In testing desc New details`,
  );
  const messages = f.posts.slice(count);
  for (const user of ["DUCREATOR", "DUALICE"]) {
    const text = messages.find((post) => post.channel === user)!.text;
    assert(
      text.includes("https://example.com/new") && text.includes("In testing") &&
        text.includes("New details"),
      text,
    );
    assert(!/Links updated|Phase updated|Description updated/.test(text));
  }
  assert(
    messages.find((post) => post.channel === "DUALICE")!.text.includes(
      "Amended by <@UCREATOR>",
    ),
  );
});

Deno.test("BS9 task assigners receive a named acceptance through text and buttons", async () => {
  for (const button of [false, true]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Accepted assign <@UALICE>");
    const count = f.posts.length;
    if (button) assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
    else await f.command("UALICE", `${f.task().number} accept`);
    const notices = f.posts.slice(count).filter((post) => post.channel === "DUCREATOR");
    assert(
      notices.some((post) =>
        post.text.includes("<@UALICE>") && /accept/i.test(post.text)
      ),
      JSON.stringify(notices),
    );
    assert(!notices.some((post) => post.text.includes("Assignees updated")));
  }
});

Deno.test("BS9 a peer invitation notice changes in place after acceptance or rejection", async () => {
  for (const accepted of [false, true]) {
    const f = slackFixture(true);
    await f.command("UCREATOR", "task Peers assign <@UALICE>");
    assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
    const first = f.posts.length;
    await f.command("UCREATOR", `${f.task().number} assign <@UBOB>`);
    const notice = f.posts.slice(first).find((post) =>
      post.channel === "DUALICE" && post.text.includes("<@UBOB>")
    )!;
    assert(
      notice?.text.includes("has been invited") &&
        notice.text.includes("You remain assigned"),
    );
    const count = f.posts.length;
    const result = await f.assignment(
      "UBOB",
      accepted ? ASSIGNMENT_ACCEPT : ASSIGNMENT_REJECT,
    );
    assert(result.ok, JSON.stringify(result));
    const final = f.updates.findLast((post) =>
      post.channel === "DUALICE" && post.ts === notice.ts
    );
    assert(
      final && final.text.includes(accepted ? "is also an assignee" : "was invited") &&
        final.text.includes(accepted ? "Peers" : "rejected"),
      JSON.stringify(final),
    );
    assert(!f.posts.slice(count).some((post) => post.channel === "DUALICE"));
  }
});

Deno.test("BS9 self-assignment is immediately announced as assigned rather than invited", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Self assign <@UALICE>");
  assert((await f.assignment("UALICE", ASSIGNMENT_ACCEPT)).ok);
  const before = f.posts.length;
  await f.command("UCREATOR", `${f.task().number} assign me`);
  const notice = f.posts.slice(before).find((post) => post.channel === "DUALICE")!;
  assert(
    notice?.text.includes("<@UCREATOR>") && notice.text.includes("is also an assignee") &&
      !notice.text.includes("has been invited"),
    JSON.stringify(notice),
  );
});

Deno.test("BS9 request decisions name the person who approved or rejected them", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Decisions assign <@UALICE>");
  await f.command("UCREATOR", `${f.task().number} requests jira`);
  await f.command("UALICE", `${f.task().number} jira https://jira.example/new`);
  const confirmation = f.posts.at(-1)!;
  assert((await f.participation("UCREATOR", REQUEST_REJECT, "Already linked")).ok);
  const final = f.updates.findLast((post) => post.ts === confirmation.ts)!;
  assert(
    final.text.includes("rejected by <@UCREATOR>") &&
      final.text.includes("Already linked"),
  );
  await f.command("UALICE", `${f.task().number} complete`);
  const completion = f.posts.at(-1)!;
  assert((await f.participation("UCREATOR", REQUEST_REJECT)).ok);
  assert(
    f.updates.findLast((post) => post.ts === completion.ts)!.text.includes(
      "by <@UCREATOR>",
    ),
  );
});

Deno.test("BS9 resolved request confirmations are not rewritten on every unrelated amendment", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Quiet history assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const confirmation = f.posts.at(-1)!;
  assert((await f.participation("UCREATOR", REQUEST_REJECT)).ok);
  const count = f.updates.filter((post) => post.ts === confirmation.ts).length;
  await f.command("UCREATOR", `${f.task().number} p 1`);
  await f.command("UCREATOR", `${f.task().number} p 2`);
  assert(f.updates.filter((post) => post.ts === confirmation.ts).length === count);
});

Deno.test("BS9 sparse legacy conversations migrate once instead of being scanned on every edit", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Sparse");
  for (let i = 0; i < 5000; i++) {
    f.table("task_conversations").set(`AOLD:${i}`, {
      id: `AOLD:${i}`,
      user_id: "UOTHER",
      task_ids: ["DOTHER:1.1"],
    });
  }
  const query = f.client.apps.datastore.query;
  let legacyQueries = 0;
  f.client.apps.datastore.query = (args) => {
    if (args.datastore === "task_conversations") legacyQueries++;
    return query(args);
  };
  await f.command("UCREATOR", `${f.task().number} p 1`);
  assert(legacyQueries <= 6, `Migration used ${legacyQueries} queries`);
  const first = legacyQueries;
  await f.command("UCREATOR", `${f.task().number} p 2`);
  await f.command("UCREATOR", `${f.task().number} p 3`);
  assert(legacyQueries === first);
});

Deno.test("BS9 repeating a refresh does not rewrite unchanged task cards", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Stable cards");
  await f.displays.refresh(f.task());
  const count = f.updates.length;
  await f.displays.refresh(f.task());
  assert(f.updates.length === count);
});

Deno.test("BS9 cleanup launch failure reports deletion once and does not run ordinary deliveries", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Cleanup failure assign <@UALICE>");
  await f.command("UALICE", `${f.task().number} complete`);
  const before = f.posts.length;
  let refreshes = 0;
  const result = await handleMessage(
    {
      channel_id: "DUCREATOR",
      channel_type: "dm",
      user_id: "UCREATOR",
      message_ts: "900.000001",
      text: `${f.task().number} delete`,
    },
    f.client,
    f.repository,
    teamDirectory,
    {
      client: f.client,
      store: f.dependencies.store,
      context: { executionId: "FXDELETE" },
    },
    f.contexts,
    {
      track: () => Promise.resolve(),
      refresh: () => {
        refreshes++;
        return Promise.resolve(0);
      },
    },
    {
      delete: () =>
        Promise.reject(new SlackOperationError("queue cleanup", "team_quota_exceeded")),
    },
  );
  assert("outputs" in result && f.task().deleted && refreshes === 0);
  const replies = f.posts.slice(before);
  assert(
    replies.length === 1 && replies[0].text.includes("is deleted by <@UCREATOR>") &&
      replies[0].text.includes("retry delete"),
    JSON.stringify(replies),
  );
  assert(
    !replies[0].text.includes("couldn't confirm") &&
      !replies[0].text.includes("collaboration or approval"),
  );
});

Deno.test("BS9 datastore quota errors stop after the first failed operation", async () => {
  const f = slackFixture(true);
  await f.command("UCREATOR", "task Stop cascade");
  const get = f.client.apps.datastore.get;
  let failures = 0;
  f.client.apps.datastore.get = (args) => {
    if (args.datastore === "assignment_notifications") {
      failures++;
      return Promise.resolve({ ok: false, error: "team_quota_exceeded", item: {} });
    }
    return get(args);
  };
  await f.command("UCREATOR", `${f.task().number} assign <@UALICE> <@UBOB>`);
  assert(failures === 1, `${failures} attempts followed the quota failure`);
  assert(f.task().assignees.join() === "UALICE,UBOB");
  assert(f.posts.at(-1)!.text.includes("team_quota_exceeded"));
  let calls = 0;
  await retrySlack("task_displays.query", () => {
    calls++;
    return Promise.resolve({ ok: false, error: "token_revoked" });
  }).catch((error) => assert(error instanceof SlackOperationError));
  assert(calls === 1);
});
