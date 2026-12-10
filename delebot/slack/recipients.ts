import { TaskCommandError } from "../tasks/service.ts";

interface RecipientClient {
  users?: {
    info(args: { user: string }): Promise<{
      ok: boolean;
      user?: { is_bot?: boolean; is_app_user?: boolean; deleted?: boolean };
    }>;
  };
}

export async function validateHumanRecipients(
  client: RecipientClient,
  targets: string[],
) {
  for (const user of new Set(targets.filter((id) => /^[UW]/.test(id)))) {
    if (user === "USLACKBOT") {
      throw new TaskCommandError(
        "Choose a person or team. Slackbot cannot receive tasks.",
      );
    }
    if (!client.users) continue;
    const response = await client.users.info({ user });
    if (!response.ok || !response.user) {
      throw new TaskCommandError(
        `I couldn't check <@${user}>. Choose an active person and try again.`,
      );
    }
    if (response.user.is_bot || response.user.is_app_user) {
      throw new TaskCommandError(
        `Bots cannot receive tasks. Remove <@${user}> and choose a person or team.`,
      );
    }
    if (response.user.deleted) {
      throw new TaskCommandError(
        `<@${user}> is deactivated. Choose an active person or team.`,
      );
    }
  }
}
