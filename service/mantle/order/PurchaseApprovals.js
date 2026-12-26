// Purchase approvals over the one approval model (mantle.approval; plans/archive/Data-Model-Review.md M5; design-purchasing
// ApprovalPolicies, Approvals, Supplier360; impl-purchasing P4, §2, F23): Purchasing's adapter of the engine
// (mantle/approval/Approvals.js) and its hook (answer#ApprovalKind). Five kinds, one per source: a purchase order (PasOrder),
// a purchase agreement (PasAgreement), a purchase request (PasRequest), an award of an RFQ's quotes (PasAward, on the RFQ) and
// a supplier (PasSupplier, on its SupplierProfile row in effect). An organization's rules are ApprovalPolicy rows of a kind
// with their PurchaseApprovalRule (store, with the ambiguous band and the band with no eligible approver refused): the steps
// of the most specific rules a source's amount, currency, category and facility fit, by sequence; with no rule in effect the
// kind's default step, one purchase approver (the no-policy rule); rules in effect none of which fits are a missing policy.
// A source is asked for when it is submitted (placed, filed, sent for approval) as the record itself (no requester): who
// entered, placed, filed, submitted or revised it are the hook's contributors of each step, who do not decide it unless the
// step allows self-approval (its own setting, else the buying policy's). The engine sends the step waiting to its approvers
// on the kind's topic, supersedes a request a revision leaves behind and voids an approval it changed; a decision is checked
// here first (the step's named approver or group, self-approval, a second approval of one step, separation) for Purchasing's
// own refusals, then by the engine, and its buying policy row is its PurchaseApprovalFact. Also the approval preview with the
// budget check, the supplier's onboarding (submit, decide, suspend) and the topics' approve and refuse handlers.
// PurchaseOrders.js, PurchaseRequests.js, PurchaseAgreements.js and Awards.js decide their sources with these.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const facilityScope = ec.resource.script("component://mr-mantle/service/mantle/facility/FacilityScope.js")
const policyModule = ec.resource.script("component://mr-mantle/service/mantle/order/PurchasePolicy.js")
const engine = () => ec.resource.script("component://mr-mantle/service/mantle/approval/Approvals.js")
const orders = () => ec.resource.script("component://mr-mantle/service/mantle/order/PurchaseOrders.js")
const requests = () => ec.resource.script("component://mr-mantle/service/mantle/request/PurchaseRequests.js")
const awards = () => ec.resource.script("component://mr-mantle/service/mantle/order/Awards.js")
const {find, one, oneWith, rows, call, denied, access, ms} = lib

const POLICY = "mantle.approval.ApprovalPolicy",
    RULE = "mantle.order.purchase.PurchaseApprovalRule",
    FACT = "mantle.order.purchase.PurchaseApprovalFact",
    APPROVAL = "mantle.approval.Approval",
    DECISION = "mantle.approval.ApprovalDecision",
    ORDER = "mantle.order.OrderHeader",
    ITEM = "mantle.order.OrderItem",
    PARTY = "mantle.party.Party",
    PROFILE = "mantle.party.supplier.SupplierProfile",
    REQUEST = "mantle.request.Request"
// P13: a purchase agreement is approved as a purchase order is, on its topic (§4; PurchaseAgreements.js), under its own kind
const AGREEMENT = "mantle.party.agreement.Agreement"
const agreements = () => ec.resource.script("component://mr-mantle/service/mantle/party/PurchaseAgreements.js")
// Purchasing's kinds of approval and the entity of each one's record
const kinds = ["PasOrder", "PasAgreement", "PasRequest", "PasAward", "PasSupplier"]
// the kind whose rules a kind takes where the organization has none of its own: an agreement is approved as an order is
const ruleKinds = {PasAgreement: "PasOrder"}
const recordEntities = {
    PasOrder: ORDER,
    PasAgreement: AGREEMENT,
    PasRequest: REQUEST,
    PasAward: REQUEST,
    PasSupplier: PROFILE
}
const topics = {
    PasOrder: "PurchaseOrderApproval",
    PasAgreement: "PurchaseOrderApproval",
    PasRequest: "PurchaseRequestApproval",
    PasAward: "PurchaseAwardApproval",
    PasSupplier: "PurchaseSupplierApproval"
}
// a store#PurchaseApprovalPolicy row's fields: the rule's (ApprovalPolicy) and its match facts (PurchaseApprovalRule)
const policyFields = [
    "organizationPartyId",
    "sourceTypeEnumId",
    "fromAmount",
    "thruAmount",
    "currencyUomId",
    "productCategoryId",
    "facilityId",
    "sequenceNum",
    "approverUserId",
    "approverUserGroupId",
    "quorum",
    "selfApprovalAllowed",
    "separateApprover",
    "expiryDays",
    "description"
]
const ruleFields = ["productCategoryId", "facilityId"]
const {blank, textOrNull: text} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const dec = value => toDecimal(value ?? 0)
const now = () => ms(ec.user.nowTimestamp)
const partyName = partyId => lib.partyNames([partyId])[partyId] || partyId || ""
const userName = userId => (userId ? one("moqui.security.UserAccount", {userId})?.userFullName || userId : "")
const quorumOf = step => Math.max(1, Number(step.quorum || 1))
const money = (value, currencyUomId) =>
    value == null ? "" : currencyUomId ? ec.l10n.formatCurrency(lib.money(value, currencyUomId), currencyUomId) : String(value)
const unique = values => [...new Set(values.filter(Boolean))]

function requirePermission(...permissions) {
    if (!permissions.some(permission => access.has(permission)))
        denied("PERMISSION_DENIED", permissions.join(" or ") + " is required")
}
function requireOrganization(organizationPartyId) {
    if (
        !organizationPartyId ||
        !one("mantle.party.PartyRole", {partyId: organizationPartyId, roleTypeId: "OrgInternal"}) ||
        !facilityScope.owns(facilityScope.scope("PURCHASING"), organizationPartyId)
    )
        denied("RECORD_UNAVAILABLE", "Organization " + (organizationPartyId || "") + " is not available")
    return String(organizationPartyId)
}

// ===== approvers =====
// The users who may approve in an organization: active members of a group holding PURCHASE_APPROVE whose party is an agent
// or employee of the organization (its staff, as the engine reads it), not disabled.
function approvers(organizationPartyId) {
    const groupIds = rows("moqui.security.UserGroupPermission", {userPermissionId: "PURCHASE_APPROVE"})
        .filter(row => lib.active(row))
        .map(row => row.userGroupId)
    if (!groupIds.length) return []
    const userIds = unique(
        Array.from(find("moqui.security.UserGroupMember").condition("userGroupId", "in", groupIds).list())
            .filter(row => lib.active(row))
            .map(row => row.userId)
    )
    if (!userIds.length) return []
    const accounts = Array.from(find("moqui.security.UserAccount").condition("userId", "in", userIds).list()).filter(
        row => row.partyId && row.disabled !== "Y"
    )
    if (!accounts.length) return []
    const members = new Set(
        Array.from(
            find("mantle.party.PartyRelationship", {toPartyId: organizationPartyId})
                .condition("relationshipTypeEnumId", "in", ["PrtAgent", "PrtEmployee"])
                .condition(
                    "fromPartyId",
                    "in",
                    accounts.map(row => row.partyId)
                )
                .list()
        )
            .filter(row => lib.active(row))
            .map(row => row.fromPartyId)
    )
    return accounts.filter(row => members.has(row.partyId)).map(row => ({userId: row.userId, partyId: row.partyId}))
}
const groupMember = (userGroupId, userId) =>
    rows("moqui.security.UserGroupMember", {userGroupId, userId}).some(row => lib.active(row))
// The approvers of a step: the organization's, narrowed to the user or the group it names.
function stepApprovers(organizationPartyId, step) {
    return approvers(organizationPartyId).filter(
        user =>
            (!step.approverUserId || user.userId === step.approverUserId) &&
            (!step.approverUserGroupId || groupMember(step.approverUserGroupId, user.userId))
    )
}
function approverText(step) {
    if (step.approverUserId) return userName(step.approverUserId)
    if (step.approverUserGroupId)
        return one("moqui.security.UserGroup", {userGroupId: step.approverUserGroupId})?.description || step.approverUserGroupId
    return "A purchase approver"
}
// A rule's step role: the user it names, else the group, else any purchase approver on the organization's staff.
const roleOf = values => (values.approverUserId ? "AprUser" : values.approverUserGroupId ? "AprGroup" : "AprPermission")
// The users of a party's enabled accounts.
function usersOfParty(partyId) {
    if (!partyId) return []
    return rows("moqui.security.UserAccount", {partyId})
        .filter(row => row.disabled !== "Y")
        .map(row => row.userId)
}

// ===== rules and steps =====
// A rule with an amount band (a lower amount above zero or an upper amount) compares amounts: it names its currency and fits
// only a source in it (no conversion); a rule for any amount fits any currency.
const bounded = row => dec(row.fromAmount).compare(0) > 0 || row.thruAmount != null
const inBand = (row, amount) =>
    amount.compare(dec(row.fromAmount)) >= 0 && (row.thruAmount == null || amount.compare(dec(row.thruAmount)) < 0)
const rank = rule => (rule?.productCategoryId ? 2 : 0) + (rule?.facilityId ? 1 : 0)
// Whether a rule's match facts (its PurchaseApprovalRule) fit a source's facility and categories.
const factsFit = (rule, source) =>
    (!rule?.facilityId || rule.facilityId === source.facilityId) &&
    (!rule?.productCategoryId || (source.categoryIds || []).includes(rule.productCategoryId))
const ruleOf = approvalPolicyId => (approvalPolicyId ? one(RULE, {approvalPolicyId}) : null)
// A rule row with its match facts, as Purchasing's screens and checks read it.
function ruleView(row) {
    const rule = ruleOf(row.approvalPolicyId)
    return Object.assign(lib.map(row), {
        sourceTypeEnumId: row.approvalKindEnumId,
        productCategoryId: rule?.productCategoryId || null,
        facilityId: rule?.facilityId || null
    })
}
// The rule rows of an organization and kind in effect at a time, with their match facts.
const rulesInEffect = (organizationPartyId, kind, at = now()) =>
    rows(POLICY, {organizationPartyId, approvalKindEnumId: kind})
        .filter(row => row.approverRoleEnumId !== "AprFallback" && lib.active(row, at))
        .map(ruleView)
// The no-policy rule's one step (design ApprovalPolicies, R-PUR-14): any purchase approver, self-approval by the buying policy.
const noPolicyStep = {approvalPolicyId: null, sequenceNum: 1, quorum: 1, noPolicy: true}
// The steps of an amount with no record (a preview of an amount): {source} with organizationPartyId, sourceTypeEnumId,
// amount, currencyUomId, facilityId and categoryIds. The rows in effect of the organization and kind that fit it, of the most
// specific rank (facility and category, category, facility, the organization's), by sequence; none in effect is the
// no-policy rule (an award's: no approval); rows in effect none of which fits is a missing policy (no monetary approval
// outside configured policy, design §18). The same choice the engine makes with the hook's facts for a record.
function stepsFor(source, at = now()) {
    let all = rulesInEffect(source.organizationPartyId, source.sourceTypeEnumId, at)
    // an organization with no agreement rule approves an agreement as it approves a purchase order (the kind's ruleKindEnumId)
    if (!all.length && ruleKinds[source.sourceTypeEnumId])
        all = rulesInEffect(source.organizationPartyId, ruleKinds[source.sourceTypeEnumId], at)
    if (!all.length)
        return source.sourceTypeEnumId === "PasAward"
            ? {noPolicy: false, missing: true, steps: []}
            : {noPolicy: true, missing: false, steps: [noPolicyStep]}
    const amount = dec(source.amount)
    const fits = all.filter(
        row =>
            (row.currencyUomId ? row.currencyUomId === source.currencyUomId : !bounded(row)) &&
            factsFit(row, source) &&
            inBand(row, amount)
    )
    if (!fits.length) return {noPolicy: false, missing: true, steps: []}
    const top = Math.max(...fits.map(rank))
    const steps = fits
        .filter(row => rank(row) === top)
        .sort(
            (a, b) =>
                Number(a.sequenceNum || 0) - Number(b.sequenceNum || 0) ||
                String(a.approvalPolicyId).localeCompare(String(b.approvalPolicyId))
        )
    return {noPolicy: false, missing: false, steps}
}

// The amount a source of no limit is approved at: the lowest amount of the highest band among the rules in effect that fit it, so
// it takes the steps the largest amounts take (zero with no band).
function topBand(source, at = now()) {
    let all = rulesInEffect(source.organizationPartyId, source.sourceTypeEnumId, at)
    if (!all.length && ruleKinds[source.sourceTypeEnumId])
        all = rulesInEffect(source.organizationPartyId, ruleKinds[source.sourceTypeEnumId], at)
    return all
        .filter(row => (!row.currencyUomId || row.currencyUomId === source.currencyUomId) && factsFit(row, source))
        .reduce((top, row) => (dec(row.fromAmount).compare(top) > 0 ? dec(row.fromAmount) : top), toDecimal(0))
}
// A source's amount as its approvers read it: its own wording (an agreement of no limit), else the amount.
const amountTextOf = source => source.amountText || money(source.amount, source.currencyUomId)

// ===== a source on the engine =====
// A source's kind, the id of its record (a supplier's SupplierProfile row in effect) and its revision as the request binds it.
const kindOf = source => source.sourceTypeEnumId
const recordIdOf = source =>
    source.sourceTypeEnumId === "PasSupplier" ? source.profile?.supplierProfileId || null : source.sourceId || null
const revisionTextOf = source => String(source.revision ?? "")
// The latest request of a source's record of its kind and organization at the source's revision now, or null.
function approvalOf(source) {
    const recordId = recordIdOf(source)
    if (!recordId) return null
    const latest = Array.from(
        find(APPROVAL, {
            approvalKindEnumId: kindOf(source),
            recordEntityName: recordEntities[kindOf(source)],
            recordId,
            organizationPartyId: source.organizationPartyId
        })
            .orderBy(["-requestedDate", "-approvalId"])
            .limit(1)
            .list()
    )[0]
    return latest && latest.recordRevision === revisionTextOf(source) && factsMatch(latest, source) ? latest : null
}
// Whether a request was asked on the source's facts now: its currency and amount (an award's amount moves with the day's rates
// alone, so only its currency). A request whose facts moved with no new revision is asked again.
function factsMatch(approval, source) {
    if ((approval.currencyUomId || null) !== (source.currencyUomId || null)) return false
    if (source.sourceTypeEnumId === "PasAward") return true
    return dec(approval.amount).compare(dec(source.amount)) === 0
}
// The request of a source waiting or approved at its revision, asked now when there is none (a refused one stays refused
// until the source changes): asked as the record itself, so the self-approval rule reads the source's own authors.
function ensure(source) {
    const current = approvalOf(source)
    if (current && ["ApvPending", "ApvApproved", "ApvRefused"].includes(current.statusId)) return current
    // a request waiting on other facts at the same revision is withdrawn first
    clearNotices(source)
    const asked = engine().request({
        approvalKindEnumId: kindOf(source),
        recordEntityName: recordEntities[kindOf(source)],
        recordId: recordIdOf(source),
        organizationPartyId: source.organizationPartyId,
        amount: source.amount ?? 0,
        currencyUomId: source.currencyUomId || null,
        systemRequest: true
    })
    return one(APPROVAL, {approvalId: asked.approvalId})
}
// The approved, unexpired deciders of each step of an approval ({approvalStepId: [userId]}), and its decisions.
function votesOf(approvalId) {
    const decisions = approvalId ? rows(DECISION, {approvalId}) : []
    const at = now()
    const votes = {}
    for (const row of decisions)
        if (row.decisionEnumId === "AdrApproved" && (row.expireDate == null || ms(row.expireDate) > at))
            (votes[row.approvalStepId] = votes[row.approvalStepId] || []).push(row.decidedByUserId)
    return {votes, decisions}
}
// A source's approval at its revision: each step in force (its rule's approver, group, quorum, self-approval, separation and
// expiry) with the users whose approval counts (not expired), done when they reach its quorum; the current step (the first
// not done); complete when the request is approved; refused when it was refused at the revision; the missing policy and the
// no-policy rule. Read from the engine: the request at the revision, else the route it would take; an amount with no record
// from the rules themselves (stepsFor).
function progress(source) {
    const recordId = recordIdOf(source)
    if (!recordId) {
        const plan = stepsFor(source)
        const steps = plan.steps.map(step =>
            Object.assign({}, step, {userIds: [], done: false, eligibleCount: null, approverNames: ""})
        )
        return {
            noPolicy: plan.noPolicy,
            missing: plan.missing,
            steps,
            current: steps[0] || null,
            complete: false,
            refused: false,
            decisions: [],
            approvalId: null
        }
    }
    const approval = approvalOf(source)
    const summary = approval
        ? engine().summaryOf(approval)
        : engine().previewRoute({
              approvalKindEnumId: kindOf(source),
              recordId,
              organizationPartyId: source.organizationPartyId,
              amount: source.amount ?? 0,
              currencyUomId: source.currencyUomId || null
          })
    const {votes, decisions} = votesOf(approval?.approvalId)
    const steps = Array.from(summary.steps || []).map(step => {
        const rule = step.approvalPolicyId ? one(POLICY, {approvalPolicyId: step.approvalPolicyId}) : null
        const userIds = step.approvalStepId ? unique(votes[step.approvalStepId] || []) : []
        return {
            approvalStepId: step.approvalStepId || null,
            approvalPolicyId: step.approvalPolicyId || null,
            noPolicy: !step.approvalPolicyId,
            sequenceNum: Number(step.sequenceNum || 1),
            quorum: Number(step.quorum || 1),
            approverUserId: rule?.approverUserId || null,
            approverUserGroupId: rule?.approverUserGroupId || null,
            selfApprovalAllowed: rule?.selfApprovalAllowed || null,
            separateApprover: rule?.separateApprover || null,
            expiryDays: rule?.expiryDays ?? null,
            description: rule?.description || null,
            userIds,
            done: !!step.done,
            approverNames: step.approverNames || "",
            eligibleCount: step.done ? null : Array.from(step.approverPartyIds || []).length
        }
    })
    const statusId = approval ? summary.statusId : null
    return {
        noPolicy: steps.length === 1 && steps[0].noPolicy,
        missing: !steps.length,
        steps,
        current: statusId === "ApvApproved" ? null : steps.find(step => !step.done) || null,
        complete: statusId === "ApvApproved",
        refused: statusId === "ApvRefused",
        decisions,
        approvalId: approval?.approvalId || null
    }
}
const stages = state => [...new Set(state.steps.map(step => step.sequenceNum))].sort((a, b) => a - b)
const stepText = (state, step) =>
    state.noPolicy
        ? ec.l10n.localize("one approval")
        : ec.resource.expand(
              quorumOf(step) > 1 ? "step ${number} of ${count}, ${quorum} approvers" : "step ${number} of ${count}",
              "",
              {number: stages(state).indexOf(step.sequenceNum) + 1, count: stages(state).length, quorum: quorumOf(step)}
          )
// Why the user may not decide the current step of a source, or null: the approver the step names, its group, the source's
// author without self-approval (the step's setting, else the buying policy's), a second approval of the same step and,
// where the step separates its approver, a user who decided another step of the revision. The engine checks the rest (its
// staff, the permission, the route) when the decision is made.
function refusalFor(source, state, userId, partyId) {
    const step = state.current
    if (!step) return null
    if (step.approverUserId && step.approverUserId !== userId)
        return ["NOT_ELIGIBLE", "Step " + step.sequenceNum + " is " + userName(step.approverUserId) + "'s to decide"]
    if (step.approverUserGroupId && !groupMember(step.approverUserGroupId, userId))
        return ["NOT_ELIGIBLE", "Step " + step.sequenceNum + " is decided by " + approverText(step)]
    const buying = policyModule.effective(source.organizationPartyId).policy
    const selfAllowed =
        step.selfApprovalAllowed === "Y" || (step.selfApprovalAllowed !== "N" && buying.selfApprovalAllowed === "Y")
    if (!selfAllowed && source.submittedBy(userId, partyId))
        return ["SELF_APPROVAL", "You entered, submitted or revised " + source.label + "; another approver decides it"]
    if (step.userIds.includes(userId)) return ["ALREADY_DECIDED", "You already approved this step of " + source.label]
    if (step.separateApprover === "Y") {
        if (state.steps.some(other => other.sequenceNum !== step.sequenceNum && other.userIds.includes(userId)))
            return [
                "SEPARATION_REQUIRED",
                "You approved an earlier step of " + source.label + "; another approver takes this one"
            ]
    }
    return null
}
// A decision of the step waiting of a source, by the caller, through the engine (after the caller's own checks and
// refusalFor): the request asked first when there is none at the revision, the buying policy row in effect kept beside each
// decision (PurchaseApprovalFact). Answers the engine's {approvalId, approvalDecisionId, statusId, complete}.
function decideSource(source, decision, reason) {
    const approval = ensure(source)
    const decided = engine().decide({
        approvalId: approval.approvalId,
        recordEntityName: recordEntities[kindOf(source)],
        recordId: recordIdOf(source),
        decision,
        reason
    })
    if (!decided.repeated) {
        const policyRow = policyModule.effective(source.organizationPartyId).row
        for (const approvalDecisionId of Array.from(decided.approvalDecisionIds || []))
            call("create#" + FACT, {
                approvalDecisionId,
                organizationPartyId: source.organizationPartyId,
                purchasePolicyId: policyRow?.purchasePolicyId ?? null
            })
    }
    return decided
}

// ===== sources =====
// The categories of products, in effect now.
function categoriesOf(productIds) {
    const ids = unique(productIds)
    if (!ids.length) return []
    return unique(
        Array.from(find("mantle.product.category.ProductCategoryMember").condition("productId", "in", ids).list())
            .filter(row => lib.active(row))
            .map(row => row.productCategoryId)
    )
}
// Who wrote a purchase order's current revision: who entered it, who placed it (the audit log of its status to OrderPlaced),
// and who changed it since (the order's ApprovalContributor rows): under a Change hold of the current revision, released or
// not, those since that hold was placed (a release does not make its reviser an approver; SEC-BAP-110), else every one of
// them (a line or term changed while the order was placed, ApprovedOrders.js requireChange).
function orderAuthors(order) {
    const revision = Number(order.orderRevision ?? 1)
    const placers = rows("moqui.entity.EntityAuditLog", {
        changedEntityName: ORDER,
        changedFieldName: "statusId",
        pkPrimaryValue: order.orderId,
        newValueText: "OrderPlaced"
    }).map(row => row.changedByUserId)
    const holds = rows("mantle.order.OrderHoldReason", {orderId: order.orderId}).filter(
        hold => !blank(hold.appliedRevision) && Number(hold.appliedRevision) === revision
    )
    const since = holds.length ? Math.min(...holds.map(hold => ms(hold.placedDate) ?? 0)) : null
    const revisers = rows("mantle.approval.ApprovalContributor", {recordEntityName: ORDER, recordId: order.orderId})
        .filter(row => since == null || (ms(row.lastDate) ?? 0) >= since)
        .map(row => row.userId)
    return unique(usersOfParty(order.enteredByPartyId).concat(placers, revisers))
}
// A purchase order as a source (po from PurchaseOrders.js purchaseOrder): its total, currency, facility and the categories of
// its lines' products, the revision and the users who wrote it.
function orderSource(po) {
    const order = one(ORDER, {orderId: po.orderId})
    const categoryIds = categoriesOf(rows(ITEM, {orderId: po.orderId}).map(item => item.productId))
    return {
        sourceEntityName: ORDER,
        sourceId: po.orderId,
        sourceTypeEnumId: "PasOrder",
        organizationPartyId: po.organizationPartyId,
        supplierPartyId: po.supplierPartyId,
        amount: order.grandTotal ?? 0,
        currencyUomId: order.currencyUomId || null,
        facilityId: po.part.facilityId || null,
        categoryIds,
        revision: Number(order.orderRevision ?? 1),
        statusId: order.statusId,
        label: "purchase order " + po.orderId,
        sourceText: "purchase order " + po.orderId,
        authors: () => orderAuthors(order),
        submittedBy: (userId, partyId) =>
            (!!partyId && order.enteredByPartyId === partyId) || orderAuthors(order).includes(userId)
    }
}
// What an organization buys from a supplier on: the profile fields an approval covers.
const supplierTerms = ["settlementTermId", "isSelfBilling", "currencyUomId", "incotermEnumId"]
// Who wrote a supplier's profile since its last approval: who started each profile row after it, up to the row given. A row that
// only records a decision or a suspension (another status, the terms as they were) is no writing: who refused a supplier or
// suspended it may approve it once it is submitted again.
function supplierAuthors(profileRows, current) {
    if (!current) return []
    let authors = []
    let previous = null
    for (const row of profileRows.slice().sort((a, b) => (ms(a.fromDate) ?? 0) - (ms(b.fromDate) ?? 0))) {
        const changedStatus = !!previous && (row.approvalStatusId || null) !== (previous.approvalStatusId || null)
        const sameTerms = !!previous && supplierTerms.every(field => (row[field] ?? null) === (previous[field] ?? null))
        const decision = changedStatus && sameTerms && ["SupaApproved", "SupaRejected", "SupaSuspended"].includes(row.approvalStatusId)
        if (decision && row.approvalStatusId === "SupaApproved") authors = []
        else if (!decision) authors.push(row.createdByUserId)
        if (row.supplierProfileId === current.supplierProfileId) break
        previous = row
    }
    return unique(authors)
}
// A supplier as a source of an organization: its record is its profile row in effect, its revision the count of its profile
// rows (each change starts one), and its authors those of the profile since its last approval (supplierAuthors; of the profile
// row given, the hook's).
function supplierSource(organizationPartyId, supplierPartyId, profileRow = null) {
    const profileRows = rows(PROFILE, {organizationPartyId, supplierPartyId})
    const current = profileRow || lib.rowInEffect(profileRows)
    return {
        sourceEntityName: PARTY,
        sourceId: String(supplierPartyId),
        sourceTypeEnumId: "PasSupplier",
        organizationPartyId,
        supplierPartyId: String(supplierPartyId),
        amount: 0,
        currencyUomId: null,
        facilityId: null,
        categoryIds: [],
        revision: profileRows.length,
        profile: current,
        statusId: current?.approvalStatusId || null,
        label: "supplier " + partyName(supplierPartyId),
        sourceText: "supplier " + partyName(supplierPartyId),
        authors: () => supplierAuthors(profileRows, current),
        submittedBy: userId => supplierAuthors(profileRows, current).includes(userId)
    }
}
// A source rebuilt from the record of its kind (the hook's: it runs with no caller scope), or null.
function sourceOfRecord(kind, recordId) {
    if (blank(recordId)) return null
    switch (kind) {
        case "PasOrder": {
            const part = rows("mantle.order.OrderPart", {orderId: recordId}).find(row => orders().isPurchasePart(row))
            return part
                ? orderSource({
                      orderId: String(recordId),
                      part,
                      organizationPartyId: part.customerPartyId,
                      supplierPartyId: part.vendorPartyId
                  })
                : null
        }
        case "PasAgreement": {
            const pa = agreements().agreementRow(recordId)
            return pa ? agreements().agreementSource(pa) : null
        }
        case "PasRequest": {
            const request = one(REQUEST, {requestId: recordId})
            return request
                ? requests().requestSource({
                      request,
                      requestId: String(recordId),
                      organizationPartyId: request.organizationPartyId
                  })
                : null
        }
        case "PasAward":
            return awards().pendingAwardSource(recordId)
        case "PasSupplier": {
            const profile = one(PROFILE, {supplierProfileId: recordId})
            return profile ? supplierSource(profile.organizationPartyId, profile.supplierPartyId, profile) : null
        }
    }
    return null
}

// ===== notifications =====
// The message of a source's approval waiting: the source, its revision, the organization, supplier and amount (the engine adds
// the request, its steps and stepText). A source of its own wording (P10's request, P12's award) adds its fields.
function messageOf(source) {
    const message = {
        sourceEntityName: source.sourceEntityName,
        sourceId: source.sourceId,
        sourceText: source.sourceText || source.label,
        sourceRevision: source.revision,
        organizationPartyId: source.organizationPartyId,
        organizationName: partyName(source.organizationPartyId),
        supplierPartyId: source.supplierPartyId,
        supplierName: partyName(source.supplierPartyId),
        amountText: amountTextOf(source),
        currencyUomId: source.currencyUomId
    }
    if (source.sourceEntityName === ORDER) message.orderId = source.sourceId
    if (source.message) Object.assign(message, source.message)
    if (source.sourceEntityName === AGREEMENT) message.agreementId = source.sourceId
    return message
}
// The unread approval notices of a source (its kind's topic, its record).
function unreadCount(source) {
    const messageIds = rows("moqui.security.user.NotificationMessage", {
        topic: topics[kindOf(source)],
        recordEntityName: recordEntities[kindOf(source)],
        recordId: recordIdOf(source)
    }).map(row => row.notificationMessageId)
    if (!messageIds.length) return 0
    return find("moqui.security.user.NotificationMessageUser")
        .condition("notificationMessageId", "in", messageIds)
        .condition("viewedDate", "is-null", null)
        .count()
}
// A source sent for approval: asked at its revision when it has no request there (the engine sends the step waiting to who may
// decide it), else its step waiting sent again to whoever does not have it unread. Nothing for a missing policy, a decided
// revision or a source with no record. A failure is logged and the change stays. Answers how many approvers have it.
function notify(source) {
    try {
        if (!recordIdOf(source)) return {notifiedCount: 0}
        const current = approvalOf(source)
        if (current && ["ApvApproved", "ApvRefused"].includes(current.statusId)) return {notifiedCount: 0}
        if (current?.statusId === "ApvPending") engine().notify(current)
        else {
            if (progress(source).missing) return {notifiedCount: 0}
            ensure(source)
        }
        return {notifiedCount: unreadCount(source)}
    } catch (error) {
        ec.logger.error("Approval notice of " + source.label + " was not sent: " + error.message)
        return {notifiedCount: 0}
    }
}
// A source no longer waiting (cancelled, suspended): its request waiting withdrawn, so it leaves every approver's list. A
// decided request is the engine's, its notices read already.
function clearNotices(source) {
    const recordId = recordIdOf(source)
    if (!recordId) return 0
    return engine().recordChanged(kindOf(source), recordId, {recordEntityName: recordEntities[kindOf(source)], always: true})
}
// A purchase order approved by approve#Order itself, as the buying policy allows with its approval gate off: the request that waits
// has nothing left to decide, so it closes and its notices are read. One decided through its steps is closed already.
function orderApproved(orderId) {
    if (one(ORDER, {orderId})?.statusId !== "OrderApproved") return 0
    if (!rows("mantle.order.OrderPart", {orderId}).some(part => orders().isPurchasePart(part))) return 0
    return engine().recordChanged("PasOrder", String(orderId), {
        recordEntityName: ORDER,
        always: true,
        reason: "The order was approved without it"
    })
}
// A source's earlier revisions decided no longer (a key field changed): their requests waiting superseded and an approval
// voided, with the reason. Answers how many it closed.
function supersede(source, reason) {
    const recordId = recordIdOf(source)
    if (!recordId) return 0
    return engine().recordChanged(kindOf(source), recordId, {
        recordEntityName: recordEntities[kindOf(source)],
        voidApproved: true,
        reason
    })
}

// ===== history =====
// Every decision of a record of a kind (an order's, an agreement's, a request's), newest first, with the revision it decided,
// the step of its rule and whether a later revision superseded or voided its request.
function historyRows(kind, recordId) {
    const approvals = rows(APPROVAL, {
        approvalKindEnumId: kind,
        recordEntityName: recordEntities[kind],
        recordId: String(recordId)
    })
    const byId = Object.fromEntries(approvals.map(row => [row.approvalId, row]))
    if (!approvals.length) return []
    return Array.from(find(DECISION).condition("approvalId", "in", Object.keys(byId)).list())
        .sort((a, b) => ms(b.decisionDate) - ms(a.decisionDate))
        .map(row => {
            const approval = byId[row.approvalId]
            const closed = ["ApvSuperseded", "ApvVoided"].includes(approval.statusId)
            return {
                approvalDecisionId: row.approvalDecisionId,
                decisionEnumId: row.decisionEnumId,
                decisionText: engine().decisionTexts[row.decisionEnumId] || row.decisionEnumId,
                revision: approval.recordRevision,
                decidedByUserId: row.decidedByUserId,
                byText: userName(row.decidedByUserId),
                decisionDate: row.decisionDate,
                dateText: lib.dateText(row.decisionDate),
                reason: row.reason || "",
                stepText: row.approvalPolicyId ? "Step " + row.sequenceNum : "",
                approvalPolicyId: row.approvalPolicyId || null,
                supersededDate: closed ? approval.closedDate : null,
                supersededText: closed ? "Superseded " + lib.dateText(approval.closedDate) : ""
            }
        })
}
// The records of a kind among recordIds whose latest request was refused at their revision now (revisionOf: recordId to the
// revision), for a page of records in one query: a Set of recordIds.
function refusedAtRevision(kind, recordIds, revisionOf) {
    const ids = unique(Array.from(recordIds || []).map(String))
    const refused = new Set()
    if (!ids.length) return refused
    const latest = {}
    for (const row of Array.from(
        find(APPROVAL, {approvalKindEnumId: kind, recordEntityName: recordEntities[kind]}).condition("recordId", "in", ids).list()
    )) {
        const before = latest[row.recordId]
        if (!before || ms(row.requestedDate) > ms(before.requestedDate)) latest[row.recordId] = row
    }
    const refusedRows = Object.values(latest).filter(row => row.statusId === "ApvRefused")
    if (!refusedRows.length) return refused
    const revisions = revisionOf(refusedRows.map(row => row.recordId))
    for (const row of refusedRows) if (row.recordRevision === String(revisions[row.recordId] ?? "")) refused.add(row.recordId)
    return refused
}

// ===== a key-field change after a decision =====
// handle#PurchaseApprovalRevision, the SECA on increment#OrderRevision: a commercial change of a purchase order (not a
// status, file or note) supersedes its request waiting at the earlier revision and voids an approval of it, and a placed
// order goes back to its first step's approvers at the new revision. An order never asked for returns at once, and so does
// an order with no purchase part (a sales order: every order's revision passes here). No permission check: it runs as any
// user.
function revisionChanged(p) {
    if (["status", "content", "note"].includes(p.revisionKind) || blank(p.orderId)) return {supersededCount: 0}
    const part = rows("mantle.order.OrderPart", {orderId: p.orderId}).find(row => orders().isPurchasePart(row))
    if (!part) return {supersededCount: 0}
    if (!find(APPROVAL, {approvalKindEnumId: "PasOrder", recordEntityName: ORDER, recordId: p.orderId}).count())
        return {supersededCount: 0}
    const order = one(ORDER, {orderId: p.orderId})
    const revision = Number(order?.orderRevision ?? 1)
    const supersededCount = engine().recordChanged("PasOrder", String(p.orderId), {
        recordEntityName: ORDER,
        voidApproved: true,
        reason: "Revision " + revision
    })
    // a placed order's approvers are sent the new revision: its earlier decisions no longer count, and an earlier notice would
    // be refused as stale. Not while a refusal rejects the order (PurchaseOrders.js rejecting): that cancels the lines, which counts
    // a revision while the order is placed still, and nobody is asked about that one
    if (order.statusId === "OrderPlaced" && !ec.context.sharedMap["PurchaseRejection:" + p.orderId])
        notify(
            orderSource({
                orderId: String(p.orderId),
                part,
                organizationPartyId: part.customerPartyId,
                supplierPartyId: part.vendorPartyId
            })
        )
    return {supersededCount}
}

// ===== budget =====
// The budget lines of a purchase order: each line with an amount, not converted from a request (P10 converts those), on its
// account: the line's override, else the account a bill of it posts to (get#InvoiceItemGlAccount, incoming).
function budgetLines(po) {
    const requested = new Set(rows("mantle.request.RequestItemOrder", {orderId: po.orderId}).map(row => row.orderItemSeqId))
    const lines = []
    for (const item of rows(ITEM, {orderId: po.orderId})) {
        const amount = dec(item.quantity).multiply(dec(item.unitAmount))
        if (amount.compare(0) <= 0 || requested.has(item.orderItemSeqId)) continue
        let glAccountId = item.overrideGlAccountId || null
        if (!glAccountId && item.itemTypeEnumId)
            glAccountId =
                call("mantle.ledger.InvoiceAutoPostServices.get#InvoiceItemGlAccount", {
                    organizationPartyId: po.organizationPartyId,
                    otherPartyId: po.supplierPartyId,
                    itemTypeEnumId: item.itemTypeEnumId,
                    productId: item.productId || null,
                    direction: "I"
                }).glAccountId || null
        if (glAccountId) lines.push({orderItemSeqId: item.orderItemSeqId, glAccountId, amount})
    }
    return lines
}
// The budget decision of a purchase order's lines at the PO stage, by account (check#Budget, nothing written): the rows,
// and OK, WARN or STOP; NONE when no line is under an approved budget.
function budgetCheck(po, lines = budgetLines(po)) {
    if (!lines.length) return {result: "NONE", budgetRows: [], lines}
    const byAccount = {}
    for (const line of lines) byAccount[line.glAccountId] = dec(byAccount[line.glAccountId]).add(line.amount)
    const checked = call("mantle.other.BudgetServices.check#Budget", {
        organizationPartyId: po.organizationPartyId,
        stageEnumId: "BcsOrder",
        lines: Object.entries(byAccount).map(([glAccountId, amount]) => ({glAccountId, amount}))
    })
    const budgetRows = Array.from(checked.checkList || []).map(row => ({
        glAccountId: row.glAccountId,
        budgetId: row.budgetId || null,
        decisionEnumId: row.decisionEnumId,
        decisionText: one("moqui.basic.Enumeration", {enumId: row.decisionEnumId})?.description || row.decisionEnumId,
        requestedText: money(row.requestedAmount, row.currencyUomId),
        availableText: row.availableAmount == null ? "" : money(row.availableAmount, row.currencyUomId),
        message: row.message || "",
        canOverride: !!row.canOverride
    }))
    const controlled = budgetRows.filter(row => row.budgetId)
    const result = !controlled.length ? "NONE" : checked.blocked ? "STOP" : checked.warned ? "WARN" : "OK"
    return {result, budgetRows, lines, controlledAccounts: new Set(controlled.map(row => row.glAccountId))}
}
// At the approval of a purchase order with no request: each line under an approved budget reserved at the PO stage, keyed by
// the order's revision (reserve#Commitment refuses a Stop, BUDGET_EXCEEDED, unless a BUDGET_OVERRIDE holder gives a reason,
// and warns on a Warn).
function reserveBudget(po, revision, overrideReason) {
    const checked = budgetCheck(po)
    if (checked.result === "NONE") return {reservedCount: 0, budgetResult: "NONE"}
    let reservedCount = 0
    for (const line of checked.lines.filter(row => checked.controlledAccounts.has(row.glAccountId))) {
        call("mantle.other.BudgetServices.reserve#Commitment", {
            organizationPartyId: po.organizationPartyId,
            stageEnumId: "BcsOrder",
            sourceEntityName: ORDER,
            sourceId: po.orderId,
            sourceItemId: line.orderItemSeqId,
            sourceRevision: String(revision),
            glAccountId: line.glAccountId,
            amount: line.amount,
            currencyUomId: one(ORDER, {orderId: po.orderId}).currencyUomId,
            overrideReason: text(overrideReason)
        })
        reservedCount++
    }
    return {reservedCount, budgetResult: checked.result}
}

// ===== store#PurchaseApprovalPolicy =====
const given = (p, field) => Object.keys(p).includes(field) && p[field] !== undefined
function amountOf(value, label) {
    if (blank(value)) return null
    let number
    try {
        number = toDecimal(value)
    } catch (_) {
        number = null
    }
    if (number == null || number.compare(0) < 0) denied("POLICY_INVALID", "Enter a " + label + " of zero or more")
    return number
}
function wholeOf(value, label, minimum) {
    if (blank(value)) return null
    const number = Number(value)
    if (!Number.isInteger(number) || number < minimum)
        denied("POLICY_INVALID", "Enter a " + label + " of " + minimum + " or more")
    return number
}
function validate(values) {
    if (!kinds.includes(values.sourceTypeEnumId)) denied("POLICY_INVALID", "Choose what the policy approves")
    values.fromAmount = amountOf(values.fromAmount, "from amount")
    values.thruAmount = amountOf(values.thruAmount, "through amount")
    if (values.thruAmount != null && values.thruAmount.compare(dec(values.fromAmount)) <= 0)
        denied("POLICY_INVALID", "A band's upper amount is above its lower amount")
    if (values.currencyUomId && one("moqui.basic.Uom", {uomId: values.currencyUomId})?.uomTypeEnumId !== "UT_CURRENCY_MEASURE")
        denied("POLICY_INVALID", "Choose a currency")
    // an amount band is compared in its own currency, never across currencies
    if (!values.currencyUomId && bounded(values))
        denied("POLICY_INVALID", "A step with an amount band names its currency; amounts in another currency are not compared")
    if (
        values.productCategoryId &&
        !one("mantle.product.category.ProductCategory", {productCategoryId: values.productCategoryId})
    )
        denied("POLICY_INVALID", "Choose a product category")
    if (
        values.facilityId &&
        one("mantle.facility.Facility", {facilityId: values.facilityId})?.ownerPartyId !== values.organizationPartyId
    )
        denied("POLICY_INVALID", "Choose a facility of " + partyName(values.organizationPartyId))
    values.sequenceNum = wholeOf(values.sequenceNum, "step", 1) ?? 1
    values.quorum = wholeOf(values.quorum, "number of approvers", 1) ?? 1
    values.expiryDays = wholeOf(values.expiryDays, "number of days", 1)
    if (values.approverUserId && !one("moqui.security.UserAccount", {userId: values.approverUserId}))
        denied("POLICY_INVALID", "Choose an approver")
    if (values.approverUserGroupId && !one("moqui.security.UserGroup", {userGroupId: values.approverUserGroupId}))
        denied("POLICY_INVALID", "Choose an approver group")
    for (const field of ["selfApprovalAllowed", "separateApprover"])
        if (values[field] != null && !["Y", "N"].includes(values[field])) denied("POLICY_INVALID", "Choose yes or no")
}
const sameScope = (a, b) =>
    ["organizationPartyId", "sourceTypeEnumId", "currencyUomId", "productCategoryId", "facilityId"].every(
        field => (a[field] || null) === (b[field] || null)
    )
const sameAmount = (a, b) => (a == null && b == null) || (a != null && b != null && dec(a).compare(dec(b)) === 0)
const overlaps = (a, b) =>
    (b.thruAmount == null || dec(a.fromAmount).compare(dec(b.thruAmount)) < 0) &&
    (a.thruAmount == null || dec(b.fromAmount).compare(dec(a.thruAmount)) < 0)
// The ApprovalPolicy fields of a store#PurchaseApprovalPolicy row.
const policyValues = values => ({
    organizationPartyId: values.organizationPartyId,
    approvalKindEnumId: values.sourceTypeEnumId,
    fromAmount: values.fromAmount,
    thruAmount: values.thruAmount,
    currencyUomId: values.currencyUomId,
    sequenceNum: values.sequenceNum,
    approverRoleEnumId: roleOf(values),
    approverUserId: values.approverUserId,
    approverUserGroupId: values.approverUserGroupId,
    quorum: values.quorum,
    selfApprovalAllowed: values.selfApprovalAllowed,
    separateApprover: values.separateApprover,
    expiryDays: values.expiryDays,
    description: values.description
})
// store#PurchaseApprovalPolicy: a new step rule from its date (an ApprovalPolicy row of the kind and its PurchaseApprovalRule);
// given a rule (approvalPolicyId), the next version of it (the rule ends where the next starts), or with endPolicy Y the rule
// ended. Refuses a band that overlaps another band of the same scope without being the same band, two rules for one step of a
// band (POLICY_AMBIGUOUS), and a step fewer eligible approvers than its quorum hold PURCHASE_APPROVE for
// (NO_ELIGIBLE_APPROVER). The waiting requests of the kind are routed again by the rules in effect.
function storePolicy(p) {
    requirePermission("PURCHASE_POLICY_EDIT")
    const reason = text(p.changeReason)
    if (!reason) denied("REASON_REQUIRED", "Give the reason for the change")
    let replaced = null
    if (!blank(p.approvalPolicyId)) {
        const row = one(POLICY, {approvalPolicyId: p.approvalPolicyId})
        if (!row || !kinds.includes(row.approvalKindEnumId))
            denied("POLICY_UNAVAILABLE", "Approval policy " + p.approvalPolicyId + " is not available")
        replaced = ruleView(row)
        requireOrganization(replaced.organizationPartyId)
        if (replaced.thruDate && ms(replaced.thruDate) <= now()) denied("POLICY_ENDED", "The approval policy has ended")
    }
    const auditReason = fields => ec.context.putAll(Object.fromEntries(fields.map(name => [name + "_changeReason", reason])))
    if (replaced && p.endPolicy === "Y") {
        const thru = blank(p.thruDate) ? now() : ms(p.thruDate)
        if (!Number.isFinite(thru) || thru <= ms(replaced.fromDate)) denied("POLICY_INVALID", "A policy ends after it starts")
        auditReason(["thruDate"])
        call("update#" + POLICY, {approvalPolicyId: replaced.approvalPolicyId, thruDate: thru})
        rerouteSafely(replaced.organizationPartyId, replaced.approvalKindEnumId)
        return {approvalPolicyId: replaced.approvalPolicyId, ended: true}
    }
    const values = {}
    for (const field of policyFields) values[field] = replaced ? (replaced[field] ?? null) : null
    for (const field of policyFields) if (given(p, field)) values[field] = text(p[field])
    if (replaced) values.organizationPartyId = replaced.organizationPartyId
    values.organizationPartyId = requireOrganization(values.organizationPartyId)
    validate(values)
    const fromMillis = blank(p.fromDate) ? now() : ms(p.fromDate)
    if (!Number.isFinite(fromMillis) || fromMillis < now() - 60000)
        denied("POLICY_INVALID", "A policy starts now or later; the earlier ones stay with their history")
    const thruMillis = blank(p.thruDate) ? null : ms(p.thruDate)
    if (thruMillis != null && thruMillis <= fromMillis) denied("POLICY_INVALID", "A policy ends after it starts")
    if (replaced && ms(replaced.fromDate) >= fromMillis)
        denied("POLICY_INVALID", "The new version starts after the one it replaces")
    // the rules of the scope in effect from the start, but the one replaced
    const others = rows(POLICY, {organizationPartyId: values.organizationPartyId, approvalKindEnumId: values.sourceTypeEnumId})
        .filter(row => row.approvalPolicyId !== replaced?.approvalPolicyId && row.approverRoleEnumId !== "AprFallback")
        .filter(
            row =>
                (row.thruDate == null || ms(row.thruDate) > fromMillis) && (thruMillis == null || ms(row.fromDate) < thruMillis)
        )
        .map(ruleView)
        .filter(row => sameScope(row, values))
    for (const other of others) {
        const sameBand =
            sameAmount(other.fromAmount ?? 0, values.fromAmount ?? 0) && sameAmount(other.thruAmount, values.thruAmount)
        if (!sameBand && overlaps(other, values))
            denied(
                "POLICY_AMBIGUOUS",
                "The band overlaps approval policy " + other.approvalPolicyId + "'s; bands of one scope meet or are the same"
            )
        if (sameBand && Number(other.sequenceNum || 1) === values.sequenceNum)
            denied(
                "POLICY_AMBIGUOUS",
                "Approval policy " + other.approvalPolicyId + " is already step " + values.sequenceNum + " of the band"
            )
    }
    const eligible = stepApprovers(values.organizationPartyId, values)
    if (eligible.length < values.quorum)
        denied(
            "NO_ELIGIBLE_APPROVER",
            "The step needs " +
                values.quorum +
                " approvers and " +
                eligible.length +
                " of " +
                partyName(values.organizationPartyId) +
                " may approve (" +
                approverText(values) +
                ", holding PURCHASE_APPROVE)"
        )
    auditReason(Object.keys(policyValues(values)).concat(ruleFields, ["fromDate", "thruDate"]))
    if (replaced) call("update#" + POLICY, {approvalPolicyId: replaced.approvalPolicyId, thruDate: fromMillis})
    const created = call(
        "create#" + POLICY,
        Object.assign(policyValues(values), {
            fromDate: fromMillis,
            thruDate: thruMillis,
            changeReason: reason,
            createdByUserId: ec.user.userId
        })
    )
    if (values.productCategoryId || values.facilityId)
        call("create#" + RULE, {
            approvalPolicyId: created.approvalPolicyId,
            productCategoryId: values.productCategoryId,
            facilityId: values.facilityId
        })
    rerouteSafely(values.organizationPartyId, values.sourceTypeEnumId)
    return {approvalPolicyId: created.approvalPolicyId, ended: false}
}
// The waiting requests of an organization's kind routed again after a rule changed (a step no longer covered is asked for, the
// notices follow); a failure is logged and the change stays.
function rerouteSafely(organizationPartyId, kind) {
    try {
        engine().reroute(organizationPartyId, kind)
        // an order rule routes the agreements of an organization that has no agreement rule
        for (const [dependent, ruleKind] of Object.entries(ruleKinds))
            if (ruleKind === kind) engine().reroute(organizationPartyId, dependent)
    } catch (error) {
        ec.logger.error("Purchase approvals of " + organizationPartyId + " were not routed again: " + error.message)
    }
}

// ===== preview#PurchaseApproval =====
function stepRows(source, state) {
    return state.steps.map(step => {
        const eligible = step.eligibleCount == null ? stepApprovers(source.organizationPartyId, step) : null
        return {
            approvalPolicyId: step.approvalPolicyId || null,
            sequenceNum: step.sequenceNum,
            approverText: step.noPolicy ? "A purchase approver" : approverText(step),
            quorum: quorumOf(step),
            approvedCount: step.userIds.length,
            approvedByText: step.userIds.map(userName).join(", "),
            eligibleText: eligible ? eligible.map(user => userName(user.userId)).join(", ") : step.approverNames,
            eligibleCount: eligible ? eligible.length : step.eligibleCount,
            separateApprover: step.separateApprover === "Y",
            selfApprovalText:
                step.selfApprovalAllowed === "Y"
                    ? "Allowed"
                    : step.selfApprovalAllowed === "N"
                      ? "Not allowed"
                      : "As the buying policy",
            expiryText: step.expiryDays ? step.expiryDays + " days" : "",
            state: step.done ? "Done" : step === state.current ? "Waiting" : "Next",
            stepText: stepText(state, step)
        }
    })
}
// The approval of a source explained: the steps its amount selects with who may decide each and what is decided at its
// revision, the missing policy, and for a purchase order the budget's decision of its lines (to a user who reads budgets:
// a purchase approver or a finance reader; else withheld).
function preview(p) {
    requirePermission("PURCHASE_APPROVE", "PURCHASE_POLICY_EDIT", "PURCHASE_ORDER_EDIT")
    let source,
        po = null
    if (!blank(p.orderId)) {
        po = orders().purchaseOrder(p.orderId)
        source = orderSource(po)
    } else if (!blank(p.agreementId)) {
        source = agreements().agreementSource(agreements().purchaseAgreement(p.agreementId))
    } else if (!blank(p.supplierPartyId)) {
        const organizationPartyId = requireOrganization(text(p.organizationPartyId))
        orders().supplierOf(organizationPartyId, text(p.supplierPartyId))
        source = supplierSource(organizationPartyId, text(p.supplierPartyId))
    } else {
        const organizationPartyId = requireOrganization(text(p.organizationPartyId))
        const sourceTypeEnumId = text(p.sourceTypeEnumId) || "PasOrder"
        source = {
            sourceEntityName: null,
            sourceId: null,
            sourceTypeEnumId,
            organizationPartyId,
            amount: amountOf(p.amount, "amount") ?? 0,
            currencyUomId: text(p.currencyUomId),
            facilityId: text(p.facilityId),
            categoryIds: blank(p.productCategoryId) ? [] : [String(p.productCategoryId)],
            revision: null,
            label: "the amount",
            submittedBy: () => false
        }
    }
    const state = progress(source)
    let budget = {result: "NONE", budgetRows: []}
    const budgetReader = access.has("PURCHASE_APPROVE") || access.has("ACCOUNTING_VIEW") || access.has("BUDGET_EDIT")
    if (po && budgetReader) budget = budgetCheck(po)
    else if (po) budget = {result: "WITHHELD", budgetRows: []}
    const userId = ec.user.userId,
        partyId = ec.user.userAccount?.partyId || null
    const refusal = source.sourceId && state.current ? refusalFor(source, state, userId, partyId) : null
    return {
        preview: {
            sourceEntityName: source.sourceEntityName,
            sourceId: source.sourceId,
            sourceRevision: source.revision,
            organizationPartyId: source.organizationPartyId,
            organizationName: partyName(source.organizationPartyId),
            amountText: amountTextOf(source),
            currencyUomId: source.currencyUomId,
            noPolicy: state.noPolicy,
            missing: state.missing,
            missingMessage: state.missing
                ? "No approval policy of " +
                  partyName(source.organizationPartyId) +
                  " covers " +
                  amountTextOf(source)
                : "",
            complete: state.complete,
            refused: state.refused,
            currentStepText: state.current ? stepText(state, state.current) : "",
            canDecide: !!state.current && !state.refused && access.has("PURCHASE_APPROVE") && !refusal,
            refusalText: refusal ? refusal[1] : "",
            stepRows: stepRows(source, state),
            budgetResult: budget.result,
            budgetRows: budget.budgetRows
        }
    }
}

// ===== suppliers =====
function supplierOf(p, permission) {
    requirePermission(permission)
    const organizationPartyId = requireOrganization(text(p.organizationPartyId))
    const supplierPartyId = text(p.supplierPartyId)
    orders().supplierOf(organizationPartyId, supplierPartyId)
    return {organizationPartyId, supplierPartyId}
}
const blockInEffect = (profile, at = now()) =>
    !!profile?.purchaseBlockFromDate &&
    ms(profile.purchaseBlockFromDate) <= at &&
    (profile.purchaseBlockThruDate == null || ms(profile.purchaseBlockThruDate) > at)
// submit#SupplierApproval: a supplier not approved (none, Pending, Rejected, or Suspended once its block has ended) put
// Pending and sent to its approvers.
function submitSupplier(p) {
    const {organizationPartyId, supplierPartyId} = supplierOf(p, "SUPPLIER_PROFILE_EDIT")
    let source = supplierSource(organizationPartyId, supplierPartyId)
    if (source.statusId === "SupaApproved") denied("ALREADY_APPROVED", partyName(supplierPartyId) + " is approved")
    if (source.statusId === "SupaSuspended" && blockInEffect(source.profile))
        denied("SUPPLIER_BLOCKED", partyName(supplierPartyId) + " is suspended until its block ends")
    call("mantle.party.SupplierServices.store#SupplierProfile", {
        organizationPartyId,
        supplierPartyId,
        approvalStatusId: "SupaPending",
        changeReason: text(p.reason) || "Submitted for approval"
    })
    source = supplierSource(organizationPartyId, supplierPartyId)
    const notified = notify(source)
    return {approvalStatusId: source.statusId, sourceRevision: source.revision, notifiedCount: notified.notifiedCount}
}
// The PurchaseSupplierApproval notice of a new supplier that starts Pending (create#Supplier; F49): as submit, without the
// status change.
function notifyNewSupplier(organizationPartyId, supplierPartyId) {
    return notify(supplierSource(organizationPartyId, supplierPartyId))
}
// decide#SupplierApproval: a Pending supplier's step decided at its revision, which the approver names; the last step's
// approval sets it Approved, a refusal (with its reason) Rejected.
function decideSupplier(p) {
    const {organizationPartyId, supplierPartyId} = supplierOf(p, "PURCHASE_APPROVE")
    const decision = String(p.decision || "approve")
    if (!["approve", "refuse"].includes(decision)) denied("DECISION_INVALID", "Approve or refuse")
    const reason = text(p.reason)
    if (decision === "refuse" && !reason) denied("REASON_REQUIRED", "Give the reason for refusing")
    find(PARTY, {partyId: supplierPartyId}).forNoKeyUpdate(true).one()
    const source = supplierSource(organizationPartyId, supplierPartyId)
    if (source.statusId !== "SupaPending")
        denied("NOT_PENDING", partyName(supplierPartyId) + " is not waiting for approval; submit it first")
    if (blank(p.sourceRevision))
        denied(
            "REVISION_REQUIRED",
            "Reload the profile of " + partyName(supplierPartyId) + " and try again (revision " + source.revision + ")"
        )
    if (Number(p.sourceRevision) !== source.revision)
        denied(
            "STALE_REVISION",
            partyName(supplierPartyId) + "'s profile is at revision " + source.revision + "; review it again"
        )
    const state = progress(source)
    if (state.missing) denied("POLICY_MISSING", "No approval policy of " + partyName(organizationPartyId) + " covers suppliers")
    const partyId = ec.user.userAccount?.partyId || null
    const refusal = refusalFor(source, state, ec.user.userId, partyId)
    if (refusal) denied(refusal[0], refusal[1])
    const decided = decideSource(source, decision, reason)
    let approvalStatusId = "SupaPending"
    if (decision === "refuse") approvalStatusId = "SupaRejected"
    else if (decided.complete) approvalStatusId = "SupaApproved"
    // a status change starts a profile row, a new revision: the decision stays on the revision it decided
    if (approvalStatusId !== "SupaPending")
        ec.resource.script("component://mr-mantle/service/mantle/party/SupplierProfile.js").storeDecision({
            organizationPartyId,
            supplierPartyId,
            approvalStatusId,
            changeReason: reason || (decision === "approve" ? "Approved" : "Refused")
        })
    return {approvalDecisionId: decided.approvalDecisionId, approvalStatusId}
}
// suspend#Supplier: Suspended, with a dated purchase block and its reason (check#SupplierUsable stops it); once the block
// ends the supplier is submitted and approved again.
function suspendSupplier(p) {
    const {organizationPartyId, supplierPartyId} = supplierOf(p, "SUPPLIER_PROFILE_EDIT")
    const reason = text(p.reason)
    if (!reason) denied("REASON_REQUIRED", "Give the reason for the suspension")
    const fromDate = blank(p.fromDate) ? ec.user.nowTimestamp : p.fromDate
    // the request waiting withdrawn first: the suspension starts a profile row, a new record
    clearNotices(supplierSource(organizationPartyId, supplierPartyId))
    call("mantle.party.SupplierServices.store#SupplierProfile", {
        organizationPartyId,
        supplierPartyId,
        approvalStatusId: "SupaSuspended",
        purchaseBlockFromDate: fromDate,
        purchaseBlockThruDate: blank(p.thruDate) ? null : p.thruDate,
        purchaseBlockReason: reason,
        changeReason: reason
    })
    return {approvalStatusId: "SupaSuspended"}
}

// ===== the topics' handlers (F23) =====
// approve#PurchaseSource and refuse#PurchaseSource: the framework calls them as the user deciding a purchase approval notice;
// each decides the source at the revision in the message, so a superseded one is refused naming the current revision.
function decideSourceOfNotice(p, decision) {
    requirePermission("PURCHASE_APPROVE")
    const message = p.message || {}
    if (p.recordEntityName === ORDER)
        return call("mantle.order.PurchaseServices.decide#PurchaseApproval", {
            orderId: p.recordId,
            orderRevision: message.sourceRevision ?? null,
            decision,
            reason: text(p.reason)
        })
    if (p.recordEntityName === AGREEMENT)
        return call("mantle.order.PurchaseServices.decide#PurchaseApproval", {
            agreementId: p.recordId,
            agreementRevision: message.sourceRevision ?? null,
            decision,
            reason: text(p.reason)
        })
    if (p.recordEntityName === PROFILE || p.recordEntityName === PARTY)
        return call("mantle.order.PurchaseServices.decide#SupplierApproval", {
            organizationPartyId: message.organizationPartyId,
            supplierPartyId: message.supplierPartyId || (p.recordEntityName === PARTY ? p.recordId : null),
            sourceRevision: message.sourceRevision ?? null,
            decision,
            reason: text(p.reason)
        })
    // P12: an award of an RFQ's quotes (PurchaseAwardApproval, its message naming the award) at the revision in the message
    if (p.recordEntityName === REQUEST && message.awardKey)
        return call("mantle.order.SourcingServices.decide#AwardApproval", {
            requestId: p.recordId,
            awardKey: message.awardKey,
            sourceRevision: message.sourceRevision ?? null,
            decision,
            reason: text(p.reason)
        })
    // P10: a purchase request at the revision in the message
    if (p.recordEntityName === REQUEST)
        return call("mantle.request.RequestServices.decide#PurchaseRequestApproval", {
            requestId: p.recordId,
            sourceRevision: message.sourceRevision ?? null,
            decision,
            reason: text(p.reason)
        })
    denied("SOURCE_INVALID", "Not a purchase approval")
}

// ===== the hook (answer#ApprovalKind, mantle.approval.ApprovalServices define#Kind) =====
// The revision of a kind's record as its source reads it, cheaply: an order's and an agreement's counter, a request's last
// line change, an award's submission, a supplier's count of profile rows.
function revisionOfRecord(kind, recordId) {
    switch (kind) {
        case "PasOrder":
            return String(one(ORDER, {orderId: recordId})?.orderRevision ?? 1)
        case "PasAgreement":
            return String(one(AGREEMENT, {agreementId: recordId})?.agreementRevision ?? 1)
        case "PasRequest":
            return String(requests().revisionOf(recordId))
        case "PasAward":
            return String(awards().pendingAwardRevision(recordId) ?? "")
        case "PasSupplier": {
            const profile = one(PROFILE, {supplierProfileId: recordId})
            return profile
                ? String(
                      rows(PROFILE, {organizationPartyId: profile.organizationPartyId, supplierPartyId: profile.supplierPartyId})
                          .length
                  )
                : "0"
        }
    }
    return null
}
// One hook operation of a Purchasing kind: its revision, its notice (Purchasing's titles name the amount, as they always have),
// the rules whose category and facility fit the source with their rank (the most specific kept), no default step once rules are
// in effect (a missing policy), the buying policy's self-approval where a rule says nothing, and the source's authors as every
// step's contributors.
function answerKind(p) {
    const kind = String(p.approvalKindEnumId || "")
    if (!kinds.includes(kind)) throw new Error("Not a purchase kind of approval: " + kind)
    const recordId = p.recordId == null ? null : String(p.recordId)
    switch (p.hookOperation) {
        case "kind":
            return {
                decidePermissionIds: [],
                readPermissionIds: [],
                defaultRoleText: "A purchase approver",
                roleTexts: {AprPermission: "A purchase approver", AprUser: "Named approver", AprGroup: "Approver group"},
                ruleKindEnumId: ruleKinds[kind] || null
            }
        case "revision":
            return recordId ? {revision: revisionOfRecord(kind, recordId)} : {}
        case "describe": {
            const source = sourceOfRecord(kind, recordId)
            if (!source) return {label: recordEntities[kind] + " " + recordId, message: {}}
            return {label: source.label, message: messageOf(source)}
        }
        case "facts": {
            const source = sourceOfRecord(kind, recordId)
            const ids = Array.from(p.approvalPolicyIds || []).map(String)
            // a rule that names a currency fits only a source in it, a rule with no amount band too (the engine's band match
            // leaves a rule with no band to any currency)
            const currencyFits = approvalPolicyId => {
                const policy = one(POLICY, {approvalPolicyId})
                return !policy?.currencyUomId || policy.currencyUomId === (text(p.currencyUomId) || null)
            }
            const matched = ids
                .filter(currencyFits)
                .map(approvalPolicyId => ({approvalPolicyId, rule: ruleOf(approvalPolicyId)}))
                .filter(row => !source || factsFit(row.rule, source))
                .map(row => ({approvalPolicyId: row.approvalPolicyId, rank: rank(row.rule)}))
            const buying = p.organizationPartyId ? policyModule.effective(p.organizationPartyId).policy : {}
            const authors = source?.authors ? source.authors() : []
            return {
                matchedPolicies: matched,
                // a rule's category and facility are part of its meaning
                ruleMeanings: Object.fromEntries(
                    ids.map(approvalPolicyId => {
                        const rule = ruleOf(approvalPolicyId)
                        return [approvalPolicyId, (rule?.productCategoryId || "") + "|" + (rule?.facilityId || "")]
                    })
                ),
                defaultApplies: Number(p.ruleCount || 0) > 0 ? false : null,
                selfApprovalAllowed: buying?.selfApprovalAllowed || null,
                excludedPartyIds: [],
                contributorsByPolicy: Object.fromEntries(ids.concat(["default"]).map(key => [key, authors]))
            }
        }
        case "candidates":
            return {candidatePartyIds: null}
        case "completed":
            // each source's own decision service acts on the engine's answer
            return {}
    }
    throw new Error("Unknown approval hook operation " + p.hookOperation)
}

const operations = {
    storePolicy,
    preview,
    submitSupplier,
    decideSupplier,
    suspendSupplier,
    revisionChanged,
    answerKind,
    approveSource: p => decideSourceOfNotice(p, "approve"),
    refuseSource: p => decideSourceOfNotice(p, "refuse")
}
;({
    kinds,
    orderSource,
    supplierSource,
    progress,
    refusalFor,
    decideSource,
    stepText,
    notify,
    clearNotices,
    orderApproved,
    supersede,
    historyRows,
    refusedAtRevision,
    rulesInEffect,
    topBand,
    notifyNewSupplier,
    reserveBudget,
    execute: (op, parameters) => {
        if (!operations[op]) throw new Error("Unknown purchase approval operation " + op)
        return operations[op](parameters)
    }
})
