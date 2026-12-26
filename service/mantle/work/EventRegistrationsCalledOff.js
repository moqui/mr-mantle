// The registrations of a cancelled event (mantle.work.EventRegistrationServices find#CalledOffRegistrations and
// cancel#EventRegistrations). CC0 1.0 Universal plus Grant of Patent License.
//
// - Cancelling an event in the calendar changes no registration and starts no refund: whoever edits a calendar may do it. What is left
//   is shown to the events managers of its organization (MARKETING_EVENT_MANAGE), on the event's registrations, Marketing's home and
//   Today, and one of them cancels the registrations.
// - An offer is one occurrence's, so of a recurring event only the cancelled dates count (EventRegistrations.js calledOff). A date
//   after the end of its series may have been cancelled with the dates that follow, or moved to a series of its own; the calendar
//   does not say which, so it is shown apart and cancelled only when a person names its offer.
// - The step cancels every open registration (held, whether or not its hold ended, paid, confirmed, waiting, in review), each in a
//   transaction of its own through cancelPlaces, the one way of every cancellation (the place, the entry code, the order, the refund,
//   the message). A paid place is refunded in full, whatever its terms give a buyer who cancels, or by the part named, with the reason.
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
const {find, one, rows, denied, ms} = lib

const OFFER = "mantle.work.registration.EventRegistrationOffer"
const REGISTRATION = "mantle.work.registration.EventRegistration"
const OPEN_COUNT = "mantle.work.registration.EventRegistrationOfferCount"
const WORK_EFFORT = "mantle.work.effort.WorkEffort"
const certain = ["event", "occurrence"]
const limits = {offers: 500, named: 20}

const {blank, textOrNull: text} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const L = words => ec.l10n.localize(words)
const kindTexts = {
    event: "Cancelled",
    occurrence: "This date is cancelled",
    ended: "The series ends before this date"
}

function manageScope() {
    const userScope = marketingAccess.scope()
    marketingAccess.requireCapability(userScope, "eventManage")
    return userScope
}
const openOf = eventRegistrationOfferId =>
    Array.from(
        find(REGISTRATION, {eventRegistrationOfferId})
            .condition("statusId", "in", places().LIVE_STATES)
            .orderBy("eventRegistrationId")
            .list()
    )
// The event of the scope with its called-off offers, by date: [{offer, kind}].
function calledOffOf(userScope, workEffortId) {
    const {event, workEffort} = setup().eventOf(userScope, workEffortId)
    const offers = rows(OFFER, {workEffortId: event.workEffortId})
        .filter(offer => marketingAccess.covers(userScope, offer.organizationPartyId))
        .map(offer => ({offer, kind: setup().calledOff(workEffort, offer)}))
        .filter(found => found.kind)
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
    const calledOffList = offers.map(({offer, kind}) => {
        const open = openOf(offer.eventRegistrationOfferId)
        const ended = rows(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, eventCancelled: "Y"})
        const refunds = statusId => ended.filter(row => row.refundStatusId === statusId).length
        return Object.assign(
            {
                eventRegistrationOfferId: offer.eventRegistrationOfferId,
                kind,
                certain: certain.includes(kind),
                kindText: L(kindTexts[kind]),
                offerTitle: offer.publicTitle || "",
                // as the list of the registrations and Marketing's Home say it
                occurrenceText: lib.dateText(offer.occurrenceStart),
                openCount: open.length,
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
// and Today: of a cancelled event or series, then the newest dates of recurring events.
function waiting(organizationPartyIds) {
    if (!organizationPartyIds.length) return []
    const counted = narrow =>
        Array.from(
            narrow(
                find(OPEN_COUNT)
                    .condition("organizationPartyId", "in", organizationPartyIds)
                    .condition("registrationStatusId", "in", places().LIVE_STATES)
            )
                .selectField("eventRegistrationOfferId,workEffortId,occurrenceStart,publicTitle,registrationCount")
                .orderBy("-occurrenceStart")
                .limit(limits.offers)
                .list()
        )
    const found = counted(query => query.condition("eventStatusId", "WeCancelled")).map(row => ({row, kind: "event"}))
    const events = new Map()
    const cf = ec.entity.conditionFactory
    const recurring = counted(query =>
        query
            .condition(cf.makeCondition("eventStatusId", "not-equals", "WeCancelled", true))
            .condition("recurrenceWorkEffortId", "is-not-null", null)
    )
    for (const row of recurring) {
        if (!events.has(row.workEffortId)) events.set(row.workEffortId, one(WORK_EFFORT, {workEffortId: row.workEffortId}))
        const kind = setup().calledOff(events.get(row.workEffortId), row)
        if (kind) found.push({row, kind})
    }
    return found.map(({row, kind}) => ({
        eventRegistrationOfferId: row.eventRegistrationOfferId,
        workEffortId: row.workEffortId,
        occurrenceStart: row.occurrenceStart,
        title: row.publicTitle || row.eventRegistrationOfferId,
        openCount: Number(row.registrationCount),
        kind,
        kindText: L(kindTexts[kind])
    }))
}

// ===== cancel#EventRegistrations =====
// What refuses the step at once: {offers, reason, percent}, the offers it is for.
function checkCancel(p) {
    const {workEffort, offers} = calledOffOf(manageScope(), p.workEffortId)
    const reason = text(p.reason)
    if (!reason) denied("VALUE_INVALID[reason]", "Give the reason for the cancellation")
    const percent = places().percentInput(p.refundPercent) ?? 100
    const named = text(p.eventRegistrationOfferId)
    const chosen = offers.filter(({offer, kind}) => (named ? offer.eventRegistrationOfferId === named : certain.includes(kind)))
    if (!chosen.length)
        denied(
            "EVENT_NOT_CANCELLED",
            "This event is not cancelled: its registrations are cancelled one by one, or those you select"
        )
    return {workEffort, offers: chosen.map(({offer}) => offer), reason, percent}
}
function cancelEvent(p) {
    const {offers, reason, percent} = checkCancel(p)
    const cancelReason = reason + " (" + (ec.user.username || ec.user.userId) + ")"
    const failures = []
    let cancelledCount = 0,
        refundCount = 0,
        restored = false
    for (const offer of offers) {
        const offerId = offer.eventRegistrationOfferId
        for (const {eventRegistrationId} of openOf(offerId)) {
            let still = true,
                done = [],
                refunded = false
            try {
                ec.transaction.runRequireNew(null, "Registration " + eventRegistrationId + " cancel", () => {
                    places().lockOffer(offerId)
                    // the event as it is now: one restored since keeps the rest
                    still = !!setup().calledOff(one(WORK_EFFORT, {workEffortId: offer.workEffortId}), offer)
                    if (!still) return
                    done = places().cancelPlaces(
                        [eventRegistrationId],
                        cancelReason,
                        null,
                        places().staffPercentOf(percent, reason),
                        true
                    )
                    if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
                    refunded = done.length > 0 && one(REGISTRATION, {eventRegistrationId}).refundStatusId === "ErfRequested"
                })
                // counted once its transaction has ended
                cancelledCount += done.length
                if (refunded) refundCount++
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
    const leftCount = offers.reduce((sum, offer) => sum + openOf(offer.eventRegistrationOfferId).length, 0)
    for (const failure of failures.slice(0, limits.named)) {
        const row = one(REGISTRATION, {eventRegistrationId: failure.registrationId})
        failure.name = row?.attendeePartyId ? places().partyName(row.attendeePartyId) : failure.registrationId
    }
    return {cancelledCount, refundCount, failedCount: failures.length, failures, leftCount, restored}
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
    // each operation checks the caller's permission and the event's organization, and reads and writes with artifact authorization off
    execute(op, parameters) {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown operation on a cancelled event's registrations " + op)
        return apart(() => operations[op](parameters || {}))
    }
})
