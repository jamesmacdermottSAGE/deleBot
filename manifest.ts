import { Manifest } from "deno-slack-sdk/mod.ts";
import ReplyWorkflow, { DelegationWorkflow } from "./app.ts";
import { DelegationDispatchDatastore } from "./delebot/slack/delegation_dispatch.ts";
import { APP_NAME } from "./delebot/config.ts";
import { TasksDatastore } from "./delebot/db.ts";
import { DmContextsDatastore } from "./delebot/slack/dm_context.ts";
import { TaskDisplaysDatastore } from "./delebot/slack/task_displays.ts";
import { AssignmentNotificationsDatastore } from "./delebot/slack/notifications.ts";
import { MaintenanceDatastore } from "./delebot/slack/maintenance.ts";

export default Manifest({
  name: APP_NAME,
  icon: "assets/icon.png",
  description: "Task delegation assistant for development and testing",
  features: {
    appHome: {
      messagesTabEnabled: true,
      messagesTabReadOnlyEnabled: false,
    },
  },
  workflows: [ReplyWorkflow, DelegationWorkflow],
  datastores: [
    TasksDatastore,
    MaintenanceDatastore,
    DelegationDispatchDatastore,
    AssignmentNotificationsDatastore,
    DmContextsDatastore,
    TaskDisplaysDatastore,
  ],
  outgoingDomains: ["hooks.slack.com"],
  botScopes: [
    "commands",
    "triggers:write",
    "chat:write",
    "channels:history",
    "channels:read",
    "groups:history",
    "groups:read",
    "im:read",
    "im:write",
    "im:history",
    "users:read",
    "usergroups:read",
    "datastore:read",
    "datastore:write",
  ],
});
