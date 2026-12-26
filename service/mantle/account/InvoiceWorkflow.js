// Invoice controls over Mantle's invoice services: the access scope, the period and lock check, the guarded state change,
// the linked credit's cap, line allocation and application, and the receivables queue with its summary.
// hemp: mr-mantle:process/ApproveBill mr-mantle:process/CreditInvoice mr-mantle:process/IssueInvoice
const lib = ec.resource.script("component://mr-mantle/service/mantle/account/InvoiceWorkflowLib.js")
const guard = ec.resource.script("component://mr-mantle/service/mantle/ledger/PostingGuard.js")
const {find, one, rows, call, denied, has} = lib
const books = ec.resource.script("component://mr-mantle/service/mantle/account/InvoiceOrganizations.js")
const balances = ec.resource.script("component://mr-mantle/service/mantle/ledger/InvoiceBalances.js")
const gatewaySends = () => ec.resource.script("component://mr-mantle/service/mantle/account/GatewaySends.js")
// a book's approval on the one approval model (AakInvoice, AakPayable) and the invoice's contributors
const approvals = ec.resource.script("component://mr-mantle/service/mantle/account/InvoiceApprovals.js")
const I = lib.invoiceEntity
const T = "mantle.ledger.transaction.AcctgTrans"
const {draftStatuses} = lib
const changeableStatuses = [...draftStatuses, "InvoiceFinalized", "InvoiceApproved", "InvoiceSent"]
const stateActions = {
    InvoiceFinalized: "finalize",
    InvoiceApproved: "approve",
    InvoiceCancelled: "cancel",
    InvoiceInProcess: "resume",
    InvoiceReceived: "receive",
    InvoiceSent: "sent"
}

// The seller's issue can post both books. Its buyer approves the same issue without re-posting it.
function intercompanyBill(found) {
    const record = found.record
    return (
        !found.receivable &&
        !!books.side(record.invoiceId, null, "receivable") &&
        balances.openStatuses.includes(record.statusId)
    )
}
// A posting of the invoice that stands (posted, neither a reversal nor reversed), of one organization or any.
function livePosting(invoiceId, organizationPartyId = null) {
    const conditions = Object.assign({invoiceId, isPosted: "Y"}, organizationPartyId ? {organizationPartyId} : {})
    return rows(T, conditions).some(row => !row.reverseOfAcctgTransId && !row.reversedByAcctgTransId)
}
// The legacy edit services (update#Invoice, update#InvoiceClosed, update#InvoiceItem, update#InvoiceItemClosed,
// update#InvoiceItemAdjustment, create# and delete#InvoiceItem, an unlinked create#InvoiceCreditMemo's original) as a
// person calls them (a screen, REST): the side's edit permission in an organization the user works in (lib.writeInvoice,
// as store#InvoiceDraft* check), and, unless closed (update#InvoiceClosed's fields, an issued invoice's line), a draft with
// no posting that stands. A call from another Mantle service is that service's to check, as PostingGuard.requirePostedEdit
// asks it (EntityLib.personCall), and so is a call with no user (a data load, a job: holdScopeRefusal's rule); with personOnly (create#
// and delete#InvoiceItem, which Mantle's own services call on invoices of every kind) such a call skips the posting check too.
function legacyEdit(p) {
    const person = lib.entityLib.personCall()
    if (person) lib.writeInvoice({invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId || null})
    if (p.lastUpdatedStamp != null) lib.revision(one(I, {invoiceId: p.invoiceId}), p.lastUpdatedStamp)
    if (!p.closed && (person || !p.personOnly) && livePosting(p.invoiceId))
        denied("INVOICE_POSTED", "Invoice " + p.invoiceId + " is posted; correct it with a linked credit")
    // a person's edit of a draft: they are its contributor, as the draft stores' (recordChange)
    if (person && !p.closed) recordChange(p)
    return {}
}
// The split of a line by facility, asset or party (create#, update#, delete# and distribute#InvoiceItemDetail): the checks
// of create# and delete#InvoiceItem, the invoice locked, legacyEdit's for a person, and for anyone a status in which lines change.
function splitEdit(p) {
    const invoice = p.invoiceId ? ec.entity.find(I).condition("invoiceId", p.invoiceId).forUpdate(true).one() : null
    if (!invoice) denied("INVOICE_UNAVAILABLE", "Invoice " + (p.invoiceId || "") + " not found")
    legacyEdit({invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId, personOnly: true})
    if (!books.editable(invoice))
        denied("INVOICE_NOT_EDITABLE", "Invoice " + p.invoiceId + " is not in a status that allows change")
    return {}
}
// A person's link of an invoice's lines to an order or a shipment, or its end (apply# and unapply#InvoiceItem...; Marble): the edit
// permission of the invoice's side in an organization the user works in, whatever its status, since a bill is linked once entered.
// lines: the order lines whose links change, locked before the organization and the invoice (OrderLocks.js).
function linkEdit(p) {
    const request = {invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId || null}
    const person = lib.entityLib.personCall()
    if (person) lib.writeInvoice(request, false)
    ec.resource.script("component://mr-mantle/service/mantle/order/LineUnits.js").lock(p.lines || [])
    if (person) lib.writeInvoice(request)
    return {}
}
// post#Invoice as a person calls it (Edit Invoice's Post, REST), for an issued invoice or approved bill whose posting did not
// happen: the side's edit permission, which issues it, or the ledger's authority over a document's posting (PostingGuard.js
// mayPostDocument), in an organization the user works in; with postedEdit, what takes a posting out or reverses it, the posted
// ledger's edit too. The rules that post it (AccountingLedger.secas.xml) go on.
function posting(p) {
    if (!lib.entityLib.personCall() || lib.entityLib.ruleBeneath()) return {}
    const {permission} = lib.invoice({invoiceId: p.invoiceId})
    if (!has(permission) && !guard.mayPostDocument())
        denied("PERMISSION_DENIED", permission + " or ACCOUNTING_GL_POST is required to post an invoice")
    if (p.postedEdit) guard.requirePostedEdit(p.postedEdit)
    return {}
}
// A cancel of an invoice as a person calls it (cancel#Invoice, cancel#InvoiceAndPayments, cancel#PaymentAndInvoices; REST): the
// side's edit permission in an organization the user works in, and the posted ledger's edit where its posting is reversed, which
// one only set back to unpaid (isKept, unpay#Invoice) keeps.
function cancellation({invoiceId, isKept}) {
    if (!lib.entityLib.personCall() || lib.entityLib.ruleBeneath()) return {}
    lib.writeInvoice({invoiceId})
    if (!isKept && livePosting(invoiceId)) guard.requirePostedEdit("Cancelling a posted invoice")
    return {}
}
// send#CustomerPastDueEmail as a person calls it (Edit Invoice): RECEIVABLE_EDIT in the organization owed, and the addresses given
// only the customer's and its contacts', as an order's email takes them (OrderConfirmations.js).
function pastDueSend(p) {
    if (!lib.entityLib.personCall()) return {}
    lib.organization(p.fromPartyId, "RECEIVABLE_EDIT")
    ec.resource
        .script("component://mr-mantle/service/mantle/order/OrderConfirmations.js")
        .requireCustomerAddresses([p.toPartyId], Array.from(p.toAddresses || []))
    return {}
}
// create#Invoice as a person calls it: the side's edit permission in an organization the user works in, the books' one.
function creation(p) {
    if (!lib.entityLib.personCall()) return {}
    lib.organization(p.organizationPartyId, p.receivable ? "RECEIVABLE_EDIT" : "PAYABLE_EDIT")
    return serviceKept(p)
}
// What a person's create#Invoice and update#Invoice do not set: the prompt discount's mark (create#InvoiceCreditMemo), the
// rate of the posting, an opening setup's run and a pay run's origin, which Mantle's services keep and its rules read; and on
// a change the invoice a credit is of (creditNeedsApprover). A value equal to the stored one passes: a form may send it back.
const keptFields = [
    "workflowSourceKey",
    "exchangeRate",
    "exchangeRateDate",
    "exchangeRateSource",
    "exchangeRateToUomId",
    "openingSetupRunId",
    "payrollOrigin"
]
function serviceKept(p) {
    if (!lib.entityLib.personCall()) return {}
    const stored = p.invoiceId ? one(I, {invoiceId: p.invoiceId}) : null
    for (const field of stored ? [...keptFields, "creditForInvoiceId"] : keptFields)
        if (field in p.fields && String(p.fields[field] ?? "") !== String(stored?.[field] ?? ""))
            denied("FIELD_NOT_EDITABLE", "Accounting keeps " + field + " of an invoice; it is not edited")
    return {}
}
// The status asked of an invoice made from an order part or a shipment (create#EntireOrderPartInvoice,
// create#SalesShipmentInvoices, create#PurchaseShipmentInvoices). Called by a person: the side's edit permission in the
// invoice's organization; a sale's invoice is finalized by changeState, with its approval, period and posting checks, and a
// bill stays a draft for its approver (approve#Payable). A Mantle service's own status is set as given.
function requestedState(p) {
    const person = lib.entityLib.personCall()
    const scope = person ? lib.writeInvoice({invoiceId: p.invoiceId}) : null
    if (!p.statusId || p.statusId === one(I, {invoiceId: p.invoiceId}).statusId) return {}
    if (!person) {
        books.change({invoiceId: p.invoiceId, statusId: p.statusId})
        return {}
    }
    if (!scope.receivable) denied("APPROVAL_REQUIRED", "A bill is made as a draft; a finance approver approves it")
    if (p.statusId !== "InvoiceFinalized") denied("STATE_ACTION_INVALID", "An invoice is made as a draft or finalized")
    const {invoiceId} = scope.record
    changeState({invoiceId, organizationPartyId: scope.organizationPartyId, action: "finalize", sourceVersion: lib.fingerprint(scope.record)})
    return {}
}
// adjust#Invoice as a person calls it (Edit Invoice's Adjust, REST): amount and quantity of an adjustment line of an issued
// invoice or approved bill. The side's edit permission in an organization the user works in; a type of the adjustment group;
// a named account active in the organization. A reduction clears a balance as a write-off does (SEC-BOS-127): INVOICE_APPROVE,
// unless with the invoice's earlier reductions it is within the write-off tolerance. An increase of an approved bill changes
// what its approver approved: where its organization's bills need an approval it is refused, unless the user is an approver
// of an organization that allows self-approval.
const lineTotal = row => toDecimal(row.amount ?? 0).multiply(row.quantity ?? 1)
function adjustment(p) {
    return checkAdjustment(p, lineTotal(p), p.itemTypeEnumId, p.overrideGlAccountId, p.itemDate)
}
// The same for a changed adjustment line (update#InvoiceItemAdjustment, and update#InvoiceItem before it calls that one).
function adjustmentChange(p) {
    const line = one("mantle.account.invoice.InvoiceItem", {invoiceId: p.invoiceId, invoiceItemSeqId: p.invoiceItemSeqId})
    const added = lineTotal({amount: p.amount ?? line.amount, quantity: p.quantity ?? line.quantity}).subtract(lineTotal(line))
    const changed = field => (p[field] && p[field] !== line[field] ? p[field] : null)
    return checkAdjustment(p, added, changed("itemTypeEnumId"), changed("overrideGlAccountId"), p.itemDate || line.itemDate)
}
function checkAdjustment(p, added, itemTypeEnumId, overrideGlAccountId, itemDate) {
    if (!lib.entityLib.personCall()) return {}
    const scope = lib.writeInvoice({invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId || null})
    const {record, organizationPartyId} = scope
    if (
        itemTypeEnumId &&
        ![itemTypeEnumId, one("moqui.basic.Enumeration", {enumId: itemTypeEnumId})?.parentEnumId].includes("ItemInvAdjust") &&
        !one("moqui.basic.EnumGroupMember", {enumGroupEnumId: "EngItemsAdjust", enumId: itemTypeEnumId})
    )
        denied("ADJUSTMENT_TYPE_INVALID", "Choose an adjustment type")
    if (overrideGlAccountId) lib.policy.account(organizationPartyId, overrideGlAccountId, itemDate || record.invoiceDate)
    if (added.compare(0) < 0) {
        const earlier = rows("mantle.account.invoice.InvoiceItem", {invoiceId: record.invoiceId, isAdjustment: "Y"})
            .map(lineTotal)
            .filter(total => total.compare(0) < 0)
            .reduce((sum, total) => sum.subtract(total), toDecimal(0))
        if (
            !has("INVOICE_APPROVE") &&
            !lib.writeOffTolerated(organizationPartyId, added.negate(), record.currencyUomId, record.invoiceId, null, earlier)
        )
            denied("ADJUSTMENT_APPROVAL_REQUIRED", "A reduction of this invoice is a write-off; ask a user who approves invoices")
    } else if (added.compare(0) > 0)
        // an intercompany invoice's total is its buyer's bill too
        for (const book of books.forInvoice(record.invoiceId)) {
            if (book.direction !== "payable" || book.statusId !== "InvoiceApproved" || !approvals.approvalRequired(book, added)) continue
            const own = book.organizationPartyId === organizationPartyId && has("INVOICE_APPROVE")
            if (!own || lib.policy.preference(organizationPartyId).allowAccountingSelfApproval !== "Y")
                denied("APPROVAL_REQUIRED", "This bill is approved at its total; enter the added charge as a bill of its own")
        }
    return {}
}
function isPosted(invoiceId) {
    return find(T, {invoiceId, isPosted: "Y"}).count() > 0
}
function requireDraft(scope) {
    if (!draftStatuses.includes(scope.record.statusId)) denied("INVOICE_NOT_DRAFT", "Only a draft invoice can be edited")
    if (isPosted(scope.record.invoiceId)) denied("INVOICE_POSTED", "Correct a posted invoice with a linked credit")
}
// The book day of the invoice must be in an open fiscal period and not behind an accounting lock the user has no exception
// for (PostingGuard's checks, which the posting itself runs again). A missing period is created by Mantle when it posts.
function period(scope, record = scope.record, lock = true) {
    if (record.invoiceDate == null) denied("INVOICE_DATE_REQUIRED", "Choose an invoice date")
    const day = lib.policy.bookDay(record.accountingDate, record.invoiceDate, scope.organizationPartyId)
    const fiscal = guard.fiscal(scope.organizationPartyId, record.invoiceDate, lock, [], day)
    const closed = fiscal.findings.filter(row => row.code !== "PERIOD_MISSING")
    if (closed.length) denied(closed[0].code, closed.map(row => row.message).join("; "))
    const transaction = {organizationPartyId: scope.organizationPartyId, transactionDate: record.invoiceDate, acctgTransId: null}
    const locks = guard.postingLocks(transaction, ["all", scope.receivable ? "sales" : "purchases"], lock, day)
    if (locks.findings.length) denied(locks.findings[0].code, "Invoice date is protected by an accounting lock")
}
// The credits of an invoice, cancelled ones aside, cannot exceed its total: of the one a credit is linked to, or of each that
// a return's credit is over.
function creditCap(record) {
    for (const invoiceId of lib.creditedIds(record))
        if (lib.creditedTotal(invoiceId).compare(one(I, {invoiceId})?.invoiceTotal ?? 0) > 0)
            denied("CREDIT_EXCEEDS_INVOICE", "Credits cannot exceed the original invoice total")
}

// The invoice and its organization for a read, a write or an approval: the side's permission, the organization the user
// works in, and no counterparty another user keeps private. need "draft" also checks a draft that is not posted, its
// revision when checkRevision is set, and the period of the invoice date (or of periodDate, a new date). The invoice comes
// with its party and status names and stored totals; version adds its sourceVersion, capabilities what the user may do.
// need "projectRead" reads it as its project billing editor (lib.projectEditorOf); projectBilling adds that check to
// another need (a project's send), on the same read of the invoice.
function scope(p) {
    const need = p.need || "read"
    const found =
        need === "read"
            ? lib.readInvoice(p)
            : need === "projectRead"
              ? lib.invoice(p)
              : need === "approve"
                ? lib.invoice(p, "INVOICE_APPROVE", true)
                : lib.writeInvoice(p)
    if (need === "projectRead" || p.projectBilling) lib.requireProjectEditor(found)
    const record = found.record
    if (need === "draft") {
        requireDraft(found)
        if (p.checkRevision) lib.revision(record, p.lastUpdatedStamp)
        period(found, p.periodDate ? Object.assign(lib.map(record), {invoiceDate: p.periodDate, accountingDate: null}) : record)
    }
    const names = lib.partyNames([record.fromPartyId, record.toPartyId])
    const status = one("moqui.basic.StatusItem", {statusId: record.statusId})
    const result = {
        invoice: Object.assign(lib.invoiceDisplay(record, found.organizationPartyId), {
            fromName: names[record.fromPartyId] || "",
            toName: names[record.toPartyId] || "",
            statusDescription: status?.description || record.statusId
        }),
        organizationPartyId: found.organizationPartyId,
        receivable: found.receivable,
        partyId: found.partyId,
        editPermission: found.permission,
        totals: lib.storedTotals(record)
    }
    if (p.version || p.capabilities) result.sourceVersion = lib.fingerprint(record)
    if (p.capabilities) result.capabilities = capabilities(found, result.totals)
    return result
}
// What issuing a draft of a sales order charges, in words, "" when nothing (GroupPayment.js issueCharges).
function issueChargeText(invoiceId) {
    const charges = ec.resource.script("component://mr-mantle/service/mantle/account/GroupPayment.js").issueCharges(invoiceId)
    if (!charges.length) return ""
    const methods = ec.resource
        .script("component://mr-mantle/service/mantle/order/OrderFacts.js")
        .methodTexts(charges.map(row => row.paymentMethodId))
    return charges
        .map(({amount, amountUomId, paymentMethodId}) => {
            const card = paymentMethodId && one("mantle.account.method.CreditCard", {paymentMethodId})
            const last4 = lib.entityLib.lastFour(card?.cardNumber)
            const values = {
                amountText: ec.l10n.formatCurrency(amount, amountUomId),
                methodText: last4 || methods.get(paymentMethodId) || ec.l10n.localize("the payment's method")
            }
            return last4
                ? ec.resource.expand("This charges ${amountText} to the card ending ${methodText}.", "", values)
                : ec.resource.expand("This charges ${amountText} to ${methodText}.", "", values)
        })
        .join(" ")
}
// What the user may do with an invoice, by the same rules the services apply.
function capabilities(found, totals) {
    const record = found.record
    const canEdit = has(found.permission)
    const draft = draftStatuses.includes(record.statusId) && (found.receivable || record.statusId !== "InvoiceInProcess")
    const intercompany = intercompanyBill(found)
    const preference = draft || intercompany ? lib.policy.preference(found.organizationPartyId) : null
    // a rule of the book's kind that applies, or the default step where the organization approves its invoices
    const approvalRequired =
        draft &&
        (!found.receivable || bookNeedsApproval(record, found) || creditNeedsApprover(found)) &&
        !approvedNow(record)
    const canFinalize = canEdit && draft && !approvalRequired
    const approveRefusal = draft || intercompany ? approvalRefusal(record, preference) : null
    const posted = isPosted(record.invoiceId)
    const issued = !draftStatuses.includes(record.statusId) && record.statusId !== "InvoiceCancelled"
    const canChangeExistingState =
        canEdit && totals.appliedPayments.isZero() && !posted && changeableStatuses.includes(record.statusId)
    return {
        canReadLedger: ["ACCOUNTING_VIEW", "ACCOUNTING_GL_POST", "ACCOUNTING_ADMIN"].some(has),
        canDraftEdit: canEdit && draft && !posted,
        approvalRequired,
        canApprove: (draft || intercompany) && !approveRefusal,
        // a draft its editor may not approve, sent to those who may (request#InvoiceApproval)
        canRequestApproval: canEdit && found.receivable && approvalRequired && !!approveRefusal,
        // a bill sent for approval (an incoming one)
        canReceive: canEdit && record.statusId === "InvoiceIncoming" && !posted,
        intercompanyBill: intercompany,
        // why the user may not approve the draft, in their words, for the action shown disabled
        approveRefusal,
        canFinalize,
        // what the draft's issue charges, for its confirmation
        issueChargeText:
            found.receivable && draft && (canFinalize || (approvalRequired && !approveRefusal))
                ? issueChargeText(record.invoiceId)
                : "",
        canSend:
            canEdit &&
            (!draft || canFinalize) &&
            found.receivable &&
            ["InvoiceInProcess", "InvoiceFinalized", "InvoiceSent", "InvoiceAcked"].includes(record.statusId),
        canCredit: canEdit && issued,
        canApply: canEdit && issued && !balances.isCredit(record) && totals.unpaidTotal.compare(0) > 0,
        canCancel: canChangeExistingState,
        canResume: canChangeExistingState && !draft,
        // the guarded cancel with payments, where Cancel is refused (applied or posted): reversing postings needs
        // ACCOUNTING_POSTED_EDIT
        canCancelWithPayments:
            canEdit &&
            record.statusId !== "InvoiceCancelled" &&
            !canChangeExistingState &&
            (!(posted || !totals.appliedPayments.isZero()) || has("ACCOUNTING_POSTED_EDIT")) &&
            // money a gateway took is refunded first
            !ownPayments(record.invoiceId).some(({paymentId}) => gatewaySends().staysPaid(paymentId)),
        canReinstate: canEdit && record.statusId === "InvoiceCancelled",
        canReverse:
            canEdit &&
            found.receivable &&
            record.statusId === "InvoiceInProcess" &&
            !record.creditForInvoiceId &&
            totals.invoiceTotal.compare(0) < 0 &&
            !posted &&
            totals.appliedPayments.isZero()
    }
}
// The organization for a new document, with the permission named.
function organization(p) {
    return {organizationPartyId: lib.organization(p.organizationPartyId, p.permission || null, !!p.lock)}
}
// Which of the permissions named the user holds, as the finance services decide it (ProductAccess.has: an administrator
// holds each, a project client none).
function permissions(p) {
    return Object.fromEntries(Array.from(p.permissions || []).map(permission => [permission, has(permission)]))
}
function check(p) {
    if (p.check === "creditCap") creditCap(one(I, {invoiceId: p.invoiceId}))
    else denied("CHECK_UNKNOWN", "Unknown invoice check " + p.check)
    return {}
}

// A user who changed a draft is a contributor of the invoice (ApprovalContributor), and the approvals of its books no longer
// hold (voided): none of its contributors approves it (SEC-BOS-126).
function recordChange(p) {
    const userId = ec.user.userId
    if (!userId) return {}
    approvals.contributeInvoice(p.invoiceId)
    approvals.invoiceChanged(p.invoiceId)
    return {}
}
const changedByCurrentUser = record => !!approvals.contributionOf(approvals.INVOICE, record.invoiceId)
// The user's own changes refuse its approval: its creator and anyone who changed its lines, amounts or header since
// (SEC-BOS-126), unless the organization allows self-approval.
function selfApprovalRefusal(record, preference) {
    const contribution = approvals.contributionOf(approvals.INVOICE, record.invoiceId)
    if (preference.allowAccountingSelfApproval === "Y" || !contribution) return null
    return contribution === "changer"
        ? "You changed this invoice; another finance approver must approve it"
        : "Another finance approver must approve this invoice"
}
// Why the user may not approve a draft, or null when they may: by the same rules approve applies.
function approvalRefusal(record, preference) {
    if (!has("INVOICE_APPROVE")) return "A finance approver must approve this invoice"
    return selfApprovalRefusal(record, preference)
}
// The user's approval of the invoice's book: true when it is complete (every step the organization's rules ask approved), false
// when another approver's step waits (the user's decision is kept, and the invoice stays as it is).
function approve(scope, preference) {
    lib.requirePermission("INVOICE_APPROVE")
    const record = scope.record
    const selfApproved = changedByCurrentUser(record)
    const refusal = selfApprovalRefusal(record, preference)
    if (refusal) denied("SELF_APPROVAL_DENIED", refusal)
    return recordApproval(record, selfApproved).complete
}
// The approver of this version of an invoice on its organization's book (an approval of the one model at the draft's
// fingerprint: AakInvoice or AakPayable: the engine's request and decision where the kind requires one, else recorded), with
// the book's new status where one is given once the approval is complete. source: AdsPerson, or AdsImport for an opening
// bill; recorded: the user's decision recorded though a step applies (R39's payer of a bill its organization does not approve).
function recordApproval(record, selfApproved, change = {}, source = "AdsPerson", recorded = false) {
    const decided = approvals.approveBook(record, selfApproved, source, recorded)
    if (decided.complete && Object.keys(change).length)
        books.set({
            invoiceId: record.invoiceId,
            organizationPartyId: record.organizationPartyId,
            direction: record.direction,
            ...change
        })
    return decided
}
const payable = p => books.project(one(I, {invoiceId: p.invoiceId}), books.requireSide(p.invoiceId, p.organizationPartyId, "payable"))
// A received bill approved as a step of another Mantle service, which checked its caller (a return's credit, respond#ReturnItems):
// the user running it is the approver, and with no user (a job) the approval names none. Where the organization requires
// invoice approval it is approved as any of its bills is: by a finance approver (INVOICE_APPROVE) who did not draft or change
// it, or by one who did only where the organization allows self-approval (APPROVAL_REQUIRED, SELF_APPROVAL_DENIED: the
// response, and the credit it would pay out, are refused). A return's credit is no longer approved regardless.
function approveBill(p) {
    const record = payable(p)
    const preference = lib.policy.preference(record.organizationPartyId)
    // a rule of the kind that applies to the bill (its amount band), or the default step where the organization approves its
    // bills: not the switch alone
    const required = approvals.approvalRequired(record)
    if (required) {
        if (!ec.user.userId || !has("INVOICE_APPROVE"))
            denied("APPROVAL_REQUIRED", "Bill " + record.invoiceId + " is not approved: a finance approver must approve it")
        const refusal = selfApprovalRefusal(record, preference)
        if (refusal) denied("SELF_APPROVAL_DENIED", refusal)
    }
    // where the organization does not approve its bills, the calling service's step is the approval, recorded as its user's
    const decided = recordApproval(record, !!ec.user.userId && changedByCurrentUser(record), {statusId: "InvoiceApproved"},
        "AdsPerson", !required)
    // a step of the step's caller cannot wait for another approver: its response and payout are refused instead
    if (!decided.complete)
        denied("APPROVAL_REQUIRED", "Bill " + record.invoiceId + " needs another approver's approval before it is approved")
}
// A payment of a received bill nobody approved (R39): refused where the organization requires invoice approval. Where it does
// not, the payer is its approver, marked self-approved, by the permission, the checks, the posting and the budget conversion
// of any bill's approval (a Stop budget refuses the payment); a payment with no user (a job, a gateway's callback) has nobody to record and is
// refused too.
function approveByPayer(p) {
    // two payments of a bill delivered at once approve it once: the second waits here and reads what the first left
    ec.resource.script("component://mr-mantle/service/mantle/account/PaymentSettlement.js")
        .execute("lockApplication", {invoiceIds: [p.invoiceId]})
    const key = {invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId, direction: "payable"}
    const record = books.project(one(I, {invoiceId: p.invoiceId}),
        find("mantle.account.invoice.InvoiceOrganization", key).useCache(false).forUpdate(true).one())
    if (["InvoiceApproved", "InvoicePmtSent", "InvoiceBilledThrough"].includes(record.statusId)) return
    const bill = "Bill " + record.invoiceId
    // a rule of the kind applies to the bill (its amount band, the organization's rules), or the default step where the
    // organization approves its bills: its approvers decide it, never its payer; the payer is recorded only where none applies
    if (approvals.approvalRequired(record))
        denied("APPROVAL_REQUIRED", bill + " is not approved: a finance approver must approve it before it is paid")
    // a bill still being entered is approved once received; its payment waits for it (apply#PaymentForInvoice)
    if (record.statusId === "InvoiceIncoming") return
    if (record.statusId === "InvoiceInProcess")
        denied("APPROVAL_REQUIRED", bill + " is not approved: its seller has not issued it yet")
    if (!ec.user.userId) denied("APPROVAL_REQUIRED", bill + " is not approved: an automatic payment cannot approve it")
    if (!has("INVOICE_APPROVE")) denied("APPROVAL_REQUIRED", bill + " is not approved: a finance approver must approve or pay it")
    const scope = {record, organizationPartyId: record.organizationPartyId, receivable: false}
    period(scope)
    if (intercompanyBill(scope)) requireSellerPosting(scope)
    requireComplete(scope)
    recordApproval(record, true, {statusId: "InvoiceApproved", statusId_changeReason: "Approved by its payer"}, "AdsPerson", true)
    requirePosting(scope)
    call("mantle.other.BudgetServices.convert#Commitment", {invoiceId: record.invoiceId})
}
// SEC-BOS-127: a customer credit linked to an issued invoice (creditForInvoiceId) clears its balance, so it is issued only by
// an approver (approve: INVOICE_APPROVE, never its drafter or a changer), unless it is a return's credit (its
// ReturnItemBilling rows: the return settlement's own rules), a prompt-payment discount PaymentTerms confirmed (its source key,
// set by create#InvoiceCreditMemo; a line's item type is no proof, the clerk types it) or within the organization's write-off
// tolerance, the credits it let through for the same invoice before counted. A customer credit that names no invoice clears
// whichever it is applied to, so the same holds for it, with no tolerance.
function creditNeedsApprover(scope) {
    const record = scope.record
    if (!scope.receivable || !(record.creditForInvoiceId || balances.isCredit(record))) return false
    if (find("mantle.order.return.ReturnItemBilling", {invoiceId: record.invoiceId}).count()) return false
    if (!record.creditForInvoiceId) return true
    if (record.workflowSourceKey === lib.promptDiscountKey(record.creditForInvoiceId)) return false
    return !lib.writeOffTolerated(
        scope.organizationPartyId,
        lib.totals(record).invoiceTotal,
        record.currencyUomId,
        record.creditForInvoiceId,
        record.invoiceId
    )
}
const approvedNow = record => approvals.approvedNow(record)
// A book needs an approval now: a rule of its kind applies, or the default step (InvoiceApprovals.js approvalRequired).
const bookNeedsApproval = (record, scope) =>
    approvals.approvalRequired({
        invoiceId: record.invoiceId,
        organizationPartyId: scope.organizationPartyId || record.organizationPartyId,
        direction: scope.receivable ? "receivable" : "payable"
    })
// The states of a delivery that let an invoice be marked sent: one on its way or out (queued, sending, waiting to be tried
// again, sent, uncertain and waiting for review), never one that failed for good or was suppressed: a terminal failure leaves
// the customer with nothing, and "sent" starts the dunning and due clocks.
const deliveredStates = ["MdsQueued", "MdsSending", "MdsRetry", "MdsSent", "MdsUncertain"]
// The target status of each action, after its checks.
const transitions = {
    approve: issue,
    finalize: issue,
    resume: reopen,
    cancel: reopen,
    receive: scope => {
        if (scope.record.statusId !== "InvoiceIncoming")
            denied("STATE_TRANSITION_INVALID", "Only an incoming invoice can be received")
        return "InvoiceReceived"
    },
    sent: scope => {
        if (scope.record.statusId !== "InvoiceFinalized")
            denied("STATE_TRANSITION_INVALID", "Only a finalized invoice can be marked sent")
        // sent: a message filed with it (InvoiceEmailMessage), or a delivery of it in the outbound ledger, which a send that is
        // queued and not yet attempted has before any message (M7, InvoiceDelivery.js)
        const invoiceId = scope.record.invoiceId
        if (
            !find("mantle.account.invoice.InvoiceEmailMessage", {invoiceId}).count() &&
            !find("mantle.party.MessageDelivery", {recordEntityName: "mantle.account.invoice.Invoice", recordId: invoiceId})
                .condition("statusId", "in", deliveredStates)
                .count()
        )
            denied("DELIVERY_REQUIRED", "Send this invoice before marking it sent")
        return "InvoiceSent"
    },
    cancelWithPayments,
    reinstate
}
// The payments of an invoice that a cancel with its payments ends: applied to it, or made for it (forInvoiceId).
function invoicePaymentIds(invoiceId) {
    const ids = new Set(rows("mantle.account.payment.Payment", {forInvoiceId: invoiceId}).map(row => row.paymentId))
    for (const row of rows("mantle.account.payment.PaymentApplication", {invoiceId})) if (row.paymentId) ids.add(row.paymentId)
    return [...ids].sort()
}
// Cancel an issued or applied invoice and its payments (the legacy cancel#InvoiceAndPayments, guarded): the Invoice and
// Payment SECAs reverse their postings and applications, so an invoice or payment with a posting needs posted ledger edit
// authority (ACCOUNTING_POSTED_EDIT); a reason is required, and the period of the invoice date is checked as for any change.
function requireCancellable(scope, p) {
    const record = scope.record
    if (record.statusId === "InvoiceCancelled") denied("STATE_TRANSITION_INVALID", "This invoice is already cancelled")
    if (!String(p.changeReason || "").trim()) denied("REASON_REQUIRED", "Give a reason for this invoice change")
    const paymentIds = invoicePaymentIds(record.invoiceId)
    const paymentPosted = paymentIds.some(paymentId => find(T, {paymentId, isPosted: "Y"}).count() > 0)
    if (isPosted(record.invoiceId) || paymentPosted) guard.requirePostedEdit("Cancelling a posted invoice with its payments")
}
function cancelWithPayments(scope, p) {
    requireCancellable(scope, p)
    clearPayments(scope.record)
    return "InvoiceCancelled"
}
// The payments of an invoice that a cancel with its payments concerns. A payment shared by a seller group (isGroupPayment)
// stays: the cancel's own rule (cancel#Invoice) has unapplied it from this invoice, and the other sellers' orders and
// applications still stand on it. So does one given back in full, with its refund.
const ownPayments = invoiceId =>
    invoicePaymentIds(invoiceId)
        .map(paymentId => one("mantle.account.payment.Payment", {paymentId}))
        .filter(
            payment =>
                payment &&
                !["PmntCancelled", "PmntVoid"].includes(payment.statusId) &&
                payment.isGroupPayment !== "Y" &&
                !gatewaySends().givenBack(payment)
        )
const orderLocks = () => ec.resource.script("component://mr-mantle/service/mantle/order/OrderLocks.js")
// Before anything is cancelled: a payment its gateway has not answered, or whose money it took, stops it, and what the gateways
// hold for the others is released there (releaseFirst). Then the invoice and its payments are locked, and what changed meanwhile
// stops it.
function clearPayments({invoiceId}) {
    find(I, {invoiceId}).useCache(false).forNoKeyUpdate(true).one()
    gatewaySends().lockToEnd(ownPayments(invoiceId).map(row => row.paymentId))
}
const repeated = p => !!p.operationKey && !!one("mantle.ledger.transaction.PostingOperation", {operationKey: p.operationKey})
// For the plain cancel, which has nothing locked yet: the organizations come before the invoice (OrderLocks.js).
function clearInvoice({invoiceId}) {
    gatewaySends().releaseToEnd(ownPayments(invoiceId))
    const {fromPartyId, toPartyId} = one(I, {invoiceId}) || {}
    orderLocks().finance([fromPartyId, toPartyId])
    clearPayments({invoiceId})
}
// The same releases before this transaction has anything locked, once the cancel passes its checks: they are in transactions of their
// own, and neither they nor a capture under way then wait for it. changeState checks again with its locks, and refuses what
// changed; what it refuses here it would refuse there.
function releaseFirst(scope, p) {
    // a repeated request is answered by changeState
    if (repeated(p)) return
    const {record} = scope
    lib.requireNoCredit(record.invoiceId)
    requireRevision(record, p)
    period(scope, record, false)
    requireCancellable(scope, p)
    gatewaySends().releaseToEnd(ownPayments(record.invoiceId))
}
// After the invoice is cancelled: each of its payments is cancelled, or voided once authorized or delivered; a declined one
// stays.
function endPayments(invoiceId, reason) {
    for (const {paymentId, statusId} of ownPayments(invoiceId).filter(row => row.statusId !== "PmntDeclined"))
        call("update#mantle.account.payment.Payment", {
            paymentId,
            statusId: ["PmntProposed", "PmntPromised"].includes(statusId) ? "PmntCancelled" : "PmntVoid",
            statusId_changeReason: reason
        })
}
// A cancelled invoice back to its draft status (the InvoiceSpecial flow's Uncancel): a customer invoice to In Process, a
// bill to Received, with a reason.
function reinstate(scope, p) {
    if (scope.record.statusId !== "InvoiceCancelled") denied("STATE_TRANSITION_INVALID", "Only a cancelled invoice is reinstated")
    if (!String(p.changeReason || "").trim()) denied("REASON_REQUIRED", "Give a reason for this invoice change")
    return scope.receivable ? "InvoiceInProcess" : "InvoiceReceived"
}
// The records that hold a bill back from approval: a hold, an expense claim or a pay run not ready for payment.
function requireBillReady(invoiceId) {
    lib.requireNotHeld(invoiceId)
    // People P15 (design-people §9, design-accounting §5 ExpensePosting): an employee's expense claim is approved for payment only
    // once its business approval is done and no payroll run has reserved it; the approval reserves it for accounts payable
    ec.resource.script("component://mr-mantle/service/mantle/humanres/Expense.js").financeApproval(invoiceId)
    requirePayRunComplete(invoiceId)
}
// People P27 (design-people §8.3, AC-23's owner contract): an invoice a pay run's obligation names (one its finalization made, or
// an expense claim it settles) is approved or finalized only once that finalization is complete (PAYROLL_NOT_FINALIZED)
function requirePayRunComplete(invoiceId) {
    ec.resource.script("component://mr-mantle/service/mantle/humanres/PayrollObligations.js").approvalCheck(invoiceId)
}
function requireSellerPosting(scope) {
    if (!livePosting(scope.record.invoiceId, scope.organizationPartyId))
        denied(
            "INTERCOMPANY_NOT_POSTED",
            "The seller's issue posted nothing for " +
                scope.organizationPartyId +
                "; its accounting setup (PartyAcctgPreference) is needed before it approves the bill"
        )
}
// What any invoice needs before it is approved or finalized.
function requireComplete(scope) {
    const record = scope.record
    if (scope.receivable) requirePayRunComplete(record.invoiceId)
    else requireBillReady(record.invoiceId)
    if (!find("mantle.account.invoice.InvoiceItem", {invoiceId: record.invoiceId}).count())
        denied("INVOICE_EMPTY", "An invoice needs at least one line")
    if (lib.totals(record).invoiceTotal.compare(0) < 0) denied("INVOICE_NEGATIVE", "Reverse a negative draft before finalizing")
    creditCap(record)
}
function issue(scope, p, preference, action) {
    const record = scope.record
    // an intercompany bill is approved as issued by its seller: posted for the buying organization, not on hold, by an
    // approver who did not draft or change it; the seller's approval fields stay as they are
    if (action === "approve" && intercompanyBill(scope)) {
        requireSellerPosting(scope)
        lib.requireNotHeld(record.invoiceId)
        lib.requirePermission("INVOICE_APPROVE")
        const refusal = selfApprovalRefusal(record, preference)
        if (refusal) denied("SELF_APPROVAL_DENIED", refusal)
        // with another approver's step waiting the bill stays as it is
        return approve(scope, preference) ? "InvoiceApproved" : null
    }
    if (!draftStatuses.includes(record.statusId) || (!scope.receivable && record.statusId === "InvoiceInProcess"))
        denied("STATE_TRANSITION_INVALID", "This invoice cannot be finalized now")
    requireComplete(scope)
    // A sales invoice gets its tax lines before it is issued; one whose tax cannot be calculated is refused (AC-08).
    if (scope.receivable) call("mantle.other.TaxServices.calculate#InvoiceSalesTax", {invoiceId: record.invoiceId})
    // with another approver's step waiting the invoice stays as it is (its decision kept)
    if (action === "approve" || !scope.receivable) {
        if (!approve(scope, preference)) return null
    } else if (creditNeedsApprover(scope) && !approvedNow(record)) {
        if (!approve(scope, preference)) return null
    } else if (bookNeedsApproval(record, scope) && !approvedNow(record))
        denied("APPROVAL_REQUIRED", "A finance approver must approve this version before it is finalized")
    return scope.receivable ? "InvoiceFinalized" : "InvoiceApproved"
}
// Why an invoice is neither taken back to a draft nor cancelled now, as its refusal's code and words: null where it may be.
function reopenRefusal(record) {
    if (lib.totals(record).appliedPayments.compare(0) !== 0)
        return ["INVOICE_APPLIED", "Unapply the invoice before changing its state"]
    if (isPosted(record.invoiceId)) return ["INVOICE_POSTED", "Correct a posted invoice with a linked credit"]
    if (!changeableStatuses.includes(record.statusId))
        return ["STATE_TRANSITION_INVALID", "This invoice cannot be changed that way now"]
    return null
}
function reopen(scope, p, preference, action) {
    const refused = reopenRefusal(scope.record)
    if (refused) denied(...refused)
    if (!String(p.changeReason || "").trim()) denied("REASON_REQUIRED", "Give a reason for this invoice change")
    if (action === "cancel") return "InvoiceCancelled"
    return scope.receivable ? "InvoiceInProcess" : "InvoiceReceived"
}
// An issued invoice posts in the same transaction: a posting sent to the error journal refuses the change, and so does no
// posting at all of an invoice with a total.
function requirePosting(scope) {
    const record = scope.record
    const transactions = rows(T, {invoiceId: record.invoiceId, organizationPartyId: scope.organizationPartyId}).filter(
        row => !row.reverseOfAcctgTransId && !row.reversedByAcctgTransId
    )
    const failed = transactions.find(row => row.isPosted !== "Y")
    if (failed)
        denied(
            failed.postingFailureCode || "INVOICE_POST_FAILED",
            failed.postingFailureMessage || "Invoice posting did not complete"
        )
    if (!transactions.length && lib.totals(record).invoiceTotal.compare(0) > 0)
        denied("INVOICE_POST_FAILED", "Invoice finalization did not produce a posted ledger transaction")
}
function requireRevision(record, p) {
    if (p.lastUpdatedStamp != null) lib.revision(record, p.lastUpdatedStamp)
    else if (!p.sourceVersion || p.sourceVersion !== lib.fingerprint(record))
        denied("STALE_REVISION", "Review the current invoice before changing its state")
}
// request#InvoiceApproval: a draft of a customer's invoice or credit that needs an approver, sent to those who may approve it
// (the InvoiceApproval notification). The draft stays as it is, and asked for again it replaces the notification before.
const approvalNotices = (op, p) =>
    ec.resource.script("component://mr-mantle/service/mantle/account/Payables.js").execute(op, {topic: "InvoiceApproval", ...p})
function requestApproval(p) {
    const scope = lib.writeInvoice(p)
    const {record, organizationPartyId} = scope
    if (!scope.receivable) denied("RECEIVABLE_ONLY", "A supplier's bill is sent for approval on the bill")
    if (!draftStatuses.includes(record.statusId)) denied("STATE_TRANSITION_INVALID", "Only a draft is sent for approval")
    requireRevision(record, p)
    requireComplete(scope)
    if (approvedNow(record) || !(bookNeedsApproval(record, scope) || creditNeedsApprover(scope)))
        denied("APPROVAL_NOT_REQUIRED", "This invoice needs no approval: finalize it")
    const {invoiceId, invoiceTotal, currencyUomId} = record
    approvalNotices("clearNotices", {invoiceId})
    return approvalNotices("notify", {
        // who may approve it, and may open a customer's invoice (InvoiceWorkflowLib.js)
        permission: ["INVOICE_APPROVE", ["ACCOUNTING_VIEW", "ACCOUNTING_ADMIN", "RECEIVABLE_VIEW"]],
        organizationPartyId,
        invoiceId,
        message: {invoiceId, organizationPartyId, amount: String(invoiceTotal ?? 0), currencyUomId}
    })
}
function changeState(p) {
    const action = p.action || stateActions[p.statusId]
    if (!transitions[action]) denied("STATE_ACTION_INVALID", "Choose an invoice action")
    // what it billed and credited is free again (cancel#Invoice)
    if (["cancel", "cancelWithPayments"].includes(action)) {
        const found = lib.writeInvoice(p, false)
        if (action === "cancelWithPayments") releaseFirst(found, p)
        orderLocks().invoice(p.invoiceId)
        lib.requireNoCredit(p.invoiceId)
    }
    const scope = action === "approve" ? lib.invoice(p, "INVOICE_APPROVE", true) : lib.writeInvoice(p)
    const record = scope.record
    const request = {
        invoiceId: record.invoiceId,
        organizationPartyId: scope.organizationPartyId,
        action,
        lastUpdatedStamp: p.lastUpdatedStamp == null ? null : String(p.lastUpdatedStamp),
        changeReason: p.changeReason || null
    }
    const operation = p.operationKey && lib.operation(p, "InvoiceState", scope.organizationPartyId, request)
    if (operation?.old) return lib.previous(operation)
    requireRevision(record, p)
    const preference = lib.policy.preference(scope.organizationPartyId)
    if (action !== "sent") period(scope)
    const target = transitions[action](scope, p, preference, action)
    // an approval whose other steps wait: the user's decision is kept and the invoice stays as it is
    if (target == null) {
        const waiting = {
            invoiceId: record.invoiceId,
            organizationPartyId: scope.organizationPartyId,
            statusId: record.statusId,
            lastUpdatedStamp: record.lastUpdatedStamp,
            sourceVersion: lib.fingerprint(record),
            reasonCode: "APPROVAL_WAITING",
            alreadyApplied: false
        }
        if (operation) lib.complete(operation, I, record.invoiceId, waiting)
        return waiting
    }
    const statusId_changeReason = p.changeReason || (target === "InvoiceApproved" && intercompanyBill(scope)
        ? "Intercompany bill approved for " + scope.organizationPartyId : "Invoice " + action)
    if (target === "InvoiceReceived" && record.statusId==="InvoiceCancelled")
        call("update#"+I,{invoiceId:record.invoiceId,statusId:"InvoiceFinalized",statusId_changeReason})
    books.change({invoiceId:record.invoiceId,organizationPartyId:scope.organizationPartyId,statusId:target,statusId_changeReason})
    if (action === "approve" || action === "finalize") requirePosting(scope)
    if (scope.receivable && draftStatuses.includes(record.statusId)) approvalNotices("clearNotices", {invoiceId: record.invoiceId})
    if (action === "cancelWithPayments") endPayments(record.invoiceId, p.changeReason)
    // an approved bill's spending against its budget, after its posting: a purchase order's commitment becomes actual,
    // and a budget Stop refuses the approval unless an overrider gives budgetOverrideReason
    if (!scope.receivable && target === "InvoiceApproved")
        call("mantle.other.BudgetServices.convert#Commitment", {
            invoiceId: record.invoiceId,
            overrideReason: p.budgetOverrideReason || null
        })
    // a sales invoice back in draft is taxed again when it is issued
    if (target === "InvoiceInProcess")
        call("mantle.other.TaxServices.calculate#InvoiceSalesTax", {invoiceId: record.invoiceId, clear: true})
    const saved = books.project(one(I, {invoiceId: record.invoiceId}), books.requireSide(record.invoiceId, scope.organizationPartyId, record.direction))
    const result = {
        invoiceId: record.invoiceId,
        organizationPartyId: scope.organizationPartyId,
        statusId: saved.statusId,
        lastUpdatedStamp: saved.lastUpdatedStamp,
        sourceVersion: lib.fingerprint(saved),
        reasonCode: "OK",
        alreadyApplied: false
    }
    if (operation) lib.complete(operation, I, record.invoiceId, result)
    return result
}

// Cancel or void a payment with the invoices it pays (the legacy cancel#PaymentAndInvoices, guarded; the payment's side of
// change#InvoiceState's cancelWithPayments): the payment's organization and payment edit authority (PaymentWorkflow's
// paymentScope), its revision (lastUpdatedStamp) and a reason. Each invoice it is applied to or made for (forInvoiceId) is
// cancelled with its payments, this one among them, as cancelWithPayments does it, at the invoice's current revision: the
// side's edit permission, the period of its date, and ACCOUNTING_POSTED_EDIT where a posting is reversed. A payment that
// pays no invoice still open is cancelled, or voided once authorized or delivered (ACCOUNTING_POSTED_EDIT when posted).
const cancellablePayments = ["PmntProposed", "PmntPromised", "PmntAuthorized", "PmntDelivered"]
function requirePaymentCancellable({record, tradeExcluded}, p) {
    if (p.lastUpdatedStamp == null || lib.ms(record.lastUpdatedStamp) !== lib.ms(p.lastUpdatedStamp))
        denied("STALE_REVISION", "The payment changed; reload before cancelling it")
    if (!String(p.changeReason || "").trim()) denied("REASON_REQUIRED", "Give a reason for cancelling the payment")
    if (!cancellablePayments.includes(record.statusId))
        denied("PAYMENT_STATE_INVALID", "Only a proposed, promised, authorized or delivered payment is cancelled or voided")
    // the payment lifecycle's own refusals of a cancel or void (PaymentLifecycle stateNormalized, unapplyNormalized and
    // PaymentWorkflow paymentCapabilities' canVoid): a refund, a transfer or another workflow's payment, a payment with a
    // gateway's instruction, a reconciled one
    if (record.refundForPaymentId || record.paymentTypeEnumId !== "PtInvoicePayment" || tradeExcluded)
        denied("PAYMENT_SLICE_UNAVAILABLE", "This payment uses a later lifecycle workflow")
    gatewaySends().requireMoneyBack(record)
    if (gatewaySends().everSent(record.paymentId))
        denied("GATEWAY_PAYMENT_MANAGED", "Existing provider instructions require the gateway workflow")
    if (ec.resource.script("component://mr-mantle/service/mantle/account/PaymentOrganizations.js").hasMatch(record.paymentId))
        denied("PAYMENT_RECONCILED", "A reconciled payment needs a reconciliation correction first")
    // a shared payment applied to another seller's invoice is undone there first, as for a refund
    ec.resource.script("component://mr-mantle/service/mantle/account/GroupPayment.js").checkRefund(record)
}
// The open invoices the payment is applied to or made for.
function invoicesToCancel(record) {
    const invoiceIds = new Set(record.forInvoiceId ? [record.forInvoiceId] : [])
    for (const row of rows("mantle.account.payment.PaymentApplication", {paymentId: record.paymentId}))
        if (row.invoiceId) invoiceIds.add(row.invoiceId)
    return [...invoiceIds].sort().map(invoiceId => one(I, {invoiceId})).filter(invoice => invoice && invoice.statusId !== "InvoiceCancelled")
}
function cancelPaymentWithInvoices(p) {
    const P = "mantle.account.payment.Payment"
    const paymentWorkflow = ec.resource.script("component://mr-mantle/service/mantle/account/PaymentWorkflow.js")
    const reason = String(p.changeReason || "").trim()
    if (!repeated(p)) {
        const found = paymentWorkflow.paymentScope(p, true)
        const {record, organizationPartyId} = found
        requirePaymentCancellable(found, p)
        for (const {invoiceId, lastUpdatedStamp} of invoicesToCancel(record))
            releaseFirst(lib.writeInvoice({invoiceId, organizationPartyId}, false), {lastUpdatedStamp, changeReason: reason})
    }
    const payment = paymentWorkflow.paymentScope(p, true, true)
    const record = payment.record
    const request = {paymentId: record.paymentId, organizationPartyId: payment.organizationPartyId, changeReason: reason}
    const operation = p.operationKey && lib.operation(p, "PaymentCancel", payment.organizationPartyId, request)
    if (operation?.old) return lib.previous(operation)
    requirePaymentCancellable(payment, p)
    const cancelled = []
    for (const {invoiceId} of invoicesToCancel(record)) {
        // as the cancel of the one before left it
        const invoice = one(I, {invoiceId})
        if (invoice.statusId === "InvoiceCancelled") continue
        changeState({
            invoiceId,
            organizationPartyId: payment.organizationPartyId,
            action: "cancelWithPayments",
            lastUpdatedStamp: invoice.lastUpdatedStamp,
            changeReason: reason
        })
        cancelled.push(invoiceId)
    }
    const after = one(P, {paymentId: record.paymentId})
    if (!["PmntCancelled", "PmntVoid", "PmntDeclined"].includes(after.statusId)) {
        if (find(T, {paymentId: record.paymentId, isPosted: "Y"}).count() > 0) guard.requirePostedEdit("Voiding a posted payment")
        call("update#" + P, {
            paymentId: record.paymentId,
            statusId: ["PmntProposed", "PmntPromised"].includes(after.statusId) ? "PmntCancelled" : "PmntVoid",
            statusId_changeReason: reason
        })
    }
    const saved = one(P, {paymentId: record.paymentId})
    const result = {
        paymentId: record.paymentId,
        statusId: saved.statusId,
        invoiceIds: cancelled,
        lastUpdatedStamp: saved.lastUpdatedStamp,
        alreadyApplied: false
    }
    if (operation) lib.complete(operation, P, record.paymentId, result)
    return result
}

// The finance account of each credit line: the account the original line posted to, else its override, else the item's
// account for the direction. More than one posted account for a line refuses, as does none. An open item imported at
// accounting setup posted to migration clearing, which a later credit must not reach: its credit takes the account the
// organization maps to the Opening balance item type for the direction (impl-accounting §4, F403).
function lineAccount(scope, line, entries, opening = false, asOfDate = null) {
    if (opening) {
        const mapped = call("mantle.ledger.InvoiceAutoPostServices.get#InvoiceItemGlAccount", {
            organizationPartyId: scope.organizationPartyId,
            otherPartyId: scope.partyId,
            itemTypeEnumId: line.itemTypeEnumId,
            direction: scope.receivable ? "O" : "I",
            asOfDate
        }).glAccountId
        if (!mapped)
            denied(
                "CREDIT_ACCOUNT_MISSING",
                "Map the Opening balance item type in the posting defaults to credit an open item imported at setup"
            )
        return mapped
    }
    const posted = [...new Set(entries.filter(row => row.invoiceItemSeqId === line.invoiceItemSeqId).map(row => row.glAccountId))]
    if (posted.length > 1)
        denied("CREDIT_ACCOUNT_AMBIGUOUS", "Source line " + line.invoiceItemSeqId + " has several posted accounts")
    const account =
        posted[0] ||
        line.overrideGlAccountId ||
        call("mantle.ledger.InvoiceAutoPostServices.get#InvoiceItemGlAccount", {
            organizationPartyId: scope.organizationPartyId,
            otherPartyId: scope.partyId,
            itemTypeEnumId: line.itemTypeEnumId,
            productId: line.productId,
            direction: scope.receivable ? "O" : "I",
            asOfDate
        }).glAccountId
    if (!account) denied("CREDIT_ACCOUNT_MISSING", "Source line " + line.invoiceItemSeqId + " has no original posting account")
    return account
}
// A linked credit's lines: the amount split over the original's lines in proportion to their totals, the last line taking
// the rounding, each on the account its original line posted to.
function creditLines(p) {
    const record = one(I, {invoiceId: p.invoiceId})
    const scope = {organizationPartyId: p.organizationPartyId, receivable: p.receivable, partyId: p.partyId}
    const amount = ec.l10n.roundCurrency(toDecimal(p.amount), record.currencyUomId)
    const originalTotal = toDecimal(record.invoiceTotal ?? 0)
    if (lib.creditedTotal(p.invoiceId).add(amount).compare(originalTotal) > 0)
        denied("CREDIT_EXCEEDS_INVOICE", "Credits cannot exceed the original invoice total")
    const lines = Array.from(
        find("mantle.account.invoice.InvoiceItem", {invoiceId: p.invoiceId}).orderBy("invoiceItemSeqId").list()
    )
    const transactionIds = rows(T, {invoiceId: p.invoiceId, organizationPartyId: p.organizationPartyId, isPosted: "Y"})
        .filter(row => !row.reverseOfAcctgTransId && !row.reversedByAcctgTransId)
        .map(row => row.acctgTransId)
    const entries = transactionIds.length
        ? Array.from(
              find("mantle.ledger.transaction.AcctgTransEntry")
                  .condition("acctgTransId", "in", transactionIds)
                  .condition("debitCreditFlag", p.receivable ? "C" : "D")
                  .list()
          )
        : []
    const creditLineList = []
    let allocated = toDecimal(0)
    lines.forEach((line, index) => {
        const portion =
            index === lines.length - 1
                ? amount.subtract(allocated)
                : ec.l10n.roundCurrency(
                      lib.lineTotal(line, record.currencyUomId).multiply(amount).divide(originalTotal, 12, "HALF_UP"),
                      record.currencyUomId
                  )
        allocated = allocated.add(portion)
        if (portion.isZero()) return
        creditLineList.push({
            itemTypeEnumId: line.itemTypeEnumId,
            productId: line.productId,
            quantity: "1",
            amount: portion,
            overrideGlAccountId: lineAccount(scope, line, entries, !!record.openingSetupRunId, p.invoiceDate),
            description: p.description || line.description || "Credit for " + p.invoiceId
        })
    })
    return {creditLineList}
}
// apply#InvoiceToInvoice as a person calls it (Edit Invoice, REST): the side's edit permission on both invoices in the user's
// organization, and for a customer credit issued with no approver the approver's, as applyCredit asks it. A credit of named
// invoices is applied to those, to each for what it credits of it, as applyCredit does.
function application(p) {
    if (!lib.entityLib.personCall()) return {}
    const records = [p.invoiceId, p.toInvoiceId].map(invoiceId => {
        const scope = lib.writeInvoice({invoiceId})
        if (creditNeedsApprover(scope) && !scope.record.approvedByUserId) lib.requirePermission("INVOICE_APPROVE")
        return scope.record
    })
    const balancesOf = records.map(record => lib.totals(record).unpaidTotal)
    const within = [p.amount, ...balancesOf].filter(value => value != null && !toDecimal(value).isZero()).map(value => toDecimal(value))
    const amount = within.reduce((least, value) => (value.compare(least) < 0 ? value : least), within[0] ?? toDecimal(0))
    records.forEach((record, index) => {
        if (!balances.isCredit(record) || !lib.creditedIds(record).length) return
        const {invoiceId} = records[1 - index]
        if (amount.compare(lib.creditUnapplied(creditOf(record, invoiceId), invoiceId)) > 0) overCredit()
    })
    return {}
}
// What the credit is of the invoice (creditsOf), refused when it is no credit of it.
const creditOf = (credit, invoiceId) =>
    lib.creditsOf(invoiceId).find(row => row.record.invoiceId === credit.invoiceId) ||
    denied("CREDIT_SOURCE_INVALID", "Choose a credit of this invoice")
const overCredit = () =>
    denied(
        "SETTLEMENT_AMOUNT_INVALID",
        "The amount must be positive, within both remaining balances and no more than is left of the credit for this invoice"
    )
// Apply a credit to an invoice it credits through apply#InvoiceToInvoice, under both invoices' locks: the same parties and
// currency, both issued, the amount within both balances and what the credit has left for that invoice (creditsOf), and the
// period of the later document's date open.
function applyCredit(p) {
    const credit = lib.writeInvoice(p)
    const target = lib.writeInvoice({invoiceId: p.toInvoiceId, organizationPartyId: credit.organizationPartyId})
    const linked = creditOf(credit.record, target.record.invoiceId)
    if (
        credit.record.currencyUomId !== target.record.currencyUomId ||
        credit.record.fromPartyId !== target.record.toPartyId ||
        credit.record.toPartyId !== target.record.fromPartyId
    )
        denied("SETTLEMENT_SCOPE_INVALID", "A credit and invoice must have the same parties and currency")
    if ([credit.record, target.record].some(row => draftStatuses.includes(row.statusId) || row.statusId === "InvoiceCancelled"))
        denied("SETTLEMENT_STATE_INVALID", "Finalize the credit and invoice before applying them")
    // a linked customer credit issued with no approver is applied only by one (SEC-BOS-127)
    if (creditNeedsApprover(credit) && !credit.record.approvedByUserId) lib.requirePermission("INVOICE_APPROVE")
    creditCap(credit.record)
    const creditBalance = lib.creditLeft(linked, target.record.invoiceId)
    const invoiceBalance = lib.totals(target.record).unpaidTotal
    const requested =
        p.amount == null ? (creditBalance.compare(invoiceBalance) < 0 ? creditBalance : invoiceBalance) : toDecimal(p.amount)
    const amount = ec.l10n.roundCurrency(requested, credit.record.currencyUomId)
    const operation = lib.operation(p, "InvoiceCreditApply", credit.organizationPartyId, {
        invoiceId: p.invoiceId,
        toInvoiceId: p.toInvoiceId,
        amount: p.amount == null ? null : String(p.amount),
        changeReason: p.changeReason || null
    })
    if (operation.old) return lib.previous(operation)
    // The application posts on the later document's date: a closed period of the original does not close the credit.
    const dated = lib.ms(credit.record.invoiceDate) >= lib.ms(target.record.invoiceDate) ? credit.record : target.record
    period(credit, dated)
    if (amount.compare(0) <= 0 || amount.compare(creditBalance) > 0 || amount.compare(invoiceBalance) > 0) overCredit()
    const result = call("mantle.account.PaymentServices.apply#InvoiceToInvoice", {
        invoiceId: p.invoiceId,
        toInvoiceId: p.toInvoiceId,
        amount
    })
    if (!result.paymentApplicationId || toDecimal(result.amountApplied || 0).compare(amount) !== 0)
        denied("SETTLEMENT_NOT_APPLIED", "The credit application did not complete")
    const out = {
        invoiceId: p.invoiceId,
        toInvoiceId: p.toInvoiceId,
        paymentApplicationId: result.paymentApplicationId,
        amountApplied: result.amountApplied,
        alreadyApplied: false
    }
    lib.complete(operation, "mantle.account.payment.PaymentApplication", result.paymentApplicationId, out)
    return out
}

// The receivables of an organization the user may read: its customer invoices, linked customer credits and customer
// credits, private counterparties of other users left out, filtered in the query. The Overdue queue's condition is read
// once (Aging.overdue) and given back as overdue, for a second query of the same request.
function receivableQuery(p, overdue = null) {
    if (!has("ACCOUNTING_VIEW") && !has("ACCOUNTING_ADMIN")) lib.requirePermission("RECEIVABLE_VIEW")
    const organizationPartyId = lib.organization(p.organizationPartyId || lib.policy.access().activeOrganizationPartyId)
    const cf = ec.entity.conditionFactory
    let query = find("mantle.account.invoice.InvoiceFinance", {organizationPartyId,direction:"receivable"})
    if (!lib.access.systemAdmin())
        for (const field of ["fromPrivateOwnerUserId", "toPrivateOwnerUserId"])
            query = query.condition(
                cf.makeCondition(
                    [cf.makeCondition(field, "is-null", null), cf.makeCondition(field, "equals", ec.user.userId)],
                    "or"
                )
            )
    if (p.customerPartyId)
        query = query.condition(
            cf.makeCondition(
                [
                    cf.makeCondition("toPartyId", "equals", p.customerPartyId),
                    cf.makeCondition("fromPartyId", "equals", p.customerPartyId)
                ],
                "or"
            )
        )
    // People P27 (AC-23): a receivable from a person a pay run's finalization made is a reader of payroll's
    const payrollOrigin = ec.resource.script("component://mr-mantle/service/mantle/account/PayrollOrigin.js").invoiceCondition()
    if (payrollOrigin) query = query.condition(payrollOrigin)
    if (p.recordId || p.invoiceId) query = query.condition("invoiceId", p.recordId || p.invoiceId)
    if (p.text)
        query = query.condition(
            cf.makeCondition(
                ["invoiceId", "description", "referenceNumber"].map(field =>
                    cf.makeCondition(field, "like", "%" + p.text + "%").ignoreCase()
                ),
                "or"
            )
        )
    if (p.statusId) query = query.condition("statusId", p.statusId)
    if (p.invoiceTypeEnumId) query = query.condition("invoiceTypeEnumId", p.invoiceTypeEnumId)
    if (p.currencyUomId) query = query.condition("currencyUomId", p.currencyUomId)
    for (const [input, field, op] of [
        ["fromDate", "invoiceDate", "greater-equals"],
        ["thruDate", "invoiceDate", "less"],
        ["dueFromDate", "dueDate", "greater-equals"],
        ["dueThruDate", "dueDate", "less"]
    ])
        if (p[input]) query = query.condition(field, op, field === "dueDate" ? lib.entityLib.rangeDay(p[input]) : p[input])
    const queue = p.queue || "all"
    if (queue === "draft") query = query.condition("statusId", "InvoiceInProcess")
    else if (queue === "credits") query = query.condition(balances.creditCondition())
    else if (["unpaid", "overdue"].includes(queue)) {
        query = query.condition("statusId", "in", balances.openStatuses)
        query = query.condition("unpaidTotal", "greater", 0)
        // overdue from the day after the due day, or by an earlier instalment or its invoice day (Aging.overdue)
        if (queue === "overdue") {
            overdue ??= ec.resource
                .script("component://mr-mantle/service/mantle/ledger/Aging.js")
                .overdue(() => receivableQuery(Object.assign({}, p, {queue: "unpaid"})).query, organizationPartyId, {
                    direction: "receivable",
                    statuses: balances.openStatuses
                })
            query = query.condition(overdue.condition)
        }
    } else if (queue !== "all") denied("QUEUE_INVALID", "Unknown receivables queue")
    const custom = ec.resource.script("component://mr-mantle/service/mantle/record/CustomFieldFind.js").of("mantle.account.invoice.Invoice", p.customFind)
    if (custom) query = custom.narrow(query)
    return {query, organizationPartyId, overdue, custom}
}
function statusNames(ids) {
    const wanted = [...new Set(ids.filter(Boolean))]
    if (!wanted.length) return {}
    return Object.fromEntries(
        Array.from(find("moqui.basic.StatusItem").condition("statusId", "in", wanted).list()).map(row => [
            row.statusId,
            row.description || row.statusId
        ])
    )
}
// Rows for a screen: display values, stored totals, party and status names.
function receivableRows(records) {
    const names = lib.partyNames(records.flatMap(row => [row.toPartyId, row.fromPartyId]))
    const statuses = statusNames(records.map(row => row.statusId))
    return records.map(row =>
        Object.assign(lib.invoiceDisplay(row), lib.storedTotals(row), {
            toName: names[row.toPartyId],
            fromName: names[row.fromPartyId],
            statusDescription: statuses[row.statusId] || row.statusId
        })
    )
}
function receivables(p) {
    const {query, overdue, custom} = receivableQuery(p)
    const ordered = query.orderBy([...(custom?.orderBy || []), "-invoiceDate", "invoiceId"])
    const result = lib.page(ordered, p, "records", receivableQuery(p, overdue).query.count())
    result.rows = receivableRows(result.rows)
    custom?.onto(result.rows)
    result.records = result.rows
    result.counts = {}
    // the Overdue queue could not check every open invoice for an instalment or an invoice day
    result.incomplete = !!overdue?.incomplete
    return result
}
function summary(p) {
    const {query, organizationPartyId, overdue} = receivableQuery(p)
    if (receivableQuery(p, overdue).query.count() > 10000)
        return {
            summaryRows: [],
            calendarRows: [],
            complete: false,
            incomplete: true,
            errors: [{reasonCode: "REPORT_SCOPE_TOO_LARGE", message: "Narrow the report filters to at most 10000 invoices"}]
        }
    const records = receivableRows(Array.from(query.orderBy("invoiceId").limit(10000).list()))
    const grouped = {}
    for (const record of records) {
        const customerPartyId = record.fromPartyId === organizationPartyId ? record.toPartyId : record.fromPartyId
        const customerName = record.fromPartyId === organizationPartyId ? record.toName : record.fromName
        const key = JSON.stringify([customerPartyId, record.currencyUomId, record.statusId])
        const item =
            grouped[key] ||
            (grouped[key] = {
                customerPartyId,
                customerName,
                statusId: record.statusId,
                statusDescription: record.statusDescription,
                currencyUomId: record.currencyUomId,
                invoiceCount: 0,
                invoiceTotal: toDecimal(0),
                unpaidTotal: toDecimal(0)
            })
        const sign = balances.isCredit(record) ? -1 : 1
        item.invoiceCount++
        item.invoiceTotal = item.invoiceTotal.add(record.invoiceTotal.multiply(sign))
        item.unpaidTotal = item.unpaidTotal.add(record.unpaidTotal.multiply(sign))
        record.customerName = customerName
    }
    return {summaryRows: Object.values(grouped), calendarRows: records, complete: true, incomplete: false, errors: []}
}

// An operation key already used: the same request answers its first result, another request is refused.
function replay(p) {
    const operation = lib.operation(p, p.operationType, p.organizationPartyId, p.request || {}, false)
    return {previous: operation.old ? lib.previous(operation) : null, requestHash: operation.requestHash}
}
// Keep an operation's result under its key, in the transaction of the change.
function record(p) {
    lib.complete(
        {
            operationKey: p.operationKey,
            operationType: p.operationType,
            organizationPartyId: p.organizationPartyId,
            requestHash: p.requestHash
        },
        p.resultEntityName || null,
        p.resultId || null,
        p.result || {}
    )
    return {}
}
// process#InvoiceBatch: each invoice in its own transaction, its failure named and the others done.
function batch(p) {
    const organizationPartyId = lib.organization(p.organizationPartyId, "RECEIVABLE_EDIT")
    const ids = [...new Set(Array.from(p.invoiceIdList || []))]
    if (!ids.length || ids.length > 500) denied("BATCH_SELECTION_INVALID", "Select between one and 500 invoices")
    const action = p.action || "send"
    if (!["send", "finalize", "print"].includes(action)) denied("BATCH_ACTION_INVALID", "Choose send, finalize or print")
    const selections = p.attachmentSelectionsByInvoice || {}
    const operation = lib.operation(
        p,
        "InvoiceBatch",
        organizationPartyId,
        {
            invoiceIdList: ids,
            action,
            toAddresses: p.toAddresses || null,
            note: p.note || null,
            sourceVersions: p.sourceVersions || null,
            attachmentSelectionsByInvoice: selections
        },
        false,
        // claimed with its result at the end, in a transaction of its own: the batch holds none while it runs
        false
    )
    if (operation.old) return lib.previous(operation)
    const results = []
    for (const invoiceId of ids) {
        const common = {
            invoiceId,
            organizationPartyId,
            operationKey: "ib:" + lib.hash([p.operationKey, invoiceId, action]).slice(0, 37)
        }
        try {
            if (action !== "print" && p.sourceVersions?.[invoiceId] == null)
                denied("STALE_REVISION", "Review every selected invoice before processing the batch")
            const stamp = {lastUpdatedStamp: p.sourceVersions?.[invoiceId]}
            let result
            if (action === "finalize")
                result = lib.probe(
                    "mantle.account.InvoiceServices.change#InvoiceState",
                    Object.assign(common, stamp, {action: "finalize"})
                )
            else if (action === "print")
                result = lib.probe("mantle.account.InvoiceServices.get#InvoiceOutput", {
                    invoiceId,
                    organizationPartyId,
                    asPdf: true
                })
            else
                result = lib.probe(
                    "mantle.account.InvoiceServices.send#Invoice",
                    Object.assign(common, stamp, p.emailTemplateId ? {emailTemplateId: p.emailTemplateId} : {}, {
                        toAddresses: p.toAddresses || null,
                        note: p.note || null,
                        attachmentContentIdList: selections[invoiceId]?.attachmentContentIdList || [],
                        attachmentVersions: selections[invoiceId]?.attachmentVersions || {}
                    })
                )
            const kept = lib.policy.pick(result, [
                "statusId",
                "contentLocation",
                "invoiceContentId",
                "recipientResults",
                "successCount",
                "failureCount"
            ])
            results.push({invoiceId, success: !result.failureCount, result: kept})
        } catch (error) {
            ec.logger.error("Invoice batch " + p.operationKey + " invoice " + invoiceId + ": " + error.message)
            results.push({
                invoiceId,
                success: false,
                reasonCode: /\b([A-Z][A-Z_]+[A-Z]):/.exec(String(error.message))?.[1] || "BATCH_ITEM_FAILED",
                errorMessage: error.message
            })
        }
    }
    const result = {
        results,
        successCount: results.filter(row => row.success).length,
        failureCount: results.filter(row => !row.success).length,
        alreadyApplied: false
    }
    // The batch holds no transaction while its invoices are done, each in its own; the claim of its key and its
    // result are written together in a short one at the end.
    ec.transaction.runRequireNew(null, "Error recording the invoice batch", () => lib.complete(operation, null, null, result))
    return result
}

const operations = {
    scope,
    legacyEdit,
    splitEdit,
    linkEdit,
    posting,
    cancellation,
    pastDueSend,
    creation,
    serviceKept,
    application,
    requestedState,
    adjustment,
    adjustmentChange,
    // whether an invoice is a draft with no posting that stands (get#InvoiceBasicInfo's invoiceEditable)
    editable: p => draftStatuses.includes(p.statusId) && !livePosting(p.invoiceId),
    // why the invoice (a row the caller has read) is neither taken back to a draft nor cancelled now, "" where it may be: for
    // a page that shows it by a right of its own (a project's billing) and offers the two moves
    reopenRefusal: record => reopenRefusal(record)?.[1] || "",
    organization,
    permissions,
    check,
    recordChange,
    requestApproval,
    changeState,
    approveBill,
    approveByPayer,
    cancelPaymentWithInvoices,
    clearInvoice,
    creditLines,
    applyCredit,
    receivables,
    summary,
    replay,
    record,
    batch
}
;({
    execute: (op, parameters) => {
        if (!operations[op]) denied("OPERATION_UNKNOWN", "Unknown invoice workflow operation " + op)
        return operations[op](parameters)
    }
})
