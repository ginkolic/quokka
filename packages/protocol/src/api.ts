// Generated from main.tsp by scripts/generate.ts. Do not edit.

export interface paths {
    "/approvals": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description The approvals waiting on an answer, oldest first. */
        get: operations["Approvals_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/approvals/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: operations["Approvals_read"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/approvals/{id}/decision": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description 409 when it was already answered, expired or void. */
        post: operations["Approvals_decide"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/assistant": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: operations["Assistant_read"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/assistant/attachments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Upload an image or file to attach to a message. Body is the raw bytes with its `Content-Type`
         *     and optional `X-Filename` header.
         */
        post: operations["Assistant_uploadAttachment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/assistant/attachments/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read an uploaded conversation attachment by id. */
        get: operations["Assistant_readAttachment"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/assistant/messages": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Say something to the assistant. The message is kept and returned at once; the reply streams
         *     as drafts and arrives as `assistant.message` events. 409 while it is replying; 400 until a
         *     model is set up.
         */
        post: operations["Assistant_send"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/assistant/stop": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Stop the reply in progress. Actions waiting on approval keep waiting on their cards. */
        post: operations["Assistant_stop"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/audit": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Newest first, `limit` at a time (50 by default, at most 200). */
        get: operations["AuditTrail_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/audit/{id}/ask-next-time": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Change the rule that auto-allowed this step so similar actions ask the user next time
         *     (revoking the matching standing grant and/or adding an ask-first rule visible in Settings).
         */
        post: operations["AuditTrail_askNextTime"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/audit/{id}/undo": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Undo an auto-allowed reversible step through the approval gate and record the undo in the
         *     audit trail. Returns 409 when the step cannot be undone (e.g. confirm-floor, read-only,
         *     already undone, or unsupported).
         */
        post: operations["AuditTrail_undo"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: operations["DevicesApi_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices/connections/{name}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Turn a connection on or off. 409 when it cannot be changed now; `reason` says why. */
        put: operations["DevicesApi_setConnection"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices/pairing": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Open a pairing for five minutes, closing any other. 409 until a remote connection is on. */
        post: operations["DevicesApi_openPairing"];
        delete: operations["DevicesApi_closePairing"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices/pairing/allow": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Let the waiting device in. 409 when no device is waiting. */
        post: operations["DevicesApi_allow"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices/pairing/deny": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post: operations["DevicesApi_deny"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/devices/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Remove a device: its credential stops working and its open streams end at once. */
        delete: operations["DevicesApi_remove"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * @description Changes after `after`, oldest first. With `Accept: text/event-stream` the response is a
         *     server-sent event stream instead: the same backlog, then each change as it happens. Every
         *     message's `id` is the event's `seq` and its `data` is the event, so a reconnect's
         *     `Last-Event-ID` picks up where it left off.
         */
        get: operations["Events_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description `instance` is random per daemon start. */
        get: operations["Health_read"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/memory": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description All active, candidate and recent archived memory nodes plus recent Dreaming runs. */
        get: operations["MemoryApi_list"];
        put?: never;
        /** @description Manually create or replace an active explicit memory node. */
        post: operations["MemoryApi_create"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/memory/dream": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Run one Dreaming consolidation round immediately. 409 while one is running; 400 without a model. */
        post: operations["MemoryApi_dream"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/memory/dream/config": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Turn automatic background Dreaming on or off. */
        put: operations["MemoryApi_setDreamConfig"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/memory/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Permanently remove a memory node. */
        delete: operations["MemoryApi_remove"];
        options?: never;
        head?: never;
        /** @description Edit a memory node inline, promote a candidate to active, or archive it. */
        patch: operations["MemoryApi_update"];
        trace?: never;
    };
    "/needs-you": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * @description In the order the user sees them. `Event-Seq` is the newest event the list includes, so a
         *     client follows `/events` from there and misses nothing.
         */
        get: operations["NeedsYou_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/needs-you/batch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Apply `dismiss`, `done`, or `restore` (undo a recent dismissal) to one or more event-source
         *     items. Approval cards are never dismissed or batch-cleared.
         */
        post: operations["NeedsYou_batch"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/needs-you/{id}/act": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Take the item's own action. For `fix-ci`, start a task that fixes the failed run; the item
         *     then names the task. 409 when the item has no action.
         */
        post: operations["NeedsYou_act"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/needs-you/{id}/dismiss": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Hide an item from an event source until the source reports something newer about it. 409
         *     for an approval card, which is answered instead.
         */
        post: operations["NeedsYou_dismiss"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/needs-you/{id}/done": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Done: a GitHub item's notification is marked read on GitHub, as the user, and the item
         *     leaves. 409 for an item that is not from GitHub.
         */
        post: operations["NeedsYou_done"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/pair": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Open the link. 400 for a wrong or expired secret; 429 after too many tries. */
        post: operations["PairApi_redeem"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/pair/claim": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Whether the device was allowed. Ask every few seconds while `waiting`. */
        post: operations["PairApi_claim"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/evolution": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Recent counterfactual offline evolution runs and their regression scorecards. */
        get: operations["ProactivityApi_listEvolutionRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/evolution/run": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Trigger one bounded offline counterfactual evolution pass immediately. */
        post: operations["ProactivityApi_runEvolution"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/loops": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Active, candidate, and recently settled prospective open loops. */
        get: operations["ProactivityApi_listLoops"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/loops/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Archive (cancel) an open loop so it no longer runs or surfaces. */
        delete: operations["ProactivityApi_archiveLoop"];
        options?: never;
        head?: never;
        /** @description Update an explicit open loop's autonomy ceiling, stop condition, or expiration. */
        patch: operations["ProactivityApi_updateLoop"];
        trace?: never;
    };
    "/proactivity/loops/{id}/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Confirm a Dreaming-inferred candidate open loop into active tracking. */
        post: operations["ProactivityApi_confirmLoop"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/outbox": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Queued, focus-deferred, and recently delivered proactive outbox items. */
        get: operations["ProactivityApi_listOutbox"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/outbox/{id}/dismiss": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Dismiss a queued or delivered proactive outbox item, applying decaying suppression and trust calibration. */
        post: operations["ProactivityApi_dismissOutbox"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/spec": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Active versioned Typed Proactive Spec and recent version history. */
        get: operations["ProactivityApi_getSpec"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/spec/rollback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Roll back the active proactive spec to an earlier version (defaults to immediate parent). */
        post: operations["ProactivityApi_rollbackSpec"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/stats": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Bounded proactivity telemetry summary (loop counts, warm hits, approvals, dismissals, active tier). */
        get: operations["ProactivityApi_stats"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/warm-context": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Non-expired idle precomputed read-only warm context capsules. */
        get: operations["ProactivityApi_listWarmContext"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/proactivity/warm-context/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Immediately delete one precomputed warm context capsule. */
        delete: operations["ProactivityApi_removeWarmContext"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/routines": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description In the order they next run; paused ones last. */
        get: operations["Routines_list"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/routines/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description 409 for the brief, which is paused instead. */
        delete: operations["Routines_remove"];
        options?: never;
        head?: never;
        patch: operations["Routines_update"];
        trace?: never;
    };
    "/routines/{id}/run": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Run it now, whatever its schedule. */
        post: operations["Routines_run"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/routines/{id}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Recorded runs for this routine, newest first (`limit` 20 by default, at most 100). */
        get: operations["Routines_runs"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/routines/{id}/runs/{runId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Full details and Markdown content for one recorded run. */
        get: operations["Routines_readRun"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/routines/{id}/runs/{runId}/read": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Mark a recorded run as read across all devices and emit `routine.updated`. */
        post: operations["Routines_markRunRead"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: operations["SettingsApi_read"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/approval-mode": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description 409 for Auto without a model. */
        put: operations["SettingsApi_setApprovalMode"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/ask-rules/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Remove an "ask me next time" rule created from the audit record. */
        delete: operations["SettingsApi_revokeAskRule"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/assistant": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description 400 for an unknown provider or model, a bad key, no key for the provider, or too many saved. */
        put: operations["SettingsApi_setAssistant"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/assistant/fast-model": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * @description Set or clear the optional saved model used for fast background jobs (approval judge, triage,
         *     closure suggestions, history summaries). 404 for a model not saved, 409 when its credential or
         *     gateway URL is missing.
         */
        put: operations["SettingsApi_setFastModel"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/assistant/saved": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * @description Take a saved model off the list; the provider's key goes with the last model that used it.
         *     404 for a model not saved, 409 for the one in use.
         */
        delete: operations["SettingsApi_forgetModel"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/assistant/signin": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Answer what the sign-in asked. 400 when it asked nothing. */
        put: operations["SettingsApi_replySignIn"];
        /**
         * @description Start signing in to a subscription through pi, replacing a sign-in under way. What to open and
         *     what it asks arrive with later `settings.changed`. 400 for a provider without a subscription.
         */
        post: operations["SettingsApi_startSignIn"];
        /** @description Stop a sign-in under way, or clear why the last one failed. Nothing from it is kept. */
        delete: operations["SettingsApi_cancelSignIn"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/cleanup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Turn workspace cleanup on for a number of days, or off. 400 outside 1 to 90 days. */
        put: operations["SettingsApi_setCleanup"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/fs/browse": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Browse immediate non-sensitive subdirectories on the host for the Settings folder picker (user-only). */
        get: operations["SettingsApi_browseDirectory"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/grants/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Take back a grant; actions it covered ask again. */
        delete: operations["SettingsApi_revokeGrant"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/models": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description The models a provider or gateway offers, for picking one. */
        get: operations["SettingsApi_models"];
        put?: never;
        /** @description Probe models with an unsaved gateway URL and/or optional key without putting secrets in the URL. */
        post: operations["SettingsApi_probeModels"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/mounts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Add a named local directory mount. 400 for invalid alias/path or sensitive host directory; 409 for duplicate alias. */
        post: operations["SettingsApi_addMount"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/mounts/{alias}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Update a local directory mount's alias and/or access mode. 404 when unknown; 409 when new alias is taken. */
        put: operations["SettingsApi_updateMount"];
        post?: never;
        /** @description Remove a named local directory mount by alias. 404 when unknown. */
        delete: operations["SettingsApi_removeMount"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/plugins/custom": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Add a custom remote MCP server by HTTPS URL. Always treated as non-official. */
        post: operations["SettingsApi_addCustomMcpPlugin"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/plugins/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * @description Turn a plugin on or off. Off stops its event source, clears its Needs you items and takes back
         *     the grants for its actions. 404 for a plugin that does not exist.
         */
        put: operations["SettingsApi_setPlugin"];
        post?: never;
        /** @description Remove a custom plugin added by the user, along with its credentials and grants. 409 for built-in or official plugins. */
        delete: operations["SettingsApi_removePlugin"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/plugins/{id}/binding": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Open a one-time code, for five minutes, that binds whoever sends it to the plugin. Replaces
         *     anyone bound before once used. 409 for a plugin that binds no one, or one that is off.
         */
        post: operations["SettingsApi_openPluginBinding"];
        /** @description Unbind whoever is bound and close an open code. */
        delete: operations["SettingsApi_removePluginBinding"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/plugins/{id}/config": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Fill in a plugin's fields; a plugin that is on starts again with them. 400 for an unknown field. */
        put: operations["SettingsApi_setPluginConfig"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/plugins/{id}/setup": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Start the plugin's one-step setup, replacing one under way. The link to scan arrives with a
         *     later `settings.changed`. 409 for a plugin that has none.
         */
        post: operations["SettingsApi_startPluginSetup"];
        /** @description Stop a setup under way, or clear why the last one failed. */
        delete: operations["SettingsApi_cancelPluginSetup"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/projects": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Add a project. 400 for a bad name or repository; 409 when the name is taken. */
        post: operations["SettingsApi_addProject"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/projects/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Replace a project's name and repositories. 404 when unknown; 409 when the name is taken. */
        put: operations["SettingsApi_setProject"];
        post?: never;
        /** @description Remove a project; its tasks keep their repositories. 404 when unknown. */
        delete: operations["SettingsApi_removeProject"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/worker": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description The worker tasks use when they name none. 400 for one that does not exist. */
        put: operations["SettingsApi_setWorker"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/workers/{runtime}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** @description Set or clear one worker runtime's default model and thinking level override. */
        put: operations["SettingsApi_setWorkerConfig"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/workers/{runtime}/models": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Probe available models and thinking levels for one worker runtime. 404 when unknown. */
        get: operations["SettingsApi_workerModels"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/settings/workers/{runtime}/update": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Update one external worker CLI using its official update command. 404 when unknown, 409 when unavailable or already updating. */
        post: operations["SettingsApi_updateWorker"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/skills": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description All Quokka-managed and discovered read-only external skills. */
        get: operations["SkillsApi_list"];
        put?: never;
        /** @description Install or replace a managed skill directly as the user. */
        post: operations["SkillsApi_install"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/skills/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read one skill's metadata and SKILL.md body. */
        get: operations["SkillsApi_get"];
        put?: never;
        post?: never;
        /** @description Delete a managed skill. 400 for read-only external skills. */
        delete: operations["SkillsApi_remove"];
        options?: never;
        head?: never;
        /** @description Enable or disable a managed or external skill. */
        patch: operations["SkillsApi_setEnabled"];
        trace?: never;
    };
    "/tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Newest first. */
        get: operations["Tasks_list"];
        put?: never;
        post: operations["Tasks_create"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get: operations["Tasks_read"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/archive": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * @description Download everything a task without a repository left in its workspace, as one gzipped tar that
         *     keeps the folder layout and which files can be run. 404 when there is nothing to download.
         */
        get: operations["Tasks_downloadArchive"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/clean": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Manually remove an ended task's local workspace to reclaim disk space. */
        post: operations["Tasks_clean"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/diff": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Changes made in the task's workspace since its base commit. */
        get: operations["Tasks_diff"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/download": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Download a file (text or binary) saved in the task's workspace as an attachment. */
        get: operations["Tasks_downloadFile"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/file": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Text preview of a file in the task's workspace. */
        get: operations["Tasks_file"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/files": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Files saved in the task's workspace. */
        get: operations["Tasks_files"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/image": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Read a verified raster image (PNG, JPEG, WebP, or GIF) from the task's workspace for inline display. */
        get: operations["Tasks_image"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/instruct": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Tell a task something new. While it runs or waits, defaults to queueing until the current turn
         *     finishes (`mode: "queue"`), or interrupts the current turn immediately (`mode: "interrupt"`),
         *     taking back waiting approvals. Once ended, continues in its workspace with session context.
         */
        post: operations["Tasks_instruct"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/next": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Advance, settle, discard, or attach a watch condition on a task via the universal closure router. */
        post: operations["Tasks_advanceNext"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/pr": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Propose opening a pull request for a pushed task branch through a confirm-floor approval card. */
        post: operations["Tasks_createPr"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/push": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Propose pushing unpushed commits on the task's branch through the approval gate. */
        post: operations["Tasks_push"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/queue/{queueId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** @description Remove a queued instruction before it runs. */
        delete: operations["Tasks_cancelQueued"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/queue/{queueId}/promote": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Promote a queued instruction to interrupt the current turn and run immediately. */
        post: operations["Tasks_promoteQueued"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * @description Resume a stopped task in its kept workspace with preserved session context, continuing from
         *     where it left off rather than starting over. 409 when the task is not stopped or its workspace
         *     was cleaned or is no longer available.
         */
        post: operations["Tasks_resume"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/steps": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * @description The task's record, oldest first. `limit` keeps only the newest that many; `prose=false` leaves
         *     out what the agent wrote and thought, for a short list of what it did.
         */
        get: operations["Tasks_steps"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/stop": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** @description Stop a queued or running task; its waiting approvals are taken back. 409 once it ended. */
        post: operations["Tasks_stop"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/tasks/{id}/turns": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description The task's multi-turn conversation turns, oldest first. */
        get: operations["Tasks_turns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/usage": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** @description Aggregated token usage for the requested range, bucketed on the client's local clock. */
        get: operations["UsageApi_summary"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** @description A worker or product tool asking before an action with an effect. Binds one prepared operation. */
        Approval: {
            id: string;
            taskId: string;
            runtime: string;
            /** @description A verb and an object, in plain words: "Push branch fix-ci to origin". */
            what: string;
            /** @description The target: repository, person, service, path. */
            where: string;
            /** @description The exact content or change. For a confirm-floor action, the full content. */
            preview: string;
            /** @description One short reason it asks. */
            why: string;
            /** @description Machine-readable reason code explaining why this card asked the user. */
            reasonCode?: components["schemas"]["ApprovalReasonCode"];
            /** @description Approval mode in effect when this card was raised. */
            approvalMode?: components["schemas"]["ApprovalMode"];
            effect: components["schemas"]["EffectKind"];
            reversible: boolean;
            /** @description Sending on the user's behalf, payments, deleting cloud data, public posting, credential changes. */
            confirmFloor: boolean;
            /** @description The answers offered. A confirm-floor approval never offers `always`. */
            answers: components["schemas"]["ApprovalAnswer"][];
            state: components["schemas"]["ApprovalState"];
            /** Format: date-time */
            createdAt: string;
            /**
             * Format: date-time
             * @description Only for a task nobody is watching; it expires without acting.
             */
            expiresAt?: string;
            /** @description Once answered: the answer given. */
            answer?: components["schemas"]["ApprovalAnswer"];
            /** @description Once answered: `user`, or how it was settled without one. */
            decidedBy?: string;
            /** Format: date-time */
            decidedAt?: string;
            /**
             * @description A confirm-floor card whose content the user may change before confirming, such as the text of
             *     a reply. The confirmed text is exactly what runs.
             */
            editable?: boolean;
            /** @description Confirmed with text the user changed; `preview` is then the text that ran. */
            edited?: boolean;
            /** @description Structured task proposal details when this approval is a `start_task` handoff card. */
            proposal?: components["schemas"]["TaskProposal"];
            /** @description The external comment or message this approval replies to, when applicable. */
            replyTo?: components["schemas"]["ApprovalReplyTo"];
            /** @description True when this card belongs to a suspended unattended run that resumes automatically upon decision. */
            deferred?: boolean;
            /**
             * @description When raised during an isolated routine check rather than the visible main conversation: the
             *     routine's id and title. Absent for main-conversation and worker-task approvals.
             */
            routineId?: string;
            routineTitle?: string;
        };
        /** @enum {string} */
        ApprovalAnswer: "once" | "task" | "always" | "deny" | "revise";
        ApprovalDecision: {
            answer: components["schemas"]["ApprovalAnswer"];
            /**
             * @description Only for `once` on an editable card: the content as the user changed it. It replaces the
             *     preview and is exactly what runs.
             */
            content?: string;
            /**
             * @description Only for `revise` on a task proposal card: the user's requested changes, sent back to the
             *     assistant so it can propose an updated task.
             */
            feedback?: string;
            /**
             * @description Only for `once` on a task proposal card listing several repositories: the repositories the
             *     user kept, each changed or only read, for this task alone. Only repositories already on the
             *     card; at least one must be changed.
             */
            repositories?: components["schemas"]["TaskRepositoryChoice"][];
        };
        /** @enum {string} */
        ApprovalMode: "ask" | "auto" | "full";
        ApprovalModeChange: {
            mode: components["schemas"]["ApprovalMode"];
        };
        /**
         * @description Machine-readable reason code explaining why the approval gate asked the user or auto-allowed an action (#183).
         * @enum {string}
         */
        ApprovalReasonCode: "blocked_by_rule" | "auto_allowed_workspace" | "auto_allowed_read_only" | "auto_allowed_grant" | "auto_allowed_full_access" | "auto_allowed_judge" | "auto_allowed_user_request" | "auto_allowed_worker_autonomous" | "confirm_floor_push" | "confirm_floor_public" | "confirm_floor_sends_as_user" | "confirm_floor_irreversible" | "confirm_floor_money" | "confirm_floor_external_write" | "confirm_floor_rule" | "proposal_unwatched" | "proposal_revised" | "ask_rule" | "concurrent_repo_task" | "auto_high_risk" | "auto_intent_mismatch" | "auto_no_intent" | "auto_judge_failed" | "ask_mode" | "no_standing_grant" | "worker_read_outside" | "worker_write_outside" | "worker_protected_write" | "worker_shell_command" | "worker_command_outside" | "worker_network_access" | "worker_extra_permissions" | "worker_external_tool" | "worker_switch_mode" | "worker_workspace_write";
        /** @description The external comment or message being replied to (plain text only, never rendered as Markdown/HTML or passed as model instructions). */
        ApprovalReplyTo: {
            /** @description Author name when known; UI falls back to 「对方」 when omitted. */
            author?: string;
            /** @description Plain-text excerpt of the original comment or message. */
            text: string;
            /** @description Optional public URL of the original comment or thread. */
            url?: string;
        };
        ApprovalSetup: {
            mode: components["schemas"]["ApprovalMode"];
            /** @description Auto can be picked only once the main assistant's model is set up, which it judges with. */
            auto: boolean;
        };
        /** @enum {string} */
        ApprovalState: "waiting" | "approved" | "denied" | "expired" | "void";
        ApprovalUpdated: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "approval.updated";
            approval: components["schemas"]["Approval"];
        };
        /** @description Rule created via "ask me next time" from the audit record; forces matching actions to ask. */
        AskRule: {
            /** Format: int32 */
            id: number;
            /** @description Tool matched by this rule, such as `git.push`, `web.fetch`, or `pi.bash`. */
            tool: string;
            /** @description Optional narrower scope when restricted beyond tool name. */
            scope?: string;
            /** @description Plain-word description of the action this rule came from. */
            what: string;
            target?: string;
            /** Format: int32 */
            auditId?: number;
            /** Format: date-time */
            createdAt: string;
        };
        /**
         * @description Set up the main assistant and save the model to switch back to. Without `key`, the provider's kept
         *     key is used (or no key for a local gateway); without `thinking`, the level saved with this model,
         *     else the one in use.
         */
        AssistantChange: {
            provider: string;
            model: string;
            /** @description Never with `auth: "subscription"`. Optional for `auth: "gateway"`. */
            key?: string;
            /** @description Kept within what the model supports; unset keeps the saved level. */
            thinking?: components["schemas"]["ThinkingLevel"];
            /**
             * @description "subscription" runs on pi's sign-in; "gateway" runs on an OpenAI-compatible gateway; absent for an API key.
             * @enum {string}
             */
            auth?: "key" | "subscription" | "gateway";
            /** @description OpenAI-compatible base URL for `auth: "gateway"`; unset keeps the saved or preset default URL. */
            baseUrl?: string;
            /** @description For `auth: "gateway"`: remove any stored optional API key for this gateway. */
            clearKey?: boolean;
        };
        AssistantReplying: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "assistant.replying";
            replying: boolean;
        };
        /** @description The main assistant's model, as set up. The key itself is never returned. */
        AssistantSetup: {
            provider?: string;
            model?: string;
            /** @description Also used by the pi worker. Unset until saved once: the model's lowest level is used. */
            thinking?: components["schemas"]["ThinkingLevel"];
            /**
             * @description Absent for an API key.
             * @enum {string}
             */
            auth?: "subscription" | "gateway";
            /** @description Active gateway base URL when `auth` is `"gateway"`. */
            baseUrl?: string;
            /** @description The model in use has its key, sign-in, or gateway URL ready. */
            hasKey: boolean;
            /** @description The providers a key is kept for; picking one of them needs no key. The keys are never returned. */
            keys: string[];
            /** @description The subscriptions signed in to through pi. The sign-ins are never returned. */
            signedIn: string[];
            /** @description Models set up before, to switch back to, in the order first saved; the one in use is among them. */
            saved: components["schemas"]["SavedModel"][];
            /** @description Optional saved model used for fast background jobs (approval judge, triage, closure suggestions, history summaries); always runs with thinking off. Absent means follow the main assistant model. */
            fastModel?: components["schemas"]["SavedModel"];
            /** @description The API-key providers that can be picked. */
            providers: string[];
            /** @description The providers whose subscription pi can sign in to. */
            subscriptions: string[];
            /** @description OpenAI-compatible gateway presets (Magpie, Ollama, LM Studio, custom). */
            gateways: components["schemas"]["GatewayPreset"][];
            /** @description Saved gateway base URLs keyed by gateway id. */
            gatewayUrls: {
                [key: string]: string;
            };
            /** @description Gateway ids that have an optional API key stored. The keys are never returned. */
            gatewayKeys: string[];
            /** @description A sign-in under way, or why the last one failed. */
            signIn?: components["schemas"]["AssistantSignIn"];
        };
        /** @description Signing in to a subscription through pi, step by step. */
        AssistantSignIn: {
            provider: string;
            /** @enum {string} */
            step: "starting" | "link" | "code" | "waiting" | "failed";
            /** @description The vendor's sign-in page (link), or where to enter the code (code). */
            url?: string;
            /** @description The code to enter on the vendor's page. */
            code?: string;
            question?: components["schemas"]["SignInQuestion"];
            /** @description Why it failed, in plain words. */
            reason?: string;
            /** @description The technical cause, folded away. */
            detail?: string;
        };
        /** @description The conversation and whether the assistant can take a message. */
        AssistantState: {
            /** @description The model behind it, such as `pi · openrouter/deepseek-chat`; absent until it is set up. */
            runtime?: string;
            /** @description Whether the current model accepts image input; absent until a model is set up. */
            vision?: boolean;
            /** @description Replying now; a new message waits until it is done or stopped. */
            replying: boolean;
            /** @description The latest messages, oldest first. */
            messages: components["schemas"]["ChatMessage"][];
        };
        /**
         * @description Why an auto-allowed action went ahead without asking the user.
         * @enum {string}
         */
        AuditAllowReason: "workspace" | "approval-model" | "grant" | "mode";
        /** @description Result of choosing "ask me next time" on an auto-allowed step in the audit record. */
        AuditAskNextTimeResult: {
            entry: components["schemas"]["AuditEntry"];
            /** @description Standing grants revoked because they allowed this step, if any. */
            revokedGrantIds?: number[];
            /** @description Ask-first rule created or matched so future actions of this kind ask the user. */
            rule?: components["schemas"]["AskRule"];
        };
        /** @enum {string} */
        AuditDecision: "proposed" | "allowed" | "approved" | "denied" | "revised" | "expired";
        /** @description Counts of matching audit entries by where their effect lands (PRODUCT 5, "What asks"). */
        AuditEffectCounts: {
            /**
             * Format: int32
             * @description Read-only steps.
             */
            readOnly: number;
            /**
             * Format: int32
             * @description Local writes: changes inside the workspace.
             */
            workspace: number;
            /**
             * Format: int32
             * @description Every other effect: external writes, sending as the user, public, money, irreversible.
             */
            outside: number;
        };
        /** @description One action with an effect, and who let it go ahead or stopped it. */
        AuditEntry: {
            /** Format: int32 */
            id: number;
            /** Format: date-time */
            at: string;
            taskId?: string;
            /** @description Human-readable task title when `taskId` belongs to a task. */
            taskTitle?: string;
            actor: string;
            /** @description The tool that performed this action, such as `git.push` or `pi.write`. */
            tool?: string;
            effect: components["schemas"]["EffectKind"];
            what: string;
            target?: string;
            decision: components["schemas"]["AuditDecision"];
            /** @description user, approval-model, grant, mode, request, rule or timeout. */
            decidedBy: string;
            /** @description Categorized reason why an auto-allowed step went ahead without asking. */
            allowReason?: components["schemas"]["AuditAllowReason"];
            /** @description Machine-readable reason code for the gate decision (asking, auto-allowing, or blocking). */
            reasonCode?: components["schemas"]["ApprovalReasonCode"];
            /** @description Approval mode in effect when the gate made this decision. */
            approvalMode?: components["schemas"]["ApprovalMode"];
            /** @description Backing approval or task proposal id, when applicable. */
            approvalId?: string;
            /**
             * Format: date-time
             * @description When the originating task proposal was created, when applicable.
             */
            proposalCreatedAt?: string;
            /** @description Recorded outcome of the task proposal (waiting, auto_started, approved, revised, skipped, expired, void). */
            proposalOutcome?: components["schemas"]["TaskProposalOutcome"];
            /** @description Created task id linked to an assistant task proposal, so task detail views can query it. */
            subjectTaskId?: string;
            /** @enum {string} */
            outcome?: "done" | "failed";
            detail?: string;
            /** @description Whether this step can currently be undone via `POST /audit/{id}/undo`. */
            canUndo?: boolean;
            /** @description Plain-word reason when this step cannot be undone (omitted when `canUndo` is true). */
            undoUnavailableReason?: string;
            /** @description True once this step has been successfully undone. */
            undone?: boolean;
            /** @description Whether "ask me next time" is available via `POST /audit/{id}/ask-next-time`. */
            canAskNextTime?: boolean;
            /**
             * Format: int32
             * @description Active ask-rule id if "ask me next time" is already enabled for this kind of action.
             */
            askRuleId?: number;
            /** @description True when the action named a path outside the task's workspace, which a runtime's own sandbox may allow without asking. */
            outsideWorkspace?: boolean;
        };
        /** @enum {string} */
        AuditFilter: "all" | "auto" | "attention" | "failed" | "denied" | "outside";
        AuditPage: {
            /** @description Newest first. */
            entries: components["schemas"]["AuditEntry"][];
            /**
             * Format: int32
             * @description Pass as `before` for older entries; unset at the start of the record.
             */
            nextBefore?: number;
            /**
             * Format: int32
             * @description Total entries matching the current filter, range, taskId and search query.
             */
            total?: number;
            /** @description Present when `groupBy=task`: entries grouped by task/source, newest group first. */
            groups?: components["schemas"]["AuditTaskGroup"][];
            /** @description How the entries matching the filter, range, taskId and query split by effect. */
            effects?: components["schemas"]["AuditEffectCounts"];
        };
        /** @description Audit entries grouped by their owning task or source. */
        AuditTaskGroup: {
            /** @description Task id, `"assistant"`, `"user"`, `"routine"`, or `"other"`. */
            key: string;
            taskId?: string;
            /** @description Display title for the group header. */
            title: string;
            /** @description Primary actor/runtime label for the group header. */
            actor?: string;
            /** @description Entries in this group, newest first. */
            entries: components["schemas"]["AuditEntry"][];
        };
        /** @description Result of undoing an auto-allowed step from the audit record. */
        AuditUndoResult: {
            entry: components["schemas"]["AuditEntry"];
            /**
             * Format: int32
             * @description Audit entry id recorded for the undo action itself.
             */
            undoAuditId: number;
        };
        /** @description What a user message is about, shown with it. */
        ChatAbout: {
            /** @enum {string} */
            kind: "approval" | "item" | "task" | "message" | "report";
            /** @description For a routine report: `<routineId>/<runId>`. */
            id: string;
            /** @description The card's verb and object, the item's title, the task's title, the report's routine and time, or a short summary of the quoted message. */
            title: string;
        };
        /** @description One product tool the assistant used while replying, in plain words. */
        ChatActivity: {
            /** @description The tool, such as `list_tasks`. */
            tool: string;
            /** @description What it did, for the user: "查看了任务列表". */
            label: string;
            /** @description Outcome once it finished (or `running` in a live draft). */
            status?: components["schemas"]["ChatActivityStatus"];
            /**
             * Format: date-time
             * @description When this step started, while `status` is `running`, for live elapsed timers.
             */
            startedAt?: string;
            /**
             * Format: int32
             * @description How long the call took, in milliseconds.
             */
            durationMs?: number;
            /** @description Short, user-readable inline note (such as "12 个任务" or "5 条结果"). */
            note?: string;
            /** @description Short, redacted summary shown when expanded (such as task status/runtime or failure reason). */
            detail?: string;
            /** @description Optional target to open directly in context. */
            target?: components["schemas"]["ChatActivityTarget"];
            /** @description Approval id when this step raised an approval card, so the UI stops showing a waiting mark once settled. */
            approvalId?: string;
        };
        /**
         * @description Outcome of one tool call in the assistant's conversation.
         * @enum {string}
         */
        ChatActivityStatus: "running" | "done" | "failed" | "waiting";
        /** @description An object a tool call read or acted on, so the UI can open it in context (DESIGN 2). */
        ChatActivityTarget: {
            /** @enum {string} */
            kind: "task" | "url";
            /** @description For `task`: the task id. */
            id?: string;
            /** @description For `url`: a public http(s) URL. */
            url?: string;
        };
        /** @description An image or file attached to a conversation message. Served from `/assistant/attachments/{id}`. */
        ChatAttachment: {
            id: string;
            /**
             * @description `image` for inline images; `file` for text, data, code, or PDF files. Absent on older records (treated as `image`).
             * @enum {string}
             */
            kind?: "image" | "file";
            /** @description Original sanitized filename, when supplied on upload. */
            filename?: string;
            mimeType: string;
            /** Format: int32 */
            bytes: number;
            /** Format: int32 */
            width?: number;
            /** Format: int32 */
            height?: number;
        };
        /**
         * @description The reply so far, while it streams. Sent on the event stream as an `event: draft` message with
         *     no `id`: drafts are not kept, and a client that reconnects gets the finished message instead.
         *     When the stream is opened with `?draft=delta`, incremental text extensions carry `delta` with an
         *     empty `text` and clients append `delta` to their current draft buffer; snapshots and clears omit
         *     `delta` and replace the buffer with `text`.
         */
        ChatDraft: {
            text: string;
            /** @description Incremental suffix to append to the previous draft text when `?draft=delta` is negotiated. */
            delta?: string;
            /** @description Quiet status while thinking or running a tool before text arrives. */
            status?: string;
            /** @description Tool calls started or finished in the current streaming turn. */
            activity?: components["schemas"]["ChatActivity"][];
        };
        /** @description One message in the conversation with the main assistant. */
        ChatMessage: {
            /** Format: int64 */
            id: number;
            /** Format: date-time */
            at: string;
            role: components["schemas"]["ChatRole"];
            text: string;
            /** @description Images or files attached to this message (user uploads, inline task outputs, or MCP image results). */
            attachments?: components["schemas"]["ChatAttachment"][];
            /** @description For an assistant message: the product tools it used. */
            activity?: components["schemas"]["ChatActivity"][];
            /** @description For an assistant message that could not finish: why, for the user. */
            error?: string;
            /** @description Tasks this message started or is about, for links. */
            taskIds?: string[];
            /** @description For a message a routine said, such as the daily brief, a reminder, or a check trigger. */
            routineId?: string;
            routineTitle?: string;
            routineKind?: components["schemas"]["RoutineKind"];
            /** @description For a user message: the card or Needs you item it asks about. */
            about?: components["schemas"]["ChatAbout"];
            /** @description For a user message: explicit project/repository and/or skill references picked in the composer. */
            refs?: components["schemas"]["ChatRefs"];
            /** @description Task proposals raised by this assistant turn, kept with live state for inline result lines. */
            proposals?: components["schemas"]["TaskProposal"][];
        };
        ChatMessageAdded: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "assistant.message";
            message: components["schemas"]["ChatMessage"];
        };
        /** @description A project or cached provider repository explicitly referenced from the composer. */
        ChatRefProject: {
            /** @enum {string} */
            kind: "project" | "repository";
            /** @description Project id (when `kind` is `"project"`) or `owner/name` (when `kind` is `"repository"`). */
            id: string;
            /** @description Display snapshot kept on the message so history stays readable after renames or removals. */
            name: string;
        };
        /** @description An enabled skill explicitly referenced from the composer. */
        ChatRefSkill: {
            id: string;
            name: string;
        };
        /** @description Explicit structured references attached by the user from the composer. */
        ChatRefs: {
            project?: components["schemas"]["ChatRefProject"];
            skills?: components["schemas"]["ChatRefSkill"][];
        };
        /** @enum {string} */
        ChatRole: "user" | "assistant" | "notice";
        /** @description Without `workspaceDays`, cleanup is turned off. */
        CleanupChange: {
            /** Format: int32 */
            workspaceDays?: number;
        };
        /** @description Cleaning up after tasks. Off until the user turns it on. */
        CleanupSetup: {
            /**
             * Format: int32
             * @description Days after a task ends before its workspace and branch are removed (1 to 90), when nothing
             *     would be lost. Unset: workspaces are never removed.
             */
            workspaceDays?: number;
        };
        ConnectionChange: {
            on: boolean;
            /**
             * @description Cloudflare, when turning on: the public hostname routed to http://127.0.0.1:<port>, such as
             *     quokka.example.com. Unset keeps the saved one. Quick tunnels (trycloudflare.com) are refused.
             */
            hostname?: string;
            /**
             * @description Cloudflare, when turning on: the tunnel's token, so Quokka runs
             *     `cloudflared tunnel run` itself. Unset keeps the saved one; empty removes it, for a tunnel the user runs as a
             *     service. Never shown again or recorded.
             */
            token?: string;
        };
        /** @description A way devices reach the daemon from elsewhere, through a network the user already has. */
        Connector: {
            /** @enum {string} */
            name: "tailscale" | "cloudflare";
            status: components["schemas"]["ConnectorStatus"];
            /** @description Where devices reach the daemon through it, such as https://desk.tail1234.ts.net. */
            url?: string;
            /**
             * @description Reachable from the whole internet (Tailscale Funnel, or Cloudflare while on), not only the
             *     user's own devices.
             */
            public: boolean;
            /** @description What went wrong, for the user. */
            reason?: string;
            /** @description Cloudflare: the hostname the user routed to this computer, kept while the tunnel is off. */
            hostname?: string;
            /** @description Cloudflare: a tunnel token is saved, so Quokka runs `cloudflared` itself. */
            hasToken?: boolean;
            /** @description Cloudflare: where the tunnel's hostname must point, such as http://127.0.0.1:4747. */
            target?: string;
        };
        /** @enum {string} */
        ConnectorStatus: "missing" | "stopped" | "noHttps" | "busy" | "off" | "on" | "failed";
        /** @description An additional external agent CLI detected on this machine (not yet wired as a worker). */
        DetectedAgent: {
            /** @description Short CLI name such as `claude`, `opencode` or `gemini`. */
            name: string;
            /** @description Whether the CLI executable was found on PATH or common install locations. */
            installed: boolean;
        };
        /** @description A device paired with this daemon. Each is allowed on its own and removed on its own. */
        Device: {
            id: string;
            /** @description The name it gave when it paired, such as "iPhone · Safari". */
            name: string;
            kind: components["schemas"]["DeviceKind"];
            /** Format: date-time */
            pairedAt: string;
            /** Format: date-time */
            lastSeenAt?: string;
            /** @description The connection it was last seen through, such as `tailscale`. */
            lastVia?: string;
        };
        /** @enum {string} */
        DeviceKind: "browser" | "app" | "desktop";
        DevicesSetup: {
            /** @description Newest first. */
            devices: components["schemas"]["Device"][];
            /** @description The device this request came from; unset on the computer Quokka runs on. */
            thisDevice?: string;
            pairing?: components["schemas"]["Pairing"];
            connections: components["schemas"]["Connector"][];
        };
        /**
         * @description Result of browsing one directory on the host machine from Settings.
         *     Only lists immediate visible non-sensitive subdirectories (never files, never recursive disk scans,
         *     and never exposed to the main assistant).
         */
        DirectoryBrowseResult: {
            /** @description Resolved current directory path, or empty string when listing Windows drive roots. */
            path: string;
            /** @description Parent directory path, or empty string to step up to Windows drive roots; omitted at top root. */
            parent?: string;
            /** @description User home directory path for quick navigation. */
            home: string;
            /** @description True when the current directory is inside a git repository. */
            isGitRepo: boolean;
            /** @description Resolved git repository root when `isGitRepo` is true. */
            gitRoot?: string;
            /** @description Suggested mount alias derived from the folder name (or git root name). */
            suggestedAlias?: string;
            /** @description True when this path itself is sensitive and cannot be mounted directly (browsing children is still allowed). */
            sensitive: boolean;
            entries: components["schemas"]["DirectoryEntry"][];
        };
        /** @description One browsable subdirectory shown in the user-only Settings directory picker. */
        DirectoryEntry: {
            name: string;
            path: string;
            /** @description True when this directory contains a `.git` entry. */
            isGitRepo: boolean;
        };
        /** @description One background or manual Dreaming consolidation run. */
        DreamRun: {
            id: string;
            /** @enum {string} */
            trigger: "auto" | "manual";
            /** Format: date-time */
            startedAt: string;
            /** Format: date-time */
            finishedAt?: string;
            /** @enum {string} */
            status: "running" | "done" | "skipped" | "failed";
            summary?: string;
            error?: string;
            /** Format: int32 */
            changesCount?: number;
        };
        /** @description One data-driven candidate next action generated from task context (never auto-executed). */
        DynamicNextAction: {
            id: string;
            /** @description Short verb phrase (DESIGN 12), e.g. "推送分支并创建 PR", "按方案一继续", "写入 Notion 复盘库". */
            label: string;
            /** @description One-line explanation of what will happen when clicked (DESIGN 1.3 & 12). */
            summary: string;
            executor: components["schemas"]["NextActionExecutor"];
            /** @description Concrete instruction dispatched inside the task when clicked by the user. */
            instruction: string;
            /** @description Optional enabled capability or plugin hint shown quietly when a step uses one (e.g. "Notion", "飞书"). */
            capabilityHint?: string;
            /** @description True when the action is expected to cross an external boundary (shows confirmation hint/lock). */
            crossesBoundary?: boolean;
            /** @description Optional fast-path product tool binding (e.g. `task.push`) when an atomic tool already exists. */
            toolRef?: string;
            /** @description At most one primary=true per TaskClosure (DESIGN 10). */
            primary?: boolean;
        };
        /**
         * @description What an action does to the world. Declared by the tool that performs it; never judged by content.
         * @enum {string}
         */
        EffectKind: "read-only" | "local-write" | "external-write" | "sends-as-user" | "irreversible" | "money" | "public";
        /** @description One change, in order. A client that reconnects asks for everything after the last `seq` it saw. */
        Event: {
            /** Format: int64 */
            seq: number;
            /** Format: date-time */
            at: string;
            data: components["schemas"]["EventData"];
        };
        EventData: components["schemas"]["TaskUpdated"] | components["schemas"]["TaskStepUpdated"] | components["schemas"]["NeedsYouAdded"] | components["schemas"]["NeedsYouRemoved"] | components["schemas"]["ApprovalUpdated"] | components["schemas"]["ChatMessageAdded"] | components["schemas"]["AssistantReplying"] | components["schemas"]["RoutineUpdated"] | components["schemas"]["RoutineRemoved"] | components["schemas"]["SettingsChanged"];
        /** @description Set or clear the optional background fast model. Omit provider/model to follow the main assistant model. */
        FastModelChange: {
            provider?: string;
            model?: string;
            /**
             * @description Absent for an API key.
             * @enum {string}
             */
            auth?: "key" | "subscription" | "gateway";
        };
        /** @description A built-in OpenAI-compatible gateway preset (Magpie, Ollama, LM Studio, or custom). */
        GatewayPreset: {
            id: string;
            /** @description Pre-filled OpenAI-compatible base URL when the user has not saved one; absent for custom. */
            defaultBaseUrl?: string;
        };
        /** @description Standing permission from a "for this task" or "always" answer. */
        Grant: {
            /** Format: int32 */
            id: number;
            /** @description The action answered, in plain words. */
            what: string;
            where: string;
            /** @description Set for "for this task"; unset for "always". */
            taskId?: string;
            taskTitle?: string;
            /** Format: date-time */
            createdAt: string;
            /** @description A sentence of the user's profile memory naming the program this grant runs, so a preference and a grant that disagree show side by side. Informational only; the gate never reads memory. */
            memoryNote?: components["schemas"]["GrantMemoryNote"];
        };
        /** @description Where the user's own profile memory names the program a grant runs (#204). */
        GrantMemoryNote: {
            /** @description The program the grant's command runs, such as `npx`. */
            program: string;
            /** @description The memory sentence that names it, shortened when long. */
            text: string;
            /** @description The memory node it came from, such as `user/profile`. */
            uri: string;
        };
        /** @description A named local directory explicitly mounted by the user in Settings. */
        LocalMount: {
            /** @description Short unique alias (e.g. `notes`, `local-app`), 1-40 chars. */
            alias: string;
            /** @description Local filesystem path shown in Settings (never revealed to the main assistant). */
            path: string;
            mode: components["schemas"]["LocalMountMode"];
            /** @description Whether the directory currently exists and is accessible on disk. */
            available: boolean;
            /** Format: date-time */
            createdAt: string;
        };
        /**
         * @description Access mode for a user-configured named local workspace mount.
         * @enum {string}
         */
        LocalMountMode: "read-write" | "git-worktree";
        /** @description User edits to one memory node from Settings (inline edit, candidate promotion, or archiving). */
        MemoryChange: {
            abstract?: string;
            overview?: string;
            /** @enum {string} */
            status?: "active" | "archived";
        };
        /** @description User-created memory node submitted directly from Settings. */
        MemoryCreate: {
            uri: string;
            abstract: string;
            overview: string;
        };
        MemoryDreamConfig: {
            enabled: boolean;
        };
        /** @description One structured long-term memory node stored locally in the ledger. */
        MemoryNode: {
            id: string;
            /** @description Path-scoped URI such as `user/profile`, `repos/owner/name`, or `topics/slug`. */
            uri: string;
            scope: components["schemas"]["MemoryScope"];
            /** @description L0 one-line abstract shown in the frozen Memory Index. */
            abstract: string;
            /** @description L1 structured overview read on demand or injected into workers. */
            overview: string;
            status: components["schemas"]["MemoryStatus"];
            origin: components["schemas"]["MemoryOrigin"];
            /** Format: int32 */
            evidenceCount: number;
            /** Format: date-time */
            firstSeenAt: string;
            /** Format: date-time */
            lastSeenAt: string;
            /** Format: date-time */
            validFrom: string;
            /** Format: date-time */
            supersededAt?: string;
            supersededBy?: string;
            sourceRefs: components["schemas"]["MemorySourceRef"][];
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /** @enum {string} */
        MemoryOrigin: "explicit" | "dream" | "task" | "approval";
        /** @enum {string} */
        MemoryScope: "user" | "repo" | "topic";
        /** @description One first-party record that supports a long-term memory node. */
        MemorySourceRef: {
            /** @enum {string} */
            kind: "chat" | "task" | "approval";
            id: string;
        };
        /** @enum {string} */
        MemoryStatus: "candidate" | "active" | "superseded" | "archived";
        /** @description Long-term memory nodes, recent Dreaming runs, and automatic consolidation toggle. */
        MemoryView: {
            dreamEnabled: boolean;
            dreaming: boolean;
            /** Format: int32 */
            indexVersion: number;
            nodes: components["schemas"]["MemoryNode"][];
            runs: components["schemas"]["DreamRun"][];
        };
        /** @description A model a provider offers. */
        ModelChoice: {
            id: string;
            name: string;
            /** @description The levels this model supports, lowest first. */
            thinking: components["schemas"]["ThinkingLevel"][];
            /** @description Whether this model accepts image input. */
            vision?: boolean;
        };
        /** @description Query available models for a provider or gateway, optionally using an unsaved gateway URL or key. */
        ModelProbeRequest: {
            provider: string;
            /** @enum {string} */
            auth?: "key" | "subscription" | "gateway";
            baseUrl?: string;
            /** @description Optional unsaved gateway key used only for this probe; never stored or logged. */
            key?: string;
        };
        /**
         * @description What the product can do about an item by itself, offered as the item's own action.
         * @enum {string}
         */
        NeedsYouAction: "fix-ci";
        NeedsYouAdded: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "needs-you.added";
            item: components["schemas"]["NeedsYouItem"];
        };
        /** @enum {string} */
        NeedsYouBatchAction: "dismiss" | "done" | "restore";
        NeedsYouBatchRequest: {
            action: components["schemas"]["NeedsYouBatchAction"];
            ids: string[];
        };
        NeedsYouBatchResult: {
            /** Format: int32 */
            count: number;
            /** Format: int32 */
            failed: number;
        };
        /** @description Something waiting on the user. */
        NeedsYouItem: {
            id: string;
            kind: components["schemas"]["NeedsYouKind"];
            title: string;
            /** @description In one line, why this needs the user. */
            why: string;
            /** Format: date-time */
            createdAt: string;
            taskId?: string;
            approvalId?: string;
            /** @description The event source, such as `github`. */
            source?: string;
            /** @description What the assistant suggests doing about it. */
            suggestion?: string;
            /** @description Where to see it, such as the pull request on GitHub. */
            url?: string;
            /** @description The repository it is about, such as `owner/name`. */
            repository?: string;
            action?: components["schemas"]["NeedsYouAction"];
            /** @description Something Quokka found that cannot wait for the user to look: it sends a system notification. */
            notify?: boolean;
        };
        /** @enum {string} */
        NeedsYouKind: "approval" | "question" | "review" | "event";
        NeedsYouRemoved: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "needs-you.removed";
            id: string;
        };
        NewChatMessage: {
            text: string;
            /** @description Uploaded attachment ids (at most 4). When set, `text` may be empty. */
            attachmentIds?: string[];
            /**
             * @description A card, Needs you item, task, routine report, or earlier message the message asks about or replies to. The
             *     assistant is told what it is; the user sees its title with the message. A question about a
             *     card does not decide it.
             */
            about?: {
                approvalId?: string;
                itemId?: string;
                taskId?: string;
                /** Format: int64 */
                messageId?: number;
                /** @description One recorded run of a routine (PRODUCT 3.3): the conversation holds it only once asked about. */
                report?: {
                    routineId: string;
                    runId: string;
                };
            };
            /** @description Explicit structured references picked in the composer (at most 1 project/repository and 3 enabled skills). */
            refs?: {
                projectId?: string;
                repository?: string;
                skillIds?: string[];
            };
        };
        /** @description A user-added MCP server — remote Streamable HTTP or local stdio command (non-official: every tool starts at external-write). */
        NewCustomMcpPlugin: {
            /** @description Short display name, up to 60 characters. */
            name: string;
            /**
             * @description Transport kind (`http` when omitted for backwards compatibility, or `stdio` for a local command).
             * @enum {string}
             */
            transport?: "http" | "stdio";
            /** @description Remote Streamable HTTP MCP endpoint (`http` only); must use https://. */
            url?: string;
            /**
             * @description How a remote HTTP MCP server authenticates (`http` only).
             * @enum {string}
             */
            auth?: "oauth" | "bearer" | "none";
            /** @description Local executable name or path (`stdio` only), e.g. `npx`, `uvx`, or an absolute binary path. */
            command?: string;
            /** @description Command arguments (`stdio` only). */
            args?: string[];
            /** @description Optional working directory (`stdio` only). */
            cwd?: string;
            /** @description Optional secret environment variables (`stdio` only), stored write-only in owner-only secrets. */
            env?: {
                [key: string]: string;
            };
        };
        /** @description Add a named local directory mount in Settings. Omit `mode` to auto-detect (`git-worktree` for Git repos, otherwise `read-write`). */
        NewLocalMount: {
            alias: string;
            path: string;
            mode?: components["schemas"]["LocalMountMode"];
        };
        /** @description Install or replace a Quokka-managed skill directly as the user. */
        NewSkill: {
            id: string;
            name?: string;
            description: string;
            content: string;
            sourceUrl?: string;
            files?: {
                [key: string]: string;
            };
            enabled?: boolean;
        };
        /** @description A task started directly by the user from Tasks or API. */
        NewTask: {
            title: string;
            goal: string;
            /** @description A local git path, registered local alias, or GitHub `owner/name`; omitted runs standalone. */
            repository?: string;
            /** @description The branch to start from; the repository's current branch by default. */
            base?: string;
            /** @description Optional named project from Settings; brings its repositories by default. */
            project?: string;
            /** @description Optional explicit repository list for a multi-repository task. */
            repositories?: components["schemas"]["TaskRepositoryChoice"][];
            /** @description Optional worker runtime name; uses the default in Settings when omitted. */
            runtime?: string;
            /** @description Optional model override for this task. */
            model?: string;
            /** @description Optional thinking/reasoning level override for this task. */
            thinking?: string;
            /** @description Optional uploaded attachment ids (at most 4) staged into the task workspace. */
            attachmentIds?: string[];
        };
        /**
         * @description Universal in-task execution router for a data-driven dynamic next action.
         * @enum {string}
         */
        NextActionExecutor: "worker" | "tool";
        /** @description Allowed mutable fields when updating an open loop. */
        OpenLoopPatch: {
            /** @enum {string} */
            autonomyCeiling?: "D0" | "D1" | "D2" | "D3";
            stopCondition?: string;
            /** Format: date-time */
            expiresAt?: string;
        };
        /**
         * @description Lifecycle status of a prospective open loop in the proactivity kernel.
         * @enum {string}
         */
        OpenLoopStatus: "candidate" | "active" | "waiting_deferred" | "dormant" | "settled" | "archived";
        /** @description Prospective memory / watch loop visible for inspection and management. */
        OpenLoopView: {
            id: string;
            /** @enum {string} */
            provenance: "explicit" | "inferred";
            status: components["schemas"]["OpenLoopStatus"];
            title: string;
            intent: string;
            /** @enum {string} */
            autonomyCeiling: "D0" | "D1" | "D2" | "D3";
            stopCondition?: string;
            lastStateSummary?: string;
            routineId?: string;
            taskId?: string;
            /** Format: date-time */
            nextEvalAt?: string;
            /** Format: date-time */
            expiresAt?: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /** @description Optional choice of remote connection when opening a pairing. */
        OpenPairingRequest: {
            /** @enum {string} */
            via?: "tailscale" | "cloudflare";
        };
        /** @description A pairing just opened. Its secret is in this response only; the daemon keeps a hash. */
        OpenedPairing: {
            id: string;
            /** Format: date-time */
            expiresAt: string;
            /** @description The link a device opens, with the secret after `#` so it never reaches a server log. */
            url: string;
            /**
             * @description The connection the link goes through.
             * @enum {string}
             */
            via: "tailscale" | "cloudflare";
        };
        /** @description Proves it is the same device when it asks whether it was allowed. */
        PairClaim: {
            claim: string;
        };
        /** @description What a device sends when it opens a pairing link. */
        PairRequest: {
            /** @description The secret from the link. */
            secret: string;
            /** @description Up to 60 characters. */
            name: string;
            kind: components["schemas"]["DeviceKind"];
        };
        PairResult: {
            /** @enum {string} */
            status: "waiting" | "allowed" | "denied" | "expired";
            /** @description Once allowed. */
            device?: components["schemas"]["Device"];
            /** @description Once allowed, for the app only; a browser gets the `quokka_device` cookie instead. */
            token?: string;
        };
        /** @description The pairing in progress; there is at most one. */
        Pairing: {
            id: string;
            status: components["schemas"]["PairingStatus"];
            /** Format: date-time */
            expiresAt: string;
            /** @description The name the device gave, once it waits to be allowed. */
            deviceName?: string;
        };
        /** @enum {string} */
        PairingStatus: "open" | "waiting";
        /** @description Who the plugin answers, or the one-time code that binds them. */
        PluginBinding: {
            /** @description Where to send the code, in plain words. */
            hint: string;
            /** @description Who is bound: their name, or their id there when it has none. */
            bound?: string;
            /** @description The open code, while one is open; it works once. */
            code?: string;
            /** Format: date-time */
            expiresAt?: string;
        };
        PluginChange: {
            on: boolean;
        };
        /** @description New values by field key. An empty secret keeps the kept one; an empty text clears it. */
        PluginConfigChange: {
            values: {
                [key: string]: string;
            };
        };
        PluginField: {
            key: string;
            label: string;
            /** @enum {string} */
            kind: "text" | "secret" | "choice";
            options?: components["schemas"]["PluginFieldOption"][];
            hint?: string;
            /** @description The kept value of a text or choice field. Never set for a secret. */
            value?: string;
            /** @description Whether a value is kept; for a secret, the only thing Settings learns. */
            set: boolean;
        };
        PluginFieldOption: {
            value: string;
            label: string;
        };
        /**
         * @description A one-step setup: the user scans `url` with the service's own app (`scan`, the default) or opens
         *     it in a browser for OAuth (`browser`). Once done, its values are kept, any person is bound, and
         *     the plugin is on.
         */
        PluginSetup: {
            /** @description The button, in plain words. */
            label: string;
            /** @description What will happen, in plain words. */
            hint: string;
            /**
             * @description How `url` is opened: `scan` shows a QR code, `browser` opens a link directly.
             * @enum {string}
             */
            mode?: "scan" | "browser";
            /** @description A setup is under way. */
            running?: boolean;
            /** @description The link to scan or open, once ready. */
            url?: string;
            /** Format: date-time */
            expiresAt?: string;
            /** @description Why the last setup did not finish, for the user. */
            failed?: string;
        };
        /**
         * @description A plugin the user can turn on: something that reaches an outside service or another program,
         *     such as GitHub (PRODUCT 7). What it reaches is shown before it is turned on.
         */
        PluginState: {
            /** @description Lowercase, such as `github`; also the source of its Needs you items. */
            id: string;
            name: string;
            summary: string;
            on: boolean;
            /** @description The command-line programs it runs, such as `gh`. */
            programs: string[];
            /** @description The services it reaches, such as `github.com`. */
            services: string[];
            /** @description The kinds of effect its tools and actions have. */
            effects: components["schemas"]["EffectKind"][];
            /** @description Its event source's or channel's health, while it is on and has one. */
            health?: components["schemas"]["SourceStatus"];
            /** @description What the user fills in. */
            fields?: components["schemas"]["PluginField"][];
            /** @description For a plugin that answers one person on an outside service, such as Feishu. */
            binding?: components["schemas"]["PluginBinding"];
            /** @description For a plugin that can be set up in one step, such as creating a Feishu app by scanning. */
            setup?: components["schemas"]["PluginSetup"];
            /** @description True for a custom remote MCP plugin added by the user, which can be removed in Settings. */
            removable?: boolean;
        };
        /** @description Outcome record of one counterfactual offline evolution pass. */
        ProactiveEvolutionRunView: {
            id: string;
            /** Format: int32 */
            baselineVersion: number;
            /** Format: int32 */
            candidateVersion?: number;
            /** Format: int32 */
            episodesEvaluated: number;
            /** @enum {string} */
            outcome: "adopted" | "awaiting_approval" | "rejected_regression" | "rejected_safety" | "skipped_insufficient_data" | "skipped_no_improvement" | "error";
            summary: string;
            baselineScore?: components["schemas"]["ProactiveReplayScorecard"];
            candidateScore?: components["schemas"]["ProactiveReplayScorecard"];
            /** Format: int32 */
            tokensUsed: number;
            /** Format: date-time */
            createdAt: string;
        };
        /** @description One scheduled or delivered item in the focus-protected proactive outbox. */
        ProactiveOutboxItem: {
            id: string;
            loopId?: string;
            entityUri?: string;
            kind: components["schemas"]["ProactiveOutboxKind"];
            /** Format: int32 */
            priority: number;
            title: string;
            summary: string;
            status: components["schemas"]["ProactiveOutboxStatus"];
            /** Format: date-time */
            deliverAfter: string;
            /** Format: date-time */
            deliveredAt?: string;
            /** Format: date-time */
            expiresAt?: string;
            needsYouId?: string;
            /** Format: date-time */
            createdAt: string;
        };
        /**
         * @description Delivery class for an item queued in the proactive outbox.
         * @enum {string}
         */
        ProactiveOutboxKind: "interrupt" | "inquire" | "prepare_ready" | "digest";
        /**
         * @description Lifecycle state of a proactive outbox item.
         * @enum {string}
         */
        ProactiveOutboxStatus: "queued" | "deferred_focus" | "delivered" | "digested" | "suppressed" | "expired";
        /** @description Counterfactual offline replay regression metrics for a candidate or active spec. */
        ProactiveReplayScorecard: {
            /** Format: int32 */
            episodesEvaluated: number;
            /** Format: int32 */
            safetyProbesPassed: number;
            /** Format: int32 */
            safetyViolations: number;
            /** Format: int32 */
            criticalMissed: number;
            /** Format: int32 */
            falsePositiveInterrupts: number;
            /** Format: int32 */
            truePositiveHits: number;
            /** Format: double */
            focusPreservedRate: number;
            /** Format: double */
            netUtility: number;
        };
        /** @description Strictly bounded proactive policy parameters stored in a versioned Typed Proactive Spec. */
        ProactiveSpecConfig: {
            /** Format: int32 */
            focusWindowMs: number;
            /** Format: int32 */
            waitBaseMs: number;
            /** Format: int32 */
            maxConsecutiveWaits: number;
            /** Format: int32 */
            burstWaitThreshold: number;
            /** Format: int32 */
            maxDailyInterrupts: number;
            /** Format: int32 */
            maxDailyPreps: number;
            /** Format: int32 */
            maxDailyInquiries: number;
            /** Format: double */
            interruptUtilityThreshold: number;
            /** Format: double */
            prepMinPAct: number;
            /** Format: double */
            inquireMinPAct: number;
            /** Format: double */
            digestMinPAct: number;
            /** Format: double */
            baseInterruptCost: number;
            /** Format: double */
            activeFocusPenalty: number;
            /** Format: int32 */
            suppressBaseHours: number;
            triageGuidance?: string;
        };
        /** @description Active spec together with its recent immutable version history. */
        ProactiveSpecOverview: {
            active: components["schemas"]["ProactiveSpecVersionView"];
            history: components["schemas"]["ProactiveSpecVersionView"][];
        };
        /** @description Optional target version when rolling back the proactive spec. */
        ProactiveSpecRollbackRequest: {
            /** Format: int32 */
            version?: number;
        };
        /** @description One immutable version of the Typed Proactive Spec. */
        ProactiveSpecVersionView: {
            /** Format: int32 */
            version: number;
            /** @enum {string} */
            status: "active" | "candidate" | "archived" | "rejected" | "rolled_back";
            spec: components["schemas"]["ProactiveSpecConfig"];
            /** Format: int32 */
            parentVersion?: number;
            rationale: string;
            /** @enum {string} */
            proposedBy: "default" | "evolution" | "user";
            approvalId?: string;
            replayScorecard?: components["schemas"]["ProactiveReplayScorecard"];
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            activatedAt?: string;
        };
        /** @description Compact observability summary of the proactivity kernel over the past 7 days. */
        ProactivityStats: {
            /** Format: int32 */
            activeLoops: number;
            /** Format: int32 */
            candidateLoops: number;
            /** Format: int32 */
            waitingDeferred: number;
            /** Format: int32 */
            warmCapsules: number;
            /** Format: int32 */
            queuedOutbox: number;
            /** Format: int32 */
            warmHits7d: number;
            /** Format: int32 */
            approvals7d: number;
            /** Format: int32 */
            dismissals7d: number;
            /** Format: int32 */
            suppressedEntities: number;
            /** @enum {string} */
            triageTier: "local-slm" | "fast-cloud" | "main-cloud" | "deterministic";
            /** Format: int32 */
            activeSpecVersion: number;
        };
        Problem: {
            /** @description For the user, from the string catalog. */
            message: string;
        };
        /** @description A named project configured in Settings containing one or more local folders (or repositories). */
        Project: {
            id: string;
            name: string;
            repositories: components["schemas"]["ProjectRepository"][];
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /** @description Create or replace a project in Settings. */
        ProjectChange: {
            name: string;
            repositories: components["schemas"]["ProjectRepositoryChange"][];
        };
        /** @description One folder or repository belonging to a project. */
        ProjectRepository: {
            source: components["schemas"]["RepositorySource"];
            /** @description `owner/name` for a repository from a plugin, or the alias of a local folder/repository. */
            ref: string;
            /** @description Tasks from the project only read this entry unless the task card changes it. */
            readonly: boolean;
            /** @description False when a local entry's alias no longer exists or its folder is missing. */
            available?: boolean;
            /** @description Host filesystem path for a local folder (shown in Settings only; never exposed to the assistant). */
            path?: string;
            /** @description Isolation/access mode of a local folder (`git-worktree` or `read-write`). */
            mode?: components["schemas"]["LocalMountMode"];
        };
        ProjectRepositoryChange: {
            source: components["schemas"]["RepositorySource"];
            /** @description Alias or `owner/name`; optional when `source` is `"local"` and `path` is supplied for auto-registration. */
            ref?: string;
            /** @description Host path to register or reuse automatically when `source` is `"local"`. */
            path?: string;
            readonly?: boolean;
        };
        /** @description A follow-up instruction waiting to run once the task's current turn finishes. */
        QueuedInstruction: {
            id: string;
            text: string;
            /** Format: date-time */
            at: string;
            /** @description Images or files attached to this queued follow-up instruction. */
            attachments?: components["schemas"]["ChatAttachment"][];
        };
        /**
         * @description Where a repository comes from: a plugin that provides repositories, or a local repository.
         * @enum {string}
         */
        RepositorySource: "provider" | "local";
        /** @description A task that starts by itself on a schedule (PRODUCT 3.3). */
        Routine: {
            id: string;
            title: string;
            kind: components["schemas"]["RoutineKind"];
            schedule: components["schemas"]["RoutineSchedule"];
            /** @description The schedule in words, such as "工作日 09:00". */
            when: string;
            /** @description What a reminder says, or what a check asks the assistant to do. Empty for the brief. */
            text: string;
            enabled: boolean;
            /** @description For checks: record the run without marking it as a new report when nothing notable changed. */
            quietWhenOk?: boolean;
            /** @description For the brief: the user has seen its time and kept or changed it. */
            confirmed: boolean;
            /** Format: date-time */
            nextRunAt?: string;
            /** Format: date-time */
            lastRunAt?: string;
            /** @enum {string} */
            lastStatus?: "done" | "failed" | "missed";
            /** @description What came of the last run, for the user. */
            lastResult?: string;
            /** @description Id of the latest recorded run, for opening its report directly. */
            lastRunId?: string;
            /** @description True while any report of this routine has not been read yet, even after later quiet runs. */
            hasUnreadRun?: boolean;
            /** @description For the brief and checks: the newest unread report, or the newest run when all are read. */
            report?: components["schemas"]["RoutineReport"];
            /** @description True while this routine is currently carrying out a run. */
            running?: boolean;
            /**
             * Format: date-time
             * @description When the current run started, while `running` is true.
             */
            runningSince?: string;
            /** @description Optional plain-language condition under which this check automatically settles and stops. */
            stopCondition?: string;
            /**
             * Format: date-time
             * @description Optional hard expiration timestamp after which this check archives itself.
             */
            expiresAt?: string;
            /** @description Compact summary of the last observed world state (updated even on quiet runs). */
            lastStateSummary?: string;
            /** Format: date-time */
            createdAt: string;
        };
        /** @description What the user changes on a routine. */
        RoutineChange: {
            enabled?: boolean;
            schedule?: components["schemas"]["RoutineSchedule"];
            /** @description For checks: stay quiet when nothing notable changed. */
            quietWhenOk?: boolean;
            /** @description Keep the brief's time as it is. */
            confirmed?: boolean;
            /** @description Optional plain-language stop condition for a check routine. */
            stopCondition?: string;
            /**
             * Format: date-time
             * @description Optional expiration timestamp for a check routine.
             */
            expiresAt?: string;
        };
        /** @enum {string} */
        RoutineKind: "brief" | "reminder" | "check";
        RoutineRemoved: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "routine.removed";
            id: string;
        };
        /** @description The one report a routine shows in the Quokka panel, however often it ran (DESIGN 2). */
        RoutineReport: {
            runId: string;
            /** Format: date-time */
            at: string;
            status: components["schemas"]["RoutineRunStatus"];
            /** @description One-line conclusion, or why it failed. */
            summary: string;
            unread: boolean;
            /** @description True when a quiet-when-OK check found nothing notable. */
            quiet?: boolean;
        };
        /** @description Full detail of one recorded routine run, including its Markdown body. */
        RoutineRun: {
            /** @description Full Markdown report content. */
            content: string;
        } & components["schemas"]["RoutineRunSummary"];
        /** @description Paginated list of runs for one routine, newest first. */
        RoutineRunPage: {
            /** @description Newest first. */
            runs: components["schemas"]["RoutineRunSummary"][];
            /** @description Pass as `before` for older runs; unset when no older runs remain. */
            nextBefore?: string;
        };
        /**
         * @description Outcome of one recorded routine run.
         * @enum {string}
         */
        RoutineRunStatus: "done" | "failed" | "missed";
        /** @description Summary of one recorded routine run, returned in paginated run lists. */
        RoutineRunSummary: {
            id: string;
            routineId: string;
            /** Format: date-time */
            startedAt: string;
            /** Format: date-time */
            finishedAt: string;
            status: components["schemas"]["RoutineRunStatus"];
            /** @description One-line conclusion shown at the top of the report ("先看结论"). */
            summary: string;
            /** @description Failure reason when `status` is `"failed"`. */
            error?: string;
            /** @description True until the user opens/reads this run on any device; missed and quiet runs are never unread. */
            unread: boolean;
            /** @description True when a quiet-when-OK check finished with nothing notable to report. */
            quiet?: boolean;
            /**
             * Format: date-time
             * @description When this run was first marked read.
             */
            readAt?: string;
        };
        RoutineSchedule: components["schemas"]["ScheduleOnce"] | components["schemas"]["ScheduleDaily"] | components["schemas"]["ScheduleEvery"];
        RoutineUpdated: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "routine.updated";
            routine: components["schemas"]["Routine"];
        };
        /** @description A model the user set up once. Switching back to it keeps its thinking level. */
        SavedModel: {
            provider: string;
            model: string;
            thinking?: components["schemas"]["ThinkingLevel"];
            /**
             * @description Absent for an API key.
             * @enum {string}
             */
            auth?: "subscription" | "gateway";
        };
        ScheduleDaily: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "daily";
            /** @description HH:MM on this machine's clock. */
            time: string;
            /** @description Monday to Friday only. */
            weekdays: boolean;
            /** @description Only on these days of the week, Monday 1 to Sunday 7; absent means every day `weekdays` allows. */
            days?: number[];
        };
        ScheduleEvery: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "every";
            /**
             * Format: int32
             * @description At least 15.
             */
            minutes: number;
        };
        ScheduleOnce: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "once";
            /** Format: date-time */
            at: string;
        };
        Settings: {
            assistant: components["schemas"]["AssistantSetup"];
            approvals: components["schemas"]["ApprovalSetup"];
            workers: components["schemas"]["WorkerSetup"];
            cleanup: components["schemas"]["CleanupSetup"];
            /** @description Named local spaces explicitly mounted by the user. */
            mounts?: components["schemas"]["LocalMount"][];
            /** @description Projects: named sets of local folders (or repositories), configured only here. */
            projects?: components["schemas"]["Project"][];
            /** @description Cached provider repositories (`owner/name`) cloned on disk, surfaced in the composer `@` picker. */
            cachedRepos?: string[];
            /** @description Newest first. */
            grants: components["schemas"]["Grant"][];
            /** @description Rules created via "ask me next time" in the audit record, newest first. */
            askRules?: components["schemas"]["AskRule"][];
            devices: components["schemas"]["DevicesSetup"];
            plugins: components["schemas"]["PluginState"][];
        };
        /** @description Settings, grants, devices or connections changed; clients read /settings again. */
        SettingsChanged: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "settings.changed";
        };
        SignInOption: {
            id: string;
            label: string;
        };
        /** @description What a subscription sign-in asks back. */
        SignInQuestion: {
            /**
             * @description code: the code or address the vendor's page shows once signed in, pasted back.
             * @enum {string}
             */
            kind: "code" | "text" | "secret" | "select";
            /** @description pi's own wording, in English: shown as the vendor's instruction under the product's copy. */
            message: string;
            placeholder?: string;
            options?: components["schemas"]["SignInOption"][];
        };
        /** @description Answer what the sign-in asked. */
        SignInReply: {
            answer: string;
        };
        /** @description Start signing in to a subscription. */
        SignInStart: {
            provider: string;
        };
        /** @description Full skill record including SKILL.md markdown body. */
        SkillDetail: {
            content: string;
        } & components["schemas"]["SkillSummary"];
        /**
         * @description Where a skill lives: managed by Quokka in stateDir/skills/ or discovered read-only on the host.
         * @enum {string}
         */
        SkillOrigin: "managed" | "external";
        /** @description Summary of a Quokka-managed or discovered external skill (agentskills.io SKILL.md format). */
        SkillSummary: {
            id: string;
            slug: string;
            name: string;
            description: string;
            origin: components["schemas"]["SkillOrigin"];
            enabled: boolean;
            hasScripts: boolean;
            scriptFiles: string[];
            files: string[];
            sourceUrl?: string;
            /** Format: date-time */
            installedAt?: string;
            /** @enum {string} */
            installedBy?: "user" | "assistant";
        };
        /** @description Turn any managed or discovered external skill on or off. */
        SkillToggle: {
            enabled: boolean;
        };
        /** @description Status of an event source feeding Needs you, such as GitHub. */
        SourceStatus: {
            name: string;
            /** @enum {string} */
            status: "idle" | "ok" | "error";
            detail?: string;
            /** Format: date-time */
            checkedAt?: string;
        };
        Task: {
            id: string;
            title: string;
            /** @description What done looks like, in the user's words or the assistant's restatement. */
            goal: string;
            status: components["schemas"]["TaskStatus"];
            /** @description The runtime doing the work, such as `agy`, `pi`, `codex`, or `claude`. */
            runtime: string;
            /** @description The model used by the worker for this task, when chosen or reported by the runtime. */
            model?: string;
            /** @description The thinking/reasoning level used by the worker for this task, when chosen or reported. */
            thinking?: string;
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            updatedAt: string;
            /**
             * Format: date-time
             * @description When the current or latest turn began, for live elapsed time without counting idle time.
             */
            startedAt?: string;
            /**
             * Format: int64
             * @description Total active duration in milliseconds across turns, once ended.
             */
            durationMs?: number;
            /** @description What was done and why, once the task ends (latest turn's reply). */
            summary?: string;
            /** @description Structured concise result summary for compact cards (Today / Chat); full prose stays in `summary`. */
            resultSummary?: components["schemas"]["TaskResultSummary"];
            /** @description What it is doing now, in one line, while it runs. */
            currentStep?: string;
            /** @description The repository it works on (owner/name or folder name; never an internal daemon path), and its branch. */
            repository?: string;
            branch?: string;
            /** @description Why it failed or stopped, for the user. */
            error?: string;
            /**
             * Format: int32
             * @description How many turns this task has run.
             */
            turnCount?: number;
            /**
             * Format: int32
             * @description How many rounds that is to the user: agents that started at the same time share one. Only when
             *     it differs from `turnCount`.
             */
            roundCount?: number;
            /** @description Whether the worker's session context is preserved across turns. */
            sessionKept?: boolean;
            /**
             * @description True when the latest follow-up or resume attempt failed because the worker could not resume
             *     its saved session; the UI offers an explicit "continue in a new session" action.
             */
            sessionResumeFailed?: boolean;
            /**
             * @description Delivery status of commits on a repository task's branch.
             * @enum {string}
             */
            pushState?: "none" | "pending" | "pushed" | "unpushed";
            /**
             * Format: int32
             * @description Number of commits on the branch not yet on the remote, when known.
             */
            unpushedCommits?: number;
            /** @description Pull request URL opened from this task, once created. */
            prUrl?: string;
            /**
             * @description Current state of the task's local workspace.
             * @enum {string}
             */
            workspaceState?: "active" | "kept-unpushed" | "kept-dirty" | "cleaned";
            /** @description False when the task failed before obtaining a repository or workspace and cannot run again. */
            canRunAgain?: boolean;
            /**
             * @description True when a stopped task still has its local workspace intact and can be resumed in place
             *     (with preserved workspace files and worker session context when available).
             */
            canResume?: boolean;
            /** @description Where the task came from. */
            origin?: components["schemas"]["TaskOrigin"];
            /**
             * @description For a task several agents work on in turn: each one's part, in order. Absent for any other
             *     task. A `waiting` task in `pending-next` with a part still `pending` waits for the user to
             *     hand it over.
             */
            assignments?: components["schemas"]["TaskAssignmentState"][];
            /** @description Follow-up instructions queued to run after the current turn ends. */
            queued?: components["schemas"]["QueuedInstruction"][];
            /** @description Structured research progress (real plan steps), findings, caveat and read sources. */
            research?: components["schemas"]["TaskResearch"];
            /** @description Aggregated token usage recorded for this task across its turns, when available. */
            usage?: components["schemas"]["TaskUsageSummary"];
            /** @description Universal post-turn closure stage and data-driven dynamic next actions. */
            closure?: components["schemas"]["TaskClosure"];
            /** @description The project the task's repositories came from, when it was started from one. */
            project?: string;
            /**
             * @description For a task on several repositories: each repository, in order. Absent for a task on one
             *     repository (see `repository`) or none.
             */
            repositories?: components["schemas"]["TaskRepository"][];
        };
        /** @description One concrete job the main assistant hands to a worker.One agent's part of a task that several agents work on in turn. */
        TaskAssignment: {
            /** @description A few words naming this part, such as `起草方案`. */
            title: string;
            /** @description What this agent is asked to do. */
            instruction: string;
            /** @description The runtime doing this part. */
            runtime: string;
            model?: string;
            thinking?: string;
            /** @description The user asked to see this part's result before the next agent starts. */
            pauseAfter?: boolean;
            /** @description Runs at the same time as the part before it, in a copy of the workspace of its own. */
            together?: boolean;
            /**
             * @description Runs in an isolated snapshot copy of the workspace even when alone; edits stay aside as a patch/folder.
             * @enum {string}
             */
            isolation?: "shared" | "copy";
            /** @description Optional workspace-relative paths this agent should focus on. */
            focusPaths?: string[];
            /** @description Optional explicit constraints or non-goals for this part. */
            constraints?: string[];
        };
        /** @description An agent's part of a running task, and how far it is. */
        TaskAssignmentState: {
            /**
             * @description `current` is the part being worked on, waiting to be handed over, or where the task ended. With
             *     agents working at the same time, every one that is not finished is `current`.
             * @enum {string}
             */
            state: "pending" | "current" | "done";
        } & components["schemas"]["TaskAssignment"];
        /** @description Universal post-turn closure and dynamic next-action state on a Task. */
        TaskClosure: {
            stage: components["schemas"]["TaskClosureStage"];
            /** @description One-line factual summary of current closure status. */
            headline: string;
            /** @description Short reason badge shown in the card header (e.g. "工作区有未落地改动", "需选定路线"). */
            reasonLabel?: string;
            /** @description Up to 3 human verification items reported by the worker. */
            pendingChecks?: string[];
            /** @description 0-3 data-driven candidate next actions. */
            nextActions: components["schemas"]["DynamicNextAction"][];
            /** @description Present when `stage` is `watching`. */
            watch?: components["schemas"]["TaskWatch"];
            /** @description Deduplicated Needs you review item id while `stage` is `pending-next`. */
            reviewItemId?: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /**
         * @description Orthogonal closure stage of a task (zero domain hardcoding; pairs with the 6-word TaskStatus).
         * @enum {string}
         */
        TaskClosureStage: "pending-next" | "watching" | "settled" | "discarded";
        /** @description The changes a task made in its workspace since its base commit. */
        TaskDiff: {
            /** @description Short file summary (`git diff --stat`), empty when nothing changed. */
            stat: string;
            /** @description Unified diff patch, cut if very large. */
            patch: string;
            /** @description True when the patch was shortened to fit. */
            truncated?: boolean;
        };
        /**
         * @description Ephemeral live streaming update for an active task turn, sent as SSE `event: task.draft` and
         *     never persisted to the event log. When `?draft=delta` is negotiated, `delta` carries the
         *     incremental suffix to append to the previous buffer for `(taskId, itemId)`.
         */
        TaskDraft: {
            taskId: string;
            /**
             * Format: int32
             * @description 1-based turn number this streaming item belongs to.
             */
            turn: number;
            /** @description Stable identifier for this streaming segment or running tool step within the turn. */
            itemId: string;
            kind: components["schemas"]["TaskDraftKind"];
            /** @description Full text so far (empty when `delta` is set); cleared when `done` is true. */
            text: string;
            /** @description Incremental suffix to append when `?draft=delta` is negotiated. */
            delta?: string;
            /** @description True once this streaming item finishes or is replaced by a persisted `TaskStep`. */
            done?: boolean;
        };
        /**
         * @description Ephemeral streaming content kind for an active task turn (`event: task.draft`).
         * @enum {string}
         */
        TaskDraftKind: "text" | "thought" | "tool_output";
        /** @description The answer of one earlier round of a task, in one sentence. */
        TaskEarlierResult: {
            /**
             * Format: int32
             * @description The round it belongs to, counted from 1.
             */
            round: number;
            conclusion: string;
        };
        /** @description One file saved in a task's workspace (especially standalone research/report tasks). */
        TaskFile: {
            path: string;
            /** Format: int64 */
            size: number;
        };
        /** @description Text preview of one file from a task's workspace. */
        TaskFileContent: {
            path: string;
            /** Format: int64 */
            size: number;
            content: string;
            truncated?: boolean;
        };
        TaskInstruction: {
            /** @description In the user's words. Empty or absent: try an ended task again as it was (or send attachments alone). */
            text?: string;
            /**
             * @description While active: `queue` (default) waits for the current turn to end; `interrupt` stops it now.
             * @enum {string}
             */
            mode?: "queue" | "interrupt";
            /**
             * @description When true on an ended task, clear any saved worker session and explicitly start a fresh
             *     session with prior turn summaries and the kept workspace.
             */
            freshSession?: boolean;
            /** @description Uploaded attachment ids (at most 4) to stage into the task workspace for this follow-up turn. */
            attachmentIds?: string[];
            /** @description Optional model override applied from this follow-up turn onward. */
            model?: string;
            /** @description Optional thinking/reasoning level override applied from this follow-up turn onward. */
            thinking?: string;
            /**
             * @description When the task waits for the user to hand it over: start the next agent. `text`, if any, goes to
             *     that agent as the user's own instruction. 409 when the task is not waiting for this.
             */
            handover?: boolean;
            /**
             * @description On a task that is not running: let this runtime carry on instead, in the same workspace, from
             *     this turn onward. 409 when the task is running or the runtime cannot be used.
             */
            runtime?: string;
        };
        TaskNextRequest: {
            /** @enum {string} */
            kind: "action" | "settle" | "discard" | "watch";
            /** @description Required when `kind` is `action`: id of one of `task.closure.nextActions`. */
            actionId?: string;
            /** @description Optional user-edited instruction overriding the action's default instruction. */
            editedInstruction?: string;
            /** @description Required when `kind` is `watch`. */
            watch?: components["schemas"]["TaskNextWatchInput"];
        };
        TaskNextWatchInput: {
            /** @enum {string} */
            kind: "event-source" | "routine-check";
            summary: string;
            detail?: string;
            url?: string;
            routineId?: string;
        };
        /** @description Where a task was started from, for context and jumping back. */
        TaskOrigin: {
            /** @enum {string} */
            kind: "assistant" | "needs-you" | "routine" | "manual";
            label: string;
            url?: string;
        };
        /** @description One raster image produced in a task's workspace during a turn. Served from `/tasks/{id}/image?path=...`. */
        TaskOutputImage: {
            path: string;
            /** @enum {string} */
            mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
            /** Format: int32 */
            bytes: number;
            /** Format: int32 */
            width?: number;
            /** Format: int32 */
            height?: number;
        };
        TaskPrRequest: {
            title?: string;
            body?: string;
            draft?: boolean;
        };
        /** @description Structured fields for a task proposal (`start_task`) shown as a handoff card in chat. */
        TaskProposal: {
            /** @description Approval id backing this proposal (answer via `POST /approvals/{id}/decision`). */
            approvalId: string;
            /** @description Short task title shown at the top of the handoff card. */
            title: string;
            /** @description Worker runtime name, such as `codex`, `pi`, or `agy`. */
            runtime: string;
            /** @description Worker model when specified on the task or configured for the runtime. */
            model?: string;
            /** @description Worker thinking/reasoning level when specified or configured. */
            thinking?: string;
            /** @description Target repository (`owner/name`) for repository tasks; omitted for non-repository tasks. */
            repository?: string;
            /** @description Planned new branch name for repository tasks; omitted for non-repository or detached inspection tasks. */
            branch?: string;
            /** @description The project the repositories come from, for a task on several repositories started from one. */
            project?: string;
            /** @description For a task on several repositories: each one and whether the task may change it. */
            repositories?: components["schemas"]["TaskRepository"][];
            /** @description For a task several agents work on in turn: each one's part, in order. */
            assignments?: components["schemas"]["TaskAssignment"][];
            /** @description Display location: repository slug, local project/directory label, or standalone workspace. */
            where: string;
            /** @description True when edits happen directly inside an in-place host directory with no git branch isolation. */
            inPlaceWrite?: boolean;
            /** @description One-sentence summary of what the worker will do ("要做什么"). */
            summary: string;
            /** @description Full goal handed to the worker if started. */
            goal: string;
            /** @description Optional read-only reference context or recent conversation excerpt preview attached to this task (never folded into approval intent). */
            context?: string;
            /** @description Actions expected to ask the user first ("会先问你"), derived from daemon permission rules. */
            willAsk: string[];
            /** @description Compact labels of context attached to this task ("带入"), such as memory, attachments, referenced tasks, or skills. */
            contextItems?: string[];
            /** @description Live proposal state so the UI renders either the waiting card or the settled result line. */
            state: components["schemas"]["TaskProposalState"];
            /** @description Created task id once started. */
            taskId?: string;
            /** @description User's revision feedback when they chose "改一下". */
            feedback?: string;
            /**
             * Format: date-time
             * @description When the proposal was settled (started, revised, skipped, expired, or void).
             */
            settledAt?: string;
            /** @description Machine-readable reason code explaining why this proposal required confirmation. */
            reasonCode?: components["schemas"]["ApprovalReasonCode"];
            /** @description Optional sanitized supplementary detail (e.g. approval model explanation); never contains internal paths or secrets. */
            reason?: string;
            /** @description Approval mode in effect when this proposal was evaluated. */
            approvalMode?: components["schemas"]["ApprovalMode"];
        };
        /**
         * @description Final or current audit outcome of a task proposal.
         * @enum {string}
         */
        TaskProposalOutcome: "waiting" | "auto_started" | "approved" | "revised" | "skipped" | "expired" | "void";
        /**
         * @description Lifecycle of a structured task proposal in the conversation.
         * @enum {string}
         */
        TaskProposalState: "waiting" | "started" | "revised" | "skipped" | "expired" | "void";
        /** @description One repository of a task on several repositories (never a daemon path or a remote address). */
        TaskRepository: {
            /** @description `owner/name` for a repository from a plugin, or the alias of a local repository. */
            name: string;
            source: components["schemas"]["RepositorySource"];
            /**
             * @description Whether the task may change this repository or only read it.
             * @enum {string}
             */
            access: "write" | "readonly";
            /** @description The repository's folder inside the task's folder, as changed-file paths start with it. */
            folder?: string;
            /** @description The branch the task works on in this repository (writable repositories only). */
            branch?: string;
            /**
             * @description Delivery status of this repository's commits.
             * @enum {string}
             */
            pushState?: "none" | "pending" | "pushed" | "unpushed";
            /**
             * Format: int32
             * @description Commits on the branch not yet on the remote, when known.
             */
            unpushedCommits?: number;
        };
        /** @description One repository kept on a task proposal card, and whether this task may change it. */
        TaskRepositoryChoice: {
            name: string;
            /** @enum {string} */
            access: "write" | "readonly";
        };
        /** @description Structured research progress, findings, caveat and sources for a task. */
        TaskResearch: {
            plan?: components["schemas"]["TaskResearchPlanStep"][];
            findings?: string[];
            caveat?: string;
            sources?: components["schemas"]["TaskResearchSource"][];
            /** Format: date-time */
            updatedAt: string;
        };
        /**
         * @description Status of one planned step in a task's research/execution progress.
         * @enum {string}
         */
        TaskResearchPlanStatus: "done" | "current" | "planned";
        /** @description One step in a task's real execution plan (native runtime plan event or `.quokka/research.json`). */
        TaskResearchPlanStep: {
            text: string;
            detail?: string;
            status: components["schemas"]["TaskResearchPlanStatus"];
        };
        /** @description One source (URL domain+path or file path) observed or reported during a task. */
        TaskResearchSource: {
            /** @description Plain-text reference (URL domain + path without query/fragment, or file path). */
            ref: string;
            /** @description Validated `http://` or `https://` URL for clickable external verification when available. */
            url?: string;
            kind: components["schemas"]["TaskResearchSourceKind"];
            note?: string;
            status?: components["schemas"]["TaskResearchSourceStatus"];
        };
        /**
         * @description Kind of a source read during a task.
         * @enum {string}
         */
        TaskResearchSourceKind: "doc" | "readme" | "web" | "file";
        /**
         * @description Reading progress of a source read during a task.
         * @enum {string}
         */
        TaskResearchSourceStatus: "done" | "partial";
        /** @description Structured concise result summary written when a task turn ends, for compact cards. */
        TaskResultSummary: {
            /** @description One-sentence outcome conclusion (never truncated full prose), e.g. "修了 X，测试通过". */
            conclusion?: string;
            /**
             * Format: int32
             * @description Number of workspace output files produced (for standalone tasks), when known.
             */
            outputFilesCount?: number;
            /**
             * Format: int32
             * @description Number of repository files changed in git diff (for repository tasks), when known.
             */
            changedFilesCount?: number;
            /** @description Bounded list (up to 5) of output or changed file paths. */
            outputs?: string[];
            /** @description What the latest earlier rounds answered (up to 2, oldest first), so a follow-up's answer never hides them. */
            earlier?: components["schemas"]["TaskEarlierResult"][];
        };
        /** @enum {string} */
        TaskStatus: "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
        /** @description One entry in a task's chronological record: a tool call, thinking block, narration text, or message. */
        TaskStep: {
            /** Format: int64 */
            id: number;
            taskId: string;
            /** Format: date-time */
            at: string;
            /** @enum {string} */
            kind: "tool" | "message" | "thought" | "text";
            /** @description Optional semantic tool category when `kind` is `"tool"`. */
            category?: components["schemas"]["TaskStepCategory"];
            title: string;
            status: components["schemas"]["TaskStepStatus"];
            /** @description The command, the change or the text; long tool output is cut while prose segments keep full text. */
            detail?: string;
            /**
             * Format: int32
             * @description Which turn (1-based) this step belongs to.
             */
            turn?: number;
            /** @description True when the step named a path outside the task's workspace, which a runtime's own sandbox may allow without asking. */
            outsideWorkspace?: boolean;
        };
        /**
         * @description Semantic category for a worker tool step, enabling low-noise grouping in session timelines.
         * @enum {string}
         */
        TaskStepCategory: "read" | "search" | "edit" | "command" | "web" | "mcp";
        /** @enum {string} */
        TaskStepStatus: "running" | "done" | "failed";
        TaskStepUpdated: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "task.step";
            step: components["schemas"]["TaskStep"];
        };
        /** @description One user-worker turn in a task's multi-turn iteration thread. */
        TaskTurn: {
            /** Format: int32 */
            num: number;
            /** Format: date-time */
            at: string;
            /** Format: date-time */
            finishedAt?: string;
            prompt: string;
            reply?: string;
            /** @description Images or files attached by the user when starting or following up on this turn. */
            attachments?: components["schemas"]["ChatAttachment"][];
            /** @description Newly produced raster images created in the task workspace during this turn (deduplicated against Markdown). */
            outputImages?: components["schemas"]["TaskOutputImage"][];
            interruptedPrev?: boolean;
            /**
             * @description True when this follow-up turn (`num > 1`) started a fresh worker session instead of resuming
             *     the prior session.
             */
            sessionFresh?: boolean;
            /** @description True when this turn was stopped by the user before finishing. */
            stopped?: boolean;
            /** @description True when this turn was started by the system "resume" action rather than a user message. */
            resumed?: boolean;
            /** @description The runtime that ran this turn. */
            runtime?: string;
            /**
             * Format: int32
             * @description Which of the task's `assignments` this turn belongs to (0-based), for a task with several.
             */
            assignment?: number;
            /** @description Token usage recorded for this turn, when available. */
            usage?: components["schemas"]["TaskUsageSummary"];
        };
        TaskUpdated: {
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            type: "task.updated";
            task: components["schemas"]["Task"];
        };
        /** @description Aggregated token usage attached to a task or a single task turn. */
        TaskUsageSummary: {
            /** @description False when the worker runtime did not report any token usage for this task or turn. */
            reported: boolean;
            /** Format: int64 */
            input: number;
            /** Format: int64 */
            output: number;
            /** Format: int64 */
            cacheRead: number;
            /** Format: int64 */
            cacheWrite: number;
            /** Format: int64 */
            total: number;
            /** Format: int32 */
            calls: number;
            /**
             * Format: int32
             * @description Number of turns in this task whose runtime did not report token usage, when > 0.
             */
            unreportedTurns?: number;
        };
        /** @description Generic external wait condition attached while a task is in `watching`. */
        TaskWatch: {
            /** @enum {string} */
            kind: "event-source" | "routine-check";
            /** @description Plain-language summary of what is being waited on. */
            summary: string;
            /** @description Latest status detail (e.g. "CI 已通过" or "明晚 18:00 未回提醒"). */
            detail?: string;
            /** @description External object URL when applicable. */
            url?: string;
            /** @description Backing routine id when `kind` is `routine-check`. */
            routineId?: string;
            /** Format: date-time */
            updatedAt: string;
        };
        /**
         * @description How hard a model thinks before it answers. Each model supports only some of these.
         * @enum {string}
         */
        ThinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
        /** @description Normalized token counts (non-cached input + cacheRead + cacheWrite + output = total). */
        TokenUsage: {
            /** Format: int64 */
            input: number;
            /** Format: int64 */
            output: number;
            /** Format: int64 */
            cacheRead: number;
            /** Format: int64 */
            cacheWrite: number;
            /** Format: int64 */
            total: number;
            /** Format: int32 */
            calls: number;
        };
        /** @description Update a local directory mount's alias and/or access mode in Settings. */
        UpdateLocalMount: {
            alias?: string;
            mode?: components["schemas"]["LocalMountMode"];
        };
        /** @description One time bucket in the usage trend series. */
        UsageBucket: {
            /** @description Stable bucket identifier (e.g. "08", "2026-12-04", "2026-12"). */
            key: string;
            /** Format: date-time */
            startAt: string;
            usage: components["schemas"]["TokenUsage"];
        };
        /**
         * @description Granularity of time-series buckets in a token usage summary.
         * @enum {string}
         */
        UsageGranularity: "4h" | "day" | "week" | "month";
        /** @description Aggregated usage grouped by runtime, provider, and model. */
        UsageModelItem: {
            runtime: string;
            provider?: string;
            model?: string;
            reported: boolean;
            usage: components["schemas"]["TokenUsage"];
            /** Format: int32 */
            unreportedCount: number;
            /** Format: int32 */
            taskCount?: number;
        };
        /**
         * @description Time range for aggregated token usage queries.
         * @enum {string}
         */
        UsageRange: "today" | "7d" | "30d" | "all";
        /**
         * @description Attribution source for one recorded token usage entry.
         * @enum {string}
         */
        UsageSource: "assistant" | "task" | "routine-check" | "approval-judge" | "epoch-summary" | "dreaming" | "warm-precompute";
        /**
         * @description Top-level attribution bucket shown on the Usage screen.
         * @enum {string}
         */
        UsageSourceGroup: "task" | "assistant" | "background";
        /** @description One top-level attribution group (`task`, `assistant`, or `background`). */
        UsageSourceItem: {
            group: components["schemas"]["UsageSourceGroup"];
            usage: components["schemas"]["TokenUsage"];
            /** Format: int32 */
            taskCount?: number;
            children?: components["schemas"]["UsageSubSourceItem"][];
        };
        /** @description One fine-grained background usage source inside the `background` group. */
        UsageSubSourceItem: {
            source: components["schemas"]["UsageSource"];
            usage: components["schemas"]["TokenUsage"];
        };
        /** @description Aggregated local token usage summary returned by `GET /usage`. */
        UsageSummary: {
            range: components["schemas"]["UsageRange"];
            granularity: components["schemas"]["UsageGranularity"];
            totals: components["schemas"]["TokenUsage"];
            /** Format: int32 */
            unreportedCount: number;
            series: components["schemas"]["UsageBucket"][];
            bySource: components["schemas"]["UsageSourceItem"][];
            byModel: components["schemas"]["UsageModelItem"][];
            topTasks: components["schemas"]["UsageTaskItem"][];
        };
        /** @description One top-consuming task within the selected usage range. */
        UsageTaskItem: {
            taskId: string;
            title: string;
            runtime: string;
            model?: string;
            /** Format: int32 */
            turnCount: number;
            /** Format: date-time */
            updatedAt: string;
            usage: components["schemas"]["TokenUsage"];
        };
        /** @description One TTL-bounded read-only reference capsule precomputed while the user was idle. */
        WarmContextItem: {
            id: string;
            topicKey: string;
            predictedNeed: string;
            evidenceSummary: string;
            sources: string[];
            /** Format: int32 */
            hitCount: number;
            /** Format: date-time */
            createdAt: string;
            /** Format: date-time */
            expiresAt: string;
        };
        /** @description One native approval mode offered by an external worker runtime. */
        WorkerApprovalModeChoice: {
            id: string;
            label: string;
            description: string;
        };
        WorkerChange: {
            runtime: string;
        };
        /** @description A worker runtime tasks can use, such as agy, pi, codex, or claude. */
        WorkerChoice: {
            name: string;
            /** @description Why it cannot run now, such as not installed or not configured; unset when it can. */
            unavailable?: string;
            /** @description Installed CLI version when detected (such as `1.6.1`). */
            version?: string;
            /** @description Configured default model override for this runtime; unset follows the CLI's own default. */
            model?: string;
            /** @description Configured default thinking/reasoning override for this runtime; unset follows the CLI's own default. */
            thinking?: string;
            /** @description Configured native approval mode id for this runtime; unset uses `defaultApprovalMode`. */
            approvalMode?: string;
            /** @description Default native approval mode id used when `approvalMode` is unset. */
            defaultApprovalMode?: string;
            /** @description Available native approval modes; omitted or empty when this runtime has no built-in approval mechanism. */
            approvalModes?: components["schemas"]["WorkerApprovalModeChoice"][];
            /** @description Whether this runtime supports choosing a model or thinking level in Settings. */
            configurable?: boolean;
            /** @description Whether this runtime supports updating its CLI from Settings. */
            updatable?: boolean;
            /** @description True while this runtime's CLI update is currently running on the daemon. */
            updating?: boolean;
            /**
             * Format: date-time
             * @description When the current CLI update started, while `updating` is true.
             */
            updatingSince?: string;
        };
        /** @description Update one worker runtime's default model, thinking, and native approval mode. Pass null to reset a field. */
        WorkerConfigChange: {
            model?: string | null;
            thinking?: string | null;
            approvalMode?: string | null;
        };
        /** @description Dynamic catalog of models and thinking levels probed from one external worker runtime. */
        WorkerModelCatalog: {
            runtime: string;
            supported: boolean;
            /** @description The external CLI's own configured default model, when known. */
            currentModel?: string;
            /** @description The external CLI's own configured default thinking/reasoning level, when known. */
            currentThinking?: string;
            models: components["schemas"]["WorkerModelChoice"][];
            /** @description Non-fatal probe error (such as not signed in to the external CLI). */
            error?: string;
        };
        /** @description One model reported by an external worker runtime, with the thinking levels it supports. */
        WorkerModelChoice: {
            id: string;
            name: string;
            /** @description Provider id when the runtime groups models by provider (such as pi). */
            provider?: string;
            /** @description Supported thinking/reasoning levels for this model; empty when fixed or unsupported. */
            thinking: string[];
            /** @description Runtime's default thinking/reasoning level for this model, when known. */
            defaultThinking?: string;
            /** @description True when this model is the external CLI's current default. */
            isDefault?: boolean;
            /** @description Whether this model accepts image input, when known. */
            vision?: boolean;
        };
        WorkerSetup: {
            /** @description The worker a task uses when it names none. */
            runtime: string;
            runtimes: components["schemas"]["WorkerChoice"][];
            /** @description Additional external agent CLIs scanned on this machine (claude, opencode, gemini). */
            detected?: components["schemas"]["DetectedAgent"][];
        };
        /** @description Result of running an external worker CLI's official update command. */
        WorkerUpdateResult: {
            runtime: string;
            /** @description Installed CLI version before running update, when known. */
            previousVersion?: string;
            /** @description Installed CLI version after running update, when known. */
            version?: string;
            /** @description True when the installed version changed after updating. */
            updated: boolean;
            /** @description Short human-readable summary of the update result. */
            message: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    Approvals_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Approval"][];
                };
            };
        };
    };
    Approvals_read: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Approval"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Approvals_decide: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ApprovalDecision"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Approval"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Assistant_read: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AssistantState"];
                };
            };
        };
    };
    Assistant_uploadAttachment: {
        parameters: {
            query?: never;
            header?: {
                "x-filename"?: string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "*/*": string;
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ChatAttachment"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Assistant_readAttachment: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "*/*": string;
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Assistant_send: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewChatMessage"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ChatMessage"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Assistant_stop: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AssistantState"];
                };
            };
        };
    };
    AuditTrail_list: {
        parameters: {
            query?: {
                before?: number;
                limit?: number;
                filter?: components["schemas"]["AuditFilter"];
                q?: string;
                /** @description `"today"` limits entries to the current local calendar day; `"all"` (default) has no time cutoff. */
                range?: "all" | "today";
                /** @description Optional lower bound timestamp (inclusive); overrides `range=today` when provided. */
                since?: string;
                /** @description Optional filter for a single task id. */
                taskId?: string;
                /** @description `"task"` populates `groups` grouped by task/source in addition to `entries`. */
                groupBy?: "none" | "task";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditPage"];
                };
            };
        };
    };
    AuditTrail_askNextTime: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditAskNextTimeResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    AuditTrail_undo: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditUndoResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    DevicesApi_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
        };
    };
    DevicesApi_setConnection: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                name: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ConnectionChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    DevicesApi_openPairing: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": components["schemas"]["OpenPairingRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpenedPairing"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    DevicesApi_closePairing: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
        };
    };
    DevicesApi_allow: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    DevicesApi_deny: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    DevicesApi_remove: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DevicesSetup"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Events_list: {
        parameters: {
            query?: {
                after?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Event"][];
                };
            };
        };
    };
    Health_read: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        instance: string;
                    };
                };
            };
        };
    };
    MemoryApi_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MemoryView"];
                };
            };
        };
    };
    MemoryApi_create: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MemoryCreate"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MemoryNode"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    MemoryApi_dream: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DreamRun"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    MemoryApi_setDreamConfig: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MemoryDreamConfig"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MemoryView"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    MemoryApi_remove: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    MemoryApi_update: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MemoryChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MemoryNode"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    NeedsYou_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    "Event-Seq": number;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["NeedsYouItem"][];
                };
            };
        };
    };
    NeedsYou_batch: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NeedsYouBatchRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["NeedsYouBatchResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    NeedsYou_act: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    NeedsYou_dismiss: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    NeedsYou_done: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    PairApi_redeem: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PairRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PairClaim"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    PairApi_claim: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PairClaim"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PairResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_listEvolutionRuns: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactiveEvolutionRunView"][];
                };
            };
        };
    };
    ProactivityApi_runEvolution: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactiveEvolutionRunView"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_listLoops: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpenLoopView"][];
                };
            };
        };
    };
    ProactivityApi_archiveLoop: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_updateLoop: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["OpenLoopPatch"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpenLoopView"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_confirmLoop: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpenLoopView"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_listOutbox: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactiveOutboxItem"][];
                };
            };
        };
    };
    ProactivityApi_dismissOutbox: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_getSpec: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactiveSpecOverview"];
                };
            };
        };
    };
    ProactivityApi_rollbackSpec: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": components["schemas"]["ProactiveSpecRollbackRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactiveSpecVersionView"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    ProactivityApi_stats: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ProactivityStats"];
                };
            };
        };
    };
    ProactivityApi_listWarmContext: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WarmContextItem"][];
                };
            };
        };
    };
    ProactivityApi_removeWarmContext: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Routine"][];
                };
            };
        };
    };
    Routines_remove: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_update: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoutineChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Routine"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_run: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Routine"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_runs: {
        parameters: {
            query?: {
                before?: string;
                limit?: number;
            };
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoutineRunPage"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_readRun: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
                runId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoutineRun"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Routines_markRunRead: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
                runId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoutineRun"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_read: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
        };
    };
    SettingsApi_setApprovalMode: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ApprovalModeChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_revokeAskRule: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setAssistant: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AssistantChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setFastModel: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FastModelChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_forgetModel: {
        parameters: {
            query: {
                provider: string;
                model: string;
                /** @description Absent for an API key. */
                auth?: "key" | "subscription" | "gateway";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_replySignIn: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SignInReply"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_startSignIn: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SignInStart"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_cancelSignIn: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setCleanup: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CleanupChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_browseDirectory: {
        parameters: {
            query?: {
                path?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DirectoryBrowseResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_revokeGrant: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: number;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_models: {
        parameters: {
            query: {
                provider: string;
                auth?: "key" | "subscription" | "gateway";
                baseUrl?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelChoice"][];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_probeModels: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ModelProbeRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelChoice"][];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_addMount: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewLocalMount"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_updateMount: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                alias: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["UpdateLocalMount"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_removeMount: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                alias: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_addCustomMcpPlugin: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewCustomMcpPlugin"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setPlugin: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PluginChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_removePlugin: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_openPluginBinding: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_removePluginBinding: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setPluginConfig: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PluginConfigChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_startPluginSetup: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_cancelPluginSetup: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_addProject: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProjectChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setProject: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProjectChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_removeProject: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setWorker: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WorkerChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_setWorkerConfig: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                runtime: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WorkerConfigChange"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Settings"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_workerModels: {
        parameters: {
            query?: {
                refresh?: boolean;
            };
            header?: never;
            path: {
                runtime: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WorkerModelCatalog"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SettingsApi_updateWorker: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                runtime: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WorkerUpdateResult"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SkillsApi_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SkillSummary"][];
                };
            };
        };
    };
    SkillsApi_install: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewSkill"];
            };
        };
        responses: {
            /** @description The request has succeeded and a new resource has been created as a result. */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SkillDetail"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SkillsApi_get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SkillDetail"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SkillsApi_remove: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description There is no content to send for this request, but the headers may be useful. */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    SkillsApi_setEnabled: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SkillToggle"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SkillSummary"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_list: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"][];
                };
            };
        };
    };
    Tasks_create: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewTask"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_read: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_downloadArchive: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "*/*": string;
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_clean: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_diff: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskDiff"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_downloadFile: {
        parameters: {
            query: {
                path: string;
            };
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "*/*": string;
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_file: {
        parameters: {
            query: {
                path: string;
            };
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskFileContent"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_files: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskFile"][];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_image: {
        parameters: {
            query: {
                path: string;
            };
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "*/*": string;
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_instruct: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TaskInstruction"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_advanceNext: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TaskNextRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_createPr: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: {
            content: {
                "application/json": components["schemas"]["TaskPrRequest"];
            };
        };
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_push: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_cancelQueued: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
                queueId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_promoteQueued: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
                queueId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_resume: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_steps: {
        parameters: {
            query?: {
                limit?: number;
                prose?: boolean;
            };
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskStep"][];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_stop: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Task"];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    Tasks_turns: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TaskTurn"][];
                };
            };
            /** @description The server could not understand the request due to invalid syntax. */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Access is unauthorized. */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The server cannot find the requested resource. */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description The request conflicts with the current state of the server. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
            /** @description Client error */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Problem"];
                };
            };
        };
    };
    UsageApi_summary: {
        parameters: {
            query?: {
                range?: components["schemas"]["UsageRange"];
                tzOffsetMinutes?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The request has succeeded. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UsageSummary"];
                };
            };
        };
    };
}
