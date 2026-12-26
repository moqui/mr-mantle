// What a person who leaves by a separation owns that others rely on (mantle.party.IdentityServices.read#LeaverResources, the owner's
// decision of 2026-12-26): each thing one waiting step of the access end, which an identity operator hands on before or after the
// date, also once the account is closed; looked up again on the date; a separation changed, withdrawn, recorded late or followed by a
// rehire; what stays with a person who works for another organization; a disable before or after it, with no thing in two places; an
// owner that could not be asked; and what HR and an operator without the owner's permission read. The owner asked is a stand-in for
// the app's (test/service/mantle/leavertest), over real calendars. Standalone, with UserProvisioning's people
// (EmploymentAccessFixtures). Run: ./moq test mr-mantle --spec EmploymentLeaverThings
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
            const {operationId} = endAccess(who.changeId, state.hr.username)
            const out = {operationId, recorded: things(operationId), hr: hrText(operationId), told: toldOf(operationId)}
            out.before = handOn(operationId, "Team").applied
            out.repeated =
                as(state.hr.username, S + "request#AccessEnd", {employmentChangeId: who.changeId}).operationId === operationId
            const late = calendar(who, "Late")
            // the operator runs the account's own steps, which wait for one
            for (const step of stepsOf(operationId).filter(
                step => step.providerKey === "identity" && step.statusId === "UlstWaiting"
            ))
                as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId: step.stepSeqId}, true)
            runDueJob([who], date)
            out.onDate = things(operationId)
            out.account = one("moqui.security.UserAccount", {userId: who.userId}).disabled
            out.paused = one("mantle.work.calendar.Calendar", {calendarId: room}).description
            out.toldAgain = toldOf(operationId).length - out.told.length
            ec.user.setEffectiveTime(date + 2 * day)
            try {
                out.after = handOn(operationId, "Room").applied && handOn(operationId, "Late").applied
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
            out.onDate === "Late:Waiting,Room:Waiting,Team:Done,pause:Done"
            out.account === "Y"
            out.paused === "Paused by " + state.operator.username
            out.toldAgain === 1
            out.after && out.owners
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

feature("a separation recorded after its date lists what the person owns at once, and pauses once the access is ended", {
    when() {
        const who = leaver("Past", nowMs() - 10 * day, "Y")
        const late = calendar(who, "Late found")
        const {operationId} = endAccess(who.changeId, state.hr.username)
        const out = {
            recorded: things(operationId),
            pausedEarly: one("mantle.work.calendar.Calendar", {calendarId: late}).description
        }
        for (const step of stepsOf(operationId).filter(
            step => step.providerKey === "identity" && step.statusId === "UlstWaiting"
        ))
            as(state.operator.username, S + "retry#LifecycleStep", {operationId, stepSeqId: step.stepSeqId}, true)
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
        out.hr === ""
        out.retried === false && out.tries == 2
        out.nextDay === "Hidden so far:Waiting,lookup:Done,pause:Scheduled"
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
