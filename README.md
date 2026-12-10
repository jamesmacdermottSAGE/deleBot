# DeleBot

A Slack workflow app for creating, delegating and tracking tasks. DM the bot directly,
or mention the installed bot in a channel. Reply in a task's thread to work on it;
elsewhere, prefix updates with its task number.

```text
task Review PRs assign @person @team p 1 due 20/11/26
ls me
ls complete
ls collab
print
edit name "Review urgent PRs"
desc Include archived repositories
link https://example.com
collab @person
block p due
unblock p
complete
reopen
delete
```

Select real Slack mentions. Use `teams` to find team handles, `?` for brief help,
`task ?` for all commands, and `ls ?` for list filters. `space` (or `clear`) sends a tall blank DM.

- Access starts with the creator. `access @person @team` adds Access holders;
  `edit access @person` replaces them; `access all` allows everyone with visibility.
- The creator, accepted owner, accepted collaborators and Access holders can edit
  details. `block FIELD` restricts that field to Access holders, who can also unblock it.
  `requests FIELD` makes a field request-only: edits from people without Access need
  approval. `remove requests FIELD` removes that restriction. Blocked fields stay visible.
- `due tomorrow`, `due 3 days` and weekday names resolve to London calendar dates;
  other due-date text remains unchanged. `*` denotes a blocked field,
  `**` a request-only field, and `||` separates related task trees.
- Completion, reopening and deletion require Access. Others send approval requests.
  Accepted owners can invite collaborators without Access. `viewPerms` controls visibility.
- Invitations offer Accept, Reject and Delegate. Rejections unwind delegation branches;
  the creator gets Accept/Delete/Delegate when all branches return. Request rejection
  takes one click; use **Reject with reason…** to add an explanation.
- Cards update in place. Deletions and amendments also send top-level DMs to known
  participants who remain involved and can still see the task. Existing deletion
  notices update in place. Amendment notices use 📝 and name the editor to other users.
  Priority 1 displays ❗❗; priority 2 displays ❗.

`assign` adds recipients and retains accepted assignees; `edit assign` replaces them.
Names must be unique among tasks visible to you; a duplicate shows the existing task.
Capitalised keywords can be names, e.g. `task Assign`.

See [bugReports](bugReports.md) for bug set fixes, answers and Slack limitations.
When fixing future bug sets, append their findings and verification there.

## Development

Requires Deno, Slack CLI and a Slack workspace that supports workflow apps.

```sh
deno task check
deno task test
deno task lint
slack run
```

Restart `slack run` after updating the app; approve requested permissions. Create the
message and thread-reply triggers once for each local or deployed app:

```sh
slack trigger create --trigger-def triggers/messages.ts
slack trigger create --trigger-def triggers/thread_replies.ts
```

Local and deployed apps have separate identities and data. `slack deploy` publishes
the hosted app. A local app requires the local process and computer to stay running.
If workflow activity shows `event_dispatch_failed` before command handling starts,
restart the local app and inspect `slack activity`; that log alone does not establish
why event delivery failed.

**Development reset:** `delete all` permanently clears tasks, assignment records,
conversation selections and tracked cards. Existing Slack messages remain. Anyone
who can message this development bot can run it.

Tests use fake Slack clients and do not send live messages. Task operations are
serialized within one running instance; separate workflow instances can still race.
Slack sends and datastore writes are separate operations, so interrupted deliveries
may require retrying. Reset uses Slack's [bulk deletion API](https://docs.slack.dev/reference/methods/apps.datastore.bulkDelete/)
and retries partial failures.
