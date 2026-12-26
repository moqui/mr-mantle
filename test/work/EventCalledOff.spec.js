// The registrations of a cancelled event (mantle.work.EventRegistrationServices find#CalledOffRegistrations, cancel#EventRegistrations;
// EventRegistrationsCalledOff.js): cancelling an event in the calendar changes no registration; an events manager of its organization
// then cancels every open one and refunds what was paid in full, whatever the terms give, or by the part named; one that fails is named
// and the rest go on, and a second run takes only it, with no second refund or message; a payment that arrives after it is refunded, or
// leaves its place open for the step to be run again; of a recurring event only the cancelled dates count; an event restored brings no
// registration back and says so. Nothing is sent: the messages are asserted in the queue. Standalone: a spec-local organization, users,
// site, sending profile, test gateway, tax authority, tickets and events.
// Run: ./moq test mr-mantle --spec EventCalledOff
const lib = ec.resource.script("component://mr-mantle/test/marketing/MarketingSpecLib.js")
const {make, row, rows, signIn, system, organization, user, as} = lib
const E = "mantle.work.EventRegistrationServices."
const EVENTS = "mantle.work.EventServices."
const R = "mantle.work.registration.EventRegistration"
const PAYMENT = "mantle.account.payment.Payment"
const T = "mantle.account.PaymentTestServices."
const capture = ec.factory.getTool("MailCapture")
const prefix = "MKCO"
const org = prefix + "_ORG",
    otherOrg = prefix + "_ORG_B",
    site = prefix + "_SITE",
    gateway = prefix + "_HOSTED",
    seat = prefix + "_SEAT"
const dayMs = 86400000
// a whole minute, some days ahead
const start = Math.floor(Date.now() / 60000) * 60000 + 5 * dayMs
const users = {}
const ids = {}
let keys = 0
const code = out => (/([A-Z][A-Z0-9_]+)/.exec(out.refusal || "") || [])[1] || ""
const states = registrationIds => registrationIds.map(id => row(R, {eventRegistrationId: id}).statusId).join()
const refunds = registrationIds => registrationIds.map(id => row(R, {eventRegistrationId: id}).refundStatusId).join()

// an event with a published offer for each occurrence start: a paid ticket (T0) and a free one (T1)
function eventFor(key, seats, {starts = [start], rrule = null, offer = {}} = {}) {
    const workEffortId = prefix + "_EV_" + key
    make("mantle.work.effort.WorkEffort", {
        workEffortId,
        workEffortTypeEnumId: "WetEvent",
        workEffortName: "Spec event " + key,
        statusId: "WeInPlanning",
        ownerPartyId: users.organizer,
        estimatedStartDate: new Date(starts[0]),
        estimatedCompletionDate: new Date(starts[0] + 2 * 3600000)
    })
    if (rrule) make("mantle.work.effort.WorkEffortRecurrence", {workEffortId, rrule, timeZone: "UTC"})
    make("mantle.work.registration.RegistrationEvent", {workEffortId, organizationPartyId: org, createdDate: new Date()})
    const offers = starts.map((occurrence, index) => {
        const eventRegistrationOfferId = prefix + "_OF_" + key + index
        make(
            "mantle.work.registration.EventRegistrationOffer",
            Object.assign(
                {
                    eventRegistrationOfferId,
                    workEffortId,
                    occurrenceStart: new Date(occurrence),
                    occurrenceEnd: new Date(occurrence + 2 * 3600000),
                    organizationPartyId: org,
                    statusId: "EroPublished",
                    publicTitle: "Spec offer " + key + index,
                    timeZone: "UTC",
                    siteId: site,
                    totalSeats: seats,
                    holdMinutes: 15,
                    waitlistEnabled: "Y",
                    questionScopeEnumId: "ErqAttendee",
                    offerRevision: 1,
                    termsRevision: 0,
                    publishedDate: new Date()
                },
                offer
            )
        )
        ;[{priceSourceEnumId: "EtpProduct", productId: seat}, {priceSourceEnumId: "EtpFree"}].forEach((ticket, number) =>
            make(
                "mantle.work.registration.EventTicketType",
                Object.assign(
                    {
                        eventTicketTypeId: eventRegistrationOfferId + "_T" + number,
                        eventRegistrationOfferId,
                        ticketName: "Ticket " + number,
                        sequenceNum: number,
                        fromDate: new Date(Date.now() - dayMs)
                    },
                    ticket
                )
            )
        )
        return eventRegistrationOfferId
    })
    return {workEffortId, offers, offerId: offers[0]}
}
const manager = (service, parameters) => as(users.manager, service, parameters)
function must(out) {
    if (out.refusal) throw new Error(out.refusal)
    return out
}
// places entered by staff and completed: a free ticket's are confirmed, a paid one's wait for the payment; {reservationId, registrationIds}
function enter(eventRegistrationOfferId, ticket, quantity, completed = true) {
    const name = "Guest " + ++keys
    const made = must(
        manager(E + "reserve#Registration", {
            eventRegistrationOfferId,
            ticketTypeId: eventRegistrationOfferId + "_T" + ticket,
            quantity,
            buyerName: name,
            buyerEmail: "guest" + keys + "@mkco.example.test",
            requestKey: prefix + "key" + keys + "x" + Math.floor(Math.random() * 1e9)
        })
    )
    if (completed && made.state === "held")
        must(
            manager(E + "complete#Registration", {
                reservationId: made.reservationId,
                attendees: Array.from({length: quantity}, (_, index) => ({name: name + "-" + index})),
                acceptTerms: true
            })
        )
    return {reservationId: made.reservationId, registrationIds: Array.from(made.registrationIds)}
}
const startPayment = entered => must(manager(E + "start#RegistrationPayment", {reservationId: entered.reservationId}))
// the provider says a payment is still out, until it is made to say that it arrived
const provider = service =>
    call("update#mantle.account.method.PaymentGatewayConfig", {paymentGatewayConfigId: gateway, detailsServiceName: T + service})
const paymentArrives = entered =>
    system(() => {
        provider("alwaysApprove#PaymentDetails")
        call(E + "refresh#RegistrationPayment", {reservationId: entered.reservationId})
        provider("alwaysPending#PaymentDetails")
    })
const paymentOf = entered =>
    row(PAYMENT, {
        paymentId: row("mantle.work.registration.EventReservation", {eventReservationId: entered.reservationId}).paymentId
    })
// paid, confirmed by the order's approval, and the payment taken by its invoice
function paid(eventRegistrationOfferId, quantity) {
    const entered = enter(eventRegistrationOfferId, 0, quantity)
    startPayment(entered)
    paymentArrives(entered)
    waitFor(() => paymentOf(entered).statusId === "PmntDelivered")
    return entered
}
const cancelInCalendar = (workEffortId, parameters = {}) =>
    must(as(users.organizer, EVENTS + "cancel#EventOccurrence", {workEffortId, ...parameters}))
const restoreInCalendar = (workEffortId, instanceStart) =>
    must(as(users.organizer, EVENTS + "restore#EventOccurrence", {workEffortId, instanceStart}))
const step = (workEffortId, parameters = {}) =>
    manager(E + "cancel#EventRegistrations", {workEffortId, reason: "The hall is closed", ...parameters})
function waitFor(read, millis = 5000) {
    const end = Date.now() + millis
    let value = read()
    while (!value && Date.now() < end) {
        sleep(20)
        value = read()
    }
    return value
}
const calledOff = workEffortId => Array.from(must(manager(E + "find#CalledOffRegistrations", {workEffortId})).calledOffList)
const refundsMade = entered => rows(PAYMENT, {refundForPaymentId: paymentOf(entered).paymentId})
const messages = eventRegistrationId =>
    rows("mantle.party.MessageDelivery", {eventKey: "evreg-cancelled:" + eventRegistrationId + ":EvrCancelled"}).length
const setOrder = (entered, statusId) =>
    system(() => call("update#mantle.order.OrderHeader", {orderId: paymentOf(entered).orderId, statusId}))
const total = list => list.reduce((sum, item) => sum.add(toDecimal(item.amount)), toDecimal(0))

spec({
    setupSpec() {
        capture.enable()
        system(() => {
            organization(org, "Called off")
            organization(otherOrg, "Called off B")
            make("mantle.ledger.config.PartyAcctgPreference", {organizationPartyId: org, baseCurrencyUomId: "USD"})
            call("mantle.ledger.LedgerServices.store#OrganizationSwitches", {
                organizationPartyId: org,
                settings: {taxGatewayConfigId: "LOCAL"},
                changeReason: "Spec gateway"
            })
            call("mantle.party.ContactServices.store#PartyContactInfo", {
                partyId: org,
                postalContactMechPurposeId: "PostalShippingOrigin",
                address1: "1 Event St",
                city: "Orem",
                stateProvinceGeoId: "USA_UT",
                postalCode: "84057",
                countryGeoId: "USA"
            })
            make("moqui.basic.email.EmailServer", {
                emailServerId: prefix + "_RELAY",
                smtpHost: "relay.mkco.example.test",
                smtpPort: "9"
            })
            make("mantle.public.PublicSite", {
                siteId: site,
                ownerPartyId: org,
                name: "Called off site",
                statusId: "PsiPublished",
                registrationModeEnumId: "PrmClosed",
                locale: "en",
                timeZone: "UTC",
                policyRevision: 1,
                generation: 1
            })
            make("mantle.public.PublicSiteHost", {hostname: "mkco.example.test", siteId: site, canonical: "Y"})
            make("mantle.public.PublicSiteApp", {
                siteId: site,
                appMountId: "marketing",
                appCode: "marketing",
                pathPrefix: "/marketing",
                disabled: "N",
                targetId: org
            })
            make("moqui.basic.email.EmailAccount", {
                emailAccountId: site + "_BOUNCES",
                accountKindEnumId: "EakHosted",
                emailAddress: "bounces@bounce.mkco.example.test",
                statusId: "EasActive"
            })
            make("mantle.party.MessageSendingProfile", {
                messageSendingProfileId: site + "_PROFILE",
                organizationPartyId: org,
                profileName: "Notices",
                channelEnumId: "MdcEmail",
                emailServerId: prefix + "_RELAY",
                fromAddress: "events@mkco.example.test",
                purposeEnumId: "MtpTransactional",
                trackingPolicyEnumId: "MtrNone",
                bounceDomain: "bounce.mkco.example.test",
                fromDate: new Date(Date.now() - dayMs)
            })
            make("mantle.account.method.PaymentGatewayConfig", {
                paymentGatewayConfigId: gateway,
                paymentGatewayTypeEnumId: "PgtTest",
                description: "Called off test gateway",
                authorizeServiceName: T + "hostedAuthorize#PaymentAuthorization",
                captureServiceName: T + "alwaysApprove#PaymentCapture",
                releaseServiceName: T + "alwaysApprove#PaymentRelease",
                refundServiceName: T + "alwaysApprove#PaymentRefund",
                detailsServiceName: T + "alwaysPending#PaymentDetails"
            })
            make("mantle.account.method.PaymentGatewayOrganization", {
                organizationPartyId: org,
                paymentGatewayConfigId: gateway,
                fromDate: 0,
                disabled: "N"
            })
            make("mantle.product.Product", {
                productId: seat,
                productName: "Spec seat",
                productTypeEnumId: "PtService",
                ownerPartyId: org
            })
            make("mantle.product.ProductPrice", {
                productId: seat,
                pricePurposeEnumId: "PppPurchase",
                priceTypeEnumId: "PptCurrent",
                fromDate: 0,
                minQuantity: 1,
                price: "40.00",
                priceUomId: "USD"
            })
            // who edits the event in the calendar has no right in Marketing
            users.organizer = user(prefix, "organizer", [org], [])
            // terms by which a buyer who cancels now gets nothing back
            ids.whole = eventFor("WHOLE", 4, {offer: {cancelDeadlineHours: 240, refundPercent: 50, lateCancelAllowed: "N"}})
            ids.late = eventFor("LATE", 5)
            ids.guard = eventFor("GUARD", 5)
            ids.series = eventFor("SERIES", 5, {
                starts: [0, 7, 14, 21].map(days => start + days * dayMs),
                rrule: "FREQ=WEEKLY;COUNT=6"
            })
            users.manager = user(prefix, "manager", [org], ["MARKETING_VIEW", "MARKETING_EVENT_MANAGE"])
            users.reader = user(prefix, "reader", [org], ["MARKETING_VIEW"])
            users.other = user(prefix, "other", [otherOrg], ["MARKETING_VIEW", "MARKETING_EVENT_MANAGE"])
        })
    },
    cleanupSpec() {
        capture.reset()
        login("john.doe")
    }
})

feature(
    "a cancelled event: every open registration cancelled and refunded in full, a failing one named, a second run only the rest",
    {
        when() {
            const {workEffortId, offerId} = ids.whole
            const bought = paid(offerId, 2)
            const unpaid = enter(offerId, 0, 1)
            startPayment(unpaid)
            const free = enter(offerId, 1, 1)
            const waiting = enter(offerId, 1, 1)
            const all = [bought, unpaid, free, waiting].flatMap(entered => entered.registrationIds)
            const before = states(all)
            const tooEarly = step(workEffortId)
            cancelInCalendar(workEffortId)
            const afterCalendar = states(all)
            // a seat that comes free in a cancelled event goes to no one
            must(
                manager(E + "change#Registrations", {
                    action: "cancel",
                    registrationIds: free.registrationIds,
                    reason: "Asked by phone"
                })
            )
            system(() => call(E + "run#RegistrationHolds", {}))
            const stillWaiting = states(waiting.registrationIds)
            const found = calledOff(workEffortId)[0]
            const refused = {
                reader: as(users.reader, E + "cancel#EventRegistrations", {workEffortId, reason: "Spec"}),
                other: as(users.other, E + "cancel#EventRegistrations", {workEffortId, reason: "Spec"}),
                noReason: step(workEffortId, {reason: ""})
            }
            // the order of the unpaid one is being changed: it cannot be cancelled now
            setOrder(unpaid, "OrderBeingChanged")
            const first = step(workEffortId)
            const afterFirst = states(all)
            setOrder(unpaid, "OrderOpen")
            const left = calledOff(workEffortId)[0]
            const second = step(workEffortId)
            const third = step(workEffortId)
            waitFor(() => refunds(bought.registrationIds) === "ErfRefunded,ErfRefunded" && all.every(id => messages(id)))
            const refundTotal = total(refundsMade(bought))
            const refundCount = refundsMade(bought).length
            // the payment that was out arrives now
            paymentArrives(unpaid)
            waitFor(() => refunds(unpaid.registrationIds) === "ErfRefunded")
            return {
                before,
                tooEarly,
                afterCalendar,
                stillWaiting,
                found,
                refused,
                first,
                afterFirst,
                left,
                second,
                third,
                refundTotal,
                refundCount,
                all,
                unpaid,
                bought
            }
        },
        then(r) {
            r.before == "EvrConfirmed,EvrConfirmed,EvrHeld,EvrConfirmed,EvrWaitlisted"
            code(r.tooEarly) == "EVENT_NOT_CANCELLED"
            r.afterCalendar == r.before
            r.stillWaiting == "EvrWaitlisted"
            r.found.kind == "event" && r.found.openCount == 4 && r.found.paidCount == 2 && r.found.paidText == "$80.00"
            code(r.refused.reader) == "PERMISSION_DENIED"
            code(r.refused.other) == "RECORD_UNAVAILABLE"
            code(r.refused.noReason) == "VALUE_INVALID"
            r.first.refusal == "" && r.first.cancelledCount == 3 && r.first.refundCount == 2
            r.first.failedCount == 1 && r.first.leftCount == 1
            r.first.failures[0].registrationId == r.unpaid.registrationIds[0] && r.first.failures[0].name.startsWith("Guest")
            r.afterFirst == "EvrCancelled,EvrCancelled,EvrHeld,EvrCancelled,EvrCancelled"
            r.left.openCount == 1 && r.left.cancelledCount == 3
            r.second.cancelledCount == 1 && r.second.refundCount == 0 && r.second.leftCount == 0
            r.third.cancelledCount == 0 && r.third.failedCount == 0
            r.refundCount == 2 && r.refundTotal.eq(toDecimal("80.00"))
            r.all.every(id => messages(id) == 1)
            states(r.unpaid.registrationIds) == "EvrCancelled"
            // the part the terms did not give is on the record, with who asked and why
            rows("mantle.work.registration.EventRegistrationAction", {
                eventRegistrationId: r.bought.registrationIds[0],
                actionEnumId: "EraRefundOverride"
            }).length == 1
        }
    }
)

feature(
    "a payment that arrives after its hold ended leaves the place open, and the step run again refunds it; a lower part refunds that",
    {
        when() {
            const {workEffortId, offerId} = ids.late
            const bought = paid(offerId, 1)
            const slow = enter(offerId, 0, 1)
            startPayment(slow)
            system(() => {
                call("update#" + R, {eventRegistrationId: slow.registrationIds[0], holdExpireDate: new Date(Date.now() - 60000)})
                call(E + "run#RegistrationHolds", {})
            })
            cancelInCalendar(workEffortId)
            const first = step(workEffortId, {refundPercent: "25"})
            const beforePayment = states(slow.registrationIds)
            paymentArrives(slow)
            const afterPayment = states(slow.registrationIds)
            const open = calledOff(workEffortId)[0]
            const second = step(workEffortId)
            waitFor(() => refunds(slow.registrationIds.concat(bought.registrationIds)) === "ErfRefunded,ErfRefunded")
            return {first, beforePayment, afterPayment, open, second, refundTotal: total(refundsMade(bought)), slow}
        },
        then(r) {
            r.first.cancelledCount == 1 && r.first.leftCount == 0
            r.beforePayment == "EvrExpired"
            r.afterPayment == "EvrReview"
            r.open.openCount == 1 && r.open.paidCount == 1
            r.second.cancelledCount == 1 && r.second.refundCount == 1
            states(r.slow.registrationIds) == "EvrCancelled"
            r.refundTotal.eq(toDecimal("10.00"))
        }
    }
)

feature(
    "of a recurring event only the cancelled dates count; a date after the series' end only when named; a restore brings none back",
    {
        when() {
            const {workEffortId, offers} = ids.series
            const entered = offers.map(offerId => enter(offerId, 1, 1).registrationIds[0])
            // a date as its organizer's calendar names it, in their own zone
            const day = index => {
                signIn(users.organizer)
                return ec.l10n.format(new Date(start + index * 7 * dayMs), "yyyy-MM-dd HH:mm")
            }
            cancelInCalendar(workEffortId, {scope: "this", instanceStart: day(1)})
            // no ticket is sent for the date alone that is cancelled
            must(manager(E + "change#Registrations", {action: "notify", registrationIds: [entered[1]]}))
            const ticket = waitFor(() =>
                rows("mantle.party.MessageDelivery", {
                    recipientPartyId: row(R, {eventRegistrationId: entered[1]}).buyerPartyId
                }).find(
                    delivery =>
                        delivery.eventKey.startsWith("evreg-ticket:" + entered[1] + ":again-") &&
                        delivery.statusId !== "MdsQueued"
                )
            )
            cancelInCalendar(workEffortId, {scope: "following", instanceStart: day(3)})
            const kinds = calledOff(workEffortId).map(found => found.kind + found.openCount)
            const live = step(workEffortId, {eventRegistrationOfferId: offers[0]})
            const certain = step(workEffortId)
            const afterCertain = states(entered)
            const named = step(workEffortId, {eventRegistrationOfferId: offers[3]})
            const afterNamed = states(entered)
            const restored = restoreInCalendar(workEffortId, day(1))
            // a date nobody's registration was cancelled with says nothing of them
            cancelInCalendar(workEffortId, {scope: "this", instanceStart: day(2)})
            const waiting = calledOff(workEffortId).filter(found => found.openCount).length
            const untouched = restoreInCalendar(workEffortId, day(2))
            return {
                ticket,
                kinds,
                live,
                certain,
                afterCertain,
                named,
                afterNamed,
                restored,
                untouched,
                waiting,
                afterRestore: states(entered)
            }
        },
        then(r) {
            r.ticket.statusId == "MdsSuppressed" && r.ticket.lastError == "The event is cancelled"
            r.kinds.join() == "occurrence1,ended1"
            code(r.live) == "EVENT_NOT_CANCELLED"
            r.certain.cancelledCount == 1
            r.afterCertain == "EvrConfirmed,EvrCancelled,EvrConfirmed,EvrConfirmed"
            r.named.cancelledCount == 1
            r.afterNamed == "EvrConfirmed,EvrCancelled,EvrConfirmed,EvrCancelled"
            r.restored.message.includes("stay cancelled")
            !r.untouched.message.includes("stay cancelled")
            r.waiting == 1
            r.afterRestore == r.afterNamed
        }
    }
)

feature("nothing of a cancelled event is completed, paid or confirmed; Home and Today tell its events managers what is open", {
    when() {
        const {workEffortId, offerId} = ids.guard
        const started = enter(offerId, 1, 1, false)
        const unpaid = enter(offerId, 0, 1)
        const waitingAt = () => ({
            home: Array.from(must(manager("mantle.marketing.MarketingWorkspaceServices.get#Attention", {})).rows).filter(
                found => found.recordId === workEffortId
            ),
            today: Array.from(must(manager("mantle.marketing.MarketingWorkspaceServices.get#TodayItems", {})).items).filter(
                found => found.recordId === workEffortId
            )
        })
        const before = waitingAt()
        cancelInCalendar(workEffortId)
        const complete = manager(E + "complete#Registration", {
            reservationId: started.reservationId,
            attendees: [{name: "Too late"}],
            acceptTerms: true
        })
        const pay = manager(E + "start#RegistrationPayment", {reservationId: unpaid.reservationId})
        const registrationId = started.registrationIds[0]
        const confirm = manager(E + "confirm#Registration", {
            registrationId,
            expectedRevision: must(manager(E + "get#Registration", {registrationId})).registration.revision
        })
        const open = waitingAt()
        const reader = Array.from(must(as(users.reader, "mantle.marketing.MarketingWorkspaceServices.get#Attention", {})).rows)
        must(step(workEffortId))
        return {before, complete, pay, confirm, open, reader, after: waitingAt()}
    },
    then(r) {
        r.before.home.length == 0 && r.before.today.length == 0
        code(r.complete) == "OFFER_UNAVAILABLE"
        code(r.pay) == "OFFER_UNAVAILABLE"
        code(r.confirm) == "EVENT_CANCELLED"
        r.open.home.length == 1 && r.open.home[0].reason == "Cancelled: 2 registrations are still open"
        r.open.home[0].route == "marketingRegistrations" && r.open.home[0].recordParameter == "workEffortId"
        r.open.today.length == 1
        !r.reader.some(found => found.sourceKey == "calledOff")
        r.after.home.length == 0 && r.after.today.length == 0
    }
})
