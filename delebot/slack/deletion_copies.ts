type DisplayRow = Record<string, unknown>;

interface PreviousCopy {
  taskId: string;
  ts: string;
}

export interface DeletionCopyCandidate {
  id: string;
  channel: string;
  ts: string;
  thread: string;
  seen?: boolean;
  previous?: PreviousCopy;
}

/** JSON-safe state; only the task's own copies are retained between query pages. */
export interface DeletionCopiesState {
  taskId: string;
  candidates: DeletionCopyCandidate[];
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+$/.test(value);
}

function threadOf(row: DisplayRow): string {
  return row.thread_ts && row.thread_ts !== row.message_ts
    ? String(row.thread_ts)
    : "top";
}

/** Compare Slack timestamps without losing precision in their decimal portion. */
function compareTimestamp(left: string, right: string): number {
  const [leftSeconds, leftFraction] = left.split(".");
  const [rightSeconds, rightFraction] = right.split(".");
  const seconds = BigInt(leftSeconds) - BigInt(rightSeconds);
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const width = Math.max(leftFraction.length, rightFraction.length);
  const a = leftFraction.padEnd(width, "0"), b = rightFraction.padEnd(width, "0");
  return a < b ? -1 : a > b ? 1 : 0;
}

export function initDeletionCopies(
  taskId: string,
  candidates: DisplayRow[],
): DeletionCopiesState {
  const unique = new Map<string, DeletionCopyCandidate>();
  for (const row of candidates) {
    if (
      row.task_id !== taskId || row.kind === "removed" ||
      typeof row.id !== "string" || !row.id ||
      typeof row.channel_id !== "string" || !/^D[A-Z0-9]+$/.test(row.channel_id) ||
      !validTimestamp(row.message_ts)
    ) continue;
    const key = `${row.channel_id}:${row.message_ts}`;
    if (unique.has(key)) continue;
    unique.set(key, {
      id: row.id,
      channel: row.channel_id,
      ts: row.message_ts,
      thread: threadOf(row),
    });
  }
  return { taskId, candidates: [...unique.values()] };
}

/**
 * Observe one history page before deleting tracking records. Datastore pages may
 * arrive in any order; each candidate retains only its nearest earlier message
 * in the same DM/thread. Call for every page, including pages of other tasks.
 */
export function observeDeletionCopies(
  state: DeletionCopiesState,
  pageRows: DisplayRow[],
): void {
  for (const row of pageRows) {
    if (
      row.kind === "removed" || typeof row.task_id !== "string" ||
      typeof row.channel_id !== "string" || !validTimestamp(row.message_ts)
    ) continue;
    const thread = threadOf(row);
    for (const candidate of state.candidates) {
      if (candidate.channel !== row.channel_id || candidate.thread !== thread) continue;
      const comparison = compareTimestamp(row.message_ts, candidate.ts);
      if (
        comparison === 0 && row.id === candidate.id && row.task_id === state.taskId
      ) candidate.seen = true;
      if (
        comparison < 0 &&
        (!candidate.previous ||
          compareTimestamp(row.message_ts, candidate.previous.ts) > 0)
      ) {
        candidate.previous = { taskId: row.task_id, ts: row.message_ts };
      }
    }
  }
}

/** Keep the first copy in each consecutive run and remove its later copies. */
export function suppressedDeletionCopies(state: DeletionCopiesState): Set<string> {
  return new Set(
    state.candidates.filter((candidate) =>
      candidate.seen && candidate.previous?.taskId === state.taskId
    ).map((candidate) => `${candidate.channel}:${candidate.ts}`),
  );
}
