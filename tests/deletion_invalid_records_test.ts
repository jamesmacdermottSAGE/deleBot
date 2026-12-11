import { assert } from "./task_fixtures.ts";
import { slackFixture } from "./slack_fixture.ts";
import { deletedTask } from "../delebot/tasks/lifecycle.ts";
import { SlackTaskRepository, TaskRecordError } from "../delebot/tasks/repository.ts";
import {
  type MaintenanceDependencies,
  type MaintenanceJob,
  type MaintenanceSubmission,
  runMaintenance,
  startMaintenance,
} from "../delebot/slack/maintenance.ts";

function invalidRecordFixture() {
  const f = slackFixture(true);
  const queue: Array<{ payload: MaintenanceSubmission; channel: string; user: string }> =
    [];
  // Read the raw datastore, rather than the fixture's already parsed task cache.
  const repository = new SlackTaskRepository(f.client);
  const deps: MaintenanceDependencies = {
    client: f.client,
    repository,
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
  async function next() {
    const item = queue.shift();
    assert(item, "Expected a cleanup continuation");
    await runMaintenance(item.payload, item.user, item.channel, deps);
  }
  async function drain() {
    let workers = 0;
    while (queue.length) {
      assert(++workers <= 20, "Invalid-record cleanup did not converge");
      await next();
    }
  }
  const job = (id = `delete:${f.task().id}`): MaintenanceJob =>
    JSON.parse(String(f.table("task_maintenance").get(id)!.state));
  return { ...f, repository, deps, queue, context, next, drain, job };
}

const rootNode = {
  id: "n0",
  kind: "user",
  principalId: "UCREATOR",
  status: "delegated",
  generation: 0,
  children: ["n1"],
};
const childNode = {
  id: "n1",
  kind: "user",
  principalId: "UALICE",
  status: "pending",
  generation: 0,
  parentId: "n0",
  children: [],
};
function treeState(root: Record<string, unknown>, child: Record<string, unknown>) {
  return JSON.stringify({
    assignmentTree: {
      version: 1,
      rootId: "n0",
      nextId: 2,
      nodes: { n0: root, n1: child },
    },
  });
}
const invalidRecords: Array<{
  name: string;
  invalid: Record<string, unknown>;
  message?: string;
}> = [
  { name: "invalid workflow JSON", invalid: { workflow_state: "{" } },
  { name: "an obsolete invalid task number", invalid: { number: 0 } },
  {
    name: "an inconsistent assignment policy",
    invalid: { assigned_to: ["UALICE"], assignment_version: 2, teams: ["SOBSOLETE"] },
    message: "Task datastore contains an invalid assignment policy.",
  },
  {
    name: "a disconnected delegation tree",
    invalid: { workflow_state: treeState({ ...rootNode, children: [] }, childNode) },
    message: "Disconnected assignment tree.",
  },
  {
    name: "an inactive delegation ancestor",
    invalid: {
      workflow_state: treeState({ ...rootNode, status: "rejected" }, childNode),
    },
    message: "Inactive assignment ancestor has active children.",
  },
  {
    name: "an empty delegation team",
    invalid: {
      workflow_state: treeState(rootNode, {
        ...childNode,
        kind: "team",
        principalId: "SOBSOLETE",
        status: "delegated",
      }),
    },
    message: "Empty assignment team.",
  },
];

for (const { name, invalid, message } of invalidRecords) {
  Deno.test(`Malformed ${name} reports a distinct task record error`, async () => {
    const f = invalidRecordFixture();
    await f.command("UCREATOR", "task Broken secret assign <@UALICE>");
    const task = f.task();
    const raw = f.table("tasks").get(task.id)!;
    f.table("tasks").set(task.id, { ...raw, ...invalid });
    let invalidRead = false;
    try {
      await f.repository.findById(task.id);
    } catch (error) {
      assert(
        error instanceof TaskRecordError,
        "Parser failures need a distinct error type",
      );
      if (message) assert(error.message === message, "Parser messages must be preserved");
      invalidRead = true;
    }
    assert(invalidRead, "The test must exercise a record rejected by the real parser");
  });
}

Deno.test("Legacy number restoration reports malformed source timestamps as record errors", async () => {
  const f = invalidRecordFixture();
  await f.command("UCREATOR", "task Legacy number");
  const id = "DUCREATOR:invalid-time";
  const row: Record<string, unknown> = {
    ...f.table("tasks").get(f.task().id)!,
    id,
    message_ts: "invalid-time",
    thread_ts: "invalid-time",
    number: 1_000_000_000_001,
  };
  delete row.number_text;
  f.table("tasks").set(id, row);
  let invalidRead = false;
  try {
    await f.repository.findById(id);
  } catch (error) {
    assert(error instanceof TaskRecordError);
    assert(error.message === "Invalid source message timestamp");
    invalidRead = true;
  }
  assert(invalidRead);
});

Deno.test("Ordinary deletion preserves unrelated invalid task and assignment records", async () => {
  const f = invalidRecordFixture();
  await f.command("UCREATOR", "task Delete only this task assign <@UALICE>");
  const task = f.task();
  const unrelated = {
    ...f.table("tasks").get(task.id)!,
    id: "DUOTHER:800.000001",
    channel_id: "DUOTHER",
    message_ts: "800.000001",
    workflow_state: "{",
  };
  const assignment = {
    id: "unrelated-invalid-assignment",
    task_id: unrelated.id,
    state: "{",
  };
  f.table("tasks").set(unrelated.id, unrelated);
  f.table("assignment_notifications").set(assignment.id, assignment);
  const deleted = deletedTask(task, f.context.userId);
  await f.repository.save(deleted);
  await startMaintenance("delete", f.context, f.deps, deleted);
  await f.drain();
  assert(f.job(`delete:${task.id}`).phase === "done");
  assert((await f.repository.findById(task.id))?.deleted === true);
  assert(
    JSON.stringify(f.table("tasks").get(unrelated.id)) === JSON.stringify(unrelated),
  );
  assert(
    JSON.stringify(f.table("assignment_notifications").get(assignment.id)) ===
      JSON.stringify(assignment),
  );
});
