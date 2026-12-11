import { TaskCommandError } from "../tasks/service.ts";

export interface RecipientClient {
  users?: {
    info(args: { user: string }): Promise<{
      ok: boolean;
      user?: {
        id?: string;
        name?: string;
        is_bot?: boolean;
        is_app_user?: boolean;
        deleted?: boolean;
        is_stranger?: boolean;
        is_external?: boolean;
        is_profile_only_user?: boolean;
        is_workflow_bot?: boolean;
        is_agentforce_bot?: boolean;
        is_sidekick_bot?: boolean;
        team_id?: string;
        enterprise_user?: { teams?: string[] };
      };
    }>;
  };
}

export async function validateHumanRecipients(
  client: RecipientClient,
  targets: string[],
  workspaceId?: string,
) {
  for (const user of new Set(targets.filter((id) => /^[UW]/.test(id)))) {
    if (["USLACKBOT", "USLACK", "USLACKSECURITY"].includes(user)) {
      throw new TaskCommandError(
        user === "USLACKBOT"
          ? "Choose a person or team. Slackbot cannot receive tasks."
          : "Slack system and security accounts cannot receive tasks. Choose a workspace member.",
      );
    }
    if (!client.users) continue;
    const response = await client.users.info({ user });
    if (!response.ok || !response.user) {
      throw new TaskCommandError(
        `I couldn't check <@${user}>. Choose an active person and try again.`,
      );
    }
    if (response.user.id && response.user.id !== user) {
      throw new TaskCommandError(
        "Slack returned a different recipient. Select the workspace member again.",
      );
    }
    if (
      response.user.is_bot || response.user.is_app_user ||
      response.user.is_workflow_bot || response.user.is_agentforce_bot ||
      response.user.is_sidekick_bot
    ) {
      throw new TaskCommandError(
        `Bots cannot receive tasks. Remove <@${user}> and choose a person or team.`,
      );
    }
    if (response.user.deleted) {
      throw new TaskCommandError(
        `<@${user}> is deactivated. Choose an active person or team.`,
      );
    }
    if (
      response.user.is_stranger || response.user.is_external ||
      response.user.is_profile_only_user ||
      (workspaceId && response.user.team_id !== workspaceId &&
        !response.user.enterprise_user?.teams?.includes(workspaceId))
    ) {
      throw new TaskCommandError(
        `<@${user}> is not a verified member of this workspace. Choose a workspace member.`,
      );
    }
  }
}
