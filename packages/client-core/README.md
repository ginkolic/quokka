# packages/client-core

Framework-free connection, sync and state logic shared by the web and mobile apps.

- `createQuokkaClient` is the API client. `createWatcher` follows the state; it can start from a saved `initialState`, and the phone app can `pause`, `resume` and `reconnect` it. `pairing.ts`, `time.ts` and `derived.ts` hold the pairing link, time and view logic both apps share.
- `watchNeedsYou` is the simple form of `createWatcher`: it reads `/api/needs-you`, then follows `/api/events` from the list's `Event-Seq` with an `EventSource`. The browser resumes a dropped stream from the last event id; while it is down, the last known list stays and the state says `reconnecting`. A refused stream reads the list again, which also notices a sign-out.
- It also keeps the waiting approval cards (`state.approvals`, by id), read right after the list and updated from `approval.updated` events. `decideApproval(id, answer)` posts an answer; the card then leaves through the event stream, on every device at once.
- It keeps the conversation with the assistant (`state.assistant`), read after the tasks: messages from `assistant.message` events, added once by id; `replying` from `assistant.replying`; and the reply so far in `draft`, from the stream's named `draft` messages, which are never kept. `sendMessage(text)` and `stopReply()` talk to it.
- It keeps the routines (`state.routines`), read after the conversation and updated from `routine.updated` and `routine.removed`. `updateRoutine`, `deleteRoutine` and `runRoutine` change them.
- It keeps the settings (`state.settings`), read after the routines and read again, with the assistant's runtime label, on `settings.changed`. `setAssistant`, `modelChoices`, `setApprovalMode`, `revokeGrant` and `auditPage` call the Settings API.
- It keeps every task too (`state.tasks`, newest first, from `task.updated` events). `actOnItem(id)` takes an item's own action and resolves with the task it started; `dismissItem(id)` and `markItemDone(id)` dismiss an item or mark it done, and it leaves through the event stream; `stopTask(id)` and `taskSteps(id)` stop a task and read its record.
