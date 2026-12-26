// What a person who leaves by a separation owns that others rely on (mantle.party.IdentityServices.read#LeaverResources, the owner's
// decision of 2026-12-26): each thing one waiting step of the access end, which an identity operator hands on before or after the
// date, also once the account is closed; looked up again on the date; a separation changed, withdrawn, recorded late or followed by a
// rehire; a fixed term extended after it ended, with the account restored or closed still; what stays with a person who works for
// another organization; a disable before or after it, with no thing in two places; an owner that could not be asked; and what HR and an
// operator without the owner's permission read. The owner asked is a stand-in for the app's (test/service/mantle/leavertest), over real
// calendars. Standalone, with UserProvisioning's people (EmploymentAccessFixtures).
// Run: ./moq test mr-mantle --spec EmploymentLeaverThings
const prefix = "ELTH_SPEC"
const {
    S,
    setup,
    day,
    state,
    as,
    code,
    rows,
    one,
    group,
    person,
    member,
    leaver,
    leaves,
    endAccess,
    hireAt,
    runDueJob,
    fixedTerm,
    setTerm,
    operationOf,
    toldOf
} = ec.resource.script("component://mr-mantle/test/party/EmploymentAccessFixtures.js")({
    prefix,
    tag: "elth",
    title: "Leaver Spec"
})
const OWNERS = "mantle.leavertest.LeaverTestServices.find#LeaverResources"
const T = "mantle.leavertest.LeaverTestServices."
const waits = "What they own waits for a new owner: Calendars"
const unread = "Not all of what they own could be looked up"
let heir

spec({
    setupSpec() {
        setup(OWNERS)
        group(prefix + "_OWNERS", ["CALENDAR_OWNER_CHANGE"])
        // and to ADMIN, as whose member the spec runs the daily job
        for (const userGroupId of [prefix + "_OWNERS", "ADMIN"])
            ec.resource.script("component://mr-mantle/test/ServiceGrants.js").services(userGroupId, [T + "pause#Calendars"])
        member(prefix + "_OWNERS", state.operator.userId)
        heir = person("Heir", [state.orgA], "elth.heir")
    },
    cleanupSpec() {
        ec.message.clearErrors()
        ec.artifactExecution.disableAuthz()
        login("john.doe")
    }
})

const nowMs = () => ec.user.timestampMillis(ec.user.nowTimestamp)
// a shared calendar of the person, or of an organization with the person as its only manager
function calendar(who, calendarName, organizationPartyId = null) {
    const {calendarId} = call("create#mantle.work.calendar.Calendar", {
        calendarName,
        calendarKindEnumId: "CalkShared",
        ownerPartyId: organizationPartyId || who.partyId,
        createdDate: ec.user.nowTimestamp
    })
    if (organizationPartyId)
        call("create#mantle.work.calendar.CalendarShare", {
            calendarId,
            userId: who.userId,
            permissionEnumId: "CalpManage",
            fromDate: ec.user.nowTimestamp
        })
    return calendarId
}
const stepsOf = operationId =>
    rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId}).sort(
        (a, b) => Number(a.stepSeqId) - Number(b.stepSeqId)
    )
// the things and pauses of an operation: "Team:Waiting,pause:Scheduled"
const things = operationId =>
    stepsOf(operationId)
        .filter(step => ["transfer", "pause", "lookup"].includes(step.stepKind))
        .map(step => (step.stepKind === "transfer" ? step.resourceName : step.stepKind) + ":" + step.statusId.replace("Ulst", ""))
        .sort()
        .join()
const thing = (operationId, resourceName) => stepsOf(operationId).find(step => step.resourceName === resourceName)
const handOn = (operationId, resourceName, username = state.operator.username) =>
    as(username, S + "retry#LifecycleStep", {
        operationId,
        stepSeqId: thing(operationId, resourceName).stepSeqId,
        toUserId: heir.userId,
        reason: "Handed on"
    })
const hrText = operationId =>
    ec.resource.script("component://mr-mantle/service/mantle/party/Lifecycle.js").resourcesWaiting(operationId)
const ownerOf = calendarId => one("mantle.work.calendar.Calendar", {calendarId}).ownerPartyId
// the operator runs the account's own steps, which wait for one
function endAccount(operationId) {
    for (const step of stepsOf(operationId).filter(step => step.providerKey === "identity" && step.statusId === "UlstWaiting"))
        as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId: step.stepSeqId}, true)
}
// how often the operator was told of the operation with the text
const toldOften = (operationId, actionText) => toldOf(operationId).filter(told => told.startsWith(actionText)).length
const disable = (who, effectiveDate, calendars) =>
    as(
        state.operator.username,
        S + "start#Lifecycle",
        {
            userId: who.userId,
            kind: "disable",
            reason: "Leaves",
            ...(effectiveDate ? {effectiveDate} : {}),
            participantSteps: calendars.map(([resourceId, resourceName]) => ({
                providerKey: "spec.calendars",
                title: "Calendars",
                action: "transfer",
                actionService: "mantle.work.CalendarServices.transfer#CalendarOwner",
                resourceParameter: "calendarId",
                resourceId,
                resourceName
            }))
        },
        true
    )

feature(
    "what a leaver owns waits for a new owner from the recording on, is looked at again on the date, and is handed on after the account is closed",
    {
        when() {
            const date = nowMs() + 5 * day
            const who = leaver("Things", date, "Y")
            const [team, room] = [calendar(who, "Team"), calendar(who, "Room")]
            // anyone with its link reads it
            call("create#mantle.work.calendar.CalendarShare", {
                calendarId: team,
                permissionEnumId: "CalpFreeBusy",
                publishToken: ec.user.randomString(40),
                fromDate: ec.user.nowTimestamp
            })
            const {operationId} = endAccess(who.changeId, state.hr.username)
            const out = {operationId, recorded: things(operationId), hr: hrText(operationId), told: toldOf(operationId)}
            out.before = handOn(operationId, "Team").applied
            out.said = thing(operationId, "Team").reason
            out.repeated =
                as(state.hr.username, S + "request#AccessEnd", {employmentChangeId: who.changeId}).operationId === operationId
            const late = calendar(who, "Late")
            endAccount(operationId)
            runDueJob([who], date)
            out.onDate = things(operationId)
            out.account = one("moqui.security.UserAccount", {userId: who.userId}).disabled
            out.paused = one("mantle.work.calendar.Calendar", {calendarId: room}).description
            out.toldAgain = toldOf(operationId).length - out.told.length
            ec.user.setEffectiveTime(date + 2 * day)
            try {
                out.after = handOn(operationId, "Room").applied && handOn(operationId, "Late").applied
                out.saidOfRoom = thing(operationId, "Room").reason
            } finally {
                ec.user.setEffectiveTime(null)
            }
            out.owners = [team, room, late].every(calendarId => ownerOf(calendarId) === heir.partyId)
            out.hrAfter = hrText(operationId)
            out.status = one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId: operationId}).statusId
            return out
        },
        then(out) {
            out.recorded === "Room:Waiting,Team:Waiting,pause:Scheduled"
            // HR reads the kind alone
            out.hr === waits
            out.told.length === 1
            out.before && out.repeated
            // whoever hands it on reads that the link ended
            out.said.endsWith("Provision's. The link by which anyone could read it ended. The new owner can make a new one.")
            out.onDate === "Late:Waiting,Room:Waiting,Team:Done,pause:Done"
            out.account === "Y"
            out.paused === "Paused by " + state.operator.username
            out.toldAgain === 1
            out.after && out.owners
            out.saidOfRoom.endsWith("Provision's")
            out.hrAfter === ""
            out.status === "UlopCompleted"
        }
    }
)

feature(
    "a separation withdrawn leaves nothing waiting and gives back nothing handed on; one recorded again for another date lists each thing once",
    {
        when() {
            const date = nowMs() + 5 * day
            const who = leaver("Moves", date, "Y")
            const given = calendar(who, "Given")
            calendar(who, "Kept")
            const first = endAccess(who.changeId, state.hr.username).operationId
            handOn(first, "Given")
            call(T + "withdraw#AccessEnd", {employmentChangeId: who.changeId, reason: "Another date"})
            call("update#mantle.humanres.employment.EmploymentChange", {
                employmentChangeId: who.changeId,
                statusId: "EchWithdrawn"
            })
            const out = {withdrawn: things(first), hrBetween: hrText(first)}
            const second = endAccess(leaves(who, state.orgA, date + 5 * day, "Y"), state.hr.username).operationId
            out.again = things(second)
            out.hr = hrText(second)
            out.hrOfWithdrawn = hrText(first)
            // the first date changes nothing any more
            runDueJob([who], date)
            out.firstDate = [things(first), things(second)].join("|")
            out.stays = ownerOf(given) === heir.partyId
            return out
        },
        then(out) {
            out.withdrawn === "Given:Done,Kept:Skipped,pause:Skipped"
            out.hrBetween === ""
            out.again === "Kept:Waiting,pause:Scheduled"
            out.hr === waits
            // said once, with the separation that stands
            out.hrOfWithdrawn === ""
            out.firstDate === out.withdrawn + "|" + out.again
            out.stays
        }
    }
)

feature(
    "a person hired again keeps what they own, and one who works on for another organization keeps all but the employer's own things",
    {
        when() {
            const out = {}
            const back = leaver("Back", nowMs() - day, "N")
            calendar(back, "Own")
            const backId = endAccess(back.changeId, state.hr.username).operationId
            out.left = things(backId)
            hireAt(back, state.orgA, ec.user.nowTimestamp)
            runDueJob([back])
            out.hiredAgain = things(backId)
            // the new employment comes to nothing
            for (const row of rows("mantle.party.PartyRelationship", {fromPartyId: back.partyId, thruDate: null}))
                call("update#mantle.party.PartyRelationship", {
                    partyRelationshipId: row.partyRelationshipId,
                    thruDate: ec.user.nowTimestamp
                })
            runDueJob([back])
            out.leftAgain = things(backId)

            const both = leaver("Both", nowMs() + 5 * day, "Y", [state.orgB])
            calendar(both, "Own")
            calendar(both, "Of A", state.orgA)
            calendar(both, "Of B", state.orgB)
            const bothId = endAccess(both.changeId, state.hr.username).operationId
            out.worksOn = things(bothId)
            // they leave the other organization too: what stayed with them waits now, each thing in one place
            const last = endAccess(leaves(both, state.orgB, nowMs() + 6 * day, "Y"), state.operator.username).operationId
            out.leavesBoth = [things(bothId), things(last)].join("|")
            return out
        },
        then(out) {
            out.left.startsWith("Own:Waiting")
            out.hiredAgain.startsWith("Own:Skipped")
            out.leftAgain.startsWith("Own:Waiting")
            out.worksOn === "Of A:Waiting,pause:Scheduled"
            const all = out.leavesBoth.split(/[|,]/).filter(text => text.endsWith(":Waiting"))
            all.sort().join() === "Of A:Waiting,Of B:Waiting,Own:Waiting"
        }
    }
)

feature("a fixed term's end lists what the person owns on its date, not before, as they may be hired on", {
    when() {
        const date = nowMs() + 3 * day
        const who = fixedTerm("Term", date)
        calendar(who, "Term plans")
        runDueJob([who])
        const operationId = operationOf(who)
        const out = {ahead: things(operationId)}
        runDueJob([who], date)
        out.onDate = things(operationId)
        return out
    },
    then({ahead, onDate}) {
        ahead === ""
        onDate === "Term plans:Waiting,pause:Done"
    }
})

feature(
    "what waits after a fixed term's end stays on the list when a separation follows, when the end is corrected, and at the new end of a term extended late",
    {
        when() {
            const out = {}
            const yesterday = nowMs() - day
            // the job sees the term after its end, so its account waits for the operator, who closes it
            const ended = (name, closed = true) => {
                const who = fixedTerm(name, yesterday)
                calendar(who, name + " plans")
                runDueJob([who])
                if (closed) endAccount(operationOf(who))
                return who
            }
            const separate = who => endAccess(leaves(who, state.orgA, yesterday, "Y"), state.hr.username).operationId
            const statusOf = userLifecycleOperationId =>
                one("mantle.party.UserLifecycleOperation", {userLifecycleOperationId}).statusId.replace("Ulop", "")

            const separated = ended("Closed")
            const [term, separation] = [operationOf(separated), separate(separated)]
            runDueJob([separated])
            out.separated = [statusOf(term), things(term), things(separation)].join("|")
            out.hr = hrText(separation)

            // the account was still open: the separation closes it now
            const open = ended("Open", false)
            const [openTerm, openSeparation] = [operationOf(open), separate(open)]
            runDueJob([open])
            out.open = [statusOf(openTerm), things(openTerm), things(openSeparation)].join("|")

            const corrected = ended("Corrected")
            const correctedTerm = operationOf(corrected)
            setTerm(corrected, yesterday + 3600000)
            runDueJob([corrected])
            out.corrected = [
                statusOf(correctedTerm),
                things(correctedTerm),
                rows("mantle.party.UserLifecycleOperation", {
                    userId: corrected.userId
                }).length
            ].join("|")

            const extended = ended("Extended")
            const extendedTerm = operationOf(extended)
            const newEnd = nowMs() + 5 * day
            setTerm(extended, newEnd)
            runDueJob([extended])
            out.extended = [statusOf(extendedTerm), things(extendedTerm)].join("|")
            // nobody restored the account by then
            runDueJob([extended], newEnd)
            const next = rows("mantle.party.UserLifecycleOperation", {userId: extended.userId}).find(
                row => row.userLifecycleOperationId !== extendedTerm
            )
            out.newEnd = things(next?.userLifecycleOperationId)
            return out
        },
        then(out) {
            out.separated.startsWith("Attention|Closed plans:Waiting")
            out.separated.split("Closed plans").length === 2
            out.hr === waits
            out.open.startsWith("Withdrawn|Open plans:Skipped")
            out.open.includes("|Open plans:Waiting")
            out.corrected.startsWith("Attention|Corrected plans:Waiting") && out.corrected.endsWith("|1")
            out.extended.startsWith("Withdrawn|Extended plans:Skipped")
            out.newEnd.startsWith("Extended plans:Waiting")
        }
    }
)

feature(
    "an account restored for a term that was extended after its end closes at the new end, and what the person owns is listed then",
    {
        when() {
            const who = fixedTerm("Restored", nowMs() - day)
            calendar(who, "Restored plans")
            runDueJob([who])
            endAccount(operationOf(who))
            const newEnd = nowMs() + 5 * day
            setTerm(who, newEnd)
            runDueJob([who])
            as(state.operator.username, S + "start#Lifecycle", {userId: who.userId, kind: "restore", reason: "Works on"})
            const disabled = () => one("moqui.security.UserAccount", {userId: who.userId}).disabled
            const out = {restored: disabled()}
            runDueJob([who])
            const next = rows("mantle.party.UserLifecycleOperation", {userId: who.userId, statusId: "UlopScheduled"})
            out.ahead = next.map(row => things(row.userLifecycleOperationId)).join("|")
            out.told = next.map(row => toldOf(row.userLifecycleOperationId).length).join()
            runDueJob([who], newEnd)
            out.closed = disabled()
            out.onDate = things(next[0]?.userLifecycleOperationId)
            return out
        },
        then(out) {
            out.restored === "N"
            // the new end is set and told of as any other
            out.ahead === "" && out.told === "1"
            out.closed === "Y"
            out.onDate.startsWith("Restored plans:Waiting")
        }
    }
)

feature("a separation recorded after its date lists what the person owns at once, and pauses once the access is ended", {
    when() {
        const who = leaver("Past", nowMs() - 10 * day, "Y")
        const late = calendar(who, "Late found")
        const {operationId} = endAccess(who.changeId, state.hr.username)
        const out = {
            recorded: things(operationId),
            pausedEarly: one("mantle.work.calendar.Calendar", {calendarId: late}).description
        }
        endAccount(operationId)
        out.ended = things(operationId)
        out.paused = one("mantle.work.calendar.Calendar", {calendarId: late}).description
        return out
    },
    then(out) {
        out.recorded === "Late found:Waiting,pause:Scheduled"
        out.pausedEarly == null
        out.ended === "Late found:Waiting,pause:Done"
        out.paused === "Paused by " + state.operator.username
    }
})

feature(
    "a thing that waits in a disable gets no second step from a separation, and a disable takes over what waits in a separation",
    {
        when() {
            const out = {}
            const first = leaver("Disabled", nowMs() + 5 * day, "Y")
            const plans = calendar(first, "Plans")
            const disabled = disable(first, nowMs() + 5 * day, [[plans, "Plans"]])
            const separation = endAccess(first.changeId, state.hr.username).operationId
            out.disableFirst = [disabled.error, things(disabled.operationId), things(separation)].join("|")
            out.hr = hrText(separation)

            const second = leaver("Later", nowMs() + 5 * day, "Y")
            const notes = calendar(second, "Notes")
            const earlier = endAccess(second.changeId, state.hr.username).operationId
            const later = disable(second, nowMs() + 4 * day, [[notes, "Notes"]])
            out.disableLater = [later.error, things(earlier), things(later.operationId)].join("|")
            out.reason = thing(earlier, "Notes").reasonCode
            // the separation withdrawn, the disable goes on with it
            call(T + "withdraw#AccessEnd", {employmentChangeId: second.changeId, reason: "Stays"})
            out.goesOn = things(later.operationId)
            return out
        },
        then(out) {
            out.disableFirst === "|Plans:Waiting|pause:Scheduled"
            out.hr === waits
            out.disableLater === "|Notes:Skipped,pause:Scheduled|Notes:Waiting"
            out.reason === "TAKEN_OVER"
            out.goesOn === "Notes:Waiting"
        }
    }
)

feature("an owner that could not be asked is one failed step, which an operator or the next day's job tries again", {
    when() {
        const who = leaver("Unasked", nowMs() + 5 * day, "Y")
        calendar(who, "Hidden so far")
        const {operationId} = withConf("mantle@leaver-resources-service", T + "find#Unanswered", () =>
            endAccess(who.changeId, state.hr.username)
        )
        const lookup = () => stepsOf(operationId).find(step => step.stepKind === "lookup")
        const out = {recorded: things(operationId), reason: lookup().reason, hr: hrText(operationId)}
        withConf("mantle@leaver-resources-service", T + "find#Unanswered", () => {
            out.retried = as(state.operator.username, S + "retry#LifecycleStep", {
                operationId,
                stepSeqId: lookup().stepSeqId
            }).applied
        })
        out.tries = lookup().attemptCount
        runDueJob([who])
        out.nextDay = things(operationId)
        return out
    },
    then(out) {
        out.recorded === "lookup:Failed"
        out.reason === "Could not be looked up: Calendars"
        out.hr === unread
        out.retried === false && out.tries == 2
        out.nextDay === "Hidden so far:Waiting,lookup:Done,pause:Scheduled"
    }
})

feature(
    "the operators are told of what a later lookup finds, and of a lookup that fails once the date has come and at its last try",
    {
        when() {
            const out = {}
            const found = leaver("Broken", nowMs() + 5 * day, "Y")
            calendar(found, "Found later")
            // the whole lookup broke as the separation was recorded, with the access waiting for the operator
            const foundId = withConf("mantle@leaver-resources-service", T + "find#NotThere", () =>
                endAccess(found.changeId, state.hr.username)
            ).operationId
            out.broken = things(foundId)
            runDueJob([found])
            out.found = things(foundId)
            out.foundTold = toldOften(foundId, "Things of a leaver to hand on")

            const failing = leaver("Failing", nowMs() - day, "Y")
            const failingId = withConf("mantle@leaver-resources-service", T + "find#Unanswered", () => {
                const {operationId} = endAccess(failing.changeId, state.hr.username)
                const told = () => toldOften(operationId, "What a leaver owns could not be looked up")
                out.first = told()
                runDueJob([failing])
                out.second = told()
                const lookup = stepsOf(operationId).find(step => step.stepKind === "lookup")
                call("update#mantle.party.UserLifecycleOperationStep", {
                    userLifecycleOperationId: operationId,
                    stepSeqId: lookup.stepSeqId,
                    attemptCount: 13
                })
                runDueJob([failing])
                out.last = told()
                runDueJob([failing])
                out.after = told()
                return operationId
            })
            out.tries = Number(stepsOf(failingId).find(step => step.stepKind === "lookup").attemptCount)
            return out
        },
        then(out) {
            out.broken === ""
            out.found === "Found later:Waiting,pause:Scheduled"
            out.foundTold === 1
            out.first === 1 && out.second === 1
            out.last === 2 && out.after === 2
            out.tries === 14
        }
    }
)

feature("a thing stops waiting when its owner says it is no longer theirs, not when the owner is asked no more", {
    when() {
        const who = leaver("Asked", nowMs() + 5 * day, "Y")
        const plans = calendar(who, "Asked plans")
        const {operationId} = endAccess(who.changeId, state.hr.username)
        const out = {}
        withConf("mantle@leaver-resources-service", "", () => runDueJob([who]))
        out.notAsked = things(operationId)
        // handed on in Calendars, not in the operation
        call("update#mantle.work.calendar.Calendar", {calendarId: plans, ownerPartyId: heir.partyId})
        runDueJob([who])
        out.handedOn = things(operationId)
        out.reason = thing(operationId, "Asked plans").reason
        return out
    },
    then(out) {
        out.notAsked === "Asked plans:Waiting,pause:Scheduled"
        out.handedOn === "Asked plans:Skipped,pause:Scheduled"
        out.reason === "No longer theirs"
    }
})

feature(
    "an operator with the owner's permission reads the name of a thing and hands it on; one without reads its kind; HR and a user are refused",
    {
        when() {
            const who = leaver("Named", nowMs() + 5 * day, "Y")
            calendar(who, "Board talks")
            const {operationId} = endAccess(who.changeId, state.hr.username)
            const plain = person("Plain", [state.orgA], "elth.plain", "PrtAgent")
            member(prefix + "_OPERATORS", plain.userId)
            const read = username => {
                const out = as(username, S + "get#Lifecycle", {operationId})
                const step = Array.from(out.stepList || []).find(row => row.stepKind === "transfer")
                return step ? [step.title, step.resourceName, step.nameWithheld].join("|") : code(out)
            }
            return {
                operator: read(state.operator.username),
                plain: read("elth.plain"),
                hr: read(state.hr.username),
                plainHandsOn: handOn(operationId, "Board talks", "elth.plain").applied,
                user: code(as(state.operator.username, S + "read#LeaverResources", {operationId})),
                waiting: things(operationId)
            }
        },
        then(out) {
            out.operator === "Calendars|Board talks|false"
            out.plain === "Calendars||true"
            out.hr === "PERMISSION_DENIED"
            out.plainHandsOn !== true
            out.user === "SYSTEM_ONLY"
            // the refusal is on the step, which the other operator tries again
            out.waiting.startsWith("Board talks:Failed")
        }
    }
)
