import {
  canAccessTask,
  canDelegateTask,
  canManageTask,
  effectiveTaskViewPerms,
  isTaskAssignees,
  isTaskOwner,
  isTaskPermissions,
  taskOwners,
  taskRequestFields,
} from "./access.ts";
import type { ClearField, TaskPatch, TaskSet } from "./commands.ts";
import {
  type Task,
  TASK_FIELDS,
  type TaskAccess,
  type TaskInput,
  type TaskQuery,
} from "./models.ts";
import type { TaskRepository } from "./repository.ts";
import {
  addAssignmentTreeTargets,
  autoAcceptSelfAssignment,
  initializeAssignmentTree,
  resetAssignmentTree,
  transitionAssignmentTree,
} from "./assignment_state.ts";
import { AssignmentTreeError } from "./assignment_tree.ts";
import { withKeyLock } from "./mutation.ts";
import { deletedTask } from "./lifecycle.ts";

export interface TaskContext {
  channelId: string;
  messageTs: string;
  userId: string;
  threadTs?: string;
  groupMembers?: Record<string, string[]>;
}
function messageTime(ts: string): number {
  const match = /^(\d+)\.(\d{1,6})$/.exec(ts);
  if (!match) throw new Error("Invalid source message timestamp");
  const value = Number(match[1] + match[2].padEnd(6, "0"));
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Unsafe message timestamp");
  }
  return value;
}
export async function taskNumber(channelId: string, messageTs: string): Promise<number> {
  messageTime(messageTs);
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${channelId}:${messageTs}`),
    ),
  );
  return Number.parseInt(
    [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 13),
    16,
  ) || 1;
}
export class TaskAccessError extends Error {}
export class TaskCommandError extends Error {}
export function mutationKey(context: TaskContext): string {
  return `${context.channelId}:${context.messageTs}`;
}
function validate(input: TaskInput) {
  if (
    input.owners !== undefined &&
    (!input.owners.length || input.owners.length > 20 ||
      input.owners.some((id) => !/^[UW][A-Z0-9]+$/.test(id)))
  ) {
    throw new TaskCommandError(
      "Choose 1–20 people as owners. A task must keep at least one owner.",
    );
  }
  if (!input.name.trim() || input.name.length > 200) {
    throw new TaskCommandError("A task needs a name of 1–200 characters.");
  }
  if (!isTaskAssignees(input.assignees) || input.assignees.length > 20) {
    throw new TaskCommandError("Choose up to 20 people or teams, or use all on its own.");
  }
  if (input.description.length > 2000) {
    throw new TaskCommandError("Keep the description to 2,000 characters or fewer.");
  }
  if (
    input.phase !== undefined &&
    (typeof input.phase !== "string" || input.phase.length > 200)
  ) {
    throw new TaskCommandError("Keep the phase to 200 characters or fewer.");
  }
  if (
    input.links.length > 10 ||
    input.links.some((url) => url.length > 1000 || !/^https?:\/\//.test(url))
  ) {
    throw new TaskCommandError(
      "Use up to 10 HTTP(S) links, each at most 1,000 characters.",
    );
  }
  if (
    input.priority !== null &&
    (!Number.isInteger(input.priority) || input.priority < 1 || input.priority > 5)
  ) throw new TaskCommandError("Priority must be 1–5; 1 is highest.");
  for (const links of [input.jiraLinks ?? [], input.githubLinks ?? []]) {
    if (
      links.length > 10 ||
      links.some((url) => url.length > 1000 || !/^https?:\/\//i.test(url))
    ) throw new TaskCommandError("Use up to 10 valid HTTP(S) links in each link field.");
  }
  for (const policy of [input.viewPerms, input.editPerms]) {
    if (policy !== undefined && !isTaskPermissions(policy)) {
      throw new TaskCommandError(
        "Choose people or teams for permissions, or use all on its own.",
      );
    }
  }
}

function assignmentReturnPath(
  task: Task,
  principals: string[],
  visited = new Set<string>(),
): string[] {
  for (const id of principals) {
    const path = task.assignmentResponses?.[id]?.returnTo;
    if (path !== undefined) return [...path];
    visited.add(id);
  }
  const delegator = Object.entries(task.assignmentResponses ?? {}).reverse().find(
    ([id, response]) =>
      !visited.has(id) && /^[UW]/.test(id) && response.status === "delegated" &&
      response.delegatedTo?.some((target) => principals.includes(target)),
  )?.[0];
  return delegator
    ? [delegator, ...assignmentReturnPath(task, [delegator], visited)]
    : visited.has(task.createdBy)
    ? []
    : [task.createdBy];
}

function delegationReturnPath(task: Task, userId: string, target: string): string[] {
  return [...new Set([userId, ...assignmentReturnPath(task, [userId])])]
    .filter((id) => id !== target);
}

function resolveSelfPermissions<
  T extends { viewPerms?: string[]; editPerms?: string[]; owners?: string[] },
>(
  value: T,
  userId: string,
): T {
  return {
    ...value,
    ...(value.owners
      ? { owners: value.owners.map((id) => id === "me" ? userId : id) }
      : {}),
    ...(value.viewPerms
      ? { viewPerms: value.viewPerms.map((id) => id === "me" ? userId : id) }
      : {}),
    ...(value.editPerms
      ? { editPerms: value.editPerms.map((id) => id === "me" ? userId : id) }
      : {}),
  };
}

async function createTaskUnlocked(
  draft: Pick<TaskInput, "name"> & Partial<Omit<TaskInput, "name">> & {
    matchPerms?: boolean;
  },
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<{ task: Task; created: boolean }> {
  if (access.userId !== context.userId) {
    throw new TaskAccessError("The requester does not match the creator.");
  }
  const existing = await repository.findBySource(context.channelId, context.messageTs);
  if (existing) {
    if (existing.deleted) {
      throw new TaskCommandError(
        "This task has been deleted. Send a new task command to create another.",
      );
    }
    if (!canAccessTask(existing, access)) {
      throw new TaskAccessError("This task is not available to you.");
    }
    return { task: existing, created: false };
  }
  const duplicate = (await repository.list(access)).find((task) =>
    !task.deleted && canAccessTask(task, access) &&
    task.name.trim().toLocaleLowerCase("en-GB") ===
      draft.name.trim().toLocaleLowerCase("en-GB")
  );
  if (duplicate) return { task: duplicate, created: false };
  draft = resolveSelfPermissions(draft, context.userId);
  const input: TaskInput = {
    name: draft.name.trim(),
    owners: [...new Set([context.userId, ...draft.owners ?? []])],
    links: [...new Set(draft.links ?? [])],
    jiraLinks: [...new Set(draft.jiraLinks ?? [])],
    githubLinks: [...new Set(draft.githubLinks ?? [])],
    assignees: [...new Set(draft.assignees ?? [])],
    description: draft.description ?? "",
    phase: draft.completed ? "Complete" : draft.phase ?? "",
    blockedFields: [...new Set(draft.blockedFields ?? [])],
    requestFields: taskRequestFields(draft),
    dueDate: draft.dueDate ?? null,
    priority: draft.priority ?? null,
    completed: draft.completed ?? false,
    viewPerms: draft.viewPerms === undefined ? ["all"] : [...new Set(draft.viewPerms)],
    editPerms: [...new Set(draft.editPerms ?? [])].filter((id) =>
      ![context.userId, ...draft.owners ?? []].includes(id)
    ),
  };
  if (draft.matchPerms) {
    if (draft.editPerms !== undefined) {
      throw new TaskCommandError(
        "Use perms match without setting edit permissions in the same command.",
      );
    }
    input.editPerms = [...input.viewPerms!];
  }
  input.editPerms = input.editPerms?.filter((id) => !input.owners!.includes(id));
  validate(input);
  const key = mutationKey(context);
  const task: Task = {
    ...input,
    id: key,
    number: await taskNumber(context.channelId, context.messageTs),
    createdBy: context.userId,
    createdAt: new Date(Math.floor(messageTime(context.messageTs) / 1000)).toISOString(),
    channelId: context.channelId,
    messageTs: context.messageTs,
    threadTs: context.threadTs || context.messageTs,
    assignmentBased: true,
    teams: input.assignees.filter((id) => /^S/.test(id) || id === "all"),
    status: input.completed ? "completed" : "open",
    appliedEvents: [key],
    assignmentEvents: { [key]: input.assignees },
    assignmentResponses: Object.fromEntries(
      input.assignees.filter((id) => id !== "all").map((id) => [id, {
        status: "pending" as const,
        returnTo: id === context.userId ? [] : [context.userId],
      }]),
    ),
  };
  const initialized = initializeAssignmentTree(task, context);
  await repository.save(initialized);
  return { task: initialized, created: true };
}

export async function createTask(
  draft: Parameters<typeof createTaskUnlocked>[0],
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): ReturnType<typeof createTaskUnlocked> {
  return await withKeyLock(
    "task-names",
    () => createTaskUnlocked(draft, context, repository, access),
  );
}
export async function resolveTaskForUpdate(
  number: number | undefined,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  includeDeleted = false,
): Promise<Task> {
  const candidates = number !== undefined
    ? repository.findByNumber
      ? await repository.findByNumber(number, access, includeDeleted)
      : (await repository.list(access, includeDeleted)).filter((task) =>
        task.number === number
      )
    : await repository.findInThread(
      context.channelId,
      context.threadTs || context.messageTs,
      includeDeleted,
    );
  const visible = candidates.filter((task) =>
    canAccessTask(includeDeleted ? { ...task, deleted: false } : task, access)
  );
  if (!visible.length) {
    throw new TaskCommandError(
      number === undefined
        ? "No task available in this thread. Start one with task Name, or specify a task number."
        : "No task with that number is available to you.",
    );
  }
  if (visible.length !== 1) {
    throw new TaskCommandError(
      "More than one task matches. Put the task number before the update, e.g. 123 complete.",
    );
  }
  return visible[0];
}
export async function updateTaskUnlocked(
  task: Task,
  patch: TaskPatch,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  persist = true,
): Promise<{ task: Task; updated: boolean }> {
  patch = {
    ...resolveSelfPermissions(patch, context.userId),
    ...(patch.set ? { set: resolveSelfPermissions(patch.set, context.userId) } : {}),
  };
  const clearsPolicy = patch.clear?.some((field) =>
    field === "viewPerms" || field === "editPerms"
  );
  const changesPolicy = patch.viewPerms !== undefined || patch.editPerms !== undefined ||
    patch.set?.viewPerms !== undefined || patch.set?.editPerms !== undefined ||
    patch.matchPerms || clearsPolicy;
  const changesCompletion = patch.completed !== undefined ||
    patch.set?.completed !== undefined || patch.clear?.includes("completed");
  const changesOwnership = patch.assignees !== undefined ||
    patch.set?.assignees !== undefined || patch.clear?.includes("assignees");
  if (
    changesOwnership && task.assignmentTree?.acceptedBy &&
    !task.assignees.includes(access.userId) && !canManageTask(task, access)
  ) {
    throw new TaskAccessError(
      "You need task ownership, Access, or an accepted assignment to change assignees.",
    );
  }
  const creator = isTaskOwner(task, access.userId);
  if ((patch.owners !== undefined || patch.set?.owners !== undefined) && !creator) {
    throw new TaskAccessError("Only a task owner can add or replace owners.");
  }
  const manager = canManageTask(task, access);
  if (patch.unrequestFields?.includes("owners")) {
    throw new TaskCommandError(
      "Owners must remain request-only. Block owners to prevent requests, or unblock owners to restore request-only changes.",
    );
  }
  const changesBlocks = patch.block !== undefined || patch.unblock !== undefined ||
    patch.requestFields !== undefined || patch.unrequestFields !== undefined;
  const editedFields = new Set([
    ...Object.keys(patch),
    ...Object.keys(patch.set ?? {}),
    ...patch.clear ?? [],
    ...(patch.matchPerms ? ["editPerms"] : []),
  ]);
  if (
    (changesBlocks ||
      [...task.blockedFields ?? [], ...taskRequestFields(task)].some((field) =>
        editedFields.has(field)
      )) &&
    !manager
  ) {
    throw new TaskAccessError(
      "You need Access to change blocked fields or their restrictions.",
    );
  }
  if (
    [
      ...patch.block ?? [],
      ...patch.unblock ?? [],
      ...patch.requestFields ?? [],
      ...patch.unrequestFields ?? [],
    ].some((field) => !TASK_FIELDS.includes(field))
  ) {
    throw new TaskCommandError("Choose supported task fields to block.");
  }
  const acceptedOwner =
    Object.values(task.assignmentTree?.nodes ?? {}).some((node) =>
      node.principalId === access.userId && node.status === "accepted"
    ) ||
    (!task.assignmentTree && task.assignees.includes(access.userId) &&
      task.assignmentResponses?.[access.userId]?.status === "accepted");
  const collaborator =
    task.participation?.collaborators[access.userId]?.status === "accepted";
  if (
    context.userId !== access.userId || !canAccessTask(task, access) ||
    (changesPolicy && !creator && !manager) ||
    (changesCompletion && !manager) ||
    (!creator && !acceptedOwner && !collaborator && !manager)
  ) {
    throw new TaskAccessError(
      "You need Access, task ownership, an accepted assignment, or accepted collaboration to edit this task. Completion, reopening, and deletion require ownership or Access.",
    );
  }
  const key = mutationKey(context);
  if (task.appliedEvents?.includes(key)) return { task, updated: false };
  const replacements = patch.set ?? {};
  const clears = new Set(patch.clear ?? []);
  const defaults: Record<ClearField, unknown> = {
    links: [],
    jiraLinks: [],
    githubLinks: [],
    assignees: [],
    description: "",
    phase: "",
    priority: null,
    dueDate: null,
    completed: false,
    viewPerms: ["all"],
    editPerms: ["all"],
  };
  for (const field of clears) {
    if (!Object.hasOwn(defaults, field)) {
      throw new TaskCommandError("A task name cannot be cleared.");
    }
    if (Object.hasOwn(patch, field) || Object.hasOwn(replacements, field)) {
      throw new TaskCommandError("Set, add, or clear each field once per command.");
    }
  }
  for (const field of Object.keys(replacements) as (keyof TaskSet)[]) {
    if (field !== "name" && field !== "owners" && !Object.hasOwn(defaults, field)) {
      throw new TaskCommandError("Choose a supported task field to edit.");
    }
    if (Object.hasOwn(patch, field)) {
      throw new TaskCommandError("Do not combine adding and replacing the same field.");
    }
  }
  if (
    patch.matchPerms &&
    (patch.editPerms !== undefined || replacements.editPerms !== undefined ||
      clears.has("editPerms"))
  ) {
    throw new TaskCommandError("Use perms match without another edit permission change.");
  }
  let assignees = task.assignees;
  if (patch.assignees !== undefined) {
    if (patch.assignees.length && !isTaskAssignees(patch.assignees)) {
      throw new TaskCommandError("Choose people or teams, or use all on its own.");
    }
    const added = patch.assignees.length ? patch.assignees : [context.userId];
    const previous = task.assignmentBased
      ? task.assignees
      : task.teams.includes("all")
      ? ["all"]
      : [...new Set([...task.assignees, ...task.teams])];
    const retained = previous;
    assignees = added.includes("all")
      ? ["all"]
      : [...new Set([...(retained.includes("all") ? [] : retained), ...added])];
  }
  const next: Task = {
    ...task,
    owners: [...new Set([...taskOwners(task), ...patch.owners ?? []])],
    links: [...new Set([...task.links, ...patch.links ?? []])],
    jiraLinks: [...new Set([...task.jiraLinks ?? [], ...patch.jiraLinks ?? []])],
    githubLinks: [...new Set([...task.githubLinks ?? [], ...patch.githubLinks ?? []])],
    assignees,
    description: patch.description === undefined
      ? task.description
      : [task.description, patch.description].filter(Boolean).join("\n\n"),
    priority: patch.priority ?? task.priority,
    dueDate: patch.dueDate === undefined ? task.dueDate : patch.dueDate,
    completed: patch.completed ?? task.completed,
    phase: patch.phase ?? task.phase ?? "",
    ...(patch.viewPerms === undefined
      ? {}
      : { viewPerms: [...new Set(patch.viewPerms)] }),
    ...(patch.editPerms === undefined ? {} : {
      editPerms: patch.editPerms.includes("all") ? ["all"] : [
        ...new Set([
          ...(task.editPerms ?? []).filter((id) => id !== "all"),
          ...patch.editPerms,
        ]),
      ],
    }),
    appliedEvents: [...task.appliedEvents ?? [], key],
    ...(changesBlocks
      ? {
        requestFields: [
          ...new Set([...task.requestFields ?? [], ...patch.requestFields ?? []]),
        ].filter((field) =>
          !patch.unrequestFields?.includes(field) && !patch.block?.includes(field)
        ),
        blockedFields: [
          ...new Set([
            ...task.blockedFields ?? [],
            ...patch.block ?? [],
          ]),
        ].filter((field) =>
          !patch.unblock?.includes(field) && !patch.requestFields?.includes(field)
        ),
      }
      : {}),
  };
  Object.assign(next, replacements);
  next.requestFields = taskRequestFields(next);
  next.owners = [...new Set(next.owners)];
  if (replacements.assignees?.length === 0) next.assignees = [context.userId];
  for (const field of clears) {
    Object.assign(next, { [field]: structuredClone(defaults[field]) });
  }
  next.name = next.name.trim();
  next.assignees = [...new Set(next.assignees)];
  next.links = [...new Set(next.links)];
  if (next.viewPerms !== undefined) next.viewPerms = [...new Set(next.viewPerms)];
  if (next.editPerms !== undefined) next.editPerms = [...new Set(next.editPerms)];
  if (patch.matchPerms) next.editPerms = effectiveTaskViewPerms(next);
  if (next.editPerms) {
    next.editPerms = next.editPerms.filter((id) => !next.owners!.includes(id));
  }
  next.status = next.completed ? "completed" : "open";
  if (next.completed) next.phase = "Complete";
  else if (
    changesCompletion && task.completed && task.phase === "Complete" &&
    patch.phase === undefined && replacements.phase === undefined
  ) next.phase = "";
  const assignmentChanged = patch.assignees !== undefined ||
    replacements.assignees !== undefined || clears.has("assignees");
  if (assignmentChanged) {
    if (!task.assignmentBased) {
      if (next.viewPerms === undefined) next.viewPerms = effectiveTaskViewPerms(task);
      if (next.editPerms === undefined) next.editPerms = effectiveTaskViewPerms(task);
    }
    next.assignmentBased = true;
    next.teams = next.assignees.filter((id) => /^S/.test(id) || id === "all");
  }
  validate(next);
  if (replacements.name !== undefined) {
    const duplicate = (await repository.list(access)).find((candidate) =>
      candidate.id !== task.id && !candidate.deleted &&
      canAccessTask(candidate, access) &&
      candidate.name.trim().toLocaleLowerCase("en-GB") ===
        next.name.toLocaleLowerCase("en-GB")
    );
    if (duplicate) throw new TaskNameConflictError(duplicate);
  }
  const before = new Set([...task.assignees, ...task.teams]);
  const newlyAssigned = !assignmentChanged
    ? []
    : next.assignees.filter((id) => !before.has(id));
  next.assignmentResponses = clears.has("assignees")
    ? {}
    : { ...task.assignmentResponses };
  for (const id of newlyAssigned) {
    if (id !== "all") {
      next.assignmentResponses[id] = {
        status: "pending",
        returnTo: delegationReturnPath(task, context.userId, id),
      };
    }
  }
  next.assignmentEvents = { ...task.assignmentEvents, [key]: newlyAssigned };
  const changedPrincipals =
    [...new Set([...task.assignees, ...task.teams])].sort().join() !==
      [...next.assignees].sort().join();
  let finalTask = next;
  if (assignmentChanged && changedPrincipals) {
    try {
      finalTask = patch.assignees !== undefined && replacements.assignees === undefined &&
          !clears.has("assignees") && task.assignmentTree &&
          ["delegated", "accepted"].includes(
            task.assignmentTree.nodes[task.assignmentTree.rootId].status,
          ) &&
          !next.assignees.includes("all")
        ? addAssignmentTreeTargets(next, newlyAssigned, context)
        : resetAssignmentTree(next, context);
    } catch (error) {
      if (error instanceof AssignmentTreeError) throw new TaskCommandError(error.message);
      throw error;
    }
  }
  if (assignmentChanged) {
    const direct = patch.assignees !== undefined
      ? (!patch.assignees.length || patch.assignees.includes(context.userId))
      : replacements.assignees !== undefined &&
        (!replacements.assignees.length ||
          replacements.assignees.includes(context.userId));
    finalTask = autoAcceptSelfAssignment(finalTask, context, direct);
  }
  if (persist) await repository.save(finalTask);
  return { task: finalTask, updated: true };
}

async function deleteTaskUnlocked(
  task: Task,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<Task> {
  if (context.userId !== access.userId || !canManageTask(task, access)) {
    throw new TaskAccessError("You need view and edit permission to delete this task.");
  }
  const next = deletedTask(task, context.userId);
  await repository.delete(next);
  return next;
}

export type AssignmentDecision = {
  kind: "accept" | "reject" | "delegate";
  assignees?: string[];
  note?: string;
  invitationKeys?: string[];
};

async function respondToAssignmentUnlocked(
  task: Task,
  decision: AssignmentDecision,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<{ task: Task; updated: boolean }> {
  if (context.userId !== access.userId || !canAccessTask(task, access)) {
    throw new TaskAccessError("This assignment is not available to you.");
  }
  const key = mutationKey(context);
  if (task.appliedEvents?.includes(key)) return { task, updated: false };
  if (task.completed) {
    throw new TaskCommandError(
      "This task is completed. Reopen it before responding to assignments.",
    );
  }
  if (decision.kind === "delegate" && !canDelegateTask(task, access)) {
    throw new TaskAccessError("You must be a current assignee to delegate this task.");
  }
  try {
    const transitioned = transitionAssignmentTree(task, decision, context);
    if (transitioned) {
      validate(transitioned);
      await repository.save(transitioned);
      return { task: transitioned, updated: true };
    }
  } catch (error) {
    if (error instanceof AssignmentTreeError) throw new TaskCommandError(error.message);
    throw error;
  }
  if (decision.invitationKeys?.length) {
    throw new TaskCommandError("This invitation has been replaced. List the task again.");
  }
  const previous = task.assignmentBased
    ? task.assignees
    : task.teams.includes("all")
    ? ["all"]
    : [...new Set([...task.assignees, ...task.teams])];
  const respondingTeams = previous.filter((id) =>
    /^S/.test(id) && access.teamIds.includes(id)
  );
  const assigned = previous.includes(access.userId) || previous.includes("all") ||
    respondingTeams.length > 0;
  if (!assigned) throw new TaskAccessError("You are no longer assigned this task.");
  if (!["accept", "reject", "delegate"].includes(decision.kind)) {
    throw new TaskCommandError("Choose accept, reject, or delegate.");
  }
  if (
    decision.note !== undefined &&
    (typeof decision.note !== "string" || decision.note.length > 2000)
  ) {
    throw new TaskCommandError("Keep the delegation note to 2,000 characters or fewer.");
  }
  const note = decision.kind === "delegate" ? decision.note?.trim() : undefined;
  const replacesTeams = decision.kind !== "reject" && respondingTeams.length > 0;
  let assignees = replacesTeams
    ? previous.filter((id) => !respondingTeams.includes(id))
    : [...previous];
  const returnPath = assignmentReturnPath(
    task,
    previous.includes(access.userId) ? [access.userId] : respondingTeams,
  ).filter((id) => id !== access.userId);
  const returnedTo = decision.kind === "reject" ? returnPath[0] : undefined;
  if (decision.kind === "accept" && replacesTeams) {
    assignees = [...new Set([...assignees, access.userId])];
  }
  if (decision.kind === "reject" || decision.kind === "delegate") {
    assignees = assignees.filter((id) => id !== access.userId);
  }
  if (returnedTo) {
    assignees = [
      ...new Set([...(assignees.includes("all") ? [] : assignees), returnedTo]),
    ];
  }
  if (decision.kind === "delegate") {
    if (!canDelegateTask(task, access)) {
      throw new TaskAccessError(
        "You need view and edit permission to delegate this task.",
      );
    }
    if (
      !isTaskAssignees(decision.assignees) || !decision.assignees.length ||
      decision.assignees.includes("all")
    ) {
      throw new TaskCommandError("Choose one or more people or teams to delegate to.");
    }
    if (decision.assignees.includes(access.userId)) {
      throw new TaskCommandError("Choose another person or team to delegate to.");
    }
    if (assignees.includes("all")) assignees = [];
    assignees = [...new Set([...assignees, ...decision.assignees])];
  }
  const changesAssignments = decision.kind !== "accept" || replacesTeams;
  const next: Task = {
    ...task,
    assignmentResponses: {
      ...task.assignmentResponses,
      [access.userId]: {
        status: decision.kind === "accept"
          ? "accepted"
          : decision.kind === "reject"
          ? "rejected"
          : "delegated",
        ...(decision.kind === "delegate" ? { delegatedTo: decision.assignees } : {}),
        returnTo: returnPath,
      },
      ...Object.fromEntries(
        (decision.assignees ?? []).map((id) => [id, {
          status: "pending" as const,
          ...(note ? { note } : {}),
          returnTo: [...new Set([access.userId, ...returnPath])].filter((parent) =>
            parent !== id
          ),
        }]),
      ),
      ...(returnedTo
        ? {
          [returnedTo]: {
            status: "pending" as const,
            returnTo: returnPath.slice(1),
            returnedBy: access.userId,
          },
        }
        : {}),
    },
    assignees,
    ...(changesAssignments && !task.assignmentBased
      ? {
        assignmentBased: true,
        viewPerms: task.viewPerms ?? effectiveTaskViewPerms(task),
        editPerms: task.editPerms ?? effectiveTaskViewPerms(task),
      }
      : {}),
    ...(changesAssignments
      ? { teams: assignees.filter((id) => /^S/.test(id) || id === "all") }
      : {}),
    appliedEvents: [...task.appliedEvents ?? [], key],
    assignmentEvents: {
      ...task.assignmentEvents,
      [key]: returnedTo
        ? [returnedTo]
        : decision.kind === "delegate"
        ? assignees.filter((id) =>
          !task.assignees.includes(id) && !task.teams.includes(id)
        )
        : [],
    },
  };
  validate(next);
  await repository.save(next);
  return { task: next, updated: true };
}

async function freshTaskMutation<T>(
  task: Task,
  repository: TaskRepository,
  mutate: (current: Task) => Promise<T>,
): Promise<T> {
  return await withKeyLock(task.id, async () => {
    const current = await repository.findById(task.id);
    if (!current) throw new TaskCommandError("This task is no longer available.");
    return await mutate(current);
  });
}

export async function updateTask(
  task: Task,
  patch: TaskPatch,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<{ task: Task; updated: boolean }> {
  const mutate = () =>
    freshTaskMutation(
      task,
      repository,
      (current) => updateTaskUnlocked(current, patch, context, repository, access),
    );
  return patch.set?.name !== undefined
    ? await withKeyLock("task-names", mutate)
    : await mutate();
}

export async function deleteTask(
  task: Task,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<Task> {
  return await freshTaskMutation(
    task,
    repository,
    (current) => deleteTaskUnlocked(current, context, repository, access),
  );
}

export async function respondToAssignment(
  task: Task,
  decision: AssignmentDecision,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<{ task: Task; updated: boolean }> {
  return await freshTaskMutation(
    task,
    repository,
    (current) =>
      respondToAssignmentUnlocked(current, decision, context, repository, access),
  );
}

function soonWindow(now: Date): { start: string; end: string } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((item) => item.type === type)!.value;
  const start = `${part("year")}-${part("month")}-${part("day")}`;
  const end = new Date(`${start}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 3);
  return { start, end: end.toISOString().slice(0, 10) };
}

export async function listTasks(
  query: TaskQuery,
  access: TaskAccess,
  repository: TaskRepository,
  now = new Date(),
): Promise<Task[]> {
  const dueWindow = query.kind === "filters" && query.soon ? soonWindow(now) : undefined;
  return (await repository.list(access)).filter((task) => {
    if (!canAccessTask(task, access)) return false;
    if (task.completed !== (query.completed ?? false)) return false;
    switch (query.kind) {
      case "all":
        return true;
      case "collaborator":
        return task.participation?.collaborators[access.userId]?.status === "accepted";
      case "number":
        return task.number === query.number;
      case "name":
        return task.name.toLocaleLowerCase("en-GB") ===
          query.name.toLocaleLowerCase("en-GB");
      case "assignee":
        return task.assignees.includes(query.userId);
      case "priority":
        return task.priority === query.priority;
      case "due":
        return task.dueDate === query.dueDate;
      case "team":
        return task.teams.includes(query.teamId);
      case "completed":
        return task.completed === query.completed;
      case "filters": {
        const matchesTarget = !query.targets?.length || query.targets.some((target) => {
          switch (target.kind) {
            case "me":
              return task.assignees.includes(access.userId) ||
                [...task.assignees, ...task.teams].some((id) =>
                  /^S/.test(id) && access.teamIds.includes(id)
                );
            case "user":
              return task.assignees.includes(target.userId);
            case "team":
              return task.teams.includes(target.teamId);
            case "my-teams":
              return task.teams.some((team) => access.teamIds.includes(team));
          }
        });
        return matchesTarget &&
          (query.priority === undefined || task.priority === query.priority) &&
          (query.dueDate === undefined || task.dueDate === query.dueDate) &&
          (!dueWindow || (task.dueDate !== null && task.dueDate >= dueWindow.start &&
            task.dueDate <= dueWindow.end));
      }
    }
  }).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt) || a.messageTs.localeCompare(b.messageTs) ||
    a.channelId.localeCompare(b.channelId)
  );
}

export class TaskNameConflictError extends TaskCommandError {
  constructor(readonly task: Task) {
    super("A task with this name already exists.");
  }
}
