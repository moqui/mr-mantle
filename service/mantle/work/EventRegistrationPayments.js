// Event registrations: the ticket order, its payment and refunds (mantle.work.EventRegistrationServices, E of IronStone Marketing design
// §14.2; design §9 RegistrationSetup's order rules, §13 Register's RegistrationPayment; impl-marketing P17, F28-F30; X1, X9). CC0 1.0
// Universal plus Grant of Patent License.
//
// - The ticket order is a native sales order of the offer's organization to the buyer (purpose OrpEventRegistration): storeless by
//   default, taxed by X1 through the organization's own gateway (calculate#OrderSalesTax, at the event's place or else the
//   organization's own address), or a store order of the store the offer names (its tax and promotions). One line per paid place,
//   the ticket product at its own price (get#ProductPrice, never an amount of Marketing's).
// - start#RegistrationPayment: for a completed reservation whose places are held, the order made once and a promised card payment
//   of its total with Accounting's typed attempt (PaymentAttempts.js, purpose eventRegistration), committed before the provider is
//   asked; then authorize#SinglePayment with the attempt's operation key and the canonical return address, in a transaction
//   holding only the payment. A second start answers the same attempt (no second order, payment or seat); a declined or cancelled
//   one is replaced by a new payment of the same order while the hold lasts.
// - The verified result, never the browser's return: the attempt's state is looked up (bounded) and applied under the offer's lock.
//   Approved while every place of it is still held: its places pending (held with no end), then place#Order once in a transaction
//   of its own, whose placement SECA runs autoApprove#Order: with the seller's Sales approval setting off and no pre-approval
//   warning the order is approved at once, and the order's approval confirms the places (EventRegistrationPlaces.js
//   handleOrderStatus); otherwise the order waits in Sales' Awaiting approval with its places pending. Approved after a place's
//   hold ended: no seat is taken and the places are left for review (paid, unallocated), the order never placed. Declined or
//   cancelled: the payment cancelled, the places still held until their hold ends.
// - The capture is Accounting's (follow-up 1; §4 Nov 15, the user's call): once a ticket order's approval commits it is invoiced
//   through create#FulfillmentInvoice, whose payment application (apply#OrderPaymentsToInvoice) captures the authorized payment, as
//   Shop's digital lines and Sales' recurring orders are billed; once per order part, under the part's lock. A place cancelled
//   before the approval is left off the invoice and its share refunded from the capture.
// - A refund is Accounting's: a cancelled paid place's refund is handed to the payment services after the commit (release of an
//   authorization once none of its places is left, else refund#SinglePayment of the place's line and its tax once captured, at the
//   percentage decided at its cancellation: the accepted terms' rule, 100 for a place never confirmed, or staff's), each with an
//   operation key of the registration, and shown pending until the provider's result; a failed one is Accounting's to finish
//   (ErfFailed), never retried blind.
// - The visitor key (Marketing follow-up 5): Register's payment start may carry the frontend's first-party visitor key, as Shop's
//   submit does since follow-up 4; only its digest is kept with the ticket order (OrderHeader.marketingVisitorKeyHash), and only
//   where Marketing would keep the key on an event (MarketingTracking.js checkoutVisitorKeyHash: the seller's policy or the buyer's
//   tracking consent, never a buyer who withdrew it, a key not of the cookie's form dropped), read again in the placement's
//   transaction before place#Order (keepOrderVisitorKey), so Marketing's attribution of a ticket order paid through a remote frontend
//   finds the visitor's events. The key is not part of the start's identity (a repeat answers the same attempt and changes nothing)
//   and never a reason to refuse it.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const places = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrationPlaces.js")
const setup = () => ec.resource.script("component://mr-mantle/service/mantle/work/EventRegistrations.js")
const attempts = () => ec.resource.script("component://mr-mantle/service/mantle/account/PaymentAttempts.js")
const gatewaySends = () => ec.resource.script("component://mr-mantle/service/mantle/account/GatewaySends.js")
const apps = () => ec.resource.script("component://mr-mantle/service/mantle/public/PublicApps.js")
const marketingTracking = () => ec.resource.script("component://mr-mantle/service/mantle/marketing/MarketingTracking.js")
const {find, one, rows, call, denied, ms} = lib

const OFFER = "mantle.work.registration.EventRegistrationOffer"
const TICKET = "mantle.work.registration.EventTicketType"
const REGISTRATION = "mantle.work.registration.EventRegistration"
const RESERVATION = "mantle.work.registration.EventReservation"
const WORK_EFFORT = "mantle.work.effort.WorkEffort"
const P = "mantle.account.payment.Payment"
const R = "mantle.account.method.PaymentGatewayResponse"
const approvedStatuses = ["PmntAuthorized", "PmntDelivered", "PmntConfirmed"]
const placedStatuses = ["OrderPlaced", "OrderProcessing", "OrderApproved", "OrderSent", "OrderCompleted", "OrderHold"]
const addressPurposes = ["PostalShippingOrigin", "PostalPrimary", "PostalBilling", "PostalAddress"]
const limits = {lookupEveryMs: 2000, placementTries: 5, batch: 200}

const {blank, textOrNull: text, dec} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const nowMs = () => Number(ms(ec.user.nowTimestamp))
const L = words => ec.l10n.localize(words)
const moneyText = (amount, currencyUomId) => ec.l10n.formatCurrency(dec(amount), currencyUomId)
const roundMoney = (amount, currencyUomId) =>
    currencyUomId ? dec(ec.l10n.roundCurrency(amount, currencyUomId)) : dec(amount).setScale(2, "HALF_UP")

// A unit of work in a transaction of its own, so no provider is asked while the offer or order is locked: {result} or {error}.
function step(label, work) {
    ec.message.pushErrors()
    try {
        let result = null
        ec.transaction.runRequireNew(null, label, () => {
            result = work()
            if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
        })
        return {result: result || {}}
    } catch (error) {
        return {
            error: String(error?.message || error)
                .split("\n")[0]
                .replace(/^(?:Error: )+/, ""),
            reason: lib.reasonCode(error)
        }
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
    }
}

// ===== what a place has paid =====
const paymentOf = row => (row?.paymentId ? one(P, {paymentId: row.paymentId}) : null)
// Whether a place's payment was received (authorized or taken).
const paidFor = row => approvedStatuses.includes(paymentOf(row)?.statusId)
// A place's share of its order: its line and that line's tax, or zero for a free place. A line whose quantity a cancellation of the
// order took to zero counts what was billed of it (follow-up 1: an invoiced order's last place).
function shareOf(row) {
    if (!row.orderId || !row.orderItemSeqId) return dec(0)
    const lines = rows("mantle.order.OrderItem", {orderId: row.orderId})
    const quantityOf = line => {
        const quantity = dec(line.quantity ?? 1)
        if (!quantity.isZero()) return quantity
        return rows("mantle.order.OrderItemBilling", {orderId: line.orderId, orderItemSeqId: line.orderItemSeqId}).reduce(
            (sum, billing) => sum.add(dec(billing.quantity)),
            dec(0)
        )
    }
    return lines
        .filter(line => line.orderItemSeqId === row.orderItemSeqId || line.parentItemSeqId === row.orderItemSeqId)
        .reduce((sum, line) => sum.add(quantityOf(line).multiply(dec(line.unitAmount))), dec(0))
}
// What a set of places have paid, together: how many are paid, and their shares by currency as text. Their payments and order lines
// are read a chunk at a time, for an event with many places.
function openAmounts(registrations) {
    const byId = (entityName, field, ids, visit) => {
        for (let index = 0; index < ids.length; index += 200)
            for (const row of find(entityName)
                .condition(field, "in", ids.slice(index, index + 200))
                .list())
                visit(row)
    }
    const distinct = field => [...new Set(registrations.map(row => row[field]).filter(Boolean))]
    const payments = new Map()
    byId(P, "paymentId", distinct("paymentId"), row => payments.set(row.paymentId, row))
    const paid = registrations.filter(row => approvedStatuses.includes(payments.get(row.paymentId)?.statusId))
    const lines = new Map()
    byId("mantle.order.OrderItem", "orderId", [...new Set(paid.map(row => row.orderId).filter(Boolean))], line => {
        for (const seqId of new Set([line.orderItemSeqId, line.parentItemSeqId].filter(Boolean))) {
            const key = line.orderId + ":" + seqId
            lines.set(key, (lines.get(key) || dec(0)).add(dec(line.quantity ?? 1).multiply(dec(line.unitAmount))))
        }
    })
    const totals = new Map()
    for (const row of paid) {
        const currencyUomId = payments.get(row.paymentId).amountUomId
        const share = lines.get(row.orderId + ":" + row.orderItemSeqId) || dec(0)
        totals.set(currencyUomId, (totals.get(currencyUomId) || dec(0)).add(share))
    }
    return {
        paidCount: paid.length,
        paidText: [...totals].map(([currencyUomId, sum]) => moneyText(sum, currencyUomId)).join(" + ")
    }
}
function paymentText(row) {
    const payment = paymentOf(row)
    if (!payment)
        return row.orderItemSeqId || places().paidOf(row, one(OFFER, {eventRegistrationOfferId: row.eventRegistrationOfferId}))
            ? L("Not paid")
            : L("Free")
    const state = attempts().stateOf(payment)
    const words =
        {
            approved: L("Paid"),
            pending: L("Payment pending"),
            unknown: L("Payment outcome unknown"),
            declined: L("Declined"),
            cancelled: L("Cancelled"),
            failed: L("Failed")
        }[state] || state
    return words + " · " + moneyText(payment.amount, payment.amountUomId)
}

// ===== the order =====
// The address a ticket is taxed at: the event's place (its facility's postal address), else the organization's own.
function taxAddressOf(offer) {
    const workEffort = one(WORK_EFFORT, {workEffortId: offer.workEffortId})
    if (workEffort?.facilityId) {
        const facilityAddress = rows("mantle.facility.FacilityContactMech", {facilityId: workEffort.facilityId})
            .filter(row => lib.active(row) && addressPurposes.includes(row.contactMechPurposeId))
            .sort((a, b) => addressPurposes.indexOf(a.contactMechPurposeId) - addressPurposes.indexOf(b.contactMechPurposeId))[0]
        if (facilityAddress) return facilityAddress.contactMechId
    }
    const own = rows("mantle.party.contact.PartyContactMech", {partyId: offer.organizationPartyId})
        .filter(row => lib.active(row) && addressPurposes.includes(row.contactMechPurposeId))
        .sort((a, b) => addressPurposes.indexOf(a.contactMechPurposeId) - addressPurposes.indexOf(b.contactMechPurposeId))[0]
    return own ? own.contactMechId : null
}
// The order of a reservation's held places, made once (its lines at the tickets' prices now, its tax by its gateway): {orderId,
// orderPartSeqId, total, currencyUomId}.
function orderOf(reservation, offer, held) {
    let orderId = reservation.orderId
    let order = orderId ? one("mantle.order.OrderHeader", {orderId}) : null
    if (order && order.statusId !== "OrderOpen") denied("ORDER_PLACED", "This registration's order is placed already")
    const prices = held.map(row => ({
        row,
        price: setup().priceOf(one(TICKET, {eventTicketTypeId: row.eventTicketTypeId}), offer)
    }))
    if (prices.some(item => !item.price.priced)) denied("OFFER_UNAVAILABLE", "This registration cannot be paid now")
    const currencyUomId = prices.find(item => !item.price.free)?.price.priceUomId
    if (!currencyUomId) denied("NOT_DUE", "Nothing is due")
    let orderPartSeqId
    if (!order) {
        const made = call("mantle.order.OrderServices.create#Order", {
            vendorPartyId: offer.organizationPartyId,
            customerPartyId: reservation.buyerPartyId,
            currencyUomId,
            productStoreId: offer.productStoreId || null,
            orderPurposeEnumId: "OrpEventRegistration",
            orderName: (L("Registration") + ": " + (offer.publicTitle || offer.eventRegistrationOfferId)).slice(0, 255),
            postalContactMechId: taxAddressOf(offer)
        })
        orderId = made.orderId
        orderPartSeqId = made.orderPartSeqId
    } else orderPartSeqId = find("mantle.order.OrderPart", {orderId}).orderBy("orderPartSeqId").list()[0].orderPartSeqId
    for (const {row, price} of prices) {
        if (price.free) {
            if (row.orderId !== orderId) call("update#" + REGISTRATION, {eventRegistrationId: row.eventRegistrationId, orderId})
            continue
        }
        const ticket = one(TICKET, {eventTicketTypeId: row.eventTicketTypeId})
        const line = row.orderItemSeqId ? one("mantle.order.OrderItem", {orderId, orderItemSeqId: row.orderItemSeqId}) : null
        if (line) {
            // the price now, as the ticket product's own price says
            if (!dec(line.unitAmount).eq(dec(price.price)))
                call("mantle.order.OrderServices.update#OrderItem", {
                    orderId,
                    orderItemSeqId: line.orderItemSeqId,
                    unitAmount: price.price,
                    priceSource: "product-price",
                    quantity: 1
                })
            continue
        }
        const orderItemSeqId = call("mantle.order.OrderServices.create#OrderItem", {
            orderId,
            orderPartSeqId,
            productId: ticket.productId,
            quantity: 1,
            unitAmount: price.price,
            priceSource: "product-price",
            itemDescription: ((ticket.ticketName || "Ticket") + ": " + (offer.publicTitle || "")).slice(0, 255),
            requireInventory: false
        }).orderItemSeqId
        call("update#" + REGISTRATION, {eventRegistrationId: row.eventRegistrationId, orderId, orderItemSeqId})
    }
    // the tax for what is in the order now: X1 through the seller's gateway for a storeless order, the store's for a store order
    try {
        call("mantle.other.TaxServices.calculate#OrderSalesTax", {orderId})
    } catch (error) {
        ec.logger.error("Registration order " + orderId + " tax: " + String(error?.message || error).split("\n")[0])
        denied("TAX_UNAVAILABLE", "The tax for this registration cannot be worked out now; try again later")
    }
    const header = one("mantle.order.OrderHeader", {orderId})
    const total = rows("mantle.order.OrderItem", {orderId}).reduce(
        (sum, line) => sum.add(dec(line.quantity ?? 1).multiply(dec(line.unitAmount))),
        dec(0)
    )
    return {orderId, orderPartSeqId, total, currencyUomId: header.currencyUomId || currencyUomId}
}
// The return address a provider sends the payer back to: the site's canonical host and Marketing mount, never a caller's origin.
const returnUrl = (reservation, returnKey) =>
    apps().pageUrl(
        reservation.siteId,
        "marketing",
        "/Register?ref=" +
            encodeURIComponent(reservation.eventReservationId) +
            "&returnToken=" +
            encodeURIComponent(returnKey) +
            "&returned=1"
    )

// The price of a reservation's held places now (the tickets' own prices, before tax): {subtotal, currencyUomId, priceKey}, or null
// when one cannot be priced. The payment step shows it before Pay and sends its key back, so a price changed since the visitor
// reserved (or since the page was shown) is refused with the new amount rather than charged unseen (P17 review; Shop's checkout
// reviews a changed price the same way).
function quoteOf(eventReservationId, offer) {
    const held = places()
        .placesOf(eventReservationId)
        .filter(row => row.statusId === "EvrHeld")
    let subtotal = dec(0),
        currencyUomId = null
    const parts = []
    for (const row of held) {
        const price = setup().priceOf(one(TICKET, {eventTicketTypeId: row.eventTicketTypeId}), offer)
        if (!price.priced) return null
        if (price.free) {
            parts.push(row.eventRegistrationId + ":free")
            continue
        }
        subtotal = subtotal.add(dec(price.price))
        currencyUomId = price.priceUomId
        parts.push(row.eventRegistrationId + ":" + dec(price.price).setScale(4, "HALF_UP").toString() + ":" + price.priceUomId)
    }
    return {
        subtotal,
        currencyUomId,
        priceKey: lib
            .hash({reservationId: eventReservationId, parts})
            .replace(/[^A-Za-z0-9]/g, "")
            .slice(0, 40)
    }
}
const quoteText = quote => (quote?.currencyUomId ? moneyText(quote.subtotal, quote.currencyUomId) : "")

// ===== start#RegistrationPayment =====
// The payment of a completed reservation's held places (the caller checked who asks): its order and promised payment made once and
// committed with the attempt, then the provider asked. {paymentState, provider (redirectUrl or form), returnKey once}.
function startPayment(eventReservationId, expectedPriceKey = null, visitorKey = null) {
    let reservation = one(RESERVATION, {eventReservationId})
    const existing = reservation.paymentId ? one(P, {paymentId: reservation.paymentId}) : null
    if (existing) {
        const state = attempts().stateOf(existing)
        if (["approved", "pending", "unknown"].includes(state)) {
            refresh(eventReservationId, "page")
            return paymentView(eventReservationId, {alreadyStarted: true})
        }
    }
    const returnKey = ec.user.randomString(40).replace(/[^A-Za-z0-9_-]/g, "")
    // follow-up 5: the digest of the frontend's visitor key the order may keep (read before the step's transaction), or null
    const visitorKeyHash = blank(visitorKey)
        ? null
        : marketingTracking().checkoutVisitorKeyHash(
              visitorKey,
              reservation.buyerPartyId,
              one(OFFER, {eventRegistrationOfferId: reservation.eventRegistrationOfferId})?.organizationPartyId,
              "Registration " + eventReservationId
          )
    const frozen = step("Registration payment " + eventReservationId, () => {
        const {offer} = places().lockOffer(reservation.eventRegistrationOfferId)
        const current = find(RESERVATION, {eventReservationId}).forUpdate(true).one()
        if (!current.completedDate) denied("NOT_COMPLETED", "Answer the questions and accept the terms first")
        // a start that raced this one made the payment: answer it
        if (current.paymentId && current.paymentId !== reservation.paymentId) return {paymentId: current.paymentId, already: true}
        const held = places()
            .placesOf(eventReservationId)
            .filter(row => row.statusId === "EvrHeld")
        if (!held.length || held.some(row => !places().holdLive(row)))
            denied("HOLD_EXPIRED", "The hold on these places ended; start again")
        places().requireOccurrence(offer)
        if (!held.some(row => places().paidOf(row, offer))) denied("NOT_DUE", "Nothing is due")
        // the price the payer was shown: a change since is shown again, never charged unseen
        if (expectedPriceKey != null) {
            const quote = quoteOf(eventReservationId, offer)
            if (!quote || quote.priceKey !== String(expectedPriceKey))
                denied(
                    "PRICE_CHANGED",
                    "The price of these places changed" +
                        (quote ? " to " + quoteText(quote) + " before tax" : "") +
                        "; review it and pay again"
                )
        }
        const gateway = setup().gatewayOf(offer)
        if (!gateway) denied("PROVIDER_UNAVAILABLE", "Payment is not available for this event now")
        // an earlier payment declined or cancelled is ended; the new one replaces it
        if (current.paymentId) {
            const before = one(P, {paymentId: current.paymentId})
            if (before?.statusId === "PmntPromised") {
                gatewaySends().requireAnswered(before)
                call("update#" + P, {paymentId: before.paymentId, statusId: "PmntCancelled"})
            }
        }
        const order = orderOf(current, offer, held)
        if (order.total.compare(dec(0)) <= 0) denied("NOT_DUE", "Nothing is due")
        // follow-up 5: the visitor key's digest (where Marketing may keep it) committed with the order and payment, before place#Order
        if ((one("mantle.order.OrderHeader", {orderId: order.orderId}).marketingVisitorKeyHash || null) !== visitorKeyHash)
            call("update#mantle.order.OrderHeader", {orderId: order.orderId, marketingVisitorKeyHash: visitorKeyHash})
        const paymentId = call("mantle.order.OrderServices.add#OrderPartPayment", {
            orderId: order.orderId,
            orderPartSeqId: order.orderPartSeqId,
            paymentInstrumentEnumId: "PiCreditCard",
            paymentGatewayConfigId: gateway,
            amount: order.total,
            statusId: "PmntPromised",
            effectiveDate: ec.user.nowTimestamp,
            comments: "Event registration " + eventReservationId
        }).paymentId
        attempts().create({
            purpose: "eventRegistration",
            paymentId,
            orderId: order.orderId,
            productStoreId: offer.productStoreId || null,
            siteId: current.siteId || offer.siteId || null,
            contactPartyId: current.buyerPartyId,
            returnKeyHash: ec.user.singleUseCodeHash(returnKey),
            snapshotHash: lib.hash({
                orderId: order.orderId,
                total: order.total.toString(),
                places: held.map(row => row.eventRegistrationId)
            })
        })
        call("update#" + RESERVATION, {
            eventReservationId,
            orderId: order.orderId,
            paymentId,
            returnKeyHash: ec.user.singleUseCodeHash(returnKey),
            placementTries: 0,
            failureMessage: null
        })
        for (const row of held) {
            call("update#" + REGISTRATION, {eventRegistrationId: row.eventRegistrationId, paymentId})
            places().record(row, "EraPaymentStarted", {})
        }
        return {paymentId}
    })
    if (frozen.error) {
        const error = new Error(frozen.error)
        error.reason = frozen.reason
        throw error
    }
    if (frozen.result.already) {
        refresh(eventReservationId, "page")
        return paymentView(eventReservationId, {alreadyStarted: true})
    }
    reservation = one(RESERVATION, {eventReservationId})
    const paymentId = frozen.result.paymentId
    const authorized = step("Registration payment authorization " + paymentId, () => {
        gatewaySends().organizationsFirst(paymentId, "authorize")
        find(P, {paymentId}).forUpdate(true).one()
        const auth = attempts().asAttempt(paymentId, () =>
            call("mantle.account.PaymentServices.authorize#SinglePayment", {
                paymentId,
                operationKey: "evreg-auth-" + paymentId,
                returnUrl: returnUrl(reservation, returnKey)
            })
        )
        attempts().record(paymentId, "pending")
        call("update#mantle.account.payment.PortalPaymentAttempt", {paymentId, lastCheckDate: ec.user.nowTimestamp})
        return {paymentGatewayResponseId: auth.paymentGatewayResponseId || null}
    })
    if (authorized.error) ec.logger.warn("Registration payment " + paymentId + " authorization: " + authorized.error)
    refresh(eventReservationId, "none")
    return paymentView(eventReservationId, {returnKey})
}
// The payment's state for a page: {paymentState, provider, amountText, orderId}.
function paymentView(eventReservationId, extra = {}) {
    const reservation = one(RESERVATION, {eventReservationId})
    const payment = reservation.paymentId ? one(P, {paymentId: reservation.paymentId}) : null
    const state = payment ? attempts().stateOf(payment) : null
    return Object.assign(
        {
            paymentState: state,
            provider: state === "pending" ? attempts().providerAction(payment.paymentId) : null,
            amountText: payment ? moneyText(payment.amount, payment.amountUomId) : ""
        },
        extra
    )
}

// ===== the hosted form (Accept Hosted; the user's call, Nov 15) =====
// The provider's page of a pending payment whose page takes a posted form token (Authorize.Net Accept Hosted): its address and a
// fresh token, asked of the gateway on each call and never kept, for Register's relay to post at once (Shop's PaymentRelay, F37).
// Only while every place it pays for is still held; the return key is made anew (the reservation keeps its digest), so the page
// sends the payer back to the canonical return address, where the key reads the state alone and the verified result decides.
function paymentForm(eventReservationId, merchantName) {
    const reservation = one(RESERVATION, {eventReservationId})
    const payment = reservation?.paymentId ? one(P, {paymentId: reservation.paymentId}) : null
    if (!payment || attempts().stateOf(payment) !== "pending" || !attempts().providerAction(payment.paymentId)?.form)
        denied("RECORD_UNAVAILABLE", "This payment page is not available")
    const paid = rows(REGISTRATION, {paymentId: payment.paymentId})
    if (!paid.length || paid.some(row => !places().holdLive(row)))
        denied("HOLD_EXPIRED", "The hold on these places ended; start again")
    const config = one("mantle.account.method.PaymentGatewayConfig", {paymentGatewayConfigId: payment.paymentGatewayConfigId})
    const of = config
        ? ec.resource.script("component://mr-mantle/service/mantle/product/StoreCheckout.js").gatewayCapabilities[
              config.paymentGatewayTypeEnumId
          ]
        : null
    const service = of ? of(config).hostedFormService : null
    if (!service) denied("RECORD_UNAVAILABLE", "This payment page is not available")
    const returnKey = ec.user.randomString(40).replace(/[^A-Za-z0-9_-]/g, "")
    const keyed = step("Registration payment return key " + eventReservationId, () =>
        call("update#" + RESERVATION, {eventReservationId, returnKeyHash: ec.user.singleUseCodeHash(returnKey)})
    )
    if (keyed.error) denied("PROVIDER_UNAVAILABLE", "The payment page cannot be opened now; try again in a moment")
    const back = returnUrl(reservation, returnKey)
    let out = null
    try {
        out = attempts().asAttempt(payment.paymentId, () =>
            lib.probe(service, {
                paymentId: payment.paymentId,
                returnUrl: back,
                cancelUrl: back + "&cancelled=1",
                merchantName: merchantName || null
            })
        )
    } catch (error) {
        ec.logger.warn("Registration payment " + payment.paymentId + " form: " + String(error?.message || error).split("\n")[0])
    }
    if (!out?.formUrl || !out.token || !/^https:\/\//.test(String(out.formUrl)))
        denied("PROVIDER_UNAVAILABLE", "The payment page cannot be opened now; try again in a moment")
    return {formUrl: String(out.formUrl), fields: {token: String(out.token)}}
}

// ===== the verified result =====
// The attempt asked of its provider (page: at most every few seconds; job: when it is due; none: not at all), its outcome applied,
// and the order placed once its places are pending; each step its own transaction.
function refresh(eventReservationId, mode) {
    const reservation = one(RESERVATION, {eventReservationId})
    if (!reservation?.paymentId) return {}
    const row = attempts().attemptOf(reservation.paymentId)
    const payment = one(P, {paymentId: reservation.paymentId})
    const state = attempts().stateOf(payment)
    if (row && !row.settledDate && mode !== "none" && ["pending", "unknown"].includes(state)) {
        const recently = mode === "page" && row.lastCheckDate && nowMs() - ms(row.lastCheckDate) < limits.lookupEveryMs
        if (!recently) {
            attempts().lookup(reservation.paymentId)
            step("Registration payment lookup " + reservation.paymentId, () => attempts().checked(reservation.paymentId))
        }
    }
    const applied = step("Registration payment result " + eventReservationId, () => apply(eventReservationId))
    if (applied.error) ec.logger.warn("Registration " + eventReservationId + " payment result: " + applied.error)
    return place(eventReservationId)
}
// The payment's state applied to the places it pays for, under the offer's lock.
function apply(eventReservationId) {
    const reservation = one(RESERVATION, {eventReservationId})
    const {offer} = places().lockOffer(reservation.eventRegistrationOfferId)
    const payment = one(P, {paymentId: reservation.paymentId})
    const state = attempts().stateOf(payment)
    const paid = rows(REGISTRATION, {paymentId: reservation.paymentId})
    if (state === "approved") {
        const attempt = attempts().attemptOf(payment.paymentId)
        if (attempt && !attempt.settledDate) attempts().record(payment.paymentId, "authorized", "approved")
        const live = paid.filter(row => ["EvrHeld", "EvrExpired"].includes(row.statusId))
        if (live.length) {
            // every place still held: its seat kept with no end until the order's approval; any hold ended: no seat, review
            const allHeld = live.every(row => places().holdLive(row))
            for (const row of live) {
                if (allHeld) places().move(row, "EvrPending", "EraPaid", {holdExpireDate: null})
                else
                    places().move(
                        row,
                        "EvrReview",
                        "EraReview",
                        {holdExpireDate: null},
                        "The payment succeeded after the hold ended"
                    )
            }
            if (!allHeld)
                ec.logger.warn(
                    "Registration " + eventReservationId + ": paid after its hold ended; left for review, no seat taken"
                )
        }
        // a place cancelled while its payment was out: the refund handed over now
        for (const row of paid.filter(row => row.statusId === "EvrCancelled" && !row.refundStatusId)) {
            call("update#" + REGISTRATION, {eventRegistrationId: row.eventRegistrationId, refundStatusId: "ErfRequested"})
            places().record(row, "EraRefundRequested", {})
            refundAfterCommit(row.eventRegistrationId)
        }
        return {state}
    }
    if (["declined", "cancelled", "failed"].includes(state)) {
        if (payment.statusId === "PmntPromised") call("update#" + P, {paymentId: payment.paymentId, statusId: "PmntCancelled"})
        const attempt = attempts().attemptOf(payment.paymentId)
        if (attempt && !attempt.settledDate) attempts().record(payment.paymentId, "failed", state)
    }
    return {state}
}
// place#Order once for a reservation whose paid places are pending (its placement SECA's autoApprove#Order approves it unless the
// seller's approval setting is on or a warning stops it); a failure is kept on the reservation and tried again a bounded number of
// times by the job.
function place(eventReservationId) {
    const reservation = one(RESERVATION, {eventReservationId})
    if (!reservation?.orderId || !reservation.paymentId) return {}
    const order = one("mantle.order.OrderHeader", {orderId: reservation.orderId})
    if (!order || placedStatuses.includes(order.statusId) || order.statusId !== "OrderOpen") return {statusId: order?.statusId}
    if (!rows(REGISTRATION, {paymentId: reservation.paymentId}).some(row => row.statusId === "EvrPending")) return {}
    if (Number(reservation.placementTries || 0) >= limits.placementTries) return {}
    const placed = step("Registration order placement " + reservation.orderId, () => {
        // follow-up 5: the visitor key's digest kept at the payment's start stays only while it may
        marketingTracking().keepOrderVisitorKey(reservation.orderId)
        attempts().asAttempt(reservation.paymentId, () =>
            call("mantle.order.OrderServices.place#Order", {orderId: reservation.orderId})
        )
        attempts().record(reservation.paymentId, "placed")
        return {}
    })
    if (placed.error) {
        ec.logger.warn("Registration order " + reservation.orderId + " placement failed: " + placed.error)
        step("Registration placement failure " + eventReservationId, () =>
            call("update#" + RESERVATION, {
                eventReservationId,
                placementTries: Number(reservation.placementTries || 0) + 1,
                failureMessage: placed.error.slice(0, 255)
            })
        )
    }
    return {statusId: one("mantle.order.OrderHeader", {orderId: reservation.orderId})?.statusId}
}
// A place given a seat after review (confirm#Registration): the review places of its payment pending again and the order placed,
// so its approval confirms them as any order's does.
function seatReviewed(registrationIds) {
    const reservations = new Set()
    for (const eventRegistrationId of registrationIds) {
        const row = one(REGISTRATION, {eventRegistrationId})
        if (!row || row.statusId !== "EvrReview") continue
        places().move(row, "EvrPending", "EraConfirmed", {}, "A seat given after review")
        if (row.eventReservationId) reservations.add(row.eventReservationId)
    }
    for (const eventReservationId of reservations)
        ec.service
            .special()
            .name("mantle.work.EventRegistrationServices.refresh#RegistrationPayment")
            .parameters({reservationId: eventReservationId})
            .registerOnCommit()
}

// ===== refunds =====
const refundAfterCommit = eventRegistrationId =>
    ec.service
        .special()
        .name("mantle.work.EventRegistrationServices.refund#RegistrationPayment")
        .parameters({registrationId: eventRegistrationId})
        .registerOnCommit()
// A cancelled paid place's refund handed to the payment services: an authorization released once none of its places is left (all
// of them refunded together), a taken payment refunded by the place's share; each with its registration's operation key, so a
// repeat asks the provider nothing new. Its result kept on the place.
function refundPayment(p) {
    const eventRegistrationId = text(p.registrationId)
    const row = eventRegistrationId ? one(REGISTRATION, {eventRegistrationId}) : null
    if (!row || row.refundStatusId !== "ErfRequested") return {}
    const payment = paymentOf(row)
    const setRefund = (ids, refundStatusId, values = {}, note = "") => {
        for (const id of ids) {
            const target = one(REGISTRATION, {eventRegistrationId: id})
            if (!target || target.refundStatusId !== "ErfRequested") continue
            call("update#" + REGISTRATION, Object.assign({eventRegistrationId: id, refundStatusId}, values))
            places().record(target, "EraRefunded", {reason: note})
        }
    }
    if (!payment || !approvedStatuses.includes(payment.statusId)) {
        setRefund([eventRegistrationId], "ErfNone", {}, "Nothing was taken")
        return {refundStatusId: "ErfNone"}
    }
    const ofPayment = rows(REGISTRATION, {paymentId: payment.paymentId})
    const success = responseId => {
        const response = responseId ? one(R, {paymentGatewayResponseId: responseId}) : null
        return response?.resultSuccess === "Y"
    }
    if (payment.statusId === "PmntAuthorized") {
        if (ofPayment.some(other => other.statusId !== "EvrCancelled")) return {refundStatusId: "ErfRequested", waiting: true}
        const requested = ofPayment
            .filter(other => other.refundStatusId === "ErfRequested")
            .map(other => other.eventRegistrationId)
        let out
        try {
            out = attempts().asAttempt(payment.paymentId, () =>
                lib.probe("mantle.account.PaymentServices.release#SinglePayment", {
                    paymentId: payment.paymentId,
                    operationKey: "evreg-release-" + payment.paymentId
                })
            )
        } catch (error) {
            ec.logger.warn(
                "Registration payment " + payment.paymentId + " release failed: " + String(error?.message || error).split("\n")[0]
            )
        }
        if (success(out?.paymentGatewayResponseId))
            setRefund(requested, "ErfRefunded", {}, "The payment's authorization was released")
        else setRefund(requested, "ErfFailed", {}, "The release was not confirmed; Accounting finishes it")
        return {refundStatusId: one(REGISTRATION, {eventRegistrationId}).refundStatusId}
    }
    const share = shareOf(row)
    if (share.compare(dec(0)) <= 0) {
        setRefund([eventRegistrationId], "ErfNone", {}, "A free place")
        return {refundStatusId: "ErfNone"}
    }
    // the percentage decided at the cancellation (none kept: a cancellation before follow-up 1, refunded in full)
    const percent = row.refundPercent == null ? dec(100) : dec(row.refundPercent)
    const amount =
        percent.compare(dec(100)) >= 0 ? share : roundMoney(share.multiply(percent).divide(dec(100)), payment.amountUomId)
    if (amount.compare(dec(0)) <= 0) {
        setRefund([eventRegistrationId], "ErfNone", {}, "Not refundable under the terms")
        return {refundStatusId: "ErfNone"}
    }
    let out
    try {
        out = attempts().asAttempt(payment.paymentId, () =>
            lib.probe("mantle.account.PaymentServices.refund#SinglePayment", {
                paymentId: payment.paymentId,
                amount,
                operationKey: "evreg-refund-" + eventRegistrationId
            })
        )
    } catch (error) {
        ec.logger.warn(
            "Registration " + eventRegistrationId + " refund failed: " + String(error?.message || error).split("\n")[0]
        )
    }
    if (success(out?.paymentGatewayResponseId))
        setRefund(
            [eventRegistrationId],
            "ErfRefunded",
            {refundPaymentId: out.refundPaymentId || null},
            "Refunded " + moneyText(amount, payment.amountUomId)
        )
    else setRefund([eventRegistrationId], "ErfFailed", {}, "The refund was not confirmed; Accounting finishes it")
    return {refundStatusId: one(REGISTRATION, {eventRegistrationId}).refundStatusId}
}
// The order of cancelled places cancelled through the order's own service once none of them is left (an unplaced order too). An order
// already invoiced (approved, its payment captured; follow-up 1) is left as it is: its places' refunds are Accounting's payments.
function cancelOrderIfEmpty(orderId) {
    const order = one("mantle.order.OrderHeader", {orderId})
    if (!order || ["OrderCancelled", "OrderRejected", "OrderCompleted"].includes(order.statusId)) return
    if (rows(REGISTRATION, {orderId}).some(row => places().LIVE_STATES.includes(row.statusId))) return
    if (find("mantle.order.OrderItemBilling", {orderId}).count() > 0) return
    call("mantle.order.OrderServices.cancel#Order", {orderId})
}

// ===== capture on approval (follow-up 1; §4 Nov 15, the user's call) =====
// invoice#RegistrationOrder, from the EventRegistrationApprovedInvoice SECA once an order's approval commits (autoApprove#Order on the
// payment's result, or a Sales approver later): a ticket order (OrpEventRegistration) has each approved part with nothing billed
// yet invoiced through Accounting's create#FulfillmentInvoice (the ordered basis), whose issue captures the authorized payment and
// applies it, as Shop's digital lines are billed; each part in its own transaction under its lock, read again there, so
// two approvals' rules at once bill it once (Sales follow-up 2's invoice#RecurringOrder). The lines of places cancelled before the
// approval are left out (their share is refunded from the capture). Then a refund waiting on the capture is handed over. A part
// that cannot be billed is logged naming the order and never fails the approval. Any other order is left as it is.
function invoiceOrder(p) {
    const orderId = text(p.orderId)
    const order = orderId ? one("mantle.order.OrderHeader", {orderId}) : null
    if (!order || order.orderPurposeEnumId !== "OrpEventRegistration") return {invoiceIds: []}
    const invoiceIds = []
    const partOfInvoice = new Map()
    const billed = new Map()
    for (const listed of rows("mantle.order.OrderPart", {orderId})) {
        ec.message.pushErrors()
        try {
            const locks = ec.resource.script("component://mr-mantle/service/mantle/order/OrderLocks.js")
            const invoicing = () => {
                const part = one("mantle.order.OrderPart", {orderId, orderPartSeqId: listed.orderPartSeqId})
                if (!part || part.statusId !== "OrderApproved") return
                if (find("mantle.order.OrderItemBilling", {orderId}).count() > 0) return
                const lines = rows(REGISTRATION, {orderId}).filter(row => row.orderItemSeqId)
                const kept = lines.filter(row => row.statusId !== "EvrCancelled")
                if (!kept.length) return
                const made = call(
                    "mantle.account.InvoiceServices.create#FulfillmentInvoice",
                    Object.assign(
                        {orderId, orderPartSeqId: part.orderPartSeqId},
                        kept.length === lines.length ? {} : {orderItemSeqIds: kept.map(row => row.orderItemSeqId)}
                    )
                )
                if (!made.invoiceId) return
                invoiceIds.push(made.invoiceId)
                partOfInvoice.set(made.invoiceId, part.orderPartSeqId)
                billed.set(made.invoiceId, kept)
            }
            ec.transaction.runRequireNew(null, "Invoicing registration order " + orderId + " failed", () =>
                locks.withOrder(orderId, invoicing)
            )
        } catch (error) {
            ec.logger.error(
                "Registration order " +
                    orderId +
                    " part " +
                    listed.orderPartSeqId +
                    " was not invoiced on approval: " +
                    String(ec.message.hasError() ? ec.message.getErrorsString() : error.message || error).split("\n")[0]
            )
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
    // each new invoice finalized and the captured payment applied to it (create#FulfillmentInvoice leaves it in process, to which
    // apply#InvoicePayment applies nothing; as Shop's finalize step and create#SalesShipmentInvoices), in a transaction of its
    // own: with a finalization that Accounting refuses (its posting not set up) the draft charges nothing by itself, but the places are
    // sold, so the payment is captured all the same, and the invoice is left for Accounting, logged
    for (const invoiceId of invoiceIds) {
        const out = step("Registration invoice " + invoiceId, () => {
            const invoice = find("mantle.account.invoice.Invoice", {invoiceId}).forNoKeyUpdate(true).one()
            if (invoice?.statusId === "InvoiceInProcess")
                call("update#mantle.account.invoice.Invoice", {invoiceId, statusId: "InvoiceFinalized"})
            call("mantle.account.PaymentServices.apply#OrderPaymentsToInvoice", {
                orderId,
                orderPartSeqId: partOfInvoice.get(invoiceId),
                invoiceId,
                direction: "receivable"
            })
            return {}
        })
        const kept = billed.get(invoiceId)
        const {paymentId} = kept[0]
        if (out.error) {
            ec.logger.error("Registration order " + orderId + " invoice " + invoiceId + " was not finalized: " + out.error)
            if (paymentId && one(P, {paymentId})?.statusId === "PmntAuthorized") {
                const capture = step("Registration payment " + paymentId, () =>
                    call("mantle.account.PaymentServices.capture#SinglePayment", {paymentId})
                )
                if (capture.error) ec.logger.error("Registration payment " + paymentId + " was not captured: " + capture.error)
            }
        }
        const payment = paymentId ? one(P, {paymentId}) : null
        step("Registration invoice " + invoiceId + " recorded", () => {
            for (const row of kept)
                places().record(row, "EraInvoiced", {
                    reason:
                        "Invoice " +
                        invoiceId +
                        (payment ? ", payment " + L(payment.statusId === "PmntDelivered" ? "captured" : "not captured") : "")
                })
            return {}
        })
    }
    // a partial cancellation's refund that waited for the capture
    for (const row of rows(REGISTRATION, {orderId, refundStatusId: "ErfRequested"})) {
        const out = step("Registration refund " + row.eventRegistrationId, () =>
            refundPayment({registrationId: row.eventRegistrationId})
        )
        if (out.error) ec.logger.warn("Registration " + row.eventRegistrationId + " refund after the capture: " + out.error)
    }
    return {invoiceIds}
}

// ===== the job's part =====
// The attempts of registrations due for a lookup, placements to try again and refunds waiting on a capture; each apart.
function reconcile(p) {
    let looked = 0,
        refunded = 0,
        invoiced = 0
    const due = attempts().due("eventRegistration", Number(p.limit || limits.batch))
    for (const row of due) {
        const reservation = one(RESERVATION, {paymentId: row.paymentId})
        if (!reservation) continue
        try {
            refresh(reservation.eventReservationId, "job")
            looked++
        } catch (error) {
            ec.logger.error(
                "Registration payment " + row.paymentId + " reconcile: " + String(error?.message || error).split("\n")[0]
            )
        }
    }
    // placements that failed, tried again a bounded number of times
    for (const reservation of Array.from(
        find(RESERVATION)
            .condition("failureMessage", "is-not-null", null)
            .condition("placementTries", "less", limits.placementTries)
            .limit(limits.batch)
            .list()
    ))
        try {
            place(reservation.eventReservationId)
        } catch (error) {
            ec.logger.error(
                "Registration " + reservation.eventReservationId + " placement: " + String(error?.message || error).split("\n")[0]
            )
        }
    // approved ticket orders not invoiced (the approval's invoice failed, or its SECA never ran: it is not retried there), tried
    // again while their payment is still only authorized; invoiceOrder bills a part once under its lock
    const unbilled = new Set(
        Array.from(
            find(P, {statusId: "PmntAuthorized"})
                .condition("orderId", "is-not-null", null)
                .selectField("orderId")
                .limit(limits.batch * 4)
                .list()
        ).map(payment => payment.orderId)
    )
    for (const orderId of unbilled) {
        const order = one("mantle.order.OrderHeader", {orderId})
        if (order?.orderPurposeEnumId !== "OrpEventRegistration" || order.statusId !== "OrderApproved") continue
        if (find("mantle.order.OrderItemBilling", {orderId}).count() > 0) continue
        try {
            invoiced += invoiceOrder({orderId}).invoiceIds.length
        } catch (error) {
            ec.logger.error("Registration order " + orderId + " invoice: " + String(error?.message || error).split("\n")[0])
        }
    }
    for (const row of Array.from(find(REGISTRATION, {refundStatusId: "ErfRequested"}).limit(limits.batch).list()))
        try {
            const out = step("Registration refund " + row.eventRegistrationId, () =>
                refundPayment({registrationId: row.eventRegistrationId})
            )
            if (out.result?.refundStatusId === "ErfRefunded") refunded++
        } catch (error) {
            ec.logger.error(
                "Registration " + row.eventRegistrationId + " refund: " + String(error?.message || error).split("\n")[0]
            )
        }
    return {looked, refunded, invoiced}
}

;({
    paidFor,
    paymentOf,
    paymentText,
    shareOf,
    openAmounts,
    startPayment,
    quoteOf,
    quoteText,
    paymentForm,
    paymentView,
    refresh,
    seatReviewed,
    refundAfterCommit,
    refundPayment,
    cancelOrderIfEmpty,
    reconcile,
    execute(op, parameters) {
        const operations = {
            refundPayment,
            invoiceOrder,
            refresh: p => refresh(text(p.reservationId), "job")
        }
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown event registration payment operation " + op)
        const wasDisabled = ec.artifactExecution.disableAuthz()
        try {
            return operations[op](parameters || {})
        } finally {
            if (!wasDisabled) ec.artifactExecution.enableAuthz()
        }
    }
})
