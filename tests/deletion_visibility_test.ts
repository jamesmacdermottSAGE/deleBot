import { slackFixture } from "./slack_fixture.ts";
import { assert } from "./task_fixtures.ts";
import { deletedTask } from "../delebot/tasks/lifecycle.ts";
import {
  type MaintenanceDependencies,
  type MaintenanceSubmission,
  runMaintenance,
  startMaintenance,
} from "../delebot/slack/maintenance.ts";

for (const maxSteps of [1, undefined]) {
  for (const allowedFirst of [true, false]) {
    Deno.test(
      `deletion visibility stays task-specific (${
        allowedFirst ? "allow then deny" : "deny then allow"
      }; ${maxSteps ?? "default"} steps)`,
      async () => {
        const f = slackFixture(true);
        const policies = allowedFirst
          ? ["SFRONTEND", "SBACKEND"]
          : ["SBACKEND", "SFRONTEND"];
        for (const [index, group] of policies.entries()) {
          await f.command(
            "UCREATOR",
            `task Visibility${index} viewPerms <!subteam^${group}>`,
          );
        }
        const tasks = [...f.repository.rows.values()];
        const copies = tasks.map((task, index) => ({
          id: `000-visibility-${index}`,
          task_id: task.id,
          channel_id: "DUVIEWER",
          message_ts: `900.00000${index}`,
          user_id: "UVIEWER",
          kind: "card",
          part: 0,
        }));
        for (const copy of copies) f.table("task_displays").set(copy.id, copy);
        const queue: Array<{
          payload: MaintenanceSubmission;
          channel: string;
          user: string;
        }> = [];
        const checks: Array<{ taskId: string; group: string; user: string }> = [];
        const deps: MaintenanceDependencies = {
          client: f.client,
          repository: f.repository,
          loadAccess: f.dependencies.loadAccess,
          maxSteps,
          checkTeamMembership: (task, group, user) => {
            checks.push({ taskId: task.id, group, user });
            return Promise.resolve(group === "SFRONTEND");
          },
          dispatch: (payload, channel, user) => {
            queue.push({ payload, channel, user });
            return Promise.resolve();
          },
        };
        for (const task of tasks) {
          const deleted = deletedTask(task, "UCREATOR");
          await f.repository.save(deleted);
          await startMaintenance(
            "delete",
            {
              channelId: "DUCREATOR",
              userId: "UCREATOR",
              messageTs: "999.000001",
            },
            deps,
            deleted,
          );
        }
        let workers = 0;
        while (queue.length) {
          assert(++workers < 200, "The visibility scan did not finish");
          const item = queue.shift()!;
          await runMaintenance(item.payload, item.user, item.channel, deps);
        }
        for (const task of tasks) {
          const job = JSON.parse(
            String(f.table("task_maintenance").get(`delete:${task.id}`)!.state),
          );
          assert(job.phase === "done");
        }
        for (const [index, copy] of copies.entries()) {
          const allowed = policies[index] === "SFRONTEND";
          const updates = f.updates.filter((update) =>
            update.channel === copy.channel_id && update.ts === copy.message_ts
          );
          const removed = f.removed.has(`${copy.channel_id}:${copy.message_ts}`);
          assert(
            checks.some((check) =>
              check.taskId === copy.task_id && check.group === policies[index] &&
              check.user === "UVIEWER"
            ),
            "Each task's own viewing policy must be checked for this viewer",
          );
          if (allowed) {
            assert(!removed, "An authorized card was removed by another task's policy");
            assert(updates.some((update) => update.text.includes(tasks[index].name)));
          } else {
            assert(removed, "The inaccessible card must be removed");
            assert(
              !updates.some((update) => update.text.includes(tasks[index].name)),
              "A previous task's membership check leaked this task's identity",
            );
          }
        }
      },
    );
  }
}

for (const legacy of [true, false]) {
  Deno.test(
    `deletion does not reveal a private task through a misbound ${
      legacy ? "legacy" : "task"
    } receipt`,
    async () => {
      const f = slackFixture(true);
      await f.command(
        "UCREATOR",
        "task Confidential receipt assign <@UALICE> viewPerms <@UCREATOR> <@UALICE>",
      );
      const task = f.task();
      const id = legacy ? "deletion:UALICE" : `deletion:${task.id}:UALICE`;
      f.table("task_displays").set(id, {
        id,
        task_id: task.id,
        user_id: "UALICE",
        // The stored user and DM no longer agree; Bob cannot view this task.
        channel_id: "DUBOB",
        message_ts: "800.000001",
        kind: "deletion-notice",
      });
      const queue: Array<{
        payload: MaintenanceSubmission;
        channel: string;
        user: string;
      }> = [];
      const deps: MaintenanceDependencies = {
        client: f.client,
        repository: f.repository,
        loadAccess: f.dependencies.loadAccess,
        dispatch: (payload, channel, user) => {
          queue.push({ payload, channel, user });
          return Promise.resolve();
        },
      };
      await f.repository.save(deletedTask(task, "UCREATOR"));
      const postsBefore = f.posts.length;
      await startMaintenance(
        "delete",
        {
          channelId: "DUCREATOR",
          userId: "UCREATOR",
          messageTs: "999.000001",
        },
        deps,
        f.task(),
      );
      let workers = 0;
      while (queue.length) {
        assert(++workers < 100, "Receipt reconciliation did not finish");
        const item = queue.shift()!;
        await runMaintenance(item.payload, item.user, item.channel, deps);
      }
      assert(
        ![...f.updates, ...f.posts.slice(postsBefore)].some((message) =>
          message.channel === "DUBOB" && message.text.includes(task.name)
        ),
        "A stale receipt sent a private task's identity to another user's DM",
      );
      assert(
        [...f.updates, ...f.posts.slice(postsBefore)].some((message) =>
          message.channel === "DUALICE" && message.text.includes(task.name) &&
          message.text.includes("Deleted")
        ),
        "The eligible assignee must still receive the deletion in their own DM",
      );
    },
  );
}
