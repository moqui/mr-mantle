// The people, employers, operator and HR officer of the specs of the account that goes with an employment (UserProvisioning,
// EmploymentEndAccess), with what a separation, a fixed term and the daily job do to it. Each spec names its own ids (prefix),
// addresses and user names (tag) and organizations (title).
;({prefix, tag, title}) => {
    const S = "mantle.party.IdentityServices."
    const P = "mantle.humanres.PeopleServices."
    const since = "2001-01-01T00:00:00Z"
    const day = 86400000
    const state = {}

    // confirmed: the user has just said who they are (reauthenticate#User), as ending another account's sessions and keys needs
    function as(username, service, parameters = {}, confirmed = false) {
        ec.user.internalLoginUser(username)
        if (confirmed)
            ec.service
                .sync()
                .name("org.moqui.sso.RecentAuthServices.reauthenticate#User")
                .parameters({password: "Lantern-quartz-41!"})
                .disableAuthz()
                .call()
        ec.artifactExecution.enableAuthz()
        ec.message.pushErrors()
        try {
            const out = ec.service.sync().name(service).parameters(parameters).requireNewTransaction(true).call() || {}
            return Object.assign({}, out, {error: ec.message.hasError() ? ec.message.getErrorsString() : ""})
        } catch (error) {
            return {error: String(error.message || error)}
        } finally {
            ec.message.clearErrors()
            ec.message.popErrors()
            ec.artifactExecution.disableAuthz()
            login("john.doe")
        }
    }
    const code = out => out.reasonCode || (out.error ? /[A-Z][A-Z0-9_]{3,}(?=:)/.exec(out.error)?.[0] || out.error : "")
    const rows = (entity, conditions) => Array.from(ec.entity.find(entity).condition(conditions).disableAuthz().list())
    const one = (entity, conditions) => ec.entity.find(entity).condition(conditions).disableAuthz().one()
    const steps = operationId =>
        rows("mantle.party.UserLifecycleOperationStep", {userLifecycleOperationId: operationId})
            .sort((a, b) => Number(a.stepSeqId) - Number(b.stepSeqId))
            .map(
                step =>
                    step.stepKind +
                    ":" +
                    step.statusId.replace("Ulst", "") +
                    (step.reasonCode === "OPERATOR_REQUIRED" ? "(operator)" : "")
            )
            .join(",")
    function organization(key, name) {
        const partyId = prefix + "_" + key
        call("create#mantle.party.Party", {partyId, partyTypeEnumId: "PtyOrganization", ownerPartyId: partyId})
        call("create#mantle.party.Organization", {partyId, organizationName: name})
        call("create#mantle.party.PartyRole", {partyId, roleTypeId: "OrgInternal"})
        return partyId
    }
    function group(userGroupId, permissions) {
        call("create#moqui.security.UserGroup", {userGroupId, description: "Spec " + userGroupId})
        for (const permission of permissions)
            call("create#moqui.security.UserGroupPermission", {userGroupId, userPermissionId: permission, fromDate: since})
    }
    // a person (with an account, when username is given) related to the organizations
    function person(key, organizations, username = null, relationshipTypeEnumId = "PrtEmployee") {
        const partyId = call("mantle.party.PartyServices.create#Person", {firstName: key, lastName: "Provision"}).partyId
        call("mantle.party.ContactServices.create#EmailAddress", {
            emailAddress: key.toLowerCase() + "." + tag + "@example.com",
            partyId,
            contactMechPurposeId: "EmailWork"
        })
        for (const toPartyId of organizations)
            if (relationshipTypeEnumId === "PrtEmployee")
                call("mantle.humanres.EmploymentServices.create#Employment", {fromPartyId: partyId, toPartyId, fromDate: since})
            else
                call("create#mantle.party.PartyRelationship", {
                    relationshipTypeEnumId,
                    fromPartyId: partyId,
                    toPartyId,
                    toRoleTypeId: "OrgInternal",
                    fromDate: since
                })
        const userId = username
            ? call("mantle.party.PartyServices.create#PartyUserAccount", {
                  partyId,
                  emailAddress: username + "@example.com",
                  username,
                  newPassword: "Lantern-quartz-41!",
                  newPasswordVerify: "Lantern-quartz-41!"
              }).userId
            : null
        return {partyId, userId, username}
    }
    const member = (userGroupId, userId) => call("create#moqui.security.UserGroupMember", {userGroupId, userId, fromDate: since})
    // an applied People change of the person at the organization, asked for by the user (the People fact the requests are made from)
    function change(partyId, organizationPartyId, kind, requestedByUserId, extra = {}) {
        const relationship = rows("mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtEmployee",
            fromPartyId: partyId,
            toPartyId: organizationPartyId
        })[0]
        return call(
            "create#mantle.humanres.employment.EmploymentChange",
            Object.assign(
                {
                    partyRelationshipId: relationship?.partyRelationshipId || null,
                    partyId,
                    organizationPartyId,
                    changeKindEnumId: kind,
                    statusId: "EchApplied",
                    effectiveDate: ec.user.nowTimestamp,
                    requestedByUserId,
                    requestedDate: ec.user.nowTimestamp,
                    appliedDate: ec.user.nowTimestamp
                },
                extra
            )
        ).employmentChangeId
    }

    // a person of A (and others) who left it at the date, with an account, a membership, an app password and an SSH key
    function leaver(key, effectiveDate, closeAccount, others = []) {
        const who = person(key, [state.orgA, ...others], tag + "." + key.toLowerCase())
        member(prefix + "_STAFF", who.userId)
        call("create#moqui.security.UserAppPassword", {
            appPasswordId: prefix + "_APP_" + key,
            userId: who.userId,
            name: "Phone mail",
            passwordHash: tag + "-" + key,
            createdDate: ec.user.nowTimestamp
        })
        call("create#moqui.security.UserSshKey", {
            sshKeyId: prefix + "_SSH_" + key,
            userId: who.userId,
            fingerprint: "SHA256:" + tag + key,
            publicKey: "ssh-ed25519 AAAA " + tag,
            fromDate: ec.user.nowTimestamp
        })
        who.employmentId = employmentAt(who, state.orgA)
        who.changeId = leaves(who, state.orgA, effectiveDate, closeAccount)
        return who
    }
    const employmentAt = (who, organizationPartyId) =>
        rows("mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtEmployee",
            fromPartyId: who.partyId,
            toPartyId: organizationPartyId
        })[0].partyRelationshipId
    // the person's separation from the organization at the date
    function leaves(who, organizationPartyId, effectiveDate, closeAccount) {
        call("update#mantle.party.PartyRelationship", {
            partyRelationshipId: employmentAt(who, organizationPartyId),
            thruDate: effectiveDate
        })
        return change(who.partyId, organizationPartyId, "EckSeparation", state.hr.userId, {effectiveDate, closeAccount})
    }
    const endAccess = (employmentChangeId, username = state.operator.username) =>
        as(username, S + "request#AccessEnd", {employmentChangeId})
    const hireAt = (who, organizationPartyId, fromDate) =>
        call("mantle.humanres.EmploymentServices.create#Employment", {
            fromPartyId: who.partyId,
            toPartyId: organizationPartyId,
            fromDate
        })
    // when sign-in on the account stops, null for never
    function endOf(who) {
        const value = one("moqui.security.UserAccount", {userId: who.userId}).terminateDate
        return value == null ? null : ec.user.timestampMillis(value)
    }
    // what is left of the account: open or closed, its keys and its open memberships
    function accountOf(who, key) {
        const account = one("moqui.security.UserAccount", {userId: who.userId})
        return [
            account.disabled === "Y" ? "disabled" : "enabled",
            one("moqui.security.UserAppPassword", {appPasswordId: prefix + "_APP_" + key}).revokedDate == null ? "app" : "",
            one("moqui.security.UserSshKey", {sshKeyId: prefix + "_SSH_" + key}).thruDate == null ? "ssh" : "",
            rows("moqui.security.UserGroupMember", {userId: who.userId}).filter(row => row.thruDate == null).length
        ].join(" ")
    }
    // the daily job for the people's separations, an hour into the day when a date is given
    function runDueJob(people, date = null) {
        if (date != null) ec.user.setEffectiveTime(date + 3600000)
        try {
            const partyRelationshipIds = people.flatMap(who =>
                rows("mantle.party.PartyRelationship", {relationshipTypeEnumId: "PrtEmployee", fromPartyId: who.partyId}).map(
                    row => row.partyRelationshipId
                )
            )
            return ec.service.sync().name(P + "apply#DueAssignments").parameters({partyRelationshipIds}).disableAuthz().call()
        } finally {
            ec.user.setEffectiveTime(null)
        }
    }
    const openAccount = (who, key) => accountOf(who, key).split(" ").slice(0, 3).join(" ")

    // a person of A with an account and keys whose employment is a fixed term to the date
    function fixedTerm(key, date) {
        const who = leaver(key, date, "Y")
        call("delete#mantle.humanres.employment.EmploymentChange", {employmentChangeId: who.changeId})
        setTerm(who, date)
        return who
    }
    // HR gives the employment's end
    const setTerm = (who, thruDate) =>
        call("mantle.humanres.EmploymentServices.update#Employment", {partyRelationshipId: who.employmentId, thruDate})
    const operationsOf = who =>
        rows("mantle.party.UserLifecycleOperation", {userId: who.userId}).map(row =>
            [row.statusId.replace("Ulop", ""), steps(row.userLifecycleOperationId)].join(" ")
        )
    const operationOf = who => rows("mantle.party.UserLifecycleOperation", {userId: who.userId})[0]?.userLifecycleOperationId
    const termSteps = state => ["endDate", "revokeAccess", "disableAccount", "endMemberships"].map(kind => kind + ":" + state).join()

    // the notices of an operation to an identity operator: what each is for
    const toldOf = (operationId, userId = state.operator.userId) =>
        rows("moqui.security.user.NotificationMessageUser", {userId})
            .map(row => one("moqui.security.user.NotificationMessage", {notificationMessageId: row.notificationMessageId}))
            .filter(message => message?.topic === "IdentityOperatorRequest")
            // the order they were sent in
            .sort((a, b) => Number(a.notificationMessageId) - Number(b.notificationMessageId))
            .map(message => JSON.parse(message.messageJson))
            .filter(message => message.operationId === operationId)
            .map(message => message.actionText + " " + message.organizationName)
    // the app's lookup of what a leaver owns: none, or a spec's own (test/service/mantle/leavertest)
    function setup(leaverResourcesService = "") {
        setConf("mantle@leaver-resources-service", leaverResourcesService)
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        state.orgA = organization("A", title + " A")
        state.orgB = organization("B", title + " B")
        group(prefix + "_OPERATORS", ["ADMIN_IDENTITY_VIEW", "ADMIN_IDENTITY_MANAGE"])
        group(prefix + "_HR", ["PEOPLE_HR_VIEW", "PEOPLE_HR_EDIT"])
        group(prefix + "_STAFF", [])
        call("create#moqui.security.CapabilityBundle", {
            userGroupId: prefix + "_STAFF",
            appName: "Spec",
            description: "Spec staff"
        })
        // a bundle only an identity operator may give (its delegable permission)
        group(prefix + "_KEYS", [])
        call("create#moqui.security.CapabilityBundle", {
            userGroupId: prefix + "_KEYS",
            appName: "Spec",
            description: "Spec keys",
            delegablePermissionId: "ADMIN_IDENTITY_MANAGE"
        })
        state.operator = person("Operator", [state.orgA, state.orgB], tag + ".operator", "PrtAgent")
        member(prefix + "_OPERATORS", state.operator.userId)
        state.hr = person("Hr", [state.orgA], tag + ".hr", "PrtAgent")
        member(prefix + "_HR", state.hr.userId)
        state.reader = person("Reader", [state.orgA], tag + ".reader", "PrtAgent")
    }
    return {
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
        fixedTerm,
        setTerm,
        operationsOf,
        operationOf,
        termSteps,
        toldOf
    }
}
