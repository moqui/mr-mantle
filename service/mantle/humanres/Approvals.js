// People's approvals over the one approval engine (mantle/approval/Approvals.js; plans/archive/Data-Model-Review.md M5; IronStone People
// design §12 ApprovalPolicies, §13 Approvals, PE-15; impl-people P5): mantle.humanres.PeopleApprovalServices find#Policies,
// store#Policy, resolve#Approvers, record#Decision, assign#ApprovalStep, find#OwnedApprovals and transfer#ApprovalOwner, and the
// functions the People domain modules call after their own checks (request, retried, recordChanged, summary, keepWaiting,
// reroute, waitingFor, openRequestCount, previewRoute, decisionsOf, contribute). People's kinds are ApprovalKind rows whose hook
// is PeopleApprovalKinds.js.
//
// People's rules are ApprovalPolicy rows of an employer and a People kind: a step (sequenceNum) decided by a role (the department
// head, the manager, a named person, HR's officers: AprPermission with PEOPLE_HR_EDIT), for the whole employer, a department or
// one employee, with an alternate; an AprFallback row names the employer's HR fallback for the kind. A request goes to the rows
// naming its employee, else the nearest department's, else the employer's, else the kind's default step (the manager, the head of
// the department for a request about no one, or the kind's own candidates); nobody decides their own request, a person decides
// one step of a request at most, and one who no longer works for the employer decides nothing. With none who may decide, the
// alternate, else the HR fallback, else the request waits for an assignment: nothing is approved by default.
const engine = ec.resource.script("component://mr-mantle/service/mantle/approval/Approvals.js")
const hooks = ec.resource.script("component://mr-mantle/service/mantle/humanres/PeopleApprovalKinds.js")
const people = ec.resource.script("component://mr-mantle/service/mantle/humanres/People.js")
const recruiting = () => ec.resource.script("component://mr-mantle/service/mantle/humanres/Recruiting.js")
const reviews = () => ec.resource.script("component://mr-mantle/service/mantle/humanres/Reviews.js")
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const {find, one, rows, denied, dateText} = lib
const {call} = ec.resource.script("component://mr-mantle/service/mantle/humanres/PeopleRecords.js")
const ms = lib.ms

const POLICY = "mantle.approval.ApprovalPolicy"
const APPROVAL = "mantle.approval.Approval"
const RELATIONSHIP = "mantle.party.PartyRelationship"
const POSITION = "mantle.humanres.position.EmplPosition"
const EXPENSE_CLAIM = "mantle.humanres.expense.ExpenseClaim"
// the roles a People rule takes; HR's officers are the employer's holders of PEOPLE_HR_EDIT
const decideRoles = ["AprDepartmentHead", "AprManager", "AprParty", "AprPermission"]
const roles = decideRoles.concat(["AprFallback"])
const hrPermission = "PEOPLE_HR_EDIT"
// a decision service asks the caller for one of these before the step's own check: People's steps and payroll's
const decidePermissionsOfAnyKind = ["PEOPLE_REQUEST_APPROVE", "PAYROLL_APPROVE"]
// a parent chain longer than this is taken to be a cycle
const maxDepth = 50
// the most rows a policy list reads
const policyCap = 500
// the most requests and notices one list reads
const ownCap = 200

const {text} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const unique = people.unique
const nowMs = () => ms(ec.user.nowTimestamp)
const effective = value => (value == null || value === "" ? nowMs() : ec.user.timestampMillis(value))
const stampOf = row => ms(row?.lastUpdatedStamp) ?? 0
// People's kinds: the ApprovalKind rows whose hook is People's
const hookService = "mantle.humanres.PeopleApprovalServices.answer#ApprovalKind"
const peopleKinds = () =>
    Array.from(find("mantle.approval.ApprovalKind", {hookServiceName: hookService}).selectField("approvalKindEnumId").list()).map(
        row => row.approvalKindEnumId
    )
const isPeopleKind = approvalKindEnumId => peopleKinds().includes(text(approvalKindEnumId))
function peopleKind(approvalKindEnumId) {
    if (!isPeopleKind(approvalKindEnumId) || !Object.hasOwn(hooks.kinds, text(approvalKindEnumId)))
        denied("KIND_INVALID", "Choose a kind of approval")
    return engine.kindOf(approvalKindEnumId)
}
function enumTexts(enumIds) {
    const ids = unique(enumIds.filter(Boolean))
    if (!ids.length) return {}
    return Object.fromEntries(
        Array.from(find("moqui.basic.Enumeration").condition("enumId", "in", ids).list()).map(row => [
            row.enumId,
            row.description || row.enumId
        ])
    )
}
const roleTextOf = (roleEnumId, texts) => hooksRoleTexts[roleEnumId] || texts[roleEnumId] || roleEnumId
const hooksRoleTexts = {AprPermission: "HR officer", AprParty: "Named person", AprFallback: "HR fallback"}

// ===== scope =====
function requireAny(permissions, what) {
    if (!permissions.some(permission => lib.access.has(permission)))
        denied("PERMISSION_DENIED", what + " needs " + permissions.join(" or "))
}
// The People scope of a reader of rules and routes: the People administrator (PEOPLE_CONFIGURE) and an HR reader.
function ruleReader(what) {
    const userScope = people.scopeOf()
    const caps = userScope.capabilities
    if (!caps.configure && !caps.hrView) denied("PERMISSION_DENIED", what + " needs PEOPLE_CONFIGURE or PEOPLE_HR_VIEW")
    return userScope
}

// ===== the functions the domain modules call =====
// A request of a People kind for a record at its revision (the engine's request): organizationPartyId (the employer),
// departmentPartyId, subjectPartyId, effectiveDate, justification, operationKey.
function request(p) {
    peopleKind(p.approvalKindEnumId)
    return engine.request(p)
}
// A request retried by its operation key: the first request's summary (repeated), or null.
function retried(p) {
    peopleKind(p.approvalKindEnumId)
    return engine.retried(p)
}
// A record changed (new terms): its requests waiting at an earlier revision are superseded (every one waiting with always).
function recordChanged(approvalKindEnumId, recordId, always = false) {
    peopleKind(approvalKindEnumId)
    return engine.recordChanged(approvalKindEnumId, recordId, {always})
}
// The latest request of a record as its record shows it, or null.
function summary(approvalKindEnumId, recordId) {
    peopleKind(approvalKindEnumId)
    return engine.summary(approvalKindEnumId, recordId)
}
function keepWaiting(approvalKindEnumId, recordIds, work) {
    peopleKind(approvalKindEnumId)
    return engine.keepWaiting(approvalKindEnumId, recordIds, work)
}
// The decisions of a record's requests of a kind, oldest first (a domain's "was it decided by" reads).
function decisionsOf(approvalKindEnumId, recordId) {
    const kind = peopleKind(approvalKindEnumId)
    return engine.decisionsOfRecord(kind.recordEntityName, recordId, approvalKindEnumId)
}
// Whether the caller (their People scope) decided a step of a record's requests and still belongs to its employer: what a past
// decision goes on opening of the record. One made before they left opens nothing. approvalId: of that request alone.
function decidedBy(approvalKindEnumId, recordId, userScope, organizationPartyId, approvalId = null) {
    const partyId = userScope.partyId
    const userId = ec.user.userId
    return (
        decisionsOf(approvalKindEnumId, recordId).some(
            row =>
                (!approvalId || row.approvalId === approvalId) &&
                ((!!partyId && row.decidedByPartyId === partyId) || (!!userId && row.decidedByUserId === userId))
        ) && people.belongsTo(userScope, organizationPartyId)
    )
}
// A user who made or changed a record that is, or will be, approved (an expense claim, a pay input, a draft term or structure, a
// pay run): written in the transaction of the change, read by the self-approval rule.
function contribute(recordEntityName, recordId, options = {}) {
    return engine.contribute(recordEntityName, recordId, options)
}
const contributorsOf = (recordEntityName, recordId, since = null) => engine.contributorsOf(recordEntityName, recordId, since)
// The waiting requests of an employer and kind (every People kind when none is given) routed again after a rule, a reporting
// line or an approver's employment changed. A separation calls it for the leaver's employers, so a decision waiting on them goes
// to the step's alternate, else the HR fallback, else waits for an assignment.
function reroute(organizationPartyId, approvalKindEnumId = null) {
    // the employer's open reviews first (Reviews.js rerouteSteps), each in a transaction of its own, before this transaction
    // touches a review's approval, so neither waits on the other's lock
    if (!approvalKindEnumId)
        try {
            reviews().rerouteSteps(organizationPartyId)
        } catch (error) {
            ec.logger.error("The reviews of " + organizationPartyId + " were not routed again: " + error.message)
        }
    if (approvalKindEnumId) return engine.reroute(organizationPartyId, approvalKindEnumId)
    let notified = 0
    for (const kind of peopleKinds()) notified += engine.reroute(organizationPartyId, kind)
    return notified
}
// The route a request of a kind would take now, as a preview shows it (Leave.js preview#Request: no approver is a block).
function previewRoute(p) {
    peopleKind(p.approvalKindEnumId)
    const route = engine.previewRoute(p)
    return {steps: route.steps, unresolved: route.unresolved}
}

// ===== record#Decision =====
// A decision of a People request's steps waiting (by approvalId, else the latest of the kind's record), at the revision the
// caller read (recordRevision, from the notice): approve, refuse or return (each of those with a reason); the engine's decide.
// Refused beside the engine's refusals: a caller without PEOPLE_REQUEST_APPROVE or PAYROLL_APPROVE (PERMISSION_DENIED); a kind
// not People's (KIND_INVALID). An expense claim's approval checks the receipts reviewed are those submitted.
function recordDecision(p) {
    requireAny(decidePermissionsOfAnyKind, "Deciding an approval")
    if (text(p.approvalKindEnumId)) peopleKind(p.approvalKindEnumId)
    else if (text(p.approvalId)) {
        const approval = one(APPROVAL, {approvalId: text(p.approvalId)})
        if (!approval || !isPeopleKind(approval.approvalKindEnumId))
            denied("RECORD_UNAVAILABLE", "This approval is not available")
    } else denied("RECORD_UNAVAILABLE", "This approval is not available")
    const stepIds = Array.isArray(p.approvalStepIds)
        ? p.approvalStepIds
        : text(p.approvalStepIds)
          ? text(p.approvalStepIds).split(",").map(text).filter(Boolean)
          : []
    return engine.decide(Object.assign({}, p, {approvalStepIds: stepIds}), {
        beforeDecision(approval, state, decision) {
            // direct decisions and claim-service decisions both rely on this receipt revision
            if (approval.approvalKindEnumId === "PakExpenseClaim" && decision === "approve") {
                const claim = one(EXPENSE_CLAIM, {invoiceId: approval.recordId})
                ec.resource.script("component://mr-mantle/service/mantle/humanres/ExpenseReceipts.js").verify(claim)
            }
        }
    })
}

// Whether the user hands over what a person decides at an employer (PEOPLE_APPROVAL_OWNER_CHANGE): one they work for, or any for
// an administrator limited to none. Another organization's is its own operator's to hand over.
const handsOver = organizationPartyId => lib.access.handsOver("PEOPLE_APPROVAL_OWNER_CHANGE", organizationPartyId)

// ===== assign#ApprovalStep =====
// A waiting step no one may decide given to a user of the employer, with the reason: by the offboarding operator
// (PEOPLE_APPROVAL_OWNER_CHANGE; handsOver) or the employer's People administrator (PEOPLE_CONFIGURE in its scope); PERMISSION_DENIED
// otherwise. The engine refuses the rest (assignStep).
function assignApprovalStep(p) {
    const step = one("mantle.approval.ApprovalStep", {approvalStepId: text(p.approvalStepId)})
    const approval = step ? one(APPROVAL, {approvalId: step.approvalId}) : null
    if (!approval || !isPeopleKind(approval.approvalKindEnumId))
        denied("RECORD_UNAVAILABLE", "This approval step is not available")
    if (!handsOver(approval.organizationPartyId)) {
        const userScope = people.scopeOf()
        if (!userScope.capabilities.configure || !userScope.organizationPartyIds.includes(approval.organizationPartyId))
            denied(
                "PERMISSION_DENIED",
                "Giving a step to another approver needs PEOPLE_APPROVAL_OWNER_CHANGE or PEOPLE_CONFIGURE, and to work for its employer"
            )
    }
    return engine.assignStep(p)
}

// ===== find#Policies =====
// The rule rows of the employers in the caller's scope (one employer and a kind asked for), in effect on the date, or every row
// with includeEnded; each with its names, state and revision, and whether the caller may change it (PEOPLE_CONFIGURE).
function findPolicies(p) {
    const userScope = ruleReader("Approval rules")
    const organizationPartyId = text(p.organizationPartyId)
    if (organizationPartyId) people.requireOrganization(userScope, organizationPartyId)
    const organizationPartyIds = organizationPartyId ? [organizationPartyId] : userScope.organizationPartyIds
    if (!organizationPartyIds.length) return Object.assign(lib.pageList([], p, "policies"), {asOfDate: nowMs(), kindOptions: []})
    const at = people.asOfMillis(p.asOfDate)
    let query = find(POLICY)
        .condition("organizationPartyId", "in", organizationPartyIds)
        .condition("approvalKindEnumId", "in", text(p.approvalKindEnumId) ? [text(p.approvalKindEnumId)] : peopleKinds())
    if (!(p.includeEnded === true || p.includeEnded === "true")) {
        const factory = ec.entity.conditionFactory
        query = query.condition(
            factory.makeCondition(
                factory.makeCondition("thruDate", "is-null", null),
                "or",
                factory.makeCondition("thruDate", "greater", people.stamp(at))
            )
        )
    }
    const found = Array.from(query.limit(policyCap).list())
    const partyIds = unique(
        found
            .flatMap(row => [
                row.organizationPartyId,
                row.departmentPartyId,
                row.subjectPartyId,
                row.approverPartyId,
                row.alternatePartyId
            ])
            .filter(Boolean)
    )
    const names = Object.assign({}, people.organizationNames(partyIds), people.personNames(partyIds))
    const texts = enumTexts(found.flatMap(row => [row.approvalKindEnumId, row.approverRoleEnumId]))
    const canEdit = !!userScope.capabilities.configure
    const policyRows = found
        .map(row => {
            const fromMs = ms(row.fromDate)
            const thruMs = ms(row.thruDate)
            const state = thruMs != null && thruMs <= at ? "ended" : fromMs != null && fromMs > at ? "future" : "current"
            const scopeText = row.subjectPartyId
                ? "Employee " + (names[row.subjectPartyId] || row.subjectPartyId)
                : row.departmentPartyId
                  ? "Department " + (names[row.departmentPartyId] || row.departmentPartyId)
                  : "Whole employer"
            return {
                approvalPolicyId: row.approvalPolicyId,
                organizationPartyId: row.organizationPartyId,
                organizationName: names[row.organizationPartyId] || row.organizationPartyId,
                approvalKindEnumId: row.approvalKindEnumId,
                kindText: texts[row.approvalKindEnumId] || row.approvalKindEnumId,
                departmentPartyId: row.departmentPartyId || null,
                departmentName: row.departmentPartyId ? names[row.departmentPartyId] || row.departmentPartyId : "",
                subjectPartyId: row.subjectPartyId || null,
                employeeName: row.subjectPartyId ? names[row.subjectPartyId] || row.subjectPartyId : "",
                scopeText,
                sequenceNum: row.sequenceNum ?? null,
                stepText: row.approverRoleEnumId === "AprFallback" ? "Fallback" : "Step " + (row.sequenceNum ?? 1),
                approverRoleEnumId: row.approverRoleEnumId,
                roleText: roleTextOf(row.approverRoleEnumId, texts),
                approverPartyId: row.approverPartyId || null,
                approverName: row.approverPartyId ? names[row.approverPartyId] || row.approverPartyId : "",
                alternatePartyId: row.alternatePartyId || null,
                alternateName: row.alternatePartyId ? names[row.alternatePartyId] || row.alternatePartyId : "",
                description: row.description || "",
                fromDate: row.fromDate,
                thruDate: row.thruDate,
                fromDateText: dateText(row.fromDate),
                thruDateText: dateText(row.thruDate),
                state,
                stateText: state === "ended" ? "Ended" : state === "future" ? "From " + dateText(row.fromDate) : "In effect",
                canEdit: canEdit && state !== "ended",
                revision: String(stampOf(row))
            }
        })
        .sort(
            (a, b) =>
                a.organizationName.localeCompare(b.organizationName) ||
                a.kindText.localeCompare(b.kindText) ||
                a.scopeText.localeCompare(b.scopeText) ||
                (a.sequenceNum ?? 99) - (b.sequenceNum ?? 99) ||
                (ms(a.fromDate) ?? 0) - (ms(b.fromDate) ?? 0)
        )
    const kindTexts = enumTexts(peopleKinds())
    const kindOptions = Array.from(
        find("moqui.basic.Enumeration").condition("enumId", "in", peopleKinds()).orderBy("sequenceNum").list()
    ).map(row => ({enumId: row.enumId, description: kindTexts[row.enumId] || row.enumId}))
    return Object.assign(lib.pageList(policyRows, p, "policies"), {asOfDate: at, kindOptions})
}

// ===== store#Policy =====
// A new rule row from a date (now when empty), a row's new terms (the row in effect ends on the change's date and the new one
// starts; a row not yet in effect is changed in place), or a row's end (thruDate alone). Refused: a caller without
// PEOPLE_CONFIGURE (PERMISSION_DENIED); no employer (ORGANIZATION_REQUIRED) or one outside the scope (ORGANIZATION_DENIED); a
// kind not People's (KIND_INVALID); a role that is not one (ROLE_INVALID); a named person's role without the person
// (APPROVER_REQUIRED); a department that is not one (NOT_A_DEPARTMENT) or not the employer's (DEPARTMENT_OUTSIDE); an employee,
// approver or alternate the employer does not employ (NOT_EMPLOYED); a rule for an employee naming them to decide
// (SELF_APPROVAL); a step at a place another row of the same scope holds then (STEP_EXISTS: People's screens keep one row per
// scope and step, though the model admits parallel rows); an end on or before the start or a change dated before the row
// (DATES_INVALID); a row outside the scope (RECORD_UNAVAILABLE); a revision other than the one read (REVISION_CHANGED). The
// waiting requests of the employer and kind are routed again.
const policyFields = [
    "organizationPartyId",
    "approvalKindEnumId",
    "departmentPartyId",
    "subjectPartyId",
    "sequenceNum",
    "approverRoleEnumId",
    "approverPartyId",
    "approverPermissionId",
    "alternatePartyId",
    "description"
]
function checkDepartment(departmentPartyId, organizationPartyId, at) {
    if (!departmentPartyId) return null
    const name = people.organizationNames([departmentPartyId])[departmentPartyId] || departmentPartyId
    if (!one("mantle.party.PartyRole", {partyId: departmentPartyId, roleTypeId: "OrgDepartment"}))
        denied("NOT_A_DEPARTMENT", name + " is not a department")
    let above = departmentPartyId
    for (let depth = 0; above && depth < maxDepth; depth++) {
        const parent = Array.from(
            people.current(find(RELATIONSHIP).condition({relationshipTypeEnumId: "PrtOrgRollup", fromPartyId: above}), at).list()
        )[0]
        if (!parent) break
        if (parent.toPartyId === organizationPartyId) return departmentPartyId
        above = parent.toPartyId
    }
    denied("DEPARTMENT_OUTSIDE", name + " is not a department of this employer")
}
function checkEmployed(partyId, organizationPartyId, at, what) {
    if (!partyId) return null
    const employed = people
        .current(people.employmentFind().condition({fromPartyId: partyId, toPartyId: organizationPartyId}), at)
        .count()
    if (!employed) denied("NOT_EMPLOYED", "The " + what + " is not employed by this employer")
    return partyId
}
// A person who works for the employer (a current employee or agent): who may be named to decide.
function checkStaff(partyId, organizationPartyId, at, what) {
    if (!partyId) return null
    if (!engine.staffOf([partyId], organizationPartyId, at).length)
        denied("NOT_EMPLOYED", "The " + what + " does not work for this employer")
    return partyId
}
function validatePolicy(values, at) {
    const organizationPartyId = values.organizationPartyId
    peopleKind(values.approvalKindEnumId)
    if (!roles.includes(values.approverRoleEnumId)) denied("ROLE_INVALID", "Choose who decides the step")
    if (["AprParty", "AprFallback"].includes(values.approverRoleEnumId) && !values.approverPartyId)
        denied("APPROVER_REQUIRED", "Choose the person who decides")
    if (!["AprParty", "AprFallback"].includes(values.approverRoleEnumId)) values.approverPartyId = null
    values.approverPermissionId = values.approverRoleEnumId === "AprPermission" ? hrPermission : null
    if (values.approverRoleEnumId === "AprFallback") {
        values.sequenceNum = null
        values.subjectPartyId = null
        values.departmentPartyId = null
        values.alternatePartyId = null
    } else {
        const sequenceNum = values.sequenceNum == null || values.sequenceNum === "" ? 1 : Number(values.sequenceNum)
        if (!Number.isInteger(sequenceNum) || sequenceNum < 1 || sequenceNum > 20)
            denied("STEP_INVALID", "A step is a whole number from 1 to 20")
        values.sequenceNum = sequenceNum
    }
    values.departmentPartyId = checkDepartment(values.departmentPartyId, organizationPartyId, at)
    checkEmployed(values.subjectPartyId, organizationPartyId, at, "employee")
    checkStaff(values.approverPartyId, organizationPartyId, at, "approver")
    checkStaff(values.alternatePartyId, organizationPartyId, at, "alternate")
    if (values.subjectPartyId && [values.approverPartyId, values.alternatePartyId].includes(values.subjectPartyId))
        denied("SELF_APPROVAL", "An employee's rule may not name them to decide their own requests")
    return values
}
// Another row of the same scope at the same place in effect in the period (a fallback's place is its person).
function sameStep(values, fromMs, thruMs, exceptId) {
    return rows(POLICY, {organizationPartyId: values.organizationPartyId, approvalKindEnumId: values.approvalKindEnumId}).find(
        row =>
            row.approvalPolicyId !== exceptId &&
            (row.approverRoleEnumId === "AprFallback") === (values.approverRoleEnumId === "AprFallback") &&
            (values.approverRoleEnumId === "AprFallback"
                ? row.approverPartyId === values.approverPartyId
                : (row.departmentPartyId || null) === (values.departmentPartyId || null) &&
                  (row.subjectPartyId || null) === (values.subjectPartyId || null) &&
                  Number(row.sequenceNum ?? 1) === values.sequenceNum) &&
            (ms(row.fromDate) ?? -Infinity) < (thruMs ?? Infinity) &&
            fromMs < (ms(row.thruDate) ?? Infinity)
    )
}
const valueOf = value => (value == null ? null : String(value))
function storePolicy(p) {
    const userScope = people.scopeOf()
    if (!userScope.capabilities.configure) denied("PERMISSION_DENIED", "Changing approval rules needs PEOPLE_CONFIGURE")
    const given = field => p[field] != null
    const blankToNull = value => text(value) || null
    const reason = text(p.changeReason) || null
    if (!text(p.approvalPolicyId)) {
        const organizationPartyId = text(p.organizationPartyId)
        if (!organizationPartyId) denied("ORGANIZATION_REQUIRED", "Choose the employer")
        people.requireOrganization(userScope, organizationPartyId)
        const fromMs = effective(p.fromDate)
        const thruMs = text(p.thruDate) ? effective(p.thruDate) : null
        if (thruMs != null && thruMs <= fromMs) denied("DATES_INVALID", "A rule ends after it starts")
        const values = validatePolicy(
            Object.fromEntries(policyFields.map(field => [field, blankToNull(p[field])])),
            Math.max(fromMs, nowMs())
        )
        if (sameStep(values, fromMs, thruMs, null))
            denied("STEP_EXISTS", "Another rule holds this step then; change that rule instead")
        const created = call(
            "create#" + POLICY,
            Object.assign(values, {
                fromDate: new Date(fromMs),
                thruDate: thruMs == null ? null : new Date(thruMs),
                changeReason: reason,
                createdByUserId: ec.user.userId
            })
        )
        reroute(organizationPartyId, values.approvalKindEnumId)
        const row = one(POLICY, {approvalPolicyId: created.approvalPolicyId})
        return {approvalPolicyId: row.approvalPolicyId, revision: String(stampOf(row))}
    }
    const row = one(POLICY, {approvalPolicyId: text(p.approvalPolicyId)})
    if (!row || !userScope.organizationPartyIds.includes(row.organizationPartyId) || !isPeopleKind(row.approvalKindEnumId))
        denied("RECORD_UNAVAILABLE", "This rule is not available")
    const revision = String(stampOf(row))
    if (text(p.expectedRevision) !== revision)
        denied("REVISION_CHANGED", "This rule changed since you read it; open it again (revision " + revision + ")")
    const rowFromMs = ms(row.fromDate) ?? -Infinity
    const rowThruMs = ms(row.thruDate)
    if (rowThruMs != null && rowThruMs <= nowMs()) denied("RULE_ENDED", "This rule has ended")
    const terms = policyFields.filter(field => !["organizationPartyId", "approverPermissionId"].includes(field) && given(field))
    const changed = terms.filter(field => (blankToNull(p[field]) ?? null) !== valueOf(row[field]))
    // a description alone is changed in place: the rule, and what was decided under it, are as they were
    if (changed.length === 1 && changed[0] === "description" && !text(p.thruDate)) {
        call("update#" + POLICY, {approvalPolicyId: row.approvalPolicyId, description: blankToNull(p.description)})
        const described = one(POLICY, {approvalPolicyId: row.approvalPolicyId})
        return {approvalPolicyId: described.approvalPolicyId, revision: String(stampOf(described))}
    }
    // an end alone
    if (!changed.length) {
        if (!text(p.thruDate)) return {approvalPolicyId: row.approvalPolicyId, revision}
        // an end is never dated before now: the period a rule was in effect, and the decisions made under it, stay as they were
        const thruMs = Math.max(effective(p.thruDate), nowMs())
        if (thruMs <= rowFromMs) denied("DATES_INVALID", "A rule ends after it starts")
        call("update#" + POLICY, {
            approvalPolicyId: row.approvalPolicyId,
            thruDate: new Date(thruMs),
            thruDate_changeReason: reason
        })
        reroute(row.organizationPartyId, row.approvalKindEnumId)
        const ended = one(POLICY, {approvalPolicyId: row.approvalPolicyId})
        return {approvalPolicyId: ended.approvalPolicyId, revision: String(stampOf(ended))}
    }
    const values = Object.fromEntries(policyFields.map(field => [field, valueOf(row[field])]))
    for (const field of changed) values[field] = blankToNull(p[field])
    values.organizationPartyId = row.organizationPartyId
    // a change takes effect from its date, never before now (the row's history stays as it was), or a row not yet in effect from
    // its own start
    const fromMs = rowFromMs > nowMs() ? rowFromMs : Math.max(effective(p.fromDate), nowMs())
    if (fromMs < rowFromMs) denied("DATES_INVALID", "A change starts on or after the rule's start")
    validatePolicy(values, Math.max(fromMs, nowMs()))
    if (sameStep(values, fromMs, rowThruMs, row.approvalPolicyId))
        denied("STEP_EXISTS", "Another rule holds this step then; change that rule instead")
    let resultId = row.approvalPolicyId
    if (rowFromMs >= fromMs) {
        // a row not yet in effect is changed in place, each field audited with the reason
        const changes = {approvalPolicyId: row.approvalPolicyId}
        for (const field of policyFields)
            if ((values[field] ?? null) !== valueOf(row[field])) {
                changes[field] = values[field]
                changes[field + "_changeReason"] = reason
            }
        call("update#" + POLICY, changes)
    } else {
        // the row in effect ends on the change's date and the next starts, with the reason
        call("update#" + POLICY, {
            approvalPolicyId: row.approvalPolicyId,
            thruDate: new Date(fromMs),
            thruDate_changeReason: reason
        })
        resultId = call(
            "create#" + POLICY,
            Object.assign(values, {
                fromDate: new Date(fromMs),
                thruDate: row.thruDate,
                changeReason: reason,
                createdByUserId: ec.user.userId
            })
        ).approvalPolicyId
    }
    reroute(row.organizationPartyId, row.approvalKindEnumId)
    const stored = one(POLICY, {approvalPolicyId: resultId})
    return {approvalPolicyId: stored.approvalPolicyId, revision: String(stampOf(stored))}
}

// ===== resolve#Approvers =====
const basisTexts = {
    subject: "The rule for this employee",
    department: "The department's rule",
    organization: "The employer's rule",
    defaultManager: "No rule: the manager decides",
    defaultHead: "No rule: the head of the department decides",
    defaultHr: "No rule: HR decides",
    defaultPayroll: "No rule: a payroll approver or HR officer who reads payroll decides",
    defaultPayApprover: "No rule: a payroll approver decides"
}
const defaultBasis = {
    PakOffer: "defaultHr",
    PakReview: "defaultHr",
    PakPayChange: "defaultPayApprover",
    PakPayAdjustment: "defaultPayApprover",
    PakPayrollRun: "defaultPayApprover",
    PakPayrollConfig: "defaultPayroll",
    PakPayrollStructure: "defaultPayroll"
}
// The route of an example request, explained (ResolvePreview): an employer and kind, the department (or a position's, which
// gives its employer and department), the person it is about and who asks. Refused: a caller who reads no rule
// (PERMISSION_DENIED); an employer outside the scope (ORGANIZATION_DENIED); a position outside it (RECORD_UNAVAILABLE); a
// department not the employer's (DEPARTMENT_OUTSIDE, NOT_A_DEPARTMENT); a person the employer does not employ (NOT_EMPLOYED).
function resolveApprovers(p) {
    const userScope = ruleReader("Approval routes")
    const approvalKindEnumId = text(p.approvalKindEnumId) || "PakPosition"
    peopleKind(approvalKindEnumId)
    let organizationPartyId = text(p.organizationPartyId)
    let departmentPartyId = text(p.departmentPartyId) || null
    if (text(p.emplPositionId)) {
        const position = one(POSITION, {emplPositionId: text(p.emplPositionId)})
        if (!position || !userScope.organizationPartyIds.includes(position.organizationPartyId))
            denied("RECORD_UNAVAILABLE", "Position " + text(p.emplPositionId) + " is not available")
        organizationPartyId = position.organizationPartyId
        departmentPartyId = departmentPartyId || position.departmentPartyId || null
    }
    if (!organizationPartyId) denied("ORGANIZATION_REQUIRED", "Choose the employer")
    people.requireOrganization(userScope, organizationPartyId)
    const at = nowMs()
    checkDepartment(departmentPartyId, organizationPartyId, at)
    const subjectPartyId = checkEmployed(text(p.subjectPartyId) || null, organizationPartyId, at, "person")
    const route = engine.previewRoute({
        approvalKindEnumId,
        organizationPartyId,
        departmentPartyId,
        subjectPartyId,
        requesterPartyId: text(p.requesterPartyId) || null
    })
    const basis =
        route.basis === "default"
            ? defaultBasis[approvalKindEnumId] || (subjectPartyId ? "defaultManager" : "defaultHead")
            : route.basis
    return {
        basis: route.basis,
        basisText:
            (basisTexts[basis] || basis) +
            (route.departmentPartyId
                ? " (" + (people.organizationNames([route.departmentPartyId])[route.departmentPartyId] || "") + ")"
                : ""),
        steps: route.steps,
        unresolved: route.unresolved
    }
}

// ===== the lifecycle participant (find#OwnedApprovals, transfer#ApprovalOwner) =====
// What a user owns of People's approvals: the requests waiting for their decision (not transferable: a request follows its route)
// and the rule rows not ended naming them to decide (approver, alternate or HR fallback; handed to a new approver). Names only.
// The caller's own, or another user's with PEOPLE_APPROVAL_OWNER_CHANGE.
function ownerAccount(userId) {
    if (!ec.user.userId) denied("PERMISSION_DENIED", "Sign in to see approvals")
    if (userId !== ec.user.userId && !lib.access.has("PEOPLE_APPROVAL_OWNER_CHANGE"))
        denied("PERMISSION_DENIED", "PEOPLE_APPROVAL_OWNER_CHANGE is required for another user's approvals")
    return one("moqui.security.UserAccount", {userId})
}
function findOwnedApprovals(p) {
    const account = ownerAccount(text(p.userId))
    const partyId = account?.partyId
    const resourceList = []
    if (!partyId) return {resourceList}
    const factory = ec.entity.conditionFactory
    // the rows not ended, those in effect and those starting later
    const named = Array.from(
        find(POLICY)
            .condition("approvalKindEnumId", "in", peopleKinds())
            .condition(
                factory.makeCondition(
                    [
                        factory.makeCondition("approverPartyId", "equals", partyId),
                        factory.makeCondition("alternatePartyId", "equals", partyId)
                    ],
                    "or"
                )
            )
            .condition(
                factory.makeCondition(
                    factory.makeCondition("thruDate", "is-null", null),
                    "or",
                    factory.makeCondition("thruDate", "greater", people.stamp(nowMs()))
                )
            )
            .limit(policyCap)
            .list()
    )
    const names = people.organizationNames(unique(named.map(row => row.organizationPartyId)))
    const texts = enumTexts(named.flatMap(row => [row.approvalKindEnumId, row.approverRoleEnumId]))
    const operates = lib.access.has("PEOPLE_APPROVAL_OWNER_CHANGE")
    for (const row of named) {
        const elsewhere = operates && !handsOver(row.organizationPartyId)
        resourceList.push({
            resourceId: "policy:" + row.approvalPolicyId,
            resourceName:
                (texts[row.approvalKindEnumId] || row.approvalKindEnumId) +
                " rule of " +
                (names[row.organizationPartyId] || row.organizationPartyId) +
                (row.approverRoleEnumId === "AprFallback" ? ", HR fallback" : ", step " + (row.sequenceNum ?? 1)),
            resourceKind: "approvalRule",
            transferable: !elsewhere,
            note: elsewhere
                ? "Handed over by an operator of its employer"
                : row.alternatePartyId === partyId && row.approverPartyId !== partyId
                  ? "Alternate"
                  : "Approver",
            organizationPartyId: row.organizationPartyId ?? null
        })
    }
    // the draft and open openings they are the recruiting owner of, handed to a new owner
    try {
        for (const row of Array.from(recruiting().execute("ownedOpenings", {partyId}).resourceList || [])) resourceList.push(row)
    } catch (error) {
        ec.logger.error("The openings owned by " + account.userId + " could not be read: " + error.message)
    }
    // the open confidential cases they handle, by name alone, not transferable
    try {
        const cases = ec.resource.script("component://mr-mantle/service/mantle/request/PeopleCases.js")
        for (const row of cases.ownedCases(partyId)) resourceList.push(row)
    } catch (error) {
        ec.logger.error("The confidential cases handled by " + account.userId + " could not be read: " + error.message)
    }
    // the open reviews they review and the feedback asked of them, by name alone, not transferable
    try {
        for (const row of reviews().ownedSteps(partyId)) resourceList.push(row)
    } catch (error) {
        ec.logger.error("The reviews of " + account.userId + " could not be read: " + error.message)
    }
    const kindTexts = enumTexts(peopleKinds())
    for (const waiting of engine.waitingOnParty(partyId, peopleKinds()))
        resourceList.push({
            resourceId: "approval:" + waiting.approval.approvalId,
            resourceName: (kindTexts[waiting.approval.approvalKindEnumId] || "Approval") + ": " + waiting.label,
            resourceKind: "approval",
            transferable: false,
            note: "Waiting for their decision; routed to the new approver once the rule or reporting line naming them changes"
        })
    return {resourceList}
}
// A rule row naming fromUserId's person to decide handed to toUserId's: the row in effect ends now and its copy names the new
// person, with the reason (a row not yet in effect is changed in place); the waiting requests of its employer and kind are
// routed again. With PEOPLE_APPROVAL_OWNER_CHANGE at an employer they work for, or by fromUserId when they also change the employer's rules (PEOPLE_CONFIGURE
// in its scope): an approver alone does not choose who decides in their place (PERMISSION_DENIED). Refused: a resource that is
// not a rule row naming the person (RECORD_UNAVAILABLE), a waiting request (NOT_TRANSFERABLE), a new owner with no enabled
// account and person (OWNER_INVALID), one the employer does not employ (NOT_EMPLOYED) or the rule's own employee (SELF_APPROVAL).
function transferApprovalOwner(p) {
    const from = ownerAccount(text(p.fromUserId))
    const to = one("moqui.security.UserAccount", {userId: text(p.toUserId)})
    const resourceId = text(p.approvalResourceId)
    if (resourceId.startsWith("opening:"))
        return recruiting().execute("transferOpening", {
            jobOpeningId: resourceId.slice("opening:".length),
            fromPartyId: from?.partyId || null,
            toUserId: text(p.toUserId),
            reason: p.reason
        })
    if (resourceId.startsWith("approval:"))
        denied("NOT_TRANSFERABLE", "A waiting request follows its route; hand over the rule or reporting line instead")
    if (resourceId.startsWith("case:"))
        denied("NOT_TRANSFERABLE", "A confidential case goes back to its employer's case intake handlers when its handler leaves")
    if (resourceId.startsWith("review:") || resourceId.startsWith("reviewStep:"))
        denied(
            "NOT_TRANSFERABLE",
            "A review goes to the person's manager when its reviewer leaves; development may change the reviewer"
        )
    const row = resourceId.startsWith("policy:") ? one(POLICY, {approvalPolicyId: resourceId.slice("policy:".length)}) : null
    const fromPartyId = from?.partyId
    if (
        !row ||
        !isPeopleKind(row.approvalKindEnumId) ||
        !fromPartyId ||
        ![row.approverPartyId, row.alternatePartyId].includes(fromPartyId) ||
        (ms(row.thruDate) ?? Infinity) <= nowMs()
    )
        denied("RECORD_UNAVAILABLE", "This approval rule is not available")
    if (!handsOver(row.organizationPartyId)) {
        const userScope = people.scopeOf()
        if (!userScope.capabilities.configure || !userScope.organizationPartyIds.includes(row.organizationPartyId))
            denied(
                "PERMISSION_DENIED",
                "Handing over an approval rule needs PEOPLE_APPROVAL_OWNER_CHANGE or PEOPLE_CONFIGURE, and to work for its employer"
            )
    }
    if (!to || !to.partyId || to.disabled === "Y" || (ms(to.terminateDate) ?? Infinity) <= nowMs())
        denied("OWNER_INVALID", "The new approver needs an enabled account with a person")
    if (to.partyId === fromPartyId) denied("OWNER_INVALID", "The new approver is the current one")
    const values = Object.fromEntries(policyFields.map(field => [field, valueOf(row[field])]))
    if (values.approverPartyId === fromPartyId) values.approverPartyId = to.partyId
    if (values.alternatePartyId === fromPartyId) values.alternatePartyId = to.partyId
    const now = nowMs()
    checkStaff(to.partyId, row.organizationPartyId, now, "new approver")
    if (values.subjectPartyId && [values.approverPartyId, values.alternatePartyId].includes(values.subjectPartyId))
        denied("SELF_APPROVAL", "An employee's rule may not name them to decide their own requests")
    const reason = text(p.reason) || "Handed over from " + (people.personNames([fromPartyId])[fromPartyId] || fromPartyId)
    if ((ms(row.fromDate) ?? -Infinity) > now) {
        // a row not yet in effect names the new person in place, audited with the reason
        const changes = {approvalPolicyId: row.approvalPolicyId}
        for (const field of ["approverPartyId", "alternatePartyId"])
            if (values[field] !== (row[field] ?? null)) {
                changes[field] = values[field]
                changes[field + "_changeReason"] = reason
            }
        call("update#" + POLICY, changes)
    } else {
        call("update#" + POLICY, {approvalPolicyId: row.approvalPolicyId, thruDate: new Date(now), thruDate_changeReason: reason})
        call(
            "create#" + POLICY,
            Object.assign(values, {
                fromDate: new Date(now),
                thruDate: row.thruDate,
                changeReason: reason,
                createdByUserId: ec.user.userId
            })
        )
    }
    reroute(row.organizationPartyId, row.approvalKindEnumId)
    return {transferred: true}
}

// ===== the caller's own requests and the decisions waiting on them (design §3 SelfService MyRequests, MyTeam Decisions) =====
// find#MyRequests: the People requests the caller made (any kind, newest first; with openOnly those waiting), each with its
// state, who decides the step waiting (or that no one may yet) and a refusal's or return's reason. No supplied user or party is
// read: they are the caller's.
function findMyRequests(p) {
    if (!ec.user.userId) denied("PERMISSION_DENIED", "Your requests are not available")
    let query = find(APPROVAL).condition("requestedByUserId", ec.user.userId).condition("approvalKindEnumId", "in", peopleKinds())
    if (p.openOnly === true || p.openOnly === "true") query = query.condition("statusId", "ApvPending")
    const found = Array.from(query.orderBy(["-requestedDate", "-approvalId"]).limit(ownCap).list())
    const requests = found.map(approval => {
        const statusId = engine.statusOf(approval)
        const line = engine.lineOf(approval, statusId)
        delete line.message
        let nextText = ""
        let returnReason = ""
        if (statusId === "ApvPending") {
            const summary = engine.summaryOf(approval)
            const waiting = summary.steps.filter(step => step.stateText === "Waiting")
            nextText = !waiting.length
                ? ""
                : waiting.some(step => step.unresolved)
                  ? "No one may decide it yet"
                  : waiting.map(step => step.approverNames).join(", ")
        } else if (statusId === "ApvRefused" || statusId === "ApvReturned") {
            const closing = lib
                .rows("mantle.approval.ApprovalDecision", {approvalId: approval.approvalId})
                .filter(row => ["AdrRefused", "AdrReturned"].includes(row.decisionEnumId))
            closing.sort((a, b) => (ms(a.decisionDate) ?? 0) - (ms(b.decisionDate) ?? 0))
            returnReason = closing.length ? closing[closing.length - 1].reason || "" : ""
        }
        return Object.assign(line, {nextApproverText: nextText, returnReason})
    })
    return lib.pageList(requests, p, "requests")
}
// How many of the caller's own People requests wait (get#SelfService's count).
function openRequestCount() {
    if (!ec.user.userId) return 0
    return Array.from(
        find(APPROVAL)
            .condition({requestedByUserId: ec.user.userId, statusId: "ApvPending"})
            .condition("approvalKindEnumId", "in", peopleKinds())
            .limit(ownCap)
            .list()
    ).filter(approval => engine.statusOf(approval) === "ApvPending").length
}
// The People decisions waiting on the caller (find#DueWork, the Today source, MyTeam): the engine's inbox of People's kinds,
// derived from who may decide each waiting step now, newest first ({lines, truncated}: truncated when the inbox left waiting
// requests unread). Each line's title names the request as its notice does.
function waitingForPage(limit = 50) {
    if (
        !ec.user.userId ||
        !ec.user.userAccount?.partyId ||
        !decidePermissionsOfAnyKind.some(permission => lib.access.has(permission))
    )
        return {lines: [], truncated: false}
    const page = engine.inbox(limit, peopleKinds())
    const lines = page.lines
    const names = people.personNames(unique(lines.map(line => line.requestedByPartyId).filter(Boolean)))
    return {
        truncated: page.truncated,
        lines: lines.map(line => {
            const message = line.message || {}
            delete line.message
            return Object.assign(line, {
                title: "Approve " + (message.subjectText || line.summary.charAt(0).toLowerCase() + line.summary.slice(1)),
                organizationName: message.organizationName || "",
                payrollComponentId: message.payrollComponentId || null,
                requestedByName: names[line.requestedByPartyId] || ""
            })
        })
    }
}
const waitingFor = (limit = 50) => waitingForPage(limit).lines

// answer#ApprovalKind: People's hook (PeopleApprovalKinds.js)
const answerKind = p => hooks.answer(p)

const operations = {
    findPolicies,
    storePolicy,
    resolveApprovers,
    recordDecision,
    assignApprovalStep,
    findOwnedApprovals,
    transferApprovalOwner,
    findMyRequests,
    answerKind
}
function run(op, p) {
    if (!Object.hasOwn(operations, op)) throw new Error("Unknown approval operation " + op)
    return operations[op](p || {})
}
;({
    execute: run,
    request,
    retried,
    recordChanged,
    summary,
    keepWaiting,
    decisionsOf,
    decidedBy,
    contribute,
    contributorsOf,
    reroute,
    waitingFor,
    waitingForPage,
    // Recruiting.js: an opening is handed over as a rule is
    handsOver,
    peopleKinds,
    openRequestCount,
    previewRoute
})
