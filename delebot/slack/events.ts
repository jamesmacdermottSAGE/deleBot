import { TaskLockTimeoutError } from "../tasks/mutation.ts";
import { isSlackConnectionFailure } from "./retry.ts";
import { assignmentNoticeKeys } from "./assignment_updates.ts";
import { changesOnlyRestrictions, describeTaskChanges } from "./task_changes.ts";
import { validateHumanRecipients } from "./recipients.ts";
import { deliveryFailureText, storageFailureText } from "./errors.ts";
import { delegationEndpoint } from "./delegation_dispatch.ts";
import {
  assignmentViewClosedHandler,
  productionDependencies,
  runQueuedAssignmentAction,
  runQueuedDelegation,
} from "./actions.ts";
import type { AssignmentSubmission } from "./actions.ts";
import { DefineFunction, Schema, SlackFunction } from "deno-slack-sdk/mod.ts";
import {
  maintenanceDependencies,
  type MessageMaintenance,
  messageMaintenance,
  runMaintenance,
} from "./maintenance.ts";
import { taskAccessLoader } from "./access_context.ts";
import {
  canManageTask,
  isTaskOwner,
  taskReferencedTeamIds,
  taskRequestFields,
} from "../tasks/access.ts";
import { taskOwners } from "../tasks/access.ts";
import {
  closeTaskRequests,
  inviteCollaborators,
  rememberCollaborationConfirmation,
  rememberFieldConfirmation,
  rememberRequestConfirmation,
  requestTaskAction,
  requestTaskFields,
  respondToCollaboration,
  respondToTaskAction,
} from "../tasks/participation.ts";
import {
  collaborationStatusText,
  fieldRequestStatusText,
  handleParticipationAction,
  notifyParticipation,
  PARTICIPATION_ACTION_IDS,
  PARTICIPATION_REJECT_VIEW,
  participationBlockActionHandler,
  type ParticipationClient,
  participationViewSubmissionHandler,
  requestStatusText,
} from "./participation_messages.ts";
import { type TaskDisplays, taskDisplays } from "./task_displays.ts";
import { type DmContexts, expandTeamHandles, SlackDmContexts } from "./dm_context.ts";
import type { TaskAccess } from "../tasks/models.ts";
import { type Task, TASK_FIELDS } from "../tasks/models.ts";
import type { TaskContext } from "../tasks/service.ts";

async function resolveDmTarget(
  number: number | undefined,
  context: TaskContext,
  repository: TaskRepository,
  access: TaskAccess,
  conversations?: DmContexts,
  key = "latest",
  allowDeleted = false,
) {
  if (number === undefined && conversations) {
    const personal = await conversations.get(context.channelId, key, context.userId);
    const ids = personal.length || key === "latest"
      ? personal
      : await conversations.get(context.channelId, key, "*");
    if (ids.length > 1) {
      throw new TaskCommandError(
        "Several tasks were shown. Use a task number, e.g. 123 complete, or use ls task Name to select one.",
      );
    }
    if (ids.length === 1) {
      const task = await repository.findById(ids[0]);
      if (
        !task || !canAccessTask(allowDeleted ? { ...task, deleted: false } : task, access)
      ) {
        throw new TaskCommandError(
          "That task is no longer available to you. List your tasks again.",
        );
      }
      return task;
    }
  }
  return await resolveTaskForUpdate(number, context, repository, access, allowDeleted);
}
import {
  parseTaskCommand,
  TASK_CREATE_USAGE,
  TASK_LIST_USAGE,
} from "../tasks/commands.ts";
import {
  SlackTaskRepository,
  TaskReferenceError,
  type TaskRepository,
  TaskStorageError,
} from "../tasks/repository.ts";
import {
  createTask,
  deleteTask,
  listTasks,
  mutationKey,
  resolveTaskForUpdate,
  respondToAssignment,
  TaskAccessError,
  TaskCommandError,
  TaskNameConflictError,
  updateTask,
} from "../tasks/service.ts";
import {
  type MessageBlocks,
  type NotificationClient,
  type NotificationContext,
  type NotificationStore,
  notifyTaskAssignments,
  SlackNotificationStore,
} from "./notifications.ts";
import {
  formatTask,
  formatTaskRestrictions,
  GREETING,
  replyBlocks,
  separatedSections,
  splitPrivateReply,
  splitTaskReply,
  taskTitle,
  UNKNOWN_COMMAND,
} from "./messages.ts";
import {
  membershipHelp,
  SlackTeamDirectory,
  type TeamDirectory,
  type TeamSnapshot,
} from "./teams.ts";
import { resolveWorkspace, type WorkspaceClient } from "./workspace.ts";
import { canAccessTask, isPublicTask } from "../tasks/access.ts";
import {
  ASSIGNMENT_ACTION_IDS,
  ASSIGNMENT_DELEGATE_VIEW,
  assignmentBlockActionHandler,
  assignmentViewSubmissionHandler,
} from "./actions.ts";

export interface MessageEvent {
  channel_id: string;
  channel_type: string;
  user_id: string;
  message_ts: string;
  text?: string;
  thread_ts?: string | null;
  bot_id?: string;
  subtype?: string;
}

interface ApiResult {
  ok: boolean;
  error?: string;
}

export interface MessageClient extends WorkspaceClient {
  conversations: WorkspaceClient["conversations"] & {
    open(args: { users: string }): Promise<ApiResult & { channel?: { id?: string } }>;
  };
  auth: { test(): Promise<ApiResult & { user_id?: string }> };
  users: {
    info(args: { user: string }): Promise<
      ApiResult & {
        user?: {
          is_bot?: boolean;
          is_app_user?: boolean;
          team_id?: string;
          enterprise_user?: { teams?: string[] };
        };
      }
    >;
  };
  chat: {
    postEphemeral(args: {
      channel: string;
      user: string;
      text: string;
      thread_ts: string;
    }): Promise<ApiResult & { message_ts?: string }>;
    postMessage(args: {
      channel: string;
      text: string;
      blocks?: MessageBlocks;
      thread_ts?: string;
      unfurl_links: boolean;
      unfurl_media: boolean;
    }): Promise<ApiResult & { ts?: string }>;
  };
}

export type MessageResult =
  | { outputs: { ignored: boolean; reply_ts?: string }; interactive?: boolean }
  | { error: string; interactive?: boolean };

export async function handleMessage(
  event: MessageEvent,
  client: MessageClient,
  repository?: TaskRepository,
  teamDirectory?: TeamDirectory,
  notifications?: {
    client: NotificationClient;
    store: NotificationStore;
    context?: NotificationContext;
  },
  dmContexts?: DmContexts,
  displays?: TaskDisplays,
  maintenance?: MessageMaintenance,
): Promise<MessageResult> {
  const ignored = { outputs: { ignored: true } };
  if (event.bot_id || event.subtype || !event.user_id || !event.message_ts) {
    return ignored;
  }
  const isDm = event.channel_type === "dm" || event.channel_type === "im";
  const isChannel = event.channel_type === "public" || event.channel_type === "private";
  if (!isDm && !isChannel) return ignored;

  const identity = await client.auth.test();
  if (!identity.ok || !identity.user_id) {
    return {
      error: `Cannot identify DeleBot: ${identity.error ?? "missing_bot_identity"}`,
    };
  }
  if (event.user_id === identity.user_id) return ignored;
  if (!isDm && !(event.text ?? "").includes(`<@${identity.user_id}>`)) return ignored;
  const sender = await client.users.info({ user: event.user_id });
  if (!sender.ok || !sender.user) {
    return { error: `Cannot check message sender: ${sender.error ?? "missing_user"}` };
  }
  if (sender.user.is_bot || sender.user.is_app_user) return ignored;

  const rawText = (event.text ?? "").trim();
  const botMention = `<@${identity.user_id}>`;
  let text = rawText.startsWith(botMention)
    ? rawText.slice(botMention.length).trim()
    : rawText;
  let teamMenu: string | undefined;
  if (teamDirectory && (/^teams\s*$/i.test(text) || /(^|\s)@[a-z0-9_-]+/i.test(text))) {
    try {
      const workspace = await resolveWorkspace(client, event.channel_id, sender.user);
      const snapshot = await teamDirectory.load(
        event.user_id,
        workspace,
        await repository?.referencedTeamIds() ?? [],
        true,
      );
      text = expandTeamHandles(text, snapshot.teamNames);
      if (/^teams\s*$/i.test(text)) {
        teamMenu = Object.values(snapshot.teamNames).length
          ? `👥 *Teams*\n\n${
            [...new Set(Object.values(snapshot.teamNames))].map((name) =>
              `• @${name.replace(/^@/, "")}`
            ).join("\n")
          }\n\nType a handle directly, e.g. \`assign @alphateam\` or \`ls @alphateam\`.`
          : "No team handles were returned by Slack for this workspace.";
      }
    } catch {
      teamMenu = "I couldn't load team handles. Please try again shortly.";
    }
  }
  const command = parseTaskCommand(text);
  const directReply = /^(?:ls(?:\s|$|<@|@)|tasks\s+ls(?:\s|$))/i.test(text);
  const context: TaskContext = {
    channelId: event.channel_id,
    messageTs: event.message_ts,
    userId: event.user_id,
    threadTs: event.thread_ts || event.message_ts,
  };
  let privateReply = false;
  let interactive = false;
  let deliveryStopped = false;
  let shownTaskIds: string[] | undefined;
  let replyTaskIds: string[][] | undefined;
  let changedTask: Task | undefined;
  let identifiedTask: Task | undefined;
  let includeTaskIdentity = true;
  let requestConfirmationId: string | undefined;
  let fieldConfirmationId: string | undefined;
  let approvalResponseId: string | undefined;
  let listedTasks: Task[] = [];
  let threadList = false;
  let updateNotice: string | undefined;
  let deletionNotified = false;
  let replies = [text ? UNKNOWN_COMMAND : GREETING];
  let hasTaskCards = false;
  let replyWorkspaceId: string | undefined;
  if (teamMenu) {
    replies = [teamMenu];
  } else if (command.kind === "space") {
    replies = [
      isDm ? "⠀\n".repeat(160) + "⠀" : "Use `space` in your direct message with DeleBot.",
    ];
  } else if (command.kind === "close") {
    if (!repository || !teamDirectory || !notifications) {
      replies = ["Request withdrawal is not configured."];
    } else {
      try {
        const workspace = await resolveWorkspace(client, event.channel_id, sender.user);
        const snapshot = await teamDirectory.load(
          event.user_id,
          workspace,
          await repository.referencedTeamIds(),
          true,
        );
        let closed = 0, failed = 0;
        for (const task of await repository.list(snapshot.access)) {
          if (task.deleted || !task.participation) continue;
          const result = await closeTaskRequests(
            task,
            context,
            repository,
            snapshot.access,
          );
          closed += result.closed;
          const delivery = await notifyParticipation(
            result.task,
            workspace,
            notifications.client as ParticipationClient,
            notifications.context ?? {},
            repository,
          );
          failed += delivery.failed.length;
        }
        replies = [
          closed
            ? `↩️ Withdrew ${closed} open request${closed === 1 ? "" : "s"}.`
            : "You have no open requests to withdraw.",
        ];
        if (failed) {
          replies.push(
            "Some withdrawn request messages could not be removed. They are closed; run close again to retry cleanup.",
          );
        }
      } catch (error) {
        replies = [
          error instanceof TaskAccessError || error instanceof TaskCommandError
            ? error.message
            : "I couldn't finish withdrawing your requests. Run close again; closed requests stay withdrawn.",
        ];
      }
    }
  } else if (command.kind === "help") {
    replies = [
      command.topic === "create"
        ? TASK_CREATE_USAGE
        : command.topic === "list"
        ? TASK_LIST_USAGE
        : GREETING,
    ];
  } else if (command.kind === "error") {
    replies = [command.message];
  } else if (
    command.kind === "create" || command.kind === "list" || command.kind === "update" ||
    command.kind === "delete" || command.kind === "response" ||
    command.kind === "print" || command.kind === "restrictions" ||
    command.kind === "collaborate" || command.kind === "collaboration-response" ||
    command.kind === "approval-response" || command.kind === "field-request"
  ) {
    if (!repository || !teamDirectory) {
      return { error: "Task storage and team membership must be configured." };
    }
    let membershipWarning: string | undefined;
    let workspaceId: string | undefined;
    try {
      let snapshot: TeamSnapshot = {
        access: { userId: event.user_id, teamIds: [] },
        knownTeamIds: [],
        teamNames: {},
      };
      const patch = command.kind === "create" || command.kind === "update"
        ? command.patch
        : undefined;
      const selectedTeams = [
        ...new Set([
          ...patch?.assignees ?? [],
          ...patch?.viewPerms ?? [],
          ...patch?.editPerms ?? [],
          ...patch?.set?.assignees ?? [],
          ...patch?.set?.viewPerms ?? [],
          ...patch?.set?.editPerms ?? [],
          ...(command.kind === "response" ? command.decision.assignees ?? [] : []),
        ].filter((id) => /^S/.test(id))),
      ];
      let targetReferences: string[] | undefined;
      if (
        command.kind !== "create" && command.kind !== "list" &&
        command.number === undefined
      ) {
        const key = event.thread_ts || (isDm ? "latest" : event.message_ts);
        const personal = await dmContexts?.get(context.channelId, key, context.userId) ??
          [];
        const ids = personal.length || key === "latest"
          ? personal
          : await dmContexts?.get(context.channelId, key, "*") ?? [];
        const candidates = ids.length === 1
          ? [await repository.findById(ids[0])]
          : ids.length
          ? []
          : await repository.findInThread(context.channelId, context.threadTs!);
        if (candidates.length === 1 && candidates[0]) {
          targetReferences = taskReferencedTeamIds(candidates[0]);
        }
      }
      const skipTeams = command.kind === "create"
        ? !selectedTeams.length
        : command.kind === "list" && command.query.kind === "team" &&
          command.query.teamId === "all";
      if (!skipTeams) {
        try {
          const references = command.kind === "create" ? selectedTeams : [
            ...targetReferences ?? await repository.referencedTeamIds(),
            ...selectedTeams,
            ...(command.kind === "list" && command.query.kind === "team"
              ? [command.query.teamId]
              : []),
            ...(command.kind === "list" && command.query.kind === "filters"
              ? command.query.targets?.flatMap((target) =>
                target.kind === "team" ? [target.teamId] : []
              ) ?? []
              : []),
          ];
          if (references.length) {
            workspaceId = await resolveWorkspace(client, event.channel_id, sender.user);
            snapshot = await teamDirectory.load(event.user_id, workspaceId, references);
          }
        } catch (error) {
          membershipWarning = error instanceof TaskReferenceError
            ? "I couldn't read the teams attached to saved tasks."
            : `I couldn't verify your team membership. ${membershipHelp(error)}`;
          if (selectedTeams.length) {
            throw new TaskAccessError(`${membershipWarning} No changes were made.`);
          }
        }
      }
      const { access, knownTeamIds, teamNames, disabledTeamIds = [] } = snapshot;
      context.groupMembers = snapshot.teamMembers;
      replyWorkspaceId = workspaceId;
      if (access.userId !== event.user_id) {
        throw new TaskAccessError("Membership verification did not match the requester.");
      }
      if (selectedTeams.some((id) => disabledTeamIds.includes(id))) {
        throw new TaskAccessError(
          "That mention points to a disabled Slack group. Select the active group again. No changes were made.",
        );
      }
      if (selectedTeams.some((id) => !knownTeamIds.includes(id))) {
        throw new TaskAccessError(
          "Slack could not verify the selected group in this workspace. No changes were made.",
        );
      }
      if (command.kind === "list") {
        hasTaskCards = true;
        let tasks: Task[];
        if (
          event.thread_ts && event.thread_ts !== event.message_ts &&
          command.query.kind !== "number" && command.query.kind !== "name"
        ) {
          try {
            const target = await resolveDmTarget(
              undefined,
              context,
              repository,
              access,
              dmContexts,
              event.thread_ts,
            );
            tasks = target.completed === (command.query.completed ?? false)
              ? [target]
              : [];
            threadList = true;
          } catch (error) {
            if (
              !(error instanceof TaskCommandError) ||
              !error.message.startsWith("No task available in this thread")
            ) throw error;
            tasks = await listTasks(command.query, access, repository);
          }
        } else tasks = await listTasks(command.query, access, repository);
        listedTasks = tasks;
        hasTaskCards = tasks.length > 0;
        shownTaskIds = tasks.map((task) => task.id);
        replies = command.query.kind === "number" || command.query.kind === "name"
          ? (tasks.length
            ? tasks.map((task) => formatTask(task, teamNames))
            : ["No matching task available to you."])
          : (tasks.length
            ? tasks.map((task) => formatTask(task, teamNames))
            : ["No tasks found."]);
        replyTaskIds = tasks.map((task) => [task.id]);
      } else if (command.kind === "print" || command.kind === "restrictions") {
        const task = await resolveDmTarget(
          command.number,
          context,
          repository,
          access,
          dmContexts,
          event.thread_ts && event.thread_ts !== event.message_ts
            ? event.thread_ts
            : isDm
            ? "latest"
            : event.message_ts,
        );
        shownTaskIds = [task.id];
        identifiedTask = task;
        listedTasks = [task];
        hasTaskCards = command.kind === "print";
        replies = [
          command.kind === "print"
            ? formatTask(task, teamNames, false)
            : formatTaskRestrictions(task, command.mode),
        ];
      } else if (command.kind === "delete") {
        const target = await resolveDmTarget(
          command.number,
          context,
          repository,
          access,
          dmContexts,
          event.thread_ts && event.thread_ts !== event.message_ts
            ? event.thread_ts
            : isDm
            ? "latest"
            : event.message_ts,
          true,
        );
        identifiedTask = target;
        shownTaskIds = [target.id];
        if (!canManageTask({ ...target, deleted: false }, access)) {
          const request = await requestTaskAction(
            target,
            "delete",
            context,
            repository,
            access,
          );
          changedTask = request.task;
          requestConfirmationId = request.requestId;
          replies = [
            requestStatusText(
              request.task,
              request.task.participation!.requests[request.requestId],
            ),
          ];
        } else {
          changedTask = target.deleted
            ? target
            : await deleteTask(target, context, repository, access);
          privateReply = !isDm && !isPublicTask(target);
          if (maintenance) return await maintenance.delete(changedTask, context);
          replies = [
            `🗑️ ${taskTitle(target)} Deleted by <@${
              changedTask.deletedBy ?? event.user_id
            }>.`,
          ];
          shownTaskIds = [target.id];
          if (notifications) {
            try {
              const cleanup = await notifyTaskAssignments(
                changedTask,
                workspaceId,
                notifications.client,
                notifications.store,
                notifications.context,
              );
              if (cleanup.failed.length) {
                replies.push(
                  "The task was deleted, but some assignment messages could not be removed. Their task controls can no longer change the deleted task.",
                );
              }
            } catch {
              replies.push(
                "The task was deleted, but assignment-message cleanup could not be confirmed.",
              );
            }
          }
        }
        updateNotice = replies[0];
      } else {
        let task: Task;
        let acknowledgement: string;
        const checkRecipients = async (targets: string[]) => {
          if (targets.some((id) => /^[UW]/.test(id))) {
            workspaceId ??= await resolveWorkspace(
              client,
              event.channel_id,
              sender.user!,
            );
            replyWorkspaceId = workspaceId;
          }
          await validateHumanRecipients(client, targets, workspaceId);
        };
        if (command.kind === "create") {
          await checkRecipients([
            ...command.patch.assignees ?? [],
            ...command.patch.owners ?? [],
          ]);
          const result = await createTask(
            {
              name: command.name,
              ...command.patch,
              blockedFields: command.patch.block,
              ...(command.patch.assignees?.length === 0
                ? { assignees: [event.user_id] }
                : {}),
            },
            context,
            repository,
            access,
          );
          task = result.task;
          acknowledgement = result.created
            ? "Created"
            : result.task.id === mutationKey(context)
            ? "Already saved"
            : "A task with this name already exists; showing existing";
        } else {
          const target = await resolveDmTarget(
            command.number,
            context,
            repository,
            access,
            dmContexts,
            event.thread_ts && event.thread_ts !== event.message_ts
              ? event.thread_ts
              : isDm
              ? "latest"
              : event.message_ts,
          );
          identifiedTask = target;
          shownTaskIds = [target.id];
          await checkRecipients(
            command.kind === "update"
              ? [
                ...command.patch.assignees ?? [],
                ...command.patch.set?.assignees ?? [],
                ...command.patch.owners ?? [],
                ...command.patch.set?.owners ?? [],
              ]
              : command.kind === "response"
              ? command.decision.assignees ?? []
              : command.kind === "collaborate"
              ? command.users
              : [],
          );
          if (
            command.kind === "update" && !canManageTask(target, access) &&
            (command.patch.completed !== undefined ||
              command.patch.set?.completed !== undefined ||
              command.patch.clear?.includes("completed")) &&
            (!Object.keys(command.patch).every((key) =>
              ["completed", "set", "clear"].includes(key)
            ) ||
              !Object.keys(command.patch.set ?? {}).every((key) => key === "completed") ||
              !(command.patch.clear ?? []).every((key) => key === "completed"))
          ) {
            throw new TaskCommandError(
              "Send complete or incomplete separately from other edits when requesting approval.",
            );
          }
          const approvalRequestId = command.kind === "approval-response"
            ? command.requestId ?? uniqueRequest(target, command.kindOfAction)
            : undefined;
          approvalResponseId = approvalRequestId;
          const requestedFields = command.kind === "update"
            ? TASK_FIELDS.filter((field) =>
              Object.hasOwn(command.patch, field) ||
              Object.hasOwn(command.patch.set ?? {}, field) ||
              command.patch.clear?.includes(field as never) ||
              (field === "editPerms" && command.patch.matchPerms)
            )
            : [];
          const needsFieldApproval = requestedFields.some((field) =>
            taskRequestFields(target).includes(field) &&
            (field === "owners"
              ? !isTaskOwner(target, access.userId)
              : !canManageTask(target, access))
          );
          if (
            needsFieldApproval &&
            (requestedFields.some((field) => target.blockedFields?.includes(field)) ||
              Object.keys(command.kind === "update" ? command.patch : {}).some((key) =>
                ["block", "unblock", "requestFields", "unrequestFields"].includes(key)
              ))
          ) {
            throw new TaskAccessError(
              "You need Access to change blocked fields or their restrictions.",
            );
          }
          const result = needsFieldApproval && command.kind === "update"
            ? await requestTaskFields(
              target,
              requestedFields.filter((field) =>
                taskRequestFields(target).includes(field)
              ),
              context,
              repository,
              access,
              command.patch,
            )
            : command.kind === "field-request"
            ? await requestTaskFields(
              target,
              command.fields,
              context,
              repository,
              access,
            )
            : command.kind === "collaborate"
            ? await inviteCollaborators(
              target,
              command.users,
              context,
              repository,
              access,
            )
            : command.kind === "collaboration-response"
            ? await respondToCollaboration(
              target,
              command.accept ? "accept" : "reject",
              context,
              repository,
              access,
              undefined,
              command.note,
            )
            : command.kind === "approval-response"
            ? await respondToTaskAction(
              target,
              approvalRequestId!,
              command.approve ? "approve" : "reject",
              context,
              repository,
              access,
              command.note,
            )
            : command.kind === "update" &&
                (command.patch.completed !== undefined ||
                  command.patch.set?.completed !== undefined ||
                  command.patch.clear?.includes("completed")) &&
                !canManageTask(target, access)
            ? await requestTaskAction(
              target,
              (command.patch.completed ?? command.patch.set?.completed ?? false)
                ? "complete"
                : "incomplete",
              context,
              repository,
              access,
            )
            : command.kind === "response"
            ? await respondToAssignment(
              target,
              command.decision,
              context,
              repository,
              access,
            )
            : await updateTask(
              target,
              command.patch,
              context,
              repository,
              access,
            );
          task = result.task;
          acknowledgement = result.updated
            ? describeTaskChanges(target, task)
            : "Already applied";
          if ("requestId" in result && typeof result.requestId === "string") {
            requestConfirmationId = result.requestId;
          }
          if (needsFieldApproval) {
            fieldConfirmationId =
              "fieldRequestId" in result && typeof result.fieldRequestId === "string"
                ? result.fieldRequestId
                : mutationKey(context);
            acknowledgement = "Field change requested; awaiting Access approval";
          }
          if (command.kind === "approval-response") {
            const request = task.participation!.requests[approvalRequestId!];
            acknowledgement = `${
              request.kind === "complete"
                ? "Completion"
                : request.kind === "incomplete"
                ? "Reopening"
                : "Deletion"
            } request ${request.status}`;
          } else if (command.kind === "collaboration-response") {
            acknowledgement = `Collaboration ${command.accept ? "accepted" : "rejected"}`;
          } else if (command.kind === "collaborate") {
            acknowledgement = "Collaboration requested";
          } else if (command.kind === "field-request") {
            acknowledgement = "Field change requested";
          } else if (
            command.kind === "update" && acknowledgement === "No fields changed" &&
            (command.patch.assignees !== undefined ||
              command.patch.set?.assignees !== undefined)
          ) {
            acknowledgement =
              "Already assigned to these recipients. Existing responses kept";
          } else if (command.kind === "response") {
            const response = task.assignmentResponses?.[event.user_id];
            acknowledgement = response?.status === "rejected"
              ? "Assignment rejected"
              : command.decision.kind === "accept"
              ? "Assignment accepted"
              : command.decision.kind === "delegate"
              ? "Assignment delegated"
              : "Assignment rejected";
          }
          if (command.kind === "update") {
            if (command.patch.keptOwnerRequests) {
              acknowledgement +=
                ". Owners remain request-only; this restriction cannot be removed";
            }
            const alreadyOwners = [
              ...command.patch.editPerms ?? [],
              ...command.patch.set?.editPerms ?? [],
            ].map((id) => id === "me" ? event.user_id : id).filter((id) =>
              taskOwners(task).includes(id)
            );
            if (alreadyOwners.length) {
              acknowledgement = `${
                acknowledgement === "No fields changed" ? "" : acknowledgement + ". "
              }${[...new Set(alreadyOwners)].map((id) => `<@${id}>`).join(", ")} ${
                alreadyOwners.length === 1 ? "is" : "are"
              } already a task owner; Access is automatic`;
            }
          }
        }
        if (task.deleted && maintenance) {
          privateReply = !isDm && !isPublicTask(task);
          return await maintenance.delete(task, context);
        }
        const stillVisible = canAccessTask(task, access);
        const shortReply = command.kind !== "create";
        includeTaskIdentity = stillVisible || !!task.deleted;
        hasTaskCards = stillVisible && !shortReply;
        changedTask = task;
        shownTaskIds = stillVisible ? [task.id] : [];
        privateReply = !isDm && (!stillVisible || !isPublicTask(task));
        replies = stillVisible
          ? [
            shortReply
              ? requestConfirmationId
                ? requestStatusText(
                  task,
                  task.participation!.requests[requestConfirmationId],
                )
                : fieldConfirmationId
                ? fieldRequestStatusText(
                  task,
                  task.participation!.fieldRequests![fieldConfirmationId],
                )
                : `${
                  (command.kind === "approval-response" && !command.approve) ||
                    (command.kind === "collaboration-response" && !command.accept)
                    ? "❌"
                    : command.kind === "update" &&
                        command.patch.completed === undefined &&
                        command.patch.set?.completed === undefined &&
                        !command.patch.clear?.includes("completed")
                    ? "📝"
                    : "✅"
                } ${taskTitle(task)} ${acknowledgement}.`
              : `${acknowledgement} task #${task.number}.\n\n${
                formatTask(task, teamNames, command.kind === "create")
              }`,
          ]
          : [
            task.deleted
              ? (command.kind === "response" && command.decision.kind === "reject"
                ? `${
                  taskTitle(task)
                } — Deleted after its creator rejected the returned assignment.`
                : `${taskTitle(task)} — Deleted by <@${
                  task.deletedBy ?? event.user_id
                }>.`)
              : "Changes saved. Your viewing permissions no longer include this task.",
          ];
        if (
          command.kind !== "create" &&
          !(command.kind === "update" && identifiedTask &&
            (changesOnlyRestrictions(identifiedTask, task) ||
              Object.keys(command.patch).every((key) =>
                [
                  "block",
                  "unblock",
                  "requestFields",
                  "unrequestFields",
                  "keptOwnerRequests",
                ].includes(key)
              ))) &&
          !acknowledgement.startsWith("Field change requested")
        ) {
          updateNotice = replies[0] +
            (command.kind === "update" ? ` Amended by <@${event.user_id}>.` : "");
          if (command.kind === "response") {
            updateNotice = `${
              command.decision.kind === "accept" ? "✅" : "❌"
            } <@${event.user_id}> ${
              task.assignmentResponses?.[event.user_id]?.status === "rejected" ||
                command.decision.kind === "reject"
                ? "rejected"
                : command.decision.kind === "accept"
                ? "accepted"
                : "delegated"
            } the assignment on ${taskTitle(task)}.`;
          }
        }
        const key = mutationKey(context);
        const assigned = task.assignmentEvents?.[key] ?? [];
        if (notifications) {
          try {
            if (!workspaceId && assigned.some((id) => id !== "all")) {
              try {
                workspaceId = await resolveWorkspace(
                  client,
                  event.channel_id,
                  sender.user,
                );
              } catch {
                console.warn(
                  JSON.stringify({
                    event: "assignment_workspace_unavailable",
                    taskId: task.id,
                  }),
                );
              }
            }
            const delivery = await notifyTaskAssignments(
              task,
              workspaceId,
              notifications.client,
              notifications.store,
              notifications.context,
            );
            interactive ||= delivery.interactive;
            deliveryStopped ||= !!delivery.issues?.some(isSlackConnectionFailure);
            if (delivery.failed.length) {
              replies.push(
                deliveryFailureText(delivery),
              );
            }
          } catch (error) {
            deliveryStopped ||= isSlackConnectionFailure(error);
            replies.push(
              "The task was saved, but assignment notifications could not be confirmed.",
            );
          }
        } else if (assigned.some((id) => id !== "all")) {
          replies.push(
            "The task was saved, but assignment notifications are not configured.",
          );
        }
      }
      if (membershipWarning) {
        replies.push(
          `${membershipWarning} Team-only tasks may be hidden until group membership can be verified.`,
        );
      }
    } catch (error) {
      if (error instanceof TaskNameConflictError) {
        identifiedTask = error.task;
        listedTasks = [error.task];
        hasTaskCards = true;
        shownTaskIds = [error.task.id];
        privateReply = !isDm && !isPublicTask(error.task);
      }
      deliveryStopped ||= isSlackConnectionFailure(error);
      if (
        !(error instanceof TaskAccessError) && !(error instanceof TaskCommandError) &&
        !(error instanceof TaskLockTimeoutError)
      ) {
        console.error(
          JSON.stringify({
            event: "task_command_failed",
            command: command.kind,
            errorType: error instanceof Error ? error.name : "unknown",
            frames: error instanceof Error
              ? error.stack?.split("\n").slice(1, 5)
              : undefined,
          }),
        );
      }
      replies = [
        changedTask?.deleted
          ? `🗑️ ${taskTitle(changedTask)} is deleted by <@${
            changedTask.deletedBy ?? event.user_id
          }>. Its earlier messages still need cleanup; retry delete in this thread.`
          : error instanceof TaskNameConflictError
          ? `${error.message}\n\n${formatTask(error.task)}`
          : error instanceof TaskAccessError || error instanceof TaskCommandError ||
              error instanceof TaskLockTimeoutError
          ? error.message
          : error instanceof TaskStorageError
          ? storageFailureText(error)
          : command.kind === "list"
          ? "I couldn't load tasks. Please try again shortly."
          : "I couldn't confirm that the changes were saved. Check the task before trying again.",
      ];
    }
  }

  if (
    !deliveryStopped && !(changedTask?.deleted && maintenance) &&
    changedTask?.participation && notifications?.client.chat.update && repository
  ) {
    try {
      const delivery = await notifyParticipation(
        changedTask,
        replyWorkspaceId,
        notifications.client as ParticipationClient,
        notifications.context ?? {},
        repository,
      );
      interactive ||= delivery.interactive;
      changedTask = await repository.findById(changedTask.id) ?? changedTask;
      if (delivery.failed.length) {
        replies.push(
          "Your change was saved, but some collaboration or approval messages could not be delivered. Update the task to retry.",
        );
      }
    } catch (error) {
      deliveryStopped ||= isSlackConnectionFailure(error);
      replies.push("Your change was saved, but request delivery could not be confirmed.");
    }
  }

  if (
    !deliveryStopped && !(changedTask?.deleted && maintenance) && displays &&
    changedTask && command.kind !== "create"
  ) {
    try {
      let failed = 0;
      for (const task of changedTask ? [changedTask] : listedTasks) {
        failed += await displays.refresh(
          task,
          updateNotice && !requestConfirmationId && !fieldConfirmationId &&
            (task.deleted ||
              ![
                "collaborate",
                "collaboration-response",
                "approval-response",
                "field-request",
              ].includes(
                command.kind,
              ))
            ? {
              eventKey: mutationKey(context),
              notifyNewAssignees: command.kind === "response" &&
                command.decision.kind === "reject",
              preserveCreationThread: command.kind === "response" &&
                command.decision.kind === "reject",
              directMessage: !!task.deleted || command.kind === "update",
              before: identifiedTask,
              respondedUserId: command.kind === "response" ? event.user_id : undefined,
              acceptedUserId:
                command.kind === "response" && command.decision.kind === "accept"
                  ? event.user_id
                  : undefined,
              actorId: event.user_id,
              accessGrantedTo: command.kind === "update" && identifiedTask &&
                  (command.patch.editPerms !== undefined ||
                    command.patch.set?.editPerms !== undefined)
                ? [
                  ...new Set((task.editPerms ?? []).flatMap((id) =>
                    id.startsWith("S")
                      ? context.groupMembers?.[id] ?? []
                      : /^[UW]/.test(id)
                      ? [id]
                      : []
                  )),
                ].filter((id) => !(identifiedTask!.editPerms ?? []).includes(id))
                : undefined,
              text: updateNotice,
              sourceChannel: event.channel_id,
              sourceThread: context.threadTs!,
            }
            : undefined,
        );
      }
      if (failed) {
        replies.push(
          changedTask.deleted
            ? `🗑️ ${
              taskTitle(changedTask)
            } is deleted. ${failed} earlier message(s) could not be cleared. Their controls cannot change the task; retry delete in this thread to retry cleanup.`
            : `Changes saved. ${failed} earlier task message(s) could not be refreshed. Use print for the current task.`,
        );
      }
      deletionNotified = !!changedTask.deleted && !failed;
    } catch {
      replies.push(
        changedTask.deleted
          ? `🗑️ ${
            taskTitle(changedTask)
          } is deleted. Earlier message cleanup could not finish; retry delete in this thread.`
          : "Changes saved. Earlier message refresh could not finish. Use print for the current task.",
      );
    }
  }
  if (deletionNotified && replies.length === 1) {
    return { outputs: { ignored: false }, ...(interactive ? { interactive: true } : {}) };
  }
  if (!identifiedTask && !changedTask && event.thread_ts && dmContexts && repository) {
    try {
      const personal = await dmContexts.get(
        event.channel_id,
        event.thread_ts,
        event.user_id,
      );
      const ids = personal.length
        ? personal
        : await dmContexts.get(event.channel_id, event.thread_ts, "*");
      const candidates = ids.length === 1
        ? [await repository.findById(ids[0])]
        : ids.length
        ? []
        : await repository.findInThread(event.channel_id, event.thread_ts);
      if (candidates.length === 1 && candidates[0]) {
        const candidate = candidates[0];
        const access = notifications?.context?.loadAccess
          ? await notifications.context.loadAccess(
            candidate,
            event.user_id,
            replyWorkspaceId,
          )
          : { userId: event.user_id, teamIds: [] };
        if (canAccessTask(candidate, access)) {
          identifiedTask = candidate;
          shownTaskIds = [candidate.id];
          privateReply = !isDm && !isPublicTask(candidate);
        }
      }
    } catch {
      identifiedTask = undefined;
    }
  }
  let existingReply:
    | { channelId: string; messageTs: string; userId?: string }
    | undefined;
  if (changedTask?.participation) {
    const participation = changedTask.participation;
    if (requestConfirmationId) {
      existingReply = participation.requests[requestConfirmationId]?.confirmations?.find((
        message,
      ) => message.userId === event.user_id);
    }
    if (fieldConfirmationId) {
      existingReply = participation.fieldRequests?.[fieldConfirmationId]?.confirmations
        ?.find((message) => message.userId === event.user_id);
    }
    if (command.kind === "collaborate") {
      existingReply = Object.values(participation.deliveryEvents).findLast((delivery) =>
        delivery.kind === "collaboration" &&
        delivery.recipients.length === command.users.length &&
        command.users.every((user) => delivery.recipients.includes(user))
      )?.confirmations?.find((message) => message.userId === event.user_id);
    }
    if (
      command.kind === "collaboration-response" || command.kind === "approval-response"
    ) {
      const delivery = command.kind === "collaboration-response"
        ? participation
          .deliveryEvents[participation.collaborators[event.user_id]?.eventKey]
        : Object.values(participation.deliveryEvents).find((delivery) =>
          delivery.kind === "approval" &&
          delivery.reference ===
            approvalResponseId
        );
      const binding = delivery?.deliveries?.[event.user_id];
      if (binding?.channelId && binding.messageTs) {
        existingReply = { channelId: binding.channelId, messageTs: binding.messageTs };
      }
    }
  }
  if (existingReply && notifications?.client.chat.update) {
    return {
      outputs: { ignored: false, reply_ts: existingReply.messageTs },
      ...(interactive ? { interactive: true } : {}),
    };
  }
  const namedTask = changedTask ?? identifiedTask;
  const assignmentKeys = command.kind === "update" && changedTask && identifiedTask &&
      !fieldConfirmationId &&
      (command.patch.assignees !== undefined ||
        command.patch.set?.assignees !== undefined)
    ? assignmentNoticeKeys(changedTask, identifiedTask, mutationKey(context))
    : [];
  const assignmentDetail = assignmentKeys.length && changedTask && identifiedTask
    // Render invitation additions live, retaining removals and any other edits.
    ? describeTaskChanges({
      ...identifiedTask,
      assignees: [...new Set([...identifiedTask.assignees, ...changedTask.assignees])],
    }, changedTask)
    : "No fields changed";
  const liveSummary = command.kind === "restrictions" || assignmentKeys.length > 0;
  if (
    changedTask && command.kind !== "create" && command.kind !== "list" &&
    replies.length > 1
  ) replies = [replies.join("\n\n")];
  if (
    namedTask && includeTaskIdentity && command.kind !== "create" &&
    command.kind !== "list"
  ) {
    replies = replies.map((reply) =>
      reply.includes(taskTitle(namedTask)) ? reply : `${taskTitle(namedTask)}\n\n${reply}`
    );
  }
  let replyChannel = event.channel_id;
  const sourceThread = event.thread_ts || event.message_ts;
  let replyThread: string | undefined = sourceThread;
  if (command.kind === "space") replyThread = undefined;
  if (
    command.kind === "list" && command.query.kind !== "name" &&
    command.query.kind !== "number" && !threadList
  ) replyThread = undefined;
  if (directReply && !isDm) {
    try {
      const opened = await client.conversations.open({ users: event.user_id });
      if (!opened.ok || !opened.channel?.id || !/^D[A-Z0-9]+$/.test(opened.channel.id)) {
        return { error: "Cannot open a direct message for task results." };
      }
      replyChannel = opened.channel.id;
      replyThread = undefined;
    } catch {
      return { error: "Cannot open a direct message for task results." };
    }
  }
  if (privateReply) {
    const acknowledgement = await client.chat.postMessage({
      channel: replyChannel,
      thread_ts: sourceThread,
      text: "Task results are shown only to you in this thread.",
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!acknowledgement.ok) {
      return {
        error: `Cannot start reply thread: ${acknowledgement.error ?? "unknown_error"}`,
        ...(interactive ? { interactive: true } : {}),
      };
    }
    if (acknowledgement.ts && shownTaskIds?.length && dmContexts) {
      await dmContexts.save(
        replyChannel,
        acknowledgement.ts,
        "*",
        shownTaskIds,
        "context",
      );
    }
  }
  let replyTs: string | undefined;
  const parts = new Map<string, number>();
  for (
    const [reply, ids] of replies.flatMap((text, index) =>
      (privateReply ? splitPrivateReply(text) : splitTaskReply(text)).map((part) =>
        [part, replyTaskIds?.[index] ?? shownTaskIds] as const
      )
    )
  ) {
    if (privateReply) {
      const response = await client.chat.postEphemeral({
        channel: replyChannel,
        user: event.user_id,
        text: reply,
        thread_ts: sourceThread,
      });
      if (!response.ok) {
        return {
          error: `Cannot send private reply: ${response.error ?? "unknown_error"}`,
          ...(interactive ? { interactive: true } : {}),
        };
      }
      replyTs = response.message_ts;
      continue;
    }
    let response = await client.chat.postMessage({
      channel: replyChannel,
      text: reply,
      ...(command.kind !== "space"
        ? {
          blocks: hasTaskCards
            ? separatedSections(reply)
            : replyBlocks(reply, replyChannel, replyThread),
        }
        : {}),
      ...(replyThread ? { thread_ts: replyThread } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
    if (
      !response.ok && isDm &&
      ["restricted_action_read_only_channel", "channel_not_found", "is_archived"]
        .includes(response.error ?? "")
    ) {
      const opened = await client.conversations.open({ users: event.user_id });
      if (opened.ok && opened.channel?.id && /^D[A-Z0-9]+$/.test(opened.channel.id)) {
        if (opened.channel.id !== replyChannel) replyThread = undefined;
        replyChannel = opened.channel.id;
        response = await client.chat.postMessage({
          channel: replyChannel,
          text: reply,
          ...(command.kind !== "space"
            ? {
              blocks: hasTaskCards
                ? separatedSections(reply)
                : replyBlocks(reply, replyChannel, replyThread),
            }
            : {}),
          ...(replyThread ? { thread_ts: replyThread } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
      }
    }
    if (!response.ok) {
      return {
        error: response.error === "restricted_action_read_only_channel"
          ? "Slack is refusing messages in this DM. Restart DeleBot and check that the app Messages tab allows messages. Your saved task changes are retained."
          : `Cannot send reply: ${response.error ?? "unknown_error"}`,
        ...(interactive ? { interactive: true } : {}),
      };
    }
    replyTs = response.ts;
    if (command.kind === "space" && isDm && displays?.stopThreadUpdates && replyTs) {
      try {
        await displays.stopThreadUpdates(replyChannel, event.user_id, replyTs);
      } catch {
        return {
          error:
            "The separator was sent, but older thread summaries could not be paused. Retry space.",
        };
      }
    }
    if (
      !deliveryStopped && displays && ids?.length === 1 && replyTs
    ) {
      try {
        const part = parts.get(ids[0]) ?? 0;
        await displays.track(
          ids[0],
          replyChannel,
          replyTs,
          event.user_id,
          part,
          replyThread,
          hasTaskCards
            ? "card"
            : command.kind === "restrictions"
            ? command.mode === "blocked" ? "blocked-fields" : "request-fields"
            : assignmentKeys.length
            ? "assignment-confirmation"
            : "notice",
          liveSummary
            ? {
              text: reply,
              ...(assignmentKeys.length ? { assignmentKeys } : {}),
              ...(assignmentDetail !== "No fields changed"
                ? { detail: assignmentDetail }
                : {}),
            }
            : undefined,
        );
        parts.set(ids[0], part + 1);
      } catch {
        console.warn(
          JSON.stringify({ event: "task_display_tracking_failed", taskId: ids[0] }),
        );
      }
    }
    if (!deliveryStopped && dmContexts && shownTaskIds !== undefined) {
      try {
        const bindings = new Map<
          string,
          { user: string; key: string; ids: string[]; kind: "card" | "context" }
        >();
        for (
          const key of new Set([
            ...(isDm || directReply ? ["latest"] : []),
            sourceThread,
            ...(replyTs ? [replyTs] : []),
          ])
        ) {
          bindings.set(`${key}:${event.user_id}`, {
            key,
            user: event.user_id,
            ids: key === replyTs ? ids ?? [] : shownTaskIds,
            kind: key === replyTs && hasTaskCards ? "card" : "context",
          });
        }
        if (replyTs && ids?.length) {
          bindings.set(`${replyTs}:*`, { key: replyTs, user: "*", ids, kind: "context" });
        }
        const savedBindings = await Promise.allSettled(
          [...bindings.values()].map(({ key, user, ids, kind }) =>
            dmContexts.save(replyChannel, key, user, ids, kind)
          ),
        );
        if (savedBindings.some((result) => result.status === "rejected")) {
          throw new Error("Context persistence failed.");
        }
      } catch {
        console.warn(
          JSON.stringify({ event: "task_context_save_failed", taskId: namedTask?.id }),
        );
      }
    }
    if (
      command.kind === "collaborate" && changedTask && replyTs && !privateReply &&
      repository &&
      changedTask.participation?.deliveryEvents[mutationKey(context)]?.kind ===
        "collaboration"
    ) {
      const current = await rememberCollaborationConfirmation(
        changedTask,
        mutationKey(context),
        {
          channelId: replyChannel,
          messageTs: replyTs,
          userId: event.user_id,
          threadTs: replyThread ?? replyTs,
        },
        repository,
      );
      if (notifications?.client.chat.update) {
        const text = collaborationStatusText(
          current,
          current.participation!.deliveryEvents[mutationKey(context)],
        );
        await notifications.client.chat.update({
          channel: replyChannel,
          ts: replyTs,
          text,
          blocks: replyBlocks(text, replyChannel, replyThread),
        });
      }
    }
    if (
      !deliveryStopped && requestConfirmationId && changedTask && replyTs &&
      !privateReply && repository
    ) {
      const current = await rememberRequestConfirmation(
        changedTask,
        requestConfirmationId,
        {
          channelId: replyChannel,
          messageTs: replyTs,
          userId: event.user_id,
          threadTs: replyThread ?? replyTs,
        },
        repository,
      );
      const request = current.participation!.requests[requestConfirmationId];
      if (request.status !== "pending" && notifications?.client.chat.update) {
        await notifications.client.chat.update({
          channel: replyChannel,
          ts: replyTs,
          text: requestStatusText(current, request),
          blocks: replyBlocks(
            requestStatusText(current, request),
            replyChannel,
            replyThread,
          ),
        });
      }
    }
    if (
      !deliveryStopped && fieldConfirmationId && changedTask && replyTs &&
      !privateReply && repository
    ) {
      const current = await rememberFieldConfirmation(changedTask, fieldConfirmationId, {
        channelId: replyChannel,
        messageTs: replyTs,
        userId: event.user_id,
        threadTs: replyThread ?? replyTs,
      }, repository);
      const request = current.participation!.fieldRequests![fieldConfirmationId];
      if (request.status !== "pending" && notifications?.client.chat.update) {
        await notifications.client.chat.update({
          channel: replyChannel,
          ts: replyTs,
          text: fieldRequestStatusText(current, request),
          blocks: replyBlocks(
            fieldRequestStatusText(current, request),
            replyChannel,
            replyThread,
          ),
        });
      }
    }
  }
  if ((hasTaskCards || liveSummary) && displays && repository) {
    for (const displayed of changedTask ? [changedTask] : listedTasks) {
      try {
        const latest = await repository.findById(displayed.id);
        if (latest && JSON.stringify(latest) !== JSON.stringify(displayed)) {
          await displays.refresh(latest);
        }
      } catch {
        console.warn(
          JSON.stringify({
            event: "task_display_race_refresh_failed",
            taskId: displayed.id,
          }),
        );
      }
    }
  }
  return {
    outputs: { ignored: false, reply_ts: replyTs },
    ...(interactive ? { interactive: true } : {}),
  };
}

export const MessageProperties = {
  delegation_submission: { type: Schema.types.string },
  channel_id: { type: Schema.slack.types.channel_id },
  channel_type: { type: Schema.types.string },
  user_id: { type: Schema.slack.types.user_id },
  message_ts: { type: Schema.types.string },
  text: { type: Schema.types.string },
  thread_ts: { type: Schema.types.string },
};

export const MessageFunction = DefineFunction({
  callback_id: "delebot_handle_message",
  title: "Handle a DeleBot task command",
  description: "Create and find tasks from mentions or direct messages",
  source_file: "delebot/slack/events.ts",
  input_parameters: {
    properties: MessageProperties,
    required: ["channel_id", "channel_type", "user_id", "message_ts"],
  },
  output_parameters: {
    properties: {
      ignored: { type: Schema.types.boolean },
      reply_ts: { type: Schema.types.string },
    },
    required: ["ignored"],
  },
});

export default SlackFunction(MessageFunction, async ({ inputs, client, event }) => {
  try {
    if (inputs.delegation_submission) {
      const payload = JSON.parse(inputs.delegation_submission);
      if (payload?.kind === "maintenance") {
        if (
          typeof payload.jobId !== "string" || typeof payload.nonce !== "string" ||
          !Number.isSafeInteger(payload.revision)
        ) return { error: "Invalid cleanup continuation." };
        await runMaintenance(
          payload,
          inputs.user_id,
          inputs.channel_id,
          maintenanceDependencies(client),
        );
        return { outputs: { ignored: false } };
      }
      const dependencies = productionDependencies(client);
      dependencies.deliveryExecutionId = event.function_execution_id;
      let result;
      if (payload?.kind === "participation_action") {
        const action = payload.action;
        if (
          !action || action.userId !== inputs.user_id ||
          typeof action.value !== "string" || typeof action.actionId !== "string" ||
          (action.note !== undefined &&
            (typeof action.note !== "string" || action.note.length > 2000))
        ) return { error: "Invalid request response." };
        const response = await handleParticipationAction(action, {
          client,
          repository: dependencies.repository,
          loadAccess: dependencies.loadAccess,
          displays: dependencies.displays,
          notificationStore: dependencies.store,
          deliveryExecutionId: event.function_execution_id,
          rememberTask: dependencies.rememberTask,
          queueDeletion: dependencies.queueDeletion,
        });
        if (!response.ok && response.error) {
          await client.chat.postEphemeral({
            channel: action.channelId,
            user: action.userId,
            text: response.error,
          });
        }
        return { outputs: { ignored: false } };
      }
      if (payload?.kind === "assignment_action") {
        const action = payload.action;
        if (
          !action || action.userId !== inputs.user_id ||
          typeof action.value !== "string" || typeof action.actionId !== "string"
        ) return { error: "Invalid assignment response." };
        result = await runQueuedAssignmentAction(action, dependencies);
      } else {
        const submission = payload as AssignmentSubmission;
        if (
          !submission || submission.userId !== inputs.user_id ||
          typeof submission.privateMetadata !== "string" ||
          typeof submission.executionId !== "string" ||
          typeof submission.viewId !== "string"
        ) return { error: "Invalid delegation submission." };
        result = await runQueuedDelegation(submission, dependencies);
      }
      if (result.interactive) return { completed: false };
      return { outputs: { ignored: !result.ok } };
    }
    const repository = new SlackTaskRepository(client);
    const directory = new SlackTeamDirectory(client);
    const displays = taskDisplays(client);
    const notificationStore = new SlackNotificationStore(client);
    let delegationReady: Promise<string> | undefined;
    const notificationContext: NotificationContext = {
      prepareInteractivity: async () => {
        await (delegationReady ??= delegationEndpoint(client));
      },
      loadTask: (id) => repository.findById(id),
      rememberTask: async (channel, ts, user, id) => {
        const store = new SlackDmContexts(client);
        await store.save(channel, ts, user, [id], "invitation");
        await taskDisplays(client).track(id, channel, ts, user, 0, ts, "invitation");
        if (!channel.startsWith("D")) await store.save(channel, ts, "*", [id], "context");
        await store.save(channel, "latest", user, [id]);
      },
      executionId: event.function_execution_id,
      loadAccess: taskAccessLoader(client),
    };
    const result = await handleMessage(
      inputs,
      client,
      repository,
      directory,
      {
        client,
        store: notificationStore,
        context: notificationContext,
      },
      new SlackDmContexts(client),
      displays,
      messageMaintenance(client),
    );
    if (result.interactive) return { completed: false };
    return "outputs" in result ? { outputs: result.outputs } : { error: result.error };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "task_workflow_handler_failed",
        errorType: error instanceof Error ? error.name : "unknown",
        frames: error instanceof Error ? error.stack?.split("\n").slice(1, 5) : undefined,
      }),
    );
    return {
      error: "Slack could not be reached. Check the app's workflow activity log.",
    };
  }
}).addBlockActionsHandler(ASSIGNMENT_ACTION_IDS, assignmentBlockActionHandler)
  .addBlockActionsHandler(PARTICIPATION_ACTION_IDS, participationBlockActionHandler)
  .addViewSubmissionHandler(PARTICIPATION_REJECT_VIEW, participationViewSubmissionHandler)
  .addBlockSuggestionHandler("teams", async ({ body, client }) => {
    try {
      const view = body.view as { private_metadata?: string } | undefined;
      const metadata = JSON.parse(view?.private_metadata ?? "{}");
      if (metadata.recipientId !== body.user.id) return { options: [] };
      const batch = await new SlackNotificationStore(client).get(metadata.batchId);
      const groups = await client.usergroups.list({
        include_disabled: false,
        ...(batch?.workspaceId ? { team_id: batch.workspaceId } : {}),
      });
      if (!groups.ok) return { options: [] };
      const query = (body.value ?? "").toLowerCase().replace(/^@/, "");
      return {
        options: (groups.usergroups ?? []).filter((
          group: { id?: string; handle?: string; date_delete?: number },
        ) =>
          group.id && group.handle && !group.date_delete &&
          group.handle.toLowerCase().includes(query)
        ).slice(0, 100).map((group: { id: string; handle: string }) => ({
          text: { type: "plain_text", text: `@${group.handle}` },
          value: group.id!,
        })),
      };
    } catch {
      return { options: [] };
    }
  })
  .addViewSubmissionHandler(ASSIGNMENT_DELEGATE_VIEW, assignmentViewSubmissionHandler)
  .addViewClosedHandler(ASSIGNMENT_DELEGATE_VIEW, assignmentViewClosedHandler);

function uniqueRequest(task: Task, kind: "complete" | "incomplete" | "delete"): string {
  const ids = Object.entries(task.participation?.requests ?? {}).filter(([, request]) =>
    request.kind === kind && request.status === "pending"
  ).map(([id]) => id);
  if (ids.length !== 1) {
    throw new TaskCommandError("Choose a specific pending request using its request ID.");
  }
  return ids[0];
}
