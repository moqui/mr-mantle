// Purchase approvals (impl-purchasing P4; design-purchasing ApprovalPolicies, Approvals, Supplier360, D10, F23): the
// effective-dated approval policy rows an administrator stores (an overlapping band, a second row for one step and a step no
// eligible approver can take refused; a change ends the row and starts the next), a purchase order over the first band
// approved in two steps by two approvers with separation and the gate holding approve#Order until the last step, a key
// field's change after a decision superseding it and resubmitting, the topic's handlers refusing a stale revision and a
// refusal rejecting the order, the budget's Stop refusing the approval until an overrider gives a reason and the cancel
// releasing the commitment, and the supplier's onboarding (a new Pending supplier's notice, refusal, submit, approval through
// the topic and suspension). Standalone: a spec-local organization with its accounting configuration, a supplier, a product,
// groups and users, with artifact authorization disabled (the rules are the services' own permission checks).
// Run: ./moq test mr-mantle --spec PurchaseApprovals
const prefix = "PUR_APPROVAL_SPEC"
const org = prefix + "_ORG",
    otherOrg = prefix + "_OTHER_ORG",
    supplier = prefix + "_SUPPLIER",
    product = prefix + "_PRODUCT",
    since = "2000-01-01T00:00:00Z"
const P = "mantle.order.PurchaseServices.",
    O = "mantle.order.OrderServices.",
    B = "mantle.other.BudgetServices."
const ORDER = "mantle.order.OrderHeader",
    POLICY = "mantle.approval.ApprovalPolicy",
    DECISION = "mantle.approval.ApprovalDecision"
const find = (entity, conditions = {}) => ec.entity.find(entity).condition(conditions).disableAuthz()
const one = (entity, conditions) => find(entity, conditions).one()
const rows = (entity, conditions) => Array.from(find(entity, conditions).list())
const state = {}

// a call as a user: its result with its error text ("" when it succeeds), in its own transaction
function run(username, service, parameters) {
    login(username)
    ec.artifactExecution.disableAuthz()
    ec.message.pushErrors()
    try {
        const out = ec.service.sync().name(service).parameters(parameters).requireNewTransaction(true).call() || {}
        return Object.assign({}, out, {error: ec.message.hasError() ? ec.message.getErrorsString() : ""})
    } catch (error) {
        return {error: String(error.message || error)}
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
        login("john.doe")
        ec.artifactExecution.disableAuthz()
    }
}
function user(kind, permissions, organizationPartyId = org) {
    const id = prefix + "_" + kind
    call("create#moqui.security.UserGroup", {userGroupId: id, description: "Purchase approval " + kind})
    for (const permission of permissions)
        call("create#moqui.security.UserGroupPermission", {userGroupId: id, userPermissionId: permission, fromDate: since})
    call("create#mantle.party.Party", {partyId: id, partyTypeEnumId: "PtyPerson"})
    call("create#mantle.party.Person", {partyId: id, firstName: "Approval", lastName: kind})
    call("create#mantle.party.PartyRelationship", {
        relationshipTypeEnumId: "PrtAgent",
        fromPartyId: id,
        toPartyId: organizationPartyId,
        toRoleTypeId: "OrgInternal",
        fromDate: since
    })
    call("create#moqui.security.UserAccount", {
        userId: id,
        username: id,
        partyId: id,
        currentPassword: "16ac58bbfa332c1c55bd98b53e60720bfa90d394",
        passwordHashType: "SHA",
        timeZone: ec.user.userAccount?.timeZone || "America/Chicago"
    })
    call("create#moqui.security.UserGroupMember", {userId: id, userGroupId: id, fromDate: since})
    return id
}
function organization(partyId, name, roleTypeId, ownerPartyId) {
    call("create#mantle.party.Party", {partyId, partyTypeEnumId: "PtyOrganization", ownerPartyId: ownerPartyId || null})
    call("create#mantle.party.Organization", {partyId, organizationName: name})
    call("create#mantle.party.PartyRole", {partyId, roleTypeId})
}
// a placed order of the buyer: a draft with one line of the spec product at 7.50, its account given, placed
function placedOrder(quantity, glAccountId) {
    const created = run(state.buyer, P + "create#PurchaseOrder", {organizationPartyId: org, vendorPartyId: supplier})
    const line = run(state.buyer, P + "store#PurchaseOrderItem", {orderId: created.orderId, productId: product, quantity})
    if (glAccountId)
        call(O + "update#OrderItem", {
            orderId: created.orderId,
            orderItemSeqId: line.orderItemSeqId,
            overrideGlAccountId: glAccountId
        })
    run(state.buyer, P + "place#PurchaseOrder", {orderId: created.orderId})
    return created.orderId
}
const statusOf = orderId => one(ORDER, {orderId}).statusId
const revisionOf = orderId => Number(one(ORDER, {orderId}).orderRevision)
// a supplier's revision is the count of its profile rows
const supplierRevision = (organizationPartyId, supplierPartyId) =>
    rows("mantle.party.supplier.SupplierProfile", {organizationPartyId, supplierPartyId}).length
// the approval decisions of a record of a kind (the one approval model), oldest first, each with its approval's status and
// its buying policy row (PurchaseApprovalFact)
function decisionsOf(approvalKindEnumId, recordId) {
    const approvals = rows("mantle.approval.Approval", {approvalKindEnumId, recordId})
    const statusOf = Object.fromEntries(approvals.map(row => [row.approvalId, row.statusId]))
    return approvals
        .flatMap(row => rows(DECISION, {approvalId: row.approvalId}))
        .sort((a, b) => Number(a.decisionDate) - Number(b.decisionDate))
        .map(row =>
            Object.assign({}, row.getMap ? row.getMap() : row, {
                approvalStatusId: statusOf[row.approvalId],
                purchasePolicyId:
                    one("mantle.order.purchase.PurchaseApprovalFact", {approvalDecisionId: row.approvalDecisionId})
                        ?.purchasePolicyId || null
            })
        )
}
// a supplier's approval notices are of its profile row: those whose message names it
const supplierMessages = (topic, supplierPartyId) =>
    rows("moqui.security.user.NotificationMessage", {topic}).filter(
        row => JSON.parse(row.messageJson || "{}").supplierPartyId === supplierPartyId
    )
// the unread approval messages of a record, by user
function waiting(topic, recordId) {
    const messages = topic === "PurchaseSupplierApproval" ? supplierMessages(topic, recordId) : rows("moqui.security.user.NotificationMessage", {topic, recordId})
    const ids = messages.map(row => row.notificationMessageId)
    if (!ids.length) return []
    return Array.from(
        find("moqui.security.user.NotificationMessageUser")
            .condition("notificationMessageId", "in", ids)
            .condition("viewedDate", "is-null", null)
            .list()
    )
        .map(row => row.userId)
        .sort()
}
// the message of a record's latest revision
function messageOf(topic, recordId) {
    const found = topic === "PurchaseSupplierApproval" ? supplierMessages(topic, recordId) : rows("moqui.security.user.NotificationMessage", {topic, recordId})
    const messages = found.map(row =>
        JSON.parse(row.messageJson || "{}")
    )
    return messages.sort((a, b) => Number(b.sourceRevision) - Number(a.sourceRevision))[0] || {}
}
// R14 at the action: the approval gate's warning of an approved order before and after a third step is added to its band (the
// step ended again after)
function gateAfterRule(orderId) {
    const warnings = () =>
        Array.from(call(P + "check#PurchaseApprovalRequired", {orderId}).approveWarnings || []).map(String)
    const before = warnings()
    const added = policyStep({fromAmount: 100, sequenceNum: 3, description: "Added after the approval"})
    const after = warnings()
    run(state.admin, P + "store#PurchaseApprovalPolicy", {
        approvalPolicyId: added.approvalPolicyId,
        endPolicy: "Y",
        changeReason: "Spec"
    })
    return {before, after}
}
const policyStep = values =>
    run(
        state.admin,
        P + "store#PurchaseApprovalPolicy",
        Object.assign(
            {organizationPartyId: org, sourceTypeEnumId: "PasOrder", currencyUomId: "USD", changeReason: "Spec"},
            values
        )
    )

spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        organization(org, "Purchase Approval Spec Org", "OrgInternal")
        organization(otherOrg, "Purchase Approval Spec Other Org", "OrgInternal")
        call("mantle.ledger.LedgerServices.init#PartyAccountingConfiguration", {
            organizationPartyId: org,
            sourcePartyId: "DefaultSettings",
            baseCurrencyUomId: "USD"
        })
        state.yearId = call("mantle.ledger.LedgerServices.get#OrganizationFiscalTimePeriods", {
            organizationPartyId: org,
            filterDate: ec.user.nowTimestamp,
            timePeriodTypeId: "FiscalYear"
        }).timePeriodList[0].timePeriodId
        state.account = call("mantle.ledger.InvoiceAutoPostServices.get#InvoiceItemGlAccount", {
            organizationPartyId: org,
            itemTypeEnumId: "ItemExpense",
            direction: "I"
        }).glAccountId
        organization(supplier, "Approval Spec Supplier", "Supplier", org)
        call("create#mantle.product.Product", {
            productId: product,
            productName: product,
            productTypeEnumId: "PtAsset",
            assetTypeEnumId: "AstTpInventory",
            amountUomId: "OTH_ea",
            ownerPartyId: org,
            statusId: "PrdActive"
        })
        call("create#mantle.product.ProductPrice", {
            productId: product,
            vendorPartyId: supplier,
            pricePurposeEnumId: "PppPurchase",
            priceTypeEnumId: "PptCurrent",
            fromDate: since,
            minQuantity: 1,
            price: 7.5,
            priceUomId: "USD"
        })
        // the buying policy: the approval gate, the commercial revision and supplier approval on
        state.purchasePolicyId = call("create#mantle.order.purchase.PurchasePolicy", {
            organizationPartyId: org,
            fromDate: Number(ec.user.nowTimestamp) - 1000,
            approvalGateEnabled: "Y",
            commercialRevisionOnly: "Y",
            supplierApprovalRequired: "Y",
            unapprovedSupplierEnumId: "PusWarn",
            changeReason: "Spec"
        }).purchasePolicyId
        state.admin = user("ADMIN", ["PURCHASE_POLICY_EDIT"])
        state.buyer = user("BUYER", ["PURCHASE_ORDER_EDIT", "SUPPLIER_PRICE_VIEW", "SUPPLIER_PROFILE_EDIT"])
        state.first = user("FIRST", ["PURCHASE_APPROVE", "PURCHASE_ORDER_APPROVE"])
        state.second = user("SECOND", ["PURCHASE_APPROVE", "PURCHASE_ORDER_APPROVE", "BUDGET_OVERRIDE"])
        state.gl = user("GL", ["BUDGET_EDIT", "ACCOUNTING_VIEW"])
        state.budgetApprover = user("BUDGETAPPROVE", ["BUDGET_APPROVE", "ACCOUNTING_VIEW"])
        state.finance = user("FINANCE", ["ACCOUNTING_ADMIN", "ACCOUNTING_VIEW"])
    },
    cleanupSpec() {
        ec.message.clearErrors()
        login("john.doe")
    }
})

feature(
    "an administrator stores a two-band approval policy; a buyer, an overlapping band, a second row for one step, a step no eligible approver can take and another organization are refused; a change ends the row and starts the next",
    {
        when() {
            const small = policyStep({fromAmount: 0, thruAmount: 100, sequenceNum: 1, description: "Up to 100"})
            const largeFirst = policyStep({fromAmount: 100, sequenceNum: 1, description: "Buyer's manager"})
            const largeSecond = policyStep({fromAmount: 100, sequenceNum: 2, separateApprover: "Y", description: "Director"})
            const buyer = run(state.buyer, P + "store#PurchaseApprovalPolicy", {
                organizationPartyId: org,
                sourceTypeEnumId: "PasOrder",
                fromAmount: 500,
                changeReason: "Spec"
            })
            const overlap = policyStep({fromAmount: 50, thruAmount: 150, sequenceNum: 1})
            const sameStep = policyStep({fromAmount: 100, sequenceNum: 2})
            const noApprover = policyStep({fromAmount: 100, sequenceNum: 3, approverUserId: state.buyer})
            const quorum = policyStep({fromAmount: 100, sequenceNum: 3, quorum: 5})
            const otherOrganization = policyStep({organizationPartyId: otherOrg, fromAmount: 0, sequenceNum: 1})
            // an amount band without its currency would compare amounts of any currency
            const noCurrency = policyStep({fromAmount: 1000, sequenceNum: 1, currencyUomId: null})
            const startsAt = Number(ec.user.nowTimestamp) + 2000
            const changed = run(state.admin, P + "store#PurchaseApprovalPolicy", {
                approvalPolicyId: small.approvalPolicyId,
                description: "Up to 100, any approver",
                fromDate: startsAt,
                changeReason: "Clearer name"
            })
            const ended = one(POLICY, {approvalPolicyId: small.approvalPolicyId})
            const next = one(POLICY, {approvalPolicyId: changed.approvalPolicyId})
            const audit = rows("moqui.entity.EntityAuditLog", {
                changedEntityName: POLICY,
                pkPrimaryValue: small.approvalPolicyId,
                changedFieldName: "thruDate"
            })
            const previewLarge = run(state.admin, P + "preview#PurchaseApproval", {
                organizationPartyId: org,
                sourceTypeEnumId: "PasOrder",
                amount: 150,
                currencyUomId: "USD"
            })
            const previewSmall = run(state.admin, P + "preview#PurchaseApproval", {
                organizationPartyId: org,
                sourceTypeEnumId: "PasOrder",
                amount: 30,
                currencyUomId: "USD"
            })
            const previewEuro = run(state.admin, P + "preview#PurchaseApproval", {
                organizationPartyId: org,
                sourceTypeEnumId: "PasOrder",
                amount: 30,
                currencyUomId: "EUR"
            })
            return {
                small,
                largeFirst,
                largeSecond,
                buyer,
                overlap,
                sameStep,
                noApprover,
                quorum,
                otherOrganization,
                noCurrency,
                changed,
                ended,
                next,
                startsAt,
                audit,
                previewLarge,
                previewSmall,
                previewEuro
            }
        },
        then(r) {
            r.small.error == ""
            r.largeFirst.error == ""
            r.largeSecond.error == ""
            r.buyer.error.includes("PERMISSION_DENIED")
            r.noCurrency.error.includes("names its currency")
            r.overlap.error.includes("POLICY_AMBIGUOUS")
            r.sameStep.error.includes("POLICY_AMBIGUOUS")
            r.noApprover.error.includes("NO_ELIGIBLE_APPROVER")
            r.quorum.error.includes("NO_ELIGIBLE_APPROVER")
            r.otherOrganization.error.includes("RECORD_UNAVAILABLE")
            r.changed.error == ""
            Number(r.ended.thruDate) == r.startsAt
            Number(r.next.fromDate) == r.startsAt
            r.next.fromAmount == 0
            r.next.thruAmount == 100
            r.next.description == "Up to 100, any approver"
            r.next.approvalKindEnumId == "PasOrder" && r.next.approverRoleEnumId == "AprPermission"
            r.audit.some(row => row.changeReason == "Clearer name")
            r.previewLarge.preview.stepRows.length == 2
            r.previewLarge.preview.stepRows[1].separateApprover == true
            r.previewLarge.preview.stepRows[0].eligibleCount == 2
            r.previewSmall.preview.stepRows.length == 1
            r.previewSmall.preview.noPolicy == false
            r.previewEuro.preview.missing == true
        }
    }
)

// v5.0.0-2.3.1 also of a supplier (below), of an agreement (PurchaseAgreements) and of a return's exception (ReturnPolicies)
feature(
    "v5.0.0-2.3.1: a purchase order over the first band takes two approvers in sequence: the first step's approval leaves it placed and sends the second step, approve#Order is held by the gate, the first approver cannot take the second step, and the second approves it; an approval that names no revision decides nothing",
    {
        when() {
            const orderId = placedOrder(20)
            const placed = statusOf(orderId)
            const firstNotice = waiting("PurchaseOrderApproval", orderId)
            const buyer = run(state.buyer, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const blind = [{}, {orderRevision: ""}, {decision: "refuse", reason: "Not needed"}].map(fields =>
                run(state.first, P + "decide#PurchaseApproval", {orderId, ...fields})
            )
            const blindDecisions = decisionsOf("PasOrder", orderId).length
            const first = run(state.first, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const secondNotice = waiting("PurchaseOrderApproval", orderId)
            const direct = run(state.first, O + "approve#Order", {orderId})
            const again = run(state.first, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const second = run(state.second, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const decisions = decisionsOf("PasOrder", orderId)
            // an order in another currency under the USD bands: no band compares its amount (no conversion), so no policy
            // covers it and the approval is refused
            const euroId = placedOrder(20)
            call("update#" + ORDER, {orderId: euroId, currencyUomId: "EUR"})
            const euro = run(state.first, P + "decide#PurchaseApproval", {orderId: euroId, orderRevision: revisionOf(euroId)})
            return {
                blind,
                blindDecisions,
                euro,
                placed,
                firstNotice,
                buyer,
                first,
                secondNotice,
                direct,
                again,
                second,
                decisions,
                status: statusOf(orderId),
                after: waiting("PurchaseOrderApproval", orderId),
                gate: gateAfterRule(orderId)
            }
        },
        then(r) {
            r.placed == "OrderPlaced"
            r.firstNotice.join(",") == [state.first, state.second].sort().join(",")
            r.buyer.error.includes("PERMISSION_DENIED")
            r.blind.every(out => out.error.includes("REVISION_REQUIRED"))
            r.blindDecisions == 0
            r.first.error == ""
            r.first.statusId == "OrderPlaced"
            r.first.pendingStepText.includes("step 2 of 2")
            r.secondNotice.join(",") == state.second
            r.direct.error.includes("PURCHASE_APPROVAL_REQUIRED")
            r.again.error.includes("SEPARATION_REQUIRED")
            r.second.error == ""
            r.second.statusId == "OrderApproved"
            r.decisions.length == 2
            r.decisions.every(row => row.approvalPolicyId && row.purchasePolicyId == state.purchasePolicyId && row.decisionEnumId == "AdrApproved")
            r.decisions.every(row => row.approvalStatusId == "ApvApproved")
            r.status == "OrderApproved"
            r.after.length == 0
            r.gate.before.length == 0
            r.gate.after[0].includes("PURCHASE_APPROVAL_REQUIRED")
            r.euro.error.includes("POLICY_MISSING")
            r.euro.error.includes("amount in EUR")
        }
    }
)

feature(
    "a line's change after the first step's decision supersedes it and sends the first step again; the topic's handler refuses the old revision naming the current one, and a refusal with its reason rejects the order",
    {
        when() {
            const orderId = placedOrder(20)
            const reviewed = revisionOf(orderId)
            run(state.first, P + "decide#PurchaseApproval", {orderId, orderRevision: reviewed})
            const item = rows("mantle.order.OrderItem", {orderId})[0]
            call(O + "update#OrderItem", {orderId, orderItemSeqId: item.orderItemSeqId, quantity: 21})
            const revised = revisionOf(orderId)
            const decision = decisionsOf("PasOrder", orderId)[0]
            const resent = waiting("PurchaseOrderApproval", orderId)
            const stale = run(state.second, P + "approve#PurchaseSource", {
                recordEntityName: ORDER,
                recordId: orderId,
                message: {sourceRevision: reviewed}
            })
            const noReason = run(state.second, P + "refuse#PurchaseSource", {
                recordEntityName: ORDER,
                recordId: orderId,
                message: messageOf("PurchaseOrderApproval", orderId)
            })
            const refused = run(state.second, P + "refuse#PurchaseSource", {
                recordEntityName: ORDER,
                recordId: orderId,
                message: messageOf("PurchaseOrderApproval", orderId),
                reason: "Wrong supplier"
            })
            return {
                reviewed,
                revised,
                decision,
                resent,
                stale,
                noReason,
                refused,
                status: statusOf(orderId),
                afterRefusal: waiting("PurchaseOrderApproval", orderId),
                lastAsked: Number(messageOf("PurchaseOrderApproval", orderId).sourceRevision)
            }
        },
        then(r) {
            r.revised > r.reviewed
            r.decision.approvalStatusId == "ApvSuperseded"
            r.resent.join(",") == [state.first, state.second].sort().join(",")
            r.stale.error.includes("STALE_REVISION")
            r.stale.error.includes("revision " + r.revised)
            r.noReason.error.includes("REASON_REQUIRED")
            r.refused.error == ""
            r.status == "OrderRejected"
            r.afterRefusal.length == 0
            // the rejection's own revision (its lines cancelled) asks nobody
            r.lastAsked == r.revised
        }
    }
)

feature(
    "an order placed again after its changed revision was refused is sent to its approvers at each later change",
    {
        when() {
            const orderId = placedOrder(20)
            for (const approver of [state.first, state.second])
                run(approver, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const approved = statusOf(orderId)
            run(state.buyer, O + "start#PurchaseRevision", {orderId, reason: "More"})
            run(state.buyer, O + "apply#PurchaseRevision", {
                orderId,
                itemChanges: [{orderItemSeqId: "01", quantity: 24}],
                reason: "More"
            })
            const refused = run(state.first, P + "decide#PurchaseApproval", {
                orderId,
                orderRevision: revisionOf(orderId),
                decision: "refuse",
                reason: "Twenty is enough"
            })
            const hold = rows("mantle.order.OrderHoldReason", {orderId}).find(row => !row.releasedDate)
            call(O + "release#OrderHold", {orderHoldReasonId: hold.orderHoldReasonId, releaseComment: "Spec"})
            const released = statusOf(orderId)
            const changes = [22, 21].map(quantity => {
                call(O + "update#OrderItem", {orderId, orderItemSeqId: "01", quantity})
                const revision = revisionOf(orderId)
                return {
                    asked: Number(messageOf("PurchaseOrderApproval", orderId).sourceRevision) === revision,
                    waiting: waiting("PurchaseOrderApproval", orderId).join(),
                    pending: rows("mantle.approval.Approval", {approvalKindEnumId: "PasOrder", recordId: orderId, statusId: "ApvPending"})
                        .map(row => Number(row.recordRevision) - revision)
                        .join()
                }
            })
            return {approved, refused, released, changes}
        },
        then({approved, refused, released, changes}) {
            approved == "OrderApproved"
            refused.error == "" && refused.statusId == "OrderHold"
            released == "OrderPlaced"
            changes.every(row => row.asked && row.pending == "0")
            changes.every(row => row.waiting == [state.first, state.second].sort().join())
        }
    }
)

feature("with the approval gate off, an approval of the order itself closes the request that waits, and no approver keeps its notice", {
    when() {
        const gate = approvalGateEnabled =>
            call("update#mantle.order.purchase.PurchasePolicy", {purchasePolicyId: state.purchasePolicyId, approvalGateEnabled})
        const orderId = placedOrder(20)
        const before = waiting("PurchaseOrderApproval", orderId)
        gate("N")
        const approved = run(state.second, O + "approve#Order", {orderId})
        gate("Y")
        return {
            before,
            approved,
            status: statusOf(orderId),
            requests: rows("mantle.approval.Approval", {approvalKindEnumId: "PasOrder", recordId: orderId}).map(row => row.statusId),
            decisions: decisionsOf("PasOrder", orderId).length,
            after: waiting("PurchaseOrderApproval", orderId)
        }
    },
    then({before, approved, status, requests, decisions, after}) {
        before.length == 2
        approved.error == "" && status == "OrderApproved"
        // no step was decided, so none is on record as decided
        requests == ["ApvSuperseded"] && decisions == 0
        after.length == 0
    }
})

feature(
    "a budget under Stop refuses the approval, an overrider's reason passes it with the commitment reserved at the order's revision, and the cancel releases it",
    {
        given() {
            login(state.gl)
            ec.artifactExecution.disableAuthz()
            const budgetId = call(B + "create#Budget", {timePeriodId: state.yearId, description: "Spec budget"}).budgetId
            call(B + "store#BudgetItem", {budgetId, glAccountId: state.account, amount: 50})
            login(state.budgetApprover)
            ec.artifactExecution.disableAuthz()
            call(B + "change#BudgetState", {budgetId, action: "approve"})
            login(state.finance)
            ec.artifactExecution.disableAuthz()
            call(B + "store#Policy", {
                organizationPartyId: org,
                glAccountId: state.account,
                stageEnumId: "BcsOrder",
                actionEnumId: "BcaStop",
                fromDate: Number(ec.user.nowTimestamp) - 1000,
                changeReason: "Spec"
            })
            login("john.doe")
            ec.artifactExecution.disableAuthz()
        },
        when() {
            const orderId = placedOrder(10, state.account)
            const preview = run(state.first, P + "preview#PurchaseApproval", {orderId})
            const buyerPreview = run(state.buyer, P + "preview#PurchaseApproval", {orderId})
            const stopped = run(state.first, P + "decide#PurchaseApproval", {orderId, orderRevision: revisionOf(orderId)})
            const stoppedStatus = statusOf(orderId)
            const orderRevision = revisionOf(orderId)
            const overridden = run(state.second, P + "decide#PurchaseApproval", {
                orderId,
                orderRevision,
                budgetOverrideReason: "Urgent repair",
                operationKey: orderId + "-approve"
            })
            // a retry with the operation key answers the first result: one decision, one commitment
            const retried = run(state.second, P + "decide#PurchaseApproval", {
                orderId,
                orderRevision,
                budgetOverrideReason: "Urgent repair",
                operationKey: orderId + "-approve"
            })
            const decisionCount = decisionsOf("PasOrder", orderId).length
            const reserved = rows("mantle.other.budget.BudgetCommitment", {recordEntityName: "mantle.order.OrderHeader", recordId: orderId, statusId: "BcReserved"})
            const cancelled = run(state.buyer, P + "cancel#PurchaseOrder", {orderId, reason: "No longer needed"})
            const released = rows("mantle.other.budget.BudgetCommitment", {recordEntityName: "mantle.order.OrderHeader", recordId: orderId, statusId: "BcReleased"})
            return {
                preview,
                buyerPreview,
                stopped,
                stoppedStatus,
                overridden,
                retried,
                decisionCount,
                reserved,
                cancelled,
                released
            }
        },
        then(r) {
            r.preview.preview.budgetResult == "STOP"
            r.buyerPreview.preview.budgetResult == "WITHHELD"
            r.stopped.error.includes("BUDGET_EXCEEDED")
            r.stoppedStatus == "OrderPlaced"
            r.overridden.error == ""
            r.overridden.statusId == "OrderApproved"
            r.retried.alreadyApplied == true
            r.retried.approvalDecisionId == r.overridden.approvalDecisionId
            r.decisionCount == 1
            r.reserved.length == 1
            r.reserved[0].stageEnumId == "BcsOrder"
            r.reserved[0].decisionEnumId == "BcdOverridden"
            r.cancelled.error == ""
            r.released.length == 1
        }
    }
)

feature(
    "a new supplier starts Pending with its notice to the approvers; a buyer may not decide it, a refusal needs a reason and rejects it; resubmitted, the topic's handler refuses a stale revision and approves the current one; a suspension blocks it",
    {
        when() {
            const created = run(state.buyer, "mantle.party.SupplierServices.create#Supplier", {
                organizationPartyId: org,
                organizationName: "Approval Spec New Supplier"
            })
            const supplierPartyId = created.partyId
            const notice = waiting("PurchaseSupplierApproval", supplierPartyId)
            const sourceRevision = supplierRevision(org, supplierPartyId)
            const decide = parameters =>
                Object.assign({organizationPartyId: org, supplierPartyId, sourceRevision, decision: "approve"}, parameters)
            const buyer = run(state.buyer, P + "decide#SupplierApproval", decide({}))
            const blind = run(state.first, P + "decide#SupplierApproval", decide({sourceRevision: null}))
            const noReason = run(state.first, P + "decide#SupplierApproval", decide({decision: "refuse"}))
            const refused = run(state.first, P + "decide#SupplierApproval", decide({decision: "refuse", reason: "No references"}))
            const submitted = run(state.buyer, P + "submit#SupplierApproval", {
                organizationPartyId: org,
                supplierPartyId,
                reason: "References added"
            })
            const message = messageOf("PurchaseSupplierApproval", supplierPartyId)
            const stale = run(state.first, P + "approve#PurchaseSource", {
                recordEntityName: "mantle.party.Party",
                recordId: supplierPartyId,
                message: Object.assign({}, message, {sourceRevision: 1})
            })
            const approved = run(state.first, P + "approve#PurchaseSource", {
                recordEntityName: "mantle.party.Party",
                recordId: supplierPartyId,
                message
            })
            const approvedStatus = run(state.buyer, P + "check#SupplierUsable", {organizationPartyId: org, supplierPartyId})
            const suspended = run(state.buyer, P + "suspend#Supplier", {
                organizationPartyId: org,
                supplierPartyId,
                reason: "Late deliveries"
            })
            const check = run(state.buyer, P + "check#SupplierUsable", {organizationPartyId: org, supplierPartyId})
            const blockedSubmit = run(state.buyer, P + "submit#SupplierApproval", {organizationPartyId: org, supplierPartyId})
            return {
                created,
                notice,
                buyer,
                blind,
                noReason,
                refused,
                submitted,
                stale,
                approved,
                approvedStatus,
                suspended,
                check,
                blockedSubmit
            }
        },
        then(r) {
            r.created.approvalStatusId == "SupaPending"
            r.notice.join(",") == [state.first, state.second].sort().join(",")
            r.buyer.error.includes("PERMISSION_DENIED")
            r.blind.error.includes("REVISION_REQUIRED")
            r.noReason.error.includes("REASON_REQUIRED")
            r.refused.approvalStatusId == "SupaRejected"
            r.submitted.approvalStatusId == "SupaPending"
            r.submitted.notifiedCount == 2
            r.stale.error.includes("STALE_REVISION")
            r.approved.error == ""
            r.approvedStatus.approvalStatusId == "SupaApproved"
            r.approvedStatus.result == "OK"
            r.suspended.approvalStatusId == "SupaSuspended"
            r.check.result == "STOP"
            r.blockedSubmit.error.includes("SUPPLIER_BLOCKED")
        }
    }
)

feature("a user who may both enter and approve a supplier does not approve their own; another approver does", {
    when() {
        const both = user("BOTH", ["SUPPLIER_PROFILE_EDIT", "PURCHASE_APPROVE"])
        const created = run(both, "mantle.party.SupplierServices.create#Supplier", {
            organizationPartyId: org,
            organizationName: "Approval Spec Own Supplier"
        })
        const decide = username =>
            run(username, P + "decide#SupplierApproval", {
                organizationPartyId: org,
                supplierPartyId: created.partyId,
                sourceRevision: supplierRevision(org, created.partyId),
                decision: "approve"
            })
        const profile = () =>
            Array.from(
                ec.entity
                    .find("mantle.party.supplier.SupplierProfile")
                    .condition({organizationPartyId: org, supplierPartyId: created.partyId})
                    .disableAuthz()
                    .orderBy("-fromDate")
                    .list()
            )[0]
        const own = decide(both)
        const afterOwn = profile()
        // another's later change of what is still to approve leaves its first writer an author
        const store = fields =>
            run(state.buyer, "mantle.party.SupplierServices.store#SupplierProfile", {
                organizationPartyId: org,
                supplierPartyId: created.partyId,
                ...fields
            }).error
        const changed = store({currencyUomId: "EUR"})
        const ownAfterChange = decide(both).error
        const other = decide(state.first)
        const after = profile()
        // who suspended it, or wrote what was approved before, approves what another submits again
        const hour = 3600000
        const suspended = run(both, P + "suspend#Supplier", {
            organizationPartyId: org,
            supplierPartyId: created.partyId,
            fromDate: new Date(Number(ec.user.nowTimestamp) - 2 * hour),
            thruDate: new Date(Number(ec.user.nowTimestamp) - hour),
            reason: "Late deliveries"
        }).error
        const again = run(state.buyer, P + "submit#SupplierApproval", {organizationPartyId: org, supplierPartyId: created.partyId})
            .error
        return {both, created, own, afterOwn, changed, ownAfterChange, other, after, suspended, again, restored: decide(both)}
    },
    then({both, created, own, afterOwn, changed, ownAfterChange, other, after, suspended, again, restored}) {
        created.error == ""
        own.error.includes("SELF_APPROVAL")
        afterOwn.approvalStatusId == "SupaPending" && afterOwn.createdByUserId == both
        changed == "" && ownAfterChange.includes("SELF_APPROVAL")
        other.error == "" && after.approvalStatusId == "SupaApproved"
        suspended == "" && again == ""
        restored.error == "" && restored.approvalStatusId == "SupaApproved"
    }
})

feature(
    "on the one approval model: with no rule the buying policy's self-approval lets an author approve, marked self-approved; a rule that refuses it, its quorum of two and its expiry: an expired vote no longer counts, and its approver may vote again",
    {
        when() {
            const selfOrg = prefix + "_SELF_ORG"
            organization(selfOrg, "Purchase Approval Spec Self Org", "OrgInternal")
            call("create#mantle.order.purchase.PurchasePolicy", {
                organizationPartyId: selfOrg,
                fromDate: Number(ec.user.nowTimestamp) - 1000,
                supplierApprovalRequired: "Y",
                selfApprovalAllowed: "Y",
                changeReason: "Spec"
            })
            const author = user("SELF_AUTHOR", ["SUPPLIER_PROFILE_EDIT", "PURCHASE_APPROVE"], selfOrg)
            const voterA = user("SELF_A", ["PURCHASE_APPROVE"], selfOrg)
            const voterB = user("SELF_B", ["PURCHASE_APPROVE"], selfOrg)
            const admin = user("SELF_ADMIN", ["PURCHASE_POLICY_EDIT"], selfOrg)
            const supplierOf = name =>
                run(author, "mantle.party.SupplierServices.create#Supplier", {organizationPartyId: selfOrg, organizationName: name})
                    .partyId
            const decide = (username, supplierPartyId) =>
                run(username, P + "decide#SupplierApproval", {
                    organizationPartyId: selfOrg,
                    supplierPartyId,
                    sourceRevision: supplierRevision(selfOrg, supplierPartyId),
                    decision: "approve"
                })
            const latestDecision = supplierPartyId => {
                const profileIds = rows("mantle.party.supplier.SupplierProfile", {organizationPartyId: selfOrg, supplierPartyId}).map(
                    row => row.supplierProfileId
                )
                return profileIds
                    .flatMap(id => decisionsOf("PasSupplier", id))
                    .sort((a, b) => Number(b.decisionDate) - Number(a.decisionDate))[0]
            }
            // no rule in effect: the default step, self-approval as the buying policy allows it
            const first = supplierOf("Self Spec Supplier One")
            const own = decide(author, first)
            const ownDecision = latestDecision(first)
            // a rule that refuses self-approval, of two approvers whose votes stand a day
            const rule = run(admin, P + "store#PurchaseApprovalPolicy", {
                organizationPartyId: selfOrg,
                sourceTypeEnumId: "PasSupplier",
                sequenceNum: 1,
                quorum: 2,
                expiryDays: 1,
                selfApprovalAllowed: "N",
                changeReason: "Spec"
            })
            const second = supplierOf("Self Spec Supplier Two")
            const refusedOwn = decide(author, second)
            const byA = decide(voterA, second)
            const preview = run(voterB, P + "preview#PurchaseApproval", {organizationPartyId: selfOrg, supplierPartyId: second})
                .preview
            const againA = decide(voterA, second)
            // A's vote lapses: B's alone does not meet the quorum, and A votes again
            call("update#mantle.approval.ApprovalDecision", {
                approvalDecisionId: latestDecision(second).approvalDecisionId,
                expireDate: Number(ec.user.nowTimestamp) - 60000
            })
            const byB = decide(voterB, second)
            const afterB = rows("mantle.party.supplier.SupplierProfile", {organizationPartyId: selfOrg, supplierPartyId: second})
                .sort((a, b) => Number(b.fromDate) - Number(a.fromDate))[0].approvalStatusId
            const lastA = decide(voterA, second)
            return {own, ownDecision, rule, refusedOwn, byA, preview, againA, byB, afterB, lastA}
        },
        then(r) {
            r.own.error == ""
            r.own.approvalStatusId == "SupaApproved"
            r.ownDecision.isSelfApproved == "Y"
            r.ownDecision.approvalPolicyId == null
            r.rule.error == ""
            r.refusedOwn.error.includes("SELF_APPROVAL")
            r.byA.error == ""
            r.byA.approvalStatusId == "SupaPending"
            r.preview.stepRows.length == 1
            r.preview.stepRows[0].approvedCount == 1
            r.preview.currentStepText == "step 1 of 1, 2 approvers"
            r.againA.error.includes("ALREADY_DECIDED")
            r.byB.error == ""
            r.afterB == "SupaPending"
            r.lastA.error == ""
            r.lastA.approvalStatusId == "SupaApproved"
        }
    }
)

feature("a rule of one currency and no amount band covers only that currency: an order in another has no policy, in the preview and the route", {
    when() {
        const currencyOrg = prefix + "_CURRENCY_ORG"
        organization(currencyOrg, "Purchase Approval Spec Currency Org", "OrgInternal")
        const approver = user("CURRENCY_APPROVER", ["PURCHASE_APPROVE", "PURCHASE_POLICY_EDIT"], currencyOrg)
        // a USD rule for any amount (no band), as a row: any purchase approver of the organization decides it
        call("create#" + POLICY, {
            organizationPartyId: currencyOrg,
            approvalKindEnumId: "PasOrder",
            currencyUomId: "USD",
            sequenceNum: 1,
            approverRoleEnumId: "AprPermission",
            fromDate: since
        })
        const preview = currencyUomId =>
            run(approver, P + "preview#PurchaseApproval", {
                organizationPartyId: currencyOrg,
                sourceTypeEnumId: "PasOrder",
                amount: 30,
                currencyUomId
            }).preview
        // the engine's route through the purchase hook's facts (what a placed order is asked and decided by)
        const route = currencyUomId =>
            ec.resource
                .script("component://mr-mantle/service/mantle/approval/Approvals.js")
                .requirementsFor({approvalKindEnumId: "PasOrder", organizationPartyId: currencyOrg, amount: 30, currencyUomId})
        return {usd: preview("USD"), eur: preview("EUR"), usdRoute: route("USD"), eurRoute: route("EUR")}
    },
    then(r) {
        r.usd.missing == false
        r.usd.stepRows.length == 1
        r.eur.missing == true
        r.usdRoute.required == true
        r.eurRoute.required == false
        r.eurRoute.basis == "none"
    }
})
