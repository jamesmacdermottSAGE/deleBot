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
