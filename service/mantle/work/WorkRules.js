// The rules of a work item (WorkItems.js) that its status flow gives, whoever changes the item and on whatever way: Work.eecas.xml
// asks guard at each write of a status, and the services ask refusal first, for an answer in place of an error. A write with no user
// passes the guard (a data load, a job); a job's services ask as a person's do.
//
// The flow of an item is its own (statusFlowId), else that of its type in its project (WorkTypeFlow), else its project's, else
// Default. A move is one of the flow, from where the item is. One with roles (WorkFlowMoveRole) is made by who has one of them on the
// project or on the item, by a manager of the project and by an administrator of Projects: nobody passes the flow, managers pass
// the roles. Another type, project or own flow is another way round a role, so while a flow of the item's keeps a move for roles
// or has rules of fields, only a manager gives it another flow, but for an item still at the start of both (flowRefusal); and only a manager makes
// someone the reporter or the owner of an item whose flow keeps a move for that role or leaves it out of a rule (roleRefusal).
//
// A flow holds for work items alone. The framework lets other work (a project, a run, a work order) make a move that any flow has.
// Here it makes one that a component's flow has (StatusFlow.managedBy): the projects' own flows (WorkFlow) and the instance's own, such
// as a copy made in Tools, open their moves only to a record that names the flow.
//
// What decides is read past the user's filters: a rule holds though its user sees neither the project nor the flow. Not inert: who
// the user is counts at each call.
const {find, one, blank, statusText} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const {active, denied} = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const {WORK, DONE, itemOf, ownAccess} = ec.resource.script("component://mr-mantle/service/mantle/work/WorkItems.js")
const ASKED = "WorkRules|asked"
const MOVE = "moqui.basic.StatusFlowTransition"
const ON_PROJECT = "WrrProject"
const L = (text, values) => ec.resource.expand(text, "", values || {})
const cached = (entity, fields) => Array.from(find(entity, fields).useCache(true).list())
const statusItem = statusId => find("moqui.basic.StatusItem", {statusId}).useCache(true).one()
const sequence = statusId => Number(String(statusItem(statusId)?.sequenceNum ?? 999))
const inOrder = (left, right) => sequence(left) - sequence(right)

// ---- the flow ----
const typeFlow = (workEffortId, purposeEnumId) =>
    purposeEnumId ? find("mantle.work.effort.WorkTypeFlow", {workEffortId, purposeEnumId}).useCache(true).one()?.statusFlowId : null
// The flow of a task: a row, or a map with its statusFlowId, rootWorkEffortId and purposeEnumId.
const flowOf = task =>
    task.statusFlowId ||
    (task.rootWorkEffortId &&
        (typeFlow(task.rootWorkEffortId, task.purposeEnumId) ||
            one(WORK, {workEffortId: task.rootWorkEffortId})?.statusFlowId)) ||
    "Default"
// The flows a project may take, {statusFlowId, description}: Default and the projects' own that have not ended, with those given that
// a project or a type of it has now.
function choices(...current) {
    const own = cached("mantle.work.effort.WorkFlow", {}).filter(row => active(row))
    const all = Array.from(new Set(["Default", ...own.map(row => row.statusFlowId), ...current.filter(id => !blank(id))]))
    return all
        .map(statusFlowId => ({statusFlowId, description: one("moqui.basic.StatusFlow", {statusFlowId})?.description || statusFlowId}))
        .sort(
            (left, right) =>
                (right.statusFlowId === "Default") - (left.statusFlowId === "Default") || left.description.localeCompare(right.description)
        )
}
// The one flow that the items of projects have, or _NA_ when they may be of several: for what is shown of many items at once.
function flowOfAll(projectIds) {
    const ids = Array.from(projectIds || []).filter(id => !blank(id))
    if (ids.length !== 1 || find("mantle.work.effort.WorkTypeFlow", {workEffortId: ids[0]}).count() > 0) return "_NA_"
    return flowOf({rootWorkEffortId: ids[0]})
}
const isChoice = (statusFlowId, current) => choices(current).some(flow => flow.statusFlowId === statusFlowId)
// How many open items of a project are in a status that their flow has not, or has no move from.
function strandedCount(projectId) {
    const flows = new Map()
    const has = (purposeEnumId, statusId) => {
        if (!flows.has(purposeEnumId)) flows.set(purposeEnumId, flowOf({rootWorkEffortId: projectId, purposeEnumId}))
        return !isStop(flows.get(purposeEnumId), statusId)
    }
    return Array.from(
        find(WORK, {rootWorkEffortId: projectId, workEffortTypeEnumId: "WetTask", statusFlowId: null})
            .condition("statusId", "not-in", DONE)
            .selectField("purposeEnumId,statusId")
            .list()
    ).filter(row => !has(row.purposeEnumId, row.statusId)).length
}
const isWorkFlow = statusFlowId => cached("mantle.work.effort.WorkFlow", {statusFlowId}).length > 0
// whether a flow's moves are open to all other work: a component keeps it, and it is not the projects' own
const isShared = statusFlowId =>
    !!find("moqui.basic.StatusFlow", {statusFlowId}).useCache(true).one()?.managedBy && !isWorkFlow(statusFlowId)
const movesOf = statusFlowId =>
    cached(MOVE, {statusFlowId}).filter(
        move => statusItem(move.statusId)?.statusTypeId === "WorkEffort" && statusItem(move.toStatusId)?.statusTypeId === "WorkEffort"
    )
// The work statuses of a flow, in order: Default has the moves of every type of status.
const statusesOf = statusFlowId =>
    Array.from(new Set(movesOf(statusFlowId).flatMap(move => [move.statusId, move.toStatusId]))).sort(inOrder)
const keptMoves = statusFlowId => cached("mantle.work.effort.WorkFlowMoveRole", {statusFlowId})
// The open statuses of a flow that no move kept for a role leads to, since one is no way round it; with none, the flow's first open one.
function openStatuses(statusFlowId, exceptId = null) {
    const open = statusesOf(statusFlowId).filter(statusId => !DONE.includes(statusId) && statusId !== exceptId)
    const kept = keptMoves(statusFlowId).map(row => row.toStatusId)
    const free = open.filter(statusId => !kept.includes(statusId))
    return free.length ? free : open.slice(0, 1)
}
// The statuses that a person makes an item in, of a flow, in order: those marked as its first (StatusFlowItem.isInitial), else its
// open ones.
function markedStatuses(statusFlowId) {
    const marked = cached("moqui.basic.StatusFlowItem", {statusFlowId, isInitial: "Y"}).map(row => row.statusId)
    return statusesOf(statusFlowId).filter(statusId => marked.includes(statusId) && !DONE.includes(statusId))
}
function firstStatuses(statusFlowId) {
    const first = markedStatuses(statusFlowId)
    return first.length ? first : openStatuses(statusFlowId)
}
// The status of a new item that is given none: In Planning where the flow starts there, else the first of its first ones. fields as
// flowOf takes them.
function firstStatus(fields) {
    const first = firstStatuses(flowOf(fields))
    return first.includes("WeInPlanning") || !first.length ? "WeInPlanning" : first[0]
}
// The moves of a flow from a status, {toStatusId, transitionName}, in the order of the statuses they go to; one with a permission for
// its holder alone. From a status that the flow has not (its project's flow was changed), or an open one that no move of the flow
// leaves, an item goes to any of the flow's open ones, so it is not stuck.
const isStop = (statusFlowId, statusId) =>
    !statusesOf(statusFlowId).includes(statusId) ||
    (!DONE.includes(statusId) && !movesOf(statusFlowId).some(move => move.statusId === statusId))
function movesFrom(statusFlowId, statusId) {
    if (!blank(statusId) && isStop(statusFlowId, statusId))
        return openStatuses(statusFlowId, statusId).map(toStatusId => ({toStatusId, transitionName: null}))
    return movesOf(statusFlowId)
        .filter(move => move.statusId === statusId && (!move.userPermissionId || ec.user.hasPermission(move.userPermissionId)))
        .sort((left, right) => inOrder(left.toStatusId, right.toStatusId))
        .map(({toStatusId, transitionName}) => ({toStatusId, transitionName: transitionName || null}))
}

// ---- who makes a move ----
// The roles of a move, {roleOfEnumId, roleTypeId}; none when whoever may change the item makes it.
const moveRoles = (statusFlowId, statusId, toStatusId) =>
    keptMoves(statusFlowId).filter(row => row.statusId === statusId && row.toStatusId === toStatusId)
const rolesOn = (workEffortId, partyIds) =>
    partyIds.length && workEffortId
        ? Array.from(
              find(WORK + "Party", {workEffortId})
                  .condition("partyId", "in", partyIds)
                  .conditionDate("fromDate", "thruDate", null)
                  .list()
          )
              .filter(row => !["WeptDeclined", "WeptUnassigned"].includes(row.statusId))
              .map(row => row.roleTypeId)
        : []
const teamsOf = partyId =>
    Array.from(
        find("mantle.party.PartyRelationship", {fromPartyId: partyId, relationshipTypeEnumId: "PrtMember"})
            .conditionDate("fromDate", "thruDate", null)
            .list(),
        row => row.toPartyId
    )
// Whether the user manages the projects' work: an administrator of Projects, a manager of the project, or one who manages projects
// and sees it.
function manages(projectId) {
    const info = ec.service.sync().name("mantle.work.ProjectServices.get#VisibleProjectInfo").disableAuthz().call() || {}
    if (info.isClient) return false
    const among = ids => !!projectId && Array.from(ids || []).includes(projectId)
    return (
        !!info.allProjects ||
        among(info.managedProjectIds) ||
        (among(info.visibleProjectIds) && ec.user.hasPermission("PROJECT_MANAGE"))
    )
}
// Whether the user holds a role on a task, or on its project: (role) => true or false, what decides it read once. Who makes a task
// (one with no id yet) is its reporter.
function rolesOf(task) {
    const partyId = ec.user.userAccount?.partyId
    const read = {}
    const once = (name, get) => read[name] ?? (read[name] = get())
    const own = partyId ? [partyId] : []
    const project = () =>
        once("project", () => new Set(rolesOn(task.rootWorkEffortId, own).filter(roleTypeId => roleTypeId !== "OrgTeam")))
    const team = () => once("team", () => partyId && rolesOn(task.rootWorkEffortId, teamsOf(partyId)).includes("OrgTeam"))
    const item = () =>
        once("item", () => new Set((task.workEffortId ? rolesOn(task.workEffortId, own) : ["Reporter"]).concat(partyId && task.ownerPartyId === partyId ? ["Owner"] : [])))
    return ({roleOfEnumId, roleTypeId}) =>
        roleOfEnumId === ON_PROJECT
            ? project().has(roleTypeId) || (roleTypeId === "OrgTeam" && team())
            : item().has(roleTypeId)
}
// The same for the moves of a task: (roles) => whether one of them is the user's, or needs none, or the user manages the project. A
// call with no user holds every role.
function holderOf(task) {
    const holds = rolesOf(task)
    let managing
    return roles =>
        !roles.length || !ec.user.userId || roles.some(holds) || (managing ?? (managing = manages(task.rootWorkEffortId)))
}
// The moves the user may make of a task from where it is, {toStatusId, transitionName}.
function movesOfUser(task) {
    const statusFlowId = flowOf(task)
    const holds = holderOf(task)
    return movesFrom(statusFlowId, task.statusId).filter(({toStatusId}) => holds(moveRoles(statusFlowId, task.statusId, toStatusId)))
}
const mayMove = (task, toStatusId) => movesOfUser(task).some(move => move.toStatusId === toStatusId)
// Whether a move is of the item's flow and kept for no role: what a change with no person (a mirror's fetch) may make.
function isOpenMove(task, toStatusId) {
    const statusFlowId = flowOf(task)
    return (
        movesFrom(statusFlowId, task.statusId).some(move => move.toStatusId === toStatusId) &&
        !moveRoles(statusFlowId, task.statusId, toStatusId).length
    )
}

// ---- why a move is not made ----
// The framework's message for a move that a status flow has not.
function notAllowed(statusId, toStatusId) {
    const localized = ec.l10n.localize("StatusFlowTransitionNotFoundTemplate")
    const template =
        localized && localized !== "StatusFlowTransitionNotFoundTemplate"
            ? localized
            : "Status change not allowed from ${lookedUpStatusName || lookedUpStatusId} to ${parameterStatusName || parameterStatusId}"
    return L(template, {
        fullEntityName: "Work Effort",
        lookedUpStatusId: statusId,
        lookedUpStatusName: statusText(statusId),
        parameterStatusId: toStatusId,
        parameterStatusName: statusText(toStatusId)
    })
}
const roleText = ({roleOfEnumId, roleTypeId}) =>
    L(roleOfEnumId === ON_PROJECT ? "${role} on the project" : "${role} of the item", {
        role: ec.l10n.localize(find("mantle.party.RoleType", {roleTypeId}).useCache(true).one()?.description || roleTypeId)
    })
// Why the user may not make a move; the roles that make it are named to staff alone.
function reason(task, toStatusId) {
    const statusFlowId = flowOf(task)
    const roles = movesFrom(statusFlowId, task.statusId).some(move => move.toStatusId === toStatusId)
        ? moveRoles(statusFlowId, task.statusId, toStatusId)
        : []
    if (!roles.length || !ownAccess([task.workEffortId]).staff) return notAllowed(task.statusId, toStatusId)
    return L("From ${from} to ${to} it is moved by: ${roles}, or a manager of the project", {
        from: ec.l10n.localize(statusText(task.statusId)),
        to: ec.l10n.localize(statusText(toStatusId)),
        roles: roles.map(roleText).sort().join(", ")
    })
}
const changes = (task, toStatusId) => !blank(toStatusId) && !blank(task.statusId) && task.statusId !== toStatusId
// ---- another flow ----
const FLOW_FIELDS = ["purposeEnumId", "rootWorkEffortId", "statusFlowId"]
// The task as it will be with the changes to what gives it its flow, those given alone.
const withFlow = (task, given) => {
    const after = Object.fromEntries(["workEffortId", "statusId", "ownerPartyId", ...FLOW_FIELDS].map(field => [field, task[field]]))
    for (const field of FLOW_FIELDS) if (given[field] !== undefined) after[field] = given[field] || null
    return after
}
// Whether an item in a status has not gone along a flow yet: it is in one marked as a first, or, with none marked, in the first of all.
function isAtStart(statusFlowId, statusId) {
    const first = markedStatuses(statusFlowId)
    return (first.length ? first : statusesOf(statusFlowId).slice(0, 1)).includes(statusId)
}
// The rules of fields of a flow (WorkFieldRules.js), which another type, project or flow would go round too, and so would a role that one
// leaves out.
const fieldRules = statusFlowId => cached("mantle.work.effort.WorkFieldRule", {statusFlowId})
const isRuled = (statusFlowId, purposeEnumIds) =>
    fieldRules(statusFlowId).some(rule => !purposeEnumIds || purposeEnumIds.includes(rule.purposeEnumId))
// Why the user may not give a task the flow that the changes give it, or within one flow a type with rules of its own; null when they may.
function flowRefusal(task, after) {
    const flows = [flowOf(task), flowOf(after)]
    const types = [task.purposeEnumId, after.purposeEnumId]
    const matters =
        flows[0] === flows[1]
            ? types[0] !== types[1] && isRuled(flows[0], types)
            : flows.some(statusFlowId => keptMoves(statusFlowId).length || isRuled(statusFlowId))
    if (!matters) return null
    if (flows.every(statusFlowId => isAtStart(statusFlowId, task.statusId)) || manages(task.rootWorkEffortId)) return null
    return L("Another type or project gives ${workEffortId} other rules for its moves and fields: once work on it has begun a manager of its project changes it", {
        workEffortId: task.workEffortId
    })
}
// Why a task, a row as it is stored, may not be changed so (given: statusId and the fields that give its flow, those that change);
// null when it may, and for work that is no work item. A status given with another flow is one that both flows go to.
function refusal(task, given) {
    const after = withFlow(task, given)
    const moved = changes(task, given.statusId)
    const why =
        flowRefusal(task, after) ||
        (moved && !mayMove(task, given.statusId) && reason(task, given.statusId)) ||
        (moved && flowOf(after) !== flowOf(task) && !mayMove(after, given.statusId) && reason(after, given.statusId))
    return why && itemOf(task.workEffortId) ? why : null
}
// The same of a task by its id, with a status that was asked for before (asked) left out: for a service that changes more than the
// status.
function refusalOf(workEffortId, given) {
    const statusId = blank(given.statusId) || isAsked(workEffortId, given.statusId) ? null : given.statusId
    if (!statusId && !FLOW_FIELDS.some(field => given[field])) return null
    const task = one(WORK, {workEffortId})
    const flow = Object.fromEntries(FLOW_FIELDS.filter(field => given[field]).map(field => [field, given[field]]))
    return task ? refusal(task, {...flow, statusId}) : null
}
// Whether the flow of a task keeps a move for a role on the item, or has a rule of a field that leaves the role out.
function keepsFor(task, roleTypeId) {
    const isIt = row => row.roleOfEnumId !== ON_PROJECT && row.roleTypeId === roleTypeId
    const statusFlowId = flowOf(task)
    const leftOut = ({workFieldRuleId}) => cached("mantle.work.effort.WorkFieldRuleRole", {workFieldRuleId})
    return keptMoves(statusFlowId).some(isIt) || fieldRules(statusFlowId).some(rule => leftOut(rule).some(isIt))
}
// Why the user may not make someone the reporter or the owner of an item; null when they may, and for another role: whoever may
// change an item may take it on as its assignee.
function roleRefusal(task, roleTypeId) {
    if (roleTypeId === "Assignee" || !keepsFor(task, roleTypeId) || manages(task.rootWorkEffortId)) return null
    return L("The status flow has a rule for the ${role} of an item, so a manager of the project says who that is", {
        role: ec.l10n.localize(find("mantle.party.RoleType", {roleTypeId}).useCache(true).one()?.description || roleTypeId)
    })
}
// The same for the service of a change of status, which keeps any task to its flow.
const moveRefusal = (task, toStatusId) =>
    isAsked(task.workEffortId, toStatusId) || mayMove(task, toStatusId) ? null : reason(task, toStatusId)

// ---- a service that has asked for a move, so the writes beneath it do not ask again ----
const isAsked = (workEffortId, toStatusId) => ec.context.sharedMap[ASKED] === workEffortId + ">" + toStatusId
function asked(workEffortId, toStatusId, body) {
    const before = ec.context.sharedMap[ASKED] ?? null
    ec.context.sharedMap[ASKED] = workEffortId + ">" + toStatusId
    try {
        return body()
    } finally {
        ec.context.sharedMap[ASKED] = before
    }
}
// Whether other work goes from a status to another: by a move of a flow that a component keeps and that is not the projects' own, or
// of the one the record names, whose permission, if it has one, the user holds. A project names the flow of its items, not its own.
// From a status that no such flow leaves it goes by any move, so work that came into one can leave it.
function otherWorkMoves(row, toStatusId) {
    const named = row.workEffortTypeEnumId === "WetProject" ? null : row.statusFlowId
    const moves = cached(MOVE, {statusId: row.statusId, toStatusId})
    return (
        !moves.length ||
        !cached(MOVE, {statusId: row.statusId}).some(({statusFlowId}) => isShared(statusFlowId)) ||
        moves.some(
            ({statusFlowId, userPermissionId}) =>
                (statusFlowId === named || isShared(statusFlowId)) && (!userPermissionId || ec.user.hasPermission(userPermissionId))
        )
    )
}
// Refuses a write that the rules do not allow: a status, or a type, project or flow that gives the item another flow. original is the
// row as it was, and row what it will be.
function guard(original, row) {
    if (!ec.user.userId) return
    const {workEffortId, statusId} = row
    const moved = changes(original, statusId) && !isAsked(workEffortId, statusId)
    const isTask = original.workEffortTypeEnumId === "WetTask"
    if (isTask) {
        const why = refusal(original, {...withFlow(original, row), statusId: moved ? statusId : null})
        if (why) denied("STATUS_FLOW", why)
    }
    if (!moved || (isTask && (mayMove(original, statusId) || itemOf(workEffortId)))) return
    if (!otherWorkMoves(original, statusId)) denied("STATUS_FLOW", notAllowed(original.statusId, statusId))
}
// Whether the framework's check, which asks for a move of any flow, refuses a move that the rules may allow (from a status that no move
// leaves): the service writes the row (WorkAccess.js writeStatus).
const isUnknownMove = (statusId, toStatusId) =>
    !cached(MOVE, {statusId, toStatusId}).some(move => !move.userPermissionId || ec.user.hasPermission(move.userPermissionId))

;({flowOf, rolesOf, flowOfAll, statusesOf, isStop, firstStatuses, firstStatus, choices, isChoice, strandedCount, manages, movesOfUser, isOpenMove, reason, refusal, refusalOf, moveRefusal, keepsFor, roleRefusal,
    isUnknownMove, asked, guard})
