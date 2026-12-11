import type { TaskAssignmentTree } from "./assignment_tree.ts";
import type { TaskParticipation } from "./participation.ts";
export const TASK_FIELDS = [
  "name",
  "owners",
  "assignees",
  "description",
  "phase",
  "priority",
  "dueDate",
  "links",
  "jiraLinks",
  "githubLinks",
  "completed",
  "viewPerms",
  "editPerms",
] as const;
export type TaskField = typeof TASK_FIELDS[number];

export type Priority = 1 | 2 | 3 | 4 | 5;

export type Urgency = Priority;

export interface TaskInput {
  name: string;
  owners?: string[];
  links: string[];
  jiraLinks?: string[];
  githubLinks?: string[];
  assignees: string[];
  description: string;
  phase?: string;

  dueDate: string | null;
  priority: Priority | null;
  completed: boolean;

  viewPerms?: string[];
  editPerms?: string[];
  blockedFields?: TaskField[];
  requestFields?: TaskField[];
}
export interface TaskAccess {
  userId: string;
  teamIds: string[];
}
export interface Task extends TaskInput {
  teams: string[];
  assignmentBased: boolean;
  id: string;
  number: number;
  createdBy: string;
  createdAt: string;
  channelId: string;
  messageTs: string;
  threadTs: string;
  status: "open" | "completed";
  appliedEvents?: string[];

  assignmentEvents?: Record<string, string[]>;
  assignmentTree?: TaskAssignmentTree;
  assignmentEventNodes?: Record<string, string[]>;
  participation?: TaskParticipation;
  assignmentResponses?: Record<
    string,
    {
      status: "pending" | "accepted" | "rejected" | "delegated";
      delegatedTo?: string[];

      returnTo?: string[];
      returnedBy?: string;
      note?: string;
    }
  >;

  deleted?: boolean;
  deletedBy?: string;
}
export type TaskTarget =
  | { kind: "me" }
  | { kind: "user"; userId: string }
  | { kind: "team"; teamId: string }
  | { kind: "my-teams" };

export type TaskQuery =
  & (
    | { kind: "all" }
    | { kind: "number"; number: number }
    | { kind: "name"; name: string }
    | { kind: "assignee"; userId: string }
    | { kind: "priority"; priority: Priority }
    | { kind: "due"; dueDate: string }
    | { kind: "team"; teamId: string }
    | { kind: "completed"; completed: boolean }
    | { kind: "collaborator" }
    | {
      kind: "filters";
      targets?: TaskTarget[];
      priority?: Priority;
      dueDate?: string;
      soon?: boolean;
    }
  )
  & { completed?: boolean };
