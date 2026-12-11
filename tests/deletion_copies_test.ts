import {
  initDeletionCopies,
  observeDeletionCopies,
  suppressedDeletionCopies,
} from "../delebot/slack/deletion_copies.ts";
import { assert } from "./task_fixtures.ts";

function row(
  task: string,
  ts: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `${task}:${ts}`,
    task_id: task,
    channel_id: "DTEST",
    message_ts: ts,
    kind: "card",
    ...extra,
  };
}

Deno.test("deleted copies keep the first of each consecutive task run", () => {
  const rows = [row("a", "1.0"), row("a", "2.0"), row("a", "3.0")];
  const state = initDeletionCopies("a", rows);
  observeDeletionCopies(state, rows);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:2.0,DTEST:3.0");
});

Deno.test("deleted copies preserve another task between two copies", () => {
  const rows = [
    row("a", "1.0"),
    row("b", "2.0"),
    row("a", "3.0"),
    row("a", "4.0"),
  ];
  const state = initDeletionCopies("a", rows);
  observeDeletionCopies(state, rows);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:4.0");
});

Deno.test("deleted copies treat DM threads and channels independently", () => {
  const rows = [
    row("a", "1.0"),
    row("a", "2.0", { thread_ts: "1.0" }),
    row("a", "3.0", { thread_ts: "1.0" }),
    row("b", "4.0"),
    row("a", "5.0", { thread_ts: "1.0" }),
    row("a", "6.0", { channel_id: "DOTHER" }),
    row("a", "7.0", { channel_id: "DOTHER", thread_ts: "7.0" }),
    row("a", "8.0", { channel_id: "CPUBLIC" }),
    row("a", "9.0", { channel_id: "CPUBLIC" }),
  ];
  const state = initDeletionCopies("a", rows);
  observeDeletionCopies(state, rows);
  assert(
    [...suppressedDeletionCopies(state)].join() ===
      "DTEST:3.0,DTEST:5.0,DOTHER:7.0",
  );
});

Deno.test("deleted copies accept unordered pages and serialized checkpoints", () => {
  const rows = [
    row("a", "1.0"),
    row("a", "2.0"),
    row("b", "3.0"),
    row("a", "4.0"),
    row("a", "5.0"),
  ];
  let state = initDeletionCopies("a", rows);
  observeDeletionCopies(state, [rows[4], rows[1]]);
  state = JSON.parse(JSON.stringify(state));
  observeDeletionCopies(state, [rows[0], rows[3]]);
  observeDeletionCopies(state, [rows[2]]);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:2.0,DTEST:5.0");
  assert(state.candidates.length === 4);
});

Deno.test("removed metadata does not separate copies; unseen candidates are retained", () => {
  const rows = [
    row("a", "1.0"),
    row("b", "2.0", { kind: "removed" }),
    row("a", "3.0"),
  ];
  const state = initDeletionCopies("a", [...rows, row("a", "4.0")]);
  observeDeletionCopies(state, rows);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:3.0");
});

Deno.test("duplicate metadata and repeated pages do not suppress the first message", () => {
  const first = row("a", "1.0");
  const rows = [first, { ...first, id: "duplicate" }, row("a", "2.0")];
  const state = initDeletionCopies("a", rows);
  observeDeletionCopies(state, rows);
  observeDeletionCopies(state, rows);
  assert(state.candidates.length === 2);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:2.0");
});

Deno.test("deleted copies compare full timestamp precision across pages", () => {
  const rows = [
    row("a", "9999999999.000001"),
    row("b", "9999999999.000002"),
    row("a", "9999999999.000003"),
    row("a", "9999999999.000004"),
  ];
  const state = initDeletionCopies("a", rows);
  for (const entry of [...rows].reverse()) observeDeletionCopies(state, [entry]);
  assert([...suppressedDeletionCopies(state)].join() === "DTEST:9999999999.000004");
});
