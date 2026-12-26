// An account's lifecycle (service/mantle/party/IdentityServices.xml, Lifecycle.js; mr-boss impl-admin P6, design-admin §4.1
// Offboarding): a global disable revokes access at once (sessions, app passwords, SSH keys) and disables the account for good,
// refused for a shared identity without ADMIN_IDENTITY_GLOBAL; a future end date is the account's terminateDate, with no job; one
// organization's removal ends that organization's relationships and keeps the other's access, memberships and resources, the
// operation still read in the organization it was requested for; a failing participant step (a service without the owned-resource
// contract, a transfer the owner refuses) does not undo the revocation and is retried, a transfer to a new owner through the
// owner's service (Mantle's calendar owner change), never to the operator nor to an outside user; restoration enables the account and reactivates no key, and a retry with the
// same operation key answers the first operation. The operators hold the framework's ADMIN_IDENTITY_* and Mantle's
// CALENDAR_OWNER_CHANGE through spec groups, never an app group. New spec, no Groovy original.
// Run: ./moq test mr-mantle --spec party/UserLifecycle
const S = "mantle.party.IdentityServices."
const dayMillis = 86400000
const effectiveTime = Date.now()
const run = String(effectiveTime).slice(-7)
const users = {}
const parties = {}
const operations = {}
let orgId
let otherOrgId
let calendarId

function result(name, params) {
    try {
        const out =
            ec.service
                .sync()
                .name(name)
                .parameters(params || {})
                .call() || {}
        const error = ec.message.hasError() ? ec.message.getErrorsString() : ""
        ec.message.clearErrors()
        return Object.assign({}, out, {error})
    } catch (e) {
        ec.message.clearErrors()
        return {error: String(e.message)}
    }
}
// as username with artifact authorization on, as a screen calls the services; a spec user (password Lantern-quartz-41!) has confirmed who
// they are just now (reauthenticate#User), as revoking another account's access needs (require#RecentAuth), unless stale
function as(username, action, stale = false) {
    ec.user.internalLoginUser(username)
    if (!stale && username.startsWith("ulc."))
        ec.service
            .sync()
            .name("org.moqui.sso.RecentAuthServices.reauthenticate#User")
            .parameters({password: "Lantern-quartz-41!"})
            .disableAuthz()
            .call()
    ec.artifactExecution.enableAuthz()
    try {
        return action()
    } finally {
        ec.artifactExecution.disableAuthz()
        login("john.doe")
    }
}
const rows = (entityName, conditions) => Array.from(ec.entity.find(entityName).condition(conditions).disableAuthz().list())
const one = (entityName, conditions) => rows(entityName, conditions)[0]
const operator = () => "ulc.operator." + run
const steps = operationId =>
    rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId}).sort((a, b) => a.stepSeqId.localeCompare(b.stepSeqId))
const make = (entityName, fields) => {
    const row = ec.entity.makeValue(entityName)
    row.setFields(fields, true, null, null)
    row.create()
}
// a live browser session, an app password and an SSH key of the account
function credentials(key) {
    const userId = users[key]
    make("moqui.server.Visit", {
        visitId: "ULC_" + key + run,
        userId,
        fromDate: ec.user.nowTimestamp,
        clientIpAddress: "192.0.2.7"
    })
    make("moqui.server.HttpSession", {sessionId: "ULC_S_" + key + run, userId, visitId: "ULC_" + key + run})
    make("moqui.security.UserAppPassword", {
        appPasswordId: "ULC_APP_" + key + run,
        userId,
        name: "Phone mail",
        passwordHash: "ulc-" + key + run,
        createdDate: ec.user.nowTimestamp
    })
    make("moqui.security.UserSshKey", {
        sshKeyId: "ULC_SSH_" + key + run,
        userId,
        fingerprint: "SHA256:ulc" + key + run,
        publicKey: "ssh-ed25519 AAAA ulc",
        fromDate: ec.user.nowTimestamp
    })
}

spec({
    stepwise: true,
    setupSpec() {
        login("john.doe")
    },
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        ec.artifactExecution.enableAuthz()
        login("john.doe")
    }
})

feature("two internal organizations, their operators, staff with sessions and keys, and a shared identity", {
    when() {
        orgId = call("mantle.party.PartyServices.create#Organization", {
            organizationName: "Lifecycle One Co",
            roleTypeId: "OrgInternal"
        }).partyId
        otherOrgId = call("mantle.party.PartyServices.create#Organization", {
            organizationName: "Lifecycle Two Co",
            roleTypeId: "OrgInternal"
        }).partyId
        const group = userGroupId =>
            rows("moqui.security.UserGroup", {userGroupId}).length ||
            call("create#moqui.security.UserGroup", {userGroupId, description: "Spec " + userGroupId})
        const grant = (userGroupId, userPermissionId) =>
            rows("moqui.security.UserGroupPermission", {userGroupId, userPermissionId}).length ||
            call("create#moqui.security.UserGroupPermission", {
                userGroupId,
                userPermissionId,
                fromDate: effectiveTime - dayMillis
            })
        group("ULC_OPERATORS")
        for (const permission of ["ADMIN_IDENTITY_VIEW", "ADMIN_IDENTITY_MANAGE", "CALENDAR_OWNER_CHANGE", "REPORT_OWNER_CHANGE"])
            grant("ULC_OPERATORS", permission)
        group("ULC_STAFF")
        const member = (userGroupId, userId) =>
            call("create#moqui.security.UserGroupMember", {userGroupId, userId, fromDate: effectiveTime - dayMillis})
        const person = (key, orgs) => {
            const username = "ulc." + key.toLowerCase() + "." + run
            parties[key] = call("mantle.party.PartyServices.create#Person", {firstName: key, lastName: "Lifecycle"}).partyId
            users[key] = call("mantle.party.PartyServices.create#PartyUserAccount", {
                partyId: parties[key],
                emailAddress: username + "@example.com",
                username,
                newPassword: "Lantern-quartz-41!",
                newPasswordVerify: "Lantern-quartz-41!"
            }).userId
            for (const org of orgs)
                call("create#mantle.party.PartyRelationship", {
                    relationshipTypeEnumId: "PrtEmployee",
                    fromPartyId: parties[key],
                    toPartyId: org,
                    toRoleTypeId: "OrgInternal",
                    fromDate: effectiveTime - dayMillis
                })
        }
        person("Operator", [orgId])
        member("ULC_OPERATORS", users.Operator)
        person("Heir", [orgId])
        for (const key of ["Leaver", "Later", "Retried", "Broken"]) {
            person(key, [orgId])
            member("ULC_STAFF", users[key])
        }
        person("Shared", [orgId, otherOrgId])
        member("ULC_STAFF", users.Shared)
        // an outside user (EXTERNAL_USER) of the organization, who may not own its resources
        person("Client", [orgId])
        group("ULC_CLIENTS")
        grant("ULC_CLIENTS", "EXTERNAL_USER")
        member("ULC_CLIENTS", users.Client)
        credentials("Leaver")
        credentials("Broken")
        // a shared calendar of Broken's, which offboarding hands to a new owner
        calendarId = call("create#mantle.work.calendar.Calendar", {
            calendarName: "Lifecycle team " + run,
            ownerPartyId: parties.Broken,
            calendarKindEnumId: "CalkShared",
            isDefault: "N"
        }).calendarId
    },
    then() {
        users.Operator && users.Shared && calendarId
    }
})

feature(
    "a global disable revokes access at once and disables the account for good; a shared identity needs ADMIN_IDENTITY_GLOBAL",
    {
        when() {
            // without a sign-in in the last five minutes the disable is refused whole: no operation, the account untouched
            const stale = as(
                operator(),
                () => result(S + "start#Lifecycle", {userId: users.Leaver, kind: "disable", reason: "Left the company"}),
                true
            )
            const staleAccount = one("moqui.security.UserAccount", {userId: users.Leaver})
            const staleOperations = rows("mantle.party.UserLifecycleOperation", {userId: users.Leaver}).length
            return Object.assign({stale, staleAccount, staleOperations}, as(operator(), () => {
                const preview = result(S + "preview#Lifecycle", {userId: users.Leaver, kind: "disable"})
                const shared = result(S + "preview#Lifecycle", {userId: users.Shared, kind: "disable"})
                const self = result(S + "preview#Lifecycle", {userId: users.Operator, kind: "disable"})
                const started = result(S + "start#Lifecycle", {
                    userId: users.Leaver,
                    kind: "disable",
                    reason: "Left the company",
                    expectedRevision: preview.account?.revision,
                    operationKey: "ULC-LEAVER-" + run
                })
                operations.leaver = started.operationId
                return {preview, shared, self, started}
            }))
        },
        then({stale, staleAccount, staleOperations, preview, shared, self, started}) {
            stale.applied == false && stale.reasonCode == "REAUTH_REQUIRED"
            staleAccount.disabled != "Y" && staleOperations == 0
            preview.allowed == true && preview.activeSessionCount == 1 && preview.credentialCount >= 2
            preview.movesResources == true
            shared.allowed == false && shared.reasonCode == "IDENTITY_GLOBAL"
            self.allowed == false && self.reasonCode == "SELF"
            started.applied == true && started.statusId == "UlopCompleted"
            const account = one("moqui.security.UserAccount", {userId: users.Leaver})
            account.disabled == "Y" && account.disabledDateTime == null
            one("moqui.server.HttpSession", {visitId: "ULC_Leaver" + run}) == null
            one("moqui.security.UserAppPassword", {appPasswordId: "ULC_APP_Leaver" + run}).revokedDate != null
            one("moqui.security.UserSshKey", {sshKeyId: "ULC_SSH_Leaver" + run}).thruDate != null
            steps(operations.leaver)
                .map(step => step.stepKind + ":" + step.statusId)
                .join() == "revokeAccess:UlstDone,disableAccount:UlstDone"
            // memberships stay on record, unchanged
            rows("moqui.security.UserGroupMember", {userId: users.Leaver, userGroupId: "ULC_STAFF"})[0].thruDate == null
            rows("moqui.entity.EntityAuditLog", {
                changedEntityName: "moqui.security.UserAccount",
                pkPrimaryValue: users.Leaver,
                changedFieldName: "disabled"
            }).some(row => row.changeReason == "Left the company")
        }
    }
)

feature("the calendars a leaver alone manages: an organization's, or its department's, is handed over by its own operator", {
    when() {
        const [departmentId, otherDepartmentId] = [orgId, otherOrgId].map(toPartyId => {
            const {partyId} = call("mantle.party.PartyServices.create#Organization", {
                organizationName: "Department of " + toPartyId,
                roleTypeId: "OrgDepartment"
            })
            call("create#mantle.party.PartyRelationship", {
                relationshipTypeEnumId: "PrtOrgRollup",
                fromPartyId: partyId,
                toPartyId,
                fromDate: effectiveTime - dayMillis
            })
            return partyId
        })
        call("create#mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtMember",
            fromPartyId: parties.Heir,
            toPartyId: departmentId,
            fromDate: effectiveTime - dayMillis
        })
        const managed = [orgId, departmentId, otherOrgId, otherDepartmentId].map(ownerPartyId => {
            const {calendarId} = call("create#mantle.work.calendar.Calendar", {
                calendarName: "Managed for " + ownerPartyId,
                ownerPartyId,
                calendarKindEnumId: "CalkShared",
                isDefault: "N"
            })
            call("create#mantle.work.calendar.CalendarShare", {
                calendarId,
                userId: users.Shared,
                permissionEnumId: "CalpManage",
                fromDate: effectiveTime - dayMillis
            })
            return calendarId
        })
        const CALENDARS = "mantle.work.CalendarServices."
        return as(operator(), () => ({
            managed,
            listed: result(CALENDARS + "find#OwnedCalendars", {userId: users.Shared}).resourceList.map(row => [
                row.resourceId,
                row.transferable
            ]),
            handed: managed.map(calendarId =>
                result(CALENDARS + "transfer#CalendarOwner", {calendarId, fromUserId: users.Shared, toUserId: users.Heir})
            )
        }))
    },
    then({managed, listed, handed}) {
        listed.sort() == [
            [managed[0], true],
            [managed[1], true],
            [managed[2], false],
            [managed[3], false]
        ].sort()
        handed[0].transferred == true && handed[1].transferred == true
        handed[2].error.includes("ORGANIZATION_DENIED") && handed[3].error.includes("ORGANIZATION_DENIED")
    }
})

feature("a future end date is the account's terminateDate, so sign-in stops at that date with no job, and a pause waits for it", {
    when() {
        const jobsBefore = rows("moqui.service.job.ServiceJob", {}).length
        const ending = effectiveTime + 2 * dayMillis
        const started = as(operator(), () =>
            result(S + "start#Lifecycle", {
                userId: users.Later,
                kind: "disable",
                effectiveDate: ending,
                reason: "Contract ends",
                participantSteps: [
                    {
                        providerKey: "spec.schedules",
                        title: "Report schedules paused",
                        action: "pause",
                        actionService: "org.moqui.report.ReportServices.pause#OwnedSchedules"
                    }
                ]
            })
        )
        const states = () => steps(started.operationId).map(step => step.stepKind + ":" + step.statusId)
        const set = states()
        const job = () =>
            call("mantle.humanres.PeopleServices.apply#DueAssignments", {
                partyRelationshipIds: rows("mantle.party.PartyRelationship", {fromPartyId: parties.Later}).map(row => row.partyRelationshipId)
            })
        // the daily job before the date, then on it
        job()
        const before = states()
        ec.user.setEffectiveTime(ending + 3600000)
        try {
            job()
        } finally {
            ec.user.setEffectiveTime(null)
        }
        return {
            started,
            ending,
            set,
            before,
            onDate: states(),
            finished: one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: started.operationId}).statusId,
            jobsAfter: rows("moqui.service.job.ServiceJob", {}).length,
            jobsBefore
        }
    },
    then({started, ending, set, before, onDate, finished, jobsAfter, jobsBefore}) {
        started.applied == true && started.statusId == "UlopScheduled"
        const account = one("moqui.security.UserAccount", {userId: users.Later})
        account.disabled != "Y" && Math.abs(Number(account.terminateDate) - ending) < 1000
        set.join() == "endDate:UlstDone,pause:UlstScheduled" && before.join() == set.join()
        onDate.join() == "endDate:UlstDone,pause:UlstDone" && finished == "UlopCompleted"
        jobsAfter == jobsBefore
    }
})

feature("a dated pause that fails is tried again each day, then waits for an operator, who is told when it fails and when it waits", {
    when() {
        const service = "org.moqui.report.ReportServices.pause#OwnedSchedules"
        const ending = effectiveTime + 2 * dayMillis
        const pause = providerKey => ({providerKey, title: "Report schedules paused", action: "pause", actionService: service})
        const operationId = as(operator(), () =>
            result(S + "start#Lifecycle", {
                userId: users.Retried,
                kind: "disable",
                effectiveDate: ending,
                reason: "Contract ends",
                participantSteps: [pause("spec.back"), pause("spec.gone")]
            })
        ).operationId
        const step = providerKey => steps(operationId).find(row => row.providerKey == providerKey)
        const change = (providerKey, fields) =>
            call("update#mantle.party.UserLifecycleOperationStep", {
                userLifecycleOperationId: operationId,
                stepSeqId: step(providerKey).stepSeqId,
                ...fields
            })
        const partyRelationshipIds = rows("mantle.party.PartyRelationship", {fromPartyId: parties.Retried}).map(row => row.partyRelationshipId)
        const told = () =>
            rows("moqui.security.user.NotificationMessageUser", {userId: users.Operator}).filter(row =>
                one("moqui.security.user.NotificationMessage", {notificationMessageId: row.notificationMessageId})?.messageJson?.includes(operationId)
            ).length
        const runOn = day => {
            ec.user.setEffectiveTime(ending + day * dayMillis + 3600000)
            try {
                call("mantle.humanres.PeopleServices.apply#DueAssignments", {partyRelationshipIds})
            } finally {
                ec.user.setEffectiveTime(null)
            }
            const [back, gone] = ["spec.back", "spec.gone"].map(step)
            return [back.statusId, back.attemptCount, gone.statusId, gone.attemptCount, told()].join()
        }
        // the owner's service is not there on the date; the next day one of the two is
        for (const providerKey of ["spec.back", "spec.gone"]) change(providerKey, {actionService: service + "Gone"})
        const first = runOn(0)
        change("spec.back", {actionService: service})
        const second = runOn(1)
        // the last of the two weeks' tries
        change("spec.gone", {attemptCount: 13})
        const last = runOn(13)
        return {first, second, last, after: runOn(14), waits: step("spec.gone").reasonCode}
    },
    then({first, second, last, after, waits}) {
        first == "UlstFailed,1,UlstFailed,1,1" && second == "UlstDone,2,UlstFailed,2,1"
        last == "UlstDone,2,UlstWaiting,14,2" && after == last && waits == "OPERATOR_REQUIRED"
    }
})

feature("one organization's removal ends its relationships and keeps the other's access; the operation stays readable there", {
    when() {
        // a removal that ends the account's memberships now (its last organization) ends its sessions: without a sign-in in the
        // last five minutes it is refused whole
        const staleRemoval = as(
            operator(),
            () =>
                result(S + "start#Lifecycle", {
                    userId: users.Heir,
                    kind: "removeOrganization",
                    organizationPartyId: orgId,
                    reason: "Stale"
                }),
            true
        )
        const staleRemovalOperations = rows("mantle.party.UserLifecycleOperation", {userId: users.Heir}).length
        return Object.assign({staleRemoval, staleRemovalOperations}, as(operator(), () => {
            const preview = result(S + "preview#Lifecycle", {
                userId: users.Shared,
                kind: "removeOrganization",
                organizationPartyId: orgId
            })
            const started = result(S + "start#Lifecycle", {
                userId: users.Shared,
                kind: "removeOrganization",
                organizationPartyId: orgId,
                reason: "Moved to Two",
                participantSteps: [
                    {
                        providerKey: "spec.calendars",
                        action: "transfer",
                        actionService: "mantle.work.CalendarServices.transfer#CalendarOwner",
                        resourceParameter: "calendarId",
                        resourceId: calendarId
                    }
                ]
            })
            operations.shared = started.operationId
            return {
                preview,
                started,
                read: result(S + "get#Lifecycle", {operationId: started.operationId}),
                account: result(S + "get#Account", {userId: users.Shared})
            }
        }))
    },
    then({staleRemoval, staleRemovalOperations, preview, started, read, account}) {
        staleRemoval.applied == false && staleRemoval.reasonCode == "REAUTH_REQUIRED" && staleRemovalOperations == 0
        preview.allowed == true && preview.endsMemberships == false && preview.movesResources == false
        started.applied == true && started.statusId == "UlopCompleted"
        const relationships = rows("mantle.party.PartyRelationship", {fromPartyId: parties.Shared})
        relationships.find(row => row.toPartyId == orgId).thruDate != null
        relationships.find(row => row.toPartyId == otherOrgId).thruDate == null
        one("moqui.security.UserAccount", {userId: users.Shared}).disabled != "Y"
        rows("moqui.security.UserGroupMember", {userId: users.Shared, userGroupId: "ULC_STAFF"})[0].thruDate == null
        // no participant step: it still works for the other organization
        steps(operations.shared)
            .map(step => step.stepKind)
            .join() == "endRelationships"
        read.error == "" && read.operation.scopeText == "Lifecycle One Co"
        // the identity has left the operator's organization
        account.error.includes("not available")
    }
})

feature(
    "a failing participant step does not undo the revocation; a transfer is retried to a new owner through the owner's service",
    {
        when() {
            return as(operator(), () => {
                const started = result(S + "start#Lifecycle", {
                    userId: users.Broken,
                    kind: "disable",
                    participantSteps: [
                        // a service without the owned-resource contract is never called
                        {
                            providerKey: "spec.bad",
                            action: "pause",
                            actionService: "mantle.party.IdentityServices.store#Account"
                        },
                        {
                            providerKey: "spec.calendars",
                            title: "Shared calendars",
                            action: "transfer",
                            actionService: "mantle.work.CalendarServices.transfer#CalendarOwner",
                            resourceParameter: "calendarId",
                            resourceId: calendarId,
                            resourceName: "Lifecycle team"
                        }
                    ]
                })
                operations.broken = started.operationId
                const list = steps(started.operationId)
                const transfer = list.find(step => step.stepKind == "transfer")
                const pause = list.find(step => step.stepKind == "pause")
                // the owner refuses an ended account as the new owner; then a colleague takes it
                const refusedRetry = result(S + "retry#LifecycleStep", {
                    operationId: started.operationId,
                    stepSeqId: transfer.stepSeqId,
                    toUserId: users.Leaver
                })
                const pauseRetry = result(S + "retry#LifecycleStep", {
                    operationId: started.operationId,
                    stepSeqId: pause.stepSeqId
                })
                const afterRefusal = one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: started.operationId}).statusId
                // nor to the operator moving it, nor to an outside user
                const selfRetry = result(S + "retry#LifecycleStep", {
                    operationId: started.operationId,
                    stepSeqId: transfer.stepSeqId,
                    toUserId: users.Operator
                })
                const externalRetry = result(S + "retry#LifecycleStep", {
                    operationId: started.operationId,
                    stepSeqId: transfer.stepSeqId,
                    toUserId: users.Client
                })
                const moved = result(S + "retry#LifecycleStep", {
                    operationId: started.operationId,
                    stepSeqId: transfer.stepSeqId,
                    toUserId: users.Heir,
                    reason: "Team lead"
                })
                return {
                    started,
                    pauseStep: pause,
                    refusedRetry,
                    pauseRetry,
                    afterRefusal,
                    selfRetry,
                    externalRetry,
                    moved,
                    list: result(S + "find#LifecycleOperations", {userId: users.Broken})
                }
            })
        },
        then({started, pauseStep, refusedRetry, pauseRetry, afterRefusal, selfRetry, externalRetry, moved, list}) {
            started.applied == true && started.statusId == "UlopAttention"
            pauseStep.statusId == "UlstFailed" && pauseStep.reasonCode == "NOT_A_PARTICIPANT"
            refusedRetry.applied == false && refusedRetry.reason.includes("not enabled")
            pauseRetry.applied == false && afterRefusal == "UlopAttention"
            selfRetry.applied == false && selfRetry.reasonCode == "SELF_OWNER"
            externalRetry.applied == false && externalRetry.reason.includes("external user")
            // the revocation stayed in place through the failures
            const account = one("moqui.security.UserAccount", {userId: users.Broken})
            account.disabled == "Y" && account.disabledDateTime == null
            one("moqui.server.HttpSession", {visitId: "ULC_Broken" + run}) == null
            one("moqui.security.UserAppPassword", {appPasswordId: "ULC_APP_Broken" + run}).revokedDate != null
            moved.applied == true && moved.stepStatusId == "UlstDone"
            one("mantle.work.calendar.Calendar", {calendarId}).ownerPartyId == parties.Heir
            const transfer = steps(operations.broken).find(step => step.stepKind == "transfer")
            transfer.toUserId == users.Heir && Number(transfer.attemptCount) == 3
            list.operationList.length == 1 && list.operationList[0].failedCount == 1
        }
    }
)

feature("restoration enables the account and reactivates no key; a retry with the same key answers the first operation", {
    when() {
        return as(operator(), () => ({
            again: result(S + "start#Lifecycle", {
                userId: users.Leaver,
                kind: "disable",
                operationKey: "ULC-LEAVER-" + run
            }),
            restored: result(S + "start#Lifecycle", {userId: users.Leaver, kind: "restore", reason: "Rehired"}),
            twice: result(S + "preview#Lifecycle", {userId: users.Leaver, kind: "restore"})
        }))
    },
    then({again, restored, twice}) {
        again.retried == true && again.operationId == operations.leaver
        restored.applied == true && restored.statusId == "UlopCompleted"
        const account = one("moqui.security.UserAccount", {userId: users.Leaver})
        account.disabled == "N" && account.terminateDate == null
        one("moqui.security.UserAppPassword", {appPasswordId: "ULC_APP_Leaver" + run}).revokedDate != null
        one("moqui.security.UserSshKey", {sshKeyId: "ULC_SSH_Leaver" + run}).thruDate != null
        steps(restored.operationId)
            .map(step => step.stepKind)
            .join() == "enableAccount"
        twice.allowed == false && twice.reasonCode == "NOTHING_TO_RESTORE"
    }
})
