import type { MessageBlocks } from "./notifications.ts";

const queued = new Map<string, number>();
export async function queueMessageAction(
  client: {
    chat: {
      update(
        args: { channel: string; ts: string; text: string; blocks: MessageBlocks },
      ): Promise<{ ok: boolean; error?: string }>;
    };
  },
  channel: string,
  ts: string,
  message: { text?: string; blocks?: MessageBlocks } | undefined,
  dispatch: () => Promise<void>,
  version = "initial",
): Promise<void> {
  const now = Date.now();
  for (const [key, time] of queued) if (now - time > 30000) queued.delete(key);
  const key = `${channel}:${ts}:${version}`;
  if (queued.has(key)) return;
  queued.set(key, now);
  const text = message?.text || "Processing your response…";
  try {
    const updated = await client.chat.update({
      channel,
      ts,
      text,
      blocks: [
        ...(message?.blocks ?? []).filter((block) => block.type !== "actions"),
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: "⏳ Processing your response…" }],
        },
      ],
    });
    if (!updated.ok && updated.error !== "message_not_modified") {
      throw new Error("Cannot hide action buttons.");
    }
    await dispatch();
  } catch (error) {
    queued.delete(key);
    await client.chat.update({ channel, ts, text, blocks: message?.blocks ?? [] }).catch(
      () => undefined,
    );
    throw error;
  }
}
