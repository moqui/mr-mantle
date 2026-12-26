// Long work that a person asks for and that runs on in the background as them (BackgroundRunServices): kinds has each, by the
// service that does it. That service stays what others call when they need its answer in the same call. How a run is taken, kept,
// ended and found lost is RequestedRuns.js, as a period's close.
// hemp: mr-mantle:process/RunLongWork
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const {find, one, ms, denied, uncheckedCall} = lib
const RUN = "mantle.record.BackgroundRun"
const SHOWN_MILLIS = 60 * 60000
const expand = (template, values) => ec.resource.expand(template, "", values)
const script = path => ec.resource.script("component://mr-mantle/service/mantle/" + path)
const rowsKept = "What it had done was kept: start it again for the rest."

// Who of an import's or a merge's people were asked to confirm by the list's message, and why the others who wait were not.
const asked = out => [
    out.askedCount
        ? expand("${count} are asked to confirm by email; the messages go out over the next minutes", {count: out.askedCount})
        : null,
    out.notAskedCount
        ? expand("${count} wait and were not asked. ${why}", {count: out.notAskedCount, why: out.notAskedText})
        : null
]
// service; entity and field: the record it is for, by the parameter that names it (one run at a time for each); title: what its
// notification calls it; check: refuses at once what the service would refuse at once, and changes nothing; told: what it did,
// {message, problems}; lost: what a run whose server stopped left behind; release: what lets such a run be started again.
const kinds = {
    ChannelImport: {
        service: "mantle.product.StoreChannelServices.commit#ChannelImport",
        entity: "moqui.service.message.SystemMessage",
        field: "systemMessageId",
        title: "Channel import",
        check: p => script("product/StoreChannels.js").execute("checkChannelImport", p),
        told: out => ({message: out.message, problems: Number(out.counts?.failed || 0) > 0}),
        lost: "An order it had received is not received twice: commit the import again.",
        release: run => script("product/StoreChannels.js").execute("releaseChannelImport", {systemMessageId: run.recordKey})
    },
    AudienceImport: {
        service: "mantle.marketing.AudienceServices.apply#AudienceImport",
        entity: "mantle.marketing.contact.AudienceImport",
        field: "audienceImportId",
        title: "Audience import",
        check: p => script("marketing/MarketingAudienceTransfers.js").execute("checkAudienceImport", p),
        told: out => ({
            message: [
                expand(
                    "${pending} pending, ${accepted} accepted, ${existing} already on the list, ${refused} refused, ${invalid} invalid, ${skipped} skipped",
                    {
                        pending: out.pendingCount,
                        accepted: out.acceptedCount,
                        existing: out.existingCount,
                        refused: out.refusedCount,
                        invalid: out.invalidCount,
                        skipped: out.skippedCount
                    }
                ),
                ...asked(out),
                out.failedCount ? expand("${failed} failed: retry them", {failed: out.failedCount}) : null
            ],
            problems: out.failedCount > 0
        }),
        lost: rowsKept
    },
    ListMerge: {
        service: "mantle.marketing.AudienceServices.merge#Lists",
        entity: "mantle.marketing.contact.ContactList",
        field: "contactListId",
        title: "List merge",
        check: p => script("marketing/MarketingListMerge.js").execute("checkListMerge", p),
        told: out => ({
            message: [
                expand(
                    "Merged: ${accepted} accepted, ${pending} pending confirmation, ${existing} already on the list, ${refused} refused, ${skipped} not carried",
                    {
                        accepted: out.acceptedCount,
                        pending: out.pendingCount,
                        existing: out.existingCount,
                        refused: out.refusedCount,
                        skipped: out.skippedCount
                    }
                ),
                ...asked(out),
                out.archivedCount ? expand("${count} lists archived", {count: out.archivedCount}) : null,
                out.archiveRefusals?.length
                    ? expand("Not archived: ${lists}", {
                          lists: Array.from(out.archiveRefusals, row => row.contactListId + " " + row.reasonCode).join(", ")
                      })
                    : null
            ],
            problems: out.archiveRefusals?.length > 0
        }),
        lost: "What it had done was kept: preview the merge again for the rest."
    },
    EventCancellation: {
        service: "mantle.work.EventRegistrationServices.cancel#EventRegistrations",
        entity: "mantle.work.registration.RegistrationEvent",
        field: "workEffortId",
        title: "Registrations of a cancelled event",
        check: p => script("work/EventRegistrationsCalledOff.js").execute("checkCancel", p),
        told: out => ({
            message: [
                expand("${cancelled} registrations cancelled", {cancelled: out.cancelledCount}),
                out.refundCount ? expand("${refunds} refunds handed to Accounting", {refunds: out.refundCount}) : null,
                out.refundFailedCount
                    ? expand("${count} refunds failed: their registrations are cancelled, and Accounting finishes the refunds", {
                          count: out.refundFailedCount
                      })
                    : null,
                out.attendedCount
                    ? expand("${count} checked in to a date that had begun: their registrations are left as they are", {
                          count: out.attendedCount
                      })
                    : null,
                out.restored
                    ? expand("The event was restored meanwhile: ${left} registrations are left as they are", {
                          left: out.leftCount
                      })
                    : null,
                ...Array.from(out.failures || [])
                    .slice(0, 20)
                    .map(failure =>
                        expand("Not cancelled: ${name} (${registration}): ${message}", {
                            name: failure.name,
                            registration: failure.registrationId,
                            message: failure.message
                        })
                    ),
                out.failedCount > 20 ? expand("and ${count} more not cancelled", {count: out.failedCount - 20}) : null
            ],
            problems: out.failedCount > 0 || out.refundFailedCount > 0 || !!out.restored
        }),
        lost: rowsKept
    },
    ReviewCycle: {
        service: "mantle.humanres.ReviewServices.start#Cycle",
        entity: "mantle.humanres.ability.ReviewCycle",
        field: "reviewCycleId",
        title: "Review cycle",
        check: p => script("humanres/Reviews.js").execute("checkCycleStart", p),
        told: out => ({
            message: [
                expand("${count} reviews started", {count: out.startedCount}),
                ...Array.from(out.failures || [], failure => failure.personName + ": " + failure.message)
            ],
            problems: out.failedCount > 0
        }),
        lost: rowsKept
    },
    PayrollExchange: {
        service: "mantle.humanres.PayrollExchangeServices.execute#Batch",
        entity: "mantle.humanres.payroll.PayrollExchangeBatch",
        field: "payrollExchangeBatchId",
        title: "Payroll exchange",
        check: p => script("humanres/PayrollExchange.js").execute("checkBatch", p),
        told: out => ({
            message: expand("${done} done, ${skipped} recorded already or repeated, ${errors} not done", {
                done: out.appliedCount,
                skipped: out.skippedCount,
                errors: out.errorCount
            }),
            problems: out.errorCount > 0
        }),
        lost: "What it had done was kept: reconcile the exchange again for the rest."
    },
    // one at a time for an organization, whose row the repair locks
    CostRepair: {
        service: "mantle.ledger.AssetBookServices.repair#ProductAcquireCost",
        entity: "mantle.party.Party",
        field: "organizationPartyId",
        key: "partyId",
        title: "Cost repair",
        check: p => script("ledger/AssetCosts.js").execute("checkRepair", p),
        told: out => ({
            message: expand("Repaired the cost of ${count} assets and reposted their history", {count: out.repairedCount})
        }),
        lost: "Nothing of it was kept: repair the cost again."
    },
    ShipmentLoads: {
        service: "mantle.work.ShipmentWorkServices.create#ShipmentLoadsForOrders",
        entity: "mantle.facility.Facility",
        field: "facilityId",
        title: "Picklists",
        check: p => script("work/ShipmentLoads.js").checkWave(p),
        told: out => ({
            message: Array.from(out.groupResults || [], group =>
                group.ok
                    ? [
                          expand("Group ${group}: picklist ${load} with ${count} orders", {
                              group: group.groupKey,
                              load: group.workEffortId,
                              count: group.added.length
                          }),
                          group.excluded.length
                              ? expand("left out ${orders}", {
                                    orders: Array.from(group.excluded, row => row.orderId + " (" + row.reasonCode + ")").join(
                                        ", "
                                    )
                                })
                              : null
                      ]
                          .filter(Boolean)
                          .join("; ")
                    : expand("Group ${group} failed: ${message}", {group: group.groupKey, message: group.message})
            ),
            problems: Array.from(out.groupResults || []).some(group => !group.ok)
        }),
        lost: "A picklist it had made was kept: preview the rest again."
    }
}
function kindOf(runKind) {
    const kind = Object.hasOwn(kinds, runKind) ? kinds[runKind] : null
    if (!kind) throw new Error("Unknown kind of background run " + runKind)
    return kind
}
// What every end leaves in the row: when it was, and not what the run was asked to do.
function ended() {
    return {requestJson: null, endedDate: ec.user.nowTimestamp}
}
const RUNS = ec.resource.script("component://mr-mantle/service/mantle/record/RequestedRuns.js").of({
    entity: RUN,
    id: "backgroundRunId",
    userField: "userId",
    askedField: "requestedDate",
    requested: "BgrRequested",
    failed: "BgrFailed",
    label: "background work",
    unavailable: () => denied("RUN_UNAVAILABLE", "This run is not available"),
    lostText: run => "The server stopped before it ended. " + kindOf(run.runKind).lost,
    release: run => kindOf(run.runKind).release?.(run),
    ended,
    tell
})
// The user's own run, whatever grants they have: its rows are read and written by its services alone, never by the user's rights.
function own(work) {
    const was = ec.artifactExecution.disableAuthz()
    try {
        return work()
    } finally {
        if (!was) ec.artifactExecution.enableAuthz()
    }
}
const ofRecord = (runKind, recordKey) =>
    Array.from(find(RUN, {runKind, recordKey}).orderBy("-requestedDate,-backgroundRunId").list())

function start(p) {
    const kind = kindOf(p.runKind)
    const parameters = Object.assign({}, p.parameters)
    const recordKey = String(parameters[kind.field] || "")
    if (!recordKey) denied("RECORD_REQUIRED", "Choose a record")
    // some of its reads lock what they check, until it ends
    ec.transaction.runRequireNew(null, "Error checking background work", () => {
        kind.check(parameters)
    })
    const requestJson = JSON.stringify(parameters)
    const started = own(() => {
        // one whose server is gone ends first, and its user is told
        for (const run of ofRecord(p.runKind, recordKey))
            if (run.statusId === "BgrRequested" && !RUNS.isRunning(run)) RUNS.endLost(run.backgroundRunId)
        return ec.transaction.runRequireNew(null, "Error starting background work", () => {
            // two starts at once: the second waits here and finds the first
            find(kind.entity, {[kind.key || kind.field]: recordKey})
                .forNoKeyUpdate(true)
                .one()
            for (const run of ofRecord(p.runKind, recordKey)) {
                if (run.statusId !== "BgrRequested") {
                    uncheckedCall("delete#" + RUN, {backgroundRunId: run.backgroundRunId})
                    continue
                }
                if (run.userId === ec.user.userId && run.requestJson === requestJson)
                    return {backgroundRunId: run.backgroundRunId, alreadyApplied: true}
                denied("RUN_UNDER_WAY", "This is under way already; wait until it has ended")
            }
            const {backgroundRunId} = uncheckedCall("create#" + RUN, {
                runKind: p.runKind,
                recordKey,
                statusId: "BgrRequested",
                userId: ec.user.userId,
                requestedDate: ec.user.nowTimestamp,
                serverInstanceId: ec.factory.getInstanceId(),
                requestJson
            })
            return {backgroundRunId, alreadyApplied: false}
        })
    })
    if (!started.alreadyApplied)
        ec.service
            .async()
            .name("mantle.record.BackgroundRunServices.run#Requested")
            .parameters({backgroundRunId: started.backgroundRunId})
            .call()
    return started
}
function runRequested(p) {
    const run = own(() => RUNS.take(p.backgroundRunId))
    const kind = kindOf(run.runKind)
    // as the user, by their own grants and filters
    const {out, failure} = RUNS.attempt(() => ec.service.sync().name(kind.service).parameters(JSON.parse(run.requestJson)).call())
    return own(() => {
        const id = run.backgroundRunId
        if (failure) {
            const kept = RUNS.fail(id, failure, ended())
            if (kept) tell(run, false)
            return {done: false}
        }
        const {message, problems} = kind.told(out)
        const resultMessage = [message].flat().filter(Boolean).join("\n")
        const kept = RUNS.end(id, {statusId: "BgrDone", hasProblems: problems ? "Y" : "N", resultMessage, ...ended()})
        if (kept) tell(run, true, problems)
        return {done: true}
    })
}
// Tells who asked how it ended, by name only: what it did, or why not, is on the record's page.
function tell(run, done, problems = false) {
    ec.makeNotificationMessage()
        .topic("BackgroundRun")
        .userId(run.userId)
        .type(!done ? "danger" : problems ? "warning" : "success")
        .message({
            progressKey: run.backgroundRunId,
            finished: true,
            failed: !done,
            problems: !!problems,
            title: ec.l10n.localize(kindOf(run.runKind).title),
            runKind: run.runKind,
            recordKey: run.recordKey
        })
        .record(RUN, run.backgroundRunId)
        .send()
}
function latest(p) {
    kindOf(p.runKind)
    const keys = p.recordKey ? [String(p.recordKey)] : p.recordKeyList ? Array.from(p.recordKeyList, String) : null
    if (keys && !keys.length) return {backgroundRun: null}
    return own(() => {
        const query = find(RUN, {runKind: p.runKind})
        if (keys) query.condition("recordKey", "in", keys)
        else query.condition("userId", ec.user.userId)
        const found = Array.from(query.orderBy("-requestedDate,-backgroundRunId").list())
        for (const run of found) {
            const isMine = run.userId === ec.user.userId
            const running = RUNS.isRunning(run)
            const user = one("moqui.security.UserAccount", {userId: run.userId})
            const shown = {
                backgroundRunId: run.backgroundRunId,
                recordKey: run.recordKey,
                running,
                isMine,
                userName: user?.userFullName || user?.username || run.userId
            }
            if (running) return {backgroundRun: shown}
            if (!isMine || ms(run.endedDate || run.lastUpdatedStamp) < Date.now() - SHOWN_MILLIS) continue
            // one whose server is gone, not yet ended as lost, has no message yet
            return {
                backgroundRun: {
                    ...shown,
                    failed: run.statusId !== "BgrDone",
                    failureMessage: run.failureMessage || null,
                    hasProblems: run.hasProblems === "Y",
                    resultMessage: run.resultMessage || null
                }
            }
        }
        return {backgroundRun: null}
    })
}
function state(p) {
    return own(() => {
        const run = one(RUN, {backgroundRunId: p.backgroundRunId})
        if (run?.userId !== ec.user.userId) denied("RUN_UNAVAILABLE", "This run is not available")
        const finished = !RUNS.isRunning(run)
        return {finished, failed: finished && run.statusId !== "BgrDone"}
    })
}

const operations = {start, runRequested, latest, state, endLostRuns: () => own(RUNS.endAllLost)}
;({
    execute: (op, parameters) => {
        if (!operations[op]) throw new Error("Unknown background run operation " + op)
        return operations[op](parameters)
    },
    kinds
})
