// Support cases (impl-customer-service P2: CS-QUEUE, CS-SETTINGS, CX-REQUEST; F48, F62, F63, F64, F68, F74;
// mantle.request.SupportCaseServices, SupportCases.js): with no service policy a customer's request is no case (Mantle's
// default); the settings saves (team, members, queues, defaults, types) and their refusals; the case rule after the commit on
// every path (made submitted, a draft submitted, a Customer party added, a move into a queue, a project's request, a shared
// customer, a customer contact's own request) and the requests it leaves alone (an employee's, a non-queue category); create#Case with its refusals;
// update#Case's assignee and queue rules, another agent's case and a stale revision; transition#Case's workflow (resolution,
// reason, reopen) and its StatusFlow (M9); tags; update#Request refusing a case's close and due date (CASE_MANAGED) and not a plain request's; a case's
// work leaving it open (complete#RequestFromWork); Today leaving cases out; a client never seeing a case; a restricted queue's
// case seen only by its team. Standalone: spec-local organizations, customers, groups and users, artifact authorization
// disabled (the rules are the services' own checks). Run: ./moq test mr-mantle --spec SupportCases
const prefix = "SCS"
const org = prefix + "_ORG",
    otherOrg = prefix + "_OTHER_ORG",
    customer = prefix + "_CUST",
    shared = prefix + "_SHARED",
    otherCustomer = prefix + "_OTHER_CUST",
    employee = prefix + "_EMP",
    since = "2000-01-01T00:00:00Z"
const S = "mantle.request.SupportCaseServices.",
    R = "mantle.request.RequestServices."
const REQUEST = "mantle.request.Request",
    PROFILE = "mantle.request.support.CaseProfile"
const find = (entity, conditions = {}) => ec.entity.find(entity).condition(conditions).disableAuthz()
const one = (entity, conditions) => find(entity, conditions).one()
const rows = (entity, conditions) => Array.from(find(entity, conditions).list())
const current = (entity, conditions) => rows(entity, conditions).filter(row => !row.thruDate)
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
const code = out => (/([A-Z][A-Z0-9_]+):/.exec(out.error || "") || [])[1] || (out.error ? "ERROR" : "")
// the case rule runs after the commit, on the service pool: wait for its profile (or that it did not come)
function profileOf(requestId, wait = true) {
    const end = Date.now() + (wait ? 4000 : 250)
    let profile = one(PROFILE, {requestId})
    while (!profile && Date.now() < end) profile = one(PROFILE, {requestId})
    return profile
}
function user(kind, permissions, organizationPartyId = org) {
    const id = prefix + "_" + kind
    call("create#moqui.security.UserGroup", {userGroupId: id, description: "Support case " + kind})
    for (const permission of permissions)
        call("create#moqui.security.UserGroupPermission", {userGroupId: id, userPermissionId: permission, fromDate: since})
    call("create#mantle.party.Party", {partyId: id, partyTypeEnumId: "PtyPerson"})
    call("create#mantle.party.Person", {partyId: id, firstName: "Case", lastName: kind})
    // a staff user works for the organization; a customer's own user (organizationPartyId null) does not
    if (organizationPartyId)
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
function party(partyId, name, roleTypeId, ownerPartyId, typeId = "PtyOrganization") {
    call("create#mantle.party.Party", {partyId, partyTypeEnumId: typeId, ownerPartyId: ownerPartyId || "_NA_"})
    if (typeId === "PtyOrganization") call("create#mantle.party.Organization", {partyId, organizationName: name})
    else call("create#mantle.party.Person", {partyId, firstName: name, lastName: "Spec"})
    if (roleTypeId) call("create#mantle.party.PartyRole", {partyId, roleTypeId})
}
// a request as a user would file it through create#Request (Comms, Chat, Commons, Projects): its id
const request = (username, fields) =>
    run(username, R + "create#Request", Object.assign({requestName: "Spec request", statusId: "ReqSubmitted"}, fields)).requestId

spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        party(org, "Support Spec Org", "OrgInternal")
        party(otherOrg, "Support Spec Other Org", "OrgInternal")
        const recordTags = ec.resource.script("component://mr-mantle/service/mantle/record/RecordTags.js")
        state.tags = Object.fromEntries(recordTags.seed(org).map(row => [row.tagCode, row.recordTagDefinitionId]))
        state.otherTagId = recordTags.seed(otherOrg)[0].recordTagDefinitionId
        party(customer, "Support Spec Customer", "Customer", org)
        party(shared, "Support Spec Shared Customer", "Customer", "_NA_")
        party(otherCustomer, "Support Spec Other Customer", "Customer", otherOrg)
        party(employee, "Support Spec Employee", null, org, "PtyPerson")
        call("create#mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtEmployee",
            fromPartyId: employee,
            toPartyId: org,
            toRoleTypeId: "OrgInternal",
            fromDate: since
        })
        state.admin = user("ADMIN", ["SUPPORT_POLICY_EDIT", "SUPPORT_CASE_MANAGE", "SUPPORT_CASE_EDIT"])
        state.agent = user("AGENT", ["SUPPORT_CASE_EDIT"])
        state.agent2 = user("AGENT2", ["SUPPORT_CASE_EDIT"])
        state.outsider = user("OUTSIDER", ["SUPPORT_CASE_EDIT"])
        state.reader = user("READER", [])
        state.manager = user("MANAGER", ["SUPPORT_CASE_MANAGE", "SUPPORT_CASE_EDIT"])
        state.otherAdmin = user("OTHER_ADMIN", ["SUPPORT_POLICY_EDIT", "SUPPORT_CASE_MANAGE", "SUPPORT_CASE_EDIT"], otherOrg)
    },
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        ec.artifactExecution.enableAuthz()
        login("john.doe")
    },
    // the project the spec makes has john.doe as its manager: take it out, so specs after this one (Projects' QuickCreate and
    // project lists) see the demo's projects only
    cleanupSpec() {
        const wasDisabled = ec.artifactExecution.disableAuthz()
        try {
            for (const row of ec.entity.find("mantle.request.Request").condition("rootWorkEffortId", "SCSPRJ").list()) {
                row.rootWorkEffortId = null
                row.update()
            }
            const cf = ec.entity.conditionFactory
            const rows = Array.from(
                ec.entity
                    .find("mantle.work.effort.WorkEffort")
                    .condition(
                        cf.makeCondition(
                            [
                                cf.makeCondition("workEffortId", "equals", "SCSPRJ"),
                                cf.makeCondition("rootWorkEffortId", "equals", "SCSPRJ")
                            ],
                            "or"
                        )
                    )
                    .list()
            )
            const ids = rows.map(row => row.workEffortId)
            for (const entityName of [
                "mantle.work.effort.WorkEffortParty",
                "mantle.work.effort.WorkEffortSetting",
                "mantle.request.RequestWorkEffort",
                "mantle.work.effort.WorkEffortUpdate",
                "mantle.work.effort.WorkEffortAssoc"
            ])
                ec.entity.find(entityName).condition("workEffortId", "in", ids).deleteAll()
            ec.entity.find("mantle.work.effort.WorkEffortAssoc").condition("toWorkEffortId", "in", ids).deleteAll()
            for (const row of rows)
                if (row.parentWorkEffortId || row.rootWorkEffortId) {
                    row.parentWorkEffortId = null
                    row.rootWorkEffortId = null
                    row.update()
                }
            ec.entity.find("mantle.work.effort.WorkEffort").condition("workEffortId", "in", ids).deleteAll()
            ec.entity.find("moqui.entity.SequenceValueItem").condition("seqName", "Project_SCSPRJ").deleteAll()
        } finally {
            if (!wasDisabled) ec.artifactExecution.enableAuthz()
        }
    }
})

feature("with no service policy a customer's submitted request is no case (Mantle's default)", {
    when() {
        const requestId = request(state.agent, {customerPartyId: customer})
        return {ensured: call(S + "ensure#CaseProfile", {requestId}), profile: profileOf(requestId, false)}
    },
    then({ensured, profile}) {
        ensured.isCase == false
        ensured.reason == "NOT_A_CASE"
        profile == null
    }
})

// a request whose client is its customer has one Customer row, where it once wrote one key twice and failed; mail filed
// on a request names its reporter in effect, not one that has ended (plans/archive/Data-Model-Review.md, faults B5 and S7)
feature("a client who is the customer is one Customer row; filed mail names the reporter in effect", {
    when() {
        const created = run(state.agent, R + "create#Request", {
            requestName: "Spec client request",
            statusId: "ReqSubmitted",
            customerPartyId: customer,
            clientPartyId: customer
        })
        const requestId = created.requestId
        const customers = current("mantle.request.RequestParty", {requestId, roleTypeId: "Customer"})
        // the filer's own Reporter row ended, an earlier ended reporter, and the one in effect
        for (const row of current("mantle.request.RequestParty", {requestId, roleTypeId: "Reporter"}))
            call("update#mantle.request.RequestParty", {
                requestPartyId: row.requestPartyId,
                thruDate: row.fromDate
            })
        const before = new Date(Date.now() - 86400000)
        call("create#mantle.request.RequestParty", {
            requestId,
            partyId: shared,
            roleTypeId: "Reporter",
            fromDate: before,
            thruDate: new Date(Date.now() - 3600000)
        })
        call("create#mantle.request.RequestParty", {
            requestId,
            partyId: otherCustomer,
            roleTypeId: "Reporter",
            fromDate: new Date(Date.now() - 60000)
        })
        const emailMessageId = call("create#moqui.basic.email.EmailMessage", {
            statusId: "ES_RECEIVED",
            subject: "Spec mail",
            body: "Spec mail body",
            fromAddress: "spec.sender@example.test",
            sentDate: ec.user.nowTimestamp
        }).emailMessageId
        call(R + "file#RequestEmail", {requestId, emailMessageId})
        return {created, customers, filed: one("mantle.request.RequestEmailMessage", {requestId, emailMessageId})}
    },
    then({created, customers, filed}) {
        created.error == ""
        customers.length == 1
        customers[0].partyId == customer
        filed.partyId == otherCustomer
    }
})

feature("the service settings: a team and its members, queues, the defaults and a service-enabled type; their refusals", {
    when() {
        const team = run(state.admin, S + "save#ServiceTeam", {organizationPartyId: org, teamName: "Spec support team"})
        state.team = team.teamPartyId
        const members = [state.agent, state.agent2].map(partyId =>
            run(state.admin, S + "save#ServiceTeamMember", {teamPartyId: state.team, partyId})
        )
        const managerByAgent = run(state.agent, S + "save#ServiceTeamMember", {teamPartyId: state.team, partyId: state.reader})
        // a manager who does not manage the team, and a member who does not work for the organization, are refused
        const notTheirTeam = run(state.manager, S + "save#ServiceTeamMember", {teamPartyId: state.team, partyId: state.reader})
        const outsiderMember = run(state.admin, S + "save#ServiceTeamMember", {
            teamPartyId: state.team,
            partyId: state.otherAdmin
        })
        const queue = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Spec Support",
            responsibleTeamPartyId: state.team,
            visibilityEnumId: "SqvTeam"
        })
        state.queue = queue.requestCategoryId
        state.billing = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Spec Billing",
            responsibleTeamPartyId: state.team
        }).requestCategoryId
        const restrictedNoTeam = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Spec Private",
            visibilityEnumId: "SqvRestricted"
        })
        state.privacyTeam = run(state.admin, S + "save#ServiceTeam", {
            organizationPartyId: org,
            teamName: "Spec privacy team"
        }).teamPartyId
        run(state.admin, S + "save#ServiceTeamMember", {teamPartyId: state.privacyTeam, partyId: state.agent2})
        state.privacy = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Spec Privacy",
            responsibleTeamPartyId: state.privacyTeam,
            visibilityEnumId: "SqvRestricted",
            offeredTypeEnumIds: "RqtPrivacy"
        }).requestCategoryId
        const otherTeamQueue = run(state.otherAdmin, S + "save#ServiceQueue", {
            organizationPartyId: otherOrg,
            description: "Other",
            responsibleTeamPartyId: state.team
        })
        const otherOrgQueue = run(state.otherAdmin, S + "save#ServiceQueue", {
            requestCategoryId: state.queue,
            description: "Taken"
        })
        const agentQueue = run(state.agent, S + "save#ServiceQueue", {organizationPartyId: org, description: "Not mine"})
        const defaults = run(state.admin, S + "save#ServiceDefaults", {organizationPartyId: org, defaultCategoryId: state.queue})
        const supportType = run(state.admin, S + "save#ServiceRequestType", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtSupport",
            serviceEnabled: "Y",
            defaultCategoryId: state.queue,
            defaultPriority: 4,
            customerLabel: "Help request"
        })
        run(state.admin, S + "save#ServiceRequestType", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtPrivacy",
            serviceEnabled: "Y",
            defaultCategoryId: state.privacy
        })
        const enabledNoQueue = run(state.admin, S + "save#ServiceRequestType", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtInformation",
            serviceEnabled: "Y"
        })
        const endDefault = run(state.admin, S + "save#ServiceQueue", {requestCategoryId: state.queue, end: true})
        // a second save of the type ends the first row by its date, so history stays
        run(state.admin, S + "save#ServiceRequestType", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtSupport",
            serviceEnabled: "Y",
            defaultCategoryId: state.queue,
            defaultPriority: 4,
            customerLabel: "Help"
        })
        return {
            team,
            members,
            managerByAgent,
            notTheirTeam,
            outsiderMember,
            queue,
            restrictedNoTeam,
            otherTeamQueue,
            otherOrgQueue,
            agentQueue,
            defaults,
            supportType,
            enabledNoQueue,
            endDefault,
            typeRows: rows("mantle.request.support.ServiceRequestType", {
                organizationPartyId: org,
                requestTypeEnumId: "RqtSupport"
            }),
            category: one("mantle.request.RequestCategory", {requestCategoryId: state.queue})
        }
    },
    then(r) {
        r.team.error == ""
        r.members.every(member => member.error == "" && member.partyRelationshipId)
        code(r.managerByAgent) == "PERMISSION_DENIED"
        code(r.notTheirTeam) == "PERMISSION_DENIED"
        code(r.outsiderMember) == "MEMBER_UNAVAILABLE"
        r.queue.error == ""
        r.category.ownerPartyId == org
        code(r.restrictedNoTeam) == "TEAM_REQUIRED"
        code(r.otherTeamQueue) == "TEAM_UNAVAILABLE"
        code(r.otherOrgQueue) == "RECORD_UNAVAILABLE"
        code(r.agentQueue) == "PERMISSION_DENIED"
        r.defaults.error == ""
        r.supportType.error == ""
        code(r.enabledNoQueue) == "QUEUE_REQUIRED"
        code(r.endDefault) == "QUEUE_IN_USE"
        r.typeRows.length == 2
        r.typeRows.filter(row => !row.thruDate).length == 1
    }
})

feature("a new service policy names its author and reason and keeps what its form does not ask; a queue's end is told by the audit log", {
    when() {
        const POLICY = "mantle.request.support.ServicePolicy",
            QUEUE = "mantle.request.support.ServiceQueue"
        const first = current(POLICY, {organizationPartyId: org})[0]
        call("update#" + POLICY, {
            servicePolicyId: first.servicePolicyId,
            returnExceptionSelfApproval: "Y",
            orderChangeApprovalDays: 3,
            fallbackOwnerPartyId: employee
        })
        const saved = run(state.admin, S + "save#ServiceDefaults", {
            organizationPartyId: org,
            defaultCategoryId: state.queue,
            changeReason: "Same window, a reason"
        })
        const queue = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Support Spec Short",
            changeReason: "Opened"
        })
        const ended = run(state.admin, S + "save#ServiceQueue", {
            requestCategoryId: queue.requestCategoryId,
            end: true,
            changeReason: "Closed"
        })
        return {
            saved,
            ended,
            policy: one(POLICY, {servicePolicyId: saved.servicePolicyId}),
            before: one(POLICY, {servicePolicyId: first.servicePolicyId}),
            queue: one(QUEUE, {serviceQueueId: queue.serviceQueueId}),
            end: one("moqui.entity.EntityAuditLog", {
                changedEntityName: QUEUE,
                changedFieldName: "thruDate",
                pkPrimaryValue: queue.serviceQueueId
            })
        }
    },
    then(r) {
        r.saved.error == ""
        r.policy.createdByUserId == state.admin
        r.policy.changeReason == "Same window, a reason"
        r.policy.returnExceptionSelfApproval == "Y"
        r.policy.orderChangeApprovalDays == 3
        r.policy.fallbackOwnerPartyId == employee
        r.before.thruDate != null && r.before.changeReason == null
        r.ended.error == ""
        r.queue.changeReason == "Opened" && r.queue.createdByUserId == state.admin
        r.end.changeReason == "Closed" && r.end.changedByUserId == state.admin
    }
})

feature("a case type, the defaults and a queue saved again keep what is not given and clear what is given empty", {
    when() {
        const saver = (service, entity, idField, keys) => parameters => {
            const out = run(state.admin, S + service, Object.assign({}, keys, parameters))
            return out.error || one(entity, {[idField]: out[idField]})
        }
        const type = saver("save#ServiceRequestType", "mantle.request.support.ServiceRequestType", "serviceRequestTypeId", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtInformation"
        })
        type({
            serviceEnabled: "Y",
            defaultCategoryId: state.queue,
            customerLabel: "Question",
            defaultPriority: 5,
            caseWorkflowId: "CwfDefault"
        })
        // as the Case types form sends it: every field it shows, none for the workflow
        const shown = type({
            serviceEnabled: "Y",
            defaultCategoryId: state.queue,
            customerLabel: null,
            defaultPriority: 5,
            publicAvailable: "N"
        })
        const unsent = type({publicAvailable: "Y"})
        const noWorkflow = type({caseWorkflowId: ""})
        type({serviceEnabled: "N", defaultCategoryId: ""})
        const defaults = saver("save#ServiceDefaults", "mantle.request.support.ServicePolicy", "servicePolicyId", {
            organizationPartyId: org
        })
        const before = defaults({autoCloseDays: 9, resolutionRequired: "N"})
        const keptDefaults = defaults({reopenWindowDays: 14})
        const noAutoClose = defaults({autoCloseDays: "", resolutionRequired: "Y"})
        const made = run(state.admin, S + "save#ServiceQueue", {
            organizationPartyId: org,
            description: "Support Spec Kept",
            offeredTypeEnumIds: "RqtSupport"
        })
        const queue = saver("save#ServiceQueue", "mantle.request.support.ServiceQueue", "serviceQueueId", {
            requestCategoryId: made.requestCategoryId
        })
        const keptQueue = queue({description: "Support Spec Kept 2"})
        const anyType = queue({offeredTypeEnumIds: null})
        // a case left in a queue that ends is still its organization's service managers', but not one of a restricted queue
        const leftIn = visibility => {
            const {requestCategoryId} = run(state.admin, S + "save#ServiceQueue", {
                organizationPartyId: org,
                description: "Support Spec Ended " + visibility,
                responsibleTeamPartyId: state.team,
                visibilityEnumId: visibility
            })
            const requestId = request(state.agent, {customerPartyId: customer, requestCategoryId})
            run(state.admin, S + "save#ServiceQueue", {requestCategoryId, end: true})
            const change = user => code(run(user, S + "update#Case", {requestId, priority: 3}))
            return [state.manager, state.agent].map(change)
        }
        const ended = {team: leftIn("SqvTeam"), restricted: leftIn("SqvRestricted")}
        queue({end: true})
        return {shown, unsent, noWorkflow, before, keptDefaults, noAutoClose, keptQueue, anyType, ended}
    },
    then({shown, unsent, noWorkflow, before, keptDefaults, noAutoClose, keptQueue, anyType, ended}) {
        ended.team == ["", "RECORD_UNAVAILABLE"] && ended.restricted == ["RECORD_UNAVAILABLE", "RECORD_UNAVAILABLE"]
        shown.caseWorkflowId == "CwfDefault" && shown.customerLabel == null
        unsent.caseWorkflowId == "CwfDefault" && unsent.serviceEnabled == "Y" && unsent.defaultPriority == 5
        unsent.defaultCategoryId == state.queue && unsent.publicAvailable == "Y"
        noWorkflow.caseWorkflowId == null && noWorkflow.publicAvailable == "Y"
        before.autoCloseDays == 9 && before.defaultCategoryId == state.queue
        keptDefaults.autoCloseDays == 9 && keptDefaults.resolutionRequired == "N"
        noAutoClose.autoCloseDays == null && noAutoClose.defaultCategoryId == state.queue
        keptQueue.offeredTypeEnumIds == "RqtSupport" && anyType.offeredTypeEnumIds == null
    }
})

feature("the case rule after the commit: a customer's submitted request moves into the type's queue with its organization", {
    when() {
        const requestId = request(state.agent, {customerPartyId: customer})
        const profile = profileOf(requestId)
        return {
            profile,
            request: one(REQUEST, {requestId}),
            orgParty: current("mantle.request.RequestParty", {requestId, roleTypeId: "OrgInternal"})[0]
        }
    },
    then({profile, request, orgParty}) {
        profile != null
        profile.caseWorkflowId == "CwfDefault"
        profile.intakeCategoryId == state.queue
        request.requestCategoryId == state.queue
        !orgParty && request.organizationPartyId == org
    }
})

feature("on every path: a draft submitted, a Customer party added, a move into a queue, a project's request, a shared customer", {
    when() {
        const draft = request(state.agent, {customerPartyId: customer, statusId: "ReqDraft"})
        const draftProfile = profileOf(draft, false)
        // a note written before it is a case: the search has it until then
        const noteId = ec.resource
            .script("component://mr-mantle/service/mantle/record/RecordNotes.js")
            .create(REQUEST, draft, {body: "Spec note of the draft", audienceEnumId: "RecInternal"})
        ec.search.indexDocuments(ec.entity.getDataDocuments("MantleRequest", {requestId: draft}))
        const indexedNotes = () =>
            Array.from(ec.search.getDocument("MantleRequest", draft)?.communicationEvents || [], event => event.communicationEventId)
        const indexed = {noteId, before: indexedNotes()}
        run(state.agent, R + "update#Request", {requestId: draft, statusId: "ReqSubmitted"})
        const noCustomer = request(state.agent, {})
        const beforeCustomer = profileOf(noCustomer, false)
        run(state.agent, R + "update#Request", {requestId: noCustomer, customerPartyId: customer})
        const plainCategory = call("create#mantle.request.RequestCategory", {description: "Spec plain"}).requestCategoryId
        const moved = request(state.agent, {
            customerPartyId: customer,
            requestTypeEnumId: "RqtInformation",
            requestCategoryId: plainCategory
        })
        const plainProfile = profileOf(moved, false)
        run(state.agent, R + "update#Request", {requestId: moved, requestCategoryId: state.billing})
        call("mantle.work.ProjectServices.create#Project", {
            workEffortId: "SCSPRJ",
            workEffortName: "Support spec project",
            assignToPartyId: "EX_JOHN_DOE",
            assignRoleTypeId: "ProjectManager"
        })
        call("mantle.work.ProjectServices.store#ProjectSetting", {
            workEffortId: "SCSPRJ",
            settingTypeEnumId: "WstRequestFromWork",
            settingValue: "Y"
        })
        state.projectCase = request(state.agent, {customerPartyId: customer, rootWorkEffortId: "SCSPRJ"})
        const sharedCase = request(state.agent, {customerPartyId: shared})
        const employeeRequest = request(state.agent, {customerPartyId: employee})
        // a customer contact's own request with no Customer party (as Chat files one): the contact is the customer
        const contact = user("CONTACT", [], null)
        call("create#mantle.party.PartyRole", {partyId: contact, roleTypeId: "Customer"})
        call("update#mantle.party.Party", {partyId: contact, ownerPartyId: org})
        const contactRequest = request(contact, {})
        const otherRequest = request(state.agent, {customerPartyId: otherCustomer})
        // staff who are customers too, and a customer's contacts, file their own requests as staff: never a case (Nov 5)
        call("create#mantle.party.PartyRole", {partyId: state.reader, roleTypeId: "Customer"})
        call("create#mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtContact",
            fromPartyId: state.reader,
            toPartyId: customer,
            fromDate: since
        })
        const staffRequest = request(state.reader, {})
        // a request already in progress given a Customer party is not made a case (only a Submitted one, or a move into a queue)
        const inProgress = request(state.agent, {statusId: "ReqInProgress"})
        run(state.agent, R + "update#Request", {requestId: inProgress, customerPartyId: customer})
        return {
            draftProfile,
            draftCase: profileOf(draft),
            beforeCustomer,
            customerCase: profileOf(noCustomer),
            plainProfile,
            movedCase: profileOf(moved),
            contactCase: profileOf(contactRequest),
            contactCustomer: current("mantle.request.RequestParty", {requestId: contactRequest, roleTypeId: "Customer"})[0],
            projectCase: profileOf(state.projectCase),
            sharedCase: profileOf(sharedCase),
            employee: call(S + "ensure#CaseProfile", {requestId: employeeRequest}),
            other: call(S + "ensure#CaseProfile", {requestId: otherRequest}),
            staff: call(S + "ensure#CaseProfile", {requestId: staffRequest}),
            inProgress: call(S + "ensure#CaseProfile", {requestId: inProgress}),
            indexed: Object.assign(indexed, {after: indexedNotes()})
        }
    },
    then(r) {
        r.indexed.before == [r.indexed.noteId] && r.indexed.after == []
        r.draftProfile == null
        r.draftCase != null
        r.beforeCustomer == null
        r.customerCase != null
        r.plainProfile == null
        r.movedCase.intakeCategoryId == state.billing
        r.contactCase != null
        r.contactCustomer.partyId == prefix + "_CONTACT"
        r.projectCase != null
        r.sharedCase != null
        r.employee.isCase == false
        r.other.isCase == false
        r.staff.isCase == false
        r.inProgress.isCase == false
    }
})

feature(
    "create#Case: the case with its parties and profile in one call; a customer, organization or user it may not have refused",
    {
        when() {
            const made = run(state.agent, S + "create#Case", {
                organizationPartyId: org,
                customerPartyId: customer,
                requestName: "Broken thermostat",
                requestCategoryId: state.queue,
                contactPartyId: employee,
                assigneePartyId: state.agent
            })
            state.case = made.requestId
            return {
                made,
                profile: one(PROFILE, {requestId: made.requestId}),
                request: one(REQUEST, {requestId: made.requestId}),
                parties: current("mantle.request.RequestParty", {requestId: made.requestId})
                    .map(row => row.roleTypeId + ":" + row.partyId)
                    .sort(),
                otherCustomer: run(state.agent, S + "create#Case", {
                    organizationPartyId: org,
                    customerPartyId: otherCustomer,
                    requestName: "x"
                }),
                outsider: run(state.outsider, S + "create#Case", {
                    organizationPartyId: otherOrg,
                    customerPartyId: otherCustomer,
                    requestName: "x"
                }),
                reader: run(state.reader, S + "create#Case", {
                    organizationPartyId: org,
                    customerPartyId: customer,
                    requestName: "x"
                }),
                wrongType: run(state.agent, S + "create#Case", {
                    organizationPartyId: org,
                    customerPartyId: customer,
                    requestName: "x",
                    requestCategoryId: state.privacy
                })
            }
        },
        then(r) {
            r.made.error == ""
            r.profile != null
            r.request.statusId == "ReqSubmitted"
            r.request.priority == 4
            r.request.organizationPartyId == org
            r.parties.includes("Customer:" + customer)
            r.parties.includes("Reporter:" + employee)
            r.parties.includes("Assignee:" + state.agent)
            code(r.otherCustomer) == "CUSTOMER_UNAVAILABLE"
            code(r.outsider) == "RECORD_UNAVAILABLE"
            code(r.reader) == "PERMISSION_DENIED"
            code(r.wrongType) == "QUEUE_UNAVAILABLE"
        }
    }
)

feature("update#Case, its moves and tags: another agent's case a manager's only; an assignee of the team; a stale revision", {
    when() {
        const outsideTeam = run(state.agent, S + "update#Case", {requestId: state.case, assigneePartyId: state.reader})
        const toAgent2 = run(state.agent, S + "update#Case", {requestId: state.case, assigneePartyId: state.agent2, priority: 2})
        const notMine = run(state.agent, S + "update#Case", {requestId: state.case, priority: 3})
        // the same rule on a move and the tags: the case is agent2's now
        const notMineMove = run(state.agent, S + "transition#Case", {requestId: state.case, toStatusId: "ReqWaitingCustomer"})
        const notMineTags = run(state.agent, S + "set#CaseTags", {
            requestId: state.case,
            recordTagDefinitionIds: [state.tags.RtgBilling],
            mode: "add"
        })
        const stale = run(state.admin, S + "update#Case", {requestId: state.case, priority: 3, caseRevision: 1})
        const otherQueue = run(state.admin, S + "update#Case", {requestId: state.case, requestCategoryId: "SCS_NO_SUCH"})
        const byManager = run(state.admin, S + "update#Case", {
            requestId: state.case,
            requestCategoryId: state.billing,
            caseRevision: toAgent2.revision
        })
        // Big-Reviews1 6.11 (B-8): a type the organization service-enables, and not another (then put back)
        const typeBefore = one(REQUEST, {requestId: state.case}).requestTypeEnumId
        const offType = run(state.admin, S + "update#Case", {requestId: state.case, requestTypeEnumId: "RqtMaintenance"})
        const newType = run(state.admin, S + "update#Case", {requestId: state.case, requestTypeEnumId: "RqtPrivacy"})
        const typeAfter = one(REQUEST, {requestId: state.case}).requestTypeEnumId
        // a warranty claim is a claim by its type (its evidence first), so no case is retyped into or out of one; a queue that
        // takes one type alone (the Privacy queue) takes no other
        const toWarranty = run(state.admin, S + "update#Case", {requestId: state.case, requestTypeEnumId: "RqtWarranty"})
        const rules = ec.resource.script("component://mr-mantle/service/mantle/request/SupportCases.js")
        const fromWarranty = rules.retypeRefusal(org, null, "RqtWarranty", "RqtSupport")
        const notOffered = rules.retypeRefusal(org, rules.queueOf(state.privacy).queue, "RqtPrivacy", "RqtSupport")
        run(state.admin, S + "update#Case", {requestId: state.case, requestTypeEnumId: typeBefore})
        return {
            toWarranty,
            fromWarranty,
            notOffered,
            offType,
            newType,
            typeAfter,
            outsideTeam,
            toAgent2,
            notMine,
            notMineMove,
            notMineTags,
            stale,
            otherQueue,
            byManager,
            request: one(REQUEST, {requestId: state.case}),
            assignee: current("mantle.request.RequestParty", {requestId: state.case, roleTypeId: "Assignee"})[0]
        }
    },
    then(r) {
        code(r.outsideTeam) == "ASSIGNEE_UNAVAILABLE"
        r.toAgent2.error == ""
        code(r.notMine) == "CASE_NOT_YOURS"
        code(r.notMineMove) == "CASE_NOT_YOURS"
        code(r.notMineTags) == "CASE_NOT_YOURS"
        code(r.stale) == "STALE_CASE"
        code(r.otherQueue) == "QUEUE_UNAVAILABLE"
        r.byManager.error == ""
        r.request.priority == 2
        r.request.requestCategoryId == state.billing
        r.assignee.partyId == state.agent2
        code(r.offType) == "TYPE_UNAVAILABLE"
        r.newType.error == "" && r.typeAfter == "RqtPrivacy"
        code(r.toWarranty) == "TYPE_OWNED"
        r.fromWarranty?.code == "TYPE_OWNED"
        r.notOffered?.code == "TYPE_NOT_OFFERED"
    }
})

feature("transition#Case by its workflow: a pause, a resolution required, a reopen with a reason; a move it has not refused", {
    when() {
        const A = state.agent2
        const waiting = run(A, S + "transition#Case", {requestId: state.case, toStatusId: "ReqWaitingCustomer"})
        const toDraft = run(A, S + "transition#Case", {requestId: state.case, toStatusId: "ReqDraft"})
        const noResolution = run(A, S + "transition#Case", {requestId: state.case, toStatusId: "ReqCompleted"})
        const resolved = run(A, S + "transition#Case", {
            requestId: state.case,
            toStatusId: "ReqCompleted",
            resolutionEnumId: "RrFixed"
        })
        const resolvedRequest = one(REQUEST, {requestId: state.case})
        const noReason = run(A, S + "transition#Case", {requestId: state.case, toStatusId: "ReqInProgress"})
        const reopened = run(A, S + "transition#Case", {
            requestId: state.case,
            toStatusId: "ReqInProgress",
            reason: "Still broken"
        })
        return {
            waiting,
            toDraft,
            noResolution,
            resolved,
            resolvedRequest,
            noReason,
            reopened,
            request: one(REQUEST, {requestId: state.case})
        }
    },
    then(r) {
        r.waiting.statusLabel == "Waiting for customer"
        code(r.toDraft) == "TRANSITION_NOT_ALLOWED"
        code(r.noResolution) == "RESOLUTION_REQUIRED"
        r.resolved.error == ""
        r.resolvedRequest.requestResolutionEnumId == "RrFixed"
        code(r.noReason) == "REASON_REQUIRED"
        r.reopened.error == ""
        r.request.statusId == "ReqInProgress"
        r.request.requestResolutionEnumId == "RrUnresolved"
    }
})

// M9 (plans/archive/Data-Model-Review.md): a case workflow is a StatusFlow, the case names it (Request.statusFlowId, the entity's
// status-flow-field) and the engine lets its status make only that flow's moves
feature("a case's status follows its workflow's StatusFlow: its own moves allowed, another flow's move refused", {
    when() {
        const A = state.admin
        const defaultCase = one(REQUEST, {requestId: state.case})
        const plain = one(REQUEST, {requestId: request(state.agent, {requestTypeEnumId: "RqtSupport"})})
        const made = run("john.doe", S + "save#CaseWorkflow", {
            description: "Spec workflow",
            statusId: "ReqSubmitted",
            toStatusId: "ReqInProgress"
        })
        const flowId = made.caseWorkflowId
        // all organizations share the workflows: an administrator of one of them does not change one
        const byOne = run(A, S + "save#CaseWorkflow", {caseWorkflowId: flowId, statusId: "ReqInProgress", toStatusId: "ReqOnHold"})
        run("john.doe", S + "save#CaseWorkflow", {caseWorkflowId: flowId, statusId: "ReqInProgress", toStatusId: "ReqOnHold"})
        const moves = () =>
            rows("moqui.basic.StatusFlowTransition", {statusFlowId: flowId})
                .map(row => row.statusId + ">" + row.toStatusId)
                .sort()
        const flowMoves = moves()
        // a case of the type while the type names the workflow: made on its flow (create#Request; the flow is create-only)
        const type = current("mantle.request.support.ServiceRequestType", {
            organizationPartyId: org,
            requestTypeEnumId: "RqtSupport"
        })[0]
        const typeWorkflowId = type.caseWorkflowId
        type.caseWorkflowId = flowId
        type.update()
        const requestId = request(state.agent, {customerPartyId: customer})
        type.caseWorkflowId = typeWorkflowId
        type.update()
        const made2 = one(REQUEST, {requestId})
        const profile = profileOf(requestId)
        // Submitted to Completed is a move of the default workflow and of the Default flow, not of this one, which has a move
        // of its own from Submitted; Cancelled is the system's from any open status (a merge), but a person's only by a move
        const engineRefused = run(A, "update#mantle.request.Request", {requestId, statusId: "ReqCompleted"})
        const caseRefused = run(A, S + "transition#Case", {
            requestId,
            toStatusId: "ReqCancelled",
            resolutionEnumId: "RrRejected"
        })
        const started = run(A, S + "transition#Case", {requestId, toStatusId: "ReqInProgress"})
        const held = run(A, S + "transition#Case", {requestId, toStatusId: "ReqOnHold"})
        run("john.doe", S + "save#CaseWorkflow", {
            caseWorkflowId: flowId,
            statusId: "ReqSubmitted",
            toStatusId: "ReqInProgress",
            end: true
        })
        // a workflow whose first move starts tomorrow strands no case: until then its flow is the Default flow's moves
        const later = run("john.doe", S + "save#CaseWorkflow", {
            description: "Spec workflow from tomorrow",
            statusId: "ReqSubmitted",
            toStatusId: "ReqReviewed",
            fromDate: Number(ec.user.timestampMillis(ec.user.nowTimestamp)) + 86400000
        }).caseWorkflowId
        const laterMoves = rows("moqui.basic.StatusFlowTransition", {statusFlowId: later}).map(
            row => row.statusId + ">" + row.toStatusId
        )
        return {
            laterMoves,
            defaultCase,
            plain,
            made,
            byOne,
            flowMoves,
            engineRefused,
            caseRefused,
            started,
            held,
            made2,
            profile,
            after: one(REQUEST, {requestId}),
            endedMoves: moves(),
            flow: one("moqui.basic.StatusFlow", {statusFlowId: flowId})
        }
    },
    then(r) {
        r.defaultCase.statusFlowId == "CwfDefault"
        r.plain.statusFlowId == null
        r.made.error == "" && r.flow.statusTypeId == "Request" && r.flow.managedBy == "mr-mantle"
        code(r.byOne) == "PERMISSION_DENIED"
        r.flowMoves.includes("ReqSubmitted>ReqInProgress") && r.flowMoves.includes("ReqInProgress>ReqOnHold")
        !r.flowMoves.includes("ReqSubmitted>ReqCompleted") && !r.flowMoves.includes("ReqInProgress>ReqCompleted")
        r.flowMoves.includes("ReqSubmitted>ReqCancelled") && r.flowMoves.includes("ReqCompleted>ReqInProgress")
        r.made2.statusFlowId == r.made.caseWorkflowId && r.profile.caseWorkflowId == r.made.caseWorkflowId
        /Status change not allowed/.test(r.engineRefused.error)
        code(r.caseRefused) == "TRANSITION_NOT_ALLOWED"
        r.started.error == "" && r.held.error == ""
        r.after.statusId == "ReqOnHold"
        r.endedMoves.includes("ReqInProgress>ReqOnHold") && !r.endedMoves.includes("ReqInProgress>ReqCompleted")
        r.endedMoves.includes("ReqSubmitted>ReqCompleted")
        r.laterMoves.includes("ReqSubmitted>ReqInProgress") && r.laterMoves.includes("ReqSubmitted>ReqCompleted")
    }
})

feature("only a case workflow is chosen and changed, but a setting keeps the flow it has; a need of a move that is not given stays", {
    when() {
        const flowId = prefix + "_OTHER_FLOW"
        call("create#moqui.basic.StatusFlow", {statusFlowId: flowId, statusTypeId: "Request", description: "Kept in Tools"})
        const save = parameters => run(state.admin, S + "save#ServiceDefaults", {organizationPartyId: org, ...parameters})
        const move = (caseWorkflowId, parameters) =>
            run("john.doe", S + "save#CaseWorkflow", {caseWorkflowId, statusId: "ReqSubmitted", toStatusId: "ReqInProgress", ...parameters})
        const chosen = [
            save({caseWorkflowId: flowId}),
            run(state.admin, S + "save#ServiceRequestType", {
                organizationPartyId: org,
                requestTypeEnumId: "RqtInformation",
                caseWorkflowId: flowId
            }),
            move(flowId)
        ].map(code)
        const policyOf = () => current("mantle.request.support.ServicePolicy", {organizationPartyId: org})[0]
        const policy = policyOf()
        const before = policy.caseWorkflowId
        policy.caseWorkflowId = flowId
        policy.update()
        const kept = [save({caseWorkflowId: flowId, reopenWindowDays: 14}).error, policyOf().caseWorkflowId]
        kept.push(save({caseWorkflowId: before}).error, policyOf().caseWorkflowId)
        const caseWorkflowId = move(null, {description: "Spec needs", manageRequired: "Y"}).caseWorkflowId
        // a workflow made before StatusFlow.managedBy was there
        const flow = one("moqui.basic.StatusFlow", {statusFlowId: caseWorkflowId})
        flow.managedBy = null
        flow.update()
        const again = move(caseWorkflowId).error
        const needs = current("mantle.request.support.CaseTransition", {caseWorkflowId}).map(row => row.manageRequired)
        const {error: noMove} = move(caseWorkflowId, {statusId: "ReqOnHold", toStatusId: "ReqWaitingCustomer"})
        // a move that a user of another language saves has the Default flow's name as it was typed
        const nameOf = statusFlowId =>
            one("moqui.basic.StatusFlowTransition", {statusFlowId, statusId: "ReqSubmitted", toStatusId: "ReqReviewed"}).transitionName
        const inSpanish = body => {
            ec.user.setLocale("es")
            try {
                return body()
            } finally {
                ec.user.setLocale("en_US")
            }
        }
        inSpanish(() =>
            ec.service.sync().name(S + "save#CaseWorkflow").parameters({caseWorkflowId, statusId: "ReqSubmitted", toStatusId: "ReqReviewed"}).call()
        )
        const names = [nameOf(caseWorkflowId), nameOf("Default"), inSpanish(() => nameOf("Default"))]
        return {names, before, chosen, kept, again, needs, noMove, managedBy: one("moqui.basic.StatusFlow", {statusFlowId: caseWorkflowId}).managedBy}
    },
    then({names, before, chosen, kept, again, needs, noMove, managedBy}) {
        chosen == ["WORKFLOW_UNKNOWN", "WORKFLOW_UNKNOWN", "WORKFLOW_UNKNOWN"]
        kept == ["", prefix + "_OTHER_FLOW", "", before]
        names[0] == names[1] && names[2] != names[1]
        again == ""
        needs == ["Y"]
        managedBy == "mr-mantle"
        noMove.includes("A request does not move from On hold to Waiting for customer")
    }
})

feature("tags on a case: added, replaced (the old one ended), an unknown tag refused", {
    when() {
        const create = {organizationPartyId: org, tagCode: "Customer", description: "Customer follow-up"}
        const own = run(state.admin, S + "save#CaseTagDefinition", create)
        const blocked = run(state.otherAdmin, S + "save#CaseTagDefinition", {
            ...create,
            recordTagDefinitionId: own.recordTagDefinitionId
        })
        const agent = run(state.agent, S + "save#CaseTagDefinition", {
            ...create,
            recordTagDefinitionId: own.recordTagDefinitionId
        })
        const deletion = run(state.admin, "delete#mantle.record.RecordTagDefinition", {
            recordTagDefinitionId: own.recordTagDefinitionId
        })
        const forged = run(state.agent2, "create#mantle.record.RecordTag", {
            recordEntityName: "mantle.request.Request",
            recordId: state.case,
            organizationPartyId: org,
            userId: state.agent,
            recordTagDefinitionId: state.tags.RtgProduct,
            fromDate: ec.user.nowTimestamp
        })
        // a request that is no case has no edit rule for a tag (TAG_EDIT_DENIED), whoever owns its organization
        const plainId = prefix + "_PLAIN_TAG"
        run("john.doe", "create#" + REQUEST, {requestId: plainId, organizationPartyId: org, requestName: "Plain", statusId: "ReqDraft"})
        const plain = run(state.admin, "create#mantle.record.RecordTag", {
            recordEntityName: REQUEST,
            recordId: plainId,
            recordTagDefinitionId: state.tags.RtgProduct,
            fromDate: ec.user.nowTimestamp
        })
        // a registered type whose registration names no edit rule (a party) is not tagged either
        const partyTag = run(state.admin, "create#mantle.record.RecordTag", {
            recordEntityName: "mantle.party.Party",
            recordId: customer,
            recordTagDefinitionId: state.tags.RtgProduct,
            fromDate: ec.user.nowTimestamp
        })
        const manual = run(state.admin, "create#mantle.record.RecordTag", {
            recordEntityName: "mantle.request.Request",
            recordId: state.case,
            organizationPartyId: org,
            recordTagDefinitionId: state.otherTagId,
            fromDate: ec.user.nowTimestamp
        })
        const added = run(state.agent2, S + "set#CaseTags", {requestId: state.case, recordTagDefinitionIds: [state.tags.RtgBilling, state.tags.RtgVip]})
        const replaced = run(state.agent2, S + "set#CaseTags", {
            requestId: state.case,
            recordTagDefinitionIds: [state.tags.RtgShipping],
            mode: "replace"
        })
        const unknown = run(state.agent2, S + "set#CaseTags", {requestId: state.case, recordTagDefinitionIds: ["RrFixed"]})
        const foreign = run(state.agent2, S + "set#CaseTags", {
            requestId: state.case,
            recordTagDefinitionIds: [state.otherTagId]
        })
        const again = run(state.agent2, S + "set#CaseTags", {
            requestId: state.case,
            recordTagDefinitionIds: [state.tags.RtgBilling]
        })
        run(state.agent2, S + "set#CaseTags", {
            requestId: state.case,
            recordTagDefinitionIds: [state.tags.RtgBilling],
            mode: "remove"
        })
        return {
            own,
            blocked,
            agent,
            manual,
            deletion,
            forged,
            added,
            replaced,
            unknown,
            foreign,
            again,
            plain,
            partyTag,
            plainIsCase: !!one("mantle.request.support.CaseProfile", {requestId: plainId}),
            rows: rows("mantle.record.RecordTag", {recordEntityName: "mantle.request.Request", recordId: state.case})
        }
    },
    then(r) {
        r.own.error == ""
        !!r.own.recordTagDefinitionId
        code(r.agent) == "PERMISSION_DENIED"
        code(r.blocked) == "PERMISSION_DENIED"
        code(r.manual) == "TAG_UNKNOWN"
        !r.plainIsCase && code(r.plain) == "TAG_EDIT_DENIED"
        code(r.partyTag) == "TAG_EDIT_DENIED"
        code(r.deletion) == "TAG_HISTORY"
        code(r.forged) == "TAG_AUTHOR"
        code(r.foreign) == "TAG_UNKNOWN"
        r.rows.every(row => row.organizationPartyId === org && row.userId === state.agent2)
        r.added.recordTagDefinitionIds.length == 2
        r.replaced.recordTagDefinitionIds.join() == state.tags.RtgShipping
        code(r.unknown) == "TAG_UNKNOWN"
        r.again.recordTagDefinitionIds.length == 2
        r.rows.length == 4
        r.rows.every(row => !!row.recordTagId)
        new Set(r.rows.map(row => row.recordTagId)).size == 4
        r.rows.filter(row => row.recordTagDefinitionId === state.tags.RtgBilling && row.thruDate).length == 2
        r.rows.filter(row => !row.thruDate).length == 1
    }
})

// Big-Reviews1 6.11 (Easy-Wins C2-5): a policy editor retires a tag; it leaves the choices and is put on no case again, a case
// that has it keeps it, and an agent or another organization's editor may not retire it
feature("a retired tag is offered no more and put on no case again; a case keeps it; its policy editor retires it", {
    when() {
        const tags = ec.resource.script("component://mr-mantle/service/mantle/record/RecordTags.js")
        const made = run(state.admin, S + "save#CaseTagDefinition", {
            organizationPartyId: org,
            tagCode: "Retiring",
            description: "Retiring"
        })
        const tagId = made.recordTagDefinitionId
        const retire = (username, restore = false) =>
            run(username, S + "retire#CaseTagDefinition", {organizationPartyId: org, recordTagDefinitionId: tagId, restore})
        const added = run(state.agent2, S + "set#CaseTags", {requestId: state.case, recordTagDefinitionIds: [tagId]})
        const byAgent = retire(state.agent)
        const byOther = retire(state.otherAdmin)
        const retired = retire(state.admin)
        login(state.admin)
        const offered = tags.choices(org).some(row => row.recordTagDefinitionId === tagId)
        const listed = tags.definitions(org).find(row => row.recordTagDefinitionId === tagId)
        login("john.doe")
        const setTags = (mode, username = state.agent2) =>
            run(username, S + "set#CaseTags", {requestId: state.case, recordTagDefinitionIds: [tagId], mode})
        const kept = setTags("replace")
        setTags("remove")
        const again = setTags("add")
        const restored = retire(state.admin, true)
        const afterRestore = setTags("add")
        setTags("remove")
        return {made, added, byAgent, byOther, retired, offered, listed, kept, again, restored, afterRestore, tagId}
    },
    then(r) {
        r.made.error == "" && r.added.error == ""
        code(r.byAgent) == "PERMISSION_DENIED"
        code(r.byOther) == "PERMISSION_DENIED"
        r.retired.error == ""
        !r.offered
        !!r.listed?.retiredDate
        r.kept.recordTagDefinitionIds.includes(r.tagId)
        code(r.again) == "TAG_RETIRED"
        r.restored.error == "" && r.afterRestore.error == ""
    }
})

feature("update#Request refuses a case's close and due date from any other path (CASE_MANAGED), not a plain request's", {
    when() {
        const plain = request(state.admin, {})
        return {
            close: run(state.admin, R + "update#Request", {
                requestId: state.case,
                statusId: "ReqCancelled",
                requestResolutionEnumId: "RrRejected"
            }),
            due: run(state.admin, R + "update#Request", {requestId: state.case, responseRequiredDate: ec.user.nowTimestamp}),
            date: run(state.admin, R + "update#Request", {requestId: state.case, requestDate: new Date(Date.now() - 86400000)}),
            type: run(state.admin, R + "update#Request", {requestId: state.case, requestTypeEnumId: "RqtWarranty"}),
            // cleared is changed; a field given as it is, or blank where the case has none, is not
            blank: ["statusId", "priority", "requestCategoryId"].map(field =>
                run(state.admin, R + "update#Request", {requestId: state.case, [field]: ""})
            ),
            asIs: run(state.admin, R + "update#Request", {
                requestId: state.case,
                requestDate: one(REQUEST, {requestId: state.case}).requestDate,
                statusId: one(REQUEST, {requestId: state.case}).statusId,
                requestResolutionEnumId: one(REQUEST, {requestId: state.case}).requestResolutionEnumId || ""
            }),
            // another change of a case with a due date (its service level's) is not refused
            name:
                (call("update#" + REQUEST, {requestId: state.case, responseRequiredDate: new Date(Date.now() + 7200000)}),
                run(state.admin, R + "update#Request", {requestId: state.case, requestName: "Broken thermostat, again"})),
            plainClose: run(state.admin, R + "update#Request", {
                requestId: plain,
                statusId: "ReqCompleted",
                requestResolutionEnumId: "RrCompleted",
                requestDate: new Date(Date.now() - 86400000),
                responseRequiredDate: ec.user.nowTimestamp
            }),
            caseRequest: one(REQUEST, {requestId: state.case}),
            audit: rows("moqui.entity.EntityAuditLog", {
                changedEntityName: REQUEST,
                pkPrimaryValue: state.case,
                changedFieldName: "requestCategoryId"
            })
        }
    },
    then(r) {
        code(r.close) == "CASE_MANAGED"
        code(r.due) == "CASE_MANAGED"
        code(r.date) == "CASE_MANAGED"
        code(r.type) == "CASE_MANAGED"
        r.blank.every(out => code(out) === "CASE_MANAGED")
        r.asIs.error == ""
        r.name.error == ""
        r.plainClose.error == ""
        r.caseRequest.statusId == "ReqInProgress"
        r.audit.length >= 1
    }
})

feature("a case's work done leaves it open (a project's case too); Today leaves cases out; a client never sees a case", {
    when() {
        const workEffortId = call(R + "make#RequestWorkItem", {requestId: state.projectCase}).workEffortId
        call("mantle.work.TaskServices.set#TaskStatus", {workEffortId, statusId: "WeInProgress"})
        call("mantle.work.TaskServices.set#TaskStatus", {workEffortId, statusId: "WeComplete"})
        // Today: the assignee's due case is left out, a plain assigned request with a due date stays; both are due now,
        // inside today whatever the hour (an hour on is tomorrow after 23:00), and one already due is still listed
        const plain = request(state.agent, {assignToPartyId: state.agent2, responseRequiredDate: ec.user.nowTimestamp})
        call("update#" + REQUEST, {requestId: state.case, responseRequiredDate: ec.user.nowTimestamp})
        const today = call(R + "get#UserTodayRequests", {partyId: state.agent2}).items.map(item => item.requestId)
        // a client contact who filed a case does not see it, and does see a plain request it filed
        const client = user("CLIENT", ["PROJECT_CLIENT"])
        const clientCase = request(client, {customerPartyId: customer})
        const clientPlain = request(client, {})
        profileOf(clientCase)
        const visible = run(client, "mantle.party.CommunicationServices.get#ClientRecordVisibility", {
            requestIds: [clientCase, clientPlain]
        })
        return {projectCase: one(REQUEST, {requestId: state.projectCase}), today, plain, visible, clientCase, clientPlain}
    },
    then(r) {
        r.projectCase.statusId == "ReqReviewed"
        r.today.includes(r.plain)
        !r.today.includes(state.case)
        r.visible.isClient == true
        r.visible.visibleRequestIds.includes(r.clientPlain)
        !r.visible.visibleRequestIds.includes(r.clientCase)
    }
})

feature("a privacy case lands in the restricted Privacy queue and only its team sees it (record visibility)", {
    when() {
        const requestId = request(state.agent, {customerPartyId: customer, requestTypeEnumId: "RqtPrivacy"})
        const profile = profileOf(requestId)
        // the record link service for the two users, under the organization filter an app's groups have (MANTLE_USER_ORG)
        call("create#moqui.security.UserGroup", {userGroupId: "SCS_RLI", description: "Support case record links"})
        call("create#moqui.security.ArtifactGroup", {artifactGroupId: "SCS_RLI", description: "Support case record links"})
        call("create#moqui.security.ArtifactGroupMember", {
            artifactGroupId: "SCS_RLI",
            artifactTypeEnumId: "AT_SERVICE",
            artifactName: "mantle.party.CommunicationServices.get#RecordLinkInfo",
            nameIsPattern: "N",
            inheritAuthz: "Y"
        })
        call("create#moqui.security.ArtifactAuthz", {
            artifactAuthzId: "SCS_RLI",
            userGroupId: "SCS_RLI",
            artifactGroupId: "SCS_RLI",
            authzTypeEnumId: "AUTHZT_ALLOW",
            authzActionEnumId: "AUTHZA_ALL"
        })
        call("create#moqui.security.ArtifactAuthzFilter", {artifactAuthzId: "SCS_RLI", entityFilterSetId: "MANTLE_USER_ORG"})
        for (const userId of [state.agent2, state.admin])
            call("create#moqui.security.UserGroupMember", {userGroupId: "SCS_RLI", userId, fromDate: since})
        const seen = username => {
            login(username)
            call("mantle.party.PartyServices.setup#UserOrganizationInfo", {})
            ec.artifactExecution.enableAuthz()
            ec.message.pushErrors()
            try {
                return (
                    ec.service
                        .sync()
                        .name("mantle.party.CommunicationServices.get#RecordLinkInfo")
                        .parameters({
                            recordEntityName: REQUEST,
                            recordId: requestId,
                            checkOnly: true
                        })
                        .call()?.recordVisible === true
                )
            } finally {
                ec.message.clearErrors()
                ec.message.popErrors()
                ec.artifactExecution.disableAuthz()
                for (const name of ["userOrgIds", "filterOrgIds", "activeOrgId"]) delete ec.user.context[name]
                login("john.doe")
            }
        }
        // what is read of a case beside its page: its article suggestions, template values and clocks
        const readsOf = username =>
            [
                "mantle.request.KnowledgeServices.find#ArticleSuggestions",
                "mantle.request.SupportCaseServices.get#CaseTemplateValues",
                "mantle.request.SlaServices.get#CaseSlaHistory"
            ].map(name => code(run(username, name, {requestId})))
        // the clock datasets' rows: without the Privacy queue's for who is not of its team
        const clocksLeftOut = username => {
            const {filter} = run(username, "mantle.request.SlaServices.get#ClockRowFilter", {rowFilterParameters: {organizationField: "organizationPartyId"}})
            return Array.from(filter.bool?.none?.[0]?.field?.values || []).includes(state.privacy)
        }
        return {
            teamClocks: !clocksLeftOut(state.agent2),
            otherClocks: !clocksLeftOut(state.admin),
            profile,
            team: seen(state.agent2),
            notTeam: seen(state.admin),
            teamReads: readsOf(state.agent2),
            otherReads: readsOf(state.admin)
        }
    },
    then(r) {
        r.profile.intakeCategoryId == state.privacy
        r.team == true
        r.notTeam == false
        r.teamClocks == true
        r.otherClocks == false
        r.teamReads.every(refusal => !refusal)
        r.otherReads.every(refusal => refusal == "RECORD_UNAVAILABLE")
    }
})

// A party merge carries a case assignee's Assignee row to the party it is merged into (DuplicateServices merge#Parties under
// SupportCases.js withAssigneeWrite), past the RequestParty rule that refuses any other write of a case's assignee; a raw
// write of it is refused (CASE_IN_CUSTOMER_SERVICE).
feature("merging a party that was a case's assignee moves the assignment; a raw Assignee row on a case is refused", {
    when() {
        const made = run(state.agent, S + "create#Case", {
            organizationPartyId: org,
            customerPartyId: customer,
            requestName: "Merge spec case",
            requestCategoryId: state.queue
        })
        const requestId = made.requestId
        const [from, to] = [prefix + "_MERGE_FROM", prefix + "_MERGE_TO"]
        for (const partyId of [from, to]) {
            call("create#mantle.party.Party", {partyId, partyTypeEnumId: "PtyPerson"})
            call("create#mantle.party.Person", {partyId, firstName: "Merge", lastName: partyId})
        }
        // an assignee written as the case services write it, ending any earlier one
        const cases = ec.resource.script("component://mr-mantle/service/mantle/request/SupportCases.js")
        cases.withAssigneeWrite(requestId, () => {
            for (const row of current("mantle.request.RequestParty", {requestId, roleTypeId: "Assignee"})) {
                row.set("thruDate", ec.user.nowTimestamp)
                row.update()
            }
            call("create#mantle.request.RequestParty", {
                requestId,
                partyId: from,
                roleTypeId: "Assignee",
                fromDate: ec.user.nowTimestamp
            })
        })
        const raw = run(state.admin, "create#mantle.request.RequestParty", {
            requestId,
            partyId: to,
            roleTypeId: "Assignee",
            fromDate: ec.user.nowTimestamp
        })
        const merged = run("john.doe", "mantle.party.DuplicateServices.merge#Parties", {toPartyId: to, fromPartyId: from})
        return {
            made,
            raw,
            merged,
            assignees: current("mantle.request.RequestParty", {requestId, roleTypeId: "Assignee"}).map(row => row.partyId)
        }
    },
    then(r) {
        r.made.error == ""
        code(r.raw) == "CASE_IN_CUSTOMER_SERVICE"
        r.merged.error == ""
        r.assignees == [prefix + "_MERGE_TO"]
    }
})
