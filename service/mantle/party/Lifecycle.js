// An account's lifecycle, mantle.party.IdentityServices (mr-boss plan/design-admin.md §4.1 Offboarding, §4 UserDetail
// LifecycleActions, LifecycleOperations and LifecycleDetail, §17.2; impl-admin P6). A UserLifecycleOperation is one request about
// an account, with independent steps (UserLifecycleOperationStep) that each keep their own outcome:
// - disable (global): now, the account's access revoked at once (the framework's revoke#AccountAccess: sessions everywhere, keys,
//   app passwords, SSH keys, phones, mesh radios, the agent triggers that run as the user) and the account disabled for good (disabled with no
//   disabledDateTime, which login, the session refresh and the notification socket refuse); or at a future date, written to the
//   account's terminateDate, so sign-in stops at that date with no job;
// - organization removal: the account's relationships to that organization end (now or at the date); when it then works for no
//   internal organization its group memberships end too (and, when now, its sessions), else they stay for the organizations it
//   still works for, as do its owned resources;
// - restore (global): the account enabled again and its end date cleared; no revoked credential, ended membership or paused
//   schedule comes back.
// A disable, and a removal that leaves no organization, also record the participants' steps the app supplies (participantSteps:
// a registered owner's pause, run now or, for a later date, by the daily job on it as the operator who asked (runDuePauses), and
// each owned resource, waiting for a new owner). A participant step names only a service
// carrying the owned-resource contract of org.moqui.admin.IdentityServices (define#OwnedResourceTransfer or
// define#OwnedResourcePause), called through the framework's call#OwnedResourceService so it runs under its own authorization,
// never this service's inheritable grant: Mantle reads no app's registry and calls no service written for something else, nor one
// the caller could not call directly. What a person who leaves by a separation owns is looked up by the system (readLeaverResources)
// and waits in its operation in the same way. One failed step
// leaves the others, and the revocation, in place, and stays to be retried (retry#LifecycleStep); a transfer step is retried with
// the new owner, whom the owner's service checks.
//
// Who may: as every identity service, the organization entity filters of the authorization the call runs under (Identity.js
// identity and scope; nothing in scope with none named, but for ADMIN). Reads need ADMIN_IDENTITY_VIEW, requests and retries
// ADMIN_IDENTITY_MANAGE. A global operation is account-wide: an identity that also works for an organization out of scope needs
// ADMIN_IDENTITY_GLOBAL, and one holding a privileged group or a sealed permission the caller lacks is refused (the framework's
// heldBeyond); a removal that leaves no organization ends memberships, so the latter applies to it too. No one changes their own
// account here. Every change is checked against the administration path. An operation carries the organization it was requested
// for (the one removed, or the target's organization in the requester's scope), which the filters apply to, so it stays readable
// there after the identity has left. A retry with the same operationKey answers the first operation.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const identityLib = ec.resource.script("component://mr-mantle/service/mantle/party/Identity.js")
const frameworkIdentity = () => ec.resource.script("component://framework/service/org/moqui/admin/Identity.js")
const {find, one, rows, denied} = lib
const access = lib.access
const OPERATION = "mantle.party.UserLifecycleOperation"
const STEP = "mantle.party.UserLifecycleOperationStep"
const ACCOUNT = "moqui.security.UserAccount"
const RELATIONSHIP = "mantle.party.PartyRelationship"
const MEMBER = "moqui.security.UserGroupMember"
const VIEW = "ADMIN_IDENTITY_VIEW"
const MANAGE = "ADMIN_IDENTITY_MANAGE"
const GLOBAL = "ADMIN_IDENTITY_GLOBAL"
const membershipRelationships = ["PrtAgent", "PrtEmployee", "PrtMember", "PrtRepresentative"]
const staffRelationships = ["PrtAgent", "PrtEmployee", "PrtMember"]
const kinds = {disable: "UlkDisable", removeOrganization: "UlkOrgRemoval", restore: "UlkRestore"}
const kindNames = {
    UlkDisable: "Disable",
    UlkOrgRemoval: "Organization removal",
    UlkRestore: "Restore",
    UlkProvision: "Provisioning"
}
// the kinds an operation is listed by: start#Lifecycle's, and People's provisioning (request#Provisioning; impl-people P7)
const kindFilters = Object.assign({provision: "UlkProvision"}, kinds)
const kindOf = enumId => Object.keys(kindFilters).find(key => kindFilters[key] === enumId)
const statusNames = {
    UlopCompleted: "Completed",
    UlopScheduled: "Scheduled",
    UlopAttention: "Needs attention",
    UlopWithdrawn: "Withdrawn"
}
const stepNames = {
    UlstDone: "Done",
    UlstWaiting: "Waiting for a new owner",
    UlstFailed: "Failed",
    UlstSkipped: "Skipped",
    UlstScheduled: "On the date"
}
// the steps that close the account of a separated person (closingSteps, requestAccessEnd)
const closingKinds = ["revokeAccess", "disableAccount", "endDate"]
const stepTitles = {
    revokeAccess: "Sessions, keys, app passwords, SSH keys and phones revoked",
    revokeSessions: "Signed out everywhere",
    disableAccount: "Account disabled",
    endDate: "Access ends at the date",
    endRelationships: "Organization relationships ended",
    endMemberships: "Group memberships ended",
    enableAccount: "Account enabled",
    // a provisioning's steps (request#Provisioning, from a People hire; impl-people P7)
    membership: "Organization membership",
    invite: "Invitation",
    grants: "Access granted",
    notify: "The person told",
    // what a leaver owns, when some of it could not be looked up (readLeaverResources)
    lookup: "What they own"
}
// the owned-resource contract a participant step's service carries (org.moqui.admin.IdentityServices define#OwnedResource*):
// the in-parameters and out-parameters an implementing service gets from the interface
const contracts = {transfer: [["fromUserId", "toUserId"], ["transferred"]], pause: [["userId"], ["pausedCount"]]}
const contractNames = ["userId", "fromUserId", "toUserId", "reason"]

const ms = value =>
    value == null || value === ""
        ? null
        : value instanceof Date
          ? value.getTime()
          : /^-?\d+$/.test(String(value))
            ? Number(value)
            : Date.parse(String(value))
const nowMs = () => ms(ec.user.nowTimestamp)
const iso = value => (value == null ? null : new Date(value).toISOString())
const {text, refusal: refused} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const stamp = row => String(ms(row?.lastUpdatedStamp) ?? "")
const openAt = lib.active
const timeText = value => (value == null ? "" : ec.l10n.format(Number(value), "yyyy-MM-dd HH:mm"))
// An administrator's revocation of another account's access (sessions, keys, tokens, app passwords, SSH keys; the framework's
// revoke#AccountAccess and revoke#Sessions) needs their own sign-in, or a confirmation, in the last five minutes
// (org.moqui.sso.RecentAuthServices.require#RecentAuth, which leaves "Confirm it is you" and the X-Moqui-Reauth header so the
// form asks and sends again). Asked before an operation starts, so it is refused whole rather than left half done; a caller with
// authorization disabled (a scheduled step) passes.
function recentAuthRefusal() {
    if (ec.artifactExecution.authzDisabled()) return null
    const out = ec.service.sync().name("org.moqui.sso.RecentAuthServices.require#RecentAuth").call()
    if (out?.recent) return null
    return refused("REAUTH_REQUIRED", "Confirm it is you: sign in again to revoke another account's access")
}
// Whether the caller signed in, or confirmed who they are, in the last five minutes (no error when not), or runs with
// authorization disabled.
function recentSignIn() {
    if (ec.artifactExecution.authzDisabled()) return true
    return !!ec.service.sync().name("org.moqui.sso.RecentAuthServices.check#RecentAuth").call()?.recent
}
function requirePermission(permission) {
    if (!ec.user.userId) denied("SIGN_IN", "Sign in to administer identities")
    if (!access.has(permission)) denied("PERMISSION_DENIED", permission + " is required")
}
// a party's name, another user's personal contact by its ID (EntityLib partyName)
const partyName = partyId => lib.partyName(partyId)
const userNames = new Map()
function userName(userId) {
    if (!userId) return ""
    if (!userNames.has(userId)) {
        const account = one(ACCOUNT, {userId})
        userNames.set(userId, account ? account.userFullName || account.username || userId : userId)
    }
    return userNames.get(userId)
}
// a framework or owner service as the caller, with authorization on, in its own transaction and error frame: its own checks
// apply, and its failure is an error the step names, never a rollback of the operation
function ownCall(name, parameters) {
    ec.message.pushErrors()
    try {
        const result = ec.service.sync().name(name).parameters(parameters).requireNewTransaction(true).call() || {}
        if (ec.message.hasError()) throw Object.assign(new Error(ec.message.getErrorsString()), ec.message.errorMark())
        return result
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
    }
}
// A participant's service through the framework's call#OwnedResourceService: it carries the contract or is not called, and runs
// under its own authorization (that call's grant is not inheritable), so this service's inheritable ALL_USERS ALLOW does not
// carry into it (F-P6-1)
function participantCall(service, action, parameters) {
    const out = ownCall("org.moqui.admin.IdentityServices.call#OwnedResourceService", {
        serviceName: service,
        contract: action,
        stepParameters: parameters
    })
    return out.result || {}
}
function carriesContract(service, action) {
    const contract = contracts[action]
    const definition = contract && service ? ec.service.getServiceDefinition(service) : null
    if (!definition) return false
    const [ins, outs] = contract
    const inNames = Array.from(definition.inParameterNames || [])
    return (
        ins.every(name => inNames.includes(name)) && outs.every(name => Object.hasOwn(definition.outParameterInfoMap || {}, name))
    )
}

// ===== the request: who, what and whether =====
// The account's open relationships to organizationPartyId (any membership kind), and the internal organizations it would still
// work for after they end.
function relationshipsTo(partyId, organizationPartyId, at) {
    return rows(RELATIONSHIP, {fromPartyId: partyId, toPartyId: organizationPartyId}).filter(
        row => membershipRelationships.includes(row.relationshipTypeEnumId) && (ms(row.thruDate) ?? Infinity) > at
    )
}
// one that begins at the date or later: a separation of that date is not of it
const beginsFrom = (row, at) => (ms(row.fromDate) ?? -Infinity) >= at
function currentMemberships(userId, at) {
    return rows(MEMBER, {userId}).filter(row => (ms(row.thruDate) ?? Infinity) > Math.max(at, ms(row.fromDate) ?? at))
}
// a membership's period as a step keeps it (membershipEndsJson), with shortened on one the step itself ended
const periodOf = row => ({
    userGroupMemberId: row.userGroupMemberId,
    userGroupId: row.userGroupId,
    fromDate: ms(row.fromDate),
    thruDate: ms(row.thruDate)
})
// When the user's running membership of a group stops, with the periods that follow it at once; null for one that does not.
function membershipEnd(userId, userGroupId) {
    const start = nowMs()
    let at = start
    for (const row of rows(MEMBER, {userId, userGroupId}).sort((a, b) => ms(a.fromDate) - ms(b.fromDate)))
        if (openAt(row, at)) {
            if (row.thruDate == null) return null
            at = ms(row.thruDate)
        }
    return at > start ? at : null
}
// The request as the caller may make it: the identity (refused alike when out of scope), its kind, organization and date, what it
// would change and why it is refused, if it is.
function plan(p) {
    const kind = text(p.kind)
    if (!kinds[kind]) throw new Error("A lifecycle operation is disable, removeOrganization or restore")
    const found = identityLib.identity(p.userId)
    const account = found.account
    const now = nowMs()
    const effective = p.effectiveDate != null && p.effectiveDate !== "" ? ms(p.effectiveDate) : null
    if (effective != null && !Number.isFinite(effective)) throw new Error("The effective date is not a date")
    const future = effective != null && effective > now + 60000
    if (effective != null && effective < now - 60000) throw new Error("A lifecycle operation takes effect now or later")
    const at = future ? effective : now
    let organizationPartyId = text(p.organizationPartyId) || null
    if (organizationPartyId && !found.inScope.includes(organizationPartyId))
        denied("RECORD_UNAVAILABLE", "Organization " + organizationPartyId + " is not available")
    const result = {
        kind,
        found,
        account,
        future,
        effective: future ? effective : null,
        at,
        isGlobal: kind !== "removeOrganization",
        organizationPartyId,
        relationships: [],
        endsMemberships: false,
        leavesOrganizations: [],
        memberships: currentMemberships(account.userId, now),
        allowed: true,
        reasonCode: null,
        reason: null
    }
    const refuse = (reasonCode, reason) => {
        if (result.allowed) Object.assign(result, {allowed: false, reasonCode, reason})
    }
    if (account.userId === ec.user.userId) refuse("SELF", "Your own account's access is changed by another administrator")
    if (kind === "removeOrganization") {
        if (!organizationPartyId) throw new Error("Choose the organization to remove the account from")
        result.relationships = account.partyId ? relationshipsTo(account.partyId, organizationPartyId, at) : []
        if (!result.relationships.length)
            refuse("NOT_A_MEMBER", userName(account.userId) + " does not work for " + partyName(organizationPartyId))
        result.leavesOrganizations = found.owners.filter(id => id !== organizationPartyId)
        result.endsMemberships = !result.leavesOrganizations.length
        if (result.endsMemberships) {
            const held = frameworkIdentity().heldBeyond(account.userId)
            if (held) refuse("IDENTITY_PRIVILEGED", held + ": ending its memberships is refused")
        }
    } else {
        // the organization a global operation is recorded for: the one asked for, or the identity's first in scope
        result.organizationPartyId = organizationPartyId || found.inScope[0] || null
        const wide = identityLib.accountWideRefusal(found) || identityLib.heldBeyondRefusal(found)
        if (wide) refuse(wide.reasonCode, wide.reason)
        const closedForGood = account.disabled === "Y" && !account.disabledDateTime
        const ended = account.terminateDate && ms(account.terminateDate) <= now
        if (kind === "disable" && (closedForGood || ended)) refuse("ALREADY_DISABLED", "The account is already disabled")
        if (kind === "restore" && !closedForGood && !account.terminateDate)
            refuse("NOTHING_TO_RESTORE", "The account is enabled and has no end date")
        if (kind === "restore" && result.future) throw new Error("A restoration takes effect now")
    }
    // the administration path: a disable, or memberships ended, must leave a usable instance administrator
    if (result.allowed && (kind === "disable" || result.endsMemberships)) {
        const proposed =
            kind === "disable"
                ? {accounts: {[account.userId]: {disabled: "Y", disabledDateTime: null}}}
                : {
                      memberships: result.memberships.map(row => ({
                          userGroupMemberId: row.userGroupMemberId,
                          userGroupId: row.userGroupId,
                          userId: row.userId,
                          fromDate: ms(row.fromDate),
                          thruDate: Math.max(at, ms(row.fromDate) ?? at)
                      }))
                  }
        const path = frameworkIdentity().administrationPath(proposed)
        if (!path.allowed) refuse(path.reasonCode, path.reason)
    }
    return result
}

// ===== preview#Lifecycle =====
// What the operation would do: the account, the relationships and memberships that end, its credentials and live sessions
// (metadata and counts only), whether owned resources go to new owners, and why it is refused, if it is.
function previewLifecycle(p) {
    requirePermission(VIEW)
    const planned = plan(p)
    const {account, found, kind} = planned
    const credentials = ownCall("org.moqui.admin.IdentityServices.get#AccountCredentials", {userId: account.userId})
    const sessions = ownCall("org.moqui.admin.IdentityServices.find#Sessions", {
        userId: account.userId,
        activeOnly: true,
        limit: 50
    })
    const credentialList = Array.from(credentials.credentialList || [])
    const factorCount = Array.from(credentials.factorList || []).length
    const activeSessionCount = Number(sessions.activeCount ?? Array.from(sessions.sessionList || []).length)
    const memberships = planned.memberships.map(row => {
        const group = one("moqui.security.UserGroup", {userGroupId: row.userGroupId})
        return {userGroupMemberId: row.userGroupMemberId, userGroupId: row.userGroupId, description: group?.description || row.userGroupId, fromDate: ms(row.fromDate)}
    })
    const consequences = []
    const when = planned.future ? " on " + timeText(planned.effective) : " now"
    if (kind === "disable") {
        if (planned.future)
            consequences.push(
                "Sign-in stops on " + timeText(planned.effective) + " (the account's end date); nothing else changes before then"
            )
        else {
            consequences.push("Signed out everywhere: " + activeSessionCount + " live session(s) end at once")
            consequences.push(
                credentialList.length +
                    " key(s), app password(s), SSH key(s) and phone(s) revoked; agent triggers run as the user paused"
            )
            consequences.push("The account is disabled: sign-in is refused until it is restored")
        }
        consequences.push("Group memberships and organization relationships stay on record, unchanged")
        consequences.push("Owned shared resources wait for a new owner; registered schedules pause" + when)
    } else if (kind === "removeOrganization") {
        consequences.push(
            planned.relationships.length + " relationship(s) with " + partyName(planned.organizationPartyId) + " end" + when
        )
        if (planned.endsMemberships) {
            consequences.push("It works for no other organization: its " + memberships.length + " group membership(s) end" + when)
            if (!planned.future) consequences.push("Signed out everywhere, so the ended access applies at once")
            consequences.push("Owned shared resources wait for a new owner; registered schedules pause" + when)
        } else
            consequences.push(
                "It still works for " +
                    planned.leavesOrganizations.length +
                    " other organization(s): its account, memberships, credentials and owned resources are unchanged"
            )
    } else {
        consequences.push("The account is enabled and its end date cleared")
        consequences.push(
            "Nothing revoked comes back: keys, app passwords and SSH keys are made again by the user; ended memberships and paused schedules stay as they are"
        )
    }
    return {
        allowed: planned.allowed,
        reasonCode: planned.reasonCode,
        reason: planned.reason,
        kind,
        kindText: kindNames[kinds[kind]],
        account: {
            userId: account.userId,
            userFullName: account.userFullName || account.username || account.userId,
            username: account.username || "",
            revision: stamp(account),
            disabled: account.disabled === "Y",
            terminateDate: ms(account.terminateDate)
        },
        organizationPartyId: planned.organizationPartyId,
        organizationName: partyName(planned.organizationPartyId),
        isGlobal: planned.isGlobal,
        effectiveDate: planned.effective,
        endsMemberships: planned.endsMemberships,
        movesResources: kind === "disable" || planned.endsMemberships,
        relationshipCount: planned.relationships.length,
        memberships,
        credentialCount: credentialList.length,
        factorCount,
        activeSessionCount,
        sharedBeyondScope: found.shared,
        consequences
    }
}

// ===== start#Lifecycle =====
// A step of an operation the caller has been checked for, written as the operation's other records are (recordWrite)
function makeStep(operationId, seq, fields) {
    const value = ec.entity.makeValue(STEP)
    value.setFields(
        Object.assign(
            {
                userLifecycleOperationId: operationId,
                stepSeqId: String(seq).padStart(2, "0"),
                providerKey: "identity",
                ownerApp: "Admin",
                attemptCount: 1,
                lastAttemptDate: ec.user.nowTimestamp,
                lastAttemptByUserId: ec.user.userId
            },
            fields
        ),
        true,
        null,
        null
    )
    recordWrite(() => value.create())
    return value
}
// What signs in or acts as the account, what was mailed or handed out for it included. Not the links it made: a
// file link goes on working until it is ended (end#AccountFileLinks), and a call link and an ingest key are refused while their account is disabled.
const signInKinds = [
    "sessions",
    "loginKeys",
    "appPasswords",
    "sshKeys",
    "sipDevices",
    "meshRadios",
    "fastTokens",
    "deviceCredentials",
    "passDelegations",
    "factorRecoveries",
    "issuedAccess",
    "agents"
]
// The account's own steps, each on its own: the function that makes the change, by kind. reasonText goes to the audit log.
const identitySteps = {
    revokeAccess(operation, reasonText) {
        const out = ownCall("org.moqui.admin.IdentityServices.revoke#AccountAccess", {
            userId: operation.userId,
            kindList: signInKinds,
            reason: reasonText
        })
        const failed = Array.from(out.failedKinds || [])
        if (failed.length) throw new Error("Not revoked: " + failed.join(", "))
        const counts = out.revokedCounts || {}
        return Object.entries(counts)
            .filter(([, count]) => Number(count) > 0)
            .map(([kind, count]) => count + " " + kind)
            .join(", ")
    },
    revokeSessions(operation, reasonText) {
        const out = ownCall("org.moqui.admin.IdentityServices.revoke#AccountAccess", {
            userId: operation.userId,
            kindList: ["sessions"],
            reason: reasonText
        })
        if (Array.from(out.failedKinds || []).length) throw new Error("The sessions were not ended")
        return (out.revokedCounts?.sessions ?? 0) + " session(s) ended"
    },
    disableAccount(operation, reasonText) {
        if (reasonText) ec.context.putAll({disabled_changeReason: reasonText})
        const value = ec.entity.makeValue(ACCOUNT)
        value.setFields({userId: operation.userId, disabled: "Y", disabledDateTime: null}, true, null, null)
        value.update()
        return ""
    },
    endDate(operation, reasonText) {
        // a separation's: an end date the account has before it stays
        const ends = ms(one(ACCOUNT, {userId: operation.userId})?.terminateDate)
        if (operation.kindEnumId === "UlkOrgRemoval" && ends != null && ends < ms(operation.effectiveDate))
            return "Sign-in stops " + timeText(ends) + " already"
        if (reasonText) ec.context.putAll({terminateDate_changeReason: reasonText})
        const value = ec.entity.makeValue(ACCOUNT)
        value.setFields({userId: operation.userId, terminateDate: iso(ms(operation.effectiveDate))}, true, null, null)
        value.update()
        return "Sign-in stops " + timeText(ms(operation.effectiveDate))
    },
    endRelationships(operation, reasonText) {
        const at = ms(operation.effectiveDate) ?? nowMs()
        const ended = relationshipsTo(operation.partyId, operation.organizationPartyId, at).filter(
            row => !isSeparation(operation) || !beginsFrom(row, at)
        )
        if (reasonText) ec.context.putAll({thruDate_changeReason: reasonText})
        for (const row of ended) {
            const value = ec.entity.makeValue(RELATIONSHIP)
            value.setFields(
                {partyRelationshipId: row.partyRelationshipId, thruDate: iso(Math.max(at, ms(row.fromDate) ?? at))},
                true,
                null,
                null
            )
            value.update()
        }
        return ended.length + " relationship(s)"
    },
    // named: the memberships the separation found, when its step runs later than it was recorded; one given from the date on is
    // then a new employment's, and stays
    endMemberships(operation, reasonText, membershipEnds, named = null) {
        const at = ms(operation.effectiveDate) ?? nowMs()
        const ended = currentMemberships(operation.userId, at).filter(
            row => !named || named.some(saved => saved.userGroupMemberId === row.userGroupMemberId) || ms(row.fromDate) < at
        )
        if (reasonText) ec.context.putAll({thruDate_changeReason: reasonText})
        // with authorization on, so the framework's sealed-permission and privileged-group EECAs decide each row
        for (const row of ended) {
            const value = ec.entity.makeValue(MEMBER)
            value.setFields(
                {
                    userGroupMemberId: row.userGroupMemberId,
                    thruDate: iso(Math.max(at, ms(row.fromDate) ?? at))
                },
                true,
                null,
                null
            )
            value.update()
            // Only a scheduled separation can be withdrawn. A period shortened to zero cannot later be distinguished
            // from a cancellation by date alone. Keep its original end even when another membership follows it.
            if (at > nowMs() && isSeparation(operation)) membershipEnds.push({...periodOf(row), shortened: true})
        }
        return ended.length + " membership(s)"
    },
    enableAccount(operation, reasonText) {
        if (reasonText) ec.context.putAll({disabled_changeReason: reasonText, terminateDate_changeReason: reasonText})
        const value = ec.entity.makeValue(ACCOUNT)
        value.setFields(
            {userId: operation.userId, disabled: "N", disabledDateTime: null, successiveFailedLogins: 0, terminateDate: null},
            true,
            null,
            null
        )
        value.update()
        return "Enabled; the user makes new keys and app passwords"
    },
    // a provisioning's steps (request#Provisioning; impl-people P7), run by an identity operator as themselves (retried from
    // LifecycleDetail when the HR officer who hired could not): the employment is the membership, checked again; the invitation
    // of the person's work address with the grant proposal (invite#User, the operator's delegation rules deciding); the grants
    // of an existing account (the framework's apply#GrantProposal; of a person who works for an organization out of the
    // operator's scope only with ADMIN_IDENTITY_GLOBAL, as an invitation asks); the person told by the invitation's mail
    membership(operation) {
        const reason = membershipReason(operation)
        if (!reason.ok) throw new Error(reason.text)
        return reason.text
    },
    invite(operation) {
        return inviteFor(operation)
    },
    grants(operation) {
        const account = operation.partyId ? one(ACCOUNT, {partyId: operation.partyId}) : null
        if (!account) return "Given when the invitation is accepted"
        // it may have waited: the person works there still, and the account is open now (an end date to come may be a separation's
        // at another employer, taken back on its date)
        requireEmployed(operation)
        if (closedAt(account, null)) throw new Error(closedText(account))
        const mine = identityLib.scope().organizationIds
        if (identityLib.partyOrganizations(operation.partyId, true).some(id => !mine.includes(id)) && !ec.user.hasPermission(GLOBAL))
            throw Object.assign(
                new Error(
                    partyName(operation.partyId) +
                        " also works, or starts later, for an organization you do not administer: giving them access needs " +
                        GLOBAL +
                        ", and those who may give it are told"
                ),
                {stepCode: "IDENTITY_GLOBAL"}
            )
        const ids = proposalOf(operation)
        const give = (bundleGroupIdList, fromDate = null) => {
            const out = ownCall("org.moqui.admin.AccessServices.apply#GrantProposal", {
                userId: account.userId,
                bundleGroupIdList,
                fromDate,
                reason: "Hired (People)"
            })
            if (out.applied === false) throw new Error(out.reason || "The access was not granted")
        }
        give(ids)
        // a membership with an end still to come, as from a separation at another employer, goes on from it: this hire gives it
        for (const groupId of ids) {
            const end = membershipEnd(account.userId, groupId)
            if (end != null) give([groupId], iso(end))
        }
        return "Groups: " + ids.join(", ")
    },
    notify(operation) {
        const invitation = invitationOf(operation)
        if (!invitation) throw new Error("The invitation is not sent yet")
        if (invitation.mailSent !== "Y") throw new Error("Show the invitation link from Invitations")
        return "Mailed with the invitation"
    }
}
// the periods kept on a step with more of them, the later reading of one in place of the earlier
const joinedEnds = (earlier, ends) =>
    JSON.stringify([
        ...(earlier || []).filter(row => !ends.some(other => other.userGroupMemberId === row.userGroupMemberId)),
        ...ends
    ])
// Run one of the account's steps: its outcome, never an exception (a failure is logged by name and the others go on)
function runIdentityStep(operation, stepKind, reasonText, previousEnds = null) {
    const membershipEnds = []
    // the end date the account had before, which a withdrawn separation gives back (withdrawAccessEnd)
    const earlierEnd = stepKind === "endDate" ? ms(one(ACCOUNT, {userId: operation.userId})?.terminateDate) : null
    const earlierEnds = previousEnds ? JSON.parse(previousEnds) : null
    let outcome
    try {
        // what a step gives (a hire's groups, a withdrawn separation's again) is the lifecycle's rule, checked as every grant is
        // but with no recent sign-in asked for in the middle of it (mr-moqui docs/security/Recent-Auth.md)
        const reason = UserSecurityChecks.recentAuthAnswered(() =>
            identitySteps[stepKind](operation, reasonText, membershipEnds, earlierEnds)
        )
        outcome = {statusId: "UlstDone", reason: reason || null}
    } catch (error) {
        ec.logger.error("Lifecycle " + operation.userLifecycleOperationId + " step " + stepKind + " failed: " + error.message)
        ec.message.clearErrors()
        outcome = {
            statusId: "UlstFailed",
            reasonCode: error.stepCode || "STEP_FAILED",
            reason: String(error.message).slice(0, 1000)
        }
    }
    if (earlierEnd != null && outcome.statusId === "UlstDone") outcome.resourceId = String(earlierEnd)
    // A failed step may already have shortened some periods. Preserve those across retries.
    if (membershipEnds.length) outcome.membershipEndsJson = joinedEnds(earlierEnds, membershipEnds)
    return outcome
}
// A participant's pause, run now as the caller
function runPause(operation, step, reasonText) {
    try {
        if (!carriesContract(step.actionService, "pause")) throw new Error(step.actionService + " is not a lifecycle pause")
        const out = participantCall(step.actionService, "pause", {userId: operation.userId, reason: reasonText})
        return {statusId: "UlstDone", reason: Number(out.pausedCount || 0) + " paused"}
    } catch (error) {
        ec.logger.error("Lifecycle " + operation.userLifecycleOperationId + " pause " + step.providerKey + " failed: " + error.message)
        return {statusId: "UlstFailed", reasonCode: "STEP_FAILED", reason: String(error.message).slice(0, 1000)}
    }
}
function refreshStatus(operationId) {
    const operation = one(OPERATION, {userLifecycleOperationId: operationId})
    const steps = rows(STEP, {userLifecycleOperationId: operationId})
    const statusId = steps.some(step => step.statusId === "UlstFailed" || step.statusId === "UlstWaiting")
        ? "UlopAttention"
        : (ms(operation.effectiveDate) ?? 0) > nowMs() || steps.some(step => step.statusId === "UlstScheduled")
          ? "UlopScheduled"
          : "UlopCompleted"
    if (statusId !== operation.statusId) {
        const value = ec.entity.makeValue(OPERATION)
        value.setFields({userLifecycleOperationId: operationId, statusId}, true, null, null)
        value.update()
    }
    return statusId
}
// A participant's step as the app supplies it (participantSteps): its fields
const participantFields = given => ({
    stepKind: text(given?.action) === "pause" ? "pause" : "transfer",
    providerKey: text(given?.providerKey).slice(0, 255) || "participant",
    ownerApp: text(given?.ownerApp).slice(0, 60) || null,
    title: text(given?.title).slice(0, 255) || null,
    resourceKind: text(given?.resourceKind).slice(0, 60) || null,
    resourceId: text(given?.resourceId).slice(0, 255) || null,
    resourceName: text(given?.resourceName).slice(0, 255) || null,
    actionService: text(given?.actionService).slice(0, 255) || null,
    resourceParameter: text(given?.resourceParameter).slice(0, 60) || null,
    requiredPermission: text(given?.requiredPermission).slice(0, 255) || null
})
// and the outcome of one that names no service of the owned-resource contract or no resource, null for a good one
function participantProblem(operationId, action, fields) {
    const failed = reason => ({statusId: "UlstFailed", reasonCode: "NOT_A_PARTICIPANT", reason})
    if (!["pause", "transfer"].includes(action) || !carriesContract(fields.actionService, action)) {
        ec.logger.error("Lifecycle " + operationId + ": participant " + fields.providerKey + " names no lifecycle " + action)
        return failed("Not a registered lifecycle action")
    }
    const named = fields.resourceId && fields.resourceParameter && !contractNames.includes(fields.resourceParameter)
    return action === "transfer" && !named ? failed("The resource is not named") : null
}
const waitingForOwner = {statusId: "UlstWaiting", attemptCount: 0, reasonCode: null, reason: "Waiting for a new owner"}
// start#Lifecycle: the operation recorded and its steps run, each on its own.
function startLifecycle(p) {
    requirePermission(MANAGE)
    const operationKey = text(p.operationKey) || null
    if (operationKey) {
        const earlier = one(OPERATION, {operationKey})
        if (earlier) {
            if (earlier.userId !== text(p.userId) || earlier.requestedByUserId !== ec.user.userId)
                return refused("KEY_IN_USE", "That operation key belongs to another request")
            return {applied: true, retried: true, operationId: earlier.userLifecycleOperationId, statusId: earlier.statusId}
        }
    }
    const planned = plan(p)
    const {account, kind} = planned
    if (text(p.expectedRevision) && text(p.expectedRevision) !== stamp(account))
        return refused("REVISION_CHANGED", "The account changed since you read it; reload it", {revision: stamp(account)})
    if (!planned.allowed) return refused(planned.reasonCode, planned.reason)
    // a step that ends the account's access at once: a disable now, or a removal now that ends its memberships (sessions)
    if (!planned.future && (kind === "disable" || (kind === "removeOrganization" && planned.endsMemberships))) {
        const reauth = recentAuthRefusal()
        if (reauth) return reauth
    }
    const reasonText = text(p.reason).slice(0, 255) || null
    const operation = ec.entity.makeValue(OPERATION)
    operation.setSequencedIdPrimary()
    operation.setFields(
        {
            userId: account.userId,
            partyId: account.partyId || null,
            kindEnumId: kinds[kind],
            isGlobal: planned.isGlobal ? "Y" : "N",
            organizationPartyId: planned.organizationPartyId,
            effectiveDate: iso(planned.effective),
            reason: text(p.reason) || null,
            sourceReference: text(p.sourceReference) || null,
            statusId: planned.future ? "UlopScheduled" : "UlopCompleted",
            accountRevision: stamp(account),
            requestedByUserId: ec.user.userId,
            requestedDate: ec.user.nowTimestamp,
            operationKey
        },
        true,
        null,
        null
    )
    operation.create()
    const operationId = operation.get("userLifecycleOperationId")
    const record = one(OPERATION, {userLifecycleOperationId: operationId})
    // the account's own steps, in order: access revoked before the account changes (its own transaction, so it stays revoked
    // whatever follows), then the account, its relationships and memberships
    const order =
        kind === "disable"
            ? planned.future
                ? ["endDate"]
                : ["revokeAccess", "disableAccount"]
            : kind === "removeOrganization"
              ? ["endRelationships"].concat(
                    planned.endsMemberships ? (planned.future ? ["endMemberships"] : ["revokeSessions", "endMemberships"]) : []
                )
              : ["enableAccount"]
    let seq = 0
    for (const stepKind of order) {
        const outcome = runIdentityStep(record, stepKind, reasonText)
        makeStep(
            operationId,
            ++seq,
            Object.assign({stepKind, title: stepTitles[stepKind]}, outcome, {
                completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
            })
        )
    }
    // the participants' steps the app supplies: a disable, or a removal that leaves no organization (the identity leaves the staff)
    const participantSteps = kind === "disable" || planned.endsMemberships ? Array.from(p.participantSteps || []) : []
    // what waits in an earlier operation of the person, as a separation's, waits in this one from now on, never in both
    const waitingBefore = participantSteps.length ? openResourceSteps(record) : new Map()
    for (const given of participantSteps) {
        const action = text(given?.action)
        const fields = participantFields(given)
        let outcome = participantProblem(operationId, action, fields)
        if (!outcome && action === "pause")
            // the person works on until the date, and so do their schedules
            outcome = planned.future
                ? {statusId: "UlstScheduled", attemptCount: 0, reason: "On " + timeText(planned.effective)}
                : runPause(record, fields, reasonText)
        else if (!outcome) {
            outcome = waitingForOwner
            const before = waitingBefore.get(resourceKey(fields))
            if (before)
                recordWrite(() => {
                    keepOnStep(before, {
                        ...takenOver,
                        reason: "Waits in operation " + operationId + " (" + kindNames[kinds[kind]] + ")"
                    })
                    refreshStatus(before.userLifecycleOperationId)
                })
        }
        makeStep(
            operationId,
            ++seq,
            Object.assign(fields, outcome, {completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null})
        )
    }
    const statusId = recordWrite(() => refreshStatus(operationId))
    ec.logger.warn(
        "Lifecycle " +
            operationId +
            " " +
            kind +
            " of " +
            account.username +
            " by " +
            ec.user.username +
            " (" +
            statusId +
            ")" +
            (reasonText ? ": " + reasonText : "")
    )
    return {applied: true, reasonCode: null, reason: null, operationId, statusId, retried: false}
}

// ===== reads =====
// An operation the caller may read: the organization it was requested for is in the caller's scope (an operation of no
// organization, an identity of none, is ADMIN's); refused alike when missing or out of scope.
function scopedOperation(operationId, userScope = identityLib.scope()) {
    const row = text(operationId) ? one(OPERATION, {userLifecycleOperationId: text(operationId)}) : null
    const visible = row && (row.organizationPartyId ? userScope.organizationIds.includes(row.organizationPartyId) : userScope.all)
    if (!visible) denied("RECORD_UNAVAILABLE", "Lifecycle operation " + text(operationId) + " is not available")
    return row
}
// requiredPermission: who may not read the owner's records reads the kind of the thing, not its name
function stepView(step, canManage) {
    const retryable = canManage && (step.statusId === "UlstFailed" || step.statusId === "UlstWaiting")
    const named = !step.requiredPermission || access.has(step.requiredPermission)
    return {
        stepSeqId: step.stepSeqId,
        stepKind: step.stepKind,
        providerKey: step.providerKey,
        ownerApp: step.ownerApp || "",
        title: step.title || stepTitles[step.stepKind] || step.stepKind,
        resourceKind: step.resourceKind || "",
        resourceName: named ? step.resourceName || "" : "",
        nameWithheld: !named && !!step.resourceName,
        statusId: step.statusId,
        statusText:
            step.statusId === "UlstWaiting" && step.reasonCode === "OPERATOR_REQUIRED"
                ? "Waiting for an identity operator"
                : stepNames[step.statusId] || step.statusId,
        attemptCount: Number(step.attemptCount || 0),
        reasonCode: step.reasonCode || null,
        // an owner's refusal may name what it is about
        reason: named || step.statusId !== "UlstFailed" ? step.reason || "" : "",
        toUserName: userName(step.toUserId),
        completedDate: ms(step.completedDate),
        lastAttemptDate: ms(step.lastAttemptDate),
        participant: step.providerKey !== "identity",
        canTransfer: retryable && named && step.stepKind === "transfer",
        canRetry: retryable && step.stepKind !== "transfer"
    }
}
function operationView(row, steps) {
    const done = steps.filter(step => step.statusId === "UlstDone" || step.statusId === "UlstSkipped").length
    const failed = steps.filter(step => step.statusId === "UlstFailed").length
    const waiting = steps.filter(step => step.statusId === "UlstWaiting").length
    const operatorWaits = steps.filter(step => step.statusId === "UlstWaiting" && step.reasonCode === "OPERATOR_REQUIRED").length
    return {
        operationId: row.userLifecycleOperationId,
        userId: row.userId,
        userName: userName(row.userId) || partyName(row.partyId),
        kind: kindOf(row.kindEnumId),
        kindText: kindNames[row.kindEnumId] || row.kindEnumId,
        isGlobal: row.isGlobal === "Y",
        scopeText: row.isGlobal === "Y" ? "Global" : partyName(row.organizationPartyId),
        organizationPartyId: row.organizationPartyId || null,
        organizationName: partyName(row.organizationPartyId),
        effectiveDate: ms(row.effectiveDate),
        reason: row.reason || "",
        sourceReference: row.sourceReference || "",
        sourceText: row.sourceReference ? "People " + row.sourceReference : "Admin",
        requestedByName: userName(row.requestedByUserId),
        requestedDate: ms(row.requestedDate),
        statusId: row.statusId,
        statusText: statusNames[row.statusId] || row.statusId,
        stepCount: steps.length,
        doneCount: done,
        failedCount: failed,
        waitingCount: waiting,
        progressText: done + " of " + steps.length + " done",
        nextText: failed
            ? failed + " failed: retry"
            : [
                  operatorWaits ? operatorWaits + " waiting for an identity operator" : "",
                  waiting > operatorWaits ? waiting - operatorWaits + " waiting for a new owner" : ""
              ]
                  .filter(Boolean)
                  .join(", "),
        accountRevision: row.accountRevision || "",
        revision: stamp(row)
    }
}
// get#Lifecycle: one operation and its steps, as the caller may read them.
function getLifecycle(p) {
    requirePermission(VIEW)
    const row = scopedOperation(p.operationId)
    const steps = rows(STEP, {userLifecycleOperationId: row.userLifecycleOperationId}).sort(
        (a, b) => stepNumber(a) - stepNumber(b)
    )
    const canManage = access.has(MANAGE)
    return {operation: operationView(row, steps), stepList: steps.map(step => stepView(step, canManage)), canManage}
}
// find#LifecycleOperations: the operations of the organizations the caller administers (with authorization as the caller has
// it, so an app's organization filters on UserLifecycleOperation apply too), newest first, narrowed and paged.
function findLifecycleOperations(p) {
    requirePermission(VIEW)
    const userScope = identityLib.scope()
    let organizationIds = userScope.organizationIds
    if (text(p.organizationPartyId)) {
        if (!organizationIds.includes(text(p.organizationPartyId)))
            denied("RECORD_UNAVAILABLE", "Organization " + text(p.organizationPartyId) + " is not available")
        organizationIds = [text(p.organizationPartyId)]
    }
    const factory = ec.entity.conditionFactory
    const byOrganization = factory.makeCondition("organizationPartyId", "in", organizationIds.length ? organizationIds : ["_NA_"])
    let found = ec.entity
        .find(OPERATION)
        .condition(
            userScope.all && !text(p.organizationPartyId)
                ? factory.makeCondition([byOrganization, factory.makeCondition("organizationPartyId", "equals", null)], "or")
                : byOrganization
        )
    if (text(p.userId)) found = found.condition("userId", text(p.userId))
    if (text(p.kind)) found = found.condition("kindEnumId", kindFilters[text(p.kind)] || "_NA_")
    if (text(p.statusId)) found = found.condition("statusId", text(p.statusId))
    if (p.fromDate != null && p.fromDate !== "") found = found.condition("requestedDate", ">=", iso(ms(p.fromDate)))
    if (p.thruDate != null && p.thruDate !== "") found = found.condition("requestedDate", "<", iso(ms(p.thruDate)))
    const all = Array.from(found.orderBy("-requestedDate").limit(1000).list())
    const limit = Math.max(1, Math.min(200, Number(p.pageSize || 50)))
    const offset = Math.max(0, Number(p.pageIndex || 0)) * limit
    const operationList = all
        .slice(offset, offset + limit)
        .map(row => operationView(row, rows(STEP, {userLifecycleOperationId: row.userLifecycleOperationId})))
    return {operationList, operationListCount: all.length, pageIndex: offset / limit, pageSize: limit}
}

// ===== retry#LifecycleStep =====
// The administration path of an account step run again (a disable, memberships ended): a refusal, or null.
function pathRefusal(operation, stepKind) {
    const at = ms(operation.effectiveDate) ?? nowMs()
    const proposed =
        stepKind === "disableAccount" || stepKind === "endDate"
            ? {accounts: {[operation.userId]: {disabled: "Y", disabledDateTime: null}}}
            : stepKind === "endMemberships"
              ? {
                    memberships: currentMemberships(operation.userId, nowMs()).map(row => ({
                        userGroupMemberId: row.userGroupMemberId,
                        userGroupId: row.userGroupId,
                        userId: row.userId,
                        fromDate: ms(row.fromDate),
                        thruDate: Math.max(at, ms(row.fromDate) ?? at)
                    }))
                }
              : null
    if (!proposed) return null
    const path = frameworkIdentity().administrationPath(proposed)
    return path.allowed ? null : refused(path.reasonCode, path.reason)
}
// A failed step run again, or a transfer step with its new owner (toUserId: an account in the caller's scope, other than the
// operation's; the owner's service checks it may own the resource). A global operation's account steps are account-wide again.
function retryLifecycleStep(p) {
    requirePermission(MANAGE)
    const userScope = identityLib.scope()
    const operation = scopedOperation(p.operationId, userScope)
    const step = one(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId, stepSeqId: text(p.stepSeqId)})
    if (!step) denied("RECORD_UNAVAILABLE", "The step is not available")
    if (text(p.expectedRevision) && text(p.expectedRevision) !== stamp(step))
        return refused("REVISION_CHANGED", "The step changed since you read it; reload it", {revision: stamp(step)})
    if (!["UlstFailed", "UlstWaiting"].includes(step.statusId))
        return refused("STEP_DONE", "The step is " + (stepNames[step.statusId] || step.statusId).toLowerCase())
    const reasonText = text(p.reason).slice(0, 255) || null
    let outcome
    let toUserId = null
    if (step.providerKey === "identity") {
        // the account's own step: for a global operation the identity in scope again and the account-wide rules; for a removal
        // (whose identity may have left every organization in scope) the operation's organization in scope, and the privileged
        // rule again where it signs out or ends memberships; either way the administration path again
        if (operation.userId === ec.user.userId)
            return refused("SELF", "Your own account's access is changed by another administrator")
        if (!identitySteps[step.stepKind]) return refused("NOT_RETRYABLE", "This step cannot be run again")
        if (operation.isGlobal === "Y") {
            const found = identityLib.identity(operation.userId, userScope)
            const wide = identityLib.accountWideRefusal(found) || identityLib.heldBeyondRefusal(found)
            if (wide) return wide
        } else if (["revokeSessions", "endMemberships"].concat(closingKinds).includes(step.stepKind)) {
            const held = frameworkIdentity().heldBeyond(operation.userId)
            if (held) return refused("IDENTITY_PRIVILEGED", held + ": ending its access is refused")
        }
        const path = pathRefusal(operation, step.stepKind)
        if (path) return path
        if (step.stepKind === "revokeAccess" || step.stepKind === "revokeSessions") {
            const reauth = recentAuthRefusal()
            if (reauth) return reauth
        }
        // a separation, or a term's end, ends neither the account nor its memberships for a person who works for an internal
        // organization again
        const ends = (isSeparation(operation) || isTermEnd(operation)) && closingKinds.concat("endMemberships").includes(step.stepKind)
        const stays = ends ? staysOpen(operation) : null
        outcome = stays
            ? {statusId: "UlstSkipped", reasonCode: "WORKS_AGAIN", reason: stays}
            : runIdentityStep(operation, step.stepKind, reasonText, step.membershipEndsJson)
    } else if (step.stepKind === "pause") {
        outcome = runPause(operation, step, reasonText)
    } else if (step.stepKind === "lookup") {
        // looked up again by the system, which writes the step
        ec.artifactExecution.runAsSystem(() =>
            ownCall("mantle.party.IdentityServices.read#LeaverResources", {operationId: operation.userLifecycleOperationId})
        )
        const read = one(STEP, {userLifecycleOperationId: step.userLifecycleOperationId, stepSeqId: step.stepSeqId})
        const done = read.statusId !== "UlstFailed"
        return {
            applied: done,
            reasonCode: done ? null : read.reasonCode,
            reason: done ? null : read.reason,
            stepStatusId: read.statusId,
            statusId: one(OPERATION, {userLifecycleOperationId: operation.userLifecycleOperationId}).statusId
        }
    } else {
        toUserId = text(p.toUserId)
        if (!toUserId) throw new Error("Choose the new owner")
        if (toUserId === operation.userId) return refused("SAME_OWNER", "Choose someone other than the account offboarded")
        if (toUserId === ec.user.userId)
            return refused(
                "SELF_OWNER",
                "Choose a colleague: a leaver's resources are not handed to the administrator moving them"
            )
        if (!identityLib.inScope(toUserId).length)
            denied("RECORD_UNAVAILABLE", "User " + toUserId + " is not available as a new owner")
        if (!carriesContract(step.actionService, "transfer") || contractNames.includes(step.resourceParameter))
            outcome = {statusId: "UlstFailed", reasonCode: "NOT_A_PARTICIPANT", reason: "Not a registered lifecycle action"}
        else
            try {
                const out = participantCall(step.actionService, "transfer", {
                    [step.resourceParameter]: step.resourceId,
                    fromUserId: operation.userId,
                    toUserId,
                    reason: reasonText
                })
                outcome = out.transferred
                    ? {
                          statusId: "UlstDone",
                          reasonCode: null,
                          reason: ["Now " + userName(toUserId) + "'s", text(out.note)].filter(Boolean).join(". ").slice(0, 1000)
                      }
                    : {statusId: "UlstFailed", reasonCode: "NOT_TRANSFERRED", reason: "The owner did not move it"}
            } catch (error) {
                ec.logger.error(
                    "Lifecycle " + operation.userLifecycleOperationId + " transfer of " + step.resourceId + " failed: " + error.message
                )
                outcome = {statusId: "UlstFailed", reasonCode: "STEP_FAILED", reason: String(error.message).slice(0, 1000)}
            }
    }
    const value = ec.entity.makeValue(STEP)
    value.setFields(
        Object.assign({reasonCode: null}, outcome, {
            userLifecycleOperationId: step.userLifecycleOperationId,
            stepSeqId: step.stepSeqId,
            attemptCount: Number(step.attemptCount || 0) + 1,
            lastAttemptDate: ec.user.nowTimestamp,
            lastAttemptByUserId: ec.user.userId,
            toUserId: outcome.statusId === "UlstDone" && toUserId ? toUserId : step.toUserId || null,
            completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
        }),
        true,
        null,
        null
    )
    // scopedOperation has admitted the caller, also to an operation of no organization
    const statusId = recordWrite(() => {
        value.update()
        return refreshStatus(operation.userLifecycleOperationId)
    })
    // the schedules of a leaver pause once their access is ended, which this step may have done
    if (fromPeople(operation) && endsAccess.includes(step.stepKind) && outcome.statusId === "UlstDone")
        runPausesOf(operation.userLifecycleOperationId, new Set())
    // a hire's groups its operator may not give wait for one who may, told once
    if (outcome.reasonCode === "IDENTITY_GLOBAL" && step.reasonCode !== "IDENTITY_GLOBAL")
        notifyOperators(operation.userLifecycleOperationId, "provision")
    return {
        applied: outcome.statusId === "UlstDone",
        reasonCode: outcome.statusId === "UlstDone" ? null : outcome.reasonCode || "STEP_FAILED",
        reason: outcome.statusId === "UlstDone" ? null : outcome.reason,
        stepStatusId: outcome.statusId,
        statusId
    }
}

// ===== People's provisioning and access end (request#Provisioning, request#AccessEnd; impl-people P7, design-admin §4.1) =====
// A hire HR asked an account for, and a separation, each a committed People fact (an applied EmploymentChange), reach Admin's
// lifecycle as an operation of the employer, keyed by the change (people-provision- or people-access-end- and its id, unless the
// caller names the key): a retry answers the first operation and never makes a second identity or invitation. The steps run now
// when the caller is an identity operator of the organization (ADMIN_IDENTITY_MANAGE, the organization in their scope); else they
// wait for one (OPERATOR_REQUIRED), who runs them from LifecycleDetail as themselves, so Admin's delegation rules decide what is
// given and no step runs with authority the requester lacks. A provisioning's steps: the organization membership (the employment
// is it, F49: no second relationship), the account (an existing one, or an invitation of the person's work address), the grant
// proposal (the app's registered bundles: given at the invitation's acceptance, or to an existing account) and the person told
// (the invitation's mail). An access end's: the employer's other relationships of the person ended, and, when the person then
// works for no internal organization, the account signed out and its memberships ended (at the separation's date), and, when the
// separation says so (EmploymentChange closeAccount, offered ticked), the account closed: every session, key, app password, SSH
// key and phone revoked and the account disabled. For a later date the account's end date is set at once, which stops every
// sign-in on it, and the rest is done on the date by People's daily job (closeDueAccounts); a person who still works for another
// organization keeps the account and its access, and for a later date the job asks on it whether they still do, so of two
// employers' separations the last to take effect ends the access, whichever was recorded first. A failure is the step's, never
// the People fact's.
const CHANGE = "mantle.humanres.employment.EmploymentChange"
// the operation's own records written with authorization off, once the request is checked: its requester need not be in the
// organization's identity scope (a manager whose approval applied the separation); the steps themselves run as the caller
function recordWrite(write) {
    const already = ec.artifactExecution.disableAuthz()
    try {
        return write()
    } finally {
        if (!already) ec.artifactExecution.enableAuthz()
    }
}
const CHECKLIST_STEP = "mantle.humanres.checklist.ChecklistStep"
const INVITATION = "mantle.party.UserInvitation"
const peopleSource = changeId => "EmploymentChange:" + changeId
const isSeparation = operation =>
    operation.kindEnumId === "UlkOrgRemoval" && text(operation.sourceReference).startsWith(peopleSource(""))
// the end of a fixed term, with no separation (scheduleTermEnds): its operation is of the employment
const termSource = partyRelationshipId => "Employment:" + partyRelationshipId
const isTermEnd = operation =>
    operation.kindEnumId === "UlkOrgRemoval" && text(operation.sourceReference).startsWith(termSource(""))
// an operation People asked for as an employment ends
const fromPeople = operation => isSeparation(operation) || isTermEnd(operation)
// The change the request is for and whether the caller may make it: an applied change of the kind, asked for by the caller, or
// the caller an HR editor of its employer (People's scope), an identity operator of the organization or the one whose decision
// applied it. Refused alike when missing (RECORD_UNAVAILABLE).
function peopleChange(p, kinds) {
    const id = text(p.employmentChangeId)
    const change = id ? one(CHANGE, {employmentChangeId: id}) : null
    if (!change || change.statusId !== "EchApplied" || !kinds.includes(change.changeKindEnumId))
        denied("RECORD_UNAVAILABLE", "Employment change " + id + " is not available")
    if (!ec.user.userId) denied("SIGN_IN", "Sign in to request access")
    const org = change.organizationPartyId
    const allowed =
        change.requestedByUserId === ec.user.userId ||
        (canOperate(org) && access.has(MANAGE)) ||
        hrEditorOf(org) ||
        decidedBy(change.employmentChangeId)
    if (!allowed) denied("RECORD_UNAVAILABLE", "Employment change " + id + " is not available")
    return change
}
// The person of a change as the employment has them now: a merge moves the employment, and the change keeps whom it was made for
function personOf({partyRelationshipId, partyId}) {
    const employment = partyRelationshipId ? one(RELATIONSHIP, {partyRelationshipId}) : null
    return employment?.fromPartyId || partyId
}
function hrEditorOf(organizationPartyId) {
    if (!ec.user.hasPermission("PEOPLE_HR_EDIT") || !ec.user.hasPermission("PEOPLE_HR_VIEW")) return false
    const people = ec.resource.script("component://mr-mantle/service/mantle/humanres/People.js")
    return people.scopeOf().organizationPartyIds.includes(organizationPartyId)
}
function decidedBy(employmentChangeId) {
    if (!ec.user.userId) return false
    return ec.resource
        .script("component://mr-mantle/service/mantle/humanres/Approvals.js")
        .decisionsOf("PakEmploymentChange", employmentChangeId)
        .some(row => row.decidedByUserId === ec.user.userId)
}
// whether the caller runs the steps now: an identity operator of the organization (never of their own account)
function canOperate(organizationPartyId) {
    return !!ec.user.userId && access.has(MANAGE) && identityLib.scope().organizationIds.includes(organizationPartyId)
}
// whether the account is closed at the date (or now, when it has passed): disabled for good, or its end date come
function closedAt(account, at) {
    const disabled = account.disabled === "Y" && !account.disabledDateTime
    return disabled || (ms(account.terminateDate) ?? Infinity) <= Math.max(at ?? 0, nowMs())
}
const closedText = account =>
    "The account " + (account.username || account.userId) + " is closed: restore it, then run this step"
// The person's email addresses on record now: of a purpose, else of any.
function emailsOf(partyId, contactMechPurposeId = null) {
    const mechIds = rows("mantle.party.contact.PartyContactMech", {partyId, ...(contactMechPurposeId && {contactMechPurposeId})})
        .filter(row => openAt(row))
        .map(row => row.contactMechId)
    if (!mechIds.length) return []
    return Array.from(find("mantle.party.contact.ContactMech").condition("contactMechId", "in", mechIds).list())
        .map(row => text(row.infoString).toLowerCase())
        .filter(address => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address))
}
// The person's work address (EmailWork, else EmailPrimary), for an invitation.
const workAddress = partyId => emailsOf(partyId, "EmailWork")[0] || emailsOf(partyId, "EmailPrimary")[0] || null
// The address a hire's invitation goes to: the one HR gave or confirmed with the hire (accessEmailAddress), which is on the person's
// record still; for a hire with none, the work address added since. {address}, or {problem} with what to do.
function invitationAddress(change, partyId) {
    const confirmed = text(change?.accessEmailAddress).toLowerCase()
    if (confirmed && !emailsOf(partyId).includes(confirmed))
        return {
            problem:
                "The address confirmed with the hire, " + confirmed + ", is no longer the person's: invite them from Invitations, at their own address"
        }
    const address = confirmed || workAddress(partyId)
    return address ? {address} : {problem: "No work email: add one to the person, then retry"}
}
const changeOf = operation => {
    const employmentChangeId = text(operation.sourceReference).replace(peopleSource(""), "")
    return employmentChangeId ? one(CHANGE, {employmentChangeId}) : null
}
// the grant proposal the operation carries (its grants step's resource)
function proposalOf(operation) {
    const step = rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId, stepKind: "grants"})[0]
    return text(step?.resourceId).split(",").map(text).filter(Boolean)
}
const INVITATION_KEY = "people-invite-"
const invitationKey = operation => INVITATION_KEY + operation.userLifecycleOperationId
// The hire an invitation was sent for (inviteFor): its operation, the person and their addresses now; null for any other invitation
function hireOf(invitation) {
    const key = text(invitation.operationKey)
    const operation = key.startsWith(INVITATION_KEY)
        ? one(OPERATION, {userLifecycleOperationId: key.slice(INVITATION_KEY.length)})
        : null
    if (operation?.kindEnumId !== "UlkProvision") return null
    const partyId = invitation.partyId || operation.partyId
    return {operation, partyId, addresses: emailsOf(partyId)}
}
// The invitation of a hire was revoked, as the employment ends or for a later hire: said on its step
const endedOutcome = {
    reasonCode: "INVITATION_ENDED",
    reason: "The invitation ended as the employment ends: if the person stays, invite them again from Invitations"
}
const replacedOutcome = {
    reasonCode: "INVITATION_REPLACED",
    reason: "The person was hired again: the invitation of the later hire took its place"
}
function invitationEnded(invitation, replaced = false) {
    const hire = hireOf(invitation)
    if (!hire) return
    const {userLifecycleOperationId} = hire.operation
    for (const step of rows(STEP, {userLifecycleOperationId}).filter(step => ["invite", "notify"].includes(step.stepKind)))
        keepOnStep(step, {statusId: "UlstSkipped", ...(replaced ? replacedOutcome : endedOutcome)})
    refreshStatus(userLifecycleOperationId)
}
const invitationOf = operation => one(INVITATION, {operationKey: invitationKey(operation)})
// The employment is the organization membership (F49): the PrtEmployee relationship from the person to the organization, open
// at the operation's date or now, whichever is later.
function membershipReason(operation) {
    const at = Math.max(ms(operation.effectiveDate) ?? 0, nowMs())
    const open = rows(RELATIONSHIP, {
        relationshipTypeEnumId: "PrtEmployee",
        fromPartyId: operation.partyId,
        toPartyId: operation.organizationPartyId
    }).some(row => (ms(row.thruDate) ?? Infinity) > at)
    return open
        ? {ok: true, text: "The employment is the organization membership"}
        : {ok: false, text: "The person is not employed by " + partyName(operation.organizationPartyId)}
}
// What gives something to a hired person: only while they are employed there, as it may have waited
function requireEmployed(operation) {
    const employed = membershipReason(operation)
    if (!employed.ok) throw new Error(employed.text + " any more: nothing is given. Hire them again to give them access")
}
// The invitation (invite#User as the caller, under a key of the operation, so a retry answers it): the hire's address (invitationAddress),
// the employer and the grant proposal; the invite and notify steps follow its outcome.
function inviteFor(operation) {
    requireEmployed(operation)
    const account = operation.partyId ? one(ACCOUNT, {partyId: operation.partyId}) : null
    if (account && closedAt(account, ms(operation.effectiveDate))) throw new Error(closedText(account))
    if (account) return "Has the account " + (account.username || account.userId)
    const {address, problem} = invitationAddress(changeOf(operation), operation.partyId)
    if (problem) throw new Error(problem)
    // an earlier hire's, whose access is not this one's, in a transaction of its own as the invitation is
    ec.transaction.runRequireNew(null, "Error ending the invitation of an earlier hire", () =>
        ec.resource.script("component://mr-mantle/service/mantle/party/Invitations.js").endOfEarlierHires(operation)
    )
    const out = ownCall("mantle.party.IdentityServices.invite#User", {
        emailAddress: address,
        partyId: operation.partyId,
        organizationPartyId: operation.organizationPartyId,
        relationshipTypeEnumId: "PrtEmployee",
        bundleGroupIdList: proposalOf(operation),
        operationKey: invitationKey(operation)
    })
    if (out.applied === false) throw new Error(out.reason || "The invitation was not sent")
    const invitation = invitationOf(operation)
    const notify = rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId, stepKind: "notify"})[0]
    if (notify && notify.statusId !== "UlstDone" && invitation?.mailSent === "Y")
        recordWrite(() => {
            const value = ec.entity.makeValue(STEP)
            value.setFields(
                {
                    userLifecycleOperationId: notify.userLifecycleOperationId,
                    stepSeqId: notify.stepSeqId,
                    statusId: "UlstDone",
                    reasonCode: null,
                    reason: "Mailed with the invitation",
                    completedDate: ec.user.nowTimestamp
                },
                true,
                null,
                null
            )
            value.update()
        })
    return "Sent to " + address + (out.linkPending ? "; show its link from Invitations" : "")
}
// A step now (an identity operator) or waiting for one; its outcome, never an exception.
function stepOutcome(operation, stepKind, runNow, reasonText) {
    if (!runNow)
        return {
            statusId: "UlstWaiting",
            attemptCount: 0,
            reasonCode: "OPERATOR_REQUIRED",
            reason: "Waiting for an identity operator"
        }
    return runIdentityStep(operation, stepKind, reasonText)
}
function newOperation(fields) {
    const operation = ec.entity.makeValue(OPERATION)
    operation.setSequencedIdPrimary()
    operation.setFields(
        Object.assign(
            {
                isGlobal: "N",
                statusId: "UlopCompleted",
                requestedByUserId: ec.user.userId,
                requestedDate: ec.user.nowTimestamp
            },
            fields
        ),
        true,
        null,
        null
    )
    operation.create()
    return one(OPERATION, {userLifecycleOperationId: operation.get("userLifecycleOperationId")})
}
// The change's answer recorded on it (EmploymentChange accessOperationId, the failure cleared) and its IT checklist tasks linked
// to the operation (People's ChecklistStep, the task showing Admin's outcome).
function recordOnChange(change, operationId) {
    const value = ec.entity.makeValue(CHANGE)
    value.setFields(
        {
            employmentChangeId: change.employmentChangeId,
            accessOperationId: operationId,
            accessRequestFailure: null,
            accessRequestDate: ec.user.nowTimestamp
        },
        true,
        null,
        null
    )
    value.update()
    const roots = rows("mantle.humanres.checklist.EmploymentChecklist", {employmentChangeId: change.employmentChangeId}).map(
        row => row.workEffortId
    )
    if (!roots.length) return
    const tasks = Array.from(find("mantle.work.effort.WorkEffort").condition("rootWorkEffortId", "in", roots).list()).map(
        row => row.workEffortId
    )
    if (!tasks.length) return
    for (const step of Array.from(
        find(CHECKLIST_STEP).condition("workEffortId", "in", tasks).condition("sourceLinkEnumId", "ClsItAccess").list()
    )) {
        const linked = ec.entity.makeValue(CHECKLIST_STEP)
        linked.setFields({workEffortId: step.workEffortId, userLifecycleOperationId: operationId}, true, null, null)
        linked.update()
    }
}
function earlierAnswer(change, operationKey) {
    const earlier = one(OPERATION, {operationKey})
    if (!earlier) return null
    if (earlier.sourceReference !== peopleSource(change.employmentChangeId))
        return refused("KEY_IN_USE", "That operation key belongs to another request")
    recordWrite(() => recordOnChange(change, earlier.userLifecycleOperationId))
    return {applied: true, retried: true, operationId: earlier.userLifecycleOperationId, statusId: earlier.statusId}
}
// ===== the identity operators told (the user's call, Nov 11) =====
// A People request whose steps wait for an identity operator (OPERATOR_REQUIRED), or for one who may act on an account the requester
// may not (waitsForAnother: IDENTITY_PRIVILEGED, or IDENTITY_GLOBAL for a hire's groups), notifies the employer's operators on the IdentityOperatorRequest topic
// (data/10-seed/PartyAndIdentity.xml), so they act from the tray or LifecycleOperations: each user holding ADMIN_IDENTITY_MANAGE
// through a group granted it (not ADMIN's every permission), whose account is usable and whose organizations
// (PartyServices.get#PartyInternalOrgIds, as the MANTLE_USER_ORG filter has them) include the employer, never the requester or the
// person. An access end tells those who may act on the account, members of ADMIN among them for an administrator's (accessEnders),
// and a hire of a person with an account those who may give it groups (granters).
// The title names the person and the employer only, which an operator reads on the operation; no email, reason or terms. The
// operation keeps whom it told (waitsForUserIds, accessEndWaits). A failure is logged and never the request's.
const OPERATOR_TOPIC = "IdentityOperatorRequest"
// the codes of a failed step that another operator can run
const waitsForAnother = ["IDENTITY_PRIVILEGED", "IDENTITY_GLOBAL"]
// the accounts of the groups' members that can sign in
const usable = (account, at) => account.disabled !== "Y" && (ms(account.terminateDate) ?? Infinity) > at
function usableMembers(groupIds, exceptUserIds, at) {
    if (!groupIds.length) return []
    const userIds = Array.from(
        new Set(
            Array.from(find(MEMBER).condition("userGroupId", "in", groupIds).list())
                .filter(row => openAt(row, at))
                .map(row => row.userId)
        )
    ).filter(userId => !exceptUserIds.includes(userId))
    if (!userIds.length) return []
    return Array.from(find(ACCOUNT).condition("userId", "in", userIds).list()).filter(account => usable(account, at))
}
const identityOperators = (organizationPartyId, exceptUserIds) => holdersFor(MANAGE, organizationPartyId, exceptUserIds)
// The users who hold the permission through a group granted it (not ADMIN's every permission) and administer the organization
function holdersFor(userPermissionId, organizationPartyId, exceptUserIds) {
    const at = nowMs()
    const groupIds = Array.from(
        new Set(
            rows("moqui.security.UserGroupPermission", {userPermissionId})
                .filter(row => openAt(row, at) && row.userGroupId !== "ADMIN")
                .map(row => row.userGroupId)
        )
    )
    return usableMembers(groupIds, exceptUserIds, at)
        .filter(account => organizationsOf(account).includes(organizationPartyId))
        .map(account => account.userId)
}
// The organizations an account administers, as the MANTLE_USER_ORG filter has them
function organizationsOf(account) {
    if (!account?.partyId) return []
    const out = ec.service
        .sync()
        .name("mantle.party.PartyServices.get#PartyInternalOrgIds")
        .parameters({partyId: account.partyId})
        .disableAuthz()
        .call()
    return Array.from(out?.userOrgIds || [])
}
// Whom the groups of a person with an account wait for: the employer's operators who may give them (the grants step's rule: of
// every organization the person works for or starts at later, or holding ADMIN_IDENTITY_GLOBAL), else the members of ADMIN.
function granters(operation, exceptUserIds) {
    const operators = identityOperators(operation.organizationPartyId, exceptUserIds)
    const organizations = identityLib.partyOrganizations(operation.partyId, true)
    const global = new Set(access.heldBy(operators, [GLOBAL]))
    const able = operators.filter(userId => {
        if (global.has(userId)) return true
        const mine = organizationsOf(one(ACCOUNT, {userId}))
        return organizations.every(id => mine.includes(id))
    })
    if (able.length) return able
    const administrators = usableMembers(["ADMIN"], exceptUserIds, nowMs()).map(account => account.userId)
    return administrators.length ? administrators : operators
}
// Those of operatorIds who may act on the account, asked as each of them: what retry#LifecycleStep asks of the one who runs it
const mayActOn = (userId, operatorIds) =>
    operatorIds.filter(operatorId =>
        lib.inLogin(
            operatorId,
            () => !ec.user.heldBeyond(userId),
            () => false
        )
    )
// Whom an access end waits for: the employer's operators who may act on the account and, when the user who recorded it or one of
// those operators may not (an administrator's account), or the employer has no operator, the members of ADMIN who may.
function accessEnders(operation, exceptUserIds) {
    const operators = identityOperators(operation.organizationPartyId, exceptUserIds)
    const able = mayActOn(operation.userId, operators)
    const ordinary = able.length === operators.length && !(ec.user.userId && ec.user.heldBeyond(operation.userId))
    if (able.length && ordinary) return able
    const administrators = usableMembers(["ADMIN"], exceptUserIds.concat(able), nowMs()).map(account => account.userId)
    const enders = able.concat(mayActOn(operation.userId, administrators))
    // the last administrator's: nobody may, and the operators are told so that somebody knows
    return enders.length ? enders : operators
}
// For the People record of a separation (Employment.js, an HR editor's read): that its access end is still open and whom it waits
// for, or "" when nothing of the account's waits; of a person with more accounts the first that waits.
function accessEndWaits(operationId) {
    const operation = operationId ? one(OPERATION, {userLifecycleOperationId: operationId}) : null
    if (!operation) return ""
    const {sourceReference, kindEnumId} = operation
    const others = isSeparation(operation)
        ? rows(OPERATION, {sourceReference, kindEnumId}).filter(other => other.userLifecycleOperationId !== operationId)
        : []
    for (const each of [operation, ...others]) {
        const waits = operationWaits(each)
        if (waits) return waits
    }
    return ""
}
function operationWaits(operation) {
    if (operation.statusId !== "UlopAttention") return ""
    // what they own waits apart (resourcesWaiting)
    const open = rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId}).some(
        step => isOpen(step) && step.providerKey === "identity" && step.stepKind !== "endRelationships"
    )
    // a person who works on keeps the account: nothing of it waits
    if (!open || staysOpen(operation)) return ""
    const at = nowMs()
    const names = text(operation.waitsForUserIds)
        .split(",")
        .map(userId => (userId ? one(ACCOUNT, {userId}) : null))
        .filter(account => account && usable(account, at))
        .map(account => userName(account.userId))
    const who = names.length > 3 ? names.slice(0, 3).join(", ") + " or " + (names.length - 3) + " more" : names.join(", ")
    const account = one(ACCOUNT, {userId: operation.userId})
    const state =
        (ms(operation.effectiveDate) ?? 0) > at
            ? "Access does not end on the date yet"
            : account && closedAt(account, null)
              ? "The account is closed, but not all of its access is ended"
              : "Access is still open"
    return state + ": waits for " + (who || "an administrator")
}
// For the same record: the kinds of what the person owns that waits for a new owner, in this operation, another of the employer's or a
// disable of the account, by the name of the kind alone: HR reads no other application's records, so no thing is named or counted. And
// that some of it could not be looked up. "" for none, and for all but the last separation from the employer that stands.
function resourcesWaiting(operationId) {
    const operation = operationId ? one(OPERATION, {userLifecycleOperationId: operationId}) : null
    if (!operation) return ""
    const {organizationPartyId, sourceReference} = operation
    const standing = personOperations(operation)
    const last = standing.find(row => row.organizationPartyId === organizationPartyId && isSeparation(row))
    if (last?.sourceReference !== sourceReference) return ""
    const open = standing
        .filter(row => row.organizationPartyId === organizationPartyId || row.isGlobal === "Y")
        .flatMap(row => rows(STEP, {userLifecycleOperationId: row.userLifecycleOperationId}))
        .filter(isOpen)
    const titles = open.filter(step => step.stepKind === "transfer").map(step => ec.l10n.localize(step.title || "Other"))
    return [
        titles.length ? "What they own waits for a new owner: " + Array.from(new Set(titles)).sort().join(", ") : "",
        open.some(step => step.stepKind === "lookup") ? "Not all of what they own could be looked up" : ""
    ]
        .filter(Boolean)
        .join(" · ")
}
// failedToo: a step that failed for another reason tells them too, as one of the date's does, which no one was there to see.
function notifyOperators(operationId, kind, failedToo = false) {
    const operation = one(OPERATION, {userLifecycleOperationId: operationId})
    const waiting = rows(STEP, {userLifecycleOperationId: operationId}).some(
        step =>
            (step.statusId === "UlstWaiting" && step.reasonCode === "OPERATOR_REQUIRED") ||
            (step.statusId === "UlstFailed" && (failedToo || waitsForAnother.includes(step.reasonCode)))
    )
    if (!operation || !waiting) return 0
    const actionText = kind === "provision" ? "An account to set up" : "Access to end"
    return tellOperators(operation, operation.organizationPartyId, {kind, actionText}, true)
}
// The operators of the organization told of the operation: what for (actionText), the person and the organization. waits: the
// operation waits for those told, so an access end tells those who may act on the account (accessEnders), a hire of a person with
// an account those who may give it groups (granters), and the operation keeps whom; not for a notice about the person's account at another organization.
function tellOperators(operation, organizationPartyId, fields, waits = false) {
    const operationId = operation.userLifecycleOperationId
    try {
        const person = operation.partyId ? one(ACCOUNT, {partyId: operation.partyId}) : null
        const exceptUserIds = [ec.user.userId, operation.userId, person?.userId].filter(Boolean)
        const waitsFor = waits && operation.userId ? {accessEnd: accessEnders, provision: granters}[fields.kind] : null
        let userIds = waitsFor
            ? waitsFor(operation, exceptUserIds)
            : identityOperators(organizationPartyId, exceptUserIds)
        if (!userIds.length) {
            ec.logger.warn(
                "Lifecycle operation " +
                    operationId +
                    ": " +
                    organizationPartyId +
                    " has no identity operator to tell, so the members of ADMIN are"
            )
            userIds = usableMembers(["ADMIN"], exceptUserIds, nowMs()).map(account => account.userId)
        }
        if (!userIds.length) {
            ec.logger.warn("Lifecycle operation " + operationId + ": no identity operator to tell")
            return 0
        }
        if (waits)
            recordWrite(() => {
                const value = ec.entity.makeValue(OPERATION)
                value.setFields({userLifecycleOperationId: operationId, waitsForUserIds: userIds.join(",")}, true, null, null)
                value.update()
            })
        ec.makeNotificationMessage()
            .topic(OPERATOR_TOPIC)
            .message({
                operationId,
                // kept for the operators to read: a personal contact by its ID, whoever writes it
                personName: lib.partyName(operation.partyId, {stored: true}),
                organizationName: partyName(organizationPartyId),
                dateText: operation.effectiveDate ? timeText(ms(operation.effectiveDate)) : "",
                ...fields
            })
            .actorUserId(ec.user.userId)
            .userIds(userIds)
            .send()
        return userIds.length
    } catch (error) {
        ec.logger.error("The identity operators were not told of operation " + operationId + ": " + error.message)
        return 0
    }
}

// request#Provisioning: a hire HR asked an account for.
function requestProvisioning(p) {
    const change = peopleChange(p, ["EckHire"])
    if (change.accessRequested !== "Y") return refused("NOT_REQUESTED", "The hire asked for no account")
    const operationKey = text(p.operationKey).slice(0, 255) || "people-provision-" + change.employmentChangeId
    const earlier = earlierAnswer(change, operationKey)
    if (earlier) return earlier
    const ids = Array.from(
        new Set(
            Array.from(p.bundleGroupIdList || [])
                .map(text)
                .filter(Boolean)
        )
    )
    if (!ids.length) throw new Error("Name the access the account is proposed")
    // each a registered bundle the caller may give, by Admin's delegation rule (its delegable permission held; never ADMIN or a
    // privileged group, which an invitation never gives), so a direct call proposes no more than the app's own entry (P7 review)
    const privileged = new Set(Array.from(UserSecurityChecks.privilegedGroups()))
    for (const groupId of ids) {
        const bundle = one("moqui.security.CapabilityBundle", {userGroupId: groupId})
        if (!bundle || bundle.disabled === "Y") return refused("GRANT_INVALID", groupId + " is not a registered bundle")
        if (
            groupId === "ADMIN" ||
            privileged.has(groupId) ||
            (bundle.delegablePermissionId && !ec.user.hasPermission(bundle.delegablePermissionId))
        )
            return refused("GRANT_NOT_YOURS", (bundle.description || groupId) + " is not yours to give")
    }
    const org = change.organizationPartyId
    const partyId = personOf(change)
    const account = one(ACCOUNT, {partyId})
    const runNow = canOperate(org) && account?.userId !== ec.user.userId
    const reasonText = text(p.reason).slice(0, 255) || "Hired"
    const operation = recordWrite(() =>
        newOperation({
            userId: account?.userId || null,
            partyId,
            kindEnumId: "UlkProvision",
            organizationPartyId: org,
            effectiveDate: change.effectiveDate,
            reason: text(p.reason) || null,
            sourceReference: peopleSource(change.employmentChangeId),
            operationKey
        })
    )
    const operationId = operation.userLifecycleOperationId
    const membership = membershipReason(operation)
    const record = (seq, fields) => recordWrite(() => makeStep(operationId, seq, fields))
    record(1, {
        stepKind: "membership",
        title: stepTitles.membership,
        statusId: membership.ok ? "UlstDone" : "UlstFailed",
        reasonCode: membership.ok ? null : "NOT_EMPLOYED",
        reason: membership.text,
        completedDate: membership.ok ? ec.user.nowTimestamp : null
    })
    // the grant proposal first, so the invitation reads it
    const grantsStep = record(3, {
        stepKind: "grants",
        title: stepTitles.grants,
        resourceKind: "bundles",
        resourceId: ids.join(","),
        resourceName: ids.join(", "),
        statusId: account ? "UlstWaiting" : "UlstSkipped",
        attemptCount: 0,
        reasonCode: account ? "OPERATOR_REQUIRED" : null,
        reason: account ? "Waiting for an identity operator" : "Given when the invitation is accepted"
    })
    record(4, {
        stepKind: "notify",
        title: stepTitles.notify,
        statusId: account ? "UlstSkipped" : "UlstWaiting",
        attemptCount: 0,
        reason: account ? "Has an account" : "Sent with the invitation"
    })
    const noAddress = account ? null : invitationAddress(change, partyId).problem
    let accountOutcome
    // a person hired again whose account closed with a separation: an operator restores it
    if (account && closedAt(account, ms(change.effectiveDate)))
        accountOutcome = {statusId: "UlstWaiting", attemptCount: 0, reasonCode: "OPERATOR_REQUIRED", reason: closedText(account)}
    else if (account) accountOutcome = {statusId: "UlstSkipped", reason: "Has the account " + (account.username || account.userId)}
    else if (noAddress) accountOutcome = {statusId: "UlstFailed", reasonCode: "NO_EMAIL", reason: noAddress}
    else accountOutcome = stepOutcome(operation, "invite", runNow, reasonText)
    record(
        2,
        Object.assign({stepKind: "invite", title: stepTitles.invite, resourceKind: "invitation"}, accountOutcome, {
            completedDate: accountOutcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
        })
    )
    if (account && runNow) {
        const outcome = runIdentityStep(operation, "grants", reasonText)
        recordWrite(() => {
            const value = ec.entity.makeValue(STEP)
            value.setFields(
                Object.assign({userLifecycleOperationId: operationId, stepSeqId: grantsStep.get("stepSeqId"), reasonCode: null}, outcome, {
                    attemptCount: 1,
                    completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
                }),
                true,
                null,
                null
            )
            value.update()
        })
    }
    const statusId = recordWrite(() => refreshStatus(operationId))
    recordWrite(() => recordOnChange(change, operationId))
    notifyOperators(operationId, "provision")
    ec.logger.info("Provisioning " + operationId + " of " + partyName(partyId) + " (" + statusId + ") for a People hire")
    return {applied: true, reasonCode: null, reason: null, operationId, statusId, retried: false}
}
// The internal organizations the person works for at the date other than the one, by any membership relationship.
function otherOrganizations(partyId, organizationPartyId, at) {
    const ids = rows(RELATIONSHIP, {fromPartyId: partyId})
        .filter(
            row =>
                membershipRelationships.includes(row.relationshipTypeEnumId) &&
                row.toPartyId !== organizationPartyId &&
                (ms(row.thruDate) ?? Infinity) > at
        )
        .map(row => row.toPartyId)
    return Array.from(new Set(ids)).filter(id => !!one("mantle.party.PartyRole", {partyId: id, roleTypeId: "OrgInternal"}))
}
// The internal organizations a separated person works for from the separation's date on: another one, or the employer that has
// them back, as an employee or in any relationship that begins on the date or later (a contractor's). A separation ends their
// other relationships with the employer; the end of a term does not, so one that goes on counts too.
function worksFor(operation) {
    const date = ms(operation.effectiveDate) ?? 0
    const at = Math.max(date, nowMs())
    const hiredAgain = relationshipsTo(operation.partyId, operation.organizationPartyId, at).some(
        row => isTermEnd(operation) || row.relationshipTypeEnumId === "PrtEmployee" || beginsFrom(row, date)
    )
    return otherOrganizations(operation.partyId, operation.organizationPartyId, at).concat(
        hiredAgain ? [operation.organizationPartyId] : []
    )
}
// Why the account of a person whose separation or fixed term's end comes stays open, else null.
function staysOpen(operation) {
    const works = worksFor(operation).map(partyName).join(", ")
    return works ? "Works for " + works + ": the account stays open until they are separated there" : null
}
const accessEndKey = change => "people-access-end-" + change.employmentChangeId
// The person's accounts that are open, in a fixed order: a merge may leave more than one, and the end of an employment is of each
const openAccounts = partyId =>
    rows(ACCOUNT, {partyId})
        .filter(account => !closedAt(account, null))
        .sort((a, b) => a.userId.localeCompare(b.userId))
// request#AccessEnd: a separation applied.
function requestAccessEnd(p) {
    const change = peopleChange(p, ["EckSeparation"])
    const partyId = personOf(change)
    const open = openAccounts(partyId)
    const accounts = open.length ? open : rows(ACCOUNT, {partyId}).slice(0, 1)
    if (!accounts.length) return refused("NO_ACCOUNT", "The person has no account: there is no access to end")
    const operationKey = text(p.operationKey).slice(0, 255) || accessEndKey(change)
    const earlier = earlierAnswer(change, operationKey)
    if (earlier) return earlier
    const operates = canOperate(change.organizationPartyId)
    return endEachAccess(change, accounts, operationKey, account => {
        const runNow = operates && account.userId !== ec.user.userId
        // an account the operator may not act on: its steps wait for someone who may, and the operators are told (notifyOperators)
        return {runNow, held: runNow ? frameworkIdentity().heldBeyond(account.userId) : null, reason: text(p.reason)}
    })[0]
}
// An operation for each account: the first has the key, and the change names it; the key of another one names its account too, so
// that a repeat of the request answers the first.
function endEachAccess(change, accounts, operationKey, how) {
    const ended = accounts.map(account => {
        const first = !one(OPERATION, {operationKey})
        const ofAccount = ":" + account.userId
        const key = first ? operationKey : operationKey.slice(0, 255 - ofAccount.length) + ofAccount
        return endAccess(change, account, {...how(account), operationKey: key, first})
    })
    // what they own, of these and of a separation at another employer, for which this one changes what stays with them
    const made = ended.map(out => out.operationId)
    const others = made.length ? standingSeparations(one(OPERATION, {userLifecycleOperationId: made[0]})) : []
    for (const operationId of made) readOnCommit(operationId, true)
    for (const operationId of others.filter(id => !made.includes(id))) readOnCommit(operationId)
    return ended
}
// The access end of a separation recorded, and its steps run now (runNow), left to an identity operator, or, for an account the one
// who ends it may not act on (held, the reason), to one who may.
function endAccess(change, account, {operationKey, first, runNow, held, reason, requestedByUserId = ec.user.userId}) {
    const org = change.organizationPartyId
    const at = ms(change.effectiveDate) ?? nowMs()
    const future = at > nowMs()
    const closes = change.closeAccount === "Y"
    const reasonText = reason.slice(0, 255) || "Separated"
    const operation = recordWrite(() =>
        newOperation({
            userId: account.userId,
            partyId: account.partyId,
            kindEnumId: "UlkOrgRemoval",
            organizationPartyId: org,
            effectiveDate: change.effectiveDate,
            reason: reason || null,
            requestedByUserId,
            sourceReference: peopleSource(change.employmentChangeId),
            accountRevision: stamp(account),
            statusId: at > nowMs() ? "UlopScheduled" : "UlopCompleted",
            operationKey
        })
    )
    const operationId = operation.userLifecycleOperationId
    // the memberships it ends, kept with their step, those the step shortens already so marked
    const named = currentMemberships(account.userId, at).map(periodOf)
    const keptEnds = outcome => ({membershipEndsJson: joinedEnds(named, JSON.parse(outcome.membershipEndsJson || "[]"))})
    let seq = 0
    const record = (stepKind, outcome) =>
        recordWrite(() =>
            makeStep(
                operationId,
                ++seq,
                Object.assign(
                    {stepKind, title: stepTitles[stepKind]},
                    outcome,
                    {completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null},
                    stepKind === "endMemberships" && keptEnds(outcome)
                )
            )
        )
    // the employer's other relationships of the person (the employment itself ended with the separation), not one that has them back
    const others = relationshipsTo(account.partyId, org, at).filter(row => !beginsFrom(row, at))
    record(
        "endRelationships",
        others.length
            ? stepOutcome(operation, "endRelationships", runNow, reasonText)
            : {statusId: "UlstDone", reason: "The employment ended with the separation"}
    )
    const elsewhere = worksFor(operation)
    if (elsewhere.length && !future)
        record("endMemberships", {
            statusId: "UlstSkipped",
            reason: "Works for " + elsewhere.map(partyName).join(", ") + ": the account's access stays"
        })
    else if (elsewhere.length) {
        // they may leave there too by the date: asked on it (closeDueAccounts). Who may end the access decides it now; for anyone
        // else it waits for an identity operator then
        const kindsOnDate = (closes ? ["endDate", "revokeAccess", "disableAccount"] : []).concat("endMemberships")
        const decided =
            runNow &&
            !held &&
            !kindsOnDate.some(stepKind => pathRefusal(operation, stepKind))
        for (const stepKind of kindsOnDate)
            record(stepKind, {
                statusId: "UlstScheduled",
                attemptCount: 0,
                reasonCode: decided ? null : "OPERATOR_REQUIRED",
                reason:
                    "On " +
                    timeText(at) +
                    (decided ? "" : ", by an identity operator who is told then") +
                    ", unless they work for " +
                    elsewhere.map(partyName).join(", ") +
                    " then"
            })
    } else {
        // now: the access revoked first, so it stays revoked whatever follows; for a later date the account's end date
        const kindsInOrder = future
            ? (closes ? ["endDate"] : []).concat("endMemberships")
            : closes
              ? ["revokeAccess", "disableAccount", "endMemberships"]
              : ["revokeSessions", "endMemberships"]
        // ending the sessions now needs the operator's sign-in in the last five minutes (require#RecentAuth in
        // revoke#AccountAccess); without it the account's steps wait for an operator, as for an HR editor without identity
        // rights, and the separation itself is never refused
        const accessNow = runNow && (future || recentSignIn())
        const openText = {
            revokeSessions: "the person stays signed in",
            revokeAccess: "the person stays signed in and their keys work",
            disableAccount: "the account stays open",
            endDate: "the account stays open after the date",
            endMemberships: "the account keeps its memberships"
        }
        for (const stepKind of kindsInOrder) {
            const path = accessNow && !held ? pathRefusal(operation, stepKind) : null
            record(
                stepKind,
                held
                    ? {
                          statusId: "UlstFailed",
                          reasonCode: "IDENTITY_PRIVILEGED",
                          reason: held + ": " + openText[stepKind] + " until someone who may act on the account runs this step again"
                      }
                    : path
                      ? {statusId: "UlstFailed", reasonCode: path.reasonCode, reason: path.reason}
                      : stepOutcome(operation, stepKind, accessNow, reasonText)
            )
        }
        // done on the date (closeDueAccounts)
        if (future && closes)
            for (const stepKind of ["revokeAccess", "disableAccount"])
                record(stepKind, {statusId: "UlstScheduled", attemptCount: 0, reason: "On " + timeText(at)})
    }
    const statusId = recordWrite(() => refreshStatus(operationId))
    if (first) recordWrite(() => recordOnChange(change, operationId))
    notifyOperators(operationId, "accessEnd")
    ec.logger.warn(
        "Access end " + operationId + " of " + userName(account.userId) + " (" + statusId + ") for a People separation"
    )
    return {applied: true, reasonCode: null, reason: null, operationId, statusId, retried: false}
}

// ===== the end of a fixed term =====
// A fixed term is an employment whose end HR set (Employment.termEndDate, the relationship's thruDate still): one that ended in
// any other way, as by an operator's End of the membership or an import, closes nothing here. With no separation it closes the
// person's account on the date as a separation does, unless it is extended or renewed by then. The person signs in until that
// date: no end date is set on the account ahead of it, as a separation's is. People's daily job sets the close some days ahead
// (mantle@term-end-notice-days): an operation of the employer with the closing steps for the date, which closeDueAccounts runs,
// or skips for a person who works on, and tells the employer's HR editors (PeopleTermEnding) and identity operators, once. No
// account is closed without that notice: the steps of a term first seen once it has ended (entered late, or the job did not run)
// wait for an identity operator. A term that ended more than TERM_LOOK_BACK_DAYS ago with no operation is only logged. An
// operation whose term was moved, or ended by a separation, which says itself what becomes of the account, is withdrawn; when the
// account closed with it before the term was extended, the operators are told that the person works again. A person with no
// account, or one closed by then, and one who works for an internal organization from the date on have nothing to close. With
// employments given, only the terms of those.
const DAY = 86400000
// how long after its end a term is still seen here
const TERM_LOOK_BACK_DAYS = 90
const EMPLOYMENT = "mantle.humanres.employment.Employment"
function noticeDays() {
    const days = Number(ec.factory.getConfValue("mantle@term-end-notice-days"))
    if (!Number.isInteger(days) || days < 1) throw new Error("mantle@term-end-notice-days is not a count of days, at least 1")
    return days
}
const separationsOf = partyRelationshipId =>
    rows(CHANGE, {partyRelationshipId, changeKindEnumId: "EckSeparation", statusId: "EchApplied"})
const separated = partyRelationshipId => separationsOf(partyRelationshipId).length > 0
// whether the employment's separation was recorded at the time or later
const separatedSince = (partyRelationshipId, at) => separationsOf(partyRelationshipId).some(row => ms(row.appliedDate) >= at)
// a separation of the employment that still waits for its approval: it decides what becomes of the account
const separationAsked = partyRelationshipId =>
    rows(CHANGE, {partyRelationshipId, changeKindEnumId: "EckSeparation", statusId: "EchRequested"}).length > 0
// When the fixed term ends (milliseconds), null for an employment that has none
function termEndOf(relationship) {
    const at = ms(relationship?.thruDate)
    if (at == null) return null
    const employment = one(EMPLOYMENT, {partyRelationshipId: relationship.partyRelationshipId})
    return ms(employment?.termEndDate) === at ? at : null
}
// What keeps an account from being closed by the daily job, which acts for nobody in particular: a privileged group, a sealed
// permission or an administrators' group, as heldBeyond answers for a user who has none of them. Null for an ordinary account.
const heldFromAll = userId => ec.artifactExecution.runAsSystem(() => frameworkIdentity().heldBeyond(userId))
function scheduleTermEnds(partyRelationshipIds = []) {
    const only = new Set(partyRelationshipIds)
    const failedList = []
    const result = {scheduled: 0, failedList}
    const each = (partyRelationshipId, action) => {
        if (only.size && !only.has(partyRelationshipId)) return
        ec.message.pushErrors()
        try {
            ec.transaction.runRequireNew(null, "Error setting the end of employment " + partyRelationshipId, () => recordWrite(action))
            if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
        } catch (error) {
            ec.logger.error("The end of employment " + partyRelationshipId + " was not set: " + error.message)
            failedList.push({partyRelationshipId, message: String(error.message)})
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
    const now = nowMs()
    const lookBack = now - TERM_LOOK_BACK_DAYS * DAY
    const set = Array.from(
        find(OPERATION)
            .condition({kindEnumId: "UlkOrgRemoval"})
            .condition("statusId", "in", ["UlopScheduled", "UlopAttention", "UlopCompleted"])
            .condition("sourceReference", "like", termSource("%"))
            .condition("effectiveDate", ">", iso(lookBack))
            .list()
    )
    for (const operation of set) {
        const partyRelationshipId = separatedEmployment(operation)
        const moved = termEndOf(one(RELATIONSHIP, {partyRelationshipId})) !== ms(operation.effectiveDate)
        if (termDone(operation) ? moved && closedByTerm(operation) : moved || separated(partyRelationshipId))
            each(partyRelationshipId, () =>
                withdrawTermEnd(operation, moved ? "The term's end moved" : "A separation ends the employment")
            )
    }
    let days
    try {
        days = noticeDays()
    } catch (error) {
        ec.logger.error("The fixed terms that end soon were not read: " + error.message)
        failedList.push({message: String(error.message)})
        return result
    }
    // of the older ones those of a year, so that the log names what somebody may still decide
    const ending = Array.from(
        find(RELATIONSHIP)
            .condition("relationshipTypeEnumId", "PrtEmployee")
            .condition("thruDate", ">", iso(now - 365 * DAY))
            .condition("thruDate", "<=", iso(now + days * DAY))
            .list()
    )
    const older = []
    for (const row of ending)
        each(row.partyRelationshipId, () => {
            const closings = termClosings(row)
            if (closings.length && ms(row.thruDate) <= lookBack) older.push(row.partyRelationshipId)
            else
                for (const fields of closings) {
                    scheduleTermEnd(row, fields)
                    result.scheduled++
                }
        })
    if (older.length)
        ec.logger.warn(
            "Fixed terms that ended more than " +
                TERM_LOOK_BACK_DAYS +
                " days ago with the person's account open, for an identity operator to look at: employments " +
                older.join(", ")
        )
    return result
}
// The operations that close the person's accounts with the term, as fields, one for each that is open; none when the employment is
// no fixed term, has them already or has nothing to close. One that this term closed before its end moved, and that is closed still on
// its new end, has one too when things of the person waited then: they are listed again. Not before that day, as an operation made
// ahead for a closed account has nothing to do, and one restored in the meantime would then stay open at the end.
function termClosings(employment) {
    const {partyRelationshipId, fromPartyId: partyId, toPartyId: organizationPartyId} = employment
    const at = termEndOf(employment)
    if (at == null || at <= (ms(employment.fromDate) ?? -Infinity) || separated(partyRelationshipId)) return []
    const operation = {
        partyId,
        kindEnumId: "UlkOrgRemoval",
        organizationPartyId,
        effectiveDate: iso(at),
        reason: "Fixed term ended",
        sourceReference: termSource(partyRelationshipId),
        statusId: at > nowMs() ? "UlopScheduled" : "UlopAttention"
    }
    const set = termOperations(operation).map(row => row.userId)
    const accounts = rows(ACCOUNT, {partyId})
        .filter(account => !set.includes(account.userId))
        .filter(account =>
            closedAt(account, null) ? at <= nowMs() && waitedBefore(operation, account.userId) : !closedAt(account, at)
        )
        .sort((a, b) => a.userId.localeCompare(b.userId))
    if (!accounts.length || staysOpen(operation)) return []
    return accounts.map(account => ({...operation, userId: account.userId, accountRevision: stamp(account)}))
}
const waitedBefore = ({sourceReference, kindEnumId}, userId) =>
    rows(OPERATION, {sourceReference, kindEnumId, userId, statusId: "UlopWithdrawn"}).some(
        ({userLifecycleOperationId}) =>
            rows(STEP, {userLifecycleOperationId, stepKind: "transfer", reasonCode: "WITHDRAWN"}).length > 0
    )
// The operations of the term that stand, for the same end
const termOperations = ({sourceReference, kindEnumId, effectiveDate}) =>
    rows(OPERATION, {sourceReference, kindEnumId}).filter(
        row => row.statusId !== "UlopWithdrawn" && ms(row.effectiveDate) === ms(effectiveDate)
    )
// HR is told of the employment once, the operators of each account
function scheduleTermEnd(employment, fields) {
    const at = ms(fields.effectiveDate)
    const late = at <= nowMs()
    const told = termOperations(fields).length > 0
    const operation = newOperation(fields)
    const closed = closedAt(one(ACCOUNT, {userId: fields.userId}), null)
    const [statusId, reason] = closed
        ? ["UlstSkipped", "The account is closed already"]
        : late
          ? [
                "UlstWaiting",
                "The term had ended when it was first seen, and nobody was told before: waiting for an identity operator"
            ]
          : ["UlstScheduled", "On " + timeText(at) + ", unless the person is hired on or works for another organization then"]
    // a membership given from the end on is not the term's
    const named = currentMemberships(fields.userId, at)
        .filter(row => ms(row.fromDate) < at)
        .map(periodOf)
    ;["endDate", "revokeAccess", "disableAccount", "endMemberships"].forEach((stepKind, index) =>
        makeStep(operation.userLifecycleOperationId, index + 1, {
            stepKind,
            title: stepTitles[stepKind],
            statusId,
            attemptCount: 0,
            reasonCode: statusId === "UlstWaiting" ? "OPERATOR_REQUIRED" : null,
            reason,
            ...(stepKind === "endMemberships" && {membershipEndsJson: JSON.stringify(named)})
        })
    )
    // nothing to say of an account that is closed: of what the person owns the operators are told when it is looked up
    if (closed) {
        refreshStatus(operation.userLifecycleOperationId)
        return
    }
    const day = lib.dateText(employment.thruDate)
    const noticeText = late
        ? "Fixed term ended " + day + ", and the account is open until an identity operator closes it"
        : heldFromAll(fields.userId)
          ? "Fixed term ends " + day + ", and the account then waits for someone who may close it, unless they are hired on"
          : "Fixed term ends " + day + ", and the account closes unless they are hired on"
    tellOperators(operation, fields.organizationPartyId, {kind: late ? "accessEnd" : "termEnd", actionText: noticeText}, late)
    if (!told) tellHrEditors(operation, employment.partyRelationshipId, noticeText)
    ec.logger.info(
        "Lifecycle operation " + operation.userLifecycleOperationId + " of " + userName(fields.userId) + ": " + noticeText
    )
}
// Whether the account closed with the term and is closed still
function closedByTerm({userLifecycleOperationId, userId}) {
    const account = one(ACCOUNT, {userId})
    return (
        !!account &&
        closedAt(account, null) &&
        rows(STEP, {userLifecycleOperationId, stepKind: "disableAccount", statusId: "UlstDone"}).length > 0
    )
}
// Whether the term's end has nothing left to do for the account. What the person owned may wait for a new owner still.
const termDone = operation =>
    operation.statusId === "UlopCompleted" ||
    ((ms(operation.effectiveDate) ?? 0) <= nowMs() &&
        !rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId, providerKey: "identity"}).some(
            step => isOpen(step) || step.statusId === "UlstScheduled"
        ))
// The steps not done are skipped. The operators where the person works again are told of an account that closed with the term; HR
// and the employer's operators of one that stays open after an employment which ends in another way, by an End in Admin. What waited
// here for a new owner stays with a person who works on, waits in a separation that stands, which is looked at again for it, or is
// listed at the term's new end (termClosings).
function withdrawTermEnd(operation, why) {
    const {userLifecycleOperationId, userId} = operation
    const works = closedByTerm(operation) ? worksFor(operation) : []
    // one that is done stands, unless the employer has the person back
    if (termDone(operation) && !works.includes(operation.organizationPartyId)) return
    for (const step of rows(STEP, {userLifecycleOperationId}).filter(step => step.statusId !== "UlstDone"))
        keepOnStep(step, {statusId: "UlstSkipped", reasonCode: "WITHDRAWN", reason: why})
    const value = ec.entity.makeValue(OPERATION)
    value.setFields({userLifecycleOperationId, statusId: "UlopWithdrawn"}, true, null, null)
    value.update()
    for (const operationId of standingSeparations(operation)) readOnCommit(operationId)
    for (const organizationPartyId of works)
        tellOperators(operation, organizationPartyId, {
            kind: "accountClosed",
            actionText: "An account that is closed, of a person who works again",
            accountUserId: userId
        })
    const partyRelationshipId = separatedEmployment(operation)
    const employment = one(RELATIONSHIP, {partyRelationshipId})
    const account = one(ACCOUNT, {userId})
    if (employment?.thruDate == null || termEndOf(employment) != null || separated(partyRelationshipId)) return
    if (!account || closedAt(account, null) || worksFor({...operation, effectiveDate: employment.thruDate}).length) return
    const noticeText =
        "Employment ends " +
        lib.dateText(employment.thruDate) +
        " without a separation, and the account stays open until an identity operator closes it"
    tellOperators(operation, operation.organizationPartyId, {kind: "termEnd", actionText: noticeText})
    // once for the employment, with the last of the person's open accounts
    const more = termOperations(operation).some(other => !closedAt(one(ACCOUNT, {userId: other.userId}) || {disabled: "Y"}, null))
    if (!more) tellHrEditors(operation, partyRelationshipId, noticeText)
}
// The employer's HR editors told of a fixed term that ends, never the person: those among its staff, else those who administer it
// from another organization, as a parent's. A failure is logged and the operation stays.
function tellHrEditors(operation, partyRelationshipId, noticeText) {
    try {
        const {holdersOf} = ec.resource.script("component://mr-mantle/service/mantle/approval/Approvals.js")
        const at = nowMs()
        const partyIds = holdersOf("PEOPLE_HR_EDIT", operation.organizationPartyId, at).filter(id => id !== operation.partyId)
        const userIds = partyIds.length
            ? Array.from(find(ACCOUNT).condition("partyId", "in", partyIds).list())
                  .filter(account => usable(account, at))
                  .map(account => account.userId)
            : []
        if (!userIds.length) userIds.push(...holdersFor("PEOPLE_HR_EDIT", operation.organizationPartyId, [operation.userId]))
        if (!userIds.length) {
            ec.logger.warn("No HR editor to tell of the end of employment " + partyRelationshipId + ": " + noticeText)
            return
        }
        ec.makeNotificationMessage()
            .topic("PeopleTermEnding")
            .message({
                partyId: operation.partyId,
                partyRelationshipId,
                personName: lib.partyName(operation.partyId, {stored: true}),
                organizationName: partyName(operation.organizationPartyId),
                noticeText
            })
            .userIds(userIds)
            .send()
    } catch (error) {
        ec.logger.error("The HR editors were not told of the end of employment " + partyRelationshipId + ": " + error.message)
    }
}

// ===== the accounts of separations and fixed terms whose date has come =====
// The steps an access end set for its date (revokeAccess and disableAccount, UlstScheduled) run once it has come, by People's
// daily job (PeopleServices.apply#DueAssignments), each operation in its own transaction, a failing one logged and the others
// done. Of a separation, who may decided it when the account's end date was set (the endDate step), and sign-in has stopped by
// that date already. Of a fixed term nobody decided and sign-in goes on until this runs: an account the job may not close
// (heldFromAll) waits for someone who may act on it, and a term with a separation that waits for its approval waits for that. An
// account whose end date no one set yet, and one restored or given an end date of its own since, wait for an identity
// operator. A person who works for an internal organization then keeps the account, and the end date the separation set is
// taken back; the operators where they work are told which groups they lost, and of an account that is closed for another reason,
// which stays as it is. When they worked for another one as the separation was recorded, the end date and the memberships are set
// for the date too, and done here when they no longer do. The operators are told once of a step that waits for them or failed.
// The next day tries a failed step again, as one of them may before, MOST_TRIES times in all, and takes up an operation that broke as a whole, which is
// in the log and in failedList. With employments (partyRelationshipIds) given, only the separations of those.
const retriedKinds = closingKinds.concat("endMemberships")
// how often the daily job tries a step before it waits for an identity operator, who is told once
const MOST_TRIES = 14
// a step of the date that failed for itself or for the administration path, not one that is another operator's to run
const failedOnDate = (operation, step) =>
    step.statusId === "UlstFailed" &&
    ["STEP_FAILED", "ADMINISTRATION_PATH"].includes(step.reasonCode) &&
    retriedKinds.includes(step.stepKind) &&
    (isTermEnd(operation) || (isSeparation(operation) && ms(operation.effectiveDate) > ms(operation.requestedDate)))
function closeDueAccounts(partyRelationshipIds = []) {
    const only = new Set(partyRelationshipIds)
    const scheduled = [
        ...Array.from(find(STEP).condition("statusId", "UlstScheduled").list()).filter(step => step.stepKind !== "pause"),
        ...Array.from(find(STEP).condition("statusId", "UlstFailed").condition("stepKind", "in", retriedKinds).list()).filter(step =>
            failedOnDate(one(OPERATION, {userLifecycleOperationId: step.userLifecycleOperationId}), step)
        ),
        // one with nothing left for the date, whose status is brought up to it
        ...rows(OPERATION, {kindEnumId: "UlkOrgRemoval", statusId: "UlopScheduled"})
    ]
    const failedList = []
    let closed = 0
    for (const operationId of new Set(scheduled.map(row => row.userLifecycleOperationId))) {
        const operation = one(OPERATION, {userLifecycleOperationId: operationId})
        if (!operation || (ms(operation.effectiveDate) ?? 0) > nowMs()) continue
        if (only.size && !only.has(separatedEmployment(operation))) continue
        ec.message.pushErrors()
        try {
            ec.transaction.runRequireNew(null, "Error closing the account of lifecycle operation " + operationId, () => {
                if (recordWrite(() => closeDueAccount(operation))) closed++
            })
            if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
        } catch (error) {
            ec.logger.error("The account of lifecycle operation " + operationId + " was not closed: " + error.message)
            failedList.push({operationId, message: String(error.message)})
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
    readDueResources(only, failedList)
    runDuePauses(only, failedList)
    return {closed, failedList}
}
// The participants' pauses set for a date that has come, each run as the operator who asked for the operation, so that the owner's
// own permission applies; for one who cannot sign in now it waits for an identity operator. One that fails is tried again each day,
// MOST_TRIES times in all, and then waits for them; they are told once when it fails and once when it waits. A person whose account
// is open again, or who works for an internal organization again, keeps their schedules running. A disable whose date has come is
// brought up to it here, with or without a pause. Each operation is done on its own, as in closeDueAccounts. The pauses of a leaver
// (readLeaverResources) run once their access is ended, as an operator who ended it (pausesAs).
const duePause = (operation, step) =>
    step.statusId === "UlstScheduled" ||
    (step.statusId === "UlstFailed" && step.reasonCode === "STEP_FAILED" && ms(operation.effectiveDate) > ms(operation.requestedDate))
function runDuePauses(only, failedList) {
    const due = [
        ...rows(STEP, {stepKind: "pause", statusId: "UlstScheduled"}),
        ...rows(STEP, {stepKind: "pause", statusId: "UlstFailed"}),
        ...rows(OPERATION, {kindEnumId: "UlkDisable", statusId: "UlopScheduled"})
    ]
    for (const operationId of new Set(due.map(row => row.userLifecycleOperationId))) {
        ec.message.pushErrors()
        try {
            ec.transaction.runRequireNew(null, "Error running the pauses of lifecycle operation " + operationId, () =>
                runPausesOf(operationId, only)
            )
            if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
        } catch (error) {
            ec.logger.error("The pauses of lifecycle operation " + operationId + " were not done: " + error.message)
            failedList.push({operationId, message: String(error.message)})
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
}
function runPausesOf(operationId, only) {
    const operation = one(OPERATION, {userLifecycleOperationId: operationId})
    if (!operation || (ms(operation.effectiveDate) ?? 0) > nowMs()) return
    if (only.size && !rows(RELATIONSHIP, {fromPartyId: operation.partyId}).some(row => only.has(row.partyRelationshipId))) return
    const account = one(ACCOUNT, {userId: operation.userId})
    const stays = operation.isGlobal === "Y" ? account && !closedAt(account, null) && "The account is open" : staysOpen(operation)
    // every pause runs before the first of these rows is written: each has a transaction of its own
    const outcomes = rows(STEP, {userLifecycleOperationId: operationId, stepKind: "pause"})
        .filter(step => duePause(operation, step))
        .map(step => ({
            step,
            outcome: stays ? {statusId: "UlstSkipped", reasonCode: null, reason: stays} : duePauseOutcome(operation, step)
        }))
        .filter(({outcome}) => outcome)
    recordWrite(() => {
        for (const {step, outcome} of outcomes)
            keepOnStep(step, {
                reasonCode: null,
                ...outcome,
                attemptCount: Number(step.attemptCount || 0) + (stays ? 0 : 1),
                lastAttemptDate: ec.user.nowTimestamp,
                completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
            })
        refreshStatus(operationId)
        const news = ({step, outcome}) =>
            outcome.statusId !== step.statusId && ["UlstFailed", "UlstWaiting"].includes(outcome.statusId)
        if (outcomes.some(news)) notifyOperators(operationId, "accessEnd", true)
    })
}
// null: not yet
function duePauseOutcome(operation, step) {
    const waiting = reason => ({statusId: "UlstWaiting", reasonCode: "OPERATOR_REQUIRED", reason: reason.slice(0, 1000)})
    const userIds = pausesAs(operation, step)
    if (!userIds) return null
    // of a leaver the owner's log says with it for what the user it names runs it
    const source = fromPeople(operation) ? " (lifecycle operation " + operation.userLifecycleOperationId + ")" : ""
    const reasonText = text(operation.reason).slice(0, 200) + source || null
    let outcome = null
    for (const userId of userIds) {
        outcome = lib.inLogin(
            userId,
            () => runPause(operation, step, reasonText),
            () => null
        )
        if (outcome) break
    }
    if (!outcome)
        outcome = waiting(
            fromPeople(operation)
                ? "No operator who may pause these can sign in now"
                : "The operator who asked cannot sign in now"
        )
    const tries = Number(step.attemptCount || 0) + 1
    return outcome.statusId === "UlstFailed" && tries >= MOST_TRIES
        ? waiting("Failed " + tries + " times, and is not tried again by itself: " + outcome.reason)
        : outcome
}
// As whom a pause of the date runs, in turn: of a disable the operator who asked. Of a leaver one who holds the owner's permission: who
// asked, or ended the access, then those the system asks what the leaver owns (resourceAskers); null while the access is not ended.
function pausesAs(operation, step) {
    if (!fromPeople(operation)) return [operation.requestedByUserId]
    const account = rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId, providerKey: "identity"}).filter(
        row => endsAccess.includes(row.stepKind)
    )
    if (account.some(isOpen)) return null
    const enders = account.filter(row => row.statusId === "UlstDone").map(row => row.lastAttemptByUserId)
    const userIds = [operation.requestedByUserId, ...enders, ...resourceAskers(operation)].filter(Boolean)
    return access.heldBy(Array.from(new Set(userIds)), step.requiredPermission ? [step.requiredPermission] : [])
}
// the employment that ended with the separation an access end is of, or whose fixed term did
function separatedEmployment(operation) {
    if (isTermEnd(operation)) return text(operation.sourceReference).replace(termSource(""), "")
    return changeOf(operation)?.partyRelationshipId
}
function closeDueAccount(operation) {
    const operationId = operation.userLifecycleOperationId
    // the term as it is now, whatever the job saw of it before
    if (isTermEnd(operation)) {
        const employment = one(RELATIONSHIP, {partyRelationshipId: separatedEmployment(operation)})
        if (termEndOf(employment) !== ms(operation.effectiveDate)) {
            withdrawTermEnd(operation, "The term's end moved")
            return false
        }
    }
    const steps = rows(STEP, {userLifecycleOperationId: operationId}).sort((a, b) => a.stepSeqId.localeCompare(b.stepSeqId))
    const due = steps.filter(
        step => (step.statusId === "UlstScheduled" && step.stepKind !== "pause") || failedOnDate(operation, step)
    )
    const endDate = steps.find(step => step.stepKind === "endDate")
    const dated = endDate?.statusId === "UlstDone"
    // recorded while the person worked elsewhere too: the memberships, and the end date of one that closes, are due as well
    const deferred = due.some(step => step.stepKind === "endMemberships")
    const decided = deferred ? !due.some(step => step.reasonCode === "OPERATOR_REQUIRED") : dated
    const settle = (step, outcome, tried) => {
        const value = ec.entity.makeValue(STEP)
        value.setFields(
            Object.assign({userLifecycleOperationId: operationId, stepSeqId: step.stepSeqId, reasonCode: null}, outcome, {
                attemptCount: Number(step.attemptCount || 0) + (tried ? 1 : 0),
                lastAttemptDate: ec.user.nowTimestamp,
                completedDate: outcome.statusId === "UlstDone" ? ec.user.nowTimestamp : null
            }),
            true,
            null,
            null
        )
        value.update()
    }
    const stays = staysOpen(operation)
    if (!stays && isTermEnd(operation) && separationAsked(separatedEmployment(operation))) {
        for (const step of due) keepOnStep(step, {reason: "Waits for the separation that is asked for"})
        return false
    }
    const worksAgain = {statusId: "UlstSkipped", reasonCode: "WORKS_AGAIN", reason: stays}
    if (stays && dated && giveBackEndDate(operation, endDate, stays)) settle(endDate, worksAgain, false)
    const works = worksFor(operation)
    const lost = stays ? groupsLost(operation, steps) : ""
    const tell = (kind, actionText) => {
        for (const organizationPartyId of works)
            tellOperators(operation, organizationPartyId, {kind, actionText, accountUserId: operation.userId})
    }
    if (lost) tell("groupsEnded", "Groups ended with a separation (" + lost + ")")
    const waiting = (reason = "Waiting for an identity operator") => ({
        statusId: "UlstWaiting",
        reasonCode: "OPERATOR_REQUIRED",
        reason
    })
    const account = one(ACCOUNT, {userId: operation.userId})
    const closedNow = !!account && closedAt(account, null)
    const endsAt = ms(account?.terminateDate)
    let answer = null
    if (!account) answer = {statusId: "UlstSkipped", reason: "The account is no longer there"}
    else if (stays && closedNow) {
        const how = account.disabled === "Y" && !account.disabledDateTime ? "disabled" : "by its own end date"
        const names = works.map(partyName).join(", ")
        answer = {...worksAgain, reason: "Works for " + names + ". The account is closed, " + how + ": the operators there are told"}
        if (due.length) tell("accountClosed", "An account that is closed")
    } else if (stays) answer = {...worksAgain, reason: stays + (lost ? ", without the groups that ended: " + lost : "")}
    else if (!decided) answer = waiting()
    else if (dated && !closedNow && endsAt != null && endsAt === nextSeparation(operation, "endDate")?.at)
        answer = {statusId: "UlstSkipped", reason: "Closes " + timeText(endsAt) + " with the next separation"}
    else if (dated && !closedNow)
        answer = waiting("The account was restored, or its end date moved, since: run this step to close it, or leave it open")
    const held = !answer && isTermEnd(operation) ? heldFromAll(operation.userId) : null
    if (held)
        answer = {
            statusId: "UlstFailed",
            reasonCode: "IDENTITY_PRIVILEGED",
            reason: held + ": the account stays open until someone who may act on it runs this step again"
        }
    const runs = {
        revokeAccess: () => {
            const out = frameworkIdentity().endClosedAccess(operation.userId, operation.reason || "Separated", signInKinds)
            if (out.failedKinds.length) throw new Error("Not revoked: " + out.failedKinds.join(", "))
        },
        disableAccount: () => identitySteps.disableAccount(operation, operation.reason || "Separated"),
        endDate: () => identitySteps.endDate(operation, operation.reason || "Separated"),
        // one given since the date stays, however late this runs
        endMemberships: step =>
            identitySteps.endMemberships(operation, operation.reason || "Separated", [], JSON.parse(step.membershipEndsJson || "null"))
    }
    let closed = false
    let changed = false
    for (const step of due) {
        let outcome = answer
        if (!outcome)
            try {
                const path = deferred || step.statusId === "UlstFailed" ? pathRefusal(operation, step.stepKind) : null
                outcome = path
                    ? {statusId: "UlstFailed", reasonCode: path.reasonCode, reason: path.reason}
                    : {statusId: "UlstDone", reason: runs[step.stepKind](step) || null}
                if (!path && step.stepKind === "disableAccount") closed = true
            } catch (error) {
                ec.logger.error("Lifecycle " + operationId + " step " + step.stepKind + " failed: " + error.message)
                ec.message.clearErrors()
                // a membership only an administrator may end: this job has no signed-in user
                outcome =
                    step.stepKind === "endMemberships"
                        ? waiting()
                        : {statusId: "UlstFailed", reasonCode: "STEP_FAILED", reason: String(error.message).slice(0, 1000)}
            }
        const tries = Number(step.attemptCount || 0) + 1
        if (!answer && outcome.statusId === "UlstFailed" && tries >= MOST_TRIES)
            outcome = waiting(("Failed " + tries + " times, and is not tried again by itself: " + outcome.reason).slice(0, 1000))
        changed = changed || outcome.statusId !== step.statusId
        settle(step, outcome, !answer)
    }
    // what still waited for an operator, or failed, waits no more for a person who works on
    if (stays)
        for (const step of steps)
            if (["UlstWaiting", "UlstFailed"].includes(step.statusId) && closingKinds.concat("endMemberships").includes(step.stepKind))
                settle(step, worksAgain, false)
    refreshStatus(operationId)
    if (changed) notifyOperators(operationId, "accessEnd", true)
    return closed
}
// The names of the groups the separation ended for the person and that they are in no more, "" for none.
function groupsLost(operation, steps) {
    const step = steps.find(step => step.stepKind === "endMemberships" && step.statusId === "UlstDone")
    const now = nowMs()
    const ids = JSON.parse(step?.membershipEndsJson || "[]")
        .filter(saved => (saved.thruDate ?? Infinity) > now)
        .map(saved => saved.userGroupId)
    return Array.from(new Set(ids))
        .filter(userGroupId => !rows(MEMBER, {userId: operation.userId, userGroupId}).some(row => openAt(row, now)))
        .map(userGroupId => one("moqui.security.UserGroup", {userGroupId})?.description || userGroupId)
        .sort()
        .join(", ")
}
// the person's employments, at the organization or at all, locked in one order
const lockedEmployments = (partyId, organizationPartyId = null) =>
    Array.from(
        find(RELATIONSHIP, {
            relationshipTypeEnumId: "PrtEmployee",
            fromPartyId: partyId,
            ...(organizationPartyId && {toPartyId: organizationPartyId})
        })
            .orderBy("partyRelationshipId")
            .forUpdate(true)
            .list()
    )
// An account that came to the person after an end of their employment was set, by a separation or a fixed term: one made as an
// invitation was accepted (of the employments there), or either person's of a merge (of all of them). The end holds for each open
// account that has none of it yet, as if it had been there. A separation had no account to act on then (NO_ACCOUNT), so its
// access end is recorded now, by the system as the daily job closes an account: HR decided the date, and an account the system may
// not close waits for an operator. A term is told and set when it ends within the notice days; the job sees a later one. The
// employments are read under a lock, which a separation and its withdrawal take too: one withdrawn meanwhile records nothing.
function endsToCome(partyId, organizationPartyId = null) {
    recordWrite(() => {
        const now = nowMs()
        const ending = lockedEmployments(partyId, organizationPartyId).filter(row => ms(row.thruDate) > now)
        for (const employment of ending) {
            const {partyRelationshipId} = employment
            const change = separationsOf(partyRelationshipId).find(row => ms(row.effectiveDate) === ms(employment.thruDate))
            if (change) {
                const set = rows(OPERATION, {
                    sourceReference: peopleSource(change.employmentChangeId),
                    kindEnumId: "UlkOrgRemoval"
                }).map(row => row.userId)
                const accounts = openAccounts(partyId).filter(account => !set.includes(account.userId))
                endEachAccess(change, accounts, accessEndKey(change), account => ({
                    runNow: true,
                    held: heldFromAll(account.userId),
                    reason: text(change.reason),
                    requestedByUserId: change.requestedByUserId
                }))
            } else if (ms(employment.thruDate) <= now + noticeDays() * DAY) {
                for (const fields of termClosings(employment)) scheduleTermEnd(employment, fields)
            }
        }
    })
}
// ===== what a leaver owns (the owner's decision, 2026-12-26) =====
// What a person who leaves by a separation owns that others rely on waits in its access end for a new owner, thing by thing, as after a
// disable: the same owners and the same lookups. The system looks it up (read#LeaverResources), as the HR editor who records a
// separation reads no other application's records: right after the separation, again on its date for what the person got since, and when
// another separation of the person is recorded or withdrawn, as it changes what stays with them. The end of a fixed term is looked at
// on its date alone, since the person is often hired on. Mantle knows no owner: the app names its service in
// mantle@leaver-resources-service, which asks each owner in the login of an identity operator of the employer who may hand its things
// on (resourceAskers), so that a step names nothing that such an operator does not read. An operation then has:
// - one waiting step for each thing. A thing that waits in another operation of the person's gets none, and a disable started later
//   takes over what waits here (startLifecycle);
// - a pause for each owner of what runs for the person, once the access is ended (runPausesOf);
// - a failed step when an owner could not be asked, run again by an operator or the next day (MOST_TRIES times from the date on).
// A thing leaves the list only when it is handed on, stays with the person for a reason its step gives, or waits in another operation.
// A person who works on for another internal organization, or is to start there, keeps what is not the employer's own (organizationPartyId of
// the lookup), and one whom the employer has back keeps everything: the steps for it are skipped. A thing of a third organization is
// its own operator's to hand on. What was handed on stays so when the separation is withdrawn.
const isOpen = step => ["UlstWaiting", "UlstFailed"].includes(step.statusId)
const stepNumber = step => Number(step.stepSeqId) || 0
const resourceKey = step => step.providerKey + " " + step.resourceId
const endsAccess = closingKinds.concat("endMemberships", "revokeSessions")
const takenOver = {statusId: "UlstSkipped", reasonCode: "TAKEN_OVER"}
// The operations of the person that stand and give nothing: a separation's or term's, a removal and a disable, newest first
function personOperations({userId, partyId}) {
    const userIds = [userId, ...(partyId ? rows(ACCOUNT, {partyId}).map(account => account.userId) : [])].filter(Boolean)
    if (!userIds.length) return []
    return Array.from(
        find(OPERATION)
            .condition("userId", "in", Array.from(new Set(userIds)))
            .condition("kindEnumId", "in", ["UlkOrgRemoval", "UlkDisable"])
            .orderBy("-requestedDate")
            .list()
    ).filter(row => row.statusId !== "UlopWithdrawn")
}
// The things that wait in the person's other operations: the step of each
function openResourceSteps(operation) {
    const found = new Map()
    for (const {userLifecycleOperationId} of personOperations(operation))
        if (userLifecycleOperationId !== operation.userLifecycleOperationId)
            for (const step of rows(STEP, {userLifecycleOperationId, stepKind: "transfer"}).filter(isOpen))
                found.set(resourceKey(step), step)
    return found
}
// how long after its date a separation's things are still looked up
const readsFrom = () => nowMs() - TERM_LOOK_BACK_DAYS * DAY
const standingSeparations = operation =>
    personOperations(operation)
        .filter(row => isSeparation(row) && ms(row.effectiveDate) > readsFrom())
        .map(row => row.userLifecycleOperationId)
// Looked up once the change is committed, as nobody and in a transaction of its own: a failure there undoes no separation
const readOnCommit = (operationId, atRecording = false) =>
    ec.artifactExecution.runAsSystem(() =>
        ec.service
            .special()
            .name("mantle.party.IdentityServices.read#LeaverResources")
            .parameters({operationId, atRecording})
            .runOnCommit()
    )
// In whose login the owners are asked, in turn: the employer's identity operators, first the one who recorded the separation, then the
// members of ADMIN; never the leaver
function resourceAskers(operation) {
    const except = [operation.userId, ...rows(ACCOUNT, {partyId: operation.partyId}).map(account => account.userId)]
    const operators = identityOperators(operation.organizationPartyId, except).sort()
    const administrators = usableMembers(["ADMIN"], except, nowMs())
        .map(account => account.userId)
        .sort()
    const first = operators.filter(userId => userId === operation.requestedByUserId)
    return Array.from(new Set([...first, ...operators, ...administrators]))
}
function askOwners(operation) {
    const service = text(ec.factory.getConfValue("mantle@leaver-resources-service"))
    if (!service) return {participantSteps: [], unanswered: [], answered: new Map()}
    const out =
        ec.service
            .sync()
            .name(service)
            .parameters({userId: operation.userId, askUserIds: resourceAskers(operation)})
            .call() || {}
    if (ec.message.hasError()) throw new Error(ec.message.getErrorsString())
    return {
        participantSteps: Array.from(out.participantSteps || []),
        unanswered: Array.from(out.unansweredList || []),
        answered: new Map(
            Array.from(out.answeredList || []).map(row => [
                row.participantKey,
                new Set(Array.from(row.resourceIdList || []).map(text))
            ])
        )
    }
}
// read#LeaverResources: the operation's steps brought up to what the person owns now
function readLeaverResources(p) {
    if (ec.user.userId || !ec.artifactExecution.authzDisabled())
        denied("SYSTEM_ONLY", "What a leaver owns is looked up by the system")
    const operationId = text(p.operationId)
    const operation = one(OPERATION, {userLifecycleOperationId: operationId})
    const date = ms(operation?.effectiveDate) ?? 0
    const dateCome = date <= nowMs()
    if (!operation || !fromPeople(operation) || operation.statusId === "UlopWithdrawn") return {addedCount: 0}
    if (isTermEnd(operation) && !dateCome) return {addedCount: 0}
    const org = operation.organizationPartyId
    const works = worksFor(operation)
    const worksText = "Works for " + works.map(partyName).join(", ") + ": it stays with them"
    const back = works.includes(org)
    const {participantSteps, unanswered, answered} = back
        ? {participantSteps: [], unanswered: [], answered: new Map()}
        : askOwners(operation)
    const units = ec.resource.script("component://mr-mantle/service/mantle/humanres/UnitEmployers.js")
    const employerOf = partyId => units.employerOf(partyId, Math.max(date, nowMs())) || partyId
    const isInternal = partyId => !!one("mantle.party.PartyRole", {partyId, roleTypeId: "OrgInternal"})
    // why a thing does not wait for a new owner, null for one that does
    function staysText(given) {
        const owner = given.organizationPartyId ? employerOf(given.organizationPartyId) : null
        if (owner === org) return null
        if (works.length) return worksText
        return owner && isInternal(owner) ? "Of another organization, whose own operator hands it on" : null
    }
    const wanted = new Map()
    const kept = new Map()
    const pauses = []
    for (const given of participantSteps) {
        const action = text(given.action)
        const fields = participantFields(given)
        if (participantProblem(operationId, action, fields)) continue
        if (action === "pause") pauses.push(fields)
        else if (staysText(given)) kept.set(resourceKey(fields), staysText(given))
        else wanted.set(resourceKey(fields), fields)
    }

    // the owners have answered: the steps, with the operation held, as another read of it or its withdrawal may be at them
    const held = find(OPERATION, {userLifecycleOperationId: operationId}).forUpdate(true).one()
    if (!held || held.statusId === "UlopWithdrawn") return {addedCount: 0}
    const steps = rows(STEP, {userLifecycleOperationId: operationId})
    let seq = Math.max(0, ...steps.map(stepNumber))
    const elsewhere = openResourceSteps(operation)
    // only an owner that answered says that a thing is theirs no more, not one that is no longer registered or could not be asked
    const notTheirs = step => answered.has(step.providerKey) && !answered.get(step.providerKey).has(step.resourceId)
    const resources = steps.filter(step => step.stepKind === "transfer")
    for (const step of resources.filter(isOpen)) {
        const key = resourceKey(step)
        const other = elsewhere.get(key)
        const now = wanted.get(key)
        const skip = (reasonCode, reason) => keepOnStep(step, {statusId: "UlstSkipped", reasonCode, reason})
        if (back) skip("WORKS_AGAIN", worksText)
        else if (other) skip(takenOver.reasonCode, "Waits in operation " + other.userLifecycleOperationId)
        else if (now) keepOnStep(step, {resourceName: now.resourceName})
        else if (kept.has(key)) skip("STAYS", kept.get(key))
        else if (notTheirs(step)) skip("NOT_THEIRS", "No longer theirs")
    }
    let addedCount = 0
    for (const [key, fields] of wanted) {
        const mine = resources.filter(step => resourceKey(step) === key)
        if (elsewhere.has(key) || mine.some(isOpen)) continue
        // one that stayed with them before waits again in the same step
        const skipped = mine.find(step => step.statusId === "UlstSkipped")
        if (skipped) keepOnStep(skipped, {...fields, ...waitingForOwner})
        else makeStep(operationId, ++seq, {...fields, ...waitingForOwner})
        addedCount++
    }
    // a pause that ran in another operation holds while the account is closed: one opened since may have schedules again
    const closed = one(ACCOUNT, {userId: operation.userId})?.disabled === "Y"
    const pausing = personOperations(operation)
        .flatMap(row => rows(STEP, {userLifecycleOperationId: row.userLifecycleOperationId, stepKind: "pause"}))
        .filter(step =>
            step.statusId === "UlstDone"
                ? closed || step.userLifecycleOperationId === operationId
                : step.statusId !== "UlstSkipped"
        )
        .map(step => step.providerKey)
    // the schedules of a person who works on run on; for a later date it is asked again on it
    if (!works.length || !dateCome)
        for (const fields of pauses.filter(fields => !pausing.includes(fields.providerKey)))
            makeStep(operationId, ++seq, {
                ...fields,
                statusId: "UlstScheduled",
                attemptCount: 0,
                reason: (dateCome ? "Once" : "On " + timeText(date) + ", once") + " the access is ended"
            })
    const lookup = steps.find(step => step.stepKind === "lookup")
    // the tries before the date do not count on it
    const failing = lookup?.statusId === "UlstFailed" && (!dateCome || ms(lookup.lastAttemptDate) >= date)
    const tries = unanswered.length ? (failing ? Number(lookup.attemptCount || 0) : 0) + 1 : 0
    settleLookup(operationId, seq + 1, lookup, unanswered, tries)
    keepOnOperation(operationId, {resourcesReadDate: ec.user.nowTimestamp})
    refreshStatus(operationId)
    if (dateCome) runPausesOf(operationId, new Set())
    const tell = actionText => tellOperators(operation, org, {kind: "handOver", actionText}, !operation.waitsForUserIds)
    // told once with the access that waits, and again of what is found later
    if (addedCount && !(p.atRecording && operation.waitsForUserIds)) tell("Things of a leaver to hand on")
    // and of what could not be looked up when it first fails once the date has come, and when the daily job tries it no more
    if (dateCome && [1, MOST_TRIES].includes(tries)) tell("What a leaver owns could not be looked up")
    return {addedCount}
}
// the step of what could not be looked up, which is there only when something could not
function settleLookup(operationId, seq, step, unanswered, attemptCount) {
    const titles = unanswered.map(row => row.title || row.participantKey)
    if (!titles.length) {
        if (step && step.statusId !== "UlstDone")
            keepOnStep(step, {statusId: "UlstDone", reasonCode: null, reason: "Looked up", completedDate: ec.user.nowTimestamp})
        return
    }
    const fields = {
        statusId: "UlstFailed",
        reasonCode: "NOT_LOOKED_UP",
        reason: ("Could not be looked up: " + titles.join(", ")).slice(0, 1000),
        attemptCount,
        lastAttemptDate: ec.user.nowTimestamp,
        completedDate: null
    }
    if (step) keepOnStep(step, fields)
    else makeStep(operationId, seq, {stepKind: "lookup", providerKey: "resources", title: stepTitles.lookup, ...fields})
}
// whether where the person works changed since the time: a relationship written, or one whose end came
const worksChangedSince = (partyId, at) =>
    rows(RELATIONSHIP, {fromPartyId: partyId}).some(
        row =>
            membershipRelationships.includes(row.relationshipTypeEnumId) &&
            (ms(row.lastUpdatedStamp) > at || (ms(row.thruDate) > at && ms(row.thruDate) <= nowMs()))
    )
// The daily job's part: the separations and terms whose date has come and whose things were not looked at since, or since where the
// person works changed, as by a rehire that comes to nothing: what stayed with them waits then; a separation never looked up; what
// failed to be; and what waits, which the person or the owner's own staff may have handed on, or which stays with a person who works on.
// Each on its own.
function readDueResources(only, failedList) {
    const now = nowMs()
    const due = new Set()
    for (const operation of Array.from(
        find(OPERATION)
            .condition({kindEnumId: "UlkOrgRemoval"})
            .condition("statusId", "in", ["UlopScheduled", "UlopAttention", "UlopCompleted"])
            .condition("effectiveDate", ">", iso(readsFrom()))
            .list()
    ).filter(fromPeople)) {
        const at = ms(operation.effectiveDate)
        const readAt = ms(operation.resourcesReadDate)
        const again = readAt == null || readAt < at || worksChangedSince(operation.partyId, readAt)
        if (at <= now ? again : isSeparation(operation) && readAt == null) due.add(operation.userLifecycleOperationId)
    }
    for (const step of rows(STEP, {stepKind: "lookup", statusId: "UlstFailed"}))
        if (Number(step.attemptCount || 0) < MOST_TRIES) due.add(step.userLifecycleOperationId)
    const waiting = Array.from(
        find(STEP).condition("stepKind", "transfer").condition("statusId", "in", ["UlstWaiting", "UlstFailed"]).list()
    )
    for (const operationId of new Set(waiting.map(step => step.userLifecycleOperationId))) {
        const operation = one(OPERATION, {userLifecycleOperationId: operationId})
        const looksOn = operation && fromPeople(operation) && operation.statusId !== "UlopWithdrawn"
        if (looksOn && (ms(operation.effectiveDate) > readsFrom() || worksFor(operation).length)) due.add(operationId)
    }
    for (const operationId of due) {
        if (only.size && !only.has(separatedEmployment(one(OPERATION, {userLifecycleOperationId: operationId})))) continue
        ec.message.pushErrors()
        try {
            ec.artifactExecution.runAsSystem(() => ownCall("mantle.party.IdentityServices.read#LeaverResources", {operationId}))
        } catch (error) {
            ec.logger.error("What the leaver of lifecycle operation " + operationId + " owns was not looked up: " + error.message)
            failedList.push({operationId, message: String(error.message)})
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
        }
    }
}
// The party of an account whose work the caller hands on though identity() no longer finds it, as the person works for no internal
// organization now; null for anyone else. It takes a removal or disable of an organization the caller administers, not withdrawn:
// - to read what waits, one whose date is no longer past than a separation's things are looked up (readsFrom);
// - to move (moving: {actionService, resourceId}), one with an open step for just that, so the right ends when the step is done.
function leaverPartyId(userId, moving = null) {
    const account = text(userId) ? one(ACCOUNT, {userId: text(userId)}) : null
    if (!account?.partyId || identityLib.partyOrganizations(account.partyId, true).length) return null
    const mine = identityLib.scope().organizationIds
    const opens = ({userLifecycleOperationId, effectiveDate, requestedDate}) =>
        moving
            ? rows(STEP, {userLifecycleOperationId, stepKind: "transfer", ...moving}).some(isOpen)
            : (ms(effectiveDate) ?? ms(requestedDate) ?? 0) > readsFrom()
    const found = personOperations({userId: account.userId}).some(row => mine.includes(row.organizationPartyId) && opens(row))
    return found ? account.partyId : null
}
// The person's next separation that stands, from this one's date on, whose step of the kind is done: its date and the step.
function nextSeparation(operation, stepKind) {
    const at = ms(operation.effectiveDate)
    return rows(OPERATION, {userId: operation.userId, kindEnumId: "UlkOrgRemoval"})
        .filter(other => other.userLifecycleOperationId !== operation.userLifecycleOperationId)
        .filter(other => other.statusId !== "UlopWithdrawn" && ms(other.effectiveDate) >= at)
        .sort((a, b) => ms(a.effectiveDate) - ms(b.effectiveDate))
        .map(other => ({
            at: ms(other.effectiveDate),
            step: rows(STEP, {userLifecycleOperationId: other.userLifecycleOperationId, stepKind, statusId: "UlstDone"})[0]
        }))
        .find(other => other.step)
}
function keepOnOperation(userLifecycleOperationId, fields) {
    const value = ec.entity.makeValue(OPERATION)
    value.setFields({userLifecycleOperationId, ...fields}, true, null, null)
    value.update()
}
function keepOnStep(step, fields) {
    const {userLifecycleOperationId, stepSeqId} = step
    const value = ec.entity.makeValue(STEP)
    value.setFields({userLifecycleOperationId, stepSeqId, ...fields}, true, null, null)
    value.update()
}
// The end date a separation set on the account (its endDate step, done), given back to the one before it; one that something else
// set since is left. When another separation of the person, for that day or a later one, found this one's in place, its date
// comes next, with the end date from before both as the one it gives back.
function giveBackEndDate(operation, step, why) {
    const at = ms(operation.effectiveDate)
    if (ms(one(ACCOUNT, {userId: operation.userId})?.terminateDate) !== at) return false
    let ends = step.resourceId ? Number(step.resourceId) : null
    const next = nextSeparation(operation, "endDate")
    if (next && next.at < (ends ?? Infinity)) {
        keepOnStep(next.step, {resourceId: step.resourceId || null})
        ends = next.at
    }
    ec.context.putAll({terminateDate_changeReason: why})
    const value = ec.entity.makeValue(ACCOUNT)
    value.setFields({userId: operation.userId, terminateDate: iso(ends)}, true, null, null)
    value.update()
    return true
}

// ===== an access end withdrawn (the user's call, Nov 11) =====
// A separation set for a later date withdrawn by HR before its date (PeopleServices.withdraw#EmploymentChange, after its own
// check): its access end does nothing. The operation's steps still waiting or failed are skipped; a step done ahead of the date
// (the employer's other relationships, the account's memberships, each ended at the date) is undone for the rows it ended at that
// date, never a privileged group's (the access end refuses those, so none is there; a later one is left as it is), up to the date
// of another separation that stands, and the account's end date it set is what it was before; the operation is Withdrawn. One in effect already (its date come) is left: People
// refuses withdrawing a separation in effect. Its records are written with authorization off: the caller is People's checked HR
// editor, who holds no identity permission.
function withdrawAccessEnd(employmentChangeId, reasonText) {
    const found = rows(OPERATION, {sourceReference: peopleSource(employmentChangeId), kindEnumId: "UlkOrgRemoval"})
    const now = nowMs()
    let withdrawn = 0
    // the person's other separations, looked at again: what stays with them is another matter now
    const others = found.length ? standingSeparations(found[0]) : []
    for (const operation of found) {
        const at = ms(operation.effectiveDate) ?? now
        if (operation.statusId === "UlopWithdrawn" || at <= now) continue
        const why = "The separation was withdrawn" + (text(reasonText) ? ": " + text(reasonText).slice(0, 200) : "")
        const endedAtDate = row => {
            const thru = ms(row.thruDate)
            return thru != null && thru === Math.max(at, ms(row.fromDate) ?? at)
        }
        recordWrite(() => {
            for (const step of rows(STEP, {userLifecycleOperationId: operation.userLifecycleOperationId})) {
                let undone = ""
                if (step.stepKind === "endMemberships" && step.membershipEndsJson && operation.userId) {
                    const privileged = new Set(Array.from(UserSecurityChecks.privilegedGroups()))
                    // another separation that stands ends them on its date, and gives the original end back when withdrawn
                    const next = nextSeparation(operation, "endMemberships")
                    const passedOn = []
                    let count = 0
                    for (const saved of JSON.parse(step.membershipEndsJson).filter(saved => saved.shortened)) {
                        // The pair's lock before the row, in the order every grant write takes them.
                        ec.entity.lockGrantPeriods(MEMBER, saved.userGroupId, operation.userId)
                        const row = find(MEMBER, {userGroupMemberId: saved.userGroupMemberId}).forUpdate(true).one()
                        if (
                            !row ||
                            row.userId !== operation.userId ||
                            row.userGroupId !== saved.userGroupId ||
                            row.userGroupId === "ADMIN" ||
                            privileged.has(row.userGroupId) ||
                            ms(row.fromDate) !== saved.fromDate ||
                            !endedAtDate(row)
                        ) continue
                        // The original end, or the start of a membership added since that follows this one, whichever
                        // is first: periods of one group never overlap. An empty period (cancelled) follows nothing.
                        const ended = ms(row.thruDate)
                        const following = rows(MEMBER, {userGroupId: row.userGroupId, userId: row.userId})
                            .filter(other => other.userGroupMemberId !== row.userGroupMemberId)
                            .filter(other => ms(other.fromDate) !== ms(other.thruDate) && ms(other.fromDate) >= ended)
                            .map(other => ms(other.fromDate))
                        const until = Math.min(saved.thruDate ?? Infinity, ...following)
                        const restored = Math.min(until, next?.at ?? Infinity)
                        if (restored < until) passedOn.push(saved)
                        const value = ec.entity.makeValue(MEMBER)
                        value.setFields(
                            {
                                userGroupMemberId: row.userGroupMemberId,
                                thruDate: Number.isFinite(restored) ? iso(restored) : null
                            },
                            true,
                            null,
                            null
                        )
                        // the lifecycle gives back what it ended: nobody is asked for a recent sign-in, as at its steps
                        UserSecurityChecks.recentAuthAnswered(() => value.update())
                        if (restored > ended || restored === until) count++
                    }
                    if (passedOn.length)
                        keepOnStep(next.step, {
                            membershipEndsJson: joinedEnds(JSON.parse(next.step.membershipEndsJson || "[]"), passedOn)
                        })
                    if (count) undone = "; " + count + " membership(s) continue"
                } else if (step.statusId === "UlstDone" && step.stepKind === "endRelationships" && operation.partyId) {
                    const change = one("mantle.humanres.employment.EmploymentChange", {employmentChangeId})
                    let count = 0
                    for (const row of rows(RELATIONSHIP, {
                        fromPartyId: operation.partyId,
                        toPartyId: operation.organizationPartyId
                    }).filter(
                        row =>
                            membershipRelationships.includes(row.relationshipTypeEnumId) &&
                            row.partyRelationshipId !== change?.partyRelationshipId &&
                            endedAtDate(row)
                    )) {
                        ec.context.putAll({thruDate_changeReason: why})
                        const value = ec.entity.makeValue(RELATIONSHIP)
                        value.setFields({partyRelationshipId: row.partyRelationshipId, thruDate: null}, true, null, null)
                        value.update()
                        count++
                    }
                    undone = "; " + count + " relationship(s) continue"
                } else if (step.statusId === "UlstDone" && step.stepKind === "endDate" && operation.userId) {
                    if (giveBackEndDate(operation, step, why)) undone = "; the account stays open"
                } else if (step.statusId === "UlstDone" || step.statusId === "UlstSkipped") continue
                const value = ec.entity.makeValue(STEP)
                value.setFields(
                    {
                        userLifecycleOperationId: step.userLifecycleOperationId,
                        stepSeqId: step.stepSeqId,
                        statusId: "UlstSkipped",
                        reasonCode: "WITHDRAWN",
                        reason: (why + undone).slice(0, 1000),
                        completedDate: null
                    },
                    true,
                    null,
                    null
                )
                value.update()
            }
            const value = ec.entity.makeValue(OPERATION)
            value.setFields({userLifecycleOperationId: operation.userLifecycleOperationId, statusId: "UlopWithdrawn"}, true, null, null)
            value.update()
        })
        withdrawn++
    }
    if (withdrawn)
        for (const operationId of others.filter(id => !found.some(row => row.userLifecycleOperationId === id)))
            readOnCommit(operationId)
    return {withdrawn}
}

const operations = {
    previewLifecycle,
    startLifecycle,
    getLifecycle,
    findLifecycleOperations,
    retryLifecycleStep,
    requestProvisioning,
    requestAccessEnd,
    readLeaverResources
}
;({
    // for People's find#EmploymentChanges, after its own check (Employment.js)
    accessEndWaits,
    resourcesWaiting,
    // for an owner whose lookup and transfer ask identity() (the app's assignments)
    leaverPartyId,
    // for the invitations of the people hired (Invitations.js), endsToCome for merge#Parties as well
    hireOf,
    separatedSince,
    invitationEnded,
    lockedEmployments,
    endsToCome,
    // for People's hire, which confirms the one its invitation goes to (Employment.js)
    workAddress,
    execute: (op, parameters) => {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown lifecycle operation " + op)
        return operations[op](parameters)
    },
    // for People's withdraw#EmploymentChange, after its own check, and its daily job (Employment.js)
    withdrawAccessEnd,
    closeDueAccounts,
    scheduleTermEnds
})
