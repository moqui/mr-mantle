// People's lifecycle checklists and equipment return (mantle.humanres.PeopleServices find#Checklists, store#Checklist,
// store#ChecklistStep, start#Checklists, get#ChecklistTask, get#AssignedEquipment, get#EquipmentCustody, return#Equipment and
// complete#ReturnTasks; IronStone People design §4, §12 ChecklistTemplates, §13 WorkItemDetail and EquipmentDetail, Employee360's
// AssignedEquipment, PE-02; impl-people P7).
//
// A checklist template is a WorkEffort process (mantle.work.ProcessServices, WorkProcesses.js; MT-03's first part) whose policy is
// People's (WppPeopleChecklist, guarding nothing: its tasks stay ordinary tasks, completed by update#Task and set#TaskStatus from a
// screen or a phone): a root WorkEffort (a WetTask with purpose WepPrOrgMgmt and no documentation space, so it is no project in
// Projects' lists and WorkEffortPartyDocsUsers adds nobody), its steps, and People's facts (ChecklistTemplate: the employer, the
// lifecycle kind and the dates; ChecklistStep: the source link, visibility, protected flag and named assignee). HR readers of the
// employer read them (PEOPLE_HR_VIEW) and HR editors change them (PEOPLE_HR_EDIT).
//
// A hire, an applied transfer and an applied separation start the employer's templates of their kind after the change commits
// (Mantle's tx-commit rules, PeopleChecklists.secas.xml), each template on its own transaction, a failure logged by its employment
// and template and never undoing the change; a retry answers the checklist made (one per template and change). Each task is
// assigned by its step's role: the employee, their manager, the HR officer who made the change, or the step's named person for any
// other role. An offboarding checklist's tasks are protected (left out of the CalDAV Tasks collection, F22), and a separation adds
// one equipment return task per AssetPartyAssignment the person holds on its date, naming the assignment by a WorkEffortAssetAssign
// of the asset and a WorkEffortParty of the holder in the assignment's role (F60); the return is replace#AssetPartyAssignment to
// the receiving custodian after People's check (return#Equipment, F52), and Mantle's rule on the assignment's end
// (PeopleChecklist.eecas.xml) completes the open return tasks of that asset, holder and role, whoever ends it (Warehouse,
// Maintenance, People, F45). Every service checks the caller's People scope first and reads and writes with authorization off.
const people = ec.resource.script("component://mr-mantle/service/mantle/humanres/People.js")
const processes = () => ec.resource.script("component://mr-mantle/service/mantle/work/WorkProcesses.js")
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
// The rows of the work a page here keeps are written past the user's filters (uncheckedCall): it is of no organization, so none
// of the organization's people find it, and each service answers for the employer or the change first (hrScope, templateIn,
// appliedChange).
const {find, one, rows, denied, uncheckedCall, dateText} = lib
const {call} = ec.resource.script("component://mr-mantle/service/mantle/humanres/PeopleRecords.js")

const WORK = "mantle.work.effort.WorkEffort"
const TEMPLATE = "mantle.humanres.checklist.ChecklistTemplate"
const STEP = "mantle.humanres.checklist.ChecklistStep"
const RUN = "mantle.humanres.checklist.EmploymentChecklist"
const CHANGE = "mantle.humanres.employment.EmploymentChange"
const RELATIONSHIP = "mantle.party.PartyRelationship"
const CUSTODY = "mantle.product.asset.AssetPartyAssignment"
const ASSET_TASK = "mantle.work.effort.WorkEffortAssetAssign"
const PARTY = "mantle.work.effort.WorkEffortParty"
const policyId = "WppPeopleChecklist"
// the lifecycle kind a change starts
const kindOfChange = {EckHire: "ClkOnboarding", EckTransfer: "ClkTransfer", EckSeparation: "ClkOffboarding"}
const kindTexts = {ClkOnboarding: "Onboarding", ClkTransfer: "Transfer", ClkOffboarding: "Offboarding"}
const sourceLinkTexts = {ClsItAccess: "IT access", ClsEquipmentReturn: "Equipment return", ClsExitInterview: "Exit interview"}
const visibilityTexts = {ChvEmployee: "The employee sees it", ChvStaff: "Staff only"}
// the roles a step is assigned by: those People names, and any other for the step's named person
const roleTexts = {
    Employee: "The employee",
    Manager: "Their manager",
    HumanResourcesManager: "The HR officer",
    SysAdmin: "IT (a named person)",
    Assignee: "A named person"
}
const namedRoles = ["Employee", "Manager", "HumanResourcesManager"]
const openStatuses = ["WeInPlanning", "WeApproved", "WeInProgress", "WeOnHold"]
const DAY = 24 * 60 * 60 * 1000

const ms = lib.ms
const nowMs = () => ms(ec.user.nowTimestamp)
const {text, yes: truthy} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const stamp = millis => (millis == null ? null : new Date(millis))
const openAt = lib.active
const unique = people.unique

// ===== scope =====
function hrScope(edit, what) {
    const userScope = people.scopeOf()
    const caps = userScope.capabilities
    if (!caps.hrView || (edit && !caps.hrEdit))
        denied("PERMISSION_DENIED", what + (edit ? " needs PEOPLE_HR_VIEW and PEOPLE_HR_EDIT" : " needs PEOPLE_HR_VIEW"))
    return userScope
}
// A template of an employer in the caller's scope; refused alike when missing or outside (RECORD_UNAVAILABLE).
function templateIn(userScope, workEffortId) {
    const id = text(workEffortId)
    const row = id ? one(TEMPLATE, {workEffortId: id}) : null
    if (!row || !userScope.organizationPartyIds.includes(row.organizationPartyId))
        denied("RECORD_UNAVAILABLE", "Checklist " + id + " is not available")
    return row
}
// A checklist's process changed or instantiated by its own services (store#ProcessStep, instantiate#WorkProcess: WorkProcesses.js),
// asked as store#ChecklistStep asks: an HR editor of its employer, or of its organization or owner where no ChecklistTemplate
// names one.
function requireProcess(workEffortId) {
    const userScope = hrScope(true, "Changing a checklist")
    if (one(TEMPLATE, {workEffortId})) return void templateIn(userScope, workEffortId)
    const work = one(WORK, {workEffortId})
    if (!userScope.organizationPartyIds.includes(work?.organizationPartyId || work?.ownerPartyId))
        denied("RECORD_UNAVAILABLE", "Checklist " + workEffortId + " is not available")
}
// Whether the caller reads a person as HR: an employer in their scope employs or employed them (its leavers too).
const hrReads = (userScope, partyId) =>
    !!userScope.capabilities.hrView &&
    rows(RELATIONSHIP, {relationshipTypeEnumId: "PrtEmployee", fromPartyId: partyId}).some(row =>
        userScope.organizationPartyIds.includes(row.toPartyId)
    )

// ===== find#Checklists =====
// The templates of the employers in the caller's scope (organizationPartyId narrows; ended ones with includeEnded), each with its
// steps in effect (and the ended ones marked when asked).
function findChecklists(p) {
    const userScope = hrScope(false, "Reading checklists")
    let orgIds = userScope.organizationPartyIds
    if (text(p.organizationPartyId)) {
        people.requireOrganization(userScope, text(p.organizationPartyId))
        orgIds = [text(p.organizationPartyId)]
    }
    const at = nowMs()
    let query = find(TEMPLATE).condition("organizationPartyId", "in", orgIds.length ? orgIds : ["_NA_"])
    if (text(p.lifecycleKindEnumId)) query = query.condition("lifecycleKindEnumId", text(p.lifecycleKindEnumId))
    const templates = Array.from(query.list()).filter(row => truthy(p.includeEnded) || (ms(row.thruDate) ?? Infinity) > at)
    if (!templates.length) return {checklists: [], canEdit: !!userScope.capabilities.hrEdit}
    const roots = new Map(
        Array.from(
            find(WORK)
                .condition(
                    "workEffortId",
                    "in",
                    templates.map(row => row.workEffortId)
                )
                .list()
        ).map(row => [row.workEffortId, row])
    )
    const organizations = people.organizationNames(unique(templates.map(row => row.organizationPartyId)))
    const checklists = templates
        .map(row => {
            const root = roots.get(row.workEffortId) || {}
            const steps = stepsOf(row.workEffortId, at, truthy(p.includeEnded))
            return {
                workEffortId: row.workEffortId,
                workEffortName: root.workEffortName || row.workEffortId,
                description: root.description || "",
                organizationPartyId: row.organizationPartyId,
                organizationName: organizations[row.organizationPartyId] || row.organizationPartyId,
                lifecycleKindEnumId: row.lifecycleKindEnumId,
                kindText: kindTexts[row.lifecycleKindEnumId] || "",
                fromDateText: dateText(row.fromDate),
                thruDateText: dateText(row.thruDate),
                active: openAt(row, at),
                stateText: openAt(row, at)
                    ? "In use"
                    : (ms(row.fromDate) ?? 0) > at
                      ? "Starts " + dateText(row.fromDate)
                      : "Ended",
                stepCount: steps.filter(step => !step.ended).length,
                steps,
                revision: String(ms(root.lastUpdatedStamp) ?? "")
            }
        })
        .sort((a, b) => a.organizationName.localeCompare(b.organizationName) || a.workEffortName.localeCompare(b.workEffortName))
    return {checklists, canEdit: !!userScope.capabilities.hrEdit}
}
// A template's steps, by sequence: their names, policy (required, role, due offset) and People's facts.
function stepsOf(templateId, at, includeEnded) {
    const nodes = Array.from(find(WORK).condition("rootWorkEffortId", templateId).orderBy(["sequenceNum", "workEffortId"]).list())
    if (!nodes.length) return []
    const ids = nodes.map(row => row.workEffortId)
    const facts = new Map(Array.from(find(STEP).condition("workEffortId", "in", ids).list()).map(row => [row.workEffortId, row]))
    const policies = {}
    for (const row of Array.from(find("mantle.work.effort.WorkEffortStepPolicy").condition("workEffortId", "in", ids).list()))
        (policies[row.workEffortId] = policies[row.workEffortId] || []).push(row)
    const assignees = people.personNames(
        unique(
            Array.from(facts.values())
                .map(row => row.assigneePartyId)
                .filter(Boolean)
        )
    )
    const out = []
    for (const node of nodes) {
        const all = (policies[node.workEffortId] || []).sort((a, b) => ms(b.fromDate) - ms(a.fromDate))
        const {policy, selection} = processes().stepPeriod(node.workEffortId, all, at)
        const ended = !policy
        if (ended && !includeEnded) continue
        const shown = policy || all[0] || {}
        const fact = facts.get(node.workEffortId) || {}
        out.push({
            ...selection,
            workEffortId: node.workEffortId,
            workEffortName: node.workEffortName || node.workEffortId,
            description: node.description || "",
            sequenceNum: node.sequenceNum,
            isRequired: shown.isRequired || "Y",
            requiredText: shown.isRequired === "N" ? "Optional" : "Required",
            roleTypeId: shown.roleTypeId || "",
            roleText: roleTexts[shown.roleTypeId] || shown.roleTypeId || "Unassigned",
            dueOffsetDays: shown.dueOffsetDays ?? null,
            dueText:
                shown.dueOffsetDays == null
                    ? ""
                    : Number(shown.dueOffsetDays) === 0
                      ? "On the day"
                      : Math.abs(Number(shown.dueOffsetDays)) +
                        (Math.abs(Number(shown.dueOffsetDays)) === 1 ? " day " : " days ") +
                        (Number(shown.dueOffsetDays) < 0 ? "before" : "after"),
            sourceLinkEnumId: fact.sourceLinkEnumId || "",
            sourceLinkText: sourceLinkTexts[fact.sourceLinkEnumId] || "",
            visibilityEnumId: fact.visibilityEnumId || "ChvStaff",
            visibilityText: visibilityTexts[fact.visibilityEnumId || "ChvStaff"],
            isProtected: fact.isProtected === "Y" ? "Y" : "N",
            assigneePartyId: fact.assigneePartyId || "",
            assigneeName: fact.assigneePartyId ? assignees[fact.assigneePartyId] || fact.assigneePartyId : "",
            ended
        })
    }
    return out
}

// ===== store#Checklist and store#ChecklistStep =====
// A template new (an employer in scope, its lifecycle kind and name: the root WorkEffort, People's policy and the template row)
// or changed (its name and description), or ended (end: from now, never deleted; its checklists started stay).
function storeChecklist(p) {
    const userScope = hrScope(true, "Changing a checklist")
    const at = nowMs()
    const id = text(p.workEffortId)
    if (id) {
        const row = templateIn(userScope, id)
        const root = one(WORK, {workEffortId: id})
        if (text(p.expectedRevision) && text(p.expectedRevision) !== String(ms(root.lastUpdatedStamp) ?? ""))
            denied("REVISION_CHANGED", "This checklist changed since you read it; open it again")
        if (truthy(p.end)) {
            if ((ms(row.thruDate) ?? Infinity) > at) {
                call("update#" + TEMPLATE, {workEffortId: id, thruDate: stamp(at), thruDate_changeReason: text(p.reason) || null})
                const policy = processes().processPolicyOf(id, at)
                if (policy)
                    uncheckedCall("update#mantle.work.effort.WorkEffortProcessPolicy", {
                        workEffortId: id,
                        thruDate: stamp(at)
                    })
            }
            return {workEffortId: id, ended: true}
        }
        const fields = {workEffortId: id}
        if (p.workEffortName != null) {
            if (!text(p.workEffortName)) denied("NAME_REQUIRED", "Name the checklist")
            fields.workEffortName = text(p.workEffortName)
        }
        if (p.description != null) fields.description = text(p.description) || null
        if (Object.keys(fields).length > 1) uncheckedCall("update#" + WORK, fields)
        return {workEffortId: id, ended: false}
    }
    const organizationPartyId = text(p.organizationPartyId)
    if (!organizationPartyId) denied("ORGANIZATION_REQUIRED", "Choose the employer")
    people.requireOrganization(userScope, organizationPartyId)
    const kind = text(p.lifecycleKindEnumId)
    if (!Object.hasOwn(kindTexts, kind)) denied("KIND_INVALID", "Choose onboarding, transfer or offboarding")
    const name = text(p.workEffortName)
    if (!name) denied("NAME_REQUIRED", "Name the checklist")
    const workEffortId = uncheckedCall("create#" + WORK, {
        workEffortTypeEnumId: "WetTask",
        purposeEnumId: "WepPrOrgMgmt",
        isTemplate: "Y",
        statusId: "WeInPlanning",
        // no owner: an owning organization makes work visible to everyone of it (get#RecordLinkInfo); the template row names the
        // employer (P7 review)
        workEffortName: name,
        description: text(p.description) || null
    }).workEffortId
    uncheckedCall("create#mantle.work.effort.WorkEffortProcessPolicy", {
        workEffortId,
        fromDate: stamp(at),
        processPolicyEnumId: policyId,
        guardsExecution: "N"
    })
    call("create#" + TEMPLATE, {workEffortId, organizationPartyId, lifecycleKindEnumId: kind, fromDate: stamp(at)})
    return {workEffortId, ended: false}
}
// A step of a template in scope, new or changed (store#ProcessStep's fields and People's facts), or ended. A role People does not
// name needs the named person (ASSIGNEE_REQUIRED), one employed by the template's employer now (ASSIGNEE_OUTSIDE).
function storeChecklistStep(p) {
    const userScope = hrScope(true, "Changing a checklist")
    const template = templateIn(userScope, p.templateWorkEffortId)
    const stepId = text(p.workEffortId)
    const selection = {
        workEffortStepPolicyId: p.workEffortStepPolicyId,
        expectedRevision: p.expectedRevision, scheduleRevision: p.scheduleRevision, changeReason: p.changeReason
    }
    if (stepId && one(WORK, {workEffortId: stepId})?.rootWorkEffortId !== template.workEffortId)
        denied("RECORD_UNAVAILABLE", "Step " + stepId + " is not a step of this checklist")
    if (truthy(p.end)) return processes().storeStep({...selection, rootWorkEffortId: template.workEffortId, workEffortId: stepId, end: true})
    const roleTypeId = p.roleTypeId == null ? null : text(p.roleTypeId)
    if (roleTypeId && !Object.hasOwn(roleTexts, roleTypeId)) denied("VALUE_INVALID", "Choose who does the step")
    const fact = stepId ? one(STEP, {workEffortId: stepId}) : null
    const assigneePartyId = p.assigneePartyId != null ? text(p.assigneePartyId) || null : fact?.assigneePartyId || null
    const role = roleTypeId ?? (stepId ? processes().stepPolicyOf(stepId)?.roleTypeId || null : null)
    if (role && !namedRoles.includes(role)) {
        if (!assigneePartyId) denied("ASSIGNEE_REQUIRED", "Name the person who does this step")
        const employed = people.employersOfParties([assigneePartyId], null)[assigneePartyId] || []
        if (!employed.includes(template.organizationPartyId))
            denied("ASSIGNEE_OUTSIDE", "The person is not employed by the checklist's employer")
    }
    const sourceLinkEnumId = p.sourceLinkEnumId != null ? text(p.sourceLinkEnumId) || null : fact?.sourceLinkEnumId || null
    if (sourceLinkEnumId && !Object.hasOwn(sourceLinkTexts, sourceLinkEnumId))
        denied("VALUE_INVALID", "Choose what the step links to")
    const visibilityEnumId =
        p.visibilityEnumId != null ? text(p.visibilityEnumId) || "ChvStaff" : fact?.visibilityEnumId || "ChvStaff"
    if (!Object.hasOwn(visibilityTexts, visibilityEnumId)) denied("VALUE_INVALID", "Choose who sees the step")
    const stored = processes().storeStep({
        ...selection,
        rootWorkEffortId: template.workEffortId,
        workEffortId: stepId || null,
        workEffortName: p.workEffortName,
        purposeEnumId: "WepTask",
        description: p.description,
        sequenceNum: p.sequenceNum,
        isRequired: p.isRequired,
        roleTypeId: roleTypeId,
        dueOffsetDays: p.dueOffsetDays
    })
    const values = {
        workEffortId: stored.workEffortId,
        sourceLinkEnumId,
        visibilityEnumId,
        isProtected: p.isProtected != null ? (truthy(p.isProtected) ? "Y" : "N") : fact?.isProtected || "N",
        assigneePartyId: role && !namedRoles.includes(role) ? assigneePartyId : null
    }
    call((fact ? "update#" : "create#") + STEP, values)
    return stored
}

// ===== start#Checklists =====
// The checklists of an applied change (a hire, a transfer, a separation), each template of its employer and kind in use now on its
// own transaction, and a separation's equipment return; a failure is logged by employment and template and the rest go on. The
// change's own record decides: its caller needs no permission (a manager whose approval applied a transfer starts its checklist).
function startChecklists(p) {
    const change = appliedChange(p.employmentChangeId)
    if (!change) return {started: 0, failed: 0}
    const kind = kindOfChange[change.changeKindEnumId]
    if (!kind) return {started: 0, failed: 0}
    const at = nowMs()
    const templates = rows(TEMPLATE, {organizationPartyId: change.organizationPartyId, lifecycleKindEnumId: kind}).filter(row =>
        openAt(row, at)
    )
    let started = 0
    let failed = 0
    const each = (label, service, parameters) => {
        ec.message.pushErrors()
        try {
            ec.service.sync().name(service).parameters(parameters).requireNewTransaction(true).disableAuthz().call()
            if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
            started++
        } catch (error) {
            failed++
            ec.logger.error(
                "The " +
                    label +
                    " of employment " +
                    change.partyRelationshipId +
                    " (change " +
                    change.employmentChangeId +
                    ") was not started: " +
                    error.message
            )
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
    for (const template of templates)
        each("checklist " + template.workEffortId, "mantle.humanres.PeopleServices.start#Checklist", {
            employmentChangeId: change.employmentChangeId,
            templateWorkEffortId: template.workEffortId
        })
    if (kind === "ClkOffboarding")
        each("equipment return", "mantle.humanres.PeopleServices.start#EquipmentReturn", {
            employmentChangeId: change.employmentChangeId
        })
    return {started, failed}
}
// The work's owner cleared (a template written with its employer as owner, as the demo's are).
function clearOwners(workEffortIds) {
    if (!workEffortIds.length) return
    for (const row of Array.from(
        find(WORK).condition("workEffortId", "in", workEffortIds).condition("ownerPartyId", "is-not-null", null).list()
    ))
        uncheckedCall("update#" + WORK, {workEffortId: row.workEffortId, ownerPartyId: null})
}
function appliedChange(employmentChangeId) {
    const change = text(employmentChangeId) ? one(CHANGE, {employmentChangeId: text(employmentChangeId)}) : null
    return change && change.statusId === "EchApplied" ? change : null
}
// The parties of a change's roles: the employee, their manager at the employer on the change's date (a separation's: the manager
// of the assignment it ended, the instant before its date; the user's call, Nov 11) and the HR officer who asked for it.
function roleParties(change) {
    const effective = ms(change.effectiveDate) ?? nowMs()
    const at = change.changeKindEnumId === "EckSeparation" ? effective - 1 : effective
    const assigned = people.assignmentsAt([change.partyId], at)[change.organizationPartyId + "/" + change.partyId]
    const manager =
        assigned?.managerPartyId ||
        people
            .linesOf({reportPartyIds: [change.partyId]}, at)
            .find(line => line.organizationPartyIds.includes(change.organizationPartyId))?.managerPartyId ||
        null
    const requester = change.requestedByUserId ? one("moqui.security.UserAccount", {userId: change.requestedByUserId}) : null
    return {
        Employee: change.partyId,
        Manager: manager !== change.partyId ? manager : null,
        HumanResourcesManager: requester?.partyId || null
    }
}
// One template's checklist for a change (in its own transaction, start#Checklists'): the template's tree instantiated (People's
// policy, the key of the change and template answering a retry), its root named for the person, People's step facts copied to
// each task (protected for offboarding), the IT task linked to the change's access request and the checklist recorded.
function startChecklist(p) {
    const change = appliedChange(p.employmentChangeId)
    const template = text(p.templateWorkEffortId) ? one(TEMPLATE, {workEffortId: text(p.templateWorkEffortId)}) : null
    if (!change || !template || template.organizationPartyId !== change.organizationPartyId)
        denied("RECORD_UNAVAILABLE", "The checklist is not available for this change")
    if (template.lifecycleKindEnumId !== kindOfChange[change.changeKindEnumId])
        denied("KIND_INVALID", "The checklist is not of this change's kind")
    const done = rows(RUN, {employmentChangeId: change.employmentChangeId, templateWorkEffortId: template.workEffortId})[0]
    if (done) return {workEffortId: done.workEffortId, repeated: true}
    const root = one(WORK, {workEffortId: template.workEffortId})
    const personName = people.personNames([change.partyId])[change.partyId] || change.partyId
    const parties = roleParties(change)
    const facts = new Map(
        Array.from(
            find(STEP)
                .condition(
                    "workEffortId",
                    "in",
                    rows(WORK, {rootWorkEffortId: template.workEffortId})
                        .map(row => row.workEffortId)
                        .concat(["_NA_"])
                )
                .list()
        ).map(row => [row.workEffortId, row])
    )
    // a role People does not name takes the step's named person: per step, so the copy assigns each by its template step
    const made = processes().instantiate({
        templateWorkEffortId: template.workEffortId,
        operationKey: "checklist-" + change.employmentChangeId + "-" + template.workEffortId,
        startDate: change.effectiveDate,
        roleParties: parties,
        rootFields: {
            workEffortName: (root.workEffortName || kindTexts[template.lifecycleKindEnumId]) + ": " + personName
        }
    })
    // a checklist's work has no owner, whatever its template has: an owning organization would make it visible to everyone of the
    // employer (get#RecordLinkInfo's work effort rule); its people and People's own rules read it (P7 review)
    clearOwners(Object.values(made.idMap || {}))
    const protectedKind = template.lifecycleKindEnumId === "ClkOffboarding"
    for (const [templateStepId, taskId] of Object.entries(made.idMap || {})) {
        if (templateStepId === template.workEffortId) continue
        const fact = facts.get(templateStepId) || {}
        call("create#" + STEP, {
            workEffortId: taskId,
            sourceLinkEnumId: fact.sourceLinkEnumId || null,
            visibilityEnumId: fact.visibilityEnumId || "ChvStaff",
            isProtected: protectedKind || fact.isProtected === "Y" ? "Y" : "N",
            userLifecycleOperationId: fact.sourceLinkEnumId === "ClsItAccess" ? change.accessOperationId || null : null
        })
        const role = processes().stepPolicyOf(taskId)?.roleTypeId
        if (role && !namedRoles.includes(role) && fact.assigneePartyId)
            uncheckedCall("create#" + PARTY, {
                workEffortId: taskId,
                partyId: fact.assigneePartyId,
                roleTypeId: "Assignee",
                fromDate: ec.user.nowTimestamp,
                statusId: "WeptAssigned"
            })
    }
    call("create#" + RUN, {
        workEffortId: made.workEffortId,
        partyRelationshipId: change.partyRelationshipId,
        partyId: change.partyId,
        organizationPartyId: change.organizationPartyId,
        employmentChangeId: change.employmentChangeId,
        templateWorkEffortId: template.workEffortId,
        lifecycleKindEnumId: template.lifecycleKindEnumId,
        startedDate: ec.user.nowTimestamp
    })
    return {workEffortId: made.workEffortId, repeated: false}
}
// A separation's equipment return (its own transaction): one task per AssetPartyAssignment the person holds from the employer
// (holdingsAt) on the separation's date, under a root of its own (People's policy, protected, due on the date, assigned to the
// leaver's manager of that employment, from its assignment, else the HR officer who asked for the separation; the user's call,
// Nov 11), each naming its assignment by a WorkEffortAssetAssign of the asset and a WorkEffortParty of the holder in the
// assignment's role. An assignment with an open return task already is left (a retry makes none again).
function startEquipmentReturn(p) {
    const change = appliedChange(p.employmentChangeId)
    if (!change || change.changeKindEnumId !== "EckSeparation") denied("RECORD_UNAVAILABLE", "The separation is not available")
    const at = ms(change.effectiveDate) ?? nowMs()
    const held = holdingsAt(
        [change.organizationPartyId],
        rows(CUSTODY, {partyId: change.partyId}).filter(
            row => (ms(row.thruDate) ?? Infinity) > at && (ms(row.fromDate) ?? -Infinity) <= Math.max(at, nowMs())
        )
    )
    const pending = held.filter(row => !openReturnTasks(row.assetId, row.partyId, row.roleTypeId).length)
    if (!pending.length) return {workEffortId: null, taskCount: 0}
    const personName = people.personNames([change.partyId])[change.partyId] || change.partyId
    const parties = roleParties(change)
    const receiver = parties.Manager || parties.HumanResourcesManager
    let rootId = rows(RUN, {employmentChangeId: change.employmentChangeId}).find(row => !row.templateWorkEffortId)?.workEffortId
    if (!rootId) {
        rootId = uncheckedCall("create#" + WORK, {
            workEffortTypeEnumId: "WetTask",
            purposeEnumId: "WepPrOrgMgmt",
            statusId: "WeInPlanning",
            resolutionEnumId: "WerUnresolved",
            workEffortName: "Equipment return: " + personName,
            estimatedCompletionDate: stamp(at)
        }).workEffortId
        uncheckedCall("create#mantle.work.effort.WorkEffortProcessPolicy", {
            workEffortId: rootId,
            fromDate: ec.user.nowTimestamp,
            processPolicyEnumId: policyId,
            guardsExecution: "N",
            operationKey: "equipment-return-" + change.employmentChangeId
        })
        call("create#" + RUN, {
            workEffortId: rootId,
            partyRelationshipId: change.partyRelationshipId,
            partyId: change.partyId,
            organizationPartyId: change.organizationPartyId,
            employmentChangeId: change.employmentChangeId,
            lifecycleKindEnumId: "ClkOffboarding",
            startedDate: ec.user.nowTimestamp
        })
    }
    const assets = new Map(
        Array.from(
            find("mantle.product.asset.Asset")
                .condition("assetId", "in", unique(pending.map(row => row.assetId)))
                .list()
        ).map(row => [row.assetId, row])
    )
    for (const assignment of pending) {
        const asset = assets.get(assignment.assetId) || {}
        const taskId = uncheckedCall("create#" + WORK, {
            workEffortTypeEnumId: "WetTask",
            purposeEnumId: "WepTask",
            statusId: "WeInPlanning",
            resolutionEnumId: "WerUnresolved",
            parentWorkEffortId: rootId,
            rootWorkEffortId: rootId,
            workEffortName: "Return " + (asset.assetName || assignment.assetId),
            description:
                "Return " +
                (asset.assetName || assignment.assetId) +
                (asset.serialNumber ? " (serial " + asset.serialNumber + ")" : "") +
                " from " +
                personName,
            estimatedCompletionDate: stamp(at)
        }).workEffortId
        uncheckedCall("create#" + ASSET_TASK, {
            workEffortId: taskId,
            assetId: assignment.assetId,
            fromDate: ec.user.nowTimestamp,
            statusId: "WeaaAssigned"
        })
        uncheckedCall("create#" + PARTY, {
            workEffortId: taskId,
            partyId: assignment.partyId,
            roleTypeId: assignment.roleTypeId,
            fromDate: ec.user.nowTimestamp
        })
        if (receiver)
            uncheckedCall("create#" + PARTY, {
                workEffortId: taskId,
                partyId: receiver,
                roleTypeId: "Assignee",
                fromDate: ec.user.nowTimestamp,
                statusId: "WeptAssigned"
            })
        call("create#" + STEP, {
            workEffortId: taskId,
            sourceLinkEnumId: "ClsEquipmentReturn",
            visibilityEnumId: "ChvStaff",
            isProtected: "Y"
        })
    }
    return {workEffortId: rootId, taskCount: pending.length}
}
// The open return tasks of an assignment: open tasks with the equipment return link, a WorkEffortAssetAssign of the asset and a
// WorkEffortParty of the holder in the role.
function openReturnTasks(assetId, partyId, roleTypeId) {
    const byAsset = rows(ASSET_TASK, {assetId}).map(row => row.workEffortId)
    if (!byAsset.length) return []
    const holderOf = new Set(
        Array.from(find(PARTY).condition("workEffortId", "in", byAsset).condition({partyId, roleTypeId}).list()).map(
            row => row.workEffortId
        )
    )
    const linked = Array.from(holderOf)
    if (!linked.length) return []
    const returns = new Set(
        Array.from(
            find(STEP).condition("workEffortId", "in", linked).condition("sourceLinkEnumId", "ClsEquipmentReturn").list()
        ).map(row => row.workEffortId)
    )
    if (!returns.size) return []
    return Array.from(
        find(WORK).condition("workEffortId", "in", Array.from(returns)).condition("statusId", "in", openStatuses).list()
    ).map(row => row.workEffortId)
}
// complete#ReturnTasks (Mantle's rule on an AssetPartyAssignment ended, whoever ends it): the open return tasks of the asset,
// holder and role completed through set#TaskStatus, each in a transaction and error frame of its own, so a task that cannot be
// completed never marks the custody change's transaction for rollback nor touches its caller's messages (P7 review). As the
// system: the task is of no organization, so who ends the holding (Warehouse, Maintenance, People) need not find it. Never
// refuses: a failure is logged by task and the custody change stands.
function completeReturnTasks(p) {
    let completed = 0
    let taskIds = []
    try {
        taskIds = openReturnTasks(text(p.assetId), text(p.partyId), text(p.roleTypeId))
    } catch (error) {
        ec.logger.error("The return tasks of asset " + p.assetId + " held by " + p.partyId + " were not read: " + error.message)
    }
    for (const workEffortId of taskIds) {
        try {
            ec.artifactExecution.runAsSystem(() =>
                lib.probe("mantle.work.TaskServices.set#TaskStatus", {workEffortId, statusId: "WeComplete"})
            )
            completed++
        } catch (error) {
            ec.logger.error(
                "The return task " +
                    workEffortId +
                    " of asset " +
                    p.assetId +
                    " held by " +
                    p.partyId +
                    " was not completed: " +
                    error.message
            )
        }
    }
    return {completed}
}

// ===== get#ChecklistTask: People's context of a task (WorkItemDetail's People mount) =====
// A checklist task (or an equipment return) the caller may open under People: one of its parties, an HR reader of the
// employment's employer, or the employee when the step is visible to them. Its employment, person and checklist by name, what it
// links to (the equipment, the Admin outcome of the IT access request) and the next steps the caller reads; none for anyone else,
// alike when missing (RECORD_UNAVAILABLE). Never pay or a case's text.
function getChecklistTask(p) {
    const userScope = people.scopeOf()
    const workEffortId = text(p.workEffortId)
    const task = workEffortId ? one(WORK, {workEffortId}) : null
    const run = task ? one(RUN, {workEffortId: task.rootWorkEffortId || task.workEffortId}) : null
    const unavailable = () => denied("RECORD_UNAVAILABLE", "Task " + workEffortId + " is not available in People")
    if (!task || !run) unavailable()
    const fact = one(STEP, {workEffortId}) || {}
    const partyId = ec.user.userAccount?.partyId || null
    const isParty = isTaskParty(fact, workEffortId, partyId)
    const hr = !!userScope.capabilities.hrView && userScope.organizationPartyIds.includes(run.organizationPartyId)
    // the task's own people, HR, and the employee for a step they see: the same for the task opened and those listed with it
    const reads = (stepFact, taskId) =>
        hr || isTaskParty(stepFact, taskId, partyId) || (partyId === run.partyId && stepFact.visibilityEnumId === "ChvEmployee")
    if (!reads(fact, workEffortId)) unavailable()
    const checklistRoot = one(WORK, {workEffortId: run.workEffortId})
    const status = task.statusId ? one("moqui.basic.StatusItem", {statusId: task.statusId}) : null
    const out = {
        workEffortId,
        workEffortName: task.workEffortName || workEffortId,
        statusText: status?.description || "",
        dueText: dateText(task.estimatedCompletionDate),
        partyId: hr ? run.partyId : null,
        personName: people.personNames([run.partyId])[run.partyId] || "",
        organizationName: people.organizationNames([run.organizationPartyId])[run.organizationPartyId] || "",
        checklistName: checklistRoot?.workEffortName || "",
        kindText: kindTexts[run.lifecycleKindEnumId] || "",
        sourceLinkEnumId: fact.sourceLinkEnumId || "",
        sourceLinkText: sourceLinkTexts[fact.sourceLinkEnumId] || "",
        isProtected: fact.isProtected === "Y",
        canReadEmployee: hr,
        equipment: null,
        access: null,
        siblings: []
    }
    if (fact.sourceLinkEnumId === "ClsEquipmentReturn") {
        const assigned = rows(ASSET_TASK, {workEffortId})[0]
        const asset = assigned ? one("mantle.product.asset.Asset", {assetId: assigned.assetId}) : null
        if (asset)
            out.equipment = {
                assetId: asset.assetId,
                assetName: asset.assetName || asset.assetId,
                serialNumber: asset.serialNumber || ""
            }
    }
    if (fact.sourceLinkEnumId === "ClsItAccess") {
        const change = one(CHANGE, {employmentChangeId: run.employmentChangeId}) || {}
        const operationId = fact.userLifecycleOperationId || change.accessOperationId || null
        const operation = operationId ? one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: operationId}) : null
        const steps = operation ? rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId}) : []
        const stepNames = {
            UlstDone: "Done",
            UlstWaiting: "Waiting",
            UlstFailed: "Failed",
            UlstSkipped: "Skipped",
            UlstScheduled: "On the date"
        }
        out.access = operation
            ? {
                  operationId,
                  statusText:
                      {UlopCompleted: "Completed", UlopScheduled: "Scheduled", UlopAttention: "Needs attention"}[
                          operation.statusId
                      ] || operation.statusId,
                  // things of the leaver's by their kind alone, each kind once
                  stepsText: Array.from(
                      new Set(
                          steps
                              .sort((a, b) => Number(a.stepSeqId) - Number(b.stepSeqId))
                              .map(
                                  step =>
                                      (step.title || step.stepKind) +
                                      ": " +
                                      (step.statusId === "UlstWaiting" && step.reasonCode === "OPERATOR_REQUIRED"
                                          ? "waiting for an identity operator"
                                          : step.statusId === "UlstFailed" &&
                                              ["IDENTITY_PRIVILEGED", "IDENTITY_GLOBAL"].includes(step.reasonCode)
                                            ? "waiting for an operator who may act on the account"
                                            : (stepNames[step.statusId] || step.statusId).toLowerCase())
                              )
                      )
                  ).join("; ")
              }
            : {
                  operationId: null,
                  statusText: change.accessRequestFailure
                      ? "Not requested: " + change.accessRequestFailure
                      : change.accessRequested === "Y"
                        ? "Requested, not recorded yet"
                        : "No account was asked for",
                  stepsText: ""
              }
    }
    // P16 review: the exit interview, a form of that purpose answered once on the task (exitInterviewOf)
    if (fact.sourceLinkEnumId === "ClsExitInterview") out.exitInterview = exitInterviewOf(run, workEffortId, isParty, hr)
    // the checklist's other tasks the caller reads, for the next step
    const others = Array.from(
        find(WORK).condition("rootWorkEffortId", run.workEffortId).orderBy(["sequenceNum", "workEffortId"]).list()
    ).filter(row => row.workEffortId !== workEffortId)
    const facts = new Map(
        (others.length
            ? Array.from(find(STEP).condition("workEffortId", "in", others.map(row => row.workEffortId)).list())
            : []
        ).map(row => [row.workEffortId, row])
    )
    out.siblings = others
        .filter(row => reads(facts.get(row.workEffortId) || {}, row.workEffortId))
        .slice(0, 30)
        .map(row => ({
            workEffortId: row.workEffortId,
            workEffortName: row.workEffortName || row.workEffortId,
            done: !openStatuses.includes(row.statusId)
        }))
    return out
}

// Whether a person is one of a task's current people: a protected task (offboarding, an equipment return) is reached only by a
// current assignee who is not the person it is about (hiddenTaskIds): never by the holder of a return task's equipment, a party of
// it in the holding's role (P7 review, F22).
function isTaskParty(fact, workEffortId, partyId) {
    if (!partyId) return false
    return fact.isProtected === "Y"
        ? !hiddenTaskIds([workEffortId], partyId).length
        : rows(PARTY, {workEffortId, partyId}).some(row => (ms(row.thruDate) ?? Infinity) > nowMs())
}

// ===== the exit interview (P7's link kind ClsExitInterview; impl-people P16 review) =====
// A checklist step that links an exit interview is answered on its task with a form of the exit interview purpose (DbfpExitInterview,
// mantle.party.FormDefinitions; built under People's Forms): the employer's only published one, or the one already answered. One of
// the task's people (whoever holds the interview, or the leaver when the step is theirs) records the leaver's answers once, kept as a
// FormInvitation naming the leaver and the task with no link (the purpose admits no publication); the answers are read by the
// task's people and the employer's HR readers (the purpose's PEOPLE_HR_VIEW), never through another app nor the framework's
// get#FormResponse.
const EXIT_PURPOSE = "DbfpExitInterview"
const INVITATION = "mantle.party.FormInvitation"
const forms = () => ec.resource.script("component://mr-mantle/service/mantle/party/FormDefinitions.js")
const exitKey = workEffortId => "exit:" + workEffortId
function exitForm(organizationPartyId) {
    try {
        return forms().publishedFormFor(EXIT_PURPOSE, organizationPartyId)
    } catch (error) {
        return null
    }
}
function exitInterviewOf(run, workEffortId, isParty, hr) {
    const invitation = one(INVITATION, {invitationKey: exitKey(workEffortId)})
    const answered = !!invitation?.formResponseId
    const formId = invitation?.formId || exitForm(run.organizationPartyId)
    let answers = []
    if (answered && (isParty || hr)) {
        const response = one("moqui.screen.form.FormResponse", {formResponseId: invitation.formResponseId})
        const responseMap = forms().answerMapOf(invitation.formResponseId)
        answers = response ? forms().answersOf(invitation.formId, response.responseDate, responseMap) : []
    }
    return {
        formId: formId || null,
        answered,
        canAnswer: isParty && !answered && !!formId,
        stateText: answered
            ? "Recorded " + dateText(invitation.responseDate)
            : formId
              ? "Not recorded yet"
              : "No exit interview form: publish one under People settings, Forms",
        answers
    }
}
// submit#ExitInterview: one of the task's people records the leaver's exit interview on a task whose step links one, once
// (ALREADY_ANSWERED), with the employer's published exit interview form (FORM_REQUIRED for none or several), the values checked
// against it (FORM_VALUES_INVALID). Anyone else, and a task of no such step, is refused alike (RECORD_UNAVAILABLE).
function submitExitInterview(p) {
    const workEffortId = text(p.workEffortId)
    const task = workEffortId ? one(WORK, {workEffortId}) : null
    const run = task ? one(RUN, {workEffortId: task.rootWorkEffortId || task.workEffortId}) : null
    const fact = task ? one(STEP, {workEffortId}) : null
    const partyId = ec.user.userAccount?.partyId || null
    if (!run || fact?.sourceLinkEnumId !== "ClsExitInterview" || !isTaskParty(fact, workEffortId, partyId))
        denied("RECORD_UNAVAILABLE", "Task " + workEffortId + " is not available in People")
    const key = exitKey(workEffortId)
    const earlier = find(INVITATION, {invitationKey: key}).forUpdate(true).one()
    if (earlier?.formResponseId) denied("ALREADY_ANSWERED", "The exit interview was recorded " + dateText(earlier.responseDate))
    const formId = earlier?.formId || exitForm(run.organizationPartyId)
    if (!formId) denied("FORM_REQUIRED", "Publish one exit interview form of the employer under People settings, Forms")
    const values = typeof p.values === "string" ? lib.json(p.values, {}) : Object.assign({}, p.values || {})
    const formResponseId = forms().recordAnswer(formId, values)
    const answered = {formResponseId, responseDate: ec.user.nowTimestamp, statusId: "FinResponded"}
    // one of the task's people may work for another organization than the leaver's
    if (earlier) uncheckedCall("update#" + INVITATION, Object.assign({formInvitationId: earlier.formInvitationId}, answered))
    else
        uncheckedCall(
            "create#" + INVITATION,
            Object.assign(
                {
                    formId,
                    organizationPartyId: run.organizationPartyId,
                    partyId: run.partyId,
                    contactPartyId: partyId,
                    contextRecordEntityName: run.partyRelationshipId ? RELATIONSHIP : null,
                    contextRecordId: run.partyRelationshipId || null,
                    recordEntityName: WORK,
                    recordId: workEffortId,
                    invitationKey: key,
                    createdDate: ec.user.nowTimestamp
                },
                answered
            )
        )
    return {workEffortId, formResponseId}
}

// ===== equipment =====
// The holdings (AssetPartyAssignment rows) that are the organizations' to read and to take back: those of a person they employ or
// employed (a leaver's unreturned equipment too), of equipment one of them owns; and of equipment that is no other employer's of the
// person (shared, leased or a parent's), a holding that began before the person left them. What a person holds from another
// employer is that employer's.
const ownerOf = asset => (asset.ownerPartyId && asset.ownerPartyId !== "_NA_" ? asset.ownerPartyId : null)
function holdingsAt(organizationPartyIds, holdings) {
    const organizationIds = Array.from(organizationPartyIds || [])
    if (!organizationIds.length || !holdings.length) return []
    const owners = new Map(
        Array.from(
            find("mantle.product.asset.Asset")
                .condition("assetId", "in", unique(holdings.map(row => row.assetId)))
                .selectField(["assetId", "ownerPartyId"])
                .list()
        ).map(row => [row.assetId, ownerOf(row)])
    )
    const employments = Array.from(
        people
            .employmentFind()
            .condition("fromPartyId", "in", unique(holdings.map(row => row.partyId)))
            .list()
    )
    return holdings.filter(holding => {
        const theirs = employments.filter(row => row.fromPartyId === holding.partyId)
        const here = theirs.filter(row => organizationIds.includes(row.toPartyId))
        const ownerPartyId = owners.get(holding.assetId)
        if (organizationIds.includes(ownerPartyId)) return here.length > 0
        if (ownerPartyId && theirs.some(row => row.toPartyId === ownerPartyId)) return false
        const began = ms(holding.fromDate) ?? -Infinity
        return here.some(row => began < (ms(row.thruDate) ?? Infinity))
    })
}
const hrHoldings = (userScope, holdings) =>
    userScope.capabilities.hrView ? holdingsAt(userScope.organizationPartyIds, holdings) : []
// get#AssignedEquipment: the equipment a person holds now (current AssetPartyAssignment rows), for the person themselves (all of
// it) or an HR reader of an employer of theirs (what they hold from it, hrHoldings); refused alike when missing or outside
// (RECORD_UNAVAILABLE). No cost.
function getAssignedEquipment(p) {
    const userScope = people.scopeOf()
    const partyId = text(p.partyId)
    const self = !!partyId && partyId === userScope.partyId && !!userScope.capabilities.self
    if (!partyId || (!self && !hrReads(userScope, partyId))) {
        // P23 review (F10): Employee360 asks for every viewer, and a viewer who reads no equipment (payroll, a manager) is answered
        // none rather than a refusal logged on every render
        if (p.checkOnly === true || p.checkOnly === "true") return {equipmentList: null, canReturn: false}
        denied("RECORD_UNAVAILABLE", "Person " + partyId + " is not available")
    }
    const at = nowMs()
    const held = rows(CUSTODY, {partyId}).filter(row => openAt(row, at))
    return {
        equipmentList: equipmentRows(self ? held : hrHoldings(userScope, held)),
        canReturn: !!userScope.capabilities.hrEdit && hrReads(userScope, partyId)
    }
}
function equipmentRows(assignments) {
    if (!assignments.length) return []
    const assets = new Map(
        Array.from(
            find("mantle.product.asset.Asset")
                .condition("assetId", "in", unique(assignments.map(row => row.assetId)))
                .list()
        ).map(row => [row.assetId, row])
    )
    const products = new Map(
        Array.from(
            find("mantle.product.Product")
                .condition(
                    "productId",
                    "in",
                    unique(
                        Array.from(assets.values())
                            .map(row => row.productId)
                            .filter(Boolean)
                    ).concat(["_NA_"])
                )
                .list()
        ).map(row => [row.productId, row])
    )
    const roles = new Map(
        Array.from(
            find("mantle.party.RoleType")
                .condition("roleTypeId", "in", unique(assignments.map(row => row.roleTypeId)))
                .list()
        ).map(row => [row.roleTypeId, row.description])
    )
    return assignments.map(row => {
        const asset = assets.get(row.assetId) || {}
        return {
            assetId: row.assetId,
            assetPartyAssignmentId: row.assetPartyAssignmentId,
            assetName: asset.assetName || row.assetId,
            productName: products.get(asset.productId)?.productName || "",
            serialNumber: asset.serialNumber || "",
            partyId: row.partyId,
            roleTypeId: row.roleTypeId,
            roleText: roles.get(row.roleTypeId) || row.roleTypeId,
            fromDateText: dateText(row.fromDate),
            thruDateText: dateText(row.thruDate),
            current: openAt(row, nowMs()),
            returnTaskId: openReturnTasks(row.assetId, row.partyId, row.roleTypeId)[0] || null
        }
    })
}
// get#EquipmentCustody: an asset People's EquipmentDetail may show: one held, now or before, by the caller themselves or in a
// holding they read as HR (hrHoldings); its identity (product, serial, status, location; never cost) and its custody history, with
// each open return task, and whether the caller may end a holding (an HR editor of the employer it is held from). The history is
// whole for HR of the employer that owns the asset, and of shared equipment no other employer's people held; otherwise it is the
// holdings the caller reads, the holder's own alone for a person.
function getEquipmentCustody(p) {
    const userScope = people.scopeOf()
    const assetId = text(p.assetId)
    const asset = assetId ? one("mantle.product.asset.Asset", {assetId}) : null
    const history = asset ? rows(CUSTODY, {assetId}).sort((a, b) => ms(b.fromDate) - ms(a.fromDate)) : []
    const asHr = hrHoldings(userScope, history)
    const own = row => row.partyId === userScope.partyId && !!userScope.capabilities.self
    const inScope = organizationPartyId => userScope.organizationPartyIds.includes(organizationPartyId)
    const holderIds = unique(history.map(row => row.partyId))
    const whole =
        asHr.length > 0 &&
        (ownerOf(asset)
            ? inScope(ownerOf(asset))
            : Array.from(people.employmentFind().condition("fromPartyId", "in", holderIds).list()).every(row =>
                  inScope(row.toPartyId)
              ))
    const shown = history.filter(row => whole || asHr.includes(row) || own(row))
    if (!asset || !shown.length) denied("RECORD_UNAVAILABLE", "Equipment " + assetId + " is not available in People")
    const names = people.personNames(unique(shown.map(row => row.partyId)))
    const rowsOut = equipmentRows(shown).map((row, index) =>
        Object.assign(row, {
            holderName: names[row.partyId] || row.partyId,
            canReturn: row.current && !!userScope.capabilities.hrEdit && asHr.includes(shown[index])
        })
    )
    const product = asset.productId ? one("mantle.product.Product", {productId: asset.productId}) : null
    const facility = asset.facilityId ? one("mantle.facility.Facility", {facilityId: asset.facilityId}) : null
    const status = asset.statusId ? one("moqui.basic.StatusItem", {statusId: asset.statusId}) : null
    return {
        asset: {
            assetId,
            assetName: asset.assetName || assetId,
            productName: product?.productName || "",
            serialNumber: asset.serialNumber || "",
            statusText: status?.description || "",
            facilityName: facility?.facilityName || ""
        },
        custodyList: rowsOut,
        canReturn: rowsOut.some(row => row.canReturn)
    }
}
// return#Equipment: a holding ended by its return to the receiving custodian (replace#AssetPartyAssignment, which requires the
// new holder and ends every other holder of the role, F52), for an HR editor of the employer it is held from (hrHoldings); the receiving custodian is
// a person employed now by one of the caller's employers, not the holder (CUSTODIAN_INVALID). The rule on the assignment's end
// completes its return task.
function returnEquipment(p) {
    const userScope = hrScope(true, "Ending a holding")
    const assetId = text(p.assetId)
    const partyId = text(p.partyId)
    const roleTypeId = text(p.roleTypeId)
    const holding = rows(CUSTODY, {assetId, partyId, roleTypeId}).find(row => openAt(row, nowMs()))
    if (!holding || !hrHoldings(userScope, [holding]).length || (p.assetPartyAssignmentId && p.assetPartyAssignmentId !== holding.assetPartyAssignmentId))
        denied("RECORD_UNAVAILABLE", "This holding is not available")
    const newPartyId = text(p.newPartyId)
    if (!newPartyId || newPartyId === partyId) denied("CUSTODIAN_INVALID", "Choose who receives the equipment")
    const employers = people.employersOfParties([newPartyId], null)[newPartyId] || []
    if (!employers.some(org => userScope.organizationPartyIds.includes(org)))
        denied("CUSTODIAN_INVALID", "The person receiving it is not employed by one of your employers")
    call("mantle.product.AssetServices.replace#AssetPartyAssignment", {
        assetId, roleTypeId, newPartyId, assetPartyAssignmentId: holding.assetPartyAssignmentId
    })
    return {completed: !openReturnTasks(assetId, partyId, roleTypeId).length}
}

// ===== get#TaskObjectTags: protected tasks (F22) =====
// The tasks of the ids that are protected (offboarding, separation and grievance-linked tasks): left out of a phone's Tasks. P21:
// the tasks linked to a confidential case too (mantle/request/PeopleCases.js, which holds the rule for both).
function protectedTaskIds(workEffortIds) {
    return ec.resource.script("component://mr-mantle/service/mantle/request/PeopleCases.js").protectedTaskIds(workEffortIds)
}

// A change withdrawn before its date (a separation set for later; the user's call, Nov 11): its checklists' and its equipment
// return's open work cancelled (WeCancelled; the rows and their history stay), so no one does it. For withdraw#EmploymentChange,
// after its own check.
function cancelChecklists(employmentChangeId) {
    const roots = rows(RUN, {employmentChangeId: text(employmentChangeId)}).map(row => row.workEffortId)
    if (!roots.length) return {cancelled: 0}
    const open = Array.from(
        find(WORK)
            .condition("statusId", "in", openStatuses)
            .condition(
                ec.entity.conditionFactory.makeCondition(
                    ec.entity.conditionFactory.makeCondition("workEffortId", "in", roots),
                    "or",
                    ec.entity.conditionFactory.makeCondition("rootWorkEffortId", "in", roots)
                )
            )
            .list()
    )
    for (const row of open) uncheckedCall("update#" + WORK, {workEffortId: row.workEffortId, statusId: "WeCancelled"})
    return {cancelled: open.length}
}

// The protected tasks of the ids a party may not reach through a generic listing or record rule (Commons' Tasks and Today, a
// contact's tasks, get#RecordLinkInfo; P7 review, F22): a protected task is the work of its assignees, so it is reached only by a
// current Assignee of it, and never by the person it is about (the leaver, the holder of a return task's equipment) unless its step
// is visible to the employee. People's own screens read it by People's rules (get#ChecklistTask: its people and HR).
function hiddenTaskIds(workEffortIds, partyId) {
    const protectedIds = protectedTaskIds(workEffortIds)
    if (!protectedIds.length) return []
    if (!partyId) return protectedIds
    const at = nowMs()
    const assigned = new Set(
        Array.from(find(PARTY).condition("workEffortId", "in", protectedIds).condition({partyId, roleTypeId: "Assignee"}).list())
            .filter(row => openAt(row, at) && !["WeptDeclined", "WeptUnassigned"].includes(row.statusId))
            .map(row => row.workEffortId)
    )
    if (!assigned.size) return protectedIds
    const tasks = Array.from(find(WORK).condition("workEffortId", "in", Array.from(assigned)).list())
    const roots = unique(tasks.map(row => row.rootWorkEffortId || row.workEffortId))
    const subjects = new Map(
        Array.from(find(RUN).condition("workEffortId", "in", roots).list()).map(row => [row.workEffortId, row.partyId])
    )
    const facts = new Map(
        Array.from(find(STEP).condition("workEffortId", "in", Array.from(assigned)).list()).map(row => [row.workEffortId, row])
    )
    const reached = new Set(
        tasks
            .filter(
                row =>
                    subjects.get(row.rootWorkEffortId || row.workEffortId) !== partyId ||
                    facts.get(row.workEffortId)?.visibilityEnumId === "ChvEmployee"
            )
            .map(row => row.workEffortId)
    )
    return protectedIds.filter(id => !reached.has(id))
}

// ===== People's open lifecycle work (P8: find#DueWork, get#SelfService) =====
// the most open tasks one read answers
const openTaskCap = 500
// The open tasks of People's lifecycle work (checklist steps and equipment returns), either of the executions of the employers
// (organizationPartyIds: an HR reader's due work) or assigned now to a party (assigneePartyId: a person's own), each with the
// person it is about, its employer, kind, due date, assignees and its step's protection and visibility. Work that is not People's
// (no EmploymentChecklist root) is left out. The caller's rule applies after (hiddenTaskIds for a person's own).
function lifecycleTasks({organizationPartyIds = null, assigneePartyId = null}) {
    const at = nowMs()
    const factory = ec.entity.conditionFactory
    let query = find(WORK)
        .condition("workEffortTypeEnumId", "WetTask")
        .condition("statusId", "in", openStatuses)
        .condition("rootWorkEffortId", "is-not-null", null)
    if (assigneePartyId) {
        const assigned = unique(
            Array.from(find(PARTY).condition({partyId: assigneePartyId, roleTypeId: "Assignee"}).list())
                .filter(row => openAt(row, at) && !["WeptDeclined", "WeptUnassigned"].includes(row.statusId))
                .map(row => row.workEffortId)
        )
        if (!assigned.length) return []
        query = query.condition("workEffortId", "in", assigned)
    } else {
        const orgIds = Array.from(organizationPartyIds || [])
        if (!orgIds.length) return []
        const roots = Array.from(
            find(RUN)
                .condition("organizationPartyId", "in", orgIds)
                .selectField("workEffortId")
                .limit(openTaskCap * 4)
                .list()
        ).map(row => row.workEffortId)
        if (!roots.length) return []
        query = query.condition(factory.makeCondition("rootWorkEffortId", "in", roots))
    }
    const tasks = Array.from(query.orderBy(["estimatedCompletionDate", "workEffortId"]).limit(openTaskCap).list())
    if (!tasks.length) return []
    const runs = new Map(
        Array.from(
            find(RUN)
                .condition("workEffortId", "in", unique(tasks.map(row => row.rootWorkEffortId)))
                .list()
        ).map(row => [row.workEffortId, row])
    )
    const lifecycle = tasks.filter(row => runs.has(row.rootWorkEffortId))
    if (!lifecycle.length) return []
    const ids = lifecycle.map(row => row.workEffortId)
    const facts = new Map(Array.from(find(STEP).condition("workEffortId", "in", ids).list()).map(row => [row.workEffortId, row]))
    const assignees = {}
    for (const row of Array.from(find(PARTY).condition("workEffortId", "in", ids).condition("roleTypeId", "Assignee").list()))
        if (openAt(row, at) && !["WeptDeclined", "WeptUnassigned"].includes(row.statusId))
            (assignees[row.workEffortId] || (assignees[row.workEffortId] = [])).push(row.partyId)
    return lifecycle.map(row => {
        const run = runs.get(row.rootWorkEffortId)
        const fact = facts.get(row.workEffortId) || {}
        return {
            workEffortId: row.workEffortId,
            workEffortName: row.workEffortName || row.workEffortId,
            rootWorkEffortId: row.rootWorkEffortId,
            partyId: run.partyId,
            organizationPartyId: run.organizationPartyId,
            lifecycleKindEnumId: run.lifecycleKindEnumId,
            kindText: kindTexts[run.lifecycleKindEnumId] || "",
            dueDate: row.estimatedCompletionDate || null,
            statusId: row.statusId,
            isProtected: fact.isProtected === "Y",
            employeeSees: fact.visibilityEnumId === "ChvEmployee",
            assigneePartyIds: assignees[row.workEffortId] || []
        }
    })
}

const operations = {
    findChecklists,
    storeChecklist,
    storeChecklistStep,
    startChecklists,
    startChecklist,
    startEquipmentReturn,
    completeReturnTasks,
    getChecklistTask,
    submitExitInterview,
    getAssignedEquipment,
    getEquipmentCustody,
    returnEquipment
}
;({
    execute: (op, parameters) => {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown checklist operation " + op)
        return operations[op](parameters || {})
    },
    // for WorkProcesses.js: a checklist's process changed or instantiated by its own services
    requireProcess,
    // for CalendarDavServices.get#TaskObjectTags and Employees.js
    protectedTaskIds,
    // for the generic task listings and get#RecordLinkInfo (P7 review)
    hiddenTaskIds,
    // for withdraw#EmploymentChange (a separation withdrawn before its date)
    cancelChecklists,
    // P8: People's open lifecycle work (find#DueWork, get#SelfService)
    lifecycleTasks,
    equipmentRows
})
