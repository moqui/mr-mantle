// People's entry into the account lifecycle (mantle.party.IdentityServices request#Provisioning and request#AccessEnd; mr-boss
// design-admin §4.1 Provisioning from People, impl-people P7): one operation per key, its steps waiting for an identity operator
// when the HR officer who hired could not run them, and the operator's retry sending the invitation; an access end for one
// employer keeping the account's access for the other, and the last employer's ending its memberships; the account closed with a
// separation that says so, now or on its date, given back by a withdrawal or to a person who works on, and restored for a person
// hired again; of two employers' separations the last to take effect closes it; a move keeps the groups the new employer gives;
// an operator of one organization gives a hire's groups to an account of its own people, one of both to a person of both.
// Standalone: spec-local organizations, people, groups, a registered bundle and accounts; the calls run with authorization on, as
// the services' own checks and the identity scope read it. Run: ./moq test mr-mantle --spec UserProvisioning
const prefix = "UPROV_SPEC"
const {
    S,
    P,
    since,
    setup,
    day,
    state,
    as,
    code,
    rows,
    one,
    steps,
    organization,
    group,
    person,
    member,
    change,
    leaver,
    employmentAt,
    leaves,
    endAccess,
    hireAt,
    endOf,
    accountOf,
    runDueJob,
    openAccount,
    toldOf
} = ec.resource.script("component://mr-mantle/test/party/EmploymentAccessFixtures.js")({
    prefix,
    tag: "uprov",
    title: "Provision Spec"
})

spec({
    setupSpec() {
        setup()
    },
    cleanupSpec() {
        ec.message.clearErrors()
        ec.artifactExecution.disableAuthz()
        login("john.doe")
    }
})

feature(
    "an HR officer's hire with an account asked records one provisioning operation per key, its account steps waiting for an identity operator; the operator's retry sends the invitation of the work address with the proposal",
    {
        when() {
            const out = {}
            const hired = person("Hired", [state.orgA])
            const changeId = change(hired.partyId, state.orgA, "EckHire", state.hr.userId, {
                accessRequested: "Y",
                accessEmailAddress: "hired.uprov@example.com"
            })
            // a work email added since, which HR did not confirm
            call("mantle.party.ContactServices.create#EmailAddress", {
                emailAddress: "another.uprov@example.com",
                partyId: hired.partyId,
                contactMechPurposeId: "EmailWork"
            })
            // one whose confirmed address is no longer theirs
            const moved = change(person("Moved", [state.orgA]).partyId, state.orgA, "EckHire", state.hr.userId, {
                accessRequested: "Y",
                accessEmailAddress: "earlier.uprov@example.com"
            })
            const plain = change(person("Plain", [state.orgA]).partyId, state.orgA, "EckHire", state.hr.userId, {
                accessRequested: "N"
            })
            const proposal = {bundleGroupIdList: [prefix + "_STAFF"]}
            out.reader = code(
                as(state.reader.username, S + "request#Provisioning", Object.assign({employmentChangeId: changeId}, proposal))
            )
            const movedId = as(state.hr.username, S + "request#Provisioning", Object.assign({employmentChangeId: moved}, proposal)).operationId
            out.moved = one("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: movedId, stepKind: "invite"}).reason
            out.notAsked = code(
                as(state.hr.username, S + "request#Provisioning", Object.assign({employmentChangeId: plain}, proposal))
            )
            out.unregistered = code(
                as(state.hr.username, S + "request#Provisioning", {employmentChangeId: changeId, bundleGroupIdList: ["ADMIN"]})
            )
            // a bundle the HR officer may not give, even by Mantle's service directly (P7 review)
            out.notYours = code(
                as(state.hr.username, S + "request#Provisioning", {
                    employmentChangeId: changeId,
                    bundleGroupIdList: [prefix + "_STAFF", prefix + "_KEYS"]
                })
            )
            const first = as(
                state.hr.username,
                S + "request#Provisioning",
                Object.assign({employmentChangeId: changeId}, proposal)
            )
            const again = as(
                state.hr.username,
                S + "request#Provisioning",
                Object.assign({employmentChangeId: changeId}, proposal)
            )
            out.once = [first.error, first.retried, again.retried, again.operationId === first.operationId]
            const operation = one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: first.operationId})
            out.operation = [
                operation.kindEnumId,
                operation.organizationPartyId === state.orgA,
                operation.userId || "",
                operation.statusId
            ]
            out.steps = steps(first.operationId)
            // the employer's identity operators are told, on the IdentityOperatorRequest topic (the user's call, Nov 11): the
            // operator of A, not the HR officer who asked; the title names the person and employer only
            const told = userId =>
                Array.from(
                    ec.entity
                        .find("moqui.security.user.NotificationMessageUser")
                        .condition("userId", userId)
                        .disableAuthz()
                        .list()
                )
                    .map(row =>
                        one("moqui.security.user.NotificationMessage", {notificationMessageId: row.notificationMessageId})
                    )
                    .filter(
                        message =>
                            message?.topic === "IdentityOperatorRequest" &&
                            String(message.messageJson || "").includes(first.operationId)
                    )
            const notices = told(state.operator.userId)
            out.told = [notices.length, notices[0]?.titleText || "", told(state.hr.userId).length]
            out.recorded =
                one("mantle.humanres.employment.EmploymentChange", {employmentChangeId: changeId}).accessOperationId ===
                first.operationId
            out.operations = rows("mantle.party.UserLifecycleOperation", {sourceReference: "EmploymentChange:" + changeId}).length
            // the identity operator runs the invitation as themselves, under Admin's delegation rules
            const invite = rows("mantle.party.UserLifecycleOperationStep", {
                userLifecycleOperationId: first.operationId,
                stepKind: "invite"
            })[0]
            const retried = as(state.operator.username, S + "retry#LifecycleStep", {
                operationId: first.operationId,
                stepSeqId: invite.stepSeqId
            })
            out.retried = [retried.error, retried.applied]
            out.after = steps(first.operationId)
            const invitation = rows("mantle.party.UserInvitation", {partyId: hired.partyId})[0]
            out.invitation = invitation
                ? [
                      invitation.emailAddress,
                      invitation.organizationPartyId === state.orgA,
                      rows("mantle.party.UserInvitationGroup", {userInvitationId: invitation.userInvitationId})
                          .map(group => group.userGroupId)
                          .join(","),
                      invitation.inviterUserId === state.operator.userId
                  ]
                : []
            out.again =
                as(state.hr.username, S + "request#Provisioning", Object.assign({employmentChangeId: changeId}, proposal))
                    .operationId === first.operationId
            out.invitations = rows("mantle.party.UserInvitation", {partyId: hired.partyId}).length
            return out
        },
        then(out) {
            out.reader === "RECORD_UNAVAILABLE"
            out.notAsked === "NOT_REQUESTED"
            out.moved.endsWith("is no longer the person's: invite them from Invitations, at their own address")
            out.unregistered === "GRANT_INVALID"
            out.notYours === "GRANT_NOT_YOURS"
            out.told.join("|") === "1|An account to set up: Hired Provision (Provision Spec A)|0"
            out.once.join("|") === "|false|true|true"
            out.operation.join("|") === "UlkProvision|true||UlopAttention"
            out.steps === "membership:Done,invite:Waiting(operator),grants:Skipped,notify:Waiting"
            out.recorded === true
            out.operations === 1
            out.retried.join("|") === "|true"
            out.after.startsWith("membership:Done,invite:Done,grants:Skipped,notify:")
            out.invitation.join("|") === "hired.uprov@example.com|true|" + prefix + "_STAFF|true"
            out.again === true
            out.invitations === 1
        }
    }
)

feature(
    "an access end for one employer keeps the account's access for the other; the last employer's ends its memberships, waiting for an identity operator when an HR officer asks",
    {
        when() {
            const out = {}
            const both = person("Both", [state.orgA, state.orgB], "uprov.both")
            member(prefix + "_STAFF", both.userId)
            // separated from A: the employment ends, the account still works for B
            const relationA = rows("mantle.party.PartyRelationship", {
                relationshipTypeEnumId: "PrtEmployee",
                fromPartyId: both.partyId,
                toPartyId: state.orgA
            })[0]
            call("update#mantle.party.PartyRelationship", {
                partyRelationshipId: relationA.partyRelationshipId,
                thruDate: ec.user.nowTimestamp
            })
            const fromA = change(both.partyId, state.orgA, "EckSeparation", state.operator.userId)
            const ended = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: fromA})
            out.fromA = [ended.error, steps(ended.operationId)]
            out.reason =
                rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: ended.operationId, stepKind: "endMemberships"})[0]
                    ?.reason || ""
            out.kept = rows("moqui.security.UserGroupMember", {userId: both.userId, userGroupId: prefix + "_STAFF"}).filter(
                row => row.thruDate == null
            ).length
            out.retry = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: fromA}).retried
            // separated from B too, asked by B's HR officer (no identity authority): the memberships' end waits for the operator
            const hrB = person("HrB", [state.orgB], "uprov.hrb", "PrtAgent")
            member(prefix + "_HR", hrB.userId)
            const relationB = rows("mantle.party.PartyRelationship", {
                relationshipTypeEnumId: "PrtEmployee",
                fromPartyId: both.partyId,
                toPartyId: state.orgB
            })[0]
            call("update#mantle.party.PartyRelationship", {
                partyRelationshipId: relationB.partyRelationshipId,
                thruDate: ec.user.nowTimestamp
            })
            const fromB = change(both.partyId, state.orgB, "EckSeparation", state.operator.userId)
            const waiting = as(hrB.username, S + "request#AccessEnd", {employmentChangeId: fromB})
            out.fromB = [waiting.error, steps(waiting.operationId)]
            out.stillMember = rows("moqui.security.UserGroupMember", {
                userId: both.userId,
                userGroupId: prefix + "_STAFF"
            }).filter(row => row.thruDate == null).length
            const memberships = rows("mantle.party.UserLifecycleOperationStep", {
                userLifecycleOperationId: waiting.operationId,
                stepKind: "endMemberships"
            })[0]
            const done = as(state.operator.username, S + "retry#LifecycleStep", {
                operationId: waiting.operationId,
                stepSeqId: memberships.stepSeqId
            })
            out.done = [done.error, done.applied]
            out.endedMember = rows("moqui.security.UserGroupMember", {
                userId: both.userId,
                userGroupId: prefix + "_STAFF"
            }).filter(row => row.thruDate == null).length
            // a person with no account has nothing to end
            const noAccount = person("NoAccount", [state.orgA])
            out.none = code(
                as(state.operator.username, S + "request#AccessEnd", {
                    employmentChangeId: change(noAccount.partyId, state.orgA, "EckSeparation", state.operator.userId)
                })
            )
            return out
        },
        then(out) {
            out.fromA.join("|") === "|endRelationships:Done,endMemberships:Skipped"
            out.reason.includes("Provision Spec B")
            out.kept === 1
            out.retry === true
            out.fromB.join("|") === "|endRelationships:Done,revokeSessions:Waiting(operator),endMemberships:Waiting(operator)"
            out.stillMember === 1
            out.done.join("|") === "|true"
            out.endedMember === 0
            out.none === "NO_ACCOUNT"
        }
    }
)

feature("an operator's access end of a person whose access only a wider administrator gives names what stays open, and such an operator is told and ends it", {
    when() {
        const out = {}
        // a bundle that the holders of ADMIN_ACCESS_MANAGE assign, and an operator who holds that permission too
        group(prefix + "_APPADMIN", [])
        call("create#moqui.security.CapabilityBundle", {
            userGroupId: prefix + "_APPADMIN",
            appName: "Spec",
            description: "Spec app administrators",
            delegablePermissionId: "ADMIN_ACCESS_MANAGE"
        })
        group(prefix + "_WIDER", ["ADMIN_IDENTITY_VIEW", "ADMIN_IDENTITY_MANAGE", "ADMIN_ACCESS_MANAGE"])
        const wider = person("Wider", [state.orgA], "uprov.wider", "PrtAgent")
        member(prefix + "_WIDER", wider.userId)
        const admin = person("Admin", [state.orgB], "uprov.admin", "PrtAgent")
        member("ADMIN", admin.userId)
        const leaver = person("Leaver", [state.orgA], "uprov.leaver")
        member(prefix + "_APPADMIN", leaver.userId)
        const ended = as(state.operator.username, S + "request#AccessEnd", {
            employmentChangeId: change(leaver.partyId, state.orgA, "EckSeparation", state.operator.userId)
        })
        const stepRows = rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: ended.operationId})
        const memberships = stepRows.find(step => step.stepKind === "endMemberships")
        out.first = [ended.error, ended.statusId, steps(ended.operationId)]
        out.code = memberships.reasonCode
        out.reason = memberships.reason
        const told = userId =>
            rows("moqui.security.user.NotificationMessageUser", {userId}).filter(row => {
                const message = one("moqui.security.user.NotificationMessage", {
                    notificationMessageId: row.notificationMessageId
                })
                return (
                    message?.topic === "IdentityOperatorRequest" &&
                    String(message.messageJson || "").includes(ended.operationId)
                )
            }).length
        // who may act on the account is told, a member of ADMIN too, and the HR officer reads whom it waits for
        out.told = [told(wider.userId), told(admin.userId), told(state.operator.userId)]
        // (as People's page reads it: the service's own checks, with the page's authorization)
        ec.user.internalLoginUser(state.hr.username)
        ec.artifactExecution.disableAuthz()
        out.waits = call(P + "find#EmploymentChanges", {partyId: leaver.partyId, includeDone: true}).changes[0]?.accessWaitsText
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        const done = as(wider.username, S + "retry#LifecycleStep", {
            operationId: ended.operationId,
            stepSeqId: memberships.stepSeqId
        })
        out.done = [done.error, done.applied]
        out.open = rows("moqui.security.UserGroupMember", {userId: leaver.userId}).filter(row => row.thruDate == null).length
        return out
    },
    then(out) {
        out.first.join("|") === "|UlopAttention|endRelationships:Done,revokeSessions:Failed,endMemberships:Failed"
        out.code === "IDENTITY_PRIVILEGED"
        out.reason.endsWith("the account keeps its memberships until someone who may act on the account runs this step again")
        out.told.join("|") === "1|1|0"
        out.waits.startsWith("Access is still open: waits for ")
        out.waits.includes("Wider Provision")
        out.done.join("|") === "|true"
        out.open === 0
    }
})

// ===== the account closed with a separation (EmploymentChange closeAccount) =====
feature("a separation closes the account when it says so: at once for an identity operator, by one for an HR officer; without it the account stays open with no access", {
    when() {
        const out = {}
        const now = ec.user.nowTimestamp
        const closes = leaver("Closes", now, "Y")
        const closed = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: closes.changeId}, true)
        out.closed = [closed.error, closed.statusId, steps(closed.operationId), accountOf(closes, "Closes")]

        const open = leaver("Open", now, "N")
        const ended = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: open.changeId}, true)
        out.open = [ended.error, steps(ended.operationId), accountOf(open, "Open")]

        const asked = leaver("Asked", now, "Y")
        const waiting = as(state.hr.username, S + "request#AccessEnd", {employmentChangeId: asked.changeId})
        out.asked = [waiting.error, waiting.statusId, steps(waiting.operationId), accountOf(asked, "Asked")]
        for (const step of rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: waiting.operationId}))
            if (step.statusId === "UlstWaiting")
                as(
                    state.operator.username,
                    S + "retry#LifecycleStep",
                    {operationId: waiting.operationId, stepSeqId: step.stepSeqId},
                    true
                )
        out.done = [steps(waiting.operationId), accountOf(asked, "Asked")]
        return out
    },
    then(out) {
        out.closed.join("|") ===
            "|UlopCompleted|endRelationships:Done,revokeAccess:Done,disableAccount:Done,endMemberships:Done|disabled   0"
        out.open.join("|") === "|endRelationships:Done,revokeSessions:Done,endMemberships:Done|enabled app ssh 0"
        out.asked.join("|") ===
            "|UlopAttention|endRelationships:Done,revokeAccess:Waiting(operator),disableAccount:Waiting(operator),endMemberships:Waiting(operator)|enabled app ssh 1"
        out.done.join("|") ===
            "endRelationships:Done,revokeAccess:Done,disableAccount:Done,endMemberships:Done|disabled   0"
    }
})

feature("a separation set for a later date ends sign-in on it, and the daily job closes the account; a withdrawal gives the account back", {
    when() {
        const out = {}
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const date = now + day
        const later = leaver("Later", date, "Y")
        const request = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: later.changeId})
        out.asked = [request.error, request.statusId, steps(request.operationId), accountOf(later, "Later")]
        out.endDate = endOf(later) === date

        // an end date the account had before the separation is its end date again
        const stays = leaver("Remains", date, "Y")
        call("update#moqui.security.UserAccount", {userId: stays.userId, terminateDate: now + 30 * day})
        const withdrawn = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: stays.changeId})
        const between = endOf(stays)
        const lifecycle = ec.resource.script("component://mr-mantle/service/mantle/party/Lifecycle.js")
        ec.transaction.runUseOrBegin(null, "Error withdrawing the separation", () =>
            lifecycle.withdrawAccessEnd(stays.changeId, "Staying")
        )
        out.withdrawn = [withdrawn.error, between === date, endOf(stays) === now + 30 * day]

        out.none = runDueJob([later, stays]).accountsClosed
        out.before = steps(request.operationId)
        // a step that failed on the date is tried again by the job's next run
        ec.entity
            .find("mantle.party.UserLifecycleOperationStep")
            .condition({userLifecycleOperationId: request.operationId, stepSeqId: "05"})
            .updateAll({statusId: "UlstFailed", reasonCode: "STEP_FAILED"})
        out.closed = runDueJob([later, stays], date).accountsClosed
        out.after = [
            steps(request.operationId),
            one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: request.operationId}).statusId,
            openAccount(later, "Later")
        ]
        out.stays = openAccount(stays, "Remains")
        return out
    },
    then(out) {
        out.asked.join("|") ===
            "|UlopScheduled|endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Scheduled,disableAccount:Scheduled|enabled app ssh 0"
        out.endDate === true
        out.withdrawn.join("|") === "|true|true"
        out.none === 0
        out.closed === 1
        out.before === "endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Scheduled,disableAccount:Scheduled"
        out.after.join("|") ===
            "endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Done,disableAccount:Done|UlopCompleted|disabled  "
        out.stays === "enabled app ssh"
    }
})

feature("a person who works for another organization on the separation's date keeps the account with the end date it had before, or the one of their next separation", {
    when() {
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const date = now + day
        const next = now + 3 * day
        const sooner = now + day / 2
        const late = now + 30 * day
        const setEnd = (who, terminateDate) => call("update#moqui.security.UserAccount", {userId: who.userId, terminateDate})

        const moves = leaver("Moves", date, "Y")
        const moving = endAccess(moves.changeId)
        // an end date the account had before the separation, after its date and before it
        const dated = leaver("Dated", date, "Y")
        setEnd(dated, late)
        endAccess(dated.changeId)
        const soon = leaver("Sooner", date, "Y")
        setEnd(soon, sooner)
        endAccess(soon.changeId)
        for (const who of [moves, dated, soon]) hireAt(who, state.orgB, date)
        // and one who leaves the second organization too, recorded before the first separation's date
        const again = leaver("Twice", date, "Y")
        endAccess(again.changeId)
        hireAt(again, state.orgB, date)
        const second = endAccess(leaves(again, state.orgB, next, "Y"))

        // one whom the employer has back as a contractor from the date, said before the separation's access end and after it
        const contracts = who =>
            call("create#mantle.party.PartyRelationship", {
                relationshipTypeEnumId: "PrtAgent",
                fromPartyId: who.partyId,
                toPartyId: state.orgA,
                toRoleTypeId: "OrgInternal",
                fromDate: date
            })
        const [before, after] = ["AgentBefore", "AgentAfter"].map(key => leaver(key, date, "Y"))
        contracts(before)
        for (const who of [before, after]) endAccess(who.changeId)
        contracts(after)

        const out = {set: [endOf(moves), endOf(dated), endOf(soon), endOf(again)].map(at => at - now).join()}
        const everyone = [moves, dated, soon, again, before, after]
        out.closed = runDueJob(everyone, date).accountsClosed
        out.moves = [steps(moving.operationId), openAccount(moves, "Moves"), endOf(moves)]
        out.dated = [openAccount(dated, "Dated"), endOf(dated) === late]
        out.sooner = endOf(soon) === sooner
        out.again = [openAccount(again, "Twice"), endOf(again) === next]
        out.agents = [openAccount(before, "AgentBefore"), openAccount(after, "AgentAfter"), endOf(before), endOf(after)]
        out.last = [runDueJob(everyone, next).accountsClosed, openAccount(again, "Twice"), steps(second.operationId)]
        return out
    },
    then(out) {
        out.set === [day, day, day / 2, day].join()
        out.closed === 0
        out.moves.join("|") ===
            "endRelationships:Done,endDate:Skipped,endMemberships:Done,revokeAccess:Skipped,disableAccount:Skipped|enabled app ssh|"
        out.dated.join("|") === "enabled app ssh|true"
        out.sooner === true
        out.again.join("|") === "enabled app ssh|true"
        out.agents.join("|") === "enabled app ssh|enabled app ssh||"
        out.last.join("|") ===
            "1|disabled  |endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Done,disableAccount:Done"
    }
})

feature("two employers' separations close the account when the last takes effect, whichever was recorded first; what that one says, and who may decide it, holds", {
    when() {
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const first = now + day
        const last = now + 2 * day
        // the later one recorded first, by an operator, by an HR officer, and one that leaves the account open
        const outOfOrder = (key, closeAccount, username) => {
            const who = leaver(key, last, closeAccount, [state.orgB])
            who.last = endAccess(who.changeId, username)
            who.first = endAccess(leaves(who, state.orgB, first, "Y"))
            return who
        }
        const later = outOfOrder("LaterFirst", "Y")
        const open = outOfOrder("LaterOpen", "N")
        const asked = outOfOrder("LaterAsked", "Y", state.hr.username)
        // the earlier one recorded first
        const inOrder = leaver("SoonerFirst", first, "Y", [state.orgB])
        inOrder.first = endAccess(inOrder.changeId)
        inOrder.last = endAccess(leaves(inOrder, state.orgB, last, "Y"))

        const everyone = [later, open, asked, inOrder]
        const keys = ["LaterFirst", "LaterOpen", "LaterAsked", "SoonerFirst"]
        const out = {recorded: everyone.map(who => steps(who.last.operationId))}
        out.firstClosed = runDueJob(everyone, first).accountsClosed
        out.afterFirst = everyone.map((who, index) => steps(who.first.operationId) + "|" + openAccount(who, keys[index]))
        out.lastClosed = runDueJob(everyone, last).accountsClosed
        out.afterLast = everyone.map((who, index) => steps(who.last.operationId) + "|" + accountOf(who, keys[index]))
        return out
    },
    then(out) {
        const scheduled = "endDate:Scheduled,revokeAccess:Scheduled,disableAccount:Scheduled,endMemberships:Scheduled"
        const skipped = "endRelationships:Done," + scheduled.replaceAll("Scheduled", "Skipped") + "|enabled app ssh"
        const done = scheduled.replaceAll("Scheduled", "Done")
        out.recorded[0] === "endRelationships:Done," + scheduled
        out.recorded[1] === "endRelationships:Done,endMemberships:Scheduled"
        out.recorded[2] === "endRelationships:Done," + scheduled.replaceAll("Scheduled", "Scheduled(operator)")
        out.recorded[3] ===
            "endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Scheduled,disableAccount:Scheduled"
        out.firstClosed === 0
        out.afterFirst.every(text => text === skipped)
        out.lastClosed === 2
        out.afterLast[0] === "endRelationships:Done," + done + "|disabled   0"
        out.afterLast[1] === "endRelationships:Done,endMemberships:Done|enabled app ssh 0"
        out.afterLast[2] === "endRelationships:Done," + scheduled.replaceAll("Scheduled", "Waiting(operator)") + "|enabled app ssh 1"
        out.afterLast[3] ===
            "endRelationships:Done,endDate:Done,endMemberships:Done,revokeAccess:Done,disableAccount:Done|disabled   0"
    }
})

const withdraw = employmentChangeId =>
    call("mantle.leavertest.LeaverTestServices.withdraw#AccessEnd", {employmentChangeId, reason: "Staying"})
// the ends of the person's memberships of a group, in days from the time given
const endsOf = (who, groupKey, now) =>
    rows("moqui.security.UserGroupMember", {userId: who.userId, userGroupId: prefix + groupKey})
        .map(row => (row.thruDate == null ? "open" : (ec.user.timestampMillis(row.thruDate) - now) / day))
        .sort()
        .join()

feature("a hire's groups are given to an account at once: to their own people by an operator of one organization, to a person of two, now or later, by an operator of both, who is told", {
    when() {
        const operatorA = person("OperatorA", [state.orgA], "uprov.operatora", "PrtAgent")
        member(prefix + "_OPERATORS", operatorA.userId)
        const given = (operator, hired) => {
            const out = as(operator.username, S + "request#Provisioning", {
                employmentChangeId: change(hired.partyId, state.orgA, "EckHire", operator.userId, {accessRequested: "Y"}),
                bundleGroupIdList: [prefix + "_STAFF"]
            })
            return [
                out.error,
                steps(out.operationId),
                rows("moqui.security.UserGroupMember", {userId: hired.userId, userGroupId: prefix + "_STAFF"}).length
            ].join("|")
        }
        // starts at the other organization in three days
        const starter = person("LaterHire", [state.orgA], "uprov.laterhire")
        call("create#mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtEmployee",
            fromPartyId: starter.partyId,
            toPartyId: state.orgB,
            toRoleTypeId: "OrgInternal",
            fromDate: new Date(ec.user.timestampMillis(ec.user.nowTimestamp) + 3 * day).toISOString()
        })
        const later = [given(operatorA, starter)]
        const {userLifecycleOperationId: operationId} = one("mantle.party.UserLifecycleOperation", {userId: starter.userId})
        const {stepSeqId, reasonCode} = one("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId, stepKind: "grants"})
        later.push(reasonCode, toldOf(operationId).join())
        later.push(as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId}).applied, steps(operationId))
        // an HR officer's hires wait for the operator: meanwhile one person left, and another's account was closed
        const waited = (key, meanwhile) => {
            const who = person(key, [state.orgA], "uprov." + key.toLowerCase())
            const waiting = as(state.hr.username, S + "request#Provisioning", {
                employmentChangeId: change(who.partyId, state.orgA, "EckHire", state.hr.userId, {accessRequested: "Y"}),
                bundleGroupIdList: [prefix + "_STAFF"]
            }).operationId
            meanwhile(who)
            const {stepSeqId} = one("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: waiting, stepKind: "grants"})
            const out = as(state.operator.username, S + "retry#LifecycleStep", {operationId: waiting, stepSeqId})
            const groups = rows("moqui.security.UserGroupMember", {userId: who.userId, userGroupId: prefix + "_STAFF"})
            return [out.applied, out.reason, groups.length].join("|")
        }
        const left = waited("HiredLeft", who =>
            call("update#mantle.party.PartyRelationship", {
                partyRelationshipId: employmentAt(who, state.orgA),
                thruDate: ec.user.nowTimestamp
            })
        )
        const closed = waited("HiredClosed", who => call("update#moqui.security.UserAccount", {userId: who.userId, disabled: "Y"}))
        return {
            own: given(operatorA, person("OwnHire", [state.orgA], "uprov.ownhire")),
            both: given(state.operator, person("BothHire", [state.orgA, state.orgB], "uprov.bothhire")),
            later,
            left,
            closed
        }
    },
    then({own, both, later, left, closed}) {
        left ===
            "false|The person is not employed by Provision Spec A any more: nothing is given. Hire them again to give them access|0"
        closed === "false|The account uprov.hiredclosed is closed: restore it, then run this step|0"
        own === "|membership:Done,invite:Skipped,grants:Done,notify:Skipped|1"
        both === own
        later.slice(0, 2).join(" ") === "|membership:Done,invite:Skipped,grants:Failed,notify:Skipped|0 IDENTITY_GLOBAL"
        later.slice(2).join(" ") === "An account to set up Provision Spec A true membership:Done,invite:Skipped,grants:Done,notify:Skipped"
    }
})

feature("a move to another employer keeps the groups the hire gives, and the operators there are told of the others that end with the separation", {
    when() {
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const date = now + day
        const who = leaver("Mover", date, "Y")
        member(prefix + "_KEYS", who.userId)
        const left = endAccess(who.changeId)
        hireAt(who, state.orgB, date)
        const hire = change(who.partyId, state.orgB, "EckHire", state.operator.userId, {effectiveDate: date, accessRequested: "Y"})
        const given = as(state.operator.username, S + "request#Provisioning", {
            employmentChangeId: hire,
            bundleGroupIdList: [prefix + "_STAFF"]
        })
        const out = {given: given.error, ends: [endsOf(who, "_STAFF", now), endsOf(who, "_KEYS", now)]}
        runDueJob([who], date)
        out.steps = steps(left.operationId)
        out.told = toldOf(left.operationId)
        out.end = endOf(who)
        return out
    },
    then({given, ends, steps, told, end}) {
        given === ""
        ends.join("|") === "1,open|1"
        steps.endsWith("endMemberships:Done,revokeAccess:Skipped,disableAccount:Skipped")
        told.join() === "Groups ended with a separation (Spec " + prefix + "_KEYS) Provision Spec B"
        end === null
    }
})

feature("a separation that stands keeps its date for the account and its memberships when another one, of that day or an earlier one, is withdrawn", {
    when() {
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const ends = who => [endOf(who) == null ? "open" : (endOf(who) - now) / day, endsOf(who, "_STAFF", now)].join(" ")
        const twice = (key, second) => {
            const who = leaver(key, now + day, "Y")
            endAccess(who.changeId)
            hireAt(who, state.orgB, now)
            who.second = leaves(who, state.orgB, second, "Y")
            endAccess(who.second)
            withdraw(who.changeId)
            return who
        }
        const same = twice("SameDay", now + day)
        const later = twice("OtherDay", now + 3 * day)
        const out = {same: ends(same), later: ends(later)}
        withdraw(later.second)
        out.none = ends(later)
        return out
    },
    then({same, later, none}) {
        same === "1 1"
        later === "3 3"
        none === "open open"
    }
})

feature("on its date a separation of a restored account waits for an identity operator, who is told and closes it", {
    when() {
        const date = ec.user.timestampMillis(ec.user.nowTimestamp) + day
        const who = leaver("Restored", date, "Y")
        const {operationId} = endAccess(who.changeId)
        as(state.operator.username, S + "start#Lifecycle", {userId: who.userId, kind: "restore", reason: "Needed this week"})
        const out = {closed: runDueJob([who], date).accountsClosed, steps: steps(operationId), told: toldOf(operationId)}
        const [step] = rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId, stepKind: "disableAccount"})
        out.done = as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId: step.stepSeqId}).applied
        out.after = accountOf(who, "Restored").split(" ")[0]
        return out
    },
    then({closed, steps, told, done, after}) {
        closed === 0
        steps.endsWith("revokeAccess:Waiting(operator),disableAccount:Waiting(operator)")
        told.join() === "Access to end Provision Spec A"
        done === true && after === "disabled"
    }
})

feature("a person who works on whose account was closed for another reason: nothing waits, and the operators where they work are told", {
    when() {
        const date = ec.user.timestampMillis(ec.user.nowTimestamp) + day
        const who = leaver("Suspended", date, "Y")
        const {operationId} = endAccess(who.changeId, state.hr.username)
        const lifecycle = ec.resource.script("component://mr-mantle/service/mantle/party/Lifecycle.js")
        const waits = [lifecycle.accessEndWaits(operationId).split(":")[0]]
        hireAt(who, state.orgB, date)
        waits.push(lifecycle.accessEndWaits(operationId))
        call("update#moqui.security.UserAccount", {userId: who.userId, disabled: "Y"})
        runDueJob([who], date)
        waits.push(lifecycle.accessEndWaits(operationId))
        return {waits, steps: steps(operationId), told: toldOf(operationId), after: accountOf(who, "Suspended").split(" ")[0]}
    },
    then({waits, steps, told, after}) {
        waits.join("|") === "Access does not end on the date yet||"
        steps === "endRelationships:Done,endDate:Skipped,endMemberships:Skipped,revokeAccess:Skipped,disableAccount:Skipped"
        told.includes("An account that is closed Provision Spec B")
        after === "disabled"
    }
})

feature("a separation's step that runs late, by the daily job or an operator, ends the memberships of that employment, none of a person who works on or of one given since", {
    when() {
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const run = (key, meanwhile) => {
            const who = leaver(key, ec.user.nowTimestamp, "N")
            const {operationId} = endAccess(who.changeId, state.hr.username)
            meanwhile(who)
            const [step] = rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId, stepKind: "endMemberships"})
            as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId: step.stepSeqId})
            const isOpen = groupKey => endsOf(who, groupKey, now).includes("open")
            return [steps(operationId).split(",").pop(), isOpen("_STAFF"), isOpen("_KEYS")].join(" ")
        }
        const give = (who, fromDate = now + day) =>
            call("create#moqui.security.UserGroupMember", {userGroupId: prefix + "_KEYS", userId: who.userId, fromDate})
        // left for the date, as they worked elsewhere too, and out there by then
        const byJob = leaver("LateJob", now + day, "N")
        hireAt(byJob, state.orgB, now)
        endAccess(byJob.changeId)
        call("update#mantle.party.PartyRelationship", {partyRelationshipId: employmentAt(byJob, state.orgB), thruDate: now + day})
        give(byJob, now + day + 1800000)
        runDueJob([byJob], now + day)
        return {
            worksOn: run("LateOn", who => {
                hireAt(who, state.orgB, ec.user.nowTimestamp)
                give(who)
            }),
            since: run("LateSince", who => give(who)),
            byJob: [endsOf(byJob, "_STAFF", now), endsOf(byJob, "_KEYS", now)].join(" ")
        }
    },
    then({worksOn, since, byJob}) {
        byJob === "1 open"
        worksOn === "endMemberships:Skipped true true"
        since === "endMemberships:Done false true"
    }
})

feature("the daily job run for some employments closes only the accounts of their separations", {
    when() {
        const date = ec.user.timestampMillis(ec.user.nowTimestamp) + day
        const people = ["ListedOne", "ListedTwo"].map(key => leaver(key, date, "Y"))
        for (const who of people) endAccess(who.changeId)
        const states = () => people.map((who, index) => openAccount(who, ["ListedOne", "ListedTwo"][index])).join()
        const one = [runDueJob([people[0]], date).accountsClosed, states()]
        const other = [runDueJob([people[1]], date).accountsClosed, states()]
        return {one, other}
    },
    then({one, other}) {
        one.join("|") === "1|disabled  ,enabled app ssh"
        other.join("|") === "1|disabled  ,disabled  "
    }
})

feature("a person hired again whose account closed: the provisioning waits for an identity operator, who restores it", {
    when() {
        const out = {}
        const who = leaver("Again", ec.user.nowTimestamp, "Y")
        as(state.operator.username, S + "request#AccessEnd", {employmentChangeId: who.changeId}, true)
        call("mantle.humanres.EmploymentServices.create#Employment", {
            fromPartyId: who.partyId,
            toPartyId: state.orgA,
            fromDate: ec.user.nowTimestamp
        })
        const hire = change(who.partyId, state.orgA, "EckHire", state.hr.userId, {accessRequested: "Y"})
        const provisioned = as(state.hr.username, S + "request#Provisioning", {
            employmentChangeId: hire,
            bundleGroupIdList: [prefix + "_STAFF"]
        })
        const invite = rows("mantle.party.UserLifecycleOperationStep", {
            userLifecycleOperationId: provisioned.operationId,
            stepKind: "invite"
        })[0]
        out.waits = [provisioned.error, invite.statusId, invite.reasonCode, invite.reason.includes("restore it")]
        const restored = as(state.operator.username, S + "start#Lifecycle", {userId: who.userId, kind: "restore", reason: "Back"})
        const retried = as(state.operator.username, S + "retry#LifecycleStep", {
            operationId: provisioned.operationId,
            stepSeqId: invite.stepSeqId
        })
        out.back = [restored.error, restored.applied, retried.error, retried.applied]
        return out
    },
    then(out) {
        out.waits.join("|") === "|UlstWaiting|OPERATOR_REQUIRED|true"
        out.back.join("|") === "|true||true"
    }
})

feature("withdrawing a scheduled separation restores only the memberships it shortened, with their original ends", {
    when() {
        const who = person("Stays", [state.orgA], "uprov.stays")
        const key = {userId: who.userId, userGroupId: prefix + "_STAFF"}
        const memberEntity = "moqui.security.UserGroupMember"
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const effectiveDate = now + day
        const meanwhile = now + 2 * day
        const next = now + 3 * day
        const cancelled = now + 5 * day
        const create = (fromDate, thruDate) => call("create#" + memberEntity, {...key, fromDate, thruDate})
        create(now, meanwhile)
        create(next, null)
        create(cancelled, cancelled)
        const periods = () =>
            rows(memberEntity, key)
                .sort((a, b) => ec.user.timestampMillis(a.fromDate) - ec.user.timestampMillis(b.fromDate))
                .map(row => row.thruDate == null ? null : ec.user.timestampMillis(row.thruDate))
        const employmentChangeId = change(who.partyId, state.orgA, "EckSeparation", state.operator.userId, {effectiveDate})
        const result = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId})
        const ended = periods()
        const lifecycle = ec.resource.script("component://mr-mantle/service/mantle/party/Lifecycle.js")
        const undo = ec.transaction.runUseOrBegin(null, "Error withdrawing the separation", () =>
            lifecycle.withdrawAccessEnd(employmentChangeId, "Staying")
        )
        // one that somebody ended for that day themselves, while the separation's own step waited
        const other = leaver("StaysToo", effectiveDate, "N")
        endAccess(other.changeId, state.hr.username)
        const [membership] = rows(memberEntity, {userId: other.userId, userGroupId: prefix + "_STAFF"})
        call("update#" + memberEntity, {userGroupMemberId: membership.userGroupMemberId, thruDate: effectiveDate})
        withdraw(other.changeId)
        return {result, undo, ended, restored: periods(), effectiveDate, meanwhile, next, cancelled, byHand: endsOf(other, "_STAFF", now)}
    },
    then({result, undo, ended, restored, effectiveDate, meanwhile, next, cancelled, byHand}) {
        byHand === "1"
        result.error === "" && result.applied === true
        ended.join() === [effectiveDate, next, cancelled].join()
        undo.withdrawn === 1
        restored.join() === [meanwhile, null, cancelled].join()
    }
})

feature("withdrawing a separation restores a membership up to a return added since, not over it", {
    when() {
        const who = person("Returns", [state.orgA], "uprov.returns")
        const key = {userId: who.userId, userGroupId: prefix + "_STAFF"}
        const memberEntity = "moqui.security.UserGroupMember"
        const now = ec.user.timestampMillis(ec.user.nowTimestamp)
        const effectiveDate = now + day
        const returns = now + 4 * day
        call("create#" + memberEntity, {...key, fromDate: now, thruDate: null})
        const employmentChangeId = change(who.partyId, state.orgA, "EckSeparation", state.operator.userId, {effectiveDate})
        const result = as(state.operator.username, S + "request#AccessEnd", {employmentChangeId})
        // HR schedules the return before the separation is withdrawn
        call("create#" + memberEntity, {...key, fromDate: returns, thruDate: null})
        const lifecycle = ec.resource.script("component://mr-mantle/service/mantle/party/Lifecycle.js")
        const undo = ec.transaction.runUseOrBegin(null, "Error withdrawing the separation", () =>
            lifecycle.withdrawAccessEnd(employmentChangeId, "Staying")
        )
        const periods = rows(memberEntity, key)
            .sort((a, b) => ec.user.timestampMillis(a.fromDate) - ec.user.timestampMillis(b.fromDate))
            .map(row => row.thruDate == null ? null : ec.user.timestampMillis(row.thruDate))
        return {result, undo, periods, returns}
    },
    then({result, undo, periods, returns}) {
        result.error === "" && result.applied === true
        undo.withdrawn === 1
        periods.join() === [returns, null].join()
    }
})
