// Event registrations: the receipt, the ticket and the event communications (mantle.work.EventRegistrationServices, E of IronStone
// Marketing design §14.2; design §9 Registrations, §15.3 Event communications, §18 the receipt, ticket and notices; impl-marketing P17).
// CC0 1.0 Universal plus Grant of Patent License.
//
// - Every message is a delivery of Comms' ledger (mantle.party.MessageServices queue#Delivery, source MdsrcEventRegistration, built at
//   each attempt by build#RegistrationDelivery), queued after the registration's change commits and attempted on a service worker;
//   one delivery per event key and recipient, so a repeat queues nothing new.
// - The registration's own messages (the receipt of a reservation in each state, the ticket of a confirmed place, a waitlist offer,
//   a cancellation) are transactional, from the offer's transactional sending profile, under the registration's own authority:
//   they carry no promotion. The receipt's link opens MyRegistration with a capability made at each attempt (its token only in the
//   message); a confirmed place's ticket carries its entry code (its current revision's, the same in every ticket) and, for an online occurrence, the link
//   to join. A pending place (payment received, the order awaiting the organizer's approval) gets no ticket, code or link.
// - The offer's scheduled notices (EventCommunicationSchedule): one delivery per registration, schedule and trigger (before the start,
//   after the end, when the occurrence moves, when confirmed, when cancelled), with the schedule's Comms template; a promotional one
//   is handed off only with the recipient's marketing consent (the ledger's check at each attempt), a transactional one never with
//   a promotional template (P16). A notice of a place no longer confirmed, an event cancelled or an offer closed is suppressed when
//   it would be sent.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const places = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationPlaces.js")
const setup = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrations.js")
const calledOff = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationsCalledOff.js")
const templates = () => ec.resource.script("component://mr-mantle/service/mantle/party/MessageTemplates.js")
const externalAccess = () => ec.resource.script("component://mr-mantle/service/mantle/party/ExternalAccess.js")
const {find, one, rows, call, ms} = lib

const OFFER = "mantle.work.registration.EventRegistrationOffer"
const REGISTRATION = "mantle.work.registration.EventRegistration"
const RESERVATION = "mantle.work.registration.EventReservation"
const SCHEDULE = "mantle.work.registration.EventCommunicationSchedule"
const WORK_EFFORT = "mantle.work.effort.WorkEffort"
const SOURCE = "MdsrcEventRegistration"
const TEMPLATE_KEY = "MANTLE_EVENT_REGISTRATION"
const DAY = 86400000

const {blank, textOrNull: text} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const nowMs = () => Number(ms(ec.user.nowTimestamp))
const L = words => ec.l10n.localize(words)
const esc = value =>
    String(value ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[c])

// ===== addresses =====
const addressOfMech = contactMechId =>
    contactMechId ? one("mantle.party.contact.ContactMech", {contactMechId})?.infoString || null : null
// A party's current email address (its primary first; get#PrimaryEmailAddress, Big-Reviews1 3.7): one of its contact
// mechanisms, which a promotional notice's consent names, never only its account's.
function addressOfParty(partyId) {
    if (!partyId) return null
    const out = call("mantle.party.ContactServices.get#PrimaryEmailAddress", {partyId, anyPurpose: true})
    return out.contactMechId && !blank(out.emailAddress) ? {address: out.emailAddress, contactMechId: out.contactMechId} : null
}
function buyerAddress(reservation) {
    const address = addressOfMech(reservation.emailContactMechId)
    return address ? {address, contactMechId: reservation.emailContactMechId} : addressOfParty(reservation.buyerPartyId)
}

// ===== queueing =====
// A message queued after the current transaction commits (queue#RegistrationNotice on a service worker): the registration's own
// change never waits on the mail, and a rolled-back change sends nothing.
function afterCommit(kind, recordId, suffix = null) {
    ec.service
        .special()
        .name("mantle.work.EventRegistrationServices.queue#RegistrationNotice")
        .parameters({kind, recordId, suffix})
        .registerOnCommit()
}
function queue(eventKey, recipientPartyId, to, offer, values = {}) {
    if (!to?.address || !recipientPartyId) return null
    const profile = setup().profileOf(offer)
    if (!profile?.ready) {
        ec.logger.warn(
            "Registration notice " + eventKey + ": the offer " + offer.eventRegistrationOfferId + " has no ready sending profile"
        )
        return null
    }
    const queued = call(
        "mantle.party.MessageServices.queue#Delivery",
        Object.assign(
            {
                eventKey,
                sourceEnumId: SOURCE,
                recipientPartyId,
                toAddress: to.address,
                channelEnumId: "MdcEmail",
                templateKey: TEMPLATE_KEY,
                siteId: offer.siteId || null,
                organizationPartyId: offer.organizationPartyId,
                sendingProfileId: profile.profile.messageSendingProfileId,
                transactional: true
            },
            values
        )
    )
    if (queued.deliveryId && queued.created) {
        ec.message.pushErrors()
        try {
            ec.service
                .sync()
                .name("mantle.party.MessageServices.attempt#Delivery")
                .parameters({deliveryId: queued.deliveryId})
                .disableAuthz()
                .requireNewTransaction(true)
                .call()
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
    return queued.deliveryId || null
}
// queue#RegistrationNotice: the message of a kind for a reservation (receipt) or a place (ticket, offered, cancelled, status), and the
// offer's scheduled notices of that trigger.
function queueNotice(p) {
    const kind = text(p.kind)
    const suffix = text(p.suffix)
    if (kind === "receipt") {
        const reservation = one(RESERVATION, {eventReservationId: text(p.recordId)})
        if (!reservation) return {}
        const offer = one(OFFER, {eventRegistrationOfferId: reservation.eventRegistrationOfferId})
        const facts = places().stateOfReservation(reservation, offer)
        const state = facts.state
        // a held reservation gets no receipt, but a free one held for its buyer's address, whose receipt confirms it (SEC-PSS-88)
        if (state === "expired" || (state === "held" && !facts.addressToConfirm)) return {}
        queue(
            "evreg-receipt:" + reservation.eventReservationId + ":" + state + (suffix ? ":" + suffix : ""),
            reservation.buyerPartyId,
            buyerAddress(reservation),
            offer
        )
        return {}
    }
    const row = one(REGISTRATION, {eventRegistrationId: text(p.recordId)})
    if (!row) return {}
    const offer = one(OFFER, {eventRegistrationOfferId: row.eventRegistrationOfferId})
    const reservation = row.eventReservationId ? one(RESERVATION, {eventReservationId: row.eventReservationId}) : null
    const key = "evreg-" + kind + ":" + row.eventRegistrationId + (suffix ? ":" + suffix : "")
    if (kind === "ticket") {
        // the attendee's own address, else the buyer's
        const attendee = addressOfParty(row.attendeePartyId)
        const recipient = attendee ? row.attendeePartyId : reservation?.buyerPartyId
        queue(key, recipient, attendee || (reservation ? buyerAddress(reservation) : null), offer)
        scheduled(row, offer, "EctConfirmed")
    } else if (["offered", "cancelled", "status"].includes(kind)) {
        if (reservation) queue(key + ":" + row.statusId, reservation.buyerPartyId, buyerAddress(reservation), offer)
        if (kind === "cancelled") scheduled(row, offer, "EctCancelled")
    }
    return {}
}
// An offer's current schedules of a trigger queued for one place (each recipient its own delivery).
function scheduled(row, offer, triggerEnumId, keySuffix = "") {
    const schedules = rows(SCHEDULE, {eventRegistrationOfferId: offer.eventRegistrationOfferId, triggerEnumId}).filter(schedule =>
        lib.active(schedule)
    )
    for (const schedule of schedules) {
        const reservation = row.eventReservationId ? one(RESERVATION, {eventReservationId: row.eventReservationId}) : null
        const targets = []
        if (["EcrAttendee", "EcrBoth"].includes(schedule.recipientScopeEnumId) && row.attendeePartyId)
            targets.push({partyId: row.attendeePartyId, to: addressOfParty(row.attendeePartyId)})
        if (
            ["EcrBuyer", "EcrBoth"].includes(schedule.recipientScopeEnumId) &&
            reservation &&
            reservation.buyerPartyId !== row.attendeePartyId
        )
            targets.push({partyId: reservation.buyerPartyId, to: buyerAddress(reservation)})
        for (const target of targets) {
            const promotional = schedule.purposeEnumId === "MtpPromotional"
            try {
                queue(
                    "evreg-schedule:" + schedule.eventCommunicationScheduleId + ":" + row.eventRegistrationId + keySuffix,
                    target.partyId,
                    target.to,
                    offer,
                    promotional
                        ? {
                              transactional: false,
                              marketingPurposeEnumId: "PcpMarketingEmail",
                              consentOrganizationPartyId: offer.organizationPartyId,
                              consentContactMechId: target.to?.contactMechId || null
                          }
                        : {}
                )
            } catch (error) {
                ec.logger.error(
                    "Registration " +
                        row.eventRegistrationId +
                        " notice " +
                        schedule.eventCommunicationScheduleId +
                        ": " +
                        String(error?.message || error).split("\n")[0]
                )
                ec.message.clearErrors()
            }
        }
    }
}
// run#RegistrationNotices (the job): the time-driven schedules due now (before the start, after the end) and the moved occurrences'
// notices, for each confirmed place of a published or closed offer whose occurrence is near; each place apart.
function runNotices(p) {
    let queued = 0
    const offers = Array.from(
        find(OFFER)
            .condition("statusId", "in", ["EroPublished", "EroClosed"])
            .condition("occurrenceEnd", "greater-equals", new Date(nowMs() - 60 * DAY))
            .limit(Number(p.limit || 500))
            .list()
    )
    for (const offer of offers) {
        try {
            const schedules = rows(SCHEDULE, {eventRegistrationOfferId: offer.eventRegistrationOfferId}).filter(schedule =>
                lib.active(schedule)
            )
            if (!schedules.length) continue
            const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
            if (!workEffort || setup().isCalledOff(workEffort, offer)) continue
            const occurrence = setup().occurrenceOf(workEffort, ms(offer.occurrenceStart))
            const start = occurrence?.start ?? ms(offer.occurrenceStart)
            const end = occurrence?.end ?? ms(offer.occurrenceEnd)
            const at = nowMs()
            const confirmed = () =>
                rows(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, statusId: "EvrConfirmed"})
            for (const schedule of schedules) {
                const offset = Number(schedule.offsetMinutes || 0) * 60000
                let due = false,
                    suffix = ""
                if (schedule.triggerEnumId === "EctBeforeStart") due = at >= start - offset && at < start
                else if (schedule.triggerEnumId === "EctAfterEnd") due = at >= end + offset && at < end + offset + 7 * DAY
                else if (schedule.triggerEnumId === "EctChanged") {
                    // the occurrence moved from the start the offer was made for: once per new start
                    due = occurrence != null && occurrence.start !== ms(offer.occurrenceStart) && at < occurrence.end
                    suffix = ":" + (occurrence?.start ?? "")
                }
                if (!due) continue
                for (const row of confirmed())
                    try {
                        ec.transaction.runRequireNew(null, "Registration notice " + schedule.eventCommunicationScheduleId, () => {
                            scheduledOne(row, offer, schedule, suffix)
                            queued++
                        })
                    } catch (error) {
                        ec.logger.error(
                            "Registration " +
                                row.eventRegistrationId +
                                " notice " +
                                schedule.eventCommunicationScheduleId +
                                ": " +
                                String(error?.message || error).split("\n")[0]
                        )
                    }
            }
        } catch (error) {
            ec.logger.error(
                "Registration offer " +
                    offer.eventRegistrationOfferId +
                    " notices: " +
                    String(error?.message || error).split("\n")[0]
            )
        }
    }
    return {queued}
}
function scheduledOne(row, offer, schedule, suffix) {
    const saved = rows(SCHEDULE, {
        eventRegistrationOfferId: offer.eventRegistrationOfferId,
        triggerEnumId: schedule.triggerEnumId
    })
    if (!saved.some(other => other.eventCommunicationScheduleId === schedule.eventCommunicationScheduleId)) return
    scheduled(row, offer, schedule.triggerEnumId, suffix)
}

// ===== build#RegistrationDelivery =====
const MESSAGES = {
    confirmAddress: [
        "Confirm your registration",
        "Open the link below to confirm your registration for {title} on {when}. Your places are held until then."
    ],
    confirmed: ["Your registration is confirmed", "Your registration for {title} on {when} is confirmed."],
    pending: [
        "Payment received: awaiting the organizer's confirmation",
        "We have your payment for {title} on {when}. The organizer confirms the registration next; your ticket follows then."
    ],
    waitlisted: [
        "You are on the waitlist",
        "There were no places left for {title} on {when}, so you are on its waitlist. We write when a place is yours."
    ],
    review: [
        "Your payment arrived after the hold ended",
        "Your payment for {title} arrived after the places were released, so no place was taken. The organizer will refund it or offer a place."
    ],
    cancelled: ["Your registration is cancelled", "Your registration for {title} on {when} is cancelled."],
    // cancelled with its event (cancel#EventRegistrations), in place of the one above
    eventCancelled: [
        "The event does not take place",
        "{title} on {when} does not take place. Your registration for it is cancelled."
    ],
    offered: [
        "A place is yours",
        "A place for {title} on {when} came free from the waitlist. Complete your registration before {holdEnd} to keep it."
    ],
    ticket: ["Your ticket", "Your ticket for {title} on {when}."]
}
const fill = (words, values) => L(words).replace(/\{(\w+)\}/g, (all, name) => values[name] ?? "")
// The link to MyRegistration: a capability of the reservation (view and cancel) made for this attempt, its token only here.
function registrationLink(reservation, more = []) {
    try {
        const made = externalAccess().create({
            recordType: "EventRegistration",
            recordId: reservation.eventReservationId,
            scopes: ["RegistrationView", "RegistrationCancel", ...more],
            validDays: 366
        })
        return made.url || null
    } catch (error) {
        ec.logger.warn(
            "Registration " + reservation.eventReservationId + " link: " + String(error?.message || error).split("\n")[0]
        )
        ec.message.clearErrors()
        return null
    }
}
function eventFacts(offer) {
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    const view = setup().publicFacts(offer)
    return {workEffort, title: view.title, when: view.whenText, where: view.where, online: !!workEffort?.infoUrl}
}
function buildDelivery(p) {
    const delivery = one("mantle.party.MessageDelivery", {messageDeliveryId: text(p.deliveryId)})
    if (!delivery || delivery.sourceEnumId !== SOURCE) return {suppress: "The delivery is gone"}
    const [prefix, recordId, third, ...rest] = String(delivery.eventKey || "").split(":")
    const kind = prefix.replace(/^evreg-/, "")
    let reservation = null,
        row = null,
        schedule = null
    if (kind === "receipt") reservation = one(RESERVATION, {eventReservationId: recordId})
    else if (kind === "schedule") {
        schedule = one(SCHEDULE, {eventCommunicationScheduleId: recordId})
        row = one(REGISTRATION, {eventRegistrationId: third})
    } else row = one(REGISTRATION, {eventRegistrationId: recordId})
    if (row && !reservation && row.eventReservationId)
        reservation = one(RESERVATION, {eventReservationId: row.eventReservationId})
    const offer = one(OFFER, {eventRegistrationOfferId: (row || reservation)?.eventRegistrationOfferId})
    if (!offer || offer.organizationPartyId !== delivery.organizationPartyId)
        return {suppress: "The registration is not available"}
    const facts = eventFacts(offer)
    if (kind !== "cancelled" && setup().isCalledOff(facts.workEffort, offer)) return {suppress: "The event is cancelled"}
    const values = {title: facts.title, when: facts.when}
    const lines = []
    let subject, intro
    if (kind === "receipt") {
        const state = places().stateOfReservation(reservation, offer).state
        if (state !== third) return {suppress: "The registration changed"}
        const facts = places().stateOfReservation(reservation, offer)
        // a free registration held for its buyer's address: the link, sent only there, confirms it (SEC-PSS-88)
        ;[subject, intro] = facts.addressToConfirm ? MESSAGES.confirmAddress : MESSAGES[state] || MESSAGES.confirmed
        const link = registrationLink(reservation, facts.addressToConfirm ? ["RegistrationConfirm"] : [])
        if (link) lines.push({label: L(facts.addressToConfirm ? "Confirm your registration" : "Your registration"), url: link})
    } else if (kind === "ticket") {
        if (row.statusId !== "EvrConfirmed") return {suppress: "The place is not confirmed"}
        ;[subject, intro] = MESSAGES.ticket
        const issued = places().issueCode(row.eventRegistrationId)
        if (issued) lines.push({label: L("Entry code"), text: issued.code})
        if (facts.online && facts.workEffort.infoUrl) lines.push({label: L("Join online"), url: facts.workEffort.infoUrl})
        // the link to MyRegistration is the reservation's (view and cancel every place, show any place's code): the buyer's only, never
        // another attendee's, who gets their own ticket and code here (P17 review)
        if (reservation && delivery.recipientPartyId === reservation.buyerPartyId) {
            const link = registrationLink(reservation)
            if (link) lines.push({label: L("Your registration"), url: link})
        }
    } else if (kind === "offered") {
        if (!places().holdLive(row)) return {suppress: "The offer ended"}
        ;[subject, intro] = MESSAGES.offered
        values.holdEnd = lib.dateText(row.holdExpireDate)
        const link = reservation ? registrationLink(reservation) : null
        if (link) lines.push({label: L("Complete your registration"), url: link})
    } else if (kind === "cancelled") {
        if (row.statusId !== "EvrCancelled") return {suppress: "The place is not cancelled"}
        // a date that had begun when it was called off may have been held, so its places are only said to be cancelled
        ;[subject, intro] =
            row.eventCancelled === "Y" && calledOff().notHeld(offer) ? MESSAGES.eventCancelled : MESSAGES.cancelled
        if (row.refundStatusId === "ErfRequested" || row.refundStatusId === "ErfPending")
            lines.push({
                label: L("Refund"),
                text: L("Your refund is being processed; it shows on your registration until it is done.")
            })
    } else if (kind === "status") {
        const state = {EvrPending: "pending", EvrWaitlisted: "waitlisted"}[row.statusId]
        if (!state) return {suppress: "Nothing to tell"}
        ;[subject, intro] = MESSAGES[state]
    } else if (kind === "schedule") {
        if (!schedule || !lib.active(schedule)) return {suppress: "The notice ended"}
        const cancelledNotice = schedule.triggerEnumId === "EctCancelled"
        if (!row || (cancelledNotice ? row.statusId !== "EvrCancelled" : row.statusId !== "EvrConfirmed"))
            return {suppress: "The place changed"}
        if (
            offer.statusId === "EroClosed" &&
            !cancelledNotice &&
            schedule.triggerEnumId !== "EctAfterEnd" &&
            schedule.triggerEnumId !== "EctBeforeStart"
        )
            return {suppress: "The offer is closed"}
        const template = one("mantle.party.MessageTemplate", {messageTemplateId: schedule.messageTemplateId})
        const content = template ? templates().currentOf(templates().contentsOf(template.messageTemplateId)) : null
        if (!template || template.organizationPartyId !== offer.organizationPartyId || !content)
            return {suppress: "The notice's template is not published"}
        const rendered = templates().render(content, {
            eventTitle: facts.title,
            eventDate: facts.when,
            eventPlace: facts.where,
            attendeeName: row.attendeeName || places().partyName(row.attendeePartyId),
            ticketName: places().ticketName(row.eventTicketTypeId)
        })
        if (row.statusId === "EvrConfirmed" && facts.online && facts.workEffort.infoUrl)
            lines.push({label: L("Join online"), url: facts.workEffort.infoUrl})
        return compose(rendered.subject || facts.title, rendered.body || "", rendered.bodyText || "", lines)
    } else return {suppress: "Unknown notice"}
    const heading = fill(intro, values)
    return compose(
        L(subject) + ": " + facts.title,
        "<p>" + esc(heading) + "</p>" + (facts.where ? "<p>" + esc(facts.where) + "</p>" : ""),
        heading + (facts.where ? "\n" + facts.where : ""),
        lines
    )
}
function compose(subject, bodyHtml, bodyText, lines) {
    const html =
        bodyHtml +
        lines
            .map(line =>
                line.url
                    ? '<p><a href="' + esc(line.url) + '">' + esc(line.label) + "</a></p>"
                    : "<p><strong>" + esc(line.label) + ":</strong> " + esc(line.text) + "</p>"
            )
            .join("")
    const plain =
        String(bodyText || StringUtilities.stripTags(bodyHtml)).trim() +
        "\n\n" +
        lines.map(line => line.label + ": " + (line.url || line.text)).join("\n") +
        "\n"
    return {bodyParameters: {}, subject: String(subject).slice(0, 250), body: html, bodyText: plain}
}

;({
    afterCommit,
    execute(op, parameters) {
        const operations = {queueNotice, runNotices, buildDelivery}
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown event registration notice operation " + op)
        const wasDisabled = ec.artifactExecution.disableAuthz()
        try {
            return operations[op](parameters || {})
        } finally {
            if (!wasDisabled) ec.artifactExecution.enableAuthz()
        }
    }
})
