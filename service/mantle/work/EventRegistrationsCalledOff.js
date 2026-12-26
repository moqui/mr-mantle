// The registrations of a cancelled event (mantle.work.EventRegistrationServices find#CalledOffRegistrations and
// cancel#EventRegistrations). CC0 1.0 Universal plus Grant of Patent License.
//
// - Cancelling an event in the calendar changes no registration and starts no refund: whoever edits a calendar may do it. What is left
//   is shown to the events managers of its organization (MARKETING_EVENT_MANAGE), on the event's registrations, Marketing's home and
//   Today, and one of them cancels the registrations.
// - An offer is one occurrence's, so of a recurring event only the cancelled dates count (EventRegistrations.js calledOff). A date
//   after the end of its series may have been cancelled with the dates that follow, or moved to a series of its own; the calendar
//   does not say which, so it is shown apart and cancelled only when a person names its offer.
// - A date that had begun when it was called off (the start of its first day, of one that lasts several; in the event's zone, of an all
//   day one) may have been held, in whole or in part: it too is cancelled only when its offer is named, and Home and Today do not ask
//   for it. It goes by when it was called off, not by now: a date cancelled in time is certain whenever the step is run (dateOf, the
//   one test of the list, the step and Home).
// - Who was checked in to such a date came: the step takes no such registration, also when the date is named. The list counts them, and
//   a manager cancels one by selecting it among the registrations (EventRegistrationPlaces.js changeRegistrations). A date called off
//   before it began was held for nobody: who was checked in ahead (check-in opens a day before) is cancelled, refunded and told as
//   the others are.
// - The step cancels every open registration (held, whether or not its hold ended, paid, confirmed, waiting, in review), each in a
//   transaction of its own through cancelPlaces, the one way of every cancellation (the place, the entry code, the order, the refund,
//   the message). A paid place is refunded in full, whatever its terms give a buyer who cancels, or by the part named, with the reason.
// - Its refund runs after that transaction. One that Accounting or the provider refuses leaves the place cancelled (ErfFailed) and is
//   Accounting's to finish; the step does not ask for it again, so its result counts them.
// - One that fails is named and stays open, the others go on; run again, the step finds only what is open, so no refund is asked twice.
//   Each registration reads the event again: one restored while the step runs keeps what is not cancelled yet.
// - A payment that arrives later: of a place cancelled while its payment was out, it is refunded in full by itself
//   (EventRegistrationPayments.js apply); of a hold that had ended before, the place is left for review, so the event shows an open
//   registration again and the step cancels and refunds it.
// - An event restored later gets no registration back: the restore says so (keptCancelled).
// hemp: mr-mantle:process/RegisterForEvent
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const marketingAccess = ec.resource.script("component://mr-mantle/service/mantle/marketing/MarketingAccess.js")
const setup = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrations.js")
const places = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationPlaces.js")
const payments = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationPayments.js")
const zones = () => ec.resource.script("component://mr-mantle/service/mantle/party/TimeZones.js")
const {find, one, rows, denied, ms} = lib

const OFFER = "mantle.work.registration.EventRegistrationOffer"
const REGISTRATION = "mantle.work.registration.EventRegistration"
const OPEN_COUNT = "mantle.work.registration.EventRegistrationOfferCount"
const ATTENDANCE = "mantle.work.registration.EventAttendance"
const WORK_EFFORT = "mantle.work.effort.WorkEffort"
const RECURRENCE = "mantle.work.effort.WorkEffortRecurrence"
const AUDIT = "moqui.entity.EntityAuditLog"
// refundWaits: tenths of a second the step waits at its end for the last refunds, to name those that failed
const limits = {offers: 500, named: 20, history: 200, refundWaits: 50}

const {blank, textOrNull: text, nowMillis} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const L = words => ec.l10n.localize(words)
const kindTexts = {
    event: "Cancelled",
    occurrence: "This date is cancelled",
    ended: "The series ends before this date",
    began: "Cancelled after this date began"
}

function manageScope() {
    const userScope = marketingAccess.scope()
    marketingAccess.requireCapability(userScope, "eventManage")
    return userScope
}
const checkedIn = eventRegistrationId => !!one(ATTENDANCE, {eventRegistrationId})
// The live registrations of an offer's date: {open, attended}, those the step cancels and those who came to a date that had begun
// when it was called off, which it leaves.
function liveOf({offer: {eventRegistrationOfferId}, date}) {
    const live = Array.from(
        find(REGISTRATION, {eventRegistrationOfferId})
            .condition("statusId", "in", places().LIVE_STATES)
            .orderBy("eventRegistrationId")
            .list()
    )
    const came = new Set(
        live.length && date.began ? rows(ATTENDANCE, {eventRegistrationOfferId}).map(row => row.eventRegistrationId) : []
    )
    return {
        open: live.filter(row => !came.has(row.eventRegistrationId)),
        attended: live.filter(row => came.has(row.eventRegistrationId))
    }
}

// ===== a date that is called off, and whether it had begun by then =====
// Since when a record's field says what it says now: its first change after which every value holds. Of a change its history does
// not have, the record's last change, which is not before it.
function heldSince(entityName, fieldName, row, holds, history) {
    const key = entityName + ":" + fieldName + ":" + row.workEffortId
    if (!history.has(key))
        history.set(
            key,
            Array.from(
                find(AUDIT, {changedEntityName: entityName, changedFieldName: fieldName, pkPrimaryValue: row.workEffortId})
                    .orderBy("-changedDate")
                    .orderBy("-auditHistorySeqId")
                    .limit(limits.history)
                    .list()
            )
        )
    let since = null
    for (const change of history.get(key)) {
        if (!holds(change.newValueText)) break
        since = ms(change.changedDate)
    }
    return since ?? ms(row.lastUpdatedStamp) ?? nowMillis()
}
// How the calendar called an offer's date off, null when it takes place: {kind, began, certain, kindText}.
// - kind: what EventRegistrations.js calledOff says, but a date after the end of a series that is itself cancelled stays "ended", as it
//   may take place in a series of its own.
// - began: it had begun when it was called off, by whichever came first (the series, the date alone, the series' end).
// history keeps the changes already read, for several offers of an event.
function dateOf(workEffort, offer, history = new Map()) {
    let kind = setup().calledOff(workEffort, offer)
    if (!kind) return null
    const date = setup().dateInRule(workEffort, offer)
    const changed = date?.changed() ?? null
    const takenOut = !!date?.takenOut(date.recurrence.exdates)
    const ended = !changed && !takenOut && !!date?.endsBefore(date.recurrence.rrule)
    if (ended) kind = "ended"
    const zone = setup().zoneOf(workEffort, offer)
    const startOf = effort =>
        ms(effort.actualStartDate || effort.estimatedStartDate) ??
        (effort.allDayStart == null ? null : ms(zones().dayStart(lib.calendarDateText(effort.allDayStart), zone)))
    const start =
        (changed
            ? startOf(changed)
            : date
              ? date.day && ms(zones().dayStart(date.day, zone))
              : blank(workEffort.recurStartCron) && startOf(workEffort)) || ms(offer.occurrenceStart)
    const isCancelled = value => value === "WeCancelled"
    const since = () =>
        Math.min(
            ...[
                isCancelled(workEffort.statusId) && heldSince(WORK_EFFORT, "statusId", workEffort, isCancelled, history),
                isCancelled(changed?.statusId) && heldSince(WORK_EFFORT, "statusId", changed, isCancelled, history),
                takenOut && heldSince(RECURRENCE, "exdates", date.recurrence, date.takenOut, history),
                ended && heldSince(RECURRENCE, "rrule", date.recurrence, date.endsBefore, history)
            ].filter(Boolean)
        )
    // one still to come cannot have begun
    const began = start <= nowMillis() && start <= since()
    return {kind, began, certain: kind !== "ended" && !began, kindText: L(kindTexts[began && kind !== "ended" ? "began" : kind])}
}
// The event of the scope with its called-off offers, by date: [{offer, date}].
function calledOffOf(userScope, workEffortId) {
    const {event, workEffort} = setup().eventOf(userScope, workEffortId)
    const history = new Map()
    const offers = rows(OFFER, {workEffortId: event.workEffortId})
        .filter(offer => marketingAccess.covers(userScope, offer.organizationPartyId))
        .map(offer => ({offer, date: dateOf(workEffort, offer, history)}))
        .filter(found => found.date)
        .sort((a, b) => (ms(a.offer.occurrenceStart) ?? 0) - (ms(b.offer.occurrenceStart) ?? 0))
    return {workEffort, offers}
}

// ===== find#CalledOffRegistrations =====
function findCalledOff(p) {
    const workEffortId =
        text(p.workEffortId) ||
        (blank(p.eventRegistrationOfferId)
            ? null
            : one(OFFER, {eventRegistrationOfferId: text(p.eventRegistrationOfferId)})?.workEffortId)
    const {workEffort, offers} = calledOffOf(manageScope(), workEffortId)
    const calledOffList = offers.map(({offer, date}) => {
        const {open, attended} = liveOf({offer, date})
        const ended = rows(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, eventCancelled: "Y"})
        const refunds = statusId => ended.filter(row => row.refundStatusId === statusId).length
        return Object.assign(
            {
                eventRegistrationOfferId: offer.eventRegistrationOfferId,
                ...date,
                offerTitle: offer.publicTitle || "",
                // as the list of the registrations and Marketing's Home say it
                occurrenceText: lib.dateText(offer.occurrenceStart),
                openCount: open.length,
                attendedCount: attended.length,
                cancelledCount: ended.length,
                refundedCount: refunds("ErfRefunded"),
                refundWaitingCount: refunds("ErfRequested") + refunds("ErfPending"),
                refundFailedCount: refunds("ErfFailed")
            },
            payments().openAmounts(open)
        )
    })
    return {workEffortId: workEffort.workEffortId, calledOffList}
}
// The called-off offers of organizations that still have open registrations, a count each and never an attendee, for Marketing's home
// and Today: of a cancelled event or series, then the newest dates of recurring events. Not a date that had begun when it was called
// off: nothing says that its registrations are to be cancelled, and Home would ask for them for ever.
function waiting(organizationPartyIds) {
    if (!organizationPartyIds.length) return []
    const counted = narrow =>
        Array.from(
            narrow(
                find(OPEN_COUNT)
                    .condition("organizationPartyId", "in", organizationPartyIds)
                    .condition("registrationStatusId", "in", places().LIVE_STATES)
            )
                .selectField("eventRegistrationOfferId,workEffortId,occurrenceStart,publicTitle,timeZone,registrationCount")
                .orderBy("-occurrenceStart")
                .limit(limits.offers)
                .list()
        )
    const cf = ec.entity.conditionFactory
    const cancelled = counted(query => query.condition("eventStatusId", "WeCancelled"))
    const recurring = counted(query =>
        query
            .condition(cf.makeCondition("eventStatusId", "not-equals", "WeCancelled", true))
            .condition("recurrenceWorkEffortId", "is-not-null", null)
    )
    const events = new Map()
    const history = new Map()
    const found = []
    for (const row of [...cancelled, ...recurring]) {
        if (!events.has(row.workEffortId)) events.set(row.workEffortId, one(WORK_EFFORT, {workEffortId: row.workEffortId}))
        const date = dateOf(events.get(row.workEffortId), row, history)
        if (date && !date.began) found.push({row, date})
    }
    return found.map(({row, date}) => ({
        eventRegistrationOfferId: row.eventRegistrationOfferId,
        workEffortId: row.workEffortId,
        occurrenceStart: row.occurrenceStart,
        title: row.publicTitle || row.eventRegistrationOfferId,
        openCount: Number(row.registrationCount),
        kind: date.kind,
        kindText: date.kindText
    }))
}

// ===== cancel#EventRegistrations =====
// What refuses the step at once: {offers, reason, percent}, the offers it is for with their dates. With no date named one is asked for
// when what is open is only of dates that must be named: a step for the others would do nothing and say so as a success.
function checkCancel(p) {
    const {workEffort, offers} = calledOffOf(manageScope(), p.workEffortId)
    const reason = text(p.reason)
    if (!reason) denied("VALUE_INVALID[reason]", "Give the reason for the cancellation")
    const percent = places().percentInput(p.refundPercent) ?? 100
    const named = text(p.eventRegistrationOfferId)
    const chosen = offers.filter(({offer, date}) => (named ? offer.eventRegistrationOfferId === named : date.certain))
    const hasOpen = found => liveOf(found).open.length > 0
    if (!named && offers.length && (!chosen.length || (!chosen.some(hasOpen) && offers.some(hasOpen))))
        denied(
            "DATE_REQUIRED",
            "Choose the date: each one left had begun when it was cancelled, or may take place in a series of its own"
        )
    if (!chosen.length)
        denied(
            "EVENT_NOT_CANCELLED",
            "This event is not cancelled: its registrations are cancelled one by one, or those you select"
        )
    return {workEffort, offers: chosen, reason, percent}
}
function cancelEvent(p) {
    const {offers, reason, percent} = checkCancel(p)
    const cancelReason = reason + " (" + (ec.user.username || ec.user.userId) + ")"
    const failures = []
    const refunds = []
    let cancelledCount = 0,
        refundCount = 0,
        restored = false
    for (const {offer, date} of offers) {
        const offerId = offer.eventRegistrationOfferId
        for (const {eventRegistrationId} of liveOf({offer, date}).open) {
            let still = true,
                done = [],
                row = null,
                authorized = false
            try {
                ec.transaction.runRequireNew(null, "Registration " + eventRegistrationId + " cancel", () => {
                    places().lockOffer(offerId)
                    // the event as it is now: one restored since keeps the rest
                    still = !!setup().calledOff(one(WORK_EFFORT, {workEffortId: offer.workEffortId}), offer)
                    if (!still || (date.began && checkedIn(eventRegistrationId))) return
                    done = places().cancelPlaces(
                        [eventRegistrationId],
                        cancelReason,
                        null,
                        places().staffPercentOf(percent, reason),
                        true
                    )
                    if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
                    row = one(REGISTRATION, {eventRegistrationId})
                    authorized = payments().paymentOf(row)?.statusId === "PmntAuthorized"
                })
                // counted once its transaction has ended
                cancelledCount += done.length
                if (done.length && row.refundStatusId === "ErfRequested") {
                    refunds.push(eventRegistrationId)
                    // of nothing only what was authorized comes back: it is released whole
                    if (percent > 0 || authorized) refundCount++
                }
            } catch (error) {
                ec.message.clearErrors()
                const message = String(error?.message || error).split("\n")[0]
                ec.logger.error("Registration " + eventRegistrationId + " of a cancelled event was not cancelled: " + message)
                failures.push({registrationId: eventRegistrationId, message})
            }
            if (!still) {
                restored = true
                break
            }
        }
    }
    const left = offers.map(liveOf)
    for (const failure of failures.slice(0, limits.named)) {
        const row = one(REGISTRATION, {eventRegistrationId: failure.registrationId})
        failure.name = row?.attendeePartyId ? places().partyName(row.attendeePartyId) : failure.registrationId
    }
    return {
        cancelledCount,
        refundCount,
        refundFailedCount: refundsFailed(refunds),
        failedCount: failures.length,
        failures,
        leftCount: left.reduce((sum, live) => sum + live.open.length, 0),
        attendedCount: left.reduce((sum, live) => sum + live.attended.length, 0),
        restored
    }
}
// How many of the refunds of a run failed. They run on workers after each commit, so the last ones are waited for a moment; one that
// takes longer is not counted, and the event's registrations show it.
function refundsFailed(registrationIds) {
    const count = refundStatusId => {
        let sum = 0
        for (let index = 0; index < registrationIds.length; index += 200)
            sum += find(REGISTRATION, {refundStatusId})
                .condition("eventRegistrationId", "in", registrationIds.slice(index, index + 200))
                .count()
        return sum
    }
    for (let waits = 0; waits < limits.refundWaits && count("ErfRequested"); waits++) if (ec.factory.waitWorkerPoolEmpty(1)) break
    return count("ErfFailed")
}
// Whether registrations were cancelled with an event, or with the date of it that starts at startMs, that takes place again
// (restore#EventOccurrence, which has checked who asks): they stay cancelled.
function keptCancelled(workEffortId, startMs = null) {
    const workEffort = one(WORK_EFFORT, {workEffortId})
    return rows(OFFER, {workEffortId}).some(
        offer =>
            (startMs == null || ms(offer.occurrenceStart) === startMs) &&
            !setup().calledOff(workEffort, offer) &&
            find(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, eventCancelled: "Y"}).count() > 0
    )
}

const operations = {findCalledOff, checkCancel, cancelEvent}
const apart = work => {
    const wasDisabled = ec.artifactExecution.disableAuthz()
    try {
        return work()
    } finally {
        if (!wasDisabled) ec.artifactExecution.enableAuthz()
    }
}
;({
    waiting: organizationPartyIds => apart(() => waiting(organizationPartyIds)),
    keptCancelled: (workEffortId, startMs) => apart(() => keptCancelled(workEffortId, startMs)),
    // whether an offer's date was called off before it began, for the message of a place cancelled with it
    notHeld: offer => apart(() => dateOf(one(WORK_EFFORT, {workEffortId: offer.workEffortId}), offer)?.began === false),
    // each operation checks the caller's permission and the event's organization, and reads and writes with artifact authorization off
    execute(op, parameters) {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown operation on a cancelled event's registrations " + op)
        return apart(() => operations[op](parameters || {}))
    }
})
