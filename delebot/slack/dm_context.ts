import { retrySlack } from "./retry.ts";
import { DefineDatastore, Schema } from "deno-slack-sdk/mod.ts";

export const DmContextsDatastore = DefineDatastore({
  name: "task_conversations",
  primary_key: "id",
  attributes: {
    id: { type: Schema.types.string },
    user_id: { type: Schema.types.string },
    task_ids: { type: Schema.types.array, items: { type: Schema.types.string } },
    message_kind: { type: Schema.types.string },
  },
});
export interface DmContexts {
  get(channel: string, thread: string, user: string): Promise<string[]>;
  save(
    channel: string,
    thread: string,
    user: string,
    ids: string[],
    kind?: "card" | "context" | "invitation",
  ): Promise<void>;
}
interface Client {
  apps: {
    datastore: {
      get(
        args: { datastore: string; id: string },
      ): Promise<{ ok: boolean; item?: Record<string, unknown> }>;
      put(
        args: { datastore: string; item: Record<string, unknown> },
      ): Promise<{ ok: boolean }>;
    };
  };
}
const writes = new WeakMap<object, Map<string, string>>();
const pending = new WeakMap<object, Map<string, Promise<void>>>();
const quota = new WeakMap<object, number>();

export class SlackDmContexts implements DmContexts {
  constructor(private client: Client) {}
  async get(channel: string, thread: string, user: string): Promise<string[]> {
    const id = `${channel}:${thread}:${user}`;
    const result = await retrySlack(
      "dm_context.get",
      () =>
        this.client.apps.datastore.get({
          datastore: DmContextsDatastore.name,
          id,
        }),
    );
    if (!result.ok) throw new Error("Cannot read DM task context.");
    if (!result.item || !Object.keys(result.item).length) {
      if (thread === "latest" || !/^\d+\.\d+$/.test(thread)) return [];
      const display = await this.client.apps.datastore.get({
        datastore: "task_displays",
        id: `${channel}:${thread}`,
      });
      const row = display.ok ? display.item : undefined;
      return row && typeof row.task_id === "string" &&
          (row.user_id === user || user === "*")
        ? [row.task_id]
        : [];
    }
    if (
      result.item.id !== id || result.item.user_id !== user ||
      (result.item.task_ids !== undefined && !Array.isArray(result.item.task_ids)) ||
      !((result.item.task_ids ?? []) as unknown[]).every((value) =>
        typeof value === "string"
      )
    ) throw new Error("Invalid DM context.");
    return (result.item.task_ids ?? []) as string[];
  }
  async save(
    channel: string,
    thread: string,
    user: string,
    ids: string[],
    kind?: "card" | "context" | "invitation",
  ) {
    const id = `${channel}:${thread}:${user}`;
    const item = {
      id,
      user_id: user,
      ...(ids.length ? { task_ids: [...new Set(ids)] } : {}),
      ...(kind ? { message_kind: kind } : {}),
    };
    const signature = JSON.stringify(item);
    let saved = writes.get(this.client);
    if (!saved) writes.set(this.client, saved = new Map());
    let inflight = pending.get(this.client);
    if (!inflight) pending.set(this.client, inflight = new Map());
    const previous = inflight.get(id);
    if (previous) await previous.catch(() => undefined);
    if (thread !== "latest" && saved.get(id) === signature) return;
    if ((quota.get(this.client) ?? 0) > Date.now()) {
      throw new Error("Slack task context quota is temporarily exhausted.");
    }
    const write = this.put(item).then((ok) => {
      if (ok) {
        if (saved!.size >= 1000) saved!.delete(saved!.keys().next().value!);
        saved!.set(id, signature);
      }
    });
    inflight.set(id, write);
    try {
      await write;
    } finally {
      if (inflight.get(id) === write) inflight.delete(id);
    }
  }
  private async put(item: Record<string, unknown>): Promise<boolean> {
    const result = await retrySlack(
      "dm_context.put",
      () =>
        this.client.apps.datastore.put({
          datastore: DmContextsDatastore.name,
          item,
        }),
    );
    if (!result.ok && (result as { error?: string }).error === "team_quota_exceeded") {
      quota.set(this.client, Date.now() + 60000);
      throw new Error("Slack task context quota is temporarily exhausted.");
    }
    if (!result.ok) throw new Error("Cannot save DM task context.");
    return true;
  }
}

export function expandTeamHandles(text: string, names: Record<string, string>): string {
  const handles = new Map(
    Object.entries(names).map(([id, name]) => [name.replace(/^@/, "").toLowerCase(), id]),
  );
  return text.replace(
    /"(?:\\.|[^"\\])*"|'[^']*'|<[^>]*>|https?:\/\/\S+|(^|\s)@([a-z0-9_-]+)/gi,
    (match, space, handle) => {
      const id = handle && handles.get(handle.toLowerCase());
      return id ? `${space}<!subteam^${id}>` : match;
    },
  );
}
