import { retrySlack } from "../slack/retry.ts";

interface ResetClient {
  apps: {
    datastore: {
      query(args: { datastore: string; limit: number; cursor?: string }): Promise<{
        ok: boolean;
        items?: Record<string, unknown>[];
        next_cursor?: string;
        response_metadata?: { next_cursor?: string };
      }>;
      delete(
        args: { datastore: string; id: string },
      ): Promise<{ ok: boolean; error?: string }>;
      bulkDelete?(
        args: { datastore: string; ids: string[] },
      ): Promise<{ ok: boolean; error?: string; failed_items?: string[] }>;
    };
  };
}

export async function resetTaskDatabase(
  client: ResetClient,
  beforeTaskClear?: (taskId: string) => Promise<void>,
): Promise<{ tasks: number; notifications: number; pending?: number }> {
  const collected = new Map<string, string[]>();
  for (
    const datastore of [
      "tasks",
      "assignment_notifications",
      "task_conversations",
      "task_displays",
    ]
  ) {
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await retrySlack("reset.query", () =>
        client.apps.datastore.query({
          datastore,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }));
      if (!page.ok || !Array.isArray(page.items)) {
        throw new Error("Cannot read reset records.");
      }
      for (const item of page.items) {
        if (typeof item.id !== "string" || !item.id) {
          throw new Error("Invalid reset record.");
        }
        if (datastore === "task_displays" && item.kind === "deletion-notice") continue;
        ids.add(item.id);
      }
      cursor = page.next_cursor || page.response_metadata?.next_cursor || undefined;
      if (cursor && cursors.has(cursor)) throw new Error("Repeated reset cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    collected.set(datastore, [...ids]);
  }
  if (beforeTaskClear) {
    let pending = 0;
    for (const id of collected.get("tasks")!) {
      try {
        await beforeTaskClear(id);
      } catch {
        pending++;
      }
    }
    if (pending) return { tasks: 0, notifications: 0, pending };
    for (
      const datastore of [
        "assignment_notifications",
        "task_conversations",
        "task_displays",
      ]
    ) {
      const ids = new Set(collected.get(datastore));
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await retrySlack(
          "reset.query",
          () =>
            client.apps.datastore.query({
              datastore,
              limit: 100,
              ...(cursor ? { cursor } : {}),
            }),
        );
        if (!page.ok || !Array.isArray(page.items)) {
          throw new Error("Cannot read reset cleanup records.");
        }
        for (const item of page.items) {
          if (typeof item.id !== "string" || !item.id) {
            throw new Error("Invalid reset cleanup record.");
          }
          if (datastore === "task_displays" && item.kind === "deletion-notice") continue;
          ids.add(item.id);
        }
        cursor = page.next_cursor || page.response_metadata?.next_cursor || undefined;
        if (cursor && cursors.has(cursor)) {
          throw new Error("Repeated reset cleanup cursor.");
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);
      collected.set(datastore, [...ids]);
    }
  }
  for (const [datastore, ids] of collected) {
    if (client.apps.datastore.bulkDelete) {
      for (let start = 0; start < ids.length; start += 25) {
        let pending = ids.slice(start, start + 25);
        for (let attempt = 0; pending.length && attempt < 3; attempt++) {
          const batch = pending;
          const result = await retrySlack(
            "reset.bulkDelete",
            () => client.apps.datastore.bulkDelete!({ datastore, ids: batch }),
          );
          if (result.ok && !result.failed_items?.length) {
            pending = [];
            break;
          }
          if (
            (!result.ok && result.error !== "partial_failure") ||
            !result.failed_items?.length ||
            result.failed_items.some((id) => !batch.includes(id))
          ) {
            throw new Error("Reset could not finish.");
          }
          pending = [...new Set(result.failed_items)];
        }
        if (pending.length) throw new Error("Reset could not finish.");
      }
      continue;
    }
    for (let start = 0; start < ids.length; start += 10) {
      const results = await Promise.allSettled(
        ids.slice(start, start + 10).map((id) =>
          retrySlack(
            "reset.delete",
            () => client.apps.datastore.delete({ datastore, id }),
          )
        ),
      );
      if (results.some((result) => result.status !== "fulfilled" || !result.value.ok)) {
        throw new Error("Reset could not finish.");
      }
    }
  }
  return {
    tasks: collected.get("tasks")!.length,
    notifications: collected.get("assignment_notifications")!.length,
  };
}
