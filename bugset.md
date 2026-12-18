# Bug Sets

## Index

- [Bug Sets](#bug-sets)
  - [Index](#index)
  - [Key](#key)
  - [Key Rules](#key-rules)
  - [Bug Set 1](#bug-set-1)
  - [Bug Set 2](#bug-set-2)
  - [Bug Set 3](#bug-set-3)
  - [Bug Set 4](#bug-set-4)
  - [Bug Set 5](#bug-set-5)
  - [Bug Set 6](#bug-set-6)
  - [Bug Set 7](#bug-set-7)
  - [Bug Set 8](#bug-set-8)
  - [Bug Set 9](#bug-set-9)
  - [Bug Set 10](#bug-set-10)
  - [Bug Set 11](#bug-set-11)

## Key

- `->` means "delegates to" - this takes highest priority
- `,` means "then"
- `<->` means "collaborates with"
- `+` means "accepts"
- `!` means "declines"
- `|` separates branches
- `^` means "updates task"
- `^^` means "makes request update"
- `^+ , ^!` means "accepts/rejects update request"
- `*` means "blocks a field from being amended" (unless user has access)
- `**` means "sets field alteration to request only" (unless user has access)s
- `**!` means "removes field alteration being request only"
- `||` separates task trees that remain related
- `close` means closes all open requests made by the user ie. deletion collaboration etc.
- `x(t)` means user `x` creates task `t`
- `t(x)` means task `t` is assigned to user `x`
- `t(f = d)` means for task `t` field `f` is set as data `d`
- `x , y, z, x1, x2, ...` = users , `t, t1, t2, ...` = task, `f, f1, f2, ...` = arbitrary fields of a task, `d, d1, d2, ...` = arbitrary values of data
- `=` means results in. This does not change the flow, but is instead can be used as an indicator for current task state

## Key Rules

- For all flows `F` assume flow is operated on task `t` unless stated otherwise

## Bug Set 1

- Access me in task thread not working - fix me keyword
- Access me returns huge paragraph - fix prev bug and shorten return paragraph
- Completion/deletion request rejection should display rejection, not just request confirmation
- All messages should display the task number and name, i.e. if a task is deleted or a completion request is rejected, it should show the name and number of the task involved
- Continuing on this: user should be able to reply in thread, e.g. "assign x", in response to any task-related message, i.e. "task 123 completion rejected"

## Bug Set 2

- Ensure deadlock prevention - implement locks on tasks?
- Reassigning a task already assigned to someone reopens the assignment request for the original assignee - add a new response for that. Currently it displays the new assignment accept/reject message; we want a new case
- Rework `ls` - when `ls` is used in a task thread it should print the task that is the subject of the current thread the user is in. Also add the keyword `complete` to `ls` to only show completed tasks; the default will only display incomplete tasks
- Add a tick or X emoji for deletion/completion requests to improve the visual
- Change the keyword `done` to `complete`; add the keyword `incomplete` in task editing that removes completion from a task. This must be request based, and the user must have access
- Getting a bug when just running `assign x` to a task. It unexpectedly broke, but worked on an identical rerun. Terminal output:

  ```text
  2026-11-12 13:30:35 [info] [Datastore:tasks] (Trace=Tr0CH8UUL32Q) Datastore get succeeded with 'id: D0CE1ALD9ST:1794489977.611629'
  2026-11-12 13:30:36 [error] [Fn0CE0CG6C0M] (Trace=Tr0CH8UUL32Q) Function 'Handle a DeleBot task command' (app function) failed
          event_dispatch_failed
  2026-11-12 13:30:36 [error] [Wf0CE5FQ82CS] (Trace=Tr0CH8UUL32Q) Workflow step 'Handle a DeleBot task command' failed
  2026-11-12 13:30:36 [error] [Wf0CE5FQ82CS] (Trace=Tr0CH8UUL32Q) Workflow 'DeleBot replies' failed
          Function failed to execute
  2026-11-12 13:30:36 [error] [Fn0CDQA0AD71] (Trace=Tr0CH8UUL32Q) Function 'DeleBot replies' (workflow function) failed
          Function failed to execute
  ```

- Improve the update response message from `(Tick Emoji) Task #3644025515275626: 3 — Updated.` to remove the em dash and display which field has been completed
- Edge case: for `x -> y -> x`, consider this as the task bouncing back to the creator
- Edge case: for `x -> (y -> x | z)`, this can be considered as y rejecting the task: update the task to show that y rejects it, but the task should not bounce back until z acts
- A user with access should always be able to edit a task, regardless of whether they are a creator or collaborator
- The collaboration request message should update once the invitee has responded, i.e. accepted or rejected the collaboration
- Update messages should be shown to everyone, not just in response to the thread the task was edited in. For example, `x -> y`, `y <-> x+ | x^` = y should show that update in their own thread

## Bug Set 3

- Notify the user when their task is deleted, and identify the user who deleted it in the deletion message (e.g. "Deleted by ...").
- Fix the task acceptance form remaining open after clicking Accept, even when the task is accepted and assigned.
- Investigate the "Task saved. Earlier task messages could not be refreshed; list the task again for its latest state." popup.
- Improve bot response speed.
- Fix deleted tasks continuing to display their previous version. Terminal output:

  ```text
  2026-11-12 15:07:21 [error] [Fn0CE0CG6C0M] (Trace=Tr0CGQU94MU7) Function 'Handle a DeleBot task command' (app function) failed
          Reply sent, but I couldn't remember its task context. Use the task number for your next update.
  2026-11-12 15:07:21 [error] [Wf0CE5FQ82CS] (Trace=Tr0CGQU94MU7) Workflow step 'Handle a DeleBot task command' failed
  2026-11-12 15:07:21 [error] [Wf0CE5FQ82CS] (Trace=Tr0CGQU94MU7) Workflow 'DeleBot replies' failed
          Reply sent, but I couldn't remember its task context. Use the task number for your next update.
  2026-11-12 15:07:21 [error] [Fn0CDQA0AD71] (Trace=Tr0CGQU94MU7) Function 'DeleBot replies' (workflow function) failed
          Reply sent, but I couldn't remember its task context. Use the task number for your next update.
  ```

- When access is initiated, grant access only to the creator. Add `access all` to grant access to everyone, rather than granting everyone access at task creation.
- When a completion request is made with `x^(access = x) -> y, y^^(complete = true), x^+`, send the completion request only to the person who made the request. The request message should update instead of being posted again, so the requestee does not receive a duplicate. Apply the same behavior to collaboration requests, and send the assignee a confirmation that updates rather than creating multiple messages.
- Allow an optional message when rejecting requests (e.g. deletion or reopening requests) to provide more information to the requestee. Add the keyword `reopen`, identical to `incomplete`.
- Remove task numbers from messages except for initial task creation and task lists. For example, a request should show the task name followed by the request, rather than the long task number and name.
- Update the delegation text box to accept only person or team mentions, with no free text. Consider allowing multiple mentions.
- Fix the assignment message delivery/update failure after using `ls` on a task bounceback: "Your response was saved, but some assignment messages could not be delivered or updated. Retry this response, or update the task to retry delivery."
- Investigate the `restricted_action_read_only_channel` error when sending a reply in a DM, which seems to occur after the server has been running while the computer is off or idle:

  ```text
  09:59:45 [error] [Fn0CE0CG6C0M] (Trace=Tr0CHHJL04JV) Function 'Handle a DeleBot task command' (app function) failed
  Cannot send reply: restricted_action_read_only_channel
  ```

- Remove the `clear` function and replace it with a `space` keyword that prints a large block in the chat to help users separate information in their DM.
- Fix collaboration rejection failing with "I could not apply this response. Please try again." Terminal output:

  ```text
  2026-11-13 11:48:34 [error] [Fn0CE0CG6C0M] (Trace=Tr0CHL88C9L4) Function 'Handle a DeleBot task command' (app function) failed
          Reply sent, but I couldn't remember its task context. Use the task number for your next update.
  2026-11-13 11:48:34 [error] [Wf0CE5FQ82CS] (Trace=Tr0CHL88C9L4) Workflow step 'Handle a DeleBot task command' failed
  2026-11-13 11:48:34 [error] [Wf0CE5FQ82CS] (Trace=Tr0CHL88C9L4) Workflow 'DeleBot replies' failed
          Reply sent, but I couldn't remember its task context. Use the task number for your next update.
  ```

- When a task is assigned to two people, show a rejection message in the thread when either assignee rejects. Currently, the message appears for the first assignee but not the second.

## Bug Set 4

- Fix task deletion displaying a second message instead of only updating the original. Send deletion notifications in DMs so users can see them without opening the thread; also notify users about amendments.

  Example:

  ```text
  DeleBot Dev (local) [11:45 AM]
  test

  :wastebasket: Deleted by @JamesM2.
  ```

- Include who amended a task in the amendment message, and replace the tick emoji with a unique amendment emoji.
- Investigate the assignment message delivery/update failure:

  ```text
  Your response was saved, but some assignment messages could not be delivered or updated. Retry this response, or update the task to retry delivery.
  ```

- Fix the bounceback case where `x -> y(t1, t2, t3, t4)`, `y(+t1, !t2, !t3, +t4)` sends the task back to `x`, but `x` does not receive a decision notification to accept or delete it. The equivalent `t2` case works as expected.
- Ensure accepted assignees can make collaboration requests, while access is still required to delete and complete tasks. For example, with `x^(access = x) -> y+`, `y <-> x`, `y` incorrectly receives "Only the accepted assignee can invite collaborators."
- Add a `block` command (for example, `block x`) to prevent editing field `x` unless the user has been granted access.
- Blank action buttons after they are clicked or while processing (for example, accepting a task or rejecting a collaboration request) to prevent repeated clicks from breaking the bot.
- Improve rejection response speed.
- Update the `space` message: remove the two lines at the top and bottom so it appears as a large blank message, and increase its size to fill computer screens and look like a new DM.
- Investigate the error when running `delete all`; it may be related to the computer being switched off or idle:

  ```text
  2026-11-17 09:37:55 [info] [Wf0CE5FQ82CS] (Trace=Tr0CJ82Y1G75) Event trigger successfully started execution of function 'DeleBot replies'
  2026-11-17 09:37:55 [info] [Fn0CDQA0AD71] (Trace=Tr0CJ82Y1G75) Function 'DeleBot replies' (app function) started
  2026-11-17 09:37:55 [info] [Wf0CE5FQ82CS] (Trace=Tr0CJ82Y1G75) Workflow 'DeleBot replies' started
  2026-11-17 09:37:55 [info] [Wf0CE5FQ82CS] (Trace=Tr0CJ82Y1G75) Workflow step 1 of 1 started
  2026-11-17 09:37:55 [error] [Fn0CE0CG6C0M] (Trace=Tr0CJ82Y1G75) Function 'Handle a DeleBot task command' (app function) failed
          event_dispatch_failed
  2026-11-17 09:37:56 [error] [Wf0CE5FQ82CS] (Trace=Tr0CJ82Y1G75) Workflow step 'Handle a DeleBot task command' failed
  2026-11-17 09:37:56 [error] [Wf0CE5FQ82CS] (Trace=Tr0CJ82Y1G75) Workflow 'DeleBot replies' failed
          Function failed to execute
  2026-11-17 09:37:56 [error] [Fn0CDQA0AD71] (Trace=Tr0CJ82Y1G75) Function 'DeleBot replies' (app function) failed
          Function failed to execute
  ```

- When a user rejects any request, notify them in their DM (for example, "You rejected task t").
- Add priority emojis: two exclamation mark emojis for `p1`, one for `p2`, and none for other priority values.
- Shorten the README substantially and remove comments from files.
- (Follow-up to Bug Set 3) When a task assigned to two people is rejected by both, show the second person's rejection in the original creation thread before continuing the usual bounceback procedure. The first person's rejection currently appears; the second person's does not.

## Bug Set 5

- Don't send the person who deletes a task a DM confirming its deletion; only notify users who did not initiate the deletion. Apply the same rule to amendments: don't notify the person who made the amendment, but continue notifying other affected users. This should also apply to `delete all`.
- Support sending messages without notifications. For example, users should not be notified when they run the `space` command.
- Remove due-date validation so users can enter custom due dates such as "tomorrow".
- Investigate tasks created in quick succession not being confirmed. For `x -> y(t1,t2)`, `t2` sometimes does not come through and its creation thread displays "I couldn't confirm that the changes were saved. Check the task before trying again." No server-side errors were reported, and the issue could not be reproduced on a second attempt; it may be timing-related.
- Ensure `delete all` and regular delete responses close and update all open requests. For example, after `x -> y | x^(delete)`, `y` should no longer be able to accept or reject the request.
- Spend additional time investigating this task-transaction error:

  ```text
  Your response was saved, but some assignment messages could not be delivered or updated. Retry this response, or update the task to retry delivery.
  ```

- Ensure `delete all` notifies assigned users who did not run the command that their task was deleted by the user who ran it, matching regular deletion behavior.
- Investigate this error when submitting a collaboration request with a reason:

  ```text
  2026-11-17 11:57:15 [info] [Datastore:tasks] (Trace=Tr0CJK6BSR0U) Datastore get succeeded with 'id: D0CE9CA5MV3:1794916521.391629'
  2026-11-17 11:57:15 [error] [Fn0CE0CG6C0M] (Trace=Tr0CJK6BSR0U) Function 'Handle a DeleBot task command' (app function) failed
          Slack could not be reached. Check the app's workflow activity log.
  2026-11-17 11:57:15 [error] [Wf0CE5FQ82CS] (Trace=Tr0CJK6BSR0U) Workflow step 'Handle a DeleBot task command' failed
  2026-11-17 11:57:15 [error] [Wf0CE5FQ82CS] (Trace=Tr0CJK6BSR0U) Workflow 'DeleBot replies' failed
          Slack could not be reached. Check the app's workflow activity log.
  2026-11-17 11:57:16 [error] [Fn0CDQA0AD71] (Trace=Tr0CJK6BSR0U) Function 'DeleBot replies' (workflow function) failed
          Slack could not be reached. Check the app's workflow activity log.
  ```

- Remove the action buttons from deleted requests and invites; for example, deleted collaboration requests should no longer show Accept or Reject.
- Send task-update messages only to users who need to know about the update. For `x^(access = x) -> y+`, `y` should not receive an update merely for accepting the invite, and `x` should not receive an update for making the amendment. However, if `x -> (y+,z+) | z^(links)`, notify `x` and `y` that the links changed, since neither was involved in that change.
- Make the `assign` keyword add assignees rather than replace them. The `edit assign` operation should replace all current assignees with the users specified:

  ```text
  x -> y+ | x -> z+ = t(y,z)
  x -> y+ | x^(-> z+) = t(z)
  ```

- Do not show blocked fields in the task description. For example, if `link` is blocked, omit the `Links:` field; also avoid telling `y` that the field is blocked when `x *(link) -> y+ ^(link)` is run.
- Add the `requests f` keyword. Users should not be able to directly change blocked fields, but `requests f` should let them request changes to field `f`; send the request to all users with access.
- Document `*` for blocking fields and `**` for requesting changes to fields.
- Prevent multiple button actions from being processed. After a user clicks an action such as Delegate or Reject, the button should update immediately and further clicks should be ignored. If an immediate update is not possible, process only the first click and ignore subsequent clicks. For example, opening and closing the delegation page after clicking Reject should not cause the rejection to be processed unexpectedly.
- Keep deletion notifications current and avoid stacking consecutive duplicate notifications for the same task. For the sequence `t1,t2,t1,t1,t1,t2,t1,t1,t1,t1`, if `t1` is deleted, the notifications should be `t1 DELETED, t2, t1 DELETED, t2, t1 DELETED`, rather than a deletion message for every occurrence. Update existing notifications instead of sending a new message each time a task is deleted.
- Add `||` to the documentation to separate task trees that are still related to one another.
- For `x^(name = 't') || x^(name = 't')`, the second tree is not accepted. The bot reports that the task already exists and then displays the task, whether the user is editing a task to use an existing name or creating a task with an existing name.

## Bug Set 6

- `x -> y! | x^(delete)` , y is receiving a new notification for this task that it has been deleted, even though they have rejected the task and have no involvement in it
- Make new date keywords : using tomorrow will update the task with tomorrows date rather than ‘tomorrow’ this goes for days too ie 3 days updates to the date in 3 days. Not using a keyphrase, allows anything else, ie due soonish
- `x -> y(t1+,t2!)` still results in errors when performed in quick succession :

  ```text
  I could not finish this assignment response. Retry it, or use the task's thread. The saved task state will be checked before applying it again.

  2026-11-30 13:17:09 [error] [Fn0CE0CG6C0M] (Trace=Tr0CN0EFT0JE) Function 'Handle a DeleBot task command' (app function) failed
          Slack is refusing messages in this DM. Restart DeleBot and check that the app Messages tab allows messages. Your saved task changes are retained.
  2026-11-30 13:17:09 [error] [Wf0CE5FQ82CS] (Trace=Tr0CN0EFT0JE) Workflow step 'Handle a DeleBot task command' failed
  2026-11-30 13:17:09 [error] [Wf0CE5FQ82CS] (Trace=Tr0CN0EFT0JE) Workflow 'DeleBot replies' failed
          Slack is refusing messages in this DM. Restart DeleBot and check that the app Messages tab allows messages. Your saved task changes are retained.
  2026-11-30 13:17:09 [error] [Fn0CDQA0AD71] (Trace=Tr0CN0EFT0JE) Function 'DeleBot replies' (workflow function) failed
          Slack is refusing messages in this DM. Restart DeleBot and check that the app Messages tab allows messages. Your saved task changes are retained.
  ```

- (From bs5) - delete all and delete responses should ensure all open requests are closes and updated. `x -> y | x^(delete)` , y’s ability to accept/reject request remains open when that message should be deleted
- Make clear do the same thing as space
- Make a new document named bugReports, that will give some detailed info or questions in bugset ie when a bug has a question Is it possible for the bot to send a message without notification? User shoudnt be notified when they run command space for example. It will write the question then response in this document, so when ai fixes a bugset, it will perform fixes and provide details on things like these
- (From bs5) - Your response was saved, but some assignment messages could not be delivered or updated. Retry this response, or update the task to retry delivery. has turned into: The task was saved, but some assignment notifications could not be delivered. DeleBot will retry pending notifications when you next update this task. ??
- bot is still very very slow
- `x(t) | y^^(delete) | x^!` gives x message :

  ```text
  Only visible to you
  The response was saved, but some messages could not be updated. Try again.
  ```

- (From bs5) - assign keyword should add assignees not replace the current one, edit assign should replace all current assignees with users that follow ie `x -> y+ | x -> z+ = t(y,z)` but `x -> y+ | x^(-> z+) = t(z)` , still not working, assign me is removing the previous assignee
- Error on console:

  ```json
  {"event":"slack_call_failed","operation":"dm_context.put","error":"team_quota_exceeded"}
  ```

- In thread, for `x^(f)` they should not be told who it is amended by in their own thread ie:

  ```text
  access @JamesM2
  :memo: t2 Access updated. Amended by @sd0ce7evgx09_user.
  ```

  For `x -> y+ | x^(access y)` y gets t2 Access updated. Amended by @sd0ce7evgx09_user. but should get unique message saying that they have been granted access to t2 here
- Thread tasks are not staying in date, for both y updating t and even assignments as shown

  ```text
  task t2 assign @JamesM2
  Created task #487001913926051.

  Task #487001913926051: t2
  Assignees: @JamesM2 :hourglass_flowing_sand: Pending
  Description:
  Due:
  Priority:
  Access: @sd0ce7evgx09_user
  Links:
  Jira:
  GitHub:
  Created by: @sd0ce7evgx09_user
  Completed:
  ━━━━━━━━━━━━━━━━━━━━
  t2 @JamesM2 :white_check_mark: Assignment accepted.
  access @JamesM2
  :memo: t2 Access updated. Amended by @sd0ce7evgx09_user.this is still showing when y updated p to 1, and as shown, assignee is pending despite showing that they accepted
  ```

- Block command its completely removing the field from viewing. It should still be viewable but not amendable to assignees with no access
- All delebot dms should be appropriately seperated, it looks a bit of a mess right now
- Add unblock and remove requests which can be used to remove block and requests restrictions
- requests doesnt work

  ```text
  requests link
  t

  You already have access to change these fields directly.requests should change fields to only be changeable by users with access, those without access can request this field to be changed
  ```

- Delegate doesnt even work anymore, clicking on it updates to processing response but nothing happens
- (From bs5) - While the buttons do update to processing response after one is clicked, pressing delegate, reject ,(delegation page opens), close delegate page, the reject is then processed. Button update is ideally instant and users cannot click multiple. If not possible, whatever is clicked first is counted, all buttons clicks after are voided
- (From bs5) - When a task is deleted, notification stack needs to be sorted. For notifications about : t1,t2,t1,t1,t1, t2, t1, t1, t1, t1 and t1 deleted, notifications should be up to date, currently the user receives

  ```text
  :wastebasket: Deleted by @JamesM2.
  t2

  :wastebasket: Deleted by @JamesM2.
  t2

  :wastebasket: Deleted by @JamesM2.but there should only be 1 message about the same task being deleted consecutively so for t1,t2,t1,t1,t1, t2, t1, t1, t1, t1, we should get t1 DELETED, t2, t1 DELETED, t2, t1 DELETED rather than deletion message after deletion message.
  These messages also stack up as new messages are sent out when a task is deleted
  ```

- (From bs5) - `x^(name = 't') || x^(name = 't')` , second tree isnt accepted and task isnt created as user is either trying to edit the task to have the same name or creating a task with an existing name. When user does this, bot shows task already exists, then prints the task
- (From bs5) - Tasks can have keywords in their name, provided they are capitalised task Assign should create task named Assign, no error or problem responses should change, jsut allow for this to happen

  ```text
  task Assign
  A task needs a name immediately after task. Quote names containing field words, e.g. task "Review due dates". Run task ? for help.
  ```

## Bug Set 7

- Add keyword close  to close all open requests, ie `x -> y+`, `y ^^(delete)`, y close  the deletion request will be withdrawn and message to x  regarding the request will be deleted. Also close definition as closes all open requests, ie completion/deletion

  sd0ce7evgx09_user  [1:48 PM]

- (Note to self) Formulate a consistent and solid response formatting system for bot messages and updates

  sd0ce7evgx09_user  [9:29 AM]

- delete all is not working and failing

  [9:30 AM]

- delete on a task is giving

  ```text
  DeleBot Dev (local)  [9:30 AM]
  Task #194686684897904: fieldEdit

  Assignees:

  Description:

  Due:

  Priority:

   2 replies
  ```

  sd0ce7evgx09_user  [9:30 AM]

  ```text
  delete
  DeleBot Dev (local)  [9:30 AM]
  I couldn't confirm that the changes were saved. Check the task before trying again.
  ```

- ensure delete is working
  [9:31 AM]

- delete all should bypass access rights as it is a dev command that will be removed in release

  [9:34 AM]

- `x -> y = t` Assignees updated. Amended by @sd0ce7evgx09_user. for y despite not even accepting the task. y shouldnt get updates on t until accepted

  image.png sd0ce7evgx09_user  [9:45 AM]

-  can we fix the thing causing this message :

  ```text
  JamesM2  [9:43 AM]
  task a11 assign @sd0ce7evgx09_user
  4 replies
  DeleBot Dev (local)  [9:43 AM]
  Task #2531305604973650: a11

  Assignees: @sd0ce7evgx09_user :hourglass_flowing_sand: Pending

  Description:

  Due:

  Priority:

  Access: @JamesM2

  Links:

  Jira:

  GitHub:

  Created by: @JamesM2

  Completed:

  ━━━━━━━━━━━━━━━━━━━━
  JamesM2  [9:44 AM]
  delete
  DeleBot Dev (local)  [9:44 AM]
  :wastebasket: a11 Deleted by @JamesM2.
  [9:44 AM]
  a11

  Task saved. Earlier task messages could not be refreshed; list the task again for its latest state.
  [9:45 AM]
  ```

- (From bs5) - delete all and delete responses should ensure all open requests are closes and updated. `x -> y | x^(delete)` , y’s ability to accept/reject request remains open when that message should be deleted

  [9:48 AM]

- ls is currently printing not the whole task, showing buttom show more/show less, ensure full message is always printed with no option to collapse/expand

  sd0ce7evgx09_user  [9:56 AM]

- x,y should not receive notifications ie

  ```text
  DeleBot Dev (local)  [9:48 AM]
  :memo: blocking Blocked fields updated. Request-only fields updated. Amended by @sd0ce7evgx09_user.
  ```

  for `x -> y+ | x*(f)` this is the same for making a field request only `x -> y+ | x**(f)`
  [9:58 AM]

- Thread response message should look nicer
  sd0ce7evgx09_user  [9:48 AM]

  ```text
  block links
  DeleBot Dev (local)  [9:48 AM]
  :memo: blocking Blocked fields updated. Request-only fields updated.
  ```

  to maybe look like field f has been blocked, and should only show as confirmation to the person blocking the field
  [9:59 AM]

- can we remove seperation lines in thread apart from when tasks are printed ie

  ```text
  DeleBot Dev (local)  [9:48 AM]
  ---------------------------
  blocking

  You need Access to change blocked fields or their restrictions.
  ```

  sd0ce7evgx09_user  [10:15 AM]

- Make field request accept/rejection look nicer, add emojis or something? Currently:

  ```text
  DeleBot Dev (local)  [10:14 AM]
  blocking

  field change request for due date was rejected.
  [10:14 AM]
  blocking

  field change request for due date was fulfilled.
  [10:16 AM]
  ```

- Can all delebot messages in the Dm chat (ie not threads) be seperated at the top and bottom by a line?
  sd0ce7evgx09_user  [10:24 AM]

- In thread, remove requests `(x**!(f))` should remove need to request to change field f or running just remove requests removes need to request on all fields
  [10:24 AM]

- User should not be able to delegate any bots ie delebot and slackbot
  [10:26 AM]

-  Add field phase, purpose of this is to describe the current phase of development ie to do, in testing etc, if task is marked as complete, phase will be automatically be set as complete

  sd0ce7evgx09_user  [10:32 AM]

- Add keyword git ie `x(t)`, `x^(git = github.com)`  , enabling users to link the github page via command git rather than typing github. Still allow users to use github though. All edit field commands should be case insensitive

- Implement better response messages as to whats going wrong, try be more descriptive instead of returning messages like

  ```text
  Your response was saved, but some assignment messages could not be delivered or updated. Retry this response, or update the task to retry delivery.
  ```

## Bug Set 8

- delete all is still erroring

  ```text
  2026-12-10 13:23:00 [info] [Datastore:task_displays] (Trace=Tr0CS5Q3DWAU) Datastore query succeeded with '{"expression":"#channel = :channel","expression_attributes":{"#channel":"channel_id"},"expression_values":{":channel":"D0CE9CA5MV3"},"limit":100,"cursor":"eyJfX2NWaVhnOTJ4Ym5fXyI6eyJTIjoidXBkYXRlOkQwQ0oyODVFUkNKOjE3OTY4OTU3NDcuNDQ3NzU5OkQwQ0U5Q0E1TVYzOjE3OTY4OTU3NjAuMzg2NjQ5OkQwQ0oyODVFUkNKOjE3OTY4OTU3NDcuNDQ3NzU5OlUwQ0hMSzFLNUw3In19"}'
  2026-12-10 13:23:01 [info] [Datastore:task_displays] (Trace=Tr0CS5Q3DWAU) Datastore put succeeded with 'id: update:D0CE9CA5MV3:1796898853.355859:D0CJ285ERCJ:1796898866.702329:D0CE9CA5MV3:1796898853.355859:U0CF00MMZ24'
  2026-12-10 13:23:01 [info] [Datastore:tasks] (Trace=Tr0CS5Q3DWAU) Datastore get succeeded with 'id: D0CJ285ERCJ:1796131452.529769'
  2026-12-10 13:23:01 [info] [Datastore:tasks] (Trace=Tr0CS5Q3DWAU) Datastore get succeeded with 'id: D0CJ285ERCJ:1796131452.529769'
  2026-12-10 13:23:01 [error] [Fn0CE0CG6C0M] (Trace=Tr0CS5Q3DWAU) Function 'Handle a DeleBot task command' (app function) failed
          event_dispatch_failed
  2026-12-10 13:23:01 [info] [Datastore:assignment_notifications] (Trace=Tr0CS5Q3DWAU) Datastore query succeeded with '{"expression":"#task = :task","expression_attributes":{"#task":"task_id"},"expression_values":{":task":"D0CJ285ERCJ:1796131452.529769"},"limit":100,"cursor":""}'
  2026-12-10 13:23:01 [error] [Wf0CE5FQ82CS] (Trace=Tr0CS5Q3DWAU) Workflow step 'Handle a DeleBot task command' failed
  2026-12-10 13:23:02 [error] [Wf0CE5FQ82CS] (Trace=Tr0CS5Q3DWAU) Workflow 'DeleBot replies' failed
          Function failed to execute
  2026-12-10 13:23:02 [error] [Fn0CDQA0AD71] (Trace=Tr0CS5Q3DWAU) Function 'DeleBot replies' (workflow function) failed
          Function failed to execute
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"tasks.get","error":"token_revoked"}
  {"event":"slack_call_failed","operation":"dm_context.get","error":"token_revoked"}
  ```

- Error on task deletion in thread (context: ran after delete all failures)

  ```text
  sd0ce7evgx09_user  [1:25 PM]
  delete
  DeleBot Dev (local)  [1:25 PM]
  :wastebasket: t Deleted by @sd0ce7evgx09_user.
  [1:25 PM]
  :wastebasket: t is deleted. Earlier message cleanup could not finish; retry delete in this thread.
  ```

- Error on task deletion in thread (context: ran after delete all failures)

  ```text
  sd0ce7evgx09_user  [1:25 PM]
  delete
  DeleBot Dev (local)  [1:25 PM]
  Slack's datastore request limit prevented this task load. Wait briefly and retry; I have not confirmed the change.
  ```

- (from bs7) delete all should bypass access rights as it is a dev command that will be removed in release

  sd0ce7evgx09_user  [1:40 PM]

- `x -> y+ | x^(-> z+) = t(z)` , y should receive a message they have been unassigned the task, rather than the usual message : assignmentMessage Assignees updated. Amended by @sd0ce7evgx09_user

  [1:42 PM]

- `x -> y+ | x -> z+` , y  should receive a message that z has been added as a fellow assignee, rather than just the assignee updated message

  sd0ce7evgx09_user  [1:50 PM]

- Add new field Owner that shows who the owners of a task is. An owner will always have access so for `x(t)` they are no longer initially set as having access, instead are an owner. This means a user can have access to edit a task while not being an owner of the task. For `x(t)`, `x^(access = x) = t(access = None)`  as owners do need to be set as having access, hence they will a receive a message like you x is already an owner

- `x -> y+ | x^(-> z) = t(z) | x^(f)`  , y is still receiving notifications when t is updated despite no longer being an assignee. Only task owners and assignees should receive notifications

  sd0ce7evgx09_user  [1:56 PM]

- (From bs5) - delete all and delete responses should ensure all open requests are closes and updated. `x -> y | x^(delete)` , y’s ability to accept/reject request remains open when that message should be deleted

  sd0ce7evgx09_user  [2:04 PM]

- `x -> y+ | x**(f1) | y^^(f1)` , x should be able to reject this request with a message similar to completion/deletion

  sd0ce7evgx09_user  [2:09 PM]

- Please only show the changes requested message, ensure duplicate messages and message types dont exist or are outputted

  ```text
  JamesM2  [2:08 PM]
  due 3 days
  [2:08 PM]
  link x.com
  DeleBot Dev (local)  [2:08 PM]
  blockNotify

  :hourglass_flowing_sand: Changes requested: due date.
  [2:08 PM]
  :memo: blockNotify Field change requested; awaiting Access approval.
  [2:12 PM]
  ```

- Add functionality block all  in a thread that blocks all fields, same with requests all etc

- Don't allow user to assign slack security, slack themselves etc, only workspace users

## Bug Set 9

- I keep getting this warning icon with breakages on console too

  ```text
  00,"cursor":"eyJfX2NWaVhnOTJ4Ym5fXyI6eyJTIjoiRDBDRTlDQTVNVjM6MTc5NjkxMjE3NS45ODc1MDk6VTBDRjAwTU1aMjQifX0="}'
  2026-12-11 11:10:09 [error] [Fn0CE0CG6C0M] (Trace=Tr0CRR5BBCGZ) Function 'Handle a DeleBot task command' (app function) failed
          event_dispatch_failed
  2026-12-11 11:10:09 [error] [Wf0CE5FQ82CS] (Trace=Tr0CRR5BBCGZ) Workflow step 'Handle a DeleBot task command' failed
  2026-12-11 11:10:09 [error] [Wf0CE5FQ82CS] (Trace=Tr0CRR5BBCGZ) Workflow 'DeleBot replies' failed
          Function failed to execute
  2026-12-11 11:10:10 [error] [Fn0CDQA0AD71] (Trace=Tr0CRR5BBCGZ) Function 'DeleBot replies' (workflow function) failed
          Function failed to execute
  ```

  image.png [11:12 AM]

- im assuming bot struggles with multitasking?

  [11:13 AM]

- Assigner should get the message that the x accepted the assignment here not a general assignees updated, i want to completely remove these generic messages

  sd0ce7evgx09_user  [11:12 AM]

  ```text
  assign @JamesM2
  DeleBot Dev (local)  [11:12 AM]
  :memo: reassigning <@U0CHLK1K5L7> Assignees updated.
  [11:15 AM]
  ```

- In task prints, field access should be displayed as blank like the others not None

  [11:19 AM]

- For `x -> y+ | x -> x` , y should get a notification that x has been assigned not just invited. Have the message be @sd0ce7evgx09_user has been invited to reassigning <@U0CHLK1K5L7>. You remain assigned. when  `x -> y+ | x -> z`  as z hasnt accepted yet, but have this message change indicating that z is also an assignee on task t when z does accept. For  `x -> y+ | x -> z!`  , message to y saying z has been invited should be changed to z was invited and rejected

  [11:21 AM]

- edit messages ie reassigning <@U0CHLK1K5L7> Links updated. Amended by @sd0ce7evgx09_user. should say what it has been edited to rather than just updated

  [11:23 AM]

- `x(t)` , `x^(owner = y)`  , y should be told they have been added as an owner to t not just reassigning <@U0CHLK1K5L7> Owners updated. Access updated. Amended by @sd0ce7evgx09_user. as stated, lets remove generic messages

  sd0ce7evgx09_user  [11:31 AM]

- Always include a by x ie for

  ```text
  JamesM2  [11:30 AM]
  jira j.com
  DeleBot Dev (local)  [11:30 AM]
  blockMessage

  :x: Changes rejected: Jira links.

  Reason: Jira already linked
  ```

  we want changes rejected by x …

  [11:32 AM]

- Add thread command view blocked and view requests so user can see what fields are blocked/request only

  sd0ce7evgx09_user  [11:38 AM]

- on several occasions the server acts up and turns into a huge mess:

  ```text
  DeleBot Dev (local)  [11:34 AM]
  :memo: blockMessage Owners no longer request-only.
  [11:34 AM]
  blockMessage

  Your change was saved, but some collaboration or approval messages could not be delivered. Update the task to retry.
  sd0ce7evgx09_user  [11:36 AM] delete
  delete
  DeleBot Dev (local)  [11:36 AM]
  :wastebasket: blockMessage Deleted by @sd0ce7evgx09_user. Cleaning up its messages…
  [11:36 AM]
  blockMessage

  I couldn't confirm that the changes were saved. Check the task before trying again.
  [11:36 AM]
  blockMessage

  Your change was saved, but some collaboration or approval messages could not be delivered. Update the task to retry.
  [11:36 AM]
  :wastebasket: blockMessage is deleted. Earlier message cleanup could not finish; retry delete in this thread.
  sd0ce7evgx09_user  [11:44 AM]
  ```

- `x -> y+ ^(owner = y)` returns Only a task owner can add or replace owners. which is good. But lets change it so owner is always request based unless blocked by x. Owner field cannot have its requests removed, user will get a message if they try doing this. `x(t)`, `x*(owners)` , `x*!(owners) = t(owners**)`  ie x unblocks owners, it should go back to being request only not open

## Bug Set 10

- The thread message for assignee acceptance should update after acceptance. For example, `newtest` must change from `Invited @JamesM2 to accept the assignment` after `x(t), x -> y+`.

  sd0ce7evgx09_user  [1:51 PM]

- Allow field blocking and request-only restrictions to be set in the task creation line, for example `task Name assign x block f`.

  [1:52 PM]

- Add the keyword `request`, with the same behavior as `requests`.

  [1:53 PM]

- Fix the rejection reason label so it does not show `Reason (optional) (optional)` and clash with Slack's optional-field name.

  sd0ce7evgx09_user  [2:00 PM]

- Keep the original request-only field message for `y` up to date in threads. For example, with `x -> y+ | x^^(f1) | y(view ^^) = f1 | x^^(f2)`, changes to `f1` or `f2` should refresh the message that lists the request-only fields. If `clear` or `space` has been run, stop updating that task information for the thread, while keeping updates efficient and avoiding unnecessary refreshes.

  [2:04 PM]

- Add `remove block f`, which removes a field block in the same way that `remove requests f` removes a request-only restriction.

## Bug Set 11

- Add keyword rename d for renaming a task, this can also be done using edit name
