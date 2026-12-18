# bugReports

Bug set 6 fixes and answers, 1 December 2026. The regression suite uses simulated Slack clients, including saved-task round trips. Live workspace delivery and notification sounds still need a Slack smoke test after restarting the local app.

For future bug sets, append the reported question or problem, the response, the implemented change, its verification, and any remaining limitation. Keep earlier reports so recurring problems can be compared.

## Bug set 6 fixes

| Reported problem | Change and verification |
| --- | --- |
| A rejected assignee receives a new deletion notice | New amendment and deletion DMs require current involvement or Access. A rejection alone no longer qualifies. Existing copies can still be marked deleted in place. Covered by the rejected-assignee regression. |
| Relative due dates are stored literally | Whole phrases `today`, `tomorrow`, `N days`, `in N days`, and weekday names resolve to calendar dates in Europe/London. Custom text such as `soonish` remains unchanged. Tests cover daylight saving, midnight and year boundaries. |
| Quick acceptance and rejection on separate tasks fail | Assignment responses keep their task and invitation bindings. Workflow completion now happens after message refreshes and saved-state writes; background workers do not complete the original workflow using a different workflow's connection. Tests include simultaneous responses on two tasks and a connection that stops working immediately on completion. |
| Delete and delete all leave controls open | Assignment and participation messages are reconciled against the deleted task. Deleted approval requests and collaboration invitations lose their controls. Old controls cannot mutate deleted tasks. The existing reset path performs reconciliation before clearing stored records. |
| `clear` should behave like `space` | Both commands use the same large blank separator. They do not amend tasks or notify other participants. |
| `assign me` replaces the accepted owner | Additive assignments retain accepted owners and their responses. Added recipients can accept alongside those owners. `edit assign` starts a replacement assignment. The saved assignment tree records separate acceptance rounds so competing recipients in the same round still select one owner. |
| The editor's thread names the editor redundantly | The editor receives a short confirmation. Other recipients' amendment notices identify the editor. |
| Newly granted Access gets a generic amendment | Newly added people, including verified team members, receive a personal Access-granted message. |
| Task cards show pending assignees or old fields | Tracked cards refresh from saved state. Cards posted while another response is being saved are checked again after posting, so a late creation reply cannot preserve its earlier pending state. Tests check an accepted assignee and a later priority change in the original card. |
| Blocking hides a field | Blocking restricts editing while keeping the field visible to people allowed to view the task. Task visibility remains a separate permission check. |
| Restrictions cannot be removed | `unblock FIELD` removes a block. `remove requests FIELD` removes a request-only restriction. |
| `requests FIELD` says the Access holder can already edit | Access holders now use this command to configure request-only fields. An edit from someone without Access creates a proposal for Access holders to approve or reject. Approval applies the proposed values; rejection leaves the task unchanged. Request confirmations update as their status changes. `block FIELD` and `requests FIELD` select different restriction modes. |
| Delegate remains stuck on processing | Delegate opens its dialog in the original click handler. It is no longer passed to the background handler that only accepts immediate decisions. The submitted delegation still runs in a fresh background workflow. |
| Reject is processed after cancelling Delegate | The clicked message is claimed before dispatch. Dialog cancellation restores a new version of its controls; queued clicks from the previous version are ignored. Tests exercise Delegate, a stale Reject, Cancel, reopening, and a successful delegation. |
| Deletion messages stack | Recorded bot messages for the deleted task are updated in place. Consecutive copies in the same DM and thread are collapsed, preserving intervening messages about other tasks. Cleanup only targets message references recorded for that task. A new deletion DM is unnecessary when an existing top-level copy has been updated. |
| A duplicate task name is created or renamed without a useful result | A visible task with the same name is shown with an already-exists explanation. Creation does not create a second task; a conflicting rename leaves both tasks unchanged. Name comparisons ignore case and surrounding spaces. Private tasks are excluded from another user's duplicate lookup. |
| Capitalised keywords cannot be names | `task Assign`, `task Due Soon` and other capitalised names work. Lowercase field keywords still introduce fields; quotation remains available for ambiguous names. Existing error responses remain intact. |
| DMs are hard to distinguish | New command replies, assignment invitations, request messages and amendment DMs use visual separators. `space` and `clear` remain blank. |

## Questions and recurring errors

### Can the bot send a persistent message without notifying the user

Slack's documented `chat.postMessage` arguments do not provide a switch that guarantees a silent persistent DM. DeleBot cannot guarantee that `space` or `clear` produces no sound or badge. It sends the separator only to the person who requested it, without mentions or broadcasts. This is a platform limitation, not a completed silent-delivery feature. [Slack message arguments](https://docs.slack.dev/reference/methods/chat.postMessage/).

An ephemeral message could provide a temporary separator, but it disappears across reloads and sessions and delivery is not guaranteed. The persistent separator has been retained. [Slack ephemeral messages](https://docs.slack.dev/reference/methods/chat.postEphemeral/).

### Did changing the assignment warning fix the delivery problem

No. The two warning wordings describe the same situation: task state was saved but a later delivery operation failed. This change addresses concrete causes instead: writes after workflow completion, Delegate sent to an unsupported worker, and successful deliveries incorrectly treated as failed when optional conversation bookkeeping failed.

Slack revokes a workflow token when its function completes or errors. All necessary writes and refreshes must therefore finish before completion. The completion-order regression simulates that revocation. Other delivery failures, such as missing permission or a genuine Slack outage, can still produce a partial-delivery warning. [Slack workflow tokens](https://docs.slack.dev/authentication/tokens/).

### What does team quota exceeded mean

Slack describes `team_quota_exceeded` as a request quota error. It is not evidence that a task was deleted or that the database ran out of storage. Identical context writes are coalesced within an invocation; unchanged invitation batches are not rewritten; optional context writes stop hitting Slack for 60 seconds after that client's quota error. Saved tasks and invitation delivery records remain authoritative, and tracked card references can recover thread selection. [Slack datastore errors](https://docs.slack.dev/reference/methods/apps.datastore.put/).

A quota failure affecting the task save itself still needs recovery; the code does not claim that failed task writes succeeded.

### Why was rejecting a deletion request reporting a failed response

The request could be rejected successfully and its Slack message updated, then optional task-context storage could fail. That later failure was counted as failed message delivery. Already delivered request confirmations no longer rewrite their context on every refresh, and optional context failures do not mark a successfully delivered response as failed. A regression rejects a deletion request while context storage is unavailable.

### What changed for response speed

Repeated context writes and unchanged invitation-state writes have been removed. Thread edits use the selected task's team references rather than scanning every task's teams. Delegate no longer incurs a background dispatch before opening its dialog. These reduce work on the response path; simulated tests do not establish real Slack response times.

Slack also limits message delivery per conversation. Large histories still require refreshing multiple messages, and task locks coordinate only one running instance. Separate workflow instances can still race. [Slack message rate limits](https://docs.slack.dev/reference/methods/chat.postMessage/).

### Can code eliminate restricted action read only channel errors

The app manifest already enables writable Messages. DeleBot also attempts to reopen an unavailable DM. The completion-order changes remove one connection-lifetime problem, but a workspace refusing messages cannot be overridden in code. If the error persists after restarting `slack run`, verify the installed app's Messages settings and inspect workflow activity. [Slack app Messages settings](https://docs.slack.dev/tools/deno-slack-sdk/guides/using-the-app-manifest/).

### What does the final Message bugs item cover

The item has no reproduction steps. The detailed message cases above are covered; any additional case needs the command sequence, expected text, actual text and whether the message was in a DM or a task thread.

## Verification and Slack smoke test

Automated checks passed: `deno task check`, `deno task test` (443 passed, including 21 new bug set 6 regressions), `deno task lint`, and `deno fmt --check` on the configured source and test files. Regression cases are in `tests/bugset6_test.ts`; existing tests were updated where this bug set changes the required behavior.

After restarting the local app, create two tasks for a second user and accept one while rejecting the other. Confirm that Delegate opens, Cancel restores working controls, and an old extra click has no effect. Check an original card after acceptance and a priority edit. Grant Access and check the recipient's wording. Configure `requests link`, submit a link edit without Access, and approve or reject it. Finally, in a development app containing only disposable tasks, test regular deletion and `delete all`, confirming that all request controls close and deletion notices do not stack.

## Bug set 7 fixes

Implemented 10 December 2026. Verification uses simulated Slack clients and real task
serialization; no live Slack messages or real task data were deleted during testing.

| Reported problem | Change and verification |
| --- | --- |
| Withdraw open requests with `close` | `close` withdraws the sender's pending completion, reopening, deletion, field-change and collaboration requests across visible tasks. Recipient messages are removed; requester confirmations show withdrawal. Accepted collaborators, assignments and other users' requests remain. Failed cleanup can be retried. Stale buttons and replayed close events cannot apply a withdrawn request or cancel requests created later. |
| Delete fails or reports an unconfirmed save | Task reads and saves retry transient Slack errors. Deletion saves a deleted record and cancels pending participation requests in the same write. Errors now distinguish datastore permissions, quotas, expired connections and network failures. Tests cover an unassigned task, transient failed writes, denied writes and failed message cleanup. The original demo's exact Slack failure cannot be established from its generic message alone. |
| Delete reports “Task saved” after deleting the task | Saved deletion and Slack message cleanup are treated separately. A cleanup failure explicitly says the task is deleted and identifies the remaining cleanup. `delete` in the original task thread retries cleanup without recreating or editing the task. Successful deletion updates existing cards without posting a second confirmation. |
| `delete all` fails and must bypass Access | Development reset reads all records directly, including private tasks, without requiring task Access. It marks tasks deleted before removing records. One task's cleanup failure no longer prevents attempts on the others; failed cleanup retains records for retrying. Invitation, request and display cleanup are attempted independently. A second collection includes records created while sending deletion notices. Partial bulk responses retry only failed IDs. |
| Open controls survive deletion | Pending action requests, field requests and collaboration invitations close when deletion is saved. Their delivered request messages are removed where possible; assignment messages lose their actions and show deletion. An approved deletion request retains its approved outcome. Old buttons cannot change the deleted task, even if Slack refuses message cleanup. |
| Pending assignees get amendment DMs | Pending recipients receive their invitation and refreshed cards. New amendment DMs require accepted ownership, accepted collaboration or creator status. A personal Access-granted notice remains an explicit exception. Deletion continues to close pending invitations. |
| Blocking and request-only changes notify everyone | Restriction-only changes refresh task cards but send a confirmation only to their editor. Confirmations identify fields and actions, for example “Links blocked” or “Due date set to request-only”. Ordinary authorized metadata edits still notify accepted participants. |
| Remove request-only restrictions | `remove requests FIELD` removes selected restrictions; bare `remove requests` removes all request-only restrictions. Access is required. Tests verify subsequent edits no longer need approval. |
| Message formatting and collapsed lists | Persistent top-level DM messages have top and bottom borders, including updated invitation outcomes. Short thread confirmations have none; full task cards retain their boundaries. All section blocks request full expansion, including card refreshes, using Slack's documented `expand: true`. Field decisions show ✅ Changes approved, ❌ Changes rejected, or a withdrawal/cancellation indicator, followed by the affected fields. |
| Delegation to bots | Direct assignments, text delegation, collaboration invitations and delegation form submissions check Slack's user profile and refuse bot/app accounts. Slackbot is rejected explicitly. Invalid recipients leave the assignment unchanged and the form invitation usable. |
| Add `phase` | Phase is a persisted optional field, editable with `phase In testing`, replaceable with `edit phase ...`, and clearable with `delete phase`. It supports blocks and request-only proposals. Direct and approved completion set it to `Complete`; reopening clears that automatic value. Existing records need no data migration. |
| Add `git` and case-insensitive edits | `git` aliases `github` for adding, replacing, clearing and restricting the GitHub link field. Bare domains such as `git github.com/example/repo` gain HTTPS. Editing keywords ignore case; the existing capitalised-task-name convention remains. |
| Unhelpful assignment delivery errors | Delivery warnings identify affected people or teams. DM-open, invitation-send, team-membership and invitation-update failures include the Slack operation and error code when available, with an appropriate retry or permissions instruction. Saved task state is distinguished from unconfirmed delivery. Raw exception contents are not included in replies. |

### Verification

`deno task check`, `deno task test` (**469 passed**, including 26 new bug set 7
regressions), and `deno task lint` pass. Source/test formatting and Git whitespace
checks also pass. Existing button-closure tests now check that action controls are
absent while allowing formatted message content.

Slack documents section expansion in its [section block reference](https://docs.slack.dev/reference/block-kit/blocks/section-block/)
and reset batch sizes and partial failures in its [bulk deletion reference](https://docs.slack.dev/reference/methods/apps.datastore.bulkDelete/).
These tests cannot establish real workspace latency or reproduce a local CLI
`event_dispatch_failed` that occurs before command handling. Slack permissions,
quotas and unavailable connections can still prevent delivery; the new responses
report these separately from saved task changes.

### Two-account smoke test

Restart `slack run` so the added Phase datastore attribute is registered. With
account A, create a task for B. Before accepting, B should get one invitation and
no extra amendment DM when A edits the description. Accept as B, then check that a
later description edit by A does notify B. Block a field as A and verify only A
gets its confirmation.

Set `requests due phase` as A. Edit those fields as B and approve or reject as A;
check both accounts' message outcomes. Submit completion and deletion requests as
B, then run `close` as B. A's pending request messages should disappear, B's
confirmations should show withdrawal, and any stale controls should have no effect.

Try `phase In testing`, `GIT github.com/example/repo`, completion, reopening and
`remove requests`. Check a long `ls` task card before and after an edit. Try
delegating to DeleBot or Slackbot; both should be refused. Finally, on disposable
development tasks only, test `delete` and `delete all`, checking the original cards
and open requests in both accounts. Live Slack rendering and delivery remain to be
verified with this smoke test.

## Current deletion behavior

The development `delete all` command has been removed at the user's request.
Historical reset implementation/testing notes below describe retired behavior.
Task creation no longer reads reset state, and callbacks queued by an old reset
are ignored before reading any datastore or dispatching more work. The reset
implementation, reset handler, creation lock and reset-specific tests are removed.

Regular `delete` retains ownership/Access checks and deletion approval requests.
Cleanup is scoped to the selected task and never physically purges task records.
Interrupted deletion can be retried by number or from the cleanup message's thread.
Numeric retry can look up the saved tombstone without restoring its editability or
showing it in normal lists. Number lookup parses only matching task records, so an
unrelated corrupt historical task cannot prevent retrying a deletion.

Regression checks cover inactive/corrupt reset checkpoints during creation,
retired callbacks carrying pending task-removal batches, disabled bulk commands,
regular deletion/retry using a real serialized repository, unrelated tasks and
metadata, private viewing, approval/rejection outcomes, returned-task Delete,
legacy cards and stale controls. Only simulated clients were used; live Slack
latency and delivery need verification after restarting the local app.

Verification after removing reset: **523 tests passed**, including single-task
deletion, creator-return Delete buttons, approved/rejected deletion requests,
numeric/thread retries, stale reset callbacks and creation with old reset state.
Type checking, lint, source/test formatting and Git whitespace checks pass. The
obsolete reset tests were removed or converted to single-task deletion checks.

## Bug set 8 fixes (historical reset notes)

Implemented 11 December 2026. These changes supersede the earlier reports' default
Access and synchronous cleanup behavior. The tests use simulated Slack clients;
no live workspace tasks or messages were deleted.

| Reported problem | Change and verification |
| --- | --- |
| `delete all` reaches `event_dispatch_failed`, then repeatedly logs `token_revoked` | Production reset now uses durable, bounded cleanup jobs instead of refreshing every task and channel timeline in the original command invocation. Each worker processes bounded batches within a six-second work budget (at most 64 steps), then dispatches a fresh workflow if needed. Pages evaluate up to 100 records; cursors and pending IDs survive empty filtered pages. Reset scans each message record store once rather than once per task. Metadata removals and resumed reads use up to 25 IDs per call. Team visibility is checked separately for each task and user. Revoked-token failures stop immediately without continuing datastore calls or trying to update the progress message through that connection. |
| Deletion after a failed reset hits quotas or incomplete-message cleanup | Regular thread deletion, returned-task Delete buttons and approved deletion requests use the same background cleanup. A deleted record closes actions before message cleanup. Retry `delete` in its thread to resume the saved job; reset uses `delete all`. Quota failures pause rather than repeatedly scanning and writing. These changes reduce the request burst; they cannot override Slack's workspace quotas or restore an expired connection. |
| Development `delete all` must bypass task Access | Reset queries records directly, including private tasks, and requires no task ownership or Access. It removes task data only after processing its recorded request messages, invitations and cards. Cleanup also removes orphaned invitation/display records and conversation selections. Deletion-notice pointers and cleanup checkpoints are retained for deduplication and recovery. |
| Pending Accept/Reject controls remain after deletion | Pending action, field and collaboration requests are cancelled in the saved deleted record. Recorded recipient request messages and assignment invitations are removed. Cards show deletion with no controls. A deletion approval reuses its own bot message and preserves an approved outcome. The worker never uses the Slack click timestamp as a message/thread timestamp. Stale controls cannot mutate the deleted task. |
| Replaced assignees see a generic amendment | A previously accepted assignee receives a distinct “You have been unassigned” message when `edit assign` replaces them. Existing invitation outcomes lose their actions. Later notification eligibility checks current assignment nodes rather than historical accepted responses. |
| Existing assignees need to know who joined them | An additive assignment explains which new recipients have been invited. When a new person accepts, existing accepted assignees receive a fellow-assignee notice naming that person. The accepting person does not receive a separate amendment for their own acceptance. |
| Add an Owner field separate from Access | New tasks store the creator in `owners` and start with empty additional Access. Cards show Owners and Access separately. Owners have management rights without redundant Access entries. `access me` by an owner explains that Access is automatic. `owner @person` adds owners; `edit owner @person` replaces them. Only current owners can change ownership and a task must retain 1–20 individual owners. Existing records without the attribute use their creator as owner. Viewing restrictions remain separate. |
| Former assignees, collaborators or Access-only users receive ordinary updates | New amendment DMs go to current task owners and accepted assignees. Removed assignees get their one unassignment notice. Collaborators and Access-only users retain their editing rights but do not receive ordinary amendment DMs merely for those roles. Explicit Access-grant notices, invitations and request outcomes are still delivered to their respective recipients. |
| Field-change requests need rejection notes | Field proposals offer Reject with reason, using the existing rejection form. Validated notes are saved and displayed to the requester with the rejected outcome. Ownership proposals go only to current owners, and `owner me` in a proposal refers to the requester, not the approver. |
| Duplicate field-request messages | Field edits now send one “Changes requested” confirmation. The generic amendment acknowledgement is suppressed. Repeated identical pending proposals reuse the request, recipient controls and requester confirmation; approval/rejection updates those messages in place. |
| Add `block all`, `requests all` and corresponding removal commands | All-field commands expand to the complete supported field list, including Owners and Phase. Existing Access/ownership checks still apply; block/request restrictions cannot grant ownership or remove the last owner. |
| Slack/Security accounts can be assigned tasks | Recipient checks reject Slackbot, Slack's system account and Security account identifiers, bot/app accounts, deactivated/profile-only users, external users and profiles that do not verify membership in the task's workspace. Enterprise users can qualify through their workspace membership list. Text commands, delegation forms and approved assignment proposals use the checks. |

### Why this is more than another warning-text change

Slack documents a **15-second limit for locally run custom functions**, versus
60 seconds when deployed, and notes that local timeouts can produce `token_revoked`.
The earlier bug set 8 trace shows substantial cleanup work before revocation, which is
consistent with exceeding that limit. The log alone cannot establish why every
`event_dispatch_failed` occurred. The implementation saves progress and hands off after a bounded batch,
leaving time for checkpointing and dispatch on the same connection. [Slack custom-function timeouts](https://docs.slack.dev/tools/deno-slack-sdk/guides/creating-custom-functions/).

Slack datastore query limits apply to records evaluated before filtering. The
worker therefore preserves cursors even for empty result pages and keeps pending
record IDs while processing a page. The test datastore now simulates those semantics
and stable cursors when records are deleted. [Slack datastore query pagination](https://docs.slack.dev/reference/methods/apps.datastore.query/).

The current Slack system notification account is `USLACK`; checking only
`USLACKBOT` misses it. Workspace membership is additionally required, so a Slack
Connect profile returned by `users.info` is not sufficient on its own.
[Slack system account change](https://docs.slack.dev/changelog/2026/06/17/system-notifications/),
[Slack user profiles](https://docs.slack.dev/reference/objects/user-object/).

### Verification and limits

`deno task check`, `deno task test` (**495 passed**, including 26 new bug set 8
regressions), `deno task lint`, formatting checks and Git whitespace checks pass.
Regression cases cover long histories, private tasks, team-restricted visibility,
filtered query pages, revoked connections, quotas, dispatch failures, resumed
cleanup, forged/stale callbacks, button approvals, notification audiences, ownership,
field-request deduplication and rejection notes. Private-task confirmations are sent
in DMs, and old public copies of a now-private task are removed without printing its
identity there.

Cleanup requires the local process to stay running. If Slack stops a worker, a quota
blocks it or a continuation cannot be dispatched, its saved checkpoint can be resumed
with the original command. The progress message updates in place when possible;
an already-revoked connection cannot update it. Extremely slow individual Slack API
calls can still time out. Task locks coordinate one process, not separate hosted
instances, and Slack sends plus datastore writes are not a cross-service transaction.
Stable message IDs and saved revisions make retries safe for the covered cases.

Restart `slack run` to register the Owners attribute and `task_maintenance` datastore.
No additional event trigger is required: cleanup reuses the existing delegation
continuation workflow. Live Slack delivery, latency and rendering remain to be
checked after restarting; automated tests do not establish those properties.

### Two-account smoke test

1. Create a task as A. Confirm Owners lists A and Access shows None. Run `access me`;
   A should be told they already have ownership rights. Grant B Access and verify B
   can edit without appearing as an owner. Test ownership transfer separately.
2. Assign a task to B and accept as B. Replace B with A using `edit assign me` and
   check B's unassignment notice. Edit the description again; B should get no new
   amendment. On a second task, add A after B accepts and check the added-assignee
   wording and the fellow-assignee message after acceptance.
3. Run `requests all` as A on a task assigned to B. Change a due date as B, then
   reject as A using a reason. B should see one request confirmation updated with
   the rejection and reason. Repeat an identical pending proposal to check reuse.
   Test `block all`, `unblock all` and `remove requests all` as well.
4. Try assigning/delegating to Slack, Slackbot and Slack Security; each should be
   refused. A regular workspace person should still receive their invitation.
5. On disposable development tasks only, delete a task with pending requests and
   watch the single progress message finish. Verify the other account's controls
   disappear. Test `delete all` with several tasks, including a private task the
   reset caller does not own. If interrupted, restart the app and rerun the same
   command to resume; it should finish without duplicate invitations or notices.


### Deletion follow-up: 11 December 2026

The latest supplied trace showed **30 continuation workflows over about 69 seconds**,
20 distinct display cursors, and only four display removals. It was progressing
through historical metadata; no repeated cursor or cleanup failure was present
before the manual interrupt. The one-step/10-record worker design made this
unacceptably slow even with one remaining task. The earlier simulated tests
incorrectly treated a small amount of work per invocation as sufficient evidence
of good overall cleanup performance.

The revised reset marks tasks first, scans assignments, displays and legacy
conversation references globally, notifies the eligible current audience, then
removes task records. It caches task reads within a worker, buffers display metadata
removals, batches remaining-page reads, and checkpoints short groups of idempotent
message operations. Bulk-removal intent is persisted before deleting records;
partial failures retain only failed IDs, including their original completion
counts. Existing active checkpoints migrate without manual datastore edits.

The returned-task Delete action now preserves its reused confirmation through all
cleanup phases. Legacy cards lose their controls, missing cards do not suppress
necessary deletion notices, and ordinary deletion preserves interleaved tasks while
collapsing consecutive duplicate copies. Extremely large coalescing plans fall back
to closing each card to keep the checkpoint bounded. Corrupt task records are marked
deleted and purged during reset, while permission/network failures still pause
safely. Task-specific visibility checks and recipient-DM verification prevent
private identities from leaking through another task's cached policy or a misbound
old receipt.

With a simulated production repository, one task assigned to another person now
needs **one worker and 51 API calls**, compared with 23 workers and 75 calls before
this follow-up (excluding workflow-dispatch overhead). A task plus 1,000 old rows
in each message record store uses 36 total queries; four tasks with that same old
history also use 36. These are deterministic call counts, not measured Slack
response times. Every actual Slack message still requires its own update/removal.

The follow-up regressions cover sparse historical metadata, interrupted writes,
partial read/removal batches, legacy checkpoints, malformed records, old card
recovery, duplicate-card ordering, missing receipts, task-specific private viewing
and a clock that charges time for each API call. No live workspace was modified.

Final verification: **538 tests passed**, including 43 follow-up deletion
regressions. Type checking, lint, source/test formatting and Git whitespace checks
also pass. Restart `slack run`, then rerun the interrupted `delete all`; its saved
job migrates automatically. Live workspace throughput remains to be verified.

## Bug set 9 fixes

16 December 2026. Changes remain uncommitted. The implementation keeps the existing command, notification and cleanup paths.

| Report | Fix |
| --- | --- |
| Warning icons, console failures and trouble with simultaneous work | Ordinary refreshes previously rescanned legacy conversation records and rewrote old confirmations repeatedly. Legacy recovery is now recorded once, unchanged cards and confirmations skip repeat writes, and refresh scans evaluate 1,000 records per page instead of 100. Quota and revoked-connection failures stop the remaining delivery work rather than cascading through other recipients. |
| Generic assignment updates | Assignment confirmations identify who was invited, assigned, accepted, rejected or unassigned. The assigner receives a named acceptance. |
| Invitation notices become misleading | Existing assignees' notices retain their invitation references and update in place when the invitee accepts or rejects. Self-assignment is immediately described as assigned. |
| Empty Access shows None | Empty additional Access now prints blank. |
| Amendments omit the new data | Field amendments show their resulting values, including links, description, phase and permissions. Owner additions use a personal ownership message and suppress the incidental Access change caused by removing redundant permissions. |
| Rejection lacks an actor | Approval, field-change and collaboration decisions name the person who responded, retaining rejection reasons. |
| Cannot inspect restrictions | Added `view blocked` and `view requests`, including numbered forms outside a task thread. These do not modify the task. |
| Ownership should always require a request from non-owners | New tasks default Owners to request-only; older tasks receive the same effective policy. Only current owners can approve or reject ownership requests. Blocking Owners prevents requests, and unblocking restores request-only. Explicit removal is refused; removing all optional restrictions preserves Owners and explains why. |
| Deletion produces several contradictory messages | If cleanup cannot start after deletion was saved, one reply confirms that deletion and explains how to retry cleanup. Ordinary assignment/request refreshes are skipped for that failed cleanup launch. |

### Verification and limits

The full suite passes **537 tests**, including **14 new bug set 9 regressions**. Tests cover the message transitions, default ownership restrictions, decision actors, read-only restriction views, cleanup-launch failure and quota handling. A fixture with 5,000 unrelated conversation records requires at most six legacy queries on its first edit and none on subsequent edits; this is a deterministic call-count check, not live Slack timing.

The supplied `event_dispatch_failed` trace alone does not establish its cause. Slack documents a 15-second local custom-function timeout, so repeated history work is a credible contributor that these changes reduce. A stopped local server, an unavailable Slack connection, or a genuine quota restriction can still prevent delivery. Live Slack verification remains outstanding. [Slack function timeouts](https://docs.slack.dev/tools/deno-slack-sdk/guides/creating-custom-functions/), [datastore pagination](https://docs.slack.dev/tools/deno-slack-sdk/guides/retrieving-items-from-a-datastore/).

After restarting `slack run`, verify one invitation acceptance and rejection, one self-assignment, one ownership request, `view requests`, and an amendment showing its new value. Existing deletion cleanup can still be retried from the original task thread.

## Bug set 10 fixes

Changes are in the working folder and remain uncommitted. These fixes extend the
existing command parser and message tracking.

| Report | Fix |
| --- | --- |
| Original assignment reply still says invited after acceptance | Assignment replies retain their invitation references and update in place after acceptance, rejection or delegation. Other field changes in a combined reply are retained. |
| Restrictions cannot be set during creation | Creation accepts commands such as `task Name assign @person block due request link`. Restrictions survive storage and apply immediately. Owners remains request-only unless blocked. |
| Missing singular request keyword | `request` aliases `requests`, including `remove request` and `view request`. |
| Repeated optional label in rejection form | The label is now `Reason`; Slack supplies the optional indicator. |
| Original restriction view becomes stale | `view requests` and `view blocked` replies update in place. Unchanged text skips message writes. `clear` and `space` pause older assignment summaries and restriction views in that user's DM; new views update again. Visibility revocation and deletion still apply. |
| Missing remove block alias | `remove block FIELD` and `remove block all` work like `unblock FIELD` and `unblock all`, including numbered commands. |

Verification: **549 tests passed**, including **12 bug set 10 regressions**. These
cover command aliases, creation-time enforcement after storage, assignment
acceptance/rejection, live restriction views, unchanged-message caching, per-user
separators, visibility revocation, the rejection form, and changes made while Slack
is posting a reply. Type checking, lint, formatting and whitespace checks pass.

Live Slack verification remains outstanding. Restart `slack run`, then check a new
assignment's acceptance, creation with `block due request link`, and an existing
`view requests` reply before and after `space`.
