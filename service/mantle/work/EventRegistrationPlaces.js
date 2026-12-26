// Event registrations: places, their states and their staff screens (mantle.work.EventRegistrationServices, E of IronStone Marketing
// design §14.2; design §9 RegistrationSetup's order rules, Registrations, RegistrationDetail, §13 Register and Registration, §15.3;
// impl-marketing P17). CC0 1.0 Universal plus Grant of Patent License.
//
// - A reservation (EventReservation) is one request for places on a published offer, a visitor's on PASS Register or a staff entry:
//   its buyer, its request key (a repeat answers the first; the same key with other values is refused) and one EventRegistration
//   per attendee. Under the offer's row lock and then its ticket types' (the lock store#RegistrationOffer and store#TicketType take,
//   P16 review), the occurrence's seats and each ticket's places are taken together: every place held (its hold ending after the
//   offer's hold minutes) or, when they do not all fit and the waitlist is on and under its limit, every place waitlisted, taking
//   no seat; else CAPACITY_UNAVAILABLE.
// - complete: each attendee named, the offer's questions answered per attendee or once for the buyer (Commons' accept#Submission on
//   the offer's own publication, the response kept on the registration), and the terms accepted: the revision accepted is kept on
//   each registration with the words of that revision (EventRegistrationTerms, written once a revision; P16 review). A free
//   reservation confirms then, still under the lock; a paid one goes to payment (EventRegistrationPayments.js).
// - States follow the order: payment received holds the place with no end (pending), the order's approval confirms it, the order's
//   cancellation cancels it (handle#OrderStatus, a SECA on the order's status); a payment that succeeds after the hold ended takes
//   no seat (review). A cancellation releases the place once (its state changes once under the lock), revokes its entry code and
//   hands a paid place's refund to Accounting (EventRegistrationPayments.js), shown pending until the provider's result; then the
//   first waiting reservation that fits is offered whole (FIFO by its waitlist time, then id; none split, none passed) with a hold
//   of its own, or confirmed at once when it is completed and free.
// - The entry code is never kept: its digest and revision are. It is one code per revision, derived again whenever it is shown (a
//   ticket notice, Send again, Show my entry code) from a keyed digest of the registration and its revision with the offer's secret
//   (EventRegistrationOffer.entryCodeKey, encrypted by the server's key); a correction, a substitution, a cancellation or a staff
//   reissue raises the revision, so the earlier code stops matching (follow-up 1; §4 Nov 15, the user's call).
// - A cancellation follows the cancellation rule of the terms the registration accepted (follow-up 1): a confirmed place is cancelled
//   online until the rule's deadline for its refund percentage, after it with no refund where the rule allows it, else not online;
//   a place not yet confirmed is refunded in full; staff may set another percentage with a reason, recorded as its own action.
// - Staff services ask MARKETING_EVENT_MANAGE in the offer's organization (another organization's registration answers as a missing
//   one) and read and write with artifact authorization off below that check; the portal (MarketingPortal.js) reaches the same
//   functions only after its own checks of the site, the offer's publication and the visitor's capability.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const marketingAccess = ec.resource.script("component://mr-mantle/service/mantle/marketing/MarketingAccess.js")
const setup = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrations.js")
const payments = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationPayments.js")
const notices = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationNotices.js")
const publications = () => ec.resource.script("component://mr-mantle/service/mantle/party/FormPublication.js")
const {find, one, rows, call, denied, ms} = lib

const OFFER = "mantle.work.registration.EventRegistrationOffer"
const TICKET = "mantle.work.registration.EventTicketType"
const REGISTRATION = "mantle.work.registration.EventRegistration"
const RESERVATION = "mantle.work.registration.EventReservation"
const ACTION = "mantle.work.registration.EventRegistrationAction"
const TERMS = "mantle.work.registration.EventRegistrationTerms"
const ATTENDANCE = "mantle.work.registration.EventAttendance"
const WORK_EFFORT = "mantle.work.effort.WorkEffort"
const PUBLICATION = "mantle.party.FormPublication"
// the places that count against capacity (P16's SEAT_STATES), the ones still alive, and the ones a cancellation ends
const LIVE_STATES = ["EvrHeld", "EvrPending", "EvrConfirmed", "EvrWaitlisted", "EvrReview"]
const stateTexts = {
    EvrHeld: "Held",
    EvrPending: "Payment received, awaiting the organizer's confirmation",
    EvrConfirmed: "Confirmed",
    EvrWaitlisted: "Waitlisted",
    EvrExpired: "Hold ended",
    EvrCancelled: "Cancelled",
    EvrReview: "Paid after the hold ended: under review"
}
const stateColors = {
    EvrHeld: "warning",
    EvrPending: "info",
    EvrConfirmed: "positive",
    EvrWaitlisted: "purple",
    EvrExpired: "grey-7",
    EvrCancelled: "grey-7",
    EvrReview: "negative"
}
const limits = {places: 10, name: 100, address: 254, reason: 255, find: 500, batch: 200}
const MINUTE = 60000

const {blank, textOrNull: text, enumText, statusText} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const nowMs = () => Number(ms(ec.user.nowTimestamp))
const L = words => ec.l10n.localize(words)
const emailPattern =
    /^[^\s@<>()[\],;:"\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/
// a party's name, another user's personal contact by its ID (EntityLib partyName)
const partyName = partyId => lib.partyName(partyId)
const userText = userId => (userId ? one("moqui.security.UserAccount", {userId})?.userFullName || userId : "")
const holdLive = row => row.statusId === "EvrHeld" && (row.holdExpireDate == null || ms(row.holdExpireDate) > nowMs())
const occupies = row => holdLive(row) || row.statusId === "EvrPending" || row.statusId === "EvrConfirmed"

// ===== scope =====
function manageScope() {
    const userScope = marketingAccess.scope()
    marketingAccess.requireCapability(userScope, "eventManage")
    return userScope
}
const unavailable = id => denied("RECORD_UNAVAILABLE", "Registration " + (id || "") + " is not available")
// A registration of the scope (by its offer's organization); a missing one and another organization's alike.
function registrationOf(userScope, eventRegistrationId) {
    const row = blank(eventRegistrationId) ? null : one(REGISTRATION, {eventRegistrationId: text(eventRegistrationId)})
    const offer = row ? one(OFFER, {eventRegistrationOfferId: row.eventRegistrationOfferId}) : null
    if (!row || !offer || !marketingAccess.covers(userScope, offer.organizationPartyId)) unavailable(eventRegistrationId)
    return {row, offer}
}
function offerOf(userScope, eventRegistrationOfferId) {
    const offer = blank(eventRegistrationOfferId) ? null : one(OFFER, {eventRegistrationOfferId: text(eventRegistrationOfferId)})
    if (!offer || !marketingAccess.covers(userScope, offer.organizationPartyId))
        denied("RECORD_UNAVAILABLE", "Registration offer " + (eventRegistrationOfferId || "") + " is not available")
    return offer
}
// The offer's row lock, then its ticket types' in id order: the order store#RegistrationOffer and store#TicketType lock in, so a
// capacity change and a reservation serialize (P16 review).
function lockOffer(eventRegistrationOfferId) {
    const offer = find(OFFER, {eventRegistrationOfferId}).forUpdate(true).one()
    const tickets = Array.from(find(TICKET, {eventRegistrationOfferId}).orderBy("eventTicketTypeId").forUpdate(true).list())
    return {offer, tickets}
}

// ===== actions and the entry code =====
const HOUR = 3600000
function record(row, actionEnumId, values = {}) {
    call("create#" + ACTION, {
        eventRegistrationId: row.eventRegistrationId,
        actionEnumId,
        fromStatusId: values.fromStatusId ?? row.statusId,
        toStatusId: values.toStatusId ?? row.statusId,
        credentialRevision: values.credentialRevision ?? row.credentialRevision ?? null,
        reason: values.reason ? String(values.reason).slice(0, limits.reason) : null,
        operationKey: values.operationKey || null,
        actorUserId: ec.user.userId || null,
        actionDate: ec.user.nowTimestamp
    })
}
// A registration moved to a state with its action; values beside the state (a hold's end, a date).
function move(row, statusId, actionEnumId, values = {}, reason = null) {
    call(
        "update#" + REGISTRATION,
        Object.assign(
            {eventRegistrationId: row.eventRegistrationId, statusId, statusId_changeReason: reason || enumText(actionEnumId)},
            values
        )
    )
    record(row, actionEnumId, {fromStatusId: row.statusId, toStatusId: statusId, reason})
}
// The offer's secret its entry codes are derived from: made at publication (EventRegistrations.js), else here once under the offer's
// row lock (an offer published before follow-up 1). Read before a registration's row is locked, so the lock order stays the offer's
// first. Null, so no code is issued, when the secret could not be decrypted: codes issued before still check in by their digest.
function entryKeyOf(eventRegistrationOfferId) {
    const keyOf = offer => {
        if (!offer.isUnreadable("entryCodeKey")) return String(offer.entryCodeKey)
        ec.logger.error("No entry code is issued: the entryCodeKey of offer " + eventRegistrationOfferId + " could not be decrypted")
        return null
    }
    const offer = one(OFFER, {eventRegistrationOfferId})
    if (!offer) return null
    if (offer.entryCodeKey) return keyOf(offer)
    const locked = find(OFFER, {eventRegistrationOfferId}).forUpdate(true).one()
    if (locked.entryCodeKey) return keyOf(locked)
    const entryCodeKey = ec.user.randomString(64)
    call("update#" + OFFER, {eventRegistrationOfferId, entryCodeKey})
    return entryCodeKey
}
// The code of a registration's revision: HMAC-SHA256 with the offer's secret over the registration and the revision, cut to 24 hex
// characters. The same revision gives the same code; only the secret's holder (the server) can make it. Follow-up 2 replaced
// follow-up 1's nested digest with the host's hmac: a code issued before still checks in (its digest is what is stored), and the
// registration's next issue writes the next revision's code (issueCode below), as a random code from before follow-up 1 is replaced.
function codeOf(entryCodeKey, eventRegistrationId, revision) {
    return (
        "EV" +
        ec.resource
            .hmac(entryCodeKey, eventRegistrationId + "\n" + revision)
            .slice(0, 24)
            .toUpperCase()
    )
}
const codeDigest = code => ec.user.singleUseCodeHash("event-entry:" + code)
// The entry code of a confirmed place at its current revision ({code, revision}), shown again as often as it is asked: its digest
// is written at the first issue of a revision (a revoked code's next revision, or the first), and a code made another way (random
// before follow-up 1, the nested digest of follow-up 1) is replaced by the next revision's. With an action (EraTicketShown) the showing is recorded.
function issueCode(eventRegistrationId, actionEnumId = null, operationKey = null) {
    const found = one(REGISTRATION, {eventRegistrationId})
    if (!found || found.statusId !== "EvrConfirmed") return null
    const entryCodeKey = entryKeyOf(found.eventRegistrationOfferId)
    const row = find(REGISTRATION, {eventRegistrationId}).forUpdate(true).one()
    if (!row || row.statusId !== "EvrConfirmed" || !entryCodeKey) return null
    let revision = Math.max(Number(row.credentialRevision || 0), 1)
    let code = codeOf(entryCodeKey, eventRegistrationId, revision)
    if (!System.secretEquals(codeDigest(code), row.credentialHash)) {
        if (row.credentialHash) {
            revision += 1
            code = codeOf(entryCodeKey, eventRegistrationId, revision)
        }
        call("update#" + REGISTRATION, {
            eventRegistrationId,
            credentialHash: codeDigest(code),
            credentialRevision: revision,
            credentialDate: ec.user.nowTimestamp
        })
    }
    if (actionEnumId) record({eventRegistrationId, statusId: row.statusId, credentialRevision: revision}, actionEnumId, {operationKey})
    return {code, revision}
}
// A new code for a confirmed place (staff's reissue): the revision raised and its digest written, the earlier code revoked.
function reissueCode(eventRegistrationId, reason, operationKey = null) {
    const found = one(REGISTRATION, {eventRegistrationId})
    if (!found) return null
    const entryCodeKey = entryKeyOf(found.eventRegistrationOfferId)
    const row = find(REGISTRATION, {eventRegistrationId}).forUpdate(true).one()
    if (!row || row.statusId !== "EvrConfirmed" || !entryCodeKey) return null
    const revision = Number(row.credentialRevision || 0) + 1
    const code = codeOf(entryCodeKey, eventRegistrationId, revision)
    call("update#" + REGISTRATION, {
        eventRegistrationId,
        credentialHash: codeDigest(code),
        credentialRevision: revision,
        credentialDate: ec.user.nowTimestamp
    })
    record({eventRegistrationId, statusId: row.statusId, credentialRevision: revision}, "EraCodeReissued", {reason, operationKey})
    return {code, revision}
}
// The registration an entry code names (its digest, the current revision), for check-in (P18); null for anything else.
function registrationOfCode(code) {
    const value = text(code)
    if (!value || value.length > 64) return null
    // a derived code is "EV" and upper-case hex: one typed in lower case is the same code (a code made before follow-up 1, random
    // and mixed case, still matches exactly)
    return (
        one(REGISTRATION, {credentialHash: codeDigest(value)}) ||
        (value !== value.toUpperCase() ? one(REGISTRATION, {credentialHash: codeDigest(value.toUpperCase())}) : null) ||
        null
    )
}
// The words of the offer's current terms revision, kept once (EventRegistrationTerms).
function keepTerms(offer) {
    const termsRevision = Number(offer.termsRevision || 0)
    if (!one(TERMS, {eventRegistrationOfferId: offer.eventRegistrationOfferId, termsRevision}))
        call("create#" + TERMS, {
            eventRegistrationOfferId: offer.eventRegistrationOfferId,
            termsRevision,
            termsText: offer.termsText || null,
            cancellationTerms: offer.cancellationTerms || null,
            consentText: offer.consentText || null,
            cancelDeadlineHours: offer.cancelDeadlineHours ?? null,
            refundPercent: offer.refundPercent ?? null,
            lateCancelAllowed: offer.lateCancelAllowed || null,
            createdDate: ec.user.nowTimestamp
        })
    return termsRevision
}
const hasTerms = offer =>
    !blank(offer.termsText) || !blank(offer.cancellationTerms) || !blank(offer.consentText) || setup().hasCancelRule(offer)

// ===== the cancellation rule (follow-up 1) =====
// The rule a registration (or a reservation) accepted: its terms revision's words and rule, else the offer's now (a place that
// accepted no terms).
function ruleSourceOf(offer, termsRevision) {
    const terms =
        termsRevision != null
            ? one(TERMS, {eventRegistrationOfferId: offer.eventRegistrationOfferId, termsRevision: Number(termsRevision)})
            : null
    return terms || offer
}
// Whether an offer's occurrence is still one of its event: in a cancelled one nobody completes a registration or starts a payment and
// no one confirms a place by hand; what is left of it is cancelled (cancel#EventRegistrations). A payment already under way that
// arrives, and an order that Sales approves later, still confirm their places: these are then open as the others are, and that step
// cancels and refunds them.
function takesPlace(offer) {
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    return !!workEffort && !!setup().occurrenceOf(workEffort, ms(offer.occurrenceStart))
}
function requireOccurrence(offer) {
    if (!takesPlace(offer)) denied("OFFER_UNAVAILABLE", "This registration is not open: the event does not take place on its date any more")
}
// When the place's occurrence starts (the event's rule may have moved it), in millis.
function startOf(offer) {
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    const occurrence = workEffort ? setup().occurrenceOf(workEffort, ms(offer.occurrenceStart)) : null
    return occurrence?.start ?? ms(offer.occurrenceStart)
}
// What the rule says of cancelling a place now: {allowed, refundPercent, late}. Only a confirmed place is bound by it (one held,
// pending the organizer's approval, waitlisted or under review was never sold, so it is refunded in full); after the start nothing is
// cancelled online.
function cancelTermsOf(row, offer, at = nowMs()) {
    const startMs = startOf(offer)
    if (startMs != null && startMs <= at) return {allowed: false, refundPercent: 0, started: true}
    if (row.statusId !== "EvrConfirmed") return {allowed: true, refundPercent: 100}
    const rule = setup().cancelRuleOf(ruleSourceOf(offer, row.termsRevision))
    const deadline = rule.deadlineHours == null || startMs == null ? startMs : startMs - rule.deadlineHours * HOUR
    if (deadline == null || at < deadline) return {allowed: true, refundPercent: rule.refundPercent}
    return rule.lateAllowed ? {allowed: true, refundPercent: 0, late: true} : {allowed: false, refundPercent: 0, late: true}
}

// ===== the people =====
// The party for a typed person: by address, the address's directory party or a new person (MarketingPortal.js subscriberOf, never
// said which); with no address, a new person with the name. {partyId, contactMechId}.
// The party of a person named, with an address or none: staff's typed address names the directory party that has it; a visitor's
// (typed true: an address nobody confirmed) is a new person with it, never a directory party (SEC-PSS-61).
function personOf(name, address, typed = false) {
    const portal = () => ec.resource.script("component://mr-mantle/service/mantle/marketing/MarketingPortal.js")
    if (address) return typed ? portal().newPersonOf(address, name) : portal().subscriberOf(address, name)
    const partyId = call("create#mantle.party.Party", {partyTypeEnumId: "PtyPerson"}).partyId
    call("create#mantle.party.Person", {partyId, firstName: name || null})
    return {partyId, contactMechId: null}
}
function personInput(value, label, addressRequired) {
    const name = text(value?.name)
    const address = text(value?.email)?.toLowerCase() || null
    if (!name) denied("VALUE_INVALID[" + label + "]", "Name the " + label)
    if (name.length > limits.name) denied("VALUE_INVALID[" + label + "]", "A name has at most " + limits.name + " characters")
    if (addressRequired && !address) denied("VALUE_INVALID[" + label + "]", "Give the " + label + "'s email address")
    if (address && (address.length > limits.address || !emailPattern.test(address)))
        denied("VALUE_INVALID[" + label + "]", "Give a valid email address")
    return {name, address}
}

// ===== reserve =====
const linesOf = value =>
    (Array.isArray(value) ? value : value != null && typeof value === "object" && value.length != null ? Array.from(value) : [])
        .map(line => ({ticketTypeId: text(line?.ticketTypeId), quantity: Number(String(line?.quantity ?? "0").trim())}))
        .filter(line => line.ticketTypeId && line.quantity !== 0)
// The places a request asks for, checked against the offer under its lock, then all held or all waitlisted (or refused):
// {reservationId, replay, waitlisted}. Who asks is the caller's check; the buyer is {name, address}.
function reserve(p) {
    const lines = linesOf(p.lines)
    const requestKey = text(p.requestKey)
    if (!requestKey || !/^[A-Za-z0-9_-]{8,64}$/.test(requestKey)) denied("REQUEST_KEY_INVALID", "Reload the page and try again")
    const requestHash = lib.hash({lines, buyer: p.buyer, source: p.sourceEnumId})
    const repeat = () => {
        const earlier = one(RESERVATION, {eventRegistrationOfferId: p.eventRegistrationOfferId, requestKey})
        if (!earlier) return null
        if (earlier.requestHash !== requestHash)
            denied("OPERATION_CONFLICT", "This page was already sent with other choices; reload it")
        return {reservationId: earlier.eventReservationId, replay: true}
    }
    const first = repeat()
    if (first) return first
    const {offer, tickets} = lockOffer(p.eventRegistrationOfferId)
    const again = repeat()
    if (again) return again
    if (!offer || offer.statusId !== "EroPublished") denied("OFFER_UNAVAILABLE", "This registration is not open")
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    const occurrence = workEffort ? setup().occurrenceOf(workEffort, ms(offer.occurrenceStart)) : null
    if (!occurrence || occurrence.end <= nowMs()) denied("OFFER_UNAVAILABLE", "This registration is not open")
    const at = nowMs()
    if (p.sourceEnumId !== "ErsStaff") {
        const opens = ms(offer.opensDate)
        const closes = ms(offer.closesDate) ?? occurrence.start
        if ((opens != null && opens > at) || closes <= at) denied("OFFER_UNAVAILABLE", "Registration is not open now")
    }
    if (!lines.length) denied("VALUE_INVALID[lines]", "Choose at least one place")
    const total = lines.reduce((sum, line) => sum + line.quantity, 0)
    if (lines.some(line => !Number.isInteger(line.quantity) || line.quantity < 0) || total < 1 || total > limits.places)
        denied("VALUE_INVALID[lines]", "Choose from 1 to " + limits.places + " places")
    const byId = new Map(tickets.filter(row => lib.active(row)).map(row => [row.eventTicketTypeId, row]))
    const seen = new Set()
    for (const line of lines) {
        const ticket = byId.get(line.ticketTypeId)
        if (!ticket || seen.has(line.ticketTypeId)) denied("VALUE_INVALID[lines]", "Choose a ticket this registration offers")
        seen.add(line.ticketTypeId)
        if (p.sourceEnumId !== "ErsStaff") {
            const from = ms(ticket.salesFromDate),
                thru = ms(ticket.salesThruDate)
            if ((from != null && from > at) || (thru != null && thru <= at))
                denied("VALUE_INVALID[lines]", (ticket.ticketName || "That ticket") + " is not on sale now")
        }
        if (ticket.perOrderLimit != null && line.quantity > Number(ticket.perOrderLimit))
            denied(
                "VALUE_INVALID[lines]",
                "At most " + ticket.perOrderLimit + " " + (ticket.ticketName || "places") + " a registration"
            )
        // a paid ticket needs its price now: an unpriced product is never free
        if (!setup().priceOf(ticket, offer).priced) denied("OFFER_UNAVAILABLE", "This registration is not open")
    }
    // the seats and each ticket's places together
    const seatsLeft = Number(offer.totalSeats || 0) - setup().seatsTaken(offer.eventRegistrationOfferId)
    const fits =
        seatsLeft >= total &&
        lines.every(line => {
            const ticket = byId.get(line.ticketTypeId)
            if (ticket.capacity == null) return true
            return Number(ticket.capacity) - setup().seatsTaken(offer.eventRegistrationOfferId, ticket.eventTicketTypeId) >= line.quantity
        })
    let waitlisted = false
    if (!fits) {
        const waiting = find(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, statusId: "EvrWaitlisted"}).count()
        // the waitlist's limit counts places, never past it (P16 review)
        if (
            offer.waitlistEnabled !== "Y" ||
            (offer.waitlistLimit != null && Number(waiting) + total > Number(offer.waitlistLimit))
        )
            denied("CAPACITY_UNAVAILABLE", "There are not enough places left")
        waitlisted = true
    }
    const eventReservationId = call("create#" + RESERVATION, {
        eventRegistrationOfferId: offer.eventRegistrationOfferId,
        buyerPartyId: p.buyer.partyId,
        emailContactMechId: p.buyer.contactMechId || null,
        sourceEnumId: p.sourceEnumId || "ErsPublic",
        siteId: p.siteId || null,
        requestKey,
        requestHash,
        marketingCampaignId: p.marketingCampaignId || null,
        createdByUserId: ec.user.userId || null,
        createdDate: ec.user.nowTimestamp
    }).eventReservationId
    const holdEnd = new Date(at + Number(offer.holdMinutes || 15) * MINUTE)
    let firstPlace = true
    for (const line of lines)
        for (let index = 0; index < line.quantity; index++) {
            const values = {
                eventRegistrationOfferId: offer.eventRegistrationOfferId,
                eventTicketTypeId: line.ticketTypeId,
                eventReservationId,
                buyerPartyId: p.buyer.partyId,
                // the buyer is the first attendee until the attendees are named
                attendeePartyId: firstPlace ? p.buyer.partyId : null,
                attendeeName: firstPlace ? text(p.buyer.name) : null,
                statusId: waitlisted ? "EvrWaitlisted" : "EvrHeld",
                holdExpireDate: waitlisted ? null : holdEnd,
                waitlistDate: waitlisted ? ec.user.nowTimestamp : null,
                marketingCampaignId: p.marketingCampaignId || null,
                createdDate: ec.user.nowTimestamp
            }
            const eventRegistrationId = call("create#" + REGISTRATION, values).eventRegistrationId
            record(Object.assign({eventRegistrationId}, values), waitlisted ? "EraWaitlisted" : "EraReserved", {fromStatusId: null})
            firstPlace = false
        }
    return {reservationId: eventReservationId, replay: false, waitlisted}
}

// ===== complete =====
const placesOf = eventReservationId =>
    rows(REGISTRATION, {eventReservationId}).sort((a, b) => String(a.eventRegistrationId).localeCompare(String(b.eventRegistrationId)))
const paidOf = (row, offer) => {
    const ticket = one(TICKET, {eventTicketTypeId: row.eventTicketTypeId})
    return ticket ? !setup().priceOf(ticket, offer).free : false
}
// The questions of an offer now: its own publication while it is open, or null.
function questionsOf(offer) {
    const publication = offer.formPublicationId ? one(PUBLICATION, {formPublicationId: offer.formPublicationId}) : null
    return publication && publications().stateOf(publication) === "open" ? publication : null
}
// complete: the attendees named, the questions answered and the terms accepted for a reservation's live places, under the offer's
// lock; a free reservation (or one whose places are all free) confirmed. {reservationId, confirmed, paymentDue, replay}.
function complete(reservation, p) {
    const {offer} = lockOffer(reservation.eventRegistrationOfferId)
    const current = one(RESERVATION, {eventReservationId: reservation.eventReservationId})
    const places = placesOf(reservation.eventReservationId).filter(row => ["EvrHeld", "EvrWaitlisted"].includes(row.statusId))
    if (current.completedDate) return Object.assign({replay: true}, stateOfReservation(current, offer))
    requireOccurrence(offer)
    if (!places.length) denied("HOLD_EXPIRED", "These places are no longer held; start again")
    if (places.some(row => row.statusId === "EvrHeld" && !holdLive(row)))
        denied("HOLD_EXPIRED", "The hold on these places ended; start again")
    // the terms the visitor read: a change since is shown first
    if (hasTerms(offer)) {
        if (!p.acceptTerms) denied("VALUE_INVALID[acceptTerms]", "Accept the terms to register")
        if (!blank(p.termsRevision) && Number(p.termsRevision) !== Number(offer.termsRevision || 0))
            denied("TERMS_CHANGED", "The terms changed while you were registering; read them again")
    }
    const termsRevision = hasTerms(offer) ? keepTerms(offer) : null
    const attendees = Array.from(p.attendees || [])
    const people = places.map((row, index) =>
        personInput(attendees[index] || (index === 0 ? p.buyerAttendee : null), "attendee " + (index + 1), false)
    )
    const buyerAddress = current.emailContactMechId
        ? text(one("mantle.party.contact.ContactMech", {contactMechId: current.emailContactMechId})?.infoString)?.toLowerCase() || null
        : null
    const publication = questionsOf(offer)
    const scope = offer.questionScopeEnumId || "ErqAttendee"
    const answers = Array.from(p.answers || [])
    const requestKey = text(p.requestKey)
    if (publication && (!requestKey || !/^[A-Za-z0-9_-]{8,56}$/.test(requestKey)))
        denied("REQUEST_KEY_INVALID", "Reload the page and try again")
    places.forEach((row, index) => {
        const person = people[index]
        // the buyer stays the first attendee when the name typed is theirs and no other address than the reservation's is given; else
        // the typed person (a visitor's typed address a new person, p.typedAddresses)
        const buyerName = row.attendeeName || lib.partyName(reservation.buyerPartyId, {own: true})
        const party =
            index === 0 &&
            row.attendeePartyId &&
            (!person.address || person.address === buyerAddress) &&
            person.name.toLowerCase() === String(buyerName).toLowerCase()
                ? {partyId: row.attendeePartyId}
                : personOf(person.name, person.address, !!p.typedAddresses)
        let formResponseId = null
        if (publication && (scope === "ErqAttendee" || index === 0)) {
            const values = (scope === "ErqAttendee" ? answers[index] : answers[0]) || {}
            const accepted = publications().acceptSubmission({
                publicationId: publication.formPublicationId,
                values,
                requestKey: requestKey + "-" + index,
                partyId: party.partyId,
                siteId: offer.siteId
            })
            formResponseId = accepted.formResponseId || null
        }
        call("update#" + REGISTRATION, {
            eventRegistrationId: row.eventRegistrationId,
            attendeePartyId: party.partyId,
            attendeeName: person.name,
            termsRevision,
            formResponseId
        })
        record(row, "EraCompleted", {})
    })
    call("update#" + RESERVATION, {
        eventReservationId: reservation.eventReservationId,
        completedDate: ec.user.nowTimestamp,
        termsRevision
    })
    // a reservation with nothing to pay confirms at once, its places still held under the lock, when its buyer's address is
    // known to be the buyer's (buyerKnown: a verified account's own party); else it stays held until the receipt's link,
    // mailed to that address, confirms it (confirmFree, SEC-PSS-88)
    const held = places.filter(row => row.statusId === "EvrHeld")
    const due = held.some(row => paidOf(row, offer))
    if (held.length && !due && buyerKnown(current))
        confirmPlaces(
            held.map(row => row.eventRegistrationId),
            "Free registration"
        )
    notices().afterCommit("receipt", reservation.eventReservationId)
    return Object.assign(
        {replay: false},
        stateOfReservation(one(RESERVATION, {eventReservationId: reservation.eventReservationId}), offer)
    )
}
// Whether a reservation's buyer address is known to be the buyer's: one staff entered (ErsStaff, staff vouch for it), or a
// verified account's own party with the reservation's address (a signed-in buyer's own).
function buyerKnown(reservation) {
    if (reservation.sourceEnumId === "ErsStaff") return true
    const address = reservation.emailContactMechId
        ? text(one("mantle.party.contact.ContactMech", {contactMechId: reservation.emailContactMechId})?.infoString)?.toLowerCase()
        : null
    if (!address || !reservation.buyerPartyId) return false
    return rows("moqui.security.UserAccount", {partyId: reservation.buyerPartyId}).some(account =>
        rows("moqui.security.public.VerifiedAddress", {userId: account.userId}).some(
            row => !!row.verifiedDate && text(row.emailAddress)?.toLowerCase() === address
        )
    )
}
// A completed free reservation's held places confirmed once its buyer's address confirmed it (the receipt's link, mailed there;
// SEC-PSS-88), under the offer's lock; one with a place to pay, or whose holds ended, is left as it is. The places confirmed.
function confirmFree(eventReservationId) {
    const reservation = one(RESERVATION, {eventReservationId})
    if (!reservation?.completedDate) return []
    const {offer} = lockOffer(reservation.eventRegistrationOfferId)
    const held = placesOf(eventReservationId).filter(row => row.statusId === "EvrHeld" && holdLive(row))
    if (!held.length || held.some(row => paidOf(row, offer)) || !takesPlace(offer)) return []
    return confirmPlaces(
        held.map(row => row.eventRegistrationId),
        "Free registration: the buyer's address confirmed"
    )
}
// Places confirmed (from held, pending or review), each once; its ticket notice queued. The capacity is the caller's: a held or
// pending place has its seat, and a place given from review is checked by confirm#Registration.
function confirmPlaces(registrationIds, reason) {
    const confirmed = []
    for (const eventRegistrationId of registrationIds) {
        const row = find(REGISTRATION, {eventRegistrationId}).forUpdate(true).one()
        if (!row || !["EvrHeld", "EvrPending", "EvrReview"].includes(row.statusId)) continue
        move(row, "EvrConfirmed", "EraConfirmed", {confirmedDate: ec.user.nowTimestamp, holdExpireDate: null}, reason)
        confirmed.push(eventRegistrationId)
    }
    for (const eventRegistrationId of confirmed) notices().afterCommit("ticket", eventRegistrationId)
    return confirmed
}
// The reservation's state for its pages: {reservationId, state, confirmed, paymentDue, holdEndsMs}.
function stateOfReservation(reservation, offer) {
    const places = placesOf(reservation.eventReservationId)
    const live = places.filter(row => LIVE_STATES.includes(row.statusId))
    const held = places.filter(holdLive)
    const state = live.some(row => row.statusId === "EvrReview")
        ? "review"
        : live.length && live.every(row => row.statusId === "EvrConfirmed")
          ? "confirmed"
          : live.some(row => row.statusId === "EvrPending")
            ? "pending"
            : held.length
              ? "held"
              : live.some(row => row.statusId === "EvrWaitlisted")
                ? "waitlisted"
                : places.some(row => row.statusId === "EvrCancelled")
                  ? "cancelled"
                  : "expired"
    return {
        reservationId: reservation.eventReservationId,
        state,
        completed: !!reservation.completedDate,
        paymentDue: state === "held" && !!reservation.completedDate && held.some(row => paidOf(row, offer)),
        // completed and free, held until the receipt's link confirms the buyer's address (confirmFree)
        addressToConfirm: state === "held" && !!reservation.completedDate && !held.some(row => paidOf(row, offer)),
        holdEndsMs: held.length ? Math.min(...held.map(row => ms(row.holdExpireDate) ?? Infinity)) : null
    }
}

// ===== cancel and the waitlist =====
// Places cancelled once under the offer's lock: each live place's seat released, its entry code revoked, a paid place's refund
// handed to Accounting after the commit; then the waitlist offered and the order cancelled when none of its places is left.
// percentOf(row, offer) gives each paid place's refund percentage (the caller's decision: the rule, 100, or staff's); none: 100.
// eventCancelled: cancelled because their event was (EventRegistrationsCalledOff.js), which each place keeps.
function cancelPlaces(registrationIds, reason, operationKey = null, percentOf = null, eventCancelled = false) {
    const byOffer = new Map()
    for (const eventRegistrationId of registrationIds) {
        const row = one(REGISTRATION, {eventRegistrationId})
        if (row) byOffer.set(row.eventRegistrationOfferId, [...(byOffer.get(row.eventRegistrationOfferId) || []), eventRegistrationId])
    }
    const cancelled = []
    const refunds = []
    const orders = new Set()
    for (const [eventRegistrationOfferId, ids] of byOffer) {
        const {offer} = lockOffer(eventRegistrationOfferId)
        for (const eventRegistrationId of ids) {
            const row = find(REGISTRATION, {eventRegistrationId}).forUpdate(true).one()
            if (!row || !LIVE_STATES.includes(row.statusId)) continue
            const paid = payments().paidFor(row)
            const refundPercent = paid ? (percentOf ? percentOf(row, offer) : 100) : null
            move(
                row,
                "EvrCancelled",
                "EraCancelled",
                {
                    cancelledDate: ec.user.nowTimestamp,
                    cancelReason: reason ? String(reason).slice(0, limits.reason) : null,
                    holdExpireDate: null,
                    credentialHash: null,
                    credentialRevision: row.credentialHash ? Number(row.credentialRevision || 0) + 1 : row.credentialRevision,
                    refundStatusId: paid ? "ErfRequested" : row.refundStatusId || null,
                    refundPercent,
                    eventCancelled: eventCancelled ? "Y" : null
                },
                reason
            )
            if (operationKey) record(row, "EraCancelled", {operationKey, toStatusId: "EvrCancelled"})
            if (paid) {
                record(row, "EraRefundRequested", {fromStatusId: "EvrCancelled", toStatusId: "EvrCancelled"})
                refunds.push(eventRegistrationId)
            }
            if (row.orderId) orders.add(row.orderId)
            cancelled.push(eventRegistrationId)
        }
    }
    if (cancelled.length) {
        for (const eventRegistrationOfferId of byOffer.keys())
            ec.service
                .special()
                .name("mantle.work.EventRegistrationServices.offer#WaitlistPlaces")
                .parameters({eventRegistrationOfferId})
                .registerOnCommit()
        for (const eventRegistrationId of refunds) payments().refundAfterCommit(eventRegistrationId)
        for (const orderId of orders) payments().cancelOrderIfEmpty(orderId)
        for (const eventRegistrationId of cancelled) notices().afterCommit("cancelled", eventRegistrationId)
    }
    return cancelled
}
// The first waiting reservations that fit, offered in waitlist order with a hold of their own (the offer's hold minutes), each its
// notice. A reservation's waiting places are offered together, as they were reserved together and one payment pays for them (P17
// review: a reservation split by the waitlist could pay for its first places only and never for the rest); one too large for what is
// free waits and no later one passes it. A completed reservation with nothing to pay is confirmed at once (no one is left to confirm
// a free place it already answered for).
function offerWaitlist(eventRegistrationOfferId) {
    const {offer, tickets} = lockOffer(eventRegistrationOfferId)
    if (!offer || offer.statusId !== "EroPublished") return {offered: 0}
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    const occurrence = workEffort ? setup().occurrenceOf(workEffort, ms(offer.occurrenceStart)) : null
    if (!occurrence || occurrence.start <= nowMs()) return {offered: 0}
    const byId = new Map(tickets.map(row => [row.eventTicketTypeId, row]))
    const waiting = Array.from(
        find(REGISTRATION, {eventRegistrationOfferId, statusId: "EvrWaitlisted"})
            .orderBy("waitlistDate")
            .orderBy("eventRegistrationId")
            .limit(200)
            .list()
    )
    const groups = new Map()
    for (const row of waiting) {
        const groupKey = row.eventReservationId || row.eventRegistrationId
        groups.set(groupKey, [...(groups.get(groupKey) || []), row])
    }
    const offered = []
    let confirmed = 0
    for (const group of groups.values()) {
        if (group.some(row => !byId.get(row.eventTicketTypeId) || !lib.active(byId.get(row.eventTicketTypeId)))) continue
        const seatsLeft = Number(offer.totalSeats || 0) - setup().seatsTaken(eventRegistrationOfferId)
        if (seatsLeft < group.length) break
        const perTicket = {}
        for (const row of group) perTicket[row.eventTicketTypeId] = (perTicket[row.eventTicketTypeId] || 0) + 1
        const ticketsFit = Object.entries(perTicket).every(([eventTicketTypeId, count]) => {
            const ticket = byId.get(eventTicketTypeId)
            return (
                ticket.capacity == null ||
                Number(ticket.capacity) - setup().seatsTaken(eventRegistrationOfferId, eventTicketTypeId) >= count
            )
        })
        if (!ticketsFit) break
        const holdExpireDate = new Date(nowMs() + Number(offer.holdMinutes || 15) * MINUTE)
        for (const row of group) move(row, "EvrHeld", "EraOffered", {holdExpireDate})
        const reservation = group[0].eventReservationId ? one(RESERVATION, {eventReservationId: group[0].eventReservationId}) : null
        const ids = group.map(row => row.eventRegistrationId)
        const free = !!reservation?.completedDate && !group.some(row => paidOf(row, offer))
        // a completed free one confirms at once when its buyer is a verified account's own party; another's waits, held, for the
        // receipt's link mailed to its buyer's address (SEC-PSS-88)
        if (free && buyerKnown(reservation)) confirmed += confirmPlaces(ids, "A place from the waitlist").length
        else if (free) notices().afterCommit("receipt", reservation.eventReservationId, "offered-" + nowMs())
        else offered.push(...ids)
    }
    for (const eventRegistrationId of offered) notices().afterCommit("offered", eventRegistrationId)
    return {offered: offered.length + confirmed}
}
// The holds that ended, expired once each (their seat is already free to the count), then each offer's waitlist offered.
function expireHolds(p) {
    const ended = Array.from(
        find(REGISTRATION, {statusId: "EvrHeld"})
            .condition("holdExpireDate", "less-equals", ec.user.nowTimestamp)
            .orderBy("holdExpireDate")
            .limit(Number(p.limit || 500))
            .list()
    )
    const offers = new Set()
    let expired = 0
    for (const candidate of ended) {
        try {
            ec.transaction.runRequireNew(null, "Expire registration hold " + candidate.eventRegistrationId, () => {
                lockOffer(candidate.eventRegistrationOfferId)
                const row = find(REGISTRATION, {eventRegistrationId: candidate.eventRegistrationId}).forUpdate(true).one()
                if (!row || row.statusId !== "EvrHeld" || holdLive(row)) return
                move(row, "EvrExpired", "EraExpired", {})
                expired++
                offers.add(row.eventRegistrationOfferId)
            })
        } catch (error) {
            ec.logger.error(
                "Registration " +
                    candidate.eventRegistrationId +
                    " hold not expired: " +
                    String(error?.message || error).split("\n")[0]
            )
        }
    }
    // the waiting places of an occurrence that has started end; each offer with free seats offers its waitlist
    const published = Array.from(find(OFFER, {statusId: "EroPublished"}).limit(500).list())
    let offered = 0
    for (const offer of published) {
        try {
            if ((ms(offer.occurrenceStart) ?? Infinity) <= nowMs()) {
                ec.transaction.runRequireNew(null, "End the waitlist of " + offer.eventRegistrationOfferId, () => {
                    for (const row of rows(REGISTRATION, {
                        eventRegistrationOfferId: offer.eventRegistrationOfferId,
                        statusId: "EvrWaitlisted"
                    }))
                        move(row, "EvrExpired", "EraExpired", {}, "The event started")
                })
                continue
            }
            if (!find(REGISTRATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, statusId: "EvrWaitlisted"}).count())
                continue
            ec.transaction.runRequireNew(null, "Offer the waitlist of " + offer.eventRegistrationOfferId, () => {
                offered += offerWaitlist(offer.eventRegistrationOfferId).offered
            })
        } catch (error) {
            ec.logger.error(
                "Registration offer " +
                    offer.eventRegistrationOfferId +
                    " waitlist: " +
                    String(error?.message || error).split("\n")[0]
            )
        }
    }
    return {expired, offered, offers: offers.size}
}

// ===== the order's status (the SECA on OrderHeader) =====
// An order of registrations approved: its pending places confirmed once; cancelled or rejected: its live places cancelled once,
// each paid place's refund handed to Accounting.
function handleOrderStatus(p) {
    const orderId = text(p.orderId)
    if (!orderId) return {}
    const places = rows(REGISTRATION, {orderId})
    if (!places.length) return {}
    if (p.statusId === "OrderApproved") {
        lockOffer(places[0].eventRegistrationOfferId)
        // a place whose payment was applied (pending); a held one only while its hold lasts and its payment is received (P17
        // review: an approval never seats an unpaid place or one whose hold ended)
        const ids = places
            .filter(
                row => row.statusId === "EvrPending" || (row.statusId === "EvrHeld" && holdLive(row) && payments().paidFor(row))
            )
            .map(row => row.eventRegistrationId)
        return {confirmed: confirmPlaces(ids, "The order was approved").length}
    }
    if (["OrderCancelled", "OrderRejected"].includes(p.statusId)) {
        const ids = places.filter(row => LIVE_STATES.includes(row.statusId)).map(row => row.eventRegistrationId)
        return {cancelled: cancelPlaces(ids, "The order was cancelled").length}
    }
    return {}
}

// ===== views =====
function ticketName(eventTicketTypeId) {
    return eventTicketTypeId ? one(TICKET, {eventTicketTypeId})?.ticketName || eventTicketTypeId : ""
}
function placeView(row, offer, options = {}) {
    const attendee = row.attendeePartyId
    return {
        registrationId: row.eventRegistrationId,
        reservationId: row.eventReservationId || "",
        attendeePartyId: options.internal ? attendee || "" : undefined,
        attendeeName: attendee ? partyName(attendee) : L("Not named yet"),
        ticketTypeId: row.eventTicketTypeId || "",
        ticketName: ticketName(row.eventTicketTypeId),
        statusId: row.statusId,
        stateText: L(stateTexts[row.statusId] || row.statusId),
        stateColor: stateColors[row.statusId] || "grey-7",
        holdEndsText: holdLive(row) && row.holdExpireDate ? lib.dateText(row.holdExpireDate) : "",
        paid: options.internal ? payments().paidFor(row) : undefined,
        refundText: row.refundStatusId ? statusText(row.refundStatusId) : "",
        hasCode: row.statusId === "EvrConfirmed",
        answered: !!row.formResponseId
    }
}
// find#Registrations: an offer's (or an event's offers') registrations of the caller's organizations, by state, ticket and a name
// or address of the attendee or buyer, a page at a time.
function findRegistrations(p) {
    const userScope = manageScope()
    let offerIds = []
    if (!blank(p.eventRegistrationOfferId)) offerIds = [offerOf(userScope, p.eventRegistrationOfferId).eventRegistrationOfferId]
    else if (!blank(p.workEffortId)) {
        offerIds = rows(OFFER, {workEffortId: text(p.workEffortId)})
            .filter(offer => marketingAccess.covers(userScope, offer.organizationPartyId))
            .map(offer => offer.eventRegistrationOfferId)
        if (!offerIds.length) denied("RECORD_UNAVAILABLE", "Event " + p.workEffortId + " is not available")
    } else {
        const organizationIds = marketingAccess.organizationIds(userScope)
        offerIds = Array.from(
            find(OFFER)
                .condition("organizationPartyId", "in", organizationIds.length ? organizationIds : ["_NONE_"])
                .selectField("eventRegistrationOfferId")
                .limit(limits.find)
                .list()
        ).map(row => row.eventRegistrationOfferId)
    }
    if (!offerIds.length) return Object.assign({canEnter: true}, lib.pageList([], p, "registrationList"))
    let query = find(REGISTRATION).condition("eventRegistrationOfferId", "in", offerIds)
    // open: every state a cancellation ends
    if (p.statusId === "open") query = query.condition("statusId", "in", LIVE_STATES)
    else if (!blank(p.statusId)) query = query.condition("statusId", text(p.statusId))
    if (!blank(p.ticketTypeId)) query = query.condition("eventTicketTypeId", text(p.ticketTypeId))
    const term = text(p.term)
    if (term) {
        const cf = ec.entity.conditionFactory
        const matched = Array.from(
            find("mantle.party.Person")
                .condition(
                    cf.makeCondition(
                        [
                            cf.makeCondition("firstName", "like", "%" + term + "%").ignoreCase(),
                            cf.makeCondition("lastName", "like", "%" + term + "%").ignoreCase()
                        ],
                        "or"
                    )
                )
                .selectField("partyId")
                .limit(500)
                .list()
        ).map(row => row.partyId)
        const byAddress = Array.from(
            find("mantle.party.contact.PartyContactMechInfo")
                .condition("contactMechTypeEnumId", "CmtEmailAddress")
                .condition(cf.makeCondition("infoString", "like", "%" + term + "%").ignoreCase())
                .selectField("partyId")
                .limit(500)
                .list()
        ).map(row => row.partyId)
        const ids = [...new Set([...matched, ...byAddress, term])]
        query = query.condition(
            cf.makeCondition(
                [
                    cf.makeCondition("attendeePartyId", "in", ids),
                    cf.makeCondition("buyerPartyId", "in", ids),
                    cf.makeCondition("eventRegistrationId", "equals", term)
                ],
                "or"
            )
        )
    }
    const offers = new Map()
    const offerOfRow = id => {
        if (!offers.has(id)) offers.set(id, one(OFFER, {eventRegistrationOfferId: id}))
        return offers.get(id)
    }
    const found = Array.from(query.orderBy("-createdDate").limit(limits.find).list())
    const checkIns = new Map()
    for (let index = 0; index < found.length; index += 200) {
        const ids = found.slice(index, index + 200).map(row => row.eventRegistrationId)
        for (const row of find(ATTENDANCE).condition("eventRegistrationId", "in", ids).list())
            checkIns.set(row.eventRegistrationId, row.checkInDate)
    }
    const list = found.map(row => {
        const offer = offerOfRow(row.eventRegistrationOfferId)
        return Object.assign(placeView(row, offer, {internal: true}), {
            buyerName: partyName(row.buyerPartyId),
            offerTitle: offer?.publicTitle || "",
            occurrenceText: offer ? lib.dateText(offer.occurrenceStart) : "",
            createdText: lib.dateText(row.createdDate),
            checkInText: lib.dateText(checkIns.get(row.eventRegistrationId)),
            paymentText: payments().paymentText(row),
            revision: ms(row.lastUpdatedStamp)
        })
    })
    return Object.assign({canEnter: true}, lib.pageList(list, p, "registrationList"))
}
// get#Registration: one registration for an events manager of its organization: its attendee and buyer, the offer and occurrence, the
// ticket, its state and hold, the terms it accepted (their words at that revision), its order and payment, the refund, its answers'
// response, its actions (attendance, corrections), and what may be done.
function getRegistration(p) {
    const userScope = manageScope()
    const {row, offer} = registrationOf(userScope, p.registrationId)
    const reservation = row.eventReservationId ? one(RESERVATION, {eventReservationId: row.eventReservationId}) : null
    const terms =
        row.termsRevision != null
            ? one(TERMS, {eventRegistrationOfferId: offer.eventRegistrationOfferId, termsRevision: Number(row.termsRevision)})
            : null
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    const actions = Array.from(
        find(ACTION, {eventRegistrationId: row.eventRegistrationId}).orderBy("-actionDate").orderBy("-eventRegistrationActionId").limit(100).list()
    ).map(action => ({
        actionId: action.eventRegistrationActionId,
        actionText: enumText(action.actionEnumId),
        actionEnumId: action.actionEnumId,
        fromText: action.fromStatusId ? L(stateTexts[action.fromStatusId] || action.fromStatusId) : "",
        toText: action.toStatusId ? L(stateTexts[action.toStatusId] || action.toStatusId) : "",
        credentialRevision: action.credentialRevision,
        reason: action.reason || "",
        actorText: action.actorUserId ? userText(action.actorUserId) : L("System or visitor"),
        whenText: lib.dateText(action.actionDate)
    }))
    const live = LIVE_STATES.includes(row.statusId)
    return {
        registration: Object.assign(placeView(row, offer, {internal: true}), {
            buyerPartyId: row.buyerPartyId || "",
            buyerName: partyName(row.buyerPartyId),
            workEffortId: offer.workEffortId,
            eventName: workEffort?.workEffortName || offer.workEffortId,
            eventRegistrationOfferId: offer.eventRegistrationOfferId,
            offerTitle: offer.publicTitle || "",
            occurrenceText: lib.dateText(offer.occurrenceStart),
            organizationPartyId: offer.organizationPartyId,
            sourceText: reservation ? enumText(reservation.sourceEnumId) : "",
            createdText: lib.dateText(row.createdDate),
            confirmedText: lib.dateText(row.confirmedDate),
            cancelledText: lib.dateText(row.cancelledDate),
            cancelReason: row.cancelReason || "",
            termsRevision: row.termsRevision,
            termsText: terms?.termsText || "",
            cancellationTerms: terms?.cancellationTerms || "",
            cancelRuleText: setup().cancelRuleText(terms || offer),
            consentText: terms?.consentText || "",
            refundPercent: row.refundPercent == null ? null : Number(toDecimal(row.refundPercent).toString()),
            orderId: row.orderId || "",
            paymentText: payments().paymentText(row),
            formResponseId: row.formResponseId || "",
            credentialRevision: row.credentialRevision,
            credentialText: row.credentialHash
                ? L("Entry code") + " " + row.credentialRevision + " " + L("issued") + " " + lib.dateText(row.credentialDate)
                : row.statusId === "EvrConfirmed"
                  ? L("No entry code issued yet")
                  : "",
            marketingCampaignId: row.marketingCampaignId || "",
            revision: ms(row.lastUpdatedStamp)
        }),
        actions,
        canCancel: live,
        canCorrect: live && row.statusId !== "EvrReview",
        canReissue: row.statusId === "EvrConfirmed",
        // what the accepted terms give a cancellation now (staff may set another percentage with a reason)
        termsRefundPercent: live ? (cancelTermsOf(row, offer).started ? 0 : cancelTermsOf(row, offer).refundPercent) : null,
        canConfirm:
            (row.statusId === "EvrHeld" && !payments().paidFor(row) && !paidOf(row, offer)) || row.statusId === "EvrReview",
        canNotify: ["EvrConfirmed", "EvrPending", "EvrWaitlisted"].includes(row.statusId)
    }
}
function requireRevision(row, expectedRevision) {
    if (blank(expectedRevision)) denied("REVISION_REQUIRED", "Name the revision of the registration you read")
    if (ms(expectedRevision) !== ms(row.lastUpdatedStamp))
        denied(
            "STALE_REVISION",
            "The registration changed since it was read; review it again (revision " + ms(row.lastUpdatedStamp) + ")"
        )
}

// ===== staff services =====
// reserve#Registration (StaffRegistration): places on a published offer of the caller's organizations for a buyer typed by name and
// address (the same holds as a visitor's, the window aside), held or waitlisted; the request key's repeat answers the first.
function reserveRegistration(p) {
    const userScope = manageScope()
    const offer = offerOf(userScope, p.eventRegistrationOfferId)
    const buyer = personInput({name: p.buyerName, email: p.buyerEmail}, "buyer", true)
    const reservedBefore = text(p.requestKey)
        ? one(RESERVATION, {eventRegistrationOfferId: offer.eventRegistrationOfferId, requestKey: text(p.requestKey)})
        : null
    const party = reservedBefore
        ? {partyId: reservedBefore.buyerPartyId, contactMechId: reservedBefore.emailContactMechId}
        : personOf(buyer.name, buyer.address)
    let marketingCampaignId = null
    if (!blank(p.marketingCampaignId)) {
        const campaign = one("mantle.marketing.campaign.MarketingCampaign", {marketingCampaignId: text(p.marketingCampaignId)})
        if (!campaign || campaign.organizationPartyId !== offer.organizationPartyId)
            denied("VALUE_INVALID[marketingCampaignId]", "Choose a campaign of the offer's organization")
        marketingCampaignId = campaign.marketingCampaignId
    }
    const lines = linesOf(p.lines).length ? p.lines : [{ticketTypeId: p.ticketTypeId, quantity: p.quantity || 1}]
    const out = reserve({
        eventRegistrationOfferId: offer.eventRegistrationOfferId,
        lines,
        buyer: Object.assign({}, party, {name: buyer.name}),
        requestKey: p.requestKey,
        sourceEnumId: "ErsStaff",
        siteId: offer.siteId,
        marketingCampaignId
    })
    const reservation = one(RESERVATION, {eventReservationId: out.reservationId})
    return Object.assign(
        {registrationIds: placesOf(out.reservationId).map(row => row.eventRegistrationId)},
        stateOfReservation(reservation, offer),
        {
            replay: out.replay
        }
    )
}
// confirm#Registration (StaffRegistration): a held free place confirmed by staff, or a place paid after its hold ended given a seat
// where one is free now; a place with something to pay is never confirmed without its payment (no payment is invented).
function confirmRegistration(p) {
    const userScope = manageScope()
    const {row: found, offer} = registrationOf(userScope, p.registrationId)
    lockOffer(offer.eventRegistrationOfferId)
    const row = one(REGISTRATION, {eventRegistrationId: found.eventRegistrationId})
    requireRevision(row, p.expectedRevision)
    if (row.statusId === "EvrConfirmed") return {registrationId: row.eventRegistrationId, statusId: row.statusId}
    if (setup().isCalledOff(one(WORK_EFFORT, {workEffortId: offer.workEffortId}), offer))
        denied("EVENT_CANCELLED", "The event is cancelled: cancel its registrations instead")
    if (row.statusId === "EvrHeld") {
        if (!holdLive(row)) denied("HOLD_EXPIRED", "The hold ended; reserve again")
        if (paidOf(row, offer) && !payments().paidFor(row))
            denied("PAYMENT_REQUIRED", "A paid place is confirmed by its payment")
    } else if (row.statusId === "EvrReview") {
        // the places its payment paid for are seated together, where seats are free for all of them now; then its order is placed
        // and the order's approval confirms them, as any paid place's
        const reviewed = row.paymentId ? rows(REGISTRATION, {paymentId: row.paymentId, statusId: "EvrReview"}) : [row]
        const seatsLeft = Number(offer.totalSeats || 0) - setup().seatsTaken(offer.eventRegistrationOfferId)
        const perTicket = {}
        for (const place of reviewed) perTicket[place.eventTicketTypeId] = (perTicket[place.eventTicketTypeId] || 0) + 1
        const ticketsFit = Object.entries(perTicket).every(([eventTicketTypeId, count]) => {
            const ticket = one(TICKET, {eventTicketTypeId})
            return (
                ticket?.capacity == null ||
                Number(ticket.capacity) - setup().seatsTaken(offer.eventRegistrationOfferId, eventTicketTypeId) >= count
            )
        })
        if (seatsLeft < reviewed.length || !ticketsFit)
            denied("CAPACITY_UNAVAILABLE", "No seats are free for its places; refund it instead")
        payments().seatReviewed(reviewed.map(place => place.eventRegistrationId))
        return {registrationId: row.eventRegistrationId, statusId: "EvrPending"}
    } else denied("STATUS_INVALID", "Only a held or a paid-after-its-hold place is confirmed here")
    const reason = text(p.reason) || (row.statusId === "EvrReview" ? "A seat given after review" : "Confirmed by staff")
    confirmPlaces([row.eventRegistrationId], reason)
    return {registrationId: row.eventRegistrationId, statusId: "EvrConfirmed"}
}
// A refund percentage a staff member names (0 to 100, at most two decimals), or null when none is named.
function percentInput(value) {
    if (blank(value)) return null
    const percent = Number(String(value).trim())
    if (!Number.isFinite(percent) || percent < 0 || percent > 100 || Number(percent.toFixed(2)) !== percent)
        denied("VALUE_INVALID[refundPercent]", "The refund is a percentage from 0 to 100, at most two decimals")
    return percent
}
// Staff's refund for a paid place: the accepted terms' rule as a buyer cancelling now would have it (after the deadline nothing,
// whether or not a buyer could still cancel online), or the percentage staff name; one that differs from the rule's is an override,
// recorded with the reason (EraRefundOverride; follow-up 1).
function staffPercentOf(named, reason) {
    return (row, offer) => {
        const terms = cancelTermsOf(row, offer)
        const byTerms = terms.started ? 0 : terms.refundPercent
        if (named == null || named === byTerms) return byTerms
        record(row, "EraRefundOverride", {
            reason: (L("Refund") + " " + named + "% " + L("instead of the terms'") + " " + byTerms + "%: " + reason).slice(
                0,
                limits.reason
            )
        })
        return named
    }
}
// cancel#Registration (RegistrationChange): a live place cancelled at the revision read, with its reason; its seat released once, its
// code revoked and a paid place's refund handed to Accounting (pending until the provider's result), by the accepted terms' rule or
// the percentage staff name (an override, recorded with the reason). Staff may cancel after the rule's deadline and after the start.
function cancelRegistration(p) {
    const userScope = manageScope()
    const {row} = registrationOf(userScope, p.registrationId)
    if (!LIVE_STATES.includes(row.statusId))
        denied("STATUS_INVALID", "This registration is already " + L(stateTexts[row.statusId] || row.statusId).toLowerCase())
    requireRevision(row, p.expectedRevision)
    const reason = text(p.reason)
    if (!reason) denied("VALUE_INVALID[reason]", "Give the reason for the cancellation")
    const named = percentInput(p.refundPercent)
    cancelPlaces(
        [row.eventRegistrationId],
        reason + " (" + (ec.user.username || ec.user.userId) + ")",
        null,
        staffPercentOf(named, reason)
    )
    const after = one(REGISTRATION, {eventRegistrationId: row.eventRegistrationId})
    return {
        registrationId: row.eventRegistrationId,
        statusId: after.statusId,
        refundStatusId: after.refundStatusId || null,
        refundPercent: after.refundPercent == null ? null : Number(toDecimal(after.refundPercent).toString())
    }
}
// reissue#RegistrationCode (RegistrationDetail): a new entry code for a confirmed place at the revision read, with its reason (a lost
// or shared ticket): the code's revision raised, the earlier code revoked, the new one sent in a ticket notice (follow-up 1).
function reissueRegistrationCode(p) {
    const userScope = manageScope()
    const {row} = registrationOf(userScope, p.registrationId)
    requireRevision(row, p.expectedRevision)
    if (row.statusId !== "EvrConfirmed") denied("STATUS_INVALID", "Only a confirmed place has an entry code")
    const reason = text(p.reason)
    if (!reason) denied("VALUE_INVALID[reason]", "Give the reason for the new code")
    const issued = reissueCode(row.eventRegistrationId, reason + " (" + (ec.user.username || ec.user.userId) + ")")
    if (!issued) denied("STATUS_INVALID", "Only a confirmed place has an entry code")
    notices().afterCommit("ticket", row.eventRegistrationId, "reissue-" + issued.revision)
    return {registrationId: row.eventRegistrationId, credentialRevision: issued.revision}
}
// correct#Registration (RegistrationChange): a correction of the attendee's name or address, or a substitution by another person, with
// its reason; the old attendee's entry code is revoked and a confirmed place's new code goes to the new attendee. Check-in history
// stays as it was.
function correctRegistration(p) {
    const userScope = manageScope()
    const {row: found, offer} = registrationOf(userScope, p.registrationId)
    lockOffer(offer.eventRegistrationOfferId)
    const row = find(REGISTRATION, {eventRegistrationId: found.eventRegistrationId}).forUpdate(true).one()
    requireRevision(row, p.expectedRevision)
    if (!LIVE_STATES.includes(row.statusId) || row.statusId === "EvrReview")
        denied("STATUS_INVALID", "Only a live place is corrected")
    const reason = text(p.reason)
    if (!reason) denied("VALUE_INVALID[reason]", "Give the reason for the correction")
    const person = personInput({name: p.attendeeName, email: p.attendeeEmail}, "attendee", false)
    const party = personOf(person.name, person.address)
    const substituted = party.partyId !== row.attendeePartyId
    call("update#" + REGISTRATION, {
        eventRegistrationId: row.eventRegistrationId,
        attendeePartyId: party.partyId,
        attendeeName: person.name,
        credentialHash: null,
        credentialRevision: row.credentialHash ? Number(row.credentialRevision || 0) + 1 : row.credentialRevision
    })
    record(row, substituted ? "EraSubstituted" : "EraCorrected", {
        // a history kept for others to read: a personal contact by its ID, whoever writes it
        reason: reason + (substituted ? " (was " + lib.partyName(row.attendeePartyId, {stored: true}) + ")" : ""),
        credentialRevision: row.credentialHash ? Number(row.credentialRevision || 0) + 1 : row.credentialRevision
    })
    // the new revision's code in a ticket of its own (a key apart from the first ticket's, which the ledger keeps once)
    if (row.statusId === "EvrConfirmed") notices().afterCommit("ticket", row.eventRegistrationId, "corrected-" + nowMs())
    return {registrationId: row.eventRegistrationId, substituted}
}
// change#Registrations (RegistrationBatch): cancel or notify again each of the selected registrations of the caller's organizations,
// each in a transaction of its own with its result; one that fails is named and the rest go on.
function changeRegistrations(p) {
    const userScope = manageScope()
    const action = text(p.action)
    if (!["cancel", "notify"].includes(action)) denied("ACTION_INVALID", "Cancel or notify")
    const reason = text(p.reason)
    if (action === "cancel" && !reason) denied("VALUE_INVALID[reason]", "Give the reason for the cancellation")
    const named = action === "cancel" ? percentInput(p.refundPercent) : null
    const ids = [
        ...new Set(
            Array.from(p.registrationIds || [])
                .map(text)
                .filter(Boolean)
        )
    ].slice(0, limits.batch)
    if (!ids.length) denied("VALUE_INVALID[registrationIds]", "Select the registrations")
    const results = []
    for (const eventRegistrationId of ids) {
        try {
            ec.transaction.runRequireNew(null, "Registration " + eventRegistrationId + " " + action, () => {
                const {row} = registrationOf(userScope, eventRegistrationId)
                if (action === "cancel") {
                    if (!LIVE_STATES.includes(row.statusId)) {
                        results.push({registrationId: eventRegistrationId, outcome: "skipped", message: L("Not live")})
                        return
                    }
                    cancelPlaces(
                        [eventRegistrationId],
                        reason + " (" + (ec.user.username || ec.user.userId) + ")",
                        null,
                        staffPercentOf(named, reason)
                    )
                    results.push({registrationId: eventRegistrationId, outcome: "cancelled", message: ""})
                } else {
                    const kind =
                        row.statusId === "EvrConfirmed"
                            ? "ticket"
                            : ["EvrPending", "EvrWaitlisted"].includes(row.statusId)
                              ? "status"
                              : null
                    if (!kind) {
                        results.push({registrationId: eventRegistrationId, outcome: "skipped", message: L("Nothing to send")})
                        return
                    }
                    notices().afterCommit(kind, eventRegistrationId, "again-" + nowMs())
                    record(row, "EraNotified", {reason})
                    results.push({registrationId: eventRegistrationId, outcome: "notified", message: ""})
                }
            })
        } catch (error) {
            const message = String(error?.message || error).split("\n")[0]
            ec.logger.warn("Registration " + eventRegistrationId + " " + action + ": " + message)
            results.push({registrationId: eventRegistrationId, outcome: "failed", message})
        }
    }
    return {
        results,
        changed: results.filter(result => ["cancelled", "notified"].includes(result.outcome)).length,
        failed: results.filter(result => result.outcome === "failed").length
    }
}
// check#RegistrationAccess (Chatter and RecordFiles): an events manager of the offer's organization; nobody else, whatever the
// entity filters and authorization.
function checkRegistrationAccess(p) {
    try {
        const userScope = marketingAccess.scope()
        if (!userScope.capabilities.eventManage) return {recordVisible: false}
        const row = blank(p.registrationId) ? null : one(REGISTRATION, {eventRegistrationId: text(p.registrationId)})
        const offer = row ? one(OFFER, {eventRegistrationOfferId: row.eventRegistrationOfferId}) : null
        return {recordVisible: !!offer && marketingAccess.covers(userScope, offer.organizationPartyId)}
    } catch (error) {
        ec.message.clearErrors()
        return {recordVisible: false}
    }
}
// create#EventRegistrationContent (RecordFiles): a file kept on a registration the caller manages.
function createRegistrationContent(p) {
    const userScope = manageScope()
    const {row} = registrationOf(userScope, p.registrationId)
    if (!p.contentFile) denied("FILE_REQUIRED", "Choose a registration file")
    const files = ec.resource.script('component://mr-mantle/service/mantle/record/RecordContent.js')
    const registrationContentId = files.create("mantle.work.registration.EventRegistration", row.eventRegistrationId, {
        contentTypeEnumId: text(p.contentTypeEnumId) || "RctDocument",
        contentFile: p.contentFile,
        description: text(p.description)
    })
    return {registrationContentId}
}

// The reservation of the scope (by its offer's organization).
function reservationOf(userScope, eventReservationId) {
    const row = blank(eventReservationId) ? null : one(RESERVATION, {eventReservationId: text(eventReservationId)})
    const offer = row ? one(OFFER, {eventRegistrationOfferId: row.eventRegistrationOfferId}) : null
    if (!row || !offer || !marketingAccess.covers(userScope, offer.organizationPartyId))
        denied("RECORD_UNAVAILABLE", "Reservation " + (eventReservationId || "") + " is not available")
    return {row, offer}
}
const listParam = value =>
    typeof value === "string"
        ? lib.json(value, [])
        : Array.isArray(value) || (value != null && value.length != null)
          ? Array.from(value)
          : []
// complete#Registration (StaffRegistration): a staff entry's attendees, answers and the terms accepted on the buyer's behalf, as a
// visitor's; a free reservation confirms.
function completeRegistrationStaff(p) {
    const userScope = manageScope()
    const {row} = reservationOf(userScope, p.reservationId)
    const out = complete(row, {
        attendees: listParam(p.attendees),
        answers: listParam(p.answers),
        acceptTerms: p.acceptTerms === true || ["Y", "true", "on"].includes(String(p.acceptTerms ?? "")),
        termsRevision: p.termsRevision,
        requestKey: p.requestKey
    })
    return Object.assign({registrationIds: placesOf(row.eventReservationId).map(place => place.eventRegistrationId)}, out)
}
// start#RegistrationPayment (E's thin wrapper over Accounting's coordinator, X9): the hosted payment of a staff entry's held places,
// whose provider page the buyer is sent to; the same attempt answered again on a repeat.
function startPaymentStaff(p) {
    const userScope = manageScope()
    const {row} = reservationOf(userScope, p.reservationId)
    const out = payments().startPayment(row.eventReservationId)
    delete out.returnKey
    return out
}

const operations = {
    completeRegistrationStaff,
    startPaymentStaff,
    findRegistrations,
    getRegistration,
    reserveRegistration,
    confirmRegistration,
    cancelRegistration,
    reissueRegistrationCode,
    correctRegistration,
    changeRegistrations,
    checkRegistrationAccess,
    createRegistrationContent,
    expireHolds,
    offerWaitlist: p => offerWaitlist(text(p.eventRegistrationOfferId)),
    handleOrderStatus
}
;({
    LIVE_STATES,
    stateTexts,
    stateColors,
    limits,
    holdLive,
    occupies,
    requireOccurrence,
    lockOffer,
    record,
    move,
    reserve,
    complete,
    confirmFree,
    confirmPlaces,
    cancelPlaces,
    placesOf,
    paidOf,
    questionsOf,
    stateOfReservation,
    issueCode,
    reissueCode,
    registrationOfCode,
    cancelTermsOf,
    percentInput,
    staffPercentOf,
    ruleSourceOf,
    personOf,
    personInput,
    partyName,
    ticketName,
    hasTerms,
    execute(op, parameters) {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown event registration operation " + op)
        const wasDisabled = ec.artifactExecution.disableAuthz()
        try {
            return operations[op](parameters || {})
        } finally {
            if (!wasDisabled) ec.artifactExecution.enableAuthz()
        }
    }
})
