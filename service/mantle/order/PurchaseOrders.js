// Purchase orders and their approval (design-purchasing §6 PurchaseOrders and OrderDetail; impl-purchasing P3, §2, §4, F7,
// F33): the buyer's verbs over Mantle's order services (create, lines, header, place, cancel, clone) under
// PURCHASE_ORDER_EDIT in the buying organization, one purchase part per order, each line's product usable for buying and its
// cost centre one of the organization's; the supplier check of the buying policy (Warn or Stop) on create, place and
// approval; the approval decision of design ApprovalPolicies' no-policy rule (one step by a purchase approver, self-approval
// refused unless the policy allows it) and the approval gate behind the buying policy's flag (approvalGateEnabled): a
// purchase part reaches Approved only with a current decision for the order's revision, on approve#Order and on
// autoApprove#Order (check#PurchaseApprovalRequired, the SECA on check#OrderPreApprove). approve#Order's and hold#Order's
// direction checks read approveRefusal and holdAllowed here. A purchase part is an internal organization's (the customer)
// order from a party that is not an internal organization (the vendor).
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const facilityScope = ec.resource.script("component://mr-mantle/service/mantle/facility/FacilityScope.js")
const policy = ec.resource.script("component://mr-mantle/service/mantle/order/PurchasePolicy.js")
// P4: the approval policies' steps, notices and budget (PurchaseApprovals.js)
const approvals = () => ec.resource.script("component://mr-mantle/service/mantle/order/PurchaseApprovals.js")
// P9: a revised order's approval releases the revision's Change hold (PurchaseRevisions.js)
const revisions = () => ec.resource.script("component://mr-mantle/service/mantle/order/PurchaseRevisions.js")
// P10: a request-sourced line's approval converts the request's commitment (PurchaseRequests.js)
const requests = () => ec.resource.script("component://mr-mantle/service/mantle/request/PurchaseRequests.js")
// P13: a purchase agreement's approval is decided here too (PurchaseAgreements.js)
const agreements = () => ec.resource.script("component://mr-mantle/service/mantle/party/PurchaseAgreements.js")
// Sales P11: the seller's approval setting on approve#Order's sales parts (SalesOrders.js)
const salesOrders = () => ec.resource.script("component://mr-mantle/service/mantle/order/SalesOrders.js")
const salesAccess = () => ec.resource.script("component://mr-mantle/service/mantle/sales/SalesAccess.js")
const {find, one, rows, call, denied, access, ms} = lib

const ORDER = "mantle.order.OrderHeader",
    PART = "mantle.order.OrderPart",
    ITEM = "mantle.order.OrderItem",
    DECISION = "mantle.approval.ApprovalDecision"
// the statuses a buyer edits a purchase order's lines and header in; a placed order changes through a revision (P9)
const draftStatuses = ["OrderOpen"]
const cancellableStatuses = ["OrderOpen", "OrderPlaced", "OrderProcessing", "OrderApproved", "OrderSent", "OrderHold"]
const {blank, textOrNull: text} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const hasRole = (partyId, roleTypeId) => !!partyId && !!one("mantle.party.PartyRole", {partyId, roleTypeId})
const isInternal = partyId => hasRole(partyId, "OrgInternal")
// A separate purchase order belongs to its buyer. A shared sale is visible to the buyer too,
// but does not become a separate purchase commitment or use the supplier portal.
const isPurchasePart = part =>
    !!part.customerPartyId &&
    !!part.vendorPartyId &&
    (part.organizationPartyId
        ? part.organizationPartyId === part.customerPartyId && !part.buyerOrganizationPartyId
        : isInternal(part.customerPartyId) && !isInternal(part.vendorPartyId))
const revisionOf = order => Number(order.orderRevision ?? 1)
const partyName = partyId => lib.partyNames([partyId])[partyId] || partyId || ""

// ===== checks =====
// P16: a supplier's response from its PASS page (SupplierPortal.js, after check#AccessCapability) runs Mantle's own verbs on
// that one order as a claim for internal review: while its claim is set, the order's PURCHASE_ORDER_EDIT and organization
// checks are the capability's, for that order only, and every other order is unavailable. Only SupplierPortal.js sets it
// (asSupplier), never a request's input.
const PORTAL_CLAIM = "SupplierPortalClaim"
const portalClaim = () => ec.context.sharedMap[PORTAL_CLAIM] || null
function asSupplier(claim, work) {
    const shared = ec.context.sharedMap,
        before = shared[PORTAL_CLAIM]
    shared[PORTAL_CLAIM] = {
        orderId: String(claim.orderId),
        organizationPartyId: claim.organizationPartyId,
        supplierPartyId: claim.supplierPartyId
    }
    try {
        return work()
    } finally {
        if (before == null) delete shared[PORTAL_CLAIM]
        else shared[PORTAL_CLAIM] = before
    }
}
// The claim stands in for PURCHASE_ORDER_EDIT alone: a check that also takes another permission (an approval's, a read's
// list) is never the supplier's.
const claimed = permissions => !!portalClaim() && permissions.length === 1 && permissions[0] === "PURCHASE_ORDER_EDIT"
function requirePermission(...permissions) {
    if (claimed(permissions)) return
    if (!permissions.some(permission => access.has(permission)))
        denied("PERMISSION_DENIED", permissions.join(" or ") + " is required")
}
function requireOrganization(organizationPartyId) {
    if (
        !organizationPartyId ||
        !isInternal(organizationPartyId) ||
        !facilityScope.owns(facilityScope.scope("PURCHASING"), organizationPartyId)
    )
        denied("RECORD_UNAVAILABLE", "Organization " + (organizationPartyId || "") + " is not available")
}
// The purchase order of a verb: one purchase part (F7), its buyer one of the user's organizations. A missing order and one
// outside the user's organizations are refused alike (RECORD_UNAVAILABLE). lock: with its receipts, part and lines (OrderLocks.js), so
// a receive in progress finishes first.
function purchaseOrder(orderId, lock = false) {
    const unavailable = () => denied("RECORD_UNAVAILABLE", "Purchase order " + (orderId || "") + " is not available")
    if (blank(orderId)) unavailable()
    const order = lock
        ? ec.resource.script("component://mr-mantle/service/mantle/order/OrderLocks.js").order(orderId)
        : one(ORDER, {orderId})
    if (!order) unavailable()
    const parts = rows(PART, {orderId})
    if (!parts.length || !parts.every(isPurchasePart)) denied("NOT_PURCHASE", "Order " + orderId + " is not a purchase order")
    if (parts.length > 1) denied("PURCHASE_PARTS", "Purchase order " + orderId + " has more than one part")
    const part = parts[0]
    const claim = portalClaim()
    if (claim) {
        if (
            claim.orderId !== String(orderId) ||
            claim.organizationPartyId !== part.customerPartyId ||
            claim.supplierPartyId !== part.vendorPartyId
        )
            unavailable()
    } else if (!facilityScope.owns(facilityScope.scope("PURCHASING"), part.customerPartyId)) unavailable()
    return {
        order,
        part,
        orderId: String(orderId),
        orderPartSeqId: part.orderPartSeqId,
        organizationPartyId: part.customerPartyId,
        supplierPartyId: part.vendorPartyId
    }
}
// A supplier the organization may buy from: a Supplier-role party, not an internal organization, owned by the organization or
// shared (_NA_) or unowned (Mantle's own suppliers); another organization's supplier is refused (SUPPLIER_UNAVAILABLE).
function supplierOf(organizationPartyId, supplierPartyId) {
    const party = blank(supplierPartyId) ? null : one("mantle.party.Party", {partyId: supplierPartyId})
    const owner = party?.ownerPartyId
    if (
        !party ||
        party.disabled === "Y" ||
        !hasRole(supplierPartyId, "Supplier") ||
        isInternal(supplierPartyId) ||
        (owner && owner !== "_NA_" && owner !== organizationPartyId)
    )
        denied("SUPPLIER_UNAVAILABLE", "Choose an available supplier")
    return party
}
// The buying policy's supplier check (check#SupplierUsable's rule): a Stop refuses with its reason code, a Warn adds a
// warning message.
function supplierCheck(organizationPartyId, supplierPartyId) {
    const checked = policy.supplierUsable(organizationPartyId, supplierPartyId)
    if (checked.result === "STOP") denied(checked.reasonCode, checked.message)
    if (checked.result === "WARN") ec.message.addMessage(checked.message, "warning")
    return checked
}
// A cost centre of the organization: one of the internal organizations that roll up to it (PrtOrgRollup), as Accounting's
// choices and its ledger dimension rule (a department or team is People's unit, not a cost centre; impl-people P3, F49).
function costCenterOf(organizationPartyId, costCenterId) {
    if (blank(costCenterId)) return null
    const rollup =
        rows("mantle.party.PartyRelationship", {
            fromPartyId: costCenterId,
            toPartyId: organizationPartyId,
            relationshipTypeEnumId: "PrtOrgRollup"
        }).some(row => lib.active(row)) &&
        rows("mantle.party.PartyRole", {partyId: costCenterId, roleTypeId: "OrgInternal"}).length > 0
    if (costCenterId !== organizationPartyId && !rollup)
        denied("COST_CENTER_INVALID", "Choose a cost centre of " + partyName(organizationPartyId))
    return String(costCenterId)
}
function decimal(value, label, allowZero) {
    let number
    try {
        number = toDecimal(value)
    } catch (_) {
        number = null
    }
    if (number == null || number.compare(0) < 0 || (!allowZero && number.isZero()))
        denied("QUANTITY_INVALID", "Enter a " + (allowZero ? "" : "positive ") + label)
    return number
}
function requireDraft(po) {
    if (!draftStatuses.includes(po.order.statusId))
        denied("ORDER_NOT_DRAFT", "Purchase order " + po.orderId + " is no longer a draft; change it through a revision")
}

// ===== the buyer's verbs =====
// create#PurchaseOrder: a draft order of the organization from the supplier, with one purchase part. With an operation key, a
// repeat of the same request by the same user answers the first order and makes none.
function create(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const organizationPartyId = text(p.organizationPartyId)
    requireOrganization(organizationPartyId)
    const supplierPartyId = text(p.vendorPartyId)
    const request = {
        supplierPartyId,
        orderName: text(p.orderName),
        currencyUomId: text(p.currencyUomId),
        facilityId: text(p.facilityId),
        ...(blank(p.estimatedDeliveryDate) ? {} : {estimatedDeliveryDate: String(lib.ms(p.estimatedDeliveryDate))})
    }
    const operation = blank(p.operationKey) ? null : lib.operation(p, "PurchaseOrderCreate", organizationPartyId, request)
    if (operation?.old) return lib.previous(operation)
    supplierOf(organizationPartyId, supplierPartyId)
    const checked = supplierCheck(organizationPartyId, supplierPartyId)
    const buying = policy.effective(organizationPartyId).policy
    const profile = lib.rowInEffect(rows("mantle.party.supplier.SupplierProfile", {organizationPartyId, supplierPartyId}))
    const facilityId = text(p.facilityId) || buying.facilityId || null
    if (facilityId && one("mantle.facility.Facility", {facilityId})?.ownerPartyId !== organizationPartyId)
        denied("FACILITY_INVALID", "Choose a facility of " + partyName(organizationPartyId))
    const currencyUomId = text(p.currencyUomId) || profile?.currencyUomId || buying.currencyUomId || null
    if (currencyUomId && one("moqui.basic.Uom", {uomId: currencyUomId})?.uomTypeEnumId !== "UT_CURRENCY_MEASURE")
        denied("CURRENCY_INVALID", "Choose a currency")
    const created = call("mantle.order.OrderServices.create#Order", {
        customerPartyId: organizationPartyId,
        vendorPartyId: supplierPartyId,
        currencyUomId,
        facilityId,
        orderName: text(p.orderName),
        statusId: "OrderOpen"
    })
    if (!blank(p.estimatedDeliveryDate))
        call("update#" + PART, {
            orderId: created.orderId,
            orderPartSeqId: created.orderPartSeqId,
            estimatedDeliveryDate: p.estimatedDeliveryDate
        })
    const result = {
        orderId: created.orderId,
        orderPartSeqId: created.orderPartSeqId,
        supplierResult: checked.result,
        supplierMessage: checked.message
    }
    if (operation) lib.complete(operation, ORDER, created.orderId, result)
    return Object.assign(result, {alreadyApplied: false})
}
// update#PurchaseOrder: a draft's name and receiving facility.
function update(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId, true)
    requireDraft(po)
    lib.asRead(PART, {orderId: po.orderId, orderPartSeqId: po.orderPartSeqId}, p.lastUpdatedStamp, "Purchase order " + po.orderId)
    if (Object.keys(p).includes("orderName") && p.orderName !== undefined)
        call("update#" + ORDER, {orderId: po.orderId, orderName: text(p.orderName)})
    if (!blank(p.facilityId)) {
        if (one("mantle.facility.Facility", {facilityId: p.facilityId})?.ownerPartyId !== po.organizationPartyId)
            denied("FACILITY_INVALID", "Choose a facility of " + partyName(po.organizationPartyId))
        call("update#" + PART, {orderId: po.orderId, orderPartSeqId: po.orderPartSeqId, facilityId: String(p.facilityId)})
    }
    // P9: the draft's delivery date and terms (a placed order's change through a revision)
    const terms = {}
    if (p.estimatedDeliveryDate !== undefined)
        terms.estimatedDeliveryDate = blank(p.estimatedDeliveryDate) ? null : p.estimatedDeliveryDate
    if (p.settlementTermId !== undefined) {
        if (!blank(p.settlementTermId) && !one("mantle.account.invoice.SettlementTerm", {settlementTermId: p.settlementTermId}))
            denied("TERM_INVALID", "Choose a payment term")
        terms.settlementTermId = text(p.settlementTermId)
    }
    if (p.tradeTermEnumId !== undefined) {
        if (!blank(p.tradeTermEnumId) && one("moqui.basic.Enumeration", {enumId: p.tradeTermEnumId})?.parentEnumId !== "TtInco")
            denied("TERM_INVALID", "Choose an incoterm")
        terms.tradeTermEnumId = text(p.tradeTermEnumId)
    }
    if (Object.keys(terms).length)
        call("update#" + PART, Object.assign({orderId: po.orderId, orderPartSeqId: po.orderPartSeqId}, terms))
    return {orderId: po.orderId}
}
// What a line buys: a product as goods or a service, a fixed asset or supplies, or without a product a charge.
const productTypes = ["ItemProduct", "ItemServiceProduct", "ItemInventory", "ItemAsset", "ItemExpSupplies"]
const chargeTypes = ["ItemShipping", "ItemFee", "ItemMiscCharge"]
function requireItemType(itemTypeEnumId, types) {
    if (itemTypeEnumId && !types.includes(itemTypeEnumId))
        denied(
            "ITEM_TYPE_INVALID",
            types === chargeTypes
                ? "Choose what is charged: shipping, a fee or another charge"
                : "Choose what kind of product it is"
        )
    return itemTypeEnumId
}
// store#PurchaseOrderItem: a draft's line, new (a product usable for buying, at the supplier's price unless one is given, or a charge:
// its type, an amount above zero and what it is for) or changed (quantity, unit, price, type, description, required date, cost centre).
function storeItem(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId, true)
    requireDraft(po)
    const costCenterId = costCenterOf(po.organizationPartyId, p.costCenterId)
    const unitAmount = blank(p.unitAmount) ? null : decimal(p.unitAmount, "price", true)
    if (!blank(p.orderItemSeqId)) {
        const item = one(ITEM, {orderId: po.orderId, orderItemSeqId: p.orderItemSeqId})
        if (!item) denied("ITEM_UNAVAILABLE", "Line " + p.orderItemSeqId + " is not on purchase order " + po.orderId)
        lib.asRead(
            ITEM,
            {orderId: po.orderId, orderItemSeqId: item.orderItemSeqId},
            p.lastUpdatedStamp,
            "Line " + item.orderItemSeqId + " of purchase order " + po.orderId
        )
        const changes = {orderId: po.orderId, orderItemSeqId: item.orderItemSeqId}
        // a charge keeps an amount and what it is for
        const charge = chargeTypes.includes(item.itemTypeEnumId)
        if (charge && unitAmount?.isZero()) denied("AMOUNT_INVALID", "Give the amount of the charge, above zero")
        if (!blank(p.itemTypeEnumId) && text(p.itemTypeEnumId) !== item.itemTypeEnumId)
            changes.itemTypeEnumId = requireItemType(text(p.itemTypeEnumId), charge ? chargeTypes : productTypes)
        if (!blank(p.quantity)) changes.quantity = decimal(p.quantity, "quantity", false)
        if (unitAmount != null) Object.assign(changes, {unitAmount, isModifiedPrice: "Y"})
        if (!blank(p.quantityUomId)) changes.quantityUomId = String(p.quantityUomId)
        if (p.itemDescription !== undefined && (!charge || !blank(p.itemDescription)))
            changes.itemDescription = text(p.itemDescription)
        if (p.requiredByDate !== undefined) changes.requiredByDate = blank(p.requiredByDate) ? null : p.requiredByDate
        if (p.costCenterId !== undefined) changes.costCenterId = costCenterId
        // P13 review: a line released from an agreement takes no more than its releases (another release checks the caps)
        const overRelease = agreements().releasedLineRefusal(
            po.orderId,
            item.orderItemSeqId,
            changes.quantity,
            changes.unitAmount
        )
        if (overRelease) denied(overRelease[0], overRelease[1])
        call("update#" + ITEM, changes)
        return {orderId: po.orderId, orderItemSeqId: item.orderItemSeqId}
    }
    const productId = text(p.productId)
    if (!productId && chargeTypes.includes(text(p.itemTypeEnumId))) return storeCharge(po, p, unitAmount, costCenterId)
    if (!productId || !lib.checkedOne("mantle.product.Product", {productId})) denied("PRODUCT_REQUIRED", "Choose a product")
    const quantity = decimal(blank(p.quantity) ? 1 : p.quantity, "quantity", false)
    const usable = call("mantle.product.ProductServices.check#ProductUsable", {
        productId,
        usage: "Purchase",
        quantity,
        facilityId: po.part.facilityId || null,
        vendorPartyId: po.supplierPartyId,
        customerPartyId: po.organizationPartyId
    })
    if (!usable.usable) denied("PRODUCT_NOT_USABLE", usable.reason || productId + " is not usable for buying")
    const line = {
        orderId: po.orderId,
        orderPartSeqId: po.orderPartSeqId,
        productId,
        quantity,
        quantityUomId: text(p.quantityUomId),
        itemTypeEnumId: requireItemType(text(p.itemTypeEnumId), productTypes) || "ItemProduct",
        itemDescription: text(p.itemDescription),
        requiredByDate: blank(p.requiredByDate) ? null : p.requiredByDate,
        costCenterId
    }
    if (unitAmount != null) Object.assign(line, {unitAmount, isModifiedPrice: "Y"})
    else {
        const price = call("mantle.product.PriceServices.get#ProductPrice", {
            productId,
            quantity,
            quantityUomId: line.quantityUomId,
            vendorPartyId: po.supplierPartyId,
            customerPartyId: po.organizationPartyId,
            organizationPartyId: po.organizationPartyId,
            pricePurposeEnumId: "PppPurchase",
            priceUomId: po.order.currencyUomId,
            direction: "purchase",
            validDate: ec.user.nowTimestamp
        })
        if (!price.priceAvailable)
            denied(
                "PRICE_UNAVAILABLE",
                productId + " has no purchase price from " + partyName(po.supplierPartyId) + " you may read; enter the price"
            )
        Object.assign(line, {unitAmount: price.price, productPriceId: price.productPriceId || null, isModifiedPrice: "N"})
    }
    const created = call("mantle.order.OrderServices.create#OrderItem", line)
    return {orderId: po.orderId, orderItemSeqId: created.orderItemSeqId}
}
// A new charge of the supplier's on a draft. It is never received, does not keep the order open, and its bill is matched by its money
// (InvoiceMatch.js checkCharge).
function storeCharge(po, p, unitAmount, costCenterId) {
    if (unitAmount == null || unitAmount.isZero()) denied("AMOUNT_INVALID", "Give the amount of the charge, above zero")
    if (blank(p.itemDescription)) denied("DESCRIPTION_REQUIRED", "Say what the charge is for")
    const {orderItemSeqId} = call("mantle.order.OrderServices.create#OrderItem", {
        orderId: po.orderId,
        orderPartSeqId: po.orderPartSeqId,
        itemTypeEnumId: text(p.itemTypeEnumId),
        itemDescription: text(p.itemDescription),
        quantity: 1,
        unitAmount: lib.money(unitAmount, po.order.currencyUomId),
        isModifiedPrice: "Y",
        costCenterId
    })
    return {orderId: po.orderId, orderItemSeqId}
}
// delete#PurchaseOrderItem: a draft's line removed.
function removeItem(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId, true)
    requireDraft(po)
    if (blank(p.orderItemSeqId) || !one(ITEM, {orderId: po.orderId, orderItemSeqId: p.orderItemSeqId}))
        denied("ITEM_UNAVAILABLE", "Line " + (p.orderItemSeqId || "") + " is not on purchase order " + po.orderId)
    call("mantle.order.OrderServices.delete#OrderItem", {orderId: po.orderId, orderItemSeqId: String(p.orderItemSeqId)})
    return {orderId: po.orderId}
}
// place#PurchaseOrder: a draft with lines, to a supplier the policy does not stop, placed. Mantle's OrderPlaced rules then
// run: with the approval gate on, check#PurchaseApprovalRequired keeps autoApprove#Order from approving it.
function place(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId, true)
    requireDraft(po)
    if (!rows(ITEM, {orderId: po.orderId}).length) denied("ORDER_EMPTY", "Add a line before placing purchase order " + po.orderId)
    const checked = supplierCheck(po.organizationPartyId, po.supplierPartyId)
    call("mantle.order.OrderServices.place#Order", {orderId: po.orderId})
    const statusId = one(ORDER, {orderId: po.orderId}).statusId
    // P4: a placed order waiting for approval goes to its first step's approvers (PurchaseOrderApproval)
    if (statusId === "OrderPlaced") approvals().notify(approvals().orderSource(po))
    return {
        orderId: po.orderId,
        statusId,
        supplierResult: checked.result,
        supplierMessage: checked.message
    }
}
// cancel#PurchaseOrder: an order nothing was received or billed on, cancelled with its reason (an internal note). A partly
// received order closes its remainder instead (close#PurchaseRemainders).
function cancel(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId, true)
    const reason = text(p.reason)
    if (!reason) denied("REASON_REQUIRED", "Give a reason for cancelling the purchase order")
    if (!cancellableStatuses.includes(po.order.statusId))
        denied("ORDER_NOT_OPEN", "Purchase order " + po.orderId + " cannot be cancelled in its status")
    const received = find("mantle.product.receipt.AssetReceipt").condition("orderId", po.orderId).count()
    if (received > 0)
        denied("ORDER_RECEIVED", "Purchase order " + po.orderId + " has receipts; close its remainder instead of cancelling it")
    if (find("mantle.order.OrderItemBilling").condition("orderId", po.orderId).count() > 0)
        denied("ORDER_BILLED", "Purchase order " + po.orderId + " has been billed")
    call("mantle.order.OrderServices.cancel#Order", {orderId: po.orderId})
    // P4 (D10): what is left of the order's budget commitments is released, and its approval notices read
    if (one(ORDER, {orderId: po.orderId}).statusId === "OrderCancelled")
        call("mantle.other.BudgetServices.release#ClosedSourceCommitments", {sourceEntityName: ORDER, sourceId: po.orderId})
    approvals().clearNotices(approvals().orderSource(po))
    ec.resource
        .script("component://mr-mantle/service/mantle/record/RecordNotes.js")
        .create("mantle.order.OrderHeader", po.orderId, {
            audienceEnumId: "RecInternal",
            body: "Cancelled: " + reason
        })
    return {orderId: po.orderId, statusId: one(ORDER, {orderId: po.orderId}).statusId}
}
// clone#PurchaseOrder: a new draft with the order's lines and parties (no payments, files or notes, nor the supplier's number for
// the order); lines whose product is no longer usable for buying are named in a warning to fix before placing, and a copy of a
// drop-ship order, whose lines are for no customer's order (OrderCopy.js), says so.
function clone(p) {
    requirePermission("PURCHASE_ORDER_EDIT")
    const po = purchaseOrder(p.orderId)
    supplierOf(po.organizationPartyId, po.supplierPartyId)
    supplierCheck(po.organizationPartyId, po.supplierPartyId)
    const cloned = call("mantle.order.OrderServices.clone#Order", {
        orderId: po.orderId,
        statusId: "OrderOpen",
        copyPayment: false,
        copyContent: false,
        copyNote: false,
        copyItemWorkEffort: false
    })
    const unusable = []
    for (const item of rows(ITEM, {orderId: cloned.orderId}).filter(row => row.productId)) {
        const usable = call("mantle.product.ProductServices.check#ProductUsable", {
            productId: item.productId,
            usage: "Purchase",
            quantity: item.quantity || 1,
            vendorPartyId: po.supplierPartyId,
            customerPartyId: po.organizationPartyId
        })
        if (!usable.usable) unusable.push(item.orderItemSeqId)
    }
    if (unusable.length)
        ec.message.addMessage(
            "Lines " + unusable.join(", ") + " of the new order are for products no longer usable for buying",
            "warning"
        )
    const customerOrderIds = Array.from(new Set(rows(ITEM, {orderId: po.orderId}).map(item => item.salesOrderId))).filter(Boolean)
    if (customerOrderIds.length)
        ec.message.addMessage(
            "The new order is not linked to customer order " +
                customerOrderIds.join(", ") +
                ", and ships to the same address until you change it",
            "warning"
        )
    return {orderId: cloned.orderId, unusableItemSeqIds: unusable}
}

// ===== the approval =====
const gateOn = organizationPartyId => policy.effective(organizationPartyId).policy.approvalGateEnabled === "Y"
// The purchase parts of a list whose buyer has the gate on (SalesOrders.js gatedParts for the sales side)
const gatedParts = parts => Array.from(parts || []).filter(part => isPurchasePart(part) && gateOn(part.customerPartyId))
// Whether the order's approval holds at its revision (P4; R14): its PasOrder approval of the buying organization approved at
// the current revision, with every step the rules in force now select decided by approvals that have not expired.
function approvalComplete(order) {
    const part = rows(PART, {orderId: order.orderId}).find(isPurchasePart)
    if (!part) return true
    return !!ec.resource
        .script("component://mr-mantle/service/mantle/approval/Approvals.js")
        .holds("PasOrder", order.orderId, part.customerPartyId).holds
}
// The warnings of an order's purchase parts that need a decision: a part whose buying organization's policy has the
// approval gate on and no approval decision for the order's revision. No permission check: the SECA runs as any user.
function approvalWarnings(orderId) {
    const order = blank(orderId) ? null : one(ORDER, {orderId})
    if (!order) return []
    const organizations = new Set(
        rows(PART, {orderId})
            .filter(isPurchasePart)
            .map(part => part.customerPartyId)
    )
    if (![...organizations].some(gateOn) || approvalComplete(order)) return []
    return [
        "PURCHASE_APPROVAL_REQUIRED: Purchase order " +
            order.orderId +
            " revision " +
            revisionOf(order) +
            " needs a purchase approval decision"
    ]
}
// A part's side, sorted as its edit is (OrderBatch.js editPermissions): an internal vendor and a customer that is not internal (or
// none yet) a sales part, an internal customer and a vendor that is not (or none yet) a purchase part, any other (both internal,
// or neither) an internal part. A part with one internal party and the other not chosen yet is that party's side, never internal.
function sideOf(part) {
    const vendorInternal = isInternal(part?.vendorPartyId),
        customerInternal = isInternal(part?.customerPartyId)
    return vendorInternal && !customerInternal ? "sales" : customerInternal && !vendorInternal ? "purchase" : "internal"
}
// Sales' approver of a part: SALES_ORDER_APPROVE in a sales scope that covers the part's seller (SalesAccess.js
// capabilities.orderApprove and covers), as approve#SalesOrder and a gated approve#Order take it
function salesApprover(part) {
    const userScope = salesAccess().scope()
    return !!userScope.capabilities.orderApprove && salesAccess().covers(userScope, part?.vendorPartyId)
}
// The permissions that approve a part, by its side and its organization's approval setting (X4, F33; mr-marble round 2, the
// approver by side): a sales part whose seller's approval setting is on SALES_ORDER_APPROVE (and a Sales decision of its rules,
// gateRefusal), any other sales part SALES_ORDER_APPROVE or ORDER_APPROVE; a purchase part whose buyer's approval gate is on
// PURCHASE_ORDER_APPROVE (and a current decision), with the gate off PURCHASE_ORDER_APPROVE or ORDER_APPROVE; an internal part
// any of the three. SALES_ORDER_APPROVE counts only in the seller's sales scope (mayApprovePart).
function approvePermissions(part) {
    const side = sideOf(part)
    if (side === "purchase")
        return gateOn(part.customerPartyId) ? ["PURCHASE_ORDER_APPROVE"] : ["PURCHASE_ORDER_APPROVE", "ORDER_APPROVE"]
    if (side === "sales")
        return salesOrders().gatedParts([part]).length ? ["SALES_ORDER_APPROVE"] : ["SALES_ORDER_APPROVE", "ORDER_APPROVE"]
    const permissions = ["ORDER_APPROVE"]
    if (part.vendorPartyId && facilityScope.owns(facilityScope.scope("SALES"), part.vendorPartyId))
        permissions.push("SALES_ORDER_APPROVE")
    if (part.customerPartyId && facilityScope.owns(facilityScope.scope("PURCHASING"), part.customerPartyId))
        permissions.push("PURCHASE_ORDER_APPROVE")
    return permissions
}
// Whether the user approves the part by its permissions (approvePermissions), SALES_ORDER_APPROVE in the seller's sales scope; a
// gated sales part also needs its rules decided (gateRefusal), a gated purchase part a current decision. An app offers Approve on
// it.
function mayApprovePart(part) {
    return approvePermissions(part).some(permission =>
        permission === "SALES_ORDER_APPROVE" ? salesApprover(part) : ec.user.hasPermission(permission)
    )
}
// The approver of a part's side, who also places and releases its Manual hold: SALES_ORDER_APPROVE in the seller's sales scope on
// a sales part, PURCHASE_ORDER_APPROVE on a purchase part, either on an internal part (ORDER_APPROVE, the Manual type's own
// permission, on any)
function sideApprover(part) {
    const side = sideOf(part)
    if (side === "purchase") return ec.user.hasPermission("PURCHASE_ORDER_APPROVE")
    if (side === "sales") return salesApprover(part)
    return (
        (facilityScope.owns(facilityScope.scope("PURCHASING"), part.customerPartyId) &&
            ec.user.hasPermission("PURCHASE_ORDER_APPROVE")) ||
        salesApprover(part)
    )
}
// Whether the user places and releases a Manual hold on the order (or the part): ORDER_APPROVE, or the approver of each part's
// side
function manualHoldAllowed(orderId, orderPartSeqId) {
    if (ec.user.hasPermission("ORDER_APPROVE")) return true
    const parts = rows(PART, {orderId}).filter(part => blank(orderPartSeqId) || part.orderPartSeqId === orderPartSeqId)
    return parts.length > 0 && parts.every(sideApprover)
}
// approve#Order's direction check (X4, F33): null when the user may approve the order (or the part), else the refusal. A
// sales part needs SALES_ORDER_APPROVE in its seller's sales scope or ORDER_APPROVE, an internal part ORDER_APPROVE or either
// side's (mayApprovePart).
// A purchase part of an organization with the approval gate on needs PURCHASE_ORDER_APPROVE and a current decision; with the
// gate off (Mantle's default) PURCHASE_ORDER_APPROVE or ORDER_APPROVE, so no ORDER_APPROVE holder is refused a purchase order
// they approve today.
function approveRefusal(orderId, orderPartSeqId) {
    const parts = rows(PART, {orderId}).filter(part => blank(orderPartSeqId) || part.orderPartSeqId === orderPartSeqId)
    const purchase = parts.filter(isPurchasePart)
    // Sales P11 (impl-sales §4 Nov 11, F11): a sales part whose seller's approval setting is on needs SALES_ORDER_APPROVE and a
    // current Sales decision of each order rule it meets, not ORDER_APPROVE (SalesOrders.js); every other sales or internal part
    // ORDER_APPROVE as before, or Sales' own approval of an accepted net-terms order as the system (SalesOrders.js asSystemApproval,
    // a claim only Mantle's code sets for the one order, never a request parameter)
    const salesGate = salesOrders().gatedParts(parts)
    if (salesGate.length) {
        const refusal = salesOrders().gateRefusal(orderId, salesGate)
        if (refusal) return refusal
    }
    const ungated = parts.filter(part => !purchase.includes(part) && !salesGate.includes(part))
    const ungatedAllowed = parts.length
        ? ungated.every(mayApprovePart) || salesOrders().systemApproval(orderId)
        : ec.user.hasPermission("ORDER_APPROVE")
    if (!ungatedAllowed) return "Order Approve permission required"
    if (!purchase.length) return null
    if (purchase.some(part => gateOn(part.customerPartyId))) {
        if (!ec.user.hasPermission("PURCHASE_ORDER_APPROVE"))
            return "PERMISSION_DENIED: PURCHASE_ORDER_APPROVE is required to approve purchase order " + orderId
        const warnings = approvalWarnings(orderId)
        if (warnings.length) return warnings[0] + "; decide it through the purchase approval"
    } else if (!ec.user.hasPermission("PURCHASE_ORDER_APPROVE") && !ec.user.hasPermission("ORDER_APPROVE")) {
        return "Order Approve permission required"
    }
    return null
}
// hold#Order's placing check (crosscut §1.4, X4): the permission the hold type names; for a Manual reason also the approver of
// each part's side (manualHoldAllowed); for a Change or Purchase reason the order's change permission for its direction
// (PURCHASE_ORDER_EDIT on a purchase part; ORDER_CHANGE_APPLY or SALES_ORDER_CHANGE on another).
function holdAllowed(orderId, orderPartSeqId, holdTypeEnumId, enumCode) {
    if (enumCode && ec.user.hasPermission(enumCode)) return true
    if (holdTypeEnumId === "OhtManual") return manualHoldAllowed(orderId, orderPartSeqId)
    if (!["OhtChange", "OhtPurchase"].includes(holdTypeEnumId)) return false
    const parts = rows(PART, {orderId}).filter(part => blank(orderPartSeqId) || part.orderPartSeqId === orderPartSeqId)
    return (
        parts.length > 0 &&
        parts.every(part =>
            isPurchasePart(part)
                ? ec.user.hasPermission("PURCHASE_ORDER_EDIT")
                : ec.user.hasPermission("ORDER_CHANGE_APPLY") || ec.user.hasPermission("SALES_ORDER_CHANGE")
        )
    )
}
// Whether the order desk releases a Manual hold: on an order (or the part) it may edit now, which is one not approved before its hold.
function deskReleases(orderId, orderPartSeqId) {
    if (!salesAccess().deskOrderOf(salesAccess().scope(), orderId)) return false
    const {refusals} = ec.resource.script("component://mr-mantle/service/mantle/order/SalesOrderEdits.js")
    const facts = ec.resource.script("component://mr-mantle/service/mantle/order/OrderFacts.js").factsOf(orderId)
    if (!orderPartSeqId) return !refusals.order(facts)
    const part = facts.parts.find(row => row.orderPartSeqId === orderPartSeqId)
    return !!part && !refusals.part(facts, part)
}
// Whether the user releases an open hold reason (an OrderHoldReason row): the permission its type names; for a Manual one also
// the approver of its part's side (manualHoldAllowed) and the order desk (deskReleases); for a Change one a person placed on a purchase order also who releases a
// Purchase hold there (PURCHASE_HOLD_RELEASE), as its buyers place both. A revision's Change hold (startedRevision) is the revision's
// lock, which its approval or cancel releases, so it keeps the type's permission alone.
function releaseAllowed(reason) {
    const {holdTypeEnumId, orderId} = reason
    const orderPartSeqId = reason.orderPartSeqId || null
    const enumCode = one("moqui.basic.Enumeration", {enumId: holdTypeEnumId})?.enumCode
    if (enumCode && ec.user.hasPermission(enumCode)) return true
    if (holdTypeEnumId === "OhtManual") return manualHoldAllowed(orderId, orderPartSeqId) || deskReleases(orderId, orderPartSeqId)
    return (
        holdTypeEnumId === "OhtChange" &&
        blank(reason.startedRevision) &&
        blank(reason.recordId) &&
        ec.user.hasPermission("PURCHASE_HOLD_RELEASE") &&
        allPurchase(orderId, orderPartSeqId)
    )
}
// hold#Order's and release#OrderHold's organization and direction check (impl-sales P11, Customer Service F78, F12): null when the
// user works for the internal organization of each part (the seller of a sales part, the buyer of a purchase part, either of a part
// between two internal organizations) or administers every organization, else the refusal; a Purchase reason only on a purchase part.
// A call with no user (a job, the system scope) is its caller's to check.
function holdScopeRefusal(orderId, orderPartSeqId, holdTypeEnumId) {
    const parts = rows(PART, {orderId}).filter(part => blank(orderPartSeqId) || part.orderPartSeqId === orderPartSeqId)
    if (holdTypeEnumId === "OhtPurchase" && !(parts.length && parts.every(isPurchasePart)))
        return "HOLD_TYPE_DIRECTION: A Purchase hold is placed on a purchase order only"
    if (!ec.user.userId) return null
    const userScope = facilityScope.scope("PURCHASING")
    if (userScope.systemAdmin || userScope.organizationPartyIds == null) return null
    const member = new Set(userScope.memberPartyIds)
    const allowed = parts.every(part => {
        const internal = [part.organizationPartyId, part.buyerOrganizationPartyId].filter(Boolean)
        return !internal.length || internal.some(partyId => member.has(partyId))
    })
    return allowed ? null : "ORDER_UNAVAILABLE: Order " + orderId + " not found"
}
// approve#Order's organization check for a person's call (EntityLib.personCall, asked by the service): the order (or the part)
// is one of the user's organizations' (holdScopeRefusal), else ORDER_UNAVAILABLE as for a missing order; Sales' own approval of
// an accepted net-terms order as the system (SalesOrders.js systemApproval) is its own. Assist's order_approve tool calls the
// service as the user (mr-moqui plans/Big-Reviews1.md B-4).
function approveScopeRefusal(orderId, orderPartSeqId) {
    if (salesOrders().systemApproval(orderId)) return null
    return holdScopeRefusal(orderId, orderPartSeqId, null)
}
// Whether every part of an order (or the part) is a purchase part, for hold#Order's un-send of a sent purchase order.
function allPurchase(orderId, orderPartSeqId) {
    const parts = rows(PART, {orderId}).filter(part => blank(orderPartSeqId) || part.orderPartSeqId === orderPartSeqId)
    return parts.length > 0 && parts.every(isPurchasePart)
}
// Whether the user placed or entered the order (self-approval).
function placedBy(order, userId, partyId) {
    if (partyId && order.enteredByPartyId === partyId) return true
    return rows("moqui.entity.EntityAuditLog", {
        changedEntityName: ORDER,
        changedFieldName: "statusId",
        pkPrimaryValue: order.orderId,
        newValueText: "OrderPlaced"
    }).some(row => row.changedByUserId === userId)
}
// Run the rejection of a refused order: the revision its cancelled lines count is sent to no approver (PurchaseApprovals.js
// revisionChanged)
function rejecting(orderId, reject) {
    const flag = "PurchaseRejection:" + orderId
    ec.context.sharedMap[flag] = true
    try {
        return reject()
    } finally {
        delete ec.context.sharedMap[flag]
    }
}
// decide#PurchaseApproval (design ApprovalPolicies, R-PUR-14; P3's no-policy rule, P4's steps): a holder of
// PURCHASE_APPROVE decides the step waiting of a placed order at the revision they reviewed, which they name and which must be
// the current one (SEC-BAP-132). The steps are the order's approval
// policy's for its amount (PurchaseApprovals.js), else one step by any purchase approver; the step's approver, group,
// self-approval (the user who entered or placed it, refused unless the step or the buying policy allows it), separation from
// an earlier step and quorum are checked. A refusal (with its reason) rejects the order (OrderPlaced to OrderRejected). An
// approval that completes the last step reserves the budget of the lines with no request (reserve#Commitment, at the order's
// revision) and approves the order through approve#Order (PURCHASE_ORDER_APPROVE for a purchase part); one that leaves a step
// waiting sends it to its approvers. A retry with the same operation key answers the first result.
function decide(p) {
    if (blank(p.orderId) && !blank(p.agreementId)) return agreements().execute("decide", p)
    requirePermission("PURCHASE_APPROVE")
    const po = purchaseOrder(p.orderId, true)
    const decision = String(p.decision || "approve")
    if (!["approve", "refuse"].includes(decision)) denied("DECISION_INVALID", "Approve or refuse the purchase order")
    const request = {orderId: po.orderId, orderRevision: blank(p.orderRevision) ? null : Number(p.orderRevision), decision}
    const operation = blank(p.operationKey) ? null : lib.operation(p, "PurchaseApproval", po.organizationPartyId, request)
    if (operation?.old) return lib.previous(operation)
    // P9: an order held for a change whose new revision was applied waits for the approval of that revision
    const revisionHold = revisions().awaitingApproval(po)
    if (po.order.statusId !== "OrderPlaced" && !revisionHold)
        denied("ORDER_NOT_PLACED", "Purchase order " + po.orderId + " is not waiting for approval")
    const revision = revisionOf(po.order)
    if (blank(p.orderRevision))
        denied("REVISION_REQUIRED", "Reload purchase order " + po.orderId + " and try again (revision " + revision + ")")
    if (Number(p.orderRevision) !== revision)
        denied("STALE_REVISION", "Purchase order " + po.orderId + " is at revision " + revision + "; review it again")
    const reason = text(p.reason)
    if (decision === "refuse" && !reason) denied("REASON_REQUIRED", "Give the reason for refusing purchase order " + po.orderId)
    const source = approvals().orderSource(po)
    const state = approvals().progress(source)
    if (state.missing)
        denied(
            "POLICY_MISSING",
            "No approval policy of " +
                partyName(po.organizationPartyId) +
                " covers purchase order " +
                po.orderId +
                "'s amount in " +
                (po.order.currencyUomId || "its currency")
        )
    const partyId = ec.user.userAccount?.partyId || null
    const refusal = approvals().refusalFor(source, state, ec.user.userId, partyId)
    if (refusal) denied(refusal[0], refusal[1])
    if (decision === "approve") supplierCheck(po.organizationPartyId, po.supplierPartyId)
    // the decision of the step waiting through the one approval model (its buying policy row beside it)
    const decided = approvals().decideSource(source, decision, reason)
    const result = {
        orderId: po.orderId,
        orderRevision: revision,
        approvalDecisionId: decided.approvalDecisionId,
        creditHeld: false,
        pendingStepText: null
    }
    if (decision === "refuse") {
        // a refused revision leaves the order held for the buyer to change again; a placed order is rejected
        if (!revisionHold) rejecting(po.orderId, () => call("mantle.order.OrderServices.reject#Order", {orderId: po.orderId}))
        // whatever is still asked about it is withdrawn
        approvals().clearNotices(approvals().orderSource(po))
    } else {
        const after = approvals().progress(source)
        if (!decided.complete) {
            result.pendingStepText = after.current ? approvals().stepText(after, after.current) : null
        } else {
            // the budget of the lines with no request, at the order's revision (D10): Stop refuses, Warn warns
            approvals().reserveBudget(po, revision, p.budgetOverrideReason)
            // P10: a line sourced from a purchase request passes on the request's commitment (convert#Commitment)
            requests().convertOrderCommitments(po, revision, p.budgetOverrideReason)
            // P9: a revised order's Change hold is released, back to Approved (or to Placed, approved below)
            const released = revisionHold
                ? revisions().releaseRevisionHold(revisionHold, "Revision " + revision + " approved")
                : null
            // approve#Order checks the approver's PURCHASE_ORDER_APPROVE and, with the gate on, the complete approval
            if (!released || released.statusId === "OrderPlaced") {
                const out =
                    ec.service.sync().name("mantle.order.OrderServices.approve#Order").parameters({orderId: po.orderId}).call() ||
                    {}
                if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
                result.creditHeld = !!out.creditHeld
            }
        }
    }
    result.statusId = one(ORDER, {orderId: po.orderId}).statusId
    if (operation) lib.complete(operation, DECISION, decided.approvalDecisionId, result)
    return Object.assign(result, {alreadyApplied: false})
}

const operations = {create, update, storeItem, removeItem, place, cancel, clone, decide}
;({
    isPurchasePart,
    purchaseOrder,
    supplierOf,
    costCenterOf,
    placedBy,
    requirePermission,
    // P16: a supplier's claim from its PASS page (SupplierPortal.js)
    asSupplier,
    portalClaim,
    claimed,
    approvalWarnings,
    gatedParts,
    supplierCheck,
    approveRefusal,
    approvePermissions,
    mayApprovePart,
    manualHoldAllowed,
    holdAllowed,
    releaseAllowed,
    holdScopeRefusal,
    approveScopeRefusal,
    allPurchase,
    execute: (op, parameters) => {
        if (!operations[op]) throw new Error("Unknown purchase order operation " + op)
        return operations[op](parameters)
    }
})
