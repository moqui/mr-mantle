// The payments of a sales order and its invoices.
//
// This applies money a customer has paid on a sales order to that order's own issued, undisputed receivables; and as an invoice is
// issued it says which authorized payments are charged for it: those of the invoice's part, then those of live parts that have
// money over (offers, which GroupPayment.js applyOffers asks).
//
// - The receivables (receivable): invoices that bill this order alone, issued by our organization to a customer outside it, unpaid,
//   not disputed and not on hold. A supplier's order has none, so nothing of one is applied, charged or sent.
// - The money: a payment of the order by that customer to that organization, taken. Not one shared by a seller group, nor what its
//   gateway gave back or its refunds will take, one whose record was lost too.
// - Money that waits (aside) is applied to nothing here, but no other payment is charged for what it covers (waitsFor): taken money
//   whose posting is in the error journal, or that a person took off an invoice, until a person applies it again
//   (PaymentApplication.takenOffByUserId), or that another payer gave for the part, or in another currency, which
//   leaves the whole invoice to a person; and a payment its gateway may have taken, as its answer is not known or it has not decided.
// - A payment made for an invoice (forInvoiceId) pays that one alone until it is paid or cancelled.
// - A part's payments pay its own invoices and keep what it has still to bill and owes. What is over pays the other invoices. What is
//   authorized for a cancelled part is never charged; OrderReleases.js releases what nothing else needs (leftOver). The money taken for a
//   completed part is held only for what it shipped still to bill; what is authorized for it, for all it has not billed.
// - settleLater is called by what changes either side: an invoice issued, cancelled or no longer disputed, a payment taken or ended, a
//   refund called off, a part cancelled or lowered. settle runs as soon as that is committed, as the system and each application
//   in a transaction of its own. So it never fails, holds up or locks what set it off, nor waits on a gateway: an application that
//   cannot be made is logged and the money stays, which the order's page says. One another change is in the way of is tried
//   again, and then by a worker. It charges nothing. The daily settle_WaitingOrderPayments takes up what a stopped server left.
// hemp: mr-mantle:process/InvoiceShipment mr-mantle:process/ReleaseCancelledPayments
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const {find, one, rows, call} = lib
const {rowsIn, unique} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const {openStatuses} = ec.resource.script("component://mr-mantle/service/mantle/ledger/InvoiceBalances.js")
const {factsOf, lineTotal} = ec.resource.script("component://mr-mantle/service/mantle/order/OrderFacts.js")
const {kindOf} = ec.resource.script("component://mr-mantle/service/mantle/order/OrderItemKinds.js")
const guard = () => ec.resource.script("component://mr-mantle/service/mantle/ledger/PostingGuard.js")
const gateways = () => ec.resource.script("component://mr-mantle/service/mantle/account/GatewaySends.js")
const INVOICE = "mantle.account.invoice.Invoice",
    PAYMENT = "mantle.account.payment.Payment",
    SEND = "mantle.account.method.PaymentGatewaySend",
    ANSWER = "mantle.account.method.PaymentGatewayResponse",
    BILLING = "mantle.order.OrderItemBilling",
    SETTLE = "mantle.account.PaymentServices.settle#OrderPayments"
const zero = toDecimal(0)
const min = (a, b) => (a.compare(b) < 0 ? a : b)
const above = value => (value.compare(0) > 0 ? value : zero)
const sum = (list, value) => list.reduce((total, row) => total.add(value(row) ?? 0), zero)
const taken = p => ["PmntDelivered", "PmntConfirmed"].includes(p.statusId)
const ended = part => ["OrderCancelled", "OrderRejected"].includes(part.statusId)

// ===== what an order has =====
// Those of the payments taken whose posting waits in the error journal
const unposted = paymentIds =>
    new Set(
        paymentIds.length
            ? Array.from(
                  find("mantle.ledger.transaction.AcctgTrans")
                      .condition("paymentId", "in", paymentIds)
                      .condition("acctgTransTypeEnumId", "in", guard().cashTypes)
                      .condition("isPosted", "not-equals", "Y")
                      .condition("postingFailureCode", "is-not-null", null)
                      .list(),
                  row => row.paymentId
              )
            : []
    )
// What payments taken have, by id: what is applied to nothing, less what was given back or will be. aside: why it is not used now.
function moneyOf(payments) {
    const ids = payments.map(p => p.paymentId)
    const waiting = unposted(ids)
    const off = new Set(
        rowsIn(PAYMENT + "Application", "paymentId", ids)
            .filter(row => row.takenOffByUserId)
            .map(row => row.paymentId)
    )
    // a refund paid out is off its payment once it is applied to it
    const refunds = rowsIn(PAYMENT, "refundForPaymentId", ids).filter(
        p => !["PmntCancelled", "PmntVoid", "PmntDeclined"].includes(p.statusId) && !(taken(p) && p.forInvoiceId)
    )
    const sent = new Set(rowsIn(SEND, "paymentId", ids).map(row => row.paymentId))
    const voided = new Set(
        rowsIn(ANSWER, "paymentId", ids)
            .filter(row => row.voidedThereDate)
            .map(row => row.paymentId)
    )
    return new Map(
        payments.map(p => {
            const {paymentId} = p
            const back = sum(
                refunds.filter(row => row.refundForPaymentId === paymentId),
                row => (taken(row) ? row.unappliedTotal : row.amount)
            ).add(sent.has(paymentId) ? gateways().lostRefundTotal(paymentId) : 0)
            const gone = voided.has(paymentId) && gateways().voidedThere(p)
            const money = gone ? zero : above(toDecimal(p.unappliedTotal ?? p.amount ?? 0).subtract(back))
            return [paymentId, {money, aside: waiting.has(paymentId) ? "posting" : off.has(paymentId) ? "takenOff" : null}]
        })
    )
}
// Its parts, payments and live invoices, read at once: a large order is settled as each of its parts is invoiced.
function read(orderId) {
    const order = one("mantle.order.OrderHeader", {orderId})
    if (!order) return null
    const payments = rows(PAYMENT, {orderId})
        .filter(p => p.isGroupPayment !== "Y" && !p.refundForPaymentId && p.paymentTypeEnumId === "PtInvoicePayment")
        .sort((a, b) => a.paymentId.localeCompare(b.paymentId))
    const paymentIds = payments.map(p => p.paymentId)
    const billings = rows(BILLING, {orderId}).filter(row => row.invoiceId)
    const billedIds = unique(billings.map(row => row.invoiceId))
    const invoiceIds = unique([...billedIds, ...payments.map(p => p.forInvoiceId)]).sort()
    const invoices = new Map(
        rowsIn(INVOICE, "invoiceId", invoiceIds)
            .filter(row => row.statusId !== "InvoiceCancelled")
            .map(row => [row.invoiceId, row])
    )
    const items = rows("mantle.order.OrderItem", {orderId})
    const partOf = new Map(items.map(item => [item.orderItemSeqId, item.orderPartSeqId]))
    const moneys = moneyOf(payments)
    return {
        orderId,
        statusId: order.statusId,
        currencyUomId: order.currencyUomId,
        parts: rows("mantle.order.OrderPart", {orderId}).sort((a, b) => a.orderPartSeqId.localeCompare(b.orderPartSeqId)),
        payments: payments.map(p => {
            const {money, aside} = moneys.get(p.paymentId)
            // it is not compared with what the order's parts owe
            const foreign = !!order.currencyUomId && p.amountUomId !== order.currencyUomId
            return {
                payment: p,
                paymentId: p.paymentId,
                orderPartSeqId: p.orderPartSeqId,
                taken: taken(p),
                // what of it may be used now, what waits and why, and what it is made for while that is owed
                money: aside || foreign ? zero : money,
                waiting: aside && !foreign ? money : zero,
                foreign: foreign ? money : zero,
                aside,
                forInvoiceId: p.forInvoiceId
            }
        }),
        items,
        billings: billings.filter(row => invoices.has(row.invoiceId)),
        invoices,
        partsOf: invoiceId =>
            unique(billings.filter(row => row.invoiceId === invoiceId).map(row => partOf.get(row.orderItemSeqId))),
        books: rowsIn(INVOICE + "Organization", "invoiceId", billedIds),
        elsewhere: new Set(
            rowsIn(BILLING, "invoiceId", billedIds)
                .filter(row => row.orderId !== orderId)
                .map(row => row.invoiceId)
        ),
        held: new Set(
            rowsIn(INVOICE + "Hold", "invoiceId", billedIds)
                .filter(row => !row.releasedDate)
                .map(row => row.invoiceId)
        )
    }
}
const owed = invoice => (invoice ? toDecimal(invoice.unpaidTotal ?? 0) : zero)
// The invoice a payment is made for, while that is owed
const madeFor = (state, p) => (owed(state.invoices.get(p.forInvoiceId)).compare(0) > 0 ? p.forInvoiceId : null)
// The customer's invoice of our organization that bills the order, whatever its state
function saleOf(state, invoiceId) {
    const books = state.books.filter(row => row.invoiceId === invoiceId)
    return books.length === 1 && books[0].direction === "receivable" && !state.elsewhere.has(invoiceId) ? books[0] : null
}
function receivable(state, invoiceId) {
    const book = saleOf(state, invoiceId)
    const invoice = state.invoices.get(invoiceId)
    return (
        !!book &&
        !!invoice &&
        openStatuses.includes(book.statusId) &&
        !invoice.disputedDate &&
        !state.held.has(invoiceId) &&
        owed(invoice).compare(0) > 0
    )
}
const between = ({payment}, invoice) =>
    payment.fromPartyId === invoice.toPartyId &&
    payment.toPartyId === invoice.fromPartyId &&
    payment.amountUomId === invoice.currencyUomId

// ===== what a part has over =====
// Whether some of the lines, by id, has shipped more than is billed
function shippedUnbilled(state, ids) {
    state.lines = state.lines || factsOf(state.orderId).lines
    return [...ids].some(id => {
        const line = state.lines.get(id)
        return !!line && line.units.exceeds(line.inLineUnit(line.shipped), toDecimal(line.billedFinal).add(line.billedInProcess))
    })
}
// Whether nothing of a completed part was or will be sent: it has products, and none of them has a quantity left, packed or billed. Its
// freight, tax and discounts that no invoice took are then not to bill.
function idle(state, orderPartSeqId) {
    if (state.parts.find(part => part.orderPartSeqId === orderPartSeqId)?.statusId !== "OrderCompleted") return false
    state.lines = state.lines || factsOf(state.orderId).lines
    const lines = [...state.lines.values()].filter(
        ({item}) => item.orderPartSeqId === orderPartSeqId && kindOf(item) === "product"
    )
    return (
        lines.length > 0 &&
        lines.every(({item, issued}) => toDecimal(item.quantity ?? 1).isZero() && toDecimal(issued).isZero()) &&
        !state.billings.some(row => lines.some(({item}) => item.orderItemSeqId === row.orderItemSeqId))
    )
}
// What a part has still to bill, and what is unpaid of the live invoices that bill it, drafts and disputed ones too. all: with the
// lines of a completed part that nothing shipped of, which may yet be billed.
function needOf(state, part, all) {
    const items = state.items.filter(item => item.orderPartSeqId === part.orderPartSeqId)
    const ids = new Set(items.map(item => item.orderItemSeqId))
    const billings = state.billings.filter(row => ids.has(row.orderItemSeqId))
    const billable = all || part.statusId !== "OrderCompleted" || shippedUnbilled(state, ids)
    const unbilled = item => {
        const total = toDecimal(lineTotal(item, state.currencyUomId))
        const own = billings.filter(row => row.orderItemSeqId === item.orderItemSeqId)
        if (!own.length) return kindOf(item) !== "product" && idle(state, part.orderPartSeqId) ? zero : total
        const quantity = toDecimal(item.quantity ?? 1)
        // a product line by its quantity; shipping, tax and the like by what each invoice took of them
        if (item.productId && !quantity.isZero())
            return total.subtract(total.multiply(sum(own, row => row.quantity)).divide(quantity, 6, "HALF_UP"))
        return total.subtract(sum(own, row => toDecimal(row.quantity ?? 1).multiply(row.amount ?? 0)))
    }
    return (ended(part) || !billable ? zero : above(sum(items, unbilled))).add(
        sum(unique(billings.map(row => row.invoiceId)), invoiceId => owed(state.invoices.get(invoiceId)))
    )
}
// What a part's payments have beyond its need, those made for an invoice of it counted there.
function overOf(state, part) {
    const own = state.payments.filter(
        p => p.orderPartSeqId === part.orderPartSeqId && (p.taken || p.aside || (!ended(part) && charges(p.payment)))
    )
    const free = own.filter(p => !madeFor(state, p))
    const covered = sum(
        own.filter(p => madeFor(state, p) && state.partsOf(p.forInvoiceId).includes(part.orderPartSeqId)),
        p => min(p.money, owed(state.invoices.get(p.forInvoiceId)))
    )
    const overFor = all =>
        above(
            ec.l10n.roundCurrency(
                sum(free, p => p.money).subtract(above(needOf(state, part, all).subtract(covered))),
                state.currencyUomId
            )
        )
    const over = overFor(false)
    // what of it may be charged: never what a line may yet be billed for
    return {free, over, chargeable: part.statusId === "OrderCompleted" ? overFor(true) : over}
}
// Whether applying a payment not taken yet asks a gateway for its money (capture#SinglePayment's gateway).
const charges = p =>
    p.statusId === "PmntAuthorized" ||
    (p.statusId === "PmntPromised" &&
        !!(
            p.paymentGatewayConfigId ||
            p.paymentInstrumentEnumId === "PiFinancialAccount" ||
            (p.paymentMethodId &&
                one("mantle.account.method.PaymentMethod", {paymentMethodId: p.paymentMethodId})?.paymentGatewayConfigId)
        ))
// What the parts other than those given have over, by payment, what waits and then the money taken first: [{...payment, amount}].
function overs(state, partSeqIds = []) {
    return state.parts
        .filter(part => !partSeqIds.includes(part.orderPartSeqId))
        .flatMap(part => {
            let {free, over, chargeable} = overOf(state, part)
            return free
                .sort((a, b) => Number(!!b.aside) - Number(!!a.aside) || Number(b.taken) - Number(a.taken))
                .map(p => {
                    const amount = min(p.taken || p.aside ? over : min(over, chargeable), p.money)
                    over = over.subtract(amount)
                    chargeable = above(chargeable.subtract(amount))
                    return Object.assign({}, p, {amount})
                })
                .filter(p => p.amount.compare(0) > 0)
        })
}

// ===== what a cancel or a completion leaves =====
const closedStatuses = ["OrderCancelled", "OrderRejected", "OrderCompleted"]
const settledStatuses = ["InvoiceFinalized", "InvoiceSent", "InvoiceAcked"]
// Whether what these parts of an order shipped is billed, and each invoice of it is paid by money captured or received: one only
// promised or authorized pays nothing, and what is packed or may still be billed is not paid yet. A charge, tax or discount that an
// invoice took a share of is billed.
function paidFor(state, parts) {
    state.lines = state.lines || factsOf(state.orderId).lines
    const statusOf = new Map(parts.map(part => [part.orderPartSeqId, part.statusId]))
    for (const line of state.lines.values()) {
        const {item} = line
        if (!statusOf.has(item.orderPartSeqId)) continue
        if (line.units.exceeds(line.inLineUnit(line.issued), toDecimal(line.billedFinal).add(line.billedInProcess))) return false
        if (ended({statusId: statusOf.get(item.orderPartSeqId)})) continue
        const billed = state.billings.some(row => row.orderItemSeqId === item.orderItemSeqId)
        const free = toDecimal(lineTotal(item, state.currencyUomId)).isZero()
        if (kindOf(item) === "product" ? line.notBilled : !billed && !free && !idle(state, item.orderPartSeqId)) return false
    }
    const invoices = [...state.invoices.values()].filter(({invoiceId}) => {
        const own = state.partsOf(invoiceId)
        return !own.length || own.some(seqId => statusOf.has(seqId))
    })
    if (invoices.some(row => !settledStatuses.includes(row.statusId) || row.unpaidTotal == null || owed(row).compare(0) > 0))
        return false
    const applied = rowsIn(
        PAYMENT + "Application",
        "invoiceId",
        invoices.map(row => row.invoiceId)
    ).filter(row => row.paymentId)
    // a payment shared by sellers' orders is applied as it is captured
    return rowsIn(PAYMENT, "paymentId", unique(applied.map(row => row.paymentId))).every(
        p => (taken(p) || p.isGroupPayment === "Y") && !gateways().voidedThere(p)
    )
}
// Whether an order is cancelled, rejected or completed and paid so
function paidUp(orderId) {
    const state = read(orderId)
    return !!state && closedStatuses.includes(state.statusId) && paidFor(state, state.parts)
}
const standingOf = ({payment}) => gateways().approval(payment) || gateways().standing(payment)
// The authorizations of an order that is closed, or of its ended parts, that nothing of it needs: {left: those, free: those of them to
// release now}, by id. A need is met by money taken, then by payments whose approval stands, and then by those whose gateway has still
// to answer: one that is declined, cancelled or only promised meets none. An authorization meets no more than was approved.
// - Of a cancelled, rejected or completed order none is released until all of it is paid another way (paidFor). Before that, those left
//   are the ones of cancelled parts, which no invoice charges, and what is over once the others cover what is still to bill and unpaid:
//   so the authorization of a completed order whose capture is still to come is not left.
// - Of a live order they are those of its ended parts, while what the other parts have to bill and owe is covered without them.
//   orderPartSeqId: a part whose rest was cancelled, which left it completed; it is counted with them once it is paid another way.
function leftOver(orderId, orderPartSeqId = null) {
    const nothing = {left: [], free: []}
    const state = read(orderId)
    if (!state) return nothing
    const closed = closedStatuses.includes(state.statusId)
    const endedIds = state.parts.filter(ended).map(part => part.orderPartSeqId)
    const finished = closed
        ? null
        : state.parts.find(part => part.orderPartSeqId === orderPartSeqId && part.statusId === "OrderCompleted")
    const ofClosed = p => closed || endedIds.includes(p.orderPartSeqId) || (!!finished && p.orderPartSeqId === orderPartSeqId)
    const held = state.payments.filter(p => !p.taken && ofClosed(p))
    if (!held.length) return nothing
    const stands = new Map(state.payments.filter(p => !p.taken).map(p => [p.paymentId, standingOf(p)]))
    // one its gateway took another amount of covers nothing for certain
    const worth = p => {
        if (!p.taken && gateways().takenThere(p.payment)) return zero
        const approved = stands.get(p.paymentId)?.amount
        const money = p.money.add(p.waiting)
        return approved == null ? money : min(money, toDecimal(approved))
    }
    const counts = p => p.taken || stands.get(p.paymentId) || !!gateways().unanswered(p.payment)
    // of a closed order one made for an unpaid invoice is weighed with the others: each try to charge an invoice names it
    const over = held.filter(p => (closed || !madeFor(state, p)) && counts(p))
    if (!over.length) return nothing
    const ids = list => list.map(p => p.paymentId)
    if (closed && paidFor(state, state.parts)) return {left: ids(over), free: ids(over)}
    const partPaid = !!finished && paidFor(state, [finished])
    const loose = over.filter(p => closed || endedIds.includes(p.orderPartSeqId) || partPaid)
    const stays = state.payments.filter(p => !loose.includes(p) && counts(p))
    const covers = list => sum(list, worth)
    const parts = partPaid ? state.parts.filter(part => part !== finished) : state.parts
    const unbilling = [...state.invoices.values()].filter(({invoiceId}) => !state.partsOf(invoiceId).length)
    const need = closed
        ? sum(parts, part => needOf(state, part, true)).add(sum(unbilling, owed)).subtract(covers(stays))
        : sum(parts, part =>
              above(needOf(state, part, true).subtract(covers(stays.filter(p => p.orderPartSeqId === part.orderPartSeqId))))
          ).subtract(covers(stays.filter(p => !p.orderPartSeqId)))
    let owes = above(ec.l10n.roundCurrency(need, state.currencyUomId))
    const uncharged = p => closed && endedIds.includes(p.orderPartSeqId)
    const left = loose
        .slice()
        .sort(
            (a, b) =>
                Number(!!stands.get(b.paymentId)) - Number(!!stands.get(a.paymentId)) ||
                worth(b).compare(worth(a)) ||
                a.paymentId.localeCompare(b.paymentId)
        )
        .filter(p => {
            if (uncharged(p) || owes.compare(0) <= 0) return true
            owes = owes.subtract(worth(p))
            return false
        })
    return {left: ids(left), free: closed ? [] : ids(left)}
}

// Refuses a person's charge, or a new authorization, of a payment of an order or a part that is cancelled or rejected and has nothing to
// pay: a released card would be charged again. Not refused: one applied or made for an invoice that is owed, or while what was shipped is
// still to bill or unpaid. For authorize# and capture#SinglePayment, before the gateway is sent anything new; money it took already is
// recorded all the same. The rules' and services' own charges check their orders themselves.
function requireWanted(payment) {
    if (!payment.orderId || payment.isGroupPayment === "Y" || payment.refundForPaymentId) return
    if (!lib.personCall() || lib.ruleBeneath()) return
    if (ec.resource.script("component://mr-mantle/service/mantle/account/InvoiceSettlement.js").isIssuing()) return
    const state = read(payment.orderId)
    if (!state) return
    const closed = ended(state)
    const own = state.parts.find(part => part.orderPartSeqId === payment.orderPartSeqId)
    if (!closed && !(own && ended(own))) return
    if (madeFor(state, payment) || rows(PAYMENT + "Application", {paymentId: payment.paymentId}).some(row => row.invoiceId)) return
    const needs = part =>
        needOf(state, part, true).compare(0) > 0 ||
        shippedUnbilled(state, state.items.filter(item => item.orderPartSeqId === part.orderPartSeqId).map(item => item.orderItemSeqId))
    if ((closed ? state.parts : [own]).some(needs)) return
    const name = closed ? "Order " + payment.orderId : "Part " + own.orderPartSeqId + " of order " + payment.orderId
    lib.denied(
        "ORDER_ENDED",
        name +
            ((closed ? state : own).statusId === "OrderRejected" ? " is rejected" : " is cancelled") +
            " and nothing of it is unpaid, so payment " +
            payment.paymentId +
            " is not charged"
    )
}

// ===== an invoice being issued =====
// The payments not taken that their gateway may have taken all the same: sent with no answer known, with it for its decision, or open on
// the customer's payment page (GatewaySends.js unanswered). By id, why.
function undecided(payments) {
    const ids = payments.map(p => p.paymentId)
    const open = new Set(
        [...rowsIn(SEND, "paymentId", ids), ...rowsIn(ANSWER, "paymentId", ids).filter(row => row.resultUnknown === "Y")].map(
            row => row.paymentId
        )
    )
    const reviewed = p => p.statusId !== "PmntAuthorized" && (p.paymentGatewayConfigId || p.paymentMethodId)
    return new Map(
        payments
            .filter(p => open.has(p.paymentId) || reviewed(p))
            .map(p => [p.paymentId, gateways().unanswered(p)])
            .filter(([, why]) => why)
    )
}
// Why money that waits is not used for an invoice, to say it with a code.
const waitsFor = ({paymentId, aside}, invoiceId) =>
    aside === "posting"
        ? "PAYMENT_UNPOSTED: Payment " +
          paymentId +
          " waits: its posting is in the error journal. Post it, then apply it to invoice " +
          invoiceId
        : aside === "takenOff"
          ? "PAYMENT_TAKEN_OFF: Payment " +
            paymentId +
            " waits: it was taken off an invoice. Apply it to invoice " +
            invoiceId +
            " or refund it"
          : aside === "payer"
            ? "PAYMENT_OTHER_PAYER: Payment " +
              paymentId +
              " waits: another party than the customer of invoice " +
              invoiceId +
              " paid it"
            : aside === "currency"
              ? "PAYMENT_OTHER_CURRENCY: Payment " +
                paymentId +
                " waits: it is in another currency than invoice " +
                invoiceId +
                ", so no other payment is charged for it. Settle or refund it"
              : aside.reasonCode + ": " + aside.message
// What pays an invoice of a part as it is issued, in the order it is asked: money taken, what waits, then what is charged, each time the
// part's own before what other live parts have over. {payment, amount: the most of it, ownPart, waits: why it is not used, as what
// it covers is not charged elsewhere, asks: a gateway without an answer is asked again}; null for an invoice that is no customer's,
// whose own part's payments settle it as they are (GroupPayment.js).
function offers(orderId, orderPartSeqId, invoiceId) {
    const state = read(orderId)
    const invoice = state?.invoices.get(invoiceId)
    if (!invoice || !saleOf(state, invoiceId)) return null
    const isOwn = p =>
        madeFor(state, p) ? p.forInvoiceId === invoiceId : !p.orderPartSeqId || p.orderPartSeqId === orderPartSeqId
    // money made for the invoice that names no order
    const named = rows(PAYMENT, {forInvoiceId: invoiceId}).filter(
        p => !p.orderId && !p.refundForPaymentId && p.isGroupPayment !== "Y" && p.paymentTypeEnumId === "PtInvoicePayment"
    )
    const moneys = moneyOf(named.filter(taken))
    for (const payment of named) {
        const {money, aside} = moneys.get(payment.paymentId) || {money: toDecimal(payment.amount ?? 0), aside: null}
        const {paymentId} = payment
        state.payments.push({
            payment,
            paymentId,
            taken: taken(payment),
            money: zero,
            waiting: money,
            aside,
            forInvoiceId: invoiceId
        })
    }
    const may = undecided(
        state.payments
            .map(p => p.payment)
            .filter(p => ["PmntProposed", "PmntPromised", "PmntAuthorized", "PmntDeclined"].includes(p.statusId))
    )
    for (const p of state.payments) {
        if (p.foreign?.compare(0) > 0 && isOwn(p) && (p.taken || may.has(p.paymentId)))
            Object.assign(p, {aside: "currency", waiting: owed(invoice)})
        else if (may.has(p.paymentId))
            Object.assign(p, {aside: may.get(p.paymentId), waiting: p.payment.orderId ? p.money : p.waiting})
        else if (p.taken && !p.aside && isOwn(p) && !between(p, invoice) && p.payment.amountUomId === invoice.currencyUomId)
            Object.assign(p, {aside: "payer", waiting: p.money})
        // here it covers what it would pay
        if (p.aside) p.money = p.waiting
    }
    // what waits goes first to what else the part owes, as it will once it is used
    let owes = sum(
        [...state.invoices.keys()].filter(
            id => id !== invoiceId && receivable(state, id) && state.partsOf(id).includes(orderPartSeqId)
        ),
        id => owed(state.invoices.get(id))
    )
    const own = state.payments
        .filter(p => isOwn(p) && p.money.compare(0) > 0 && (p.aside || between(p, invoice)))
        .map(p => {
            const first = p.aside && p.aside !== "currency" && p.forInvoiceId !== invoiceId ? min(owes, p.money) : zero
            owes = owes.subtract(first)
            return Object.assign({}, p, {amount: p.money.subtract(first)})
        })
        .filter(p => p.amount.compare(0) > 0)
    // one authorized for a cancelled part is not charged
    const live = p => p.taken || !state.parts.some(part => part.orderPartSeqId === p.orderPartSeqId && ended(part))
    const others = overs(state, unique([orderPartSeqId, ...state.partsOf(invoiceId)])).filter(p => between(p, invoice))
    const charged = p => !p.taken && live(p) && charges(p.payment)
    const turn = p => (p.aside ? 1 : p.taken ? 0 : 2)
    return [...own, ...others]
        .filter(p => p.taken || p.aside || charged(p))
        .sort((a, b) => turn(a) - turn(b))
        .map(p => ({
            payment: p.payment,
            amount: p.amount,
            taken: p.taken,
            ownPart: own.some(row => row.paymentId === p.paymentId),
            waits: p.aside ? waitsFor(p, invoiceId) : null,
            asks: !!p.aside && charged(p)
        }))
}

// ===== money taken over the order's receivables =====
// The applications to make now: [{paymentId, invoiceId, amount}].
function plan(orderId) {
    const state = read(orderId)
    if (!state) return []
    const due = [...state.invoices.values()].filter(({invoiceId}) => receivable(state, invoiceId))
    const money = state.payments.filter(p => p.taken && p.money.compare(0) > 0)
    if (!due.length || !money.length) return []
    const found = []
    const use = (p, invoice, most) => {
        const amount = min(min(p.money, owed(invoice)), most)
        if (amount.compare(0) <= 0 || !between(p, invoice)) return zero
        found.push({paymentId: p.paymentId, invoiceId: invoice.invoiceId, amount})
        const real = state.payments.find(row => row.paymentId === p.paymentId)
        real.money = real.money.subtract(amount)
        state.invoices.set(
            invoice.invoiceId,
            Object.assign(lib.map(state.invoices.get(invoice.invoiceId)), {unpaidTotal: owed(invoice).subtract(amount)})
        )
        return amount
    }
    const now = invoiceId => state.invoices.get(invoiceId)
    for (const {invoiceId} of due) {
        const parts = state.partsOf(invoiceId)
        for (const p of money)
            if (madeFor(state, p) ? p.forInvoiceId === invoiceId : !p.orderPartSeqId || parts.includes(p.orderPartSeqId))
                use(p, now(invoiceId), p.money)
    }
    // each part's own invoices have what they take of its money, so what is over then changes by its use alone
    const left = due.some(({invoiceId}) => owed(now(invoiceId)).compare(0) > 0) ? overs(state).filter(p => p.taken) : []
    for (const {invoiceId} of due) {
        const parts = state.partsOf(invoiceId)
        for (const p of left)
            if (!parts.includes(p.orderPartSeqId)) p.amount = p.amount.subtract(use(p, now(invoiceId), p.amount))
    }
    return found
}
// The time an application is dated: null for that of the later document, or now where the books of that day take no more of it.
function dateFor({effectiveDate}, {invoiceId, invoiceDate, fromPartyId}) {
    const later = Number(effectiveDate ?? 0) > Number(invoiceDate ?? 0) ? effectiveDate : invoiceDate
    return later && guard().closedOn(fromPartyId, later, invoiceId) ? ec.user.nowTimestamp : null
}
// A change in the way ends the wait before the database looks for a deadlock, so it is never the other change that fails.
const WAIT = "400ms"
const inTheWay = text => /lock timeout|deadlock|could not serialize/i.test(text)
// What set the running application off and who did, for the history of the invoice it pays (InvoiceSettlement.js paid)
const BECAUSE = "OrderSettlement.because"
function applyOne(orderId, wanted, tries, because) {
    for (let i = 0; i < tries; i++) {
        try {
            ec.transaction.runRequireNew(null, "Error applying a payment of order " + orderId, () => {
                if (ec.entity.getDatabaseConfName(PAYMENT) === "postgres")
                    ec.entity.runSqlStatement(
                        ec.entity.getEntityGroupName(PAYMENT) || "transactional",
                        "SET LOCAL lock_timeout = '" + WAIT + "'",
                        1
                    )
                const {paymentId, invoiceId} = wanted
                ec.resource
                    .script("component://mr-mantle/service/mantle/account/PaymentSettlement.js")
                    .execute("lockApplication", {paymentIds: [paymentId], invoiceIds: [invoiceId]})
                // as the order is now that both are locked
                const current = plan(orderId).find(row => row.paymentId === paymentId && row.invoiceId === invoiceId)
                if (!current) return
                const appliedDate = dateFor(one(PAYMENT, {paymentId}), one(INVOICE, {invoiceId}))
                ec.context.sharedMap[BECAUSE] = because
                // a customer's payment to the organization, checked here: its application posts there though no user of it makes it
                ec.context.sharedMap[guard().PORTAL_PAYMENT] = paymentId
                call("mantle.account.PaymentServices.apply#InvoicePayment", {
                    ...current,
                    ...(appliedDate ? {appliedDate} : {})
                })
            })
            return true
        } catch (error) {
            const text = [String(error.message || error), ec.message.getErrorsString()].filter(Boolean).join(" ")
            ec.message.clearErrors()
            if (inTheWay(text)) continue
            ec.logger.warn(
                "Payment " +
                    wanted.paymentId +
                    " of order " +
                    orderId +
                    " is not applied to invoice " +
                    wanted.invoiceId +
                    ": " +
                    text
            )
            return true
        } finally {
            delete ec.context.sharedMap[guard().PORTAL_PAYMENT]
            delete ec.context.sharedMap[BECAUSE]
        }
    }
    return false
}
// settle#OrderPayments. again: a worker's turn, which waits longer. because: what set it off and who did.
function settle({orderId, again, because}) {
    ec.artifactExecution.runAsSystem(() => {
        const left = plan(orderId).filter(wanted => !applyOne(orderId, wanted, again ? 100 : 3, because))
        if (!left.length) return
        if (!again) ec.service.async().name(SETTLE).parameters({orderId, again: true, because}).call()
        else ec.logger.warn("Order " + orderId + " has money no invoice took: another change was in the way")
    })
}
// Who makes the running change, to say after it
function byUser() {
    const userId = ec.user.userId || ec.resource.script("component://mr-mantle/service/mantle/party/OtherCompany.js").worker()
    return userId ? ", by user " + userId : ""
}
// change: what makes it, in words, as "Payment 1 was taken"
function settleLater(orderId, change) {
    if (!orderId || !find(BILLING, {orderId}).count()) return
    const because = change + byUser()
    ec.service.special().name(SETTLE).parameters({orderId, because}).runOnCommit()
}
// settle#WaitingOrderPayments: the orders that have money taken beside an unpaid invoice, each settled as after a change of it: what a
// server that stopped, or another change in the way, left. Those that wait for a person are looked at and left. It ends after so
// many orders with something to apply, or so many minutes. Then OrderReleases.js releaseWaiting has releaseMinutes of its own.
// inTurn: a list from another seventh of it each day, so none of it is always last.
function inTurn(ids, now = Date.now()) {
    const sorted = unique(ids).sort()
    const from = Math.floor((sorted.length * (Math.floor(now / 86400000) % 7)) / 7)
    return [...sorted.slice(from), ...sorted.slice(0, from)]
}
function settleWaiting({limit, minutes, releaseMinutes}) {
    const until = Date.now() + minutes * 60000
    const {conditionFactory: factory} = ec.entity
    const paid = Array.from(
        find(PAYMENT, {paymentTypeEnumId: "PtInvoicePayment", refundForPaymentId: null})
            .condition("statusId", "in", ["PmntDelivered", "PmntConfirmed"])
            .condition("orderId", "is-not-null", null)
            .condition(
                factory.makeCondition(
                    factory.makeCondition("unappliedTotal", "greater", 0),
                    "or",
                    factory.makeCondition("unappliedTotal", "is-null", null)
                )
            )
            .selectFields(["orderId"])
            .distinct(true)
            .list(),
        row => row.orderId
    )
    const orderIds = []
    for (let i = 0; i < paid.length; i += 500) {
        const billings = Array.from(
            find(BILLING)
                .condition("orderId", "in", paid.slice(i, i + 500))
                .condition("invoiceId", "is-not-null", null)
                .selectFields(["orderId", "invoiceId"])
                .distinct(true)
                .list()
        )
        const unpaid = new Set(
            rowsIn(INVOICE, "invoiceId", unique(billings.map(row => row.invoiceId)))
                .filter(row => openStatuses.includes(row.statusId) && owed(row).compare(0) > 0)
                .map(row => row.invoiceId)
        )
        orderIds.push(...unique(billings.filter(row => unpaid.has(row.invoiceId)).map(row => row.orderId)))
    }
    const settled = []
    let failed = 0
    for (const orderId of inTurn(orderIds)) {
        if (settled.length >= limit || Date.now() > until) {
            ec.logger.warn(
                "The settling of order payments ended before all of " + orderIds.length + " orders; the next run goes on"
            )
            break
        }
        try {
            if (!plan(orderId).length) continue
            settled.push(orderId)
            settle({orderId, again: true, because: "Settled by the daily job"})
        } catch (error) {
            failed++
            ec.message.clearErrors()
            ec.logger.error("The payments of order " + orderId + " are not settled: " + error.message)
        }
    }
    const released = ec.resource
        .script("component://mr-mantle/service/mantle/account/OrderReleases.js")
        .releaseWaiting({limit, minutes: releaseMinutes})
    return {orderIds: settled, releasedOrderIds: released, failed}
}
// After the posting of a payment that waited in the error journal
function posted(paymentId) {
    const payment = one(PAYMENT, {paymentId})
    if (payment && payment.isGroupPayment !== "Y" && !payment.refundForPaymentId)
        settleLater(payment.orderId, "Payment " + paymentId + " was posted")
}
// After a payment's status changed: a refund paid out leaves nothing, one called off gives the money back.
function paymentChanged(paymentId) {
    const payment = one(PAYMENT, {paymentId})
    if (!payment || payment.isGroupPayment === "Y") return
    if (payment.statusId === "PmntAuthorized")
        return ec.resource.script("component://mr-mantle/service/mantle/account/OrderReleases.js").authorized(paymentId)
    if (!payment.refundForPaymentId)
        settleLater(payment.orderId, "Payment " + paymentId + (taken(payment) ? " was taken" : " ended"))
    else if (!taken(payment))
        settleLater(one(PAYMENT, {paymentId: payment.refundForPaymentId})?.orderId, "Refund " + paymentId + " was called off")
}
const orderOf = invoiceId => {
    const [orderId, another] = unique(rows(BILLING, {invoiceId}).map(row => row.orderId))
    return another ? null : orderId
}
// Whether an invoice is a customer's of an order of ours, and the parts of it that it bills.
function saleParts(orderId, invoiceId) {
    const state = read(orderId)
    return state && saleOf(state, invoiceId) ? state.partsOf(invoiceId) : []
}
;({
    offers,
    charges,
    unposted,
    dateFor,
    settle,
    settleLater,
    settleWaiting,
    inTurn,
    leftOver,
    requireWanted,
    paidUp,
    byUser,
    posted,
    paymentChanged,
    orderOf,
    saleParts,
    plan,
    because: () => ec.context.sharedMap[BECAUSE] || null
})
