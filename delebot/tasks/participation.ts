import type { TaskPatch } from "./commands.ts";
import { withKeyLock } from "./mutation.ts";
import { deletedTask } from "./lifecycle.ts";
import {
  canAccessTask,
  canManageTask,
  effectiveTaskViewPerms,
  isTaskAssignees,
  isTaskOwner,
  taskOwners,
  taskRequestFields,
} from "./access.ts";
import { type Task, TASK_FIELDS, type TaskAccess, type TaskField } from "./models.ts";
import type { TaskRepository } from "./repository.ts";
import {
  mutationKey,
  TaskAccessError,
  TaskCommandError,
  type TaskContext,
  updateTaskUnlocked,
} from "./service.ts";

export interface CollaborationInvitation {
  status: "pending" | "accepted" | "rejected" | "cancelled";
  invitedBy: string;
  eventKey: string;
  rejectionNote?: string;
}

export interface TaskMessageReference {
  channelId: string;
  messageTs: string;
  userId: string;
  threadTs?: string;
  renderedText?: string;
}

export interface TaskActionRequest {
  kind: "complete" | "incomplete" | "delete";
  requestedBy: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  eventKey: string;
  resolvedBy?: string;
  rejectionNote?: string;
  confirmations?: TaskMessageReference[];
}

export interface TaskFieldRequest {
  requestedBy: string;
  fields: TaskField[];
  status: "pending" | "approved" | "rejected" | "cancelled";
  eventKey: string;
  patch?: TaskPatch;
  resolvedBy?: string;
  rejectionNote?: string;
  confirmations?: TaskMessageReference[];
}

export interface ParticipationDelivery {
  kind: "collaboration" | "approval" | "field";

  recipients: string[];
  reference: string;
  deliveries?: Record<string, ParticipationBinding>;
  workspaceId?: string;
  confirmations?: TaskMessageReference[];
}

export interface ParticipationBinding {
  id: string;
  executionId: string;
  status: "pending" | "accepted" | "rejected" | "approved" | "cancelled";
  channelId?: string;
  messageTs?: string;
  contextSaved?: boolean;
  renderedText?: string;
  messageRemoved?: boolean;
}

export interface TaskParticipation {
  collaborators: Record<string, CollaborationInvitation>;
  requests: Record<string, TaskActionRequest>;
  fieldRequests?: Record<string, TaskFieldRequest>;
  deliveryEvents: Record<string, ParticipationDelivery>;
  completedExecutions?: string[];
}

type ParticipatingTask = Task & { participation?: TaskParticipation };
type MutationResult = {
  task: ParticipatingTask;
  updated: boolean;
  fieldRequestId?: string;
};

const isUser = (value: unknown): value is string =>
  typeof value === "string" && /^[UW][A-Z0-9]+$/.test(value);
const isKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 400;
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseParticipation(value: unknown): TaskParticipation {
  if (
    !record(value) || !record(value.collaborators) || !record(value.requests) ||
    !record(value.deliveryEvents)
  ) {
    throw new Error("Invalid task participation metadata.");
  }
  const fieldRequests = value.fieldRequests === undefined ? {} : value.fieldRequests;
  if (!record(fieldRequests)) throw new Error("Invalid task field requests.");
  for (const [id, entry] of Object.entries(fieldRequests)) {
    if (
      !isKey(id) || !record(entry) || !isUser(entry.requestedBy) ||
      !isKey(entry.eventKey) ||
      !["pending", "approved", "rejected", "cancelled"].includes(
        entry.status as string,
      ) ||
      !Array.isArray(entry.fields) || !entry.fields.length ||
      !entry.fields.every((field) => TASK_FIELDS.includes(field as TaskField)) ||
      new Set(entry.fields).size !== entry.fields.length
    ) throw new Error("Invalid task field request.");
    if (
      (entry.resolvedBy !== undefined && !isUser(entry.resolvedBy)) ||
      (entry.rejectionNote !== undefined &&
        (typeof entry.rejectionNote !== "string" || entry.rejectionNote.length > 2000)) ||
      (entry.patch !== undefined &&
        (!record(entry.patch) ||
          Object.keys(entry.patch).some((key) =>
            ![...TASK_FIELDS, "set", "clear", "matchPerms"].includes(key)
          )))
    ) throw new Error("Invalid field change proposal.");
  }
  if (
    value.completedExecutions !== undefined &&
    (!Array.isArray(value.completedExecutions) ||
      !value.completedExecutions.every(isKey) ||
      new Set(value.completedExecutions).size !== value.completedExecutions.length)
  ) throw new Error("Invalid participation execution state.");
  for (const [id, entry] of Object.entries(value.collaborators)) {
    if (
      !isUser(id) || !record(entry) ||
      !["pending", "accepted", "rejected", "cancelled"].includes(
        entry.status as string,
      ) ||
      !isUser(entry.invitedBy) || !isKey(entry.eventKey) ||
      (entry.rejectionNote !== undefined &&
        (typeof entry.rejectionNote !== "string" || entry.rejectionNote.length > 2000))
    ) {
      throw new Error("Invalid collaboration invitation.");
    }
  }
  for (const [id, entry] of Object.entries(value.requests)) {
    if (
      !isKey(id) || !record(entry) ||
      !["complete", "incomplete", "delete"].includes(entry.kind as string) ||
      !["pending", "approved", "rejected", "cancelled"].includes(
        entry.status as string,
      ) || !isUser(entry.requestedBy) || !isKey(entry.eventKey) ||
      (entry.resolvedBy !== undefined && !isUser(entry.resolvedBy)) ||
      (entry.rejectionNote !== undefined &&
        (typeof entry.rejectionNote !== "string" || entry.rejectionNote.length > 2000))
    ) {
      throw new Error("Invalid task action request.");
    }
  }
  for (
    const entry of [...Object.values(value.requests), ...Object.values(fieldRequests)]
  ) {
    const request = entry as Record<string, unknown>;
    if (
      request.confirmations !== undefined &&
      (!Array.isArray(request.confirmations) ||
        !request.confirmations.every((message) =>
          record(message) && typeof message.channelId === "string" &&
          /^[CDG][A-Z0-9]+$/.test(message.channelId) &&
          typeof message.messageTs === "string" && /^\d+\.\d+$/.test(message.messageTs) &&
          (message.threadTs === undefined ||
            (typeof message.threadTs === "string" &&
              /^\d+\.\d+$/.test(message.threadTs))) &&
          (message.renderedText === undefined ||
            typeof message.renderedText === "string") &&
          isUser(message.userId) && message.userId === request.requestedBy
        ))
    ) throw new Error("Invalid task request confirmation.");
  }
  for (const [id, entry] of Object.entries(value.deliveryEvents)) {
    if (
      !isKey(id) || !record(entry) ||
      !["collaboration", "approval", "field"].includes(entry.kind as string) ||
      !isTaskAssignees(entry.recipients) || !entry.recipients.length ||
      new Set(entry.recipients).size !== entry.recipients.length ||
      !isKey(entry.reference)
    ) {
      throw new Error("Invalid participation delivery event.");
    }
    if (
      entry.workspaceId !== undefined &&
      (typeof entry.workspaceId !== "string" || !/^T[A-Z0-9]+$/.test(entry.workspaceId))
    ) throw new Error("Invalid participation workspace.");
    if (entry.kind === "approval" && !Object.hasOwn(value.requests, entry.reference)) {
      throw new Error("Invalid approval delivery reference.");
    }
    if (entry.kind === "field" && !Object.hasOwn(fieldRequests, entry.reference)) {
      throw new Error("Invalid field request delivery reference.");
    }
    if (
      entry.kind === "collaboration" && entry.recipients.some((user) => !isUser(user))
    ) {
      throw new Error("Invalid collaboration delivery recipients.");
    }
    if (
      entry.confirmations !== undefined &&
      (!Array.isArray(entry.confirmations) ||
        !entry.confirmations.every((message) =>
          record(message) && typeof message.channelId === "string" &&
          /^[CDG][A-Z0-9]+$/.test(message.channelId) &&
          typeof message.messageTs === "string" && /^\d+\.\d+$/.test(message.messageTs) &&
          (message.threadTs === undefined ||
            (typeof message.threadTs === "string" &&
              /^\d+\.\d+$/.test(message.threadTs))) &&
          isUser(message.userId)
        ))
    ) {
      throw new Error("Invalid collaboration confirmation.");
    }
    if (entry.deliveries !== undefined) {
      if (!record(entry.deliveries)) throw new Error("Invalid participation bindings.");
      for (const [user, binding] of Object.entries(entry.deliveries)) {
        if (
          !isUser(user) || !record(binding) || typeof binding.id !== "string" ||
          !/^[a-f0-9-]{36}$/.test(binding.id) || !isKey(binding.executionId) ||
          !["pending", "accepted", "rejected", "approved", "cancelled"].includes(
            binding.status as string,
          ) ||
          (binding.channelId !== undefined &&
            (typeof binding.channelId !== "string" ||
              !/^D[A-Z0-9]+$/.test(binding.channelId))) ||
          (binding.renderedText !== undefined &&
            typeof binding.renderedText !== "string") ||
          (binding.contextSaved !== undefined &&
            typeof binding.contextSaved !== "boolean") ||
          (binding.messageRemoved !== undefined &&
            typeof binding.messageRemoved !== "boolean") ||
          (binding.messageTs !== undefined &&
            (typeof binding.messageTs !== "string" ||
              !/^\d+\.\d{1,6}$/.test(binding.messageTs)))
        ) throw new Error("Invalid participation binding.");
      }
    }
  }
  return {
    ...structuredClone(value) as unknown as TaskParticipation,
    fieldRequests: structuredClone(fieldRequests) as Record<string, TaskFieldRequest>,
  };
}

function metadata(task: ParticipatingTask): TaskParticipation {
  return task.participation
    ? parseParticipation(task.participation)
    : { collaborators: {}, requests: {}, fieldRequests: {}, deliveryEvents: {} };
}

function authorizeViewer(
  task: ParticipatingTask,
  context: TaskContext,
  access: TaskAccess,
): string {
  if (
    !isUser(context.userId) || context.userId !== access.userId ||
    !canAccessTask(task, access)
  ) {
    throw new TaskAccessError("This task is not available to you.");
  }
  return mutationKey(context);
}

export function taskCanCollaborate(task: ParticipatingTask, userId: string): boolean {
  return !task.deleted && !task.completed &&
    (task.assignmentTree
      ? Object.values(task.assignmentTree.nodes).some((node) =>
        node.principalId === userId && node.status === "accepted"
      )
      : task.assignees.includes(userId) &&
        task.assignmentResponses?.[userId]?.status === "accepted");
}

export function isTaskCollaborator(task: ParticipatingTask, userId: string): boolean {
  return task.participation?.collaborators[userId]?.status === "accepted";
}

async function inviteCollaboratorsUnlocked(
  task: ParticipatingTask,
  users: string[],
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<MutationResult> {
  const key = authorizeViewer(task, context, access);
  if (task.appliedEvents?.includes(key)) return { task, updated: false };
  if (!taskCanCollaborate(task, context.userId)) {
    throw new TaskAccessError("Only the accepted assignee can invite collaborators.");
  }
  if (
    !Array.isArray(users) || !users.length || users.length > 20 || !users.every(isUser) ||
    users.includes(context.userId)
  ) {
    throw new TaskCommandError(
      "Choose one or more other people to collaborate, up to 20.",
    );
  }
  const participation = metadata(task);
  const invited = [...new Set(users)].filter((user) =>
    !["pending", "accepted"].includes(participation.collaborators[user]?.status ?? "")
  );
  if (!invited.length) return { task, updated: false };
  for (const user of invited) {
    participation.collaborators[user] = {
      status: "pending",
      invitedBy: context.userId,
      eventKey: key,
    };
  }
  participation.deliveryEvents[key] = {
    kind: "collaboration",
    recipients: invited,
    reference: key,
  };
  const next: ParticipatingTask = {
    ...task,
    participation,
    appliedEvents: [...task.appliedEvents ?? [], key],
  };
  await repository.save(next);
  return { task: next, updated: true };
}

async function respondToCollaborationUnlocked(
  task: ParticipatingTask,
  decision: "accept" | "reject",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  note?: string,
): Promise<MutationResult> {
  const key = authorizeViewer(task, context, access);
  if (task.appliedEvents?.includes(key)) return { task, updated: false };
  if (!["accept", "reject"].includes(decision)) {
    throw new TaskCommandError(
      "Choose accept or reject for the collaboration invitation.",
    );
  }
  const participation = metadata(task);
  const invitation = participation.collaborators[context.userId];
  if (!invitation || invitation.status !== "pending") {
    throw new TaskCommandError(
      "You do not have a pending collaboration invitation for this task.",
    );
  }
  if (!taskCanCollaborate(task, invitation.invitedBy)) {
    throw new TaskAccessError(
      "This collaboration invitation is no longer available because the inviting assignee changed.",
    );
  }
  invitation.status = decision === "accept" ? "accepted" : "rejected";
  if (decision === "reject" && note?.trim()) {
    invitation.rejectionNote = validatedNote(note);
  }
  const next: ParticipatingTask = {
    ...task,
    participation,
    appliedEvents: [...task.appliedEvents ?? [], key],
  };
  await repository.save(next);
  return { task: next, updated: true };
}

export function taskActionApprovers(task: ParticipatingTask): string[] {
  const principals = task.editPerms ??
    effectiveTaskViewPerms({ ...task, viewPerms: undefined });
  return [
    ...new Set([...taskOwners(task), ...(isTaskAssignees(principals) ? principals : [])]),
  ];
}

async function requestTaskFieldsUnlocked(
  task: ParticipatingTask,
  fields: TaskField[],
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  patch?: TaskPatch,
): Promise<MutationResult> {
  const key = authorizeViewer(task, context, access);
  if (task.appliedEvents?.includes(key)) {
    return { task, updated: false, fieldRequestId: key };
  }
  if (
    canManageTask(task, access) &&
    !(fields.includes("owners") && !isTaskOwner(task, access.userId))
  ) {
    throw new TaskCommandError(
      "You already have access to change these fields directly.",
    );
  }
  const requested = [...new Set(fields)];
  if (
    !requested.length || requested.some((field) => !TASK_FIELDS.includes(field)) ||
    requested.some((field) => !taskRequestFields(task).includes(field))
  ) {
    throw new TaskCommandError("Request changes only to fields currently blocked.");
  }
  const recipients =
    (requested.includes("owners") ? taskOwners(task) : taskActionApprovers(task)).filter((
      id,
    ) => id !== "all");
  if (!recipients.length) {
    throw new TaskCommandError(
      "No eligible access holders could be identified for this field request.",
    );
  }
  const participation = metadata(task);
  participation.fieldRequests ??= {};
  if (patch) {
    const resolve = <
      T extends {
        assignees?: string[];
        viewPerms?: string[];
        editPerms?: string[];
        owners?: string[];
      },
    >(value: T): T => ({
      ...value,
      ...(value.owners
        ? { owners: value.owners.map((id) => id === "me" ? context.userId : id) }
        : {}),
      ...(value.assignees
        ? { assignees: value.assignees.length ? value.assignees : [context.userId] }
        : {}),
      ...(value.viewPerms
        ? { viewPerms: value.viewPerms.map((id) => id === "me" ? context.userId : id) }
        : {}),
      ...(value.editPerms
        ? { editPerms: value.editPerms.map((id) => id === "me" ? context.userId : id) }
        : {}),
    });
    patch = { ...resolve(patch), ...(patch.set ? { set: resolve(patch.set) } : {}) };
  }
  const existing = Object.entries(participation.fieldRequests).find(([, request]) =>
    request.requestedBy === context.userId && request.status === "pending" &&
    [...request.fields].sort().join() === [...requested].sort().join() &&
    JSON.stringify(request.patch) === JSON.stringify(patch)
  );
  if (existing) return { task, updated: false, fieldRequestId: existing[0] };
  participation.fieldRequests[key] = {
    requestedBy: context.userId,
    fields: requested,
    ...(patch ? { patch: structuredClone(patch) } : {}),
    status: "pending",
    eventKey: key,
  };
  participation.deliveryEvents[key] = { kind: "field", recipients, reference: key };
  const next: ParticipatingTask = {
    ...task,
    participation,
    appliedEvents: [...task.appliedEvents ?? [], key],
  };
  await repository.save(next);
  return { task: next, updated: true, fieldRequestId: key };
}

export async function requestTaskFields(
  task: ParticipatingTask,
  fields: TaskField[],
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  patch?: TaskPatch,
): Promise<MutationResult> {
  return await freshMutation(
    task,
    repository,
    (current) =>
      requestTaskFieldsUnlocked(current, fields, context, repository, access, patch),
  );
}

async function requestTaskActionUnlocked(
  task: ParticipatingTask,
  kind: "complete" | "incomplete" | "delete",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<MutationResult & { requestId: string }> {
  const key = authorizeViewer(task, context, access);
  const participation = metadata(task);
  if (task.appliedEvents?.includes(key)) {
    return {
      task,
      updated: false,
      requestId: participation.deliveryEvents[key]?.reference ?? key,
    };
  }
  if (!["complete", "incomplete", "delete"].includes(kind)) {
    throw new TaskCommandError("Choose completion or deletion.");
  }
  if (canManageTask(task, access)) {
    throw new TaskCommandError(
      "You already have access to perform this action directly.",
    );
  }
  if (kind === "complete" && task.completed) {
    throw new TaskCommandError("This task is already complete.");
  }
  if (kind === "incomplete" && !task.completed) {
    throw new TaskCommandError("This task is already incomplete.");
  }
  const existing = Object.entries(participation.requests).find(([, request]) =>
    request.kind === kind && request.requestedBy === context.userId &&
    request.status === "pending"
  );
  if (existing) return { task, updated: false, requestId: existing[0] };
  const recipients = taskActionApprovers(task);
  if (!recipients.length || recipients.includes("all")) {
    throw new TaskCommandError(
      "No eligible access holders could be identified. Update the task's access field before requesting this action.",
    );
  }
  participation.requests[key] = {
    kind,
    requestedBy: context.userId,
    status: "pending",
    eventKey: key,
  };
  participation.deliveryEvents[key] = { kind: "approval", recipients, reference: key };
  const next: ParticipatingTask = {
    ...task,
    participation,
    appliedEvents: [...task.appliedEvents ?? [], key],
  };
  await repository.save(next);
  return { task: next, updated: true, requestId: key };
}

async function respondToTaskActionUnlocked(
  task: ParticipatingTask,
  requestId: string,
  decision: "approve" | "reject",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  note?: string,
): Promise<MutationResult> {
  const key = authorizeViewer(task, context, access);
  if (!canManageTask(task, access)) {
    throw new TaskAccessError(
      "Only people in the task's access field can approve or reject this request.",
    );
  }
  if (task.appliedEvents?.includes(key)) return { task, updated: false };
  if (!["approve", "reject"].includes(decision)) {
    throw new TaskCommandError("Choose approve or reject for this request.");
  }
  const participation = metadata(task);
  const request = participation.requests[requestId];
  if (!request || request.status !== "pending") {
    throw new TaskCommandError("That request is no longer pending.");
  }
  request.status = decision === "approve" ? "approved" : "rejected";
  request.resolvedBy = context.userId;
  if (decision === "reject" && note?.trim()) request.rejectionNote = validatedNote(note);
  const next: ParticipatingTask = {
    ...task,
    participation,
    appliedEvents: [...task.appliedEvents ?? [], key],
  };
  if (decision === "approve") {
    if (request.kind === "complete" || request.kind === "incomplete") {
      next.completed = request.kind === "complete";
      next.status = next.completed ? "completed" : "open";
      next.phase = next.completed
        ? "Complete"
        : next.phase === "Complete"
        ? ""
        : next.phase;
    } else {
      next.deleted = true;
      next.deletedBy = context.userId;
    }
    for (const other of Object.values(participation.requests)) {
      if (other.status !== "pending") continue;
      if (other.kind === request.kind) {
        other.status = "approved";
        other.resolvedBy = context.userId;
      } else if (next.deleted) {
        other.status = "cancelled";
        other.resolvedBy = context.userId;
      }
    }
  }
  const saved = next.deleted ? deletedTask(next, context.userId) : next;
  await repository.save(saved);
  return { task: saved, updated: true };
}

async function freshMutation<T>(
  task: ParticipatingTask,
  repository: TaskRepository,
  mutate: (current: ParticipatingTask) => Promise<T>,
): Promise<T> {
  return await withKeyLock(task.id, async () => {
    const current = await repository.findById(task.id);
    if (!current) throw new TaskCommandError("This task is no longer available.");
    return await mutate(current);
  });
}

export async function closeTaskRequests(
  task: Task,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<MutationResult & { closed: number }> {
  return await freshMutation(task, repository, async (current) => {
    const key = authorizeViewer(current, context, access);
    if (current.appliedEvents?.includes(key)) {
      return { task: current, updated: false, closed: 0 };
    }
    const next = structuredClone(current);
    let closed = 0;
    const existedAtClose = (eventKey: string) => {
      const timestamp = /:(\d+\.\d+)$/.exec(eventKey)?.[1];
      return !timestamp || Number(timestamp) <= Number(context.messageTs);
    };
    for (
      const request of [
        ...Object.values(next.participation?.requests ?? {}),
        ...Object.values(next.participation?.fieldRequests ?? {}),
      ]
    ) {
      if (
        request.requestedBy !== context.userId || request.status !== "pending" ||
        !existedAtClose(request.eventKey)
      ) {
        continue;
      }
      request.status = "cancelled";
      request.resolvedBy = context.userId;
      closed++;
    }
    for (const invitation of Object.values(next.participation?.collaborators ?? {})) {
      if (
        invitation.invitedBy !== context.userId || invitation.status !== "pending" ||
        !existedAtClose(invitation.eventKey)
      ) {
        continue;
      }
      invitation.status = "cancelled";
      closed++;
    }
    if (closed) {
      next.appliedEvents = [...next.appliedEvents ?? [], key];
      await repository.save(next);
    }
    return { task: next, updated: closed > 0, closed };
  });
}

export async function inviteCollaborators(
  task: ParticipatingTask,
  users: string[],
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<MutationResult> {
  return await freshMutation(
    task,
    repository,
    (current) => inviteCollaboratorsUnlocked(current, users, context, repository, access),
  );
}

export async function respondToCollaboration(
  task: ParticipatingTask,
  decision: "accept" | "reject",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  invitationEventKey?: string,
  note?: string,
): Promise<MutationResult> {
  return await freshMutation(task, repository, (current) => {
    if (
      invitationEventKey &&
      current.participation?.collaborators[access.userId]?.eventKey !== invitationEventKey
    ) throw new TaskCommandError("This collaboration invitation has been replaced.");
    return respondToCollaborationUnlocked(
      current,
      decision,
      context,
      repository,
      access,
      note,
    );
  });
}

export async function requestTaskAction(
  task: ParticipatingTask,
  kind: "complete" | "incomplete" | "delete",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
): Promise<MutationResult & { requestId: string }> {
  return await freshMutation(
    task,
    repository,
    (current) => requestTaskActionUnlocked(current, kind, context, repository, access),
  );
}

export async function respondToTaskAction(
  task: ParticipatingTask,
  requestId: string,
  decision: "approve" | "reject",
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  note?: string,
): Promise<MutationResult> {
  return await freshMutation(
    task,
    repository,
    (current) =>
      respondToTaskActionUnlocked(
        current,
        requestId,
        decision,
        context,
        repository,
        access,
        note,
      ),
  );
}

export async function rememberRequestConfirmation(
  task: Task,
  requestId: string,
  message: TaskMessageReference,
  repository: TaskRepository,
): Promise<Task> {
  return await freshMutation(task, repository, async (current) => {
    const participation = metadata(current);
    const request = participation.requests[requestId];
    if (!request || request.requestedBy !== message.userId) {
      throw new TaskCommandError("This request confirmation is not available.");
    }
    request.confirmations ??= [];
    if (
      !request.confirmations.some((entry) =>
        entry.channelId === message.channelId && entry.messageTs === message.messageTs
      )
    ) request.confirmations.push(message);
    const next = { ...current, participation };
    await repository.save(next);
    return next;
  });
}

export async function rememberCollaborationConfirmation(
  task: Task,
  eventKey: string,
  message: TaskMessageReference,
  repository: TaskRepository,
): Promise<Task> {
  return await freshMutation(task, repository, async (current) => {
    const participation = metadata(current);
    const delivery = participation.deliveryEvents[eventKey];
    if (
      delivery?.kind !== "collaboration" ||
      !delivery.recipients.every((user) =>
        participation.collaborators[user]?.eventKey === eventKey &&
        participation.collaborators[user]?.invitedBy === message.userId
      )
    ) {
      throw new TaskCommandError("This collaboration confirmation is not available.");
    }
    delivery.confirmations ??= [];
    if (
      !delivery.confirmations.some((entry) =>
        entry.channelId === message.channelId && entry.messageTs === message.messageTs
      )
    ) delivery.confirmations.push(message);
    const next = { ...current, participation };
    await repository.save(next);
    return next;
  });
}

function validatedNote(note: string): string {
  if (typeof note !== "string" || note.trim().length > 2000) {
    throw new TaskCommandError(
      "Keep the rejection message to 2,000 characters or fewer.",
    );
  }
  return note.trim();
}

export async function respondToTaskFields(
  task: Task,
  requestId: string,
  approve: boolean,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  note?: string,
): Promise<MutationResult> {
  return await freshMutation(task, repository, async (current) => {
    authorizeViewer(current, context, access);
    if (!canManageTask(current, access)) {
      throw new TaskAccessError("You need Access to respond to field changes.");
    }
    const request = current.participation?.fieldRequests?.[requestId];
    if (!request) {
      throw new TaskCommandError("This field request is no longer available.");
    }
    if (request.fields.includes("owners") && !isTaskOwner(current, access.userId)) {
      throw new TaskAccessError(
        "Only a task owner can approve or reject ownership requests.",
      );
    }
    if (request.status !== "pending") return { task: current, updated: false };
    let next = structuredClone(current);
    if (approve && request.patch) {
      next = (await updateTaskUnlocked(
        next,
        request.patch,
        context,
        repository,
        access,
        false,
      )).task;
    }
    const resolved = next.participation!.fieldRequests![requestId];
    resolved.status = approve ? "approved" : "rejected";
    resolved.resolvedBy = context.userId;
    if (!approve && note?.trim()) resolved.rejectionNote = validatedNote(note);
    await repository.save(next);
    return { task: next, updated: true };
  });
}

export async function rememberFieldConfirmation(
  task: Task,
  requestId: string,
  message: TaskMessageReference,
  repository: TaskRepository,
): Promise<Task> {
  return await freshMutation(task, repository, async (current) => {
    const request = current.participation?.fieldRequests?.[requestId];
    if (!request || request.requestedBy !== message.userId) {
      throw new TaskCommandError("This field request is no longer available.");
    }
    request.confirmations ??= [];
    if (
      !request.confirmations.some((item) =>
        item.channelId === message.channelId && item.messageTs === message.messageTs
      )
    ) request.confirmations.push(message);
    await repository.save(current);
    return current;
  });
}
