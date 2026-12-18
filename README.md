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
git https://github.com/example/repo
phase In testing
collab @person
block p due
unblock p
complete
reopen
close
delete
```

Select real Slack mentions. Use `teams` to find team handles, `?` for brief help,
`task ?` for all commands, and `ls ?` for list filters. `space` (or `clear`) sends a tall blank DM
and stops live updates to earlier assignment summaries and restriction views in your DM.

- The creator starts as a task owner; additional Access starts empty. Owners always
  have management rights, subject to the separate viewing policy. `owner @person`
  adds owners; `edit owner @person` transfers ownership. Owners can change this
  field directly; everyone else requests a change for a current owner to approve.
  Owners is always request-only unless blocked, and at least one owner must remain. Owners are omitted from additional Access.
  `access @person @team` adds Access holders;
  `edit access @person` replaces them; `access all` allows everyone with visibility.
- Task owners, accepted assignees, accepted collaborators and Access holders can edit
  details. `block FIELD` restricts that field to Access holders, who can also unblock it.
  `requests FIELD` (or `request FIELD`) makes a field request-only: edits from people without Access need
  approval. `remove requests FIELD` removes that restriction; `remove requests` removes
  all optional request-only restrictions; Owners stays request-only.
  `view blocked` and `view requests` show the current restrictions in a task thread.
  These views update in place when restrictions change. New views after `space` or `clear`
  receive live updates again. `remove block FIELD` is an alias for `unblock FIELD`.
  Restrictions also work at creation: `task Name assign @person block due request link`.
  Restriction changes are confirmed to their editor only.
  `block all`, `requests all`, `unblock all` and `remove requests all` apply to every field.
  Blocked fields stay visible.
- `due tomorrow`, `due 3 days` and weekday names resolve to London calendar dates;
  other due-date text remains unchanged. `*` denotes a blocked field,
  `**` a request-only field, and `||` separates related task trees.
- Completion, reopening and deletion require ownership or additional Access. Others
  send approval requests. Accepted assignees can invite collaborators without Access.
  `viewPerms` controls visibility. Field-change requests support **Reject with reason…**,
  and identical pending proposals reuse their original confirmation.
- `close` withdraws your open action, field-change and collaboration requests across
  visible tasks. Recipients' pending request messages are removed, and your confirmations
  show withdrawal. Accepted collaborations and assignments remain.
- `phase In testing` records the current phase (up to 200 characters). Completion sets
  it to `Complete`; reopening clears that automatic value. `git` and `github` edit the
  same link field. Editing keywords ignore case. Recipients must be active human
  workspace members; bots, Slack system/security accounts and external users are refused.
- Invitations offer Accept, Reject and Delegate. Rejections unwind delegation branches;
  the creator gets Accept/Delete/Delegate when all branches return. Request rejection
  takes one click; use **Reject with reason…** to add an explanation.
- Cards update in place. Ordinary amendment DMs go to current task owners and accepted
  assignees who can still see the task. Replaced assignees receive one unassignment
  message and no later amendment DMs. Existing assignees are told about added invitations
  and those notices update in place when the new person accepts or rejects. Access-grant notices
  and request decisions remain separate. Amendment notices use 📝, name the editor and show the new field values.
  New owners receive a personal ownership notice; empty additional Access prints blank.
  Priority 1 displays ❗❗; priority 2 displays ❗.
  Pending assignees receive invitations and refreshed cards; amendment DMs begin after
  acceptance. Task sections are sent fully expanded. Top-level DM messages have borders;
  short thread replies have none.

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

**Delete a task:** reply `delete` in its thread or send `123 delete`. Task owners
and users with Access may delete it; other viewers send a deletion request for
approval. Cards change to deletion summaries and pending controls close. Cleanup
uses a saved checkpoint; reply `delete` in the task or cleanup message's thread,
or repeat `123 delete`, to retry an interrupted cleanup. Other tasks are kept.
Private-task deletion confirmations stay in DMs.

Bulk deletion has been removed. Old reset checkpoints and queued callbacks are
ignored and cannot block task creation. Restart `slack run` after updating to stop
any old execution still running the previous code. No datastore edits are needed.

Tests use fake Slack clients and do not send live messages. Task operations are
serialized within one running instance; separate workflow instances can still race.
Slack sends and datastore writes are separate operations, so interrupted deliveries
may require retrying. Single-task cleanup uses bounded background batches and
retains task tombstones so stale controls cannot revive deleted tasks.
