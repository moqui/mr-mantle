// Support channels (design-customer-service §3 ChannelSessions, §9 ChannelRouting, CaseDetail's Reply publicly in forum;
// impl-customer-service P6, CS-CHANNELS, F10, F11, F12, F61, F62, F79, F84; entity/request/SupportEntities.xml). How mail, a queue's
// public form, the forum and chat reach a service queue, each on the case rule of SupportCases.js (a request from a customer
// the organization serves, or its contact, in one of its queues is a case; F62, F79), with the queue's ServiceRoute saying
// what arrives (type, priority, the unknown-sender and automatic-mail policies, the acknowledgement and its text).
// - Mail: the Comms rule ErActCreateRequest's value names the queue (create#RequestFromEmail calls mailIntake). A message
//   joins the request its verified message references name (In-Reply-To, References, the thread, from an address that
//   message was from or to, or from the request's customer side or staff), else the case its
//   subject's token names ([Request 123]) when the sender is that case's customer or contact; never a guessed id for another
//   sender. An automatic message (Auto-Submitted other than no, Precedence bulk, junk, list or auto_reply, X-Autoreply) is
//   ignored or attached to its case only, per route, never a case and never acknowledged. A new message from a customer's
//   address is a case, timed by its received date (the profile's intake time, the clocks' start: F84); from staff, from a
//   party that is no customer, or from an unknown address it is held for review (a plain request in the queue, no Customer
//   party), or ignored when the route's (else the policy's) unknown-sender rule says so. All of this only for a sender the
//   trusted mail gateway authenticated, in one plain From mailbox (senderTrust, SEC-BAP-84); other mail is held for review
//   (or ignored as above). A new case is acknowledged once,
//   through send#IntakeConfirmation with the route's text block, and the acknowledgement is never a response (P4).
// - The public form: the queue's intake token is an ExternalAccessCapability on its RequestCategory (the RequestCategory
//   kind of ExternalAccess.js, scope CaseIntake, no outside party: F61); create#IntakeRequest takes it, with its limits per
//   queue. The form page is the Support app's (P15); Projects' /r/<token> stays a project's.
// - The forum: a route from a PASS site and category to a queue, type and template; create#CaseFromTopic files a Submitted
//   case there on channel ScForum (F12).
// - Calls: log#CaseCall records a call on a case (a Phone event; an internal one or one that reached no one is no response).
// - Held requests: review#HeldRequest makes a held request a case (its sender a customer) or dismisses it.
// Every operation checks its own permission and organization; the intake paths run for the mail rules, the form and the
// forum with no user permission, as their Mantle services always have. Refusals carry reason codes (EntityLib.denied).
// hemp: mr-mantle:process/OpenCase
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const cases = ec.resource.script("component://mr-mantle/service/mantle/request/SupportCases.js")
const queueAccess = ec.resource.script("component://mr-mantle/service/mantle/request/QueueAccess.js")
const {find, one, rows, call, uncheckedCall, denied, access, ms} = lib

const ROUTE = "mantle.request.support.ServiceRoute",
    ROUTE_STATE = "mantle.request.support.ServiceRouteState",
    REQUEST = "mantle.request.Request",
    PARTY = "mantle.request.RequestParty",
    CATEGORY = "mantle.request.RequestCategory",
    PROFILE = "mantle.request.support.CaseProfile",
    CASE = "mantle.request.support.CaseRequest",
    MESSAGE = "moqui.basic.email.EmailMessage",
    REQUEST_MAIL = "mantle.request.RequestEmailMessage",
    COMM = "mantle.party.communication.CommunicationEvent",
    R = "mantle.request.RequestServices."
const routeChannels = ["SrcEmail", "SrcWebForm", "SrcForum", "SrcChat"]
const autoPolicies = ["SagAttach", "SagIgnore"]
const unknownPolicies = ["SusReview", "SusIgnore"]
const callOutcomes = ["CcoReached", "CcoFollowUp", "CcoNoAnswer", "CcoVoicemail"]
const intakeScope = "CaseIntake"
const formHourlyLimit = 30
const addressHourlyLimit = 5

const {blank, textOrNull: text, yes: truthy, enumText} = ec.resource.script(
    "component://framework/service/org/moqui/ScriptLib.js"
)
const now = () => ec.user.nowTimestamp
const L = words => ec.l10n.localize(words)
const listOf = value =>
    value == null
        ? []
        : (typeof value === "string" ? value.split(",") : Array.from(value))
              .map(String)
              .map(s => s.trim())
              .filter(Boolean)
const plain = html =>
    StringUtilities.stripTags(
        StringUtilities.stripStyleScript(String(html || ""), " ")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/p>/gi, "\n\n"),
        " "
    )
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .trim()
const escape = words =>
    String(words == null ? "" : words)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")

// ===== routes =====
// The routes in effect of a queue and channel, or of an organization (every queue), the latest first.
const currentRoutes = (conditions, date) => cases.currentRows(ROUTE, conditions, date)
// The route a message, form, chat or topic arrives by: for mail the queue's row for the account, else its row for any account.
function routeFor(channelEnumId, requestCategoryId, emailAccountId) {
    if (!requestCategoryId) return null
    const found = currentRoutes({channelEnumId, requestCategoryId})
    if (channelEnumId === "SrcEmail")
        return (
            found.find(row => emailAccountId && row.emailAccountId === emailAccountId) ||
            found.find(row => !row.emailAccountId) ||
            null
        )
    return found[0] || null
}
// The forum route of a PASS site's category: the one naming the category, else the site's route for any category.
function forumRoute(siteId, forumContactListId) {
    if (!siteId) return null
    const found = currentRoutes({channelEnumId: "SrcForum", siteId}).filter(row => cases.queueOf(row.requestCategoryId))
    return (
        found.find(row => forumContactListId && row.forumContactListId === forumContactListId) ||
        found.find(row => !row.forumContactListId) ||
        null
    )
}
// The queue a mail rule's value names: a service queue (a RequestCategory with an owner and a current ServiceQueue row). The
// ids of queues and projects are numbered each from the same first one, so a value can be both: it is the project's, whose
// mail is Projects' intake (impl-projects F6), only when the rule may file into that project. mail is the message and the
// rule: emailMessageId, emailAccountId, ruleOwnerUserId.
function queueOfValue(value, mail) {
    const id = text(value)
    if (!id || !cases.queueOf(id)) return null
    const project = one("mantle.work.effort.WorkEffort", {workEffortId: id})
    if (project?.workEffortTypeEnumId !== "WetProject") return id
    return call(R + "find#EmailIntakeProject", {...mail, value: id}).project ? null : id
}
// An internal organization and those above it (PrtOrgRollup), the nearest first.
const organizationsAbove = organizationPartyId =>
    ec.resource.script("component://mr-mantle/service/mantle/ledger/LedgerConfigRank.js").organizationLevels(organizationPartyId).flat()
// The organizations whose sites' forums a queue of the organization takes in: its own, and a parent's for who operates that
// one's sites too.
function siteOrganizations(organizationPartyId) {
    const core = ec.resource.script("component://mr-mantle/service/mantle/forum/ForumCore.js")
    return organizationsAbove(organizationPartyId).filter(
        partyId => partyId === organizationPartyId || core.isOperator({ownerPartyId: partyId})
    )
}
// A site given to another organization: the routes of its forum, in effect or to come, into a queue of an organization that is
// neither that one nor one under it end now; the answer is how many. The site's update (Forum.js updateSite) has checked the user.
function endSiteRoutes(siteId, ownerPartyId) {
    const today = now()
    const routes = Array.from(find(ROUTE, {channelEnumId: "SrcForum", siteId}).list()).filter(
        row => (!row.thruDate || ms(row.thruDate) > ms(today)) && !organizationsAbove(row.organizationPartyId).includes(ownerPartyId)
    )
    for (const row of routes)
        uncheckedCall("update#" + ROUTE, {
            serviceRouteId: row.serviceRouteId,
            thruDate: ms(row.fromDate) > ms(today) ? row.fromDate : today,
            thruDate_changeReason: L("The site went to another organization")
        })
    return routes.length
}
function routeKey(row) {
    return [
        row.channelEnumId,
        row.requestCategoryId,
        row.emailAccountId || "",
        row.siteId || "",
        row.forumContactListId || ""
    ].join("|")
}

// Whether the route editor may name a text block as a queue's acknowledgement (SEC-BAP-81), as the route's text block
// options offer them (mr-boss ironstone/customerservice/Channels.js): the editor's own, or one shared with a service group
// of the queue's organization the editor is in now (its service-wide group SVO_<organization>, or the group SVT_<team> of
// one of its teams). Another user's own block, and one of another organization's group, are refused. A route being changed
// keeps its own present block (keepsBlock).
function ackBlockUsable(emailTextBlockId, organizationPartyId) {
    const block = one("moqui.basic.email.EmailTextBlock", {emailTextBlockId})
    if (!block) return false
    if (block.ownerUserId && block.ownerUserId === ec.user.userId) return true
    return !!block.userGroupId && serviceGroupOf(block.userGroupId, organizationPartyId) && memberNow(block.userGroupId)
}
// Whether a user group is a service group of the organization: SVO_<organization>, or SVT_<team> of a team it owns.
function serviceGroupOf(userGroupId, organizationPartyId) {
    const group = String(userGroupId || "")
    if (group === "SVO_" + organizationPartyId) return true
    if (!group.startsWith("SVT_")) return false
    const team = one("mantle.party.Party", {partyId: group.substring("SVT_".length)})
    return !!team && team.ownerPartyId === organizationPartyId
}
const memberNow = userGroupId =>
    !!ec.user.userId &&
    find("moqui.security.UserGroupMember", {userGroupId, userId: ec.user.userId})
        .conditionDate("fromDate", "thruDate", now())
        .count() > 0

// save#ServiceRoute (design ChannelRouting RouteEdit): a queue's route from its date, ending the route it replaces (the same
// channel, queue and account, or site and category); with end, ends it. Needs SUPPORT_POLICY_EDIT and the queue's organization.
function saveRoute(p) {
    cases.requirePermission("SUPPORT_POLICY_EDIT")
    const existing = p.serviceRouteId ? one(ROUTE, {serviceRouteId: p.serviceRouteId}) : null
    if (p.serviceRouteId && !existing) denied("ROUTE_UNAVAILABLE", "Route " + p.serviceRouteId + " is not available")
    const requestCategoryId = text(p.requestCategoryId) || existing?.requestCategoryId
    const queue = cases.queueOf(requestCategoryId)
    if (!queue) denied("QUEUE_UNAVAILABLE", "Choose a service queue")
    const organizationPartyId = cases.requireOrganization(queue.organizationPartyId)
    if (existing && existing.organizationPartyId !== organizationPartyId)
        denied("ROUTE_UNAVAILABLE", "Route " + p.serviceRouteId + " is not available")
    const fromDate = p.fromDate || now()
    if (truthy(p.end)) {
        if (!existing) denied("ROUTE_UNAVAILABLE", "Choose the route to end")
        call("update#" + ROUTE, {
            serviceRouteId: existing.serviceRouteId,
            thruDate: fromDate,
            thruDate_changeReason: text(p.changeReason)
        })
        return {serviceRouteId: existing.serviceRouteId}
    }
    const channelEnumId = text(p.channelEnumId) || existing?.channelEnumId
    if (!routeChannels.includes(channelEnumId))
        denied("CHANNEL_INVALID", "Choose the channel: mail, the public form, the forum or chat")
    // a route in effect keeps what it has: its site and its block are not asked again
    const inEffect =
        !!existing &&
        (!existing.thruDate || Number(ms(existing.thruDate)) > Number(ms(now()))) &&
        Number(ms(existing.fromDate)) <= Number(ms(now()))
    // what the caller does not send stays as it is on the route named, or on the one of the same key this one replaces
    if (existing?.channelEnumId === channelEnumId)
        p = lib.keepUnsent(p, existing, ["emailAccountId", "siteId", "forumContactListId"])
    const values = {
        organizationPartyId,
        channelEnumId,
        requestCategoryId,
        emailAccountId: null,
        siteId: null,
        forumContactListId: null
    }
    if (channelEnumId === "SrcEmail" && text(p.emailAccountId)) {
        const account = one("moqui.basic.email.EmailAccount", {emailAccountId: p.emailAccountId})
        if (!account || account.statusId === "EasRemoved")
            denied("ACCOUNT_UNAVAILABLE", "Mail account " + p.emailAccountId + " is not available")
        values.emailAccountId = account.emailAccountId
    }
    if (channelEnumId === "SrcForum") {
        const site = text(p.siteId) ? one("mantle.public.PublicSite", {siteId: p.siteId}) : null
        if (!site) denied("SITE_REQUIRED", "Choose the forum's site")
        // the forum of a site is its owner organization's to take into a queue, or an organization's under it, by who operates
        // the owner's sites; a route in effect keeps the site it has
        if (!(inEffect && site.siteId === existing.siteId) && !siteOrganizations(organizationPartyId).includes(site.ownerPartyId))
            denied("SITE_UNAVAILABLE", "Choose a site of the organization, or one you operate of an organization above it")
        values.siteId = site.siteId
        if (text(p.forumContactListId)) {
            const category = one("mantle.forum.ForumCategory", {contactListId: p.forumContactListId})
            if (!category || category.siteId !== site.siteId)
                denied("FORUM_CATEGORY_UNAVAILABLE", "Choose a forum category of the site")
            values.forumContactListId = category.contactListId
        }
        // one queue per site and category: another queue's route for it is refused
        const clash = currentRoutes({channelEnumId: "SrcForum", siteId: site.siteId}).find(
            row =>
                (row.forumContactListId || "") === (values.forumContactListId || "") &&
                row.requestCategoryId !== requestCategoryId &&
                row.serviceRouteId !== existing?.serviceRouteId
        )
        if (clash)
            denied(
                "ROUTE_EXISTS",
                "The forum category already files into " +
                    (one(CATEGORY, {requestCategoryId: clash.requestCategoryId})?.description || clash.requestCategoryId)
            )
    }
    const key = routeKey(values)
    const replaced = existing || currentRoutes({channelEnumId, requestCategoryId}, fromDate).find(row => routeKey(row) === key)
    p = lib.keepUnsent(p, replaced, [
        "requestTypeEnumId",
        "templateFormId",
        "defaultPriority",
        "unknownSenderEnumId",
        "autoGeneratedEnumId",
        "acknowledge",
        "ackTextBlockId",
        "replyEmailIdentityId",
        "rateLimitPerHour",
        "tokenValidDays"
    ])
    const typeId = text(p.requestTypeEnumId)
    if (typeId) {
        if (one("moqui.basic.Enumeration", {enumId: typeId})?.enumTypeId !== "RequestType")
            denied("TYPE_UNKNOWN", typeId + " is not a request type")
        const offered = listOf(queue.queue.offeredTypeEnumIds)
        if (offered.length && !offered.includes(typeId))
            denied(
                "TYPE_NOT_OFFERED",
                "The queue " + (queue.category.description || requestCategoryId) + " does not take this type"
            )
    }
    const priority = blank(p.defaultPriority) ? null : Number(p.defaultPriority)
    if (priority != null && !(priority >= 1 && priority <= 9))
        denied("PRIORITY_INVALID", "A priority is 1 (highest) to 9 (lowest)")
    const unknownSenderEnumId = text(p.unknownSenderEnumId)
    if (unknownSenderEnumId && !unknownPolicies.includes(unknownSenderEnumId))
        denied("SENDER_POLICY_INVALID", unknownSenderEnumId + " is not an unknown-sender rule")
    const autoGeneratedEnumId = text(p.autoGeneratedEnumId) || "SagAttach"
    if (!autoPolicies.includes(autoGeneratedEnumId))
        denied("AUTO_POLICY_INVALID", autoGeneratedEnumId + " is not an automatic-mail rule")
    const ackTextBlockId = text(p.ackTextBlockId)
    // the route's own block stays when the route is in effect and the save is that same route (its channel, queue and
    // account, or site and category: the row it replaces); any other is checked anew
    const keepsBlock =
        inEffect && existing.ackTextBlockId === ackTextBlockId && routeKey(existing) === key
    if (ackTextBlockId && !keepsBlock && !ackBlockUsable(ackTextBlockId, organizationPartyId))
        denied("TEXT_BLOCK_UNAVAILABLE", "Text block " + ackTextBlockId + " is not available")
    const replyEmailIdentityId = text(p.replyEmailIdentityId)
    if (replyEmailIdentityId) {
        const identity = one("moqui.basic.email.EmailIdentity", {emailIdentityId: replyEmailIdentityId})
        if (!identity || (values.emailAccountId && identity.emailAccountId !== values.emailAccountId))
            denied("IDENTITY_UNAVAILABLE", "Choose an identity of the route's mail account")
    }
    const count = (value, max, code) => {
        if (blank(value)) return null
        const number = Math.floor(Number(value))
        if (!(number >= 1 && number <= max)) denied(code, "Choose a number from 1 to " + max)
        return number
    }
    Object.assign(values, {
        requestTypeEnumId: typeId,
        templateFormId: text(p.templateFormId),
        defaultPriority: priority,
        unknownSenderEnumId,
        autoGeneratedEnumId,
        acknowledge: truthy(p.acknowledge) ? "Y" : "N",
        ackTextBlockId,
        replyEmailIdentityId,
        rateLimitPerHour: count(p.rateLimitPerHour, 1000, "RATE_LIMIT_INVALID"),
        tokenValidDays: count(p.tokenValidDays, 366, "TOKEN_DAYS_INVALID"),
        changeReason: text(p.changeReason)
    })
    // the row it replaces: the one named, and any other in effect with the same channel, queue and account or site and category
    for (const row of currentRoutes({channelEnumId, requestCategoryId}, fromDate))
        if (row.serviceRouteId === existing?.serviceRouteId || routeKey(row) === key) {
            row.set("thruDate", fromDate)
            row.update()
        }
    const out = call("create#" + ROUTE, Object.assign(values, {fromDate, thruDate: p.thruDate || null}))
    return {serviceRouteId: out.serviceRouteId}
}

// ===== mail =====
// Every value of a header field in a stored header block, a folded value unfolded.
function headerValues(headers, name) {
    const found = []
    let open = false
    for (const line of String(headers || "").split(/\r?\n/)) {
        if (open && /^[ \t]/.test(line)) {
            found[found.length - 1] += " " + line.trim()
            continue
        }
        const colon = line.indexOf(":")
        open = colon > 0 && line.substring(0, colon).trim().toLowerCase() === name.toLowerCase()
        if (open) found.push(line.substring(colon + 1).trim())
    }
    return found
}
const headerValue = (headers, name) => headerValues(headers, name)[0] ?? null
// The store keeps at most 64 KiB of a header block and marks no cut (crates/moqui-mail/src/store.rs HEADERS_MAX), so a
// block that long may have lost a second From field (as Forum.js storedContext).
const HEADERS_KEPT = 65536 - 1024
function headerBytes(headers) {
    let bytes = 0
    for (const char of String(headers || ""))
        bytes += char.codePointAt(0) < 0x80 ? 1 : char.codePointAt(0) < 0x800 ? 2 : char.codePointAt(0) < 0x10000 ? 3 : 4
    return bytes
}
// Whether a message's sender is its From address (SEC-BAP-84), as the forum asks (Forum.js processInbound, SEC-PFS-81):
// the stored message's fromAddress (the parsed addr-spec), in one plain From mailbox (one From field naming one address,
// whose display name shows no other address), whose domain the trusted mail gateway authenticated (DMARC, or an aligned
// DKIM signature, in an Authentication-Results field of smtp-server@authserv-id: ForumCore.js gatewayAuthenticated).
// Anyone can write a From, so without that the address names no one: the mail joins no case, reopens none, confirms no
// typed address and makes no case; it is held for review with why. For a mailbox synced from a provider, the provider's
// authserv-id is the one to name.
// The authserv-ids a message's account is proved under: a synced mailbox's (its server has a store host) its providers'
// (mantle@mail-provider-authserv-ids), any other the mail listener's own (ForumCore.js listenerAuthservIds). With none, nothing
// is trusted, logged once a process as a warning.
function trustedIdsOf(message) {
    const core = ec.resource.script("component://mr-mantle/service/mantle/forum/ForumCore.js")
    const account = message.emailAccountId ? one("moqui.basic.email.EmailAccount", {emailAccountId: message.emailAccountId}) : null
    const server = account?.emailServerId ? one("moqui.basic.email.EmailServer", {emailServerId: account.emailServerId}) : null
    const synced = !!String(server?.storeHost || "").trim()
    const ids = synced ? core.providerAuthservIds() : core.listenerAuthservIds()
    if (!ids.length) {
        const warned = ec.cache.getCache("mantle.request.MailTrustWarned")
        const key = synced ? "synced" : "listener"
        if (!warned.get(key)) {
            warned.put(key, "Y")
            ec.logger.warn(
                "Service queue mail: no mail gateway is trusted for " +
                    (synced ? "synced mailboxes (set mantle@mail-provider-authserv-ids)" : "the mail listener (set smtp-server@authserv-id)") +
                    ", so every message is held for review"
            )
        }
    }
    return {synced, ids}
}
function senderTrust(message) {
    const core = ec.resource.script("component://mr-mantle/service/mantle/forum/ForumCore.js")
    const headers = message.headersString
    const address = String(message.fromAddress || "")
        .trim()
        .toLowerCase()
    const froms = headerValues(headers, "From")
    const refused = problem => ({authenticated: false, problem})
    if (!address || !froms.length) return refused("The message has no From field")
    if (headerBytes(headers) >= HEADERS_KEPT) return refused("The stored header fields were cut short")
    if (
        froms.length > 1 ||
        froms.some(value => core.fieldAddressCount(value) > 1 || core.fieldMailbox(value).address.toLowerCase() !== address)
    )
        return refused("The message names more than one From address")
    if (core.nameShowsOtherAddress(message.fromName, address))
        return refused("The sender's display name shows another email address")
    const trusted = trustedIdsOf(message)
    if (!trusted.ids.length)
        return refused(
            trusted.synced
                ? "No mail provider is trusted for this synced mailbox (mantle@mail-provider-authserv-ids)"
                : "No mail gateway is trusted (smtp-server@authserv-id)"
        )
    if (!core.gatewayAuthenticated(headerValues(headers, "Authentication-Results"), address, trusted.ids))
        return refused("The mail gateway did not authenticate the sender's address")
    return {authenticated: true, problem: null}
}
const SYSTEM_SENDER = /^(mailer-daemon|postmaster|no[-_.]?reply|do[-_.]?not[-_.]?reply|bounces?)([+@-]|$)/i
// Why a message is automatic (an autoresponder's, a list's, a bounce), or null for a person's.
function automaticReason(message) {
    const headers = message.headersString
    for (const name of ["X-Autoreply", "X-Autorespond"]) if (headerValue(headers, name) != null) return "the mail has " + name
    const submitted = String(headerValue(headers, "Auto-Submitted") || "").toLowerCase()
    if (submitted && submitted !== "no") return "the mail has Auto-Submitted: " + submitted
    const precedence = String(headerValue(headers, "Precedence") || "").toLowerCase()
    if (["bulk", "junk", "list", "auto_reply"].includes(precedence)) return "the mail has Precedence: " + precedence
    if (SYSTEM_SENDER.test(String(message.fromAddress || "").trim())) return "a system sender"
    return null
}
// The party of an address: a user account's party first, else a person or organization with the address in effect, not
// disabled and not anyone's personal contact; null for an unknown address.
function partyOfAddress(address) {
    const email = String(address || "")
        .trim()
        .toLowerCase()
    if (!email.includes("@")) return null
    const user = rows("moqui.security.UserAccount", {emailAddress: email}).find(row => row.partyId)
    const infos = Array.from(
        find("mantle.party.contact.PartyContactMechInfo", {infoString: email}).conditionDate("fromDate", "thruDate", now()).list()
    )
    if (user?.partyId) {
        const own = infos.find(info => info.partyId === user.partyId)
        return {partyId: user.partyId, contactMechId: own?.contactMechId || null}
    }
    for (const info of infos) {
        const party = one("mantle.party.PartyDetail", {partyId: info.partyId})
        if (!party || party.disabled === "Y" || party.privateOwnerUserId) continue
        return {partyId: info.partyId, contactMechId: info.contactMechId}
    }
    return null
}
// Who a sender is to the organization: a customer it serves (or a contact of one: the customer is the case's), staff (an
// internal party, or one who works for an internal organization), another known party, or unknown.
function senderOf(address, organizationPartyId) {
    const found = partyOfAddress(address)
    if (!found) return {kind: "unknown", address: text(address)}
    const partyId = found.partyId
    if (cases.isInternal(partyId) || cases.organizationsOf(partyId).length) return Object.assign({kind: "staff"}, found)
    const served = cases.customerSidesOf(partyId).filter(id => cases.servedCustomer(id, organizationPartyId))
    if (served.length)
        return Object.assign({kind: "customer", customerPartyId: served.includes(partyId) ? partyId : served[0]}, found)
    return Object.assign({kind: "other"}, found)
}
// The request a message answers by its verified references: a message its In-Reply-To or References name, its parent or its
// thread's first message is on a request (as find#EmailRequest), and the sender is verified for it: an address the
// referenced message was from or to (To, Cc), the request's customer, reporter or a contact of its customer, or staff of the
// queue's organization. A Message-ID is no secret (every recipient has it), so a stranger naming one in forged headers
// joins nothing: the message goes on as a new one of its own sender. Only a request of the queue's organization is joined
// (its recorded organization): another organization's case is never one, whoever writes (SEC-BAP-97).
const addressesOf = (...values) =>
    new Set(
        values
            .flatMap(value => String(value || "").match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) || [])
            .map(address => address.toLowerCase())
    )
function senderOnRequest(requestId, referencedIds, message, sender, organizationPartyId) {
    const address = String(message.fromAddress || "")
        .trim()
        .toLowerCase()
    if (address)
        for (const row of find(MESSAGE).condition("emailMessageId", "in", referencedIds).list())
            if (addressesOf(row.fromAddress, row.toAddresses, row.ccAddresses).has(address)) return true
    if (!sender?.partyId) return false
    if (organizationPartyId && cases.organizationsOf(sender.partyId).includes(organizationPartyId)) return true
    const parties = cases.currentRows(PARTY, {requestId})
    if (parties.some(row => ["Customer", "Reporter"].includes(row.roleTypeId) && row.partyId === sender.partyId)) return true
    const customerPartyId = parties.find(row => row.roleTypeId === "Customer")?.partyId
    return !!customerPartyId && cases.customerSidesOf(sender.partyId).includes(customerPartyId)
}
const ofOrganization = (requestId, organizationPartyId) => {
    if (!organizationPartyId) return false
    return one(REQUEST, {requestId})?.organizationPartyId === organizationPartyId
}
function referencedRequest(message, sender, organizationPartyId) {
    const ids = new Set(
        [message.parentEmailMessageId, message.rootEmailMessageId].filter(id => id && id !== message.emailMessageId)
    )
    const referenced = String(message.inReplyTo || "")
        .split(/\s+/)
        .concat(String(message.referencesHeader || "").split(/\s+/))
        .map(id => id.trim())
        .filter(id => /^<[^<>\s]+>$/.test(id))
    if (referenced.length)
        for (const row of find(MESSAGE)
            .condition("messageId", "in", Array.from(new Set(referenced)).slice(0, 50))
            .selectField("emailMessageId")
            .list())
            if (row.emailMessageId !== message.emailMessageId) ids.add(row.emailMessageId)
    if (!ids.size) return null
    const byRequest = new Map()
    for (const link of find(REQUEST_MAIL).condition("emailMessageId", "in", Array.from(ids)).list())
        byRequest.set(link.requestId, (byRequest.get(link.requestId) || []).concat([link.emailMessageId]))
    for (const [requestId, referencedIds] of byRequest)
        if (
            one(REQUEST, {requestId}) &&
            ofOrganization(requestId, organizationPartyId) &&
            senderOnRequest(requestId, referencedIds, message, sender, organizationPartyId)
        )
            return requestId
    return null
}
// find#EmailRequest (a rule that names no queue): whether the message may join this request by its references. A support
// case (CaseProfile) is joined only by a sender verified for it as above, the case's organization's staff among them; any
// other request by its references alone (SEC-BAP-97).
function mayJoinByReference(message, requestId, referencedIds) {
    if (!one(PROFILE, {requestId})) return true
    const organizationPartyId = one(REQUEST, {requestId})?.organizationPartyId || null
    const sender = senderOf(message.fromAddress, organizationPartyId)
    return senderOnRequest(requestId, referencedIds, message, sender, organizationPartyId)
}
// The case a subject's token names ([Request 123], [Case 123]), only for a sender who is that case's customer, reporter or a
// contact of its customer, and only a case of the organization: a guessed id authorizes no one.
function tokenCase(subject, sender, organizationPartyId) {
    const match = /\[(?:Case|Request)\s+([A-Za-z0-9_-]{1,40})\]/i.exec(String(subject || ""))
    if (!match || !sender?.partyId) return null
    const requestId = match[1]
    if (!one(PROFILE, {requestId})) return null
    const parties = cases.currentRows(PARTY, {requestId})
    if (!ofOrganization(requestId, organizationPartyId)) return null
    const customerPartyId = parties.find(row => row.roleTypeId === "Customer")?.partyId
    const verified =
        parties.some(row => ["Customer", "Reporter"].includes(row.roleTypeId) && row.partyId === sender.partyId) ||
        (customerPartyId && cases.customerSidesOf(sender.partyId).includes(customerPartyId))
    return verified ? requestId : null
}
// P8: a mail answering a request: joined to it, or to the case it was merged into; the customer side's own mail to a closed or
// cancelled case, or one past its reopen window, makes a follow-up case (or joins the open one) (CaseRelations.js mailTarget).
function answering(requestId, threadBy, sender, automatic) {
    const target = ec.resource
        .script("component://mr-mantle/service/mantle/request/CaseRelations.js")
        .mailTarget(requestId, sender, automatic)
    if (target.action === "followUp")
        return {
            action: "followUp",
            followUpOf: target.followUpOf,
            customerPartyId: target.customerPartyId,
            threadBy,
            reason: "A reply to case " + requestId + ", which is closed: a follow-up case"
        }
    return {
        action: "join",
        requestId: target.requestId,
        threadBy,
        mergedFrom: target.mergedFrom || null,
        followUpOf: target.followUpOf || null
    }
}
// What a message to a queue makes, as decided before anything is written (mailIntake applies it; preview#ServiceRoute shows
// it): join (the request its thread or verified token names), case (a customer's), held (for review) or ignore, with why.
function resolveMail(message, queue, route, trust) {
    const organizationPartyId = queue.organizationPartyId
    const automatic = automaticReason(message)
    const autoPolicy = route?.autoGeneratedEnumId || "SagAttach"
    const sender = senderOf(message.fromAddress, organizationPartyId)
    const decision = {automatic, autoPolicy, sender, organizationPartyId, requestCategoryId: queue.category.requestCategoryId}
    decision.authenticated = trust.authenticated
    if (automatic && autoPolicy === "SagIgnore")
        return Object.assign(decision, {action: "ignore", reason: "An automatic message, ignored by the route: " + automatic})
    // SEC-BAP-84: a sender the gateway did not authenticate is no one: no reference, token, reopen or case of theirs
    if (!trust.authenticated) {
        if (automatic)
            return Object.assign(decision, {action: "ignore", reason: trust.problem + ": an automatic message, made nothing"})
        const policy = route?.unknownSenderEnumId || cases.policyOf(organizationPartyId)?.unknownSenderEnumId || "SusReview"
        if (sender.kind === "unknown" && policy === "SusIgnore")
            return Object.assign(decision, {action: "ignore", reason: "An unknown sender, ignored by the policy"})
        const why = trust.problem + " (From " + text(message.fromAddress) + ")"
        return Object.assign(decision, {
            action: "held",
            reason: (sender.kind === "unknown" ? "An unknown sender: " + why : why) + ": held for review"
        })
    }
    const referenced = referencedRequest(message, sender, organizationPartyId)
    if (referenced) return Object.assign(decision, answering(referenced, "reference", sender, automatic))
    const token = tokenCase(message.subject, sender, organizationPartyId)
    if (token) return Object.assign(decision, answering(token, "token", sender, automatic))
    if (automatic)
        return Object.assign(decision, {action: "ignore", reason: "An automatic message on no case, made nothing: " + automatic})
    if (sender.kind === "customer") return Object.assign(decision, {action: "case", customerPartyId: sender.customerPartyId})
    if (sender.kind === "unknown") {
        const policy = route?.unknownSenderEnumId || cases.policyOf(organizationPartyId)?.unknownSenderEnumId || "SusReview"
        if (policy === "SusIgnore")
            return Object.assign(decision, {action: "ignore", reason: "An unknown sender, ignored by the policy"})
        return Object.assign(decision, {action: "held", reason: "An unknown sender: held for review"})
    }
    return Object.assign(decision, {
        action: "held",
        reason:
            sender.kind === "staff"
                ? "From staff: held for review, not a case"
                : "From a party that is no customer: held for review"
    })
}
// Whether a rule may file into the queue: the route names the rule's account, or the rule's owner works for the queue's
// organization (as a project takes only its intake account or a rule owner on the project).
function mayFile(route, emailAccountId, ruleOwnerUserId, organizationPartyId) {
    if (route?.emailAccountId && route.emailAccountId === emailAccountId) return true
    const ownerPartyId = ruleOwnerUserId ? one("moqui.security.UserAccount", {userId: ruleOwnerUserId})?.partyId : null
    if (ownerPartyId && cases.organizationsOf(ownerPartyId).includes(organizationPartyId)) return true
    const account = emailAccountId ? one("moqui.basic.email.EmailAccount", {emailAccountId}) : null
    const accountOwner = account?.ownerUserId ? one("moqui.security.UserAccount", {userId: account.ownerUserId})?.partyId : null
    return !!accountOwner && cases.organizationsOf(accountOwner).includes(organizationPartyId)
}
// A person for an unknown address held for review: no Customer role, so the request is no case until an agent accepts it.
function reviewPerson(message) {
    const address = String(message.fromAddress || "")
        .trim()
        .toLowerCase()
    const name =
        String(message.fromName || "")
            .replace(/["']/g, "")
            .trim() || address.split("@")[0]
    const parts = name.split(/\s+/)
    const firstName = parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0]
    const lastName = parts.length > 1 ? parts[parts.length - 1] : "@" + address.split("@")[1]
    const partyId = call("mantle.party.PartyServices.create#Person", {
        firstName: firstName.substring(0, 60),
        lastName: lastName.substring(0, 60)
    }).partyId
    const contactMechId = call("mantle.party.ContactServices.create#EmailAddress", {
        partyId,
        emailAddress: address,
        contactMechPurposeId: "EmailPrimary"
    }).contactMechId
    return {partyId, contactMechId}
}
function noteHeld(requestId, reason) {
    const {communicationEventId} = call("mantle.request.RequestServices.add#RequestComment", {
        requestId,
        body: L("Held for review") + ": " + L(reason)
    })
    call("create#mantle.party.communication.CommunicationEventPurpose", {communicationEventId, purposeEnumId: "CpServiceHoldReason"})
}
function recordRouteError(route, error) {
    if (!route) return
    try {
        ec.service
            .sync()
            .name("store#" + ROUTE_STATE)
            .parameters({
                serviceRouteId: route.serviceRouteId,
                lastErrorText: String(error).substring(0, 255),
                lastErrorDate: now()
            })
            .requireNewTransaction(true)
            .call()
    } catch (failure) {
        ec.logger.error("Route " + route.serviceRouteId + ": its last error was not kept: " + failure)
    }
}
const ACKS_PER_HOUR = 3
function acknowledgedEnough(emailAccountId, address) {
    const to = String(address || "")
        .trim()
        .toLowerCase()
    if (!to) return true
    const sent = find(MESSAGE)
        .condition({emailAccountId, headersString: "Auto-Submitted: auto-replied"})
        .condition(ec.entity.conditionFactory.makeCondition("toAddresses", "equals", to).ignoreCase())
        .condition("messageDate", "greater-equals", new Date(Number(ms(now())) - 3600000))
        .count()
    if (sent < ACKS_PER_HOUR) return false
    ec.logger.warn("Mail to " + emailAccountId + " from " + to + ": " + sent + " acknowledgements in the last hour, none sent")
    return true
}
// mailIntake: create#RequestFromEmail for a rule whose value names a queue. handled false: the rule may not file into the
// queue, and create#RequestFromEmail goes on as for no project.
function mailIntake(p) {
    const message = one(MESSAGE, {emailMessageId: p.emailMessageId})
    const queue = cases.queueOf(p.requestCategoryId)
    if (!message || !queue) return {handled: false}
    const emailAccountId = p.emailAccountId || message.emailAccountId || null
    const route = routeFor("SrcEmail", p.requestCategoryId, emailAccountId)
    if (!mayFile(route, emailAccountId, p.ruleOwnerUserId, queue.organizationPartyId)) {
        ec.logger.warn(
            "Email " +
                p.emailMessageId +
                ": the rule of " +
                (p.ruleOwnerUserId || "nobody") +
                " on account " +
                emailAccountId +
                " may not file into queue " +
                p.requestCategoryId
        )
        return {handled: false}
    }
    const decision = resolveMail(message, queue, route, senderTrust(message))
    const result = {
        handled: true,
        action: decision.action,
        requestId: null,
        created: false,
        joined: false,
        held: false,
        reason: decision.reason || null
    }
    try {
        if (decision.action === "ignore") {
            ec.logger.info("Email " + p.emailMessageId + " to queue " + p.requestCategoryId + ": " + decision.reason)
            return result
        }
        if (decision.action === "join") {
            call(R + "file#RequestEmail", {
                requestId: decision.requestId,
                emailMessageId: p.emailMessageId,
                automatic: !!decision.automatic
            })
            // a reply from the address a public form was given confirms it (SEC-PSS-28)
            if (!decision.automatic) cases.confirmSender(decision.requestId, {address: message.fromAddress})
            return Object.assign(result, {requestId: decision.requestId, joined: true})
        }
        // P8: the customer's reply to a closed case: its follow-up case, acknowledged as a new case
        if (decision.action === "followUp") {
            const made = ec.resource
                .script("component://mr-mantle/service/mantle/request/CaseRelations.js")
                .makeFollowUp(decision.followUpOf, {
                    emailMessageId: p.emailMessageId,
                    receivedMs: Number(ms(message.receivedDate || message.messageDate || now())),
                    senderPartyId: decision.sender.partyId,
                    emailContactMechId: decision.sender.contactMechId || null,
                    description: String(message.bodyText || plain(message.body))
                        .trim()
                        .substring(0, 20000)
                })
            if (route?.acknowledge === "Y" && emailAccountId && !acknowledgedEnough(emailAccountId, message.fromAddress))
                call(R + "send#IntakeConfirmation", {
                    requestId: made.requestId,
                    emailAccountId,
                    parentEmailMessageId: p.emailMessageId,
                    emailTextBlockId: route.ackTextBlockId || null,
                    emailIdentityId: route.replyEmailIdentityId || null
                })
            return Object.assign(result, {requestId: made.requestId, created: true, followUpOf: decision.followUpOf})
        }
        // a sender the gateway did not authenticate is not the filer (SEC-BAP-84): a customer side's filer would make the
        // request a case; it is filed by the queue's organization, so a reviewer chooses the customer (CUSTOMER_REQUIRED)
        const sender = !decision.sender.partyId
            ? reviewPerson(message)
            : decision.authenticated
              ? decision.sender
              : {partyId: queue.organizationPartyId, contactMechId: decision.sender.contactMechId || null}
        const typeId = route?.requestTypeEnumId || listOf(queue.queue.offeredTypeEnumIds)[0] || "RqtSupport"
        const created = call(R + "create#Request", {
            requestName:
                String(message.subject || "")
                    .trim()
                    .substring(0, 255) || L("(no subject)"),
            description: String(message.bodyText || plain(message.body))
                .trim()
                .substring(0, 20000),
            statusId: "ReqSubmitted",
            requestTypeEnumId: typeId,
            requestCategoryId: p.requestCategoryId,
            priority: route?.defaultPriority ?? 5,
            salesChannelEnumId: "ScEmail",
            requestDate: message.receivedDate || message.messageDate || now(),
            filedByPartyId: sender.partyId,
            customerPartyId: decision.action === "case" ? decision.customerPartyId : null,
            emailContactMechId: sender.contactMechId || null
        })
        const requestId = created.requestId
        call(R + "file#RequestEmail", {requestId, emailMessageId: p.emailMessageId})
        if (decision.action === "held") {
            noteHeld(requestId, decision.reason)
            return Object.assign(result, {requestId, created: true, held: true})
        }
        // one acknowledgement of a new case, from the message's account, in its thread (never for a reply, a held or an
        // automatic message), and at most a few an hour to one address: a sender whose autoresponder marks nothing as
        // automatic and starts a new thread each time stops getting answers, so two systems cannot mail each other forever
        if (route?.acknowledge === "Y" && emailAccountId && !acknowledgedEnough(emailAccountId, message.fromAddress))
            call(R + "send#IntakeConfirmation", {
                requestId,
                emailAccountId,
                parentEmailMessageId: p.emailMessageId,
                emailTextBlockId: route.ackTextBlockId || null,
                emailIdentityId: route.replyEmailIdentityId || null
            })
        return Object.assign(result, {requestId, created: true})
    } catch (error) {
        recordRouteError(route, error?.message || error)
        throw error
    }
}

// preview#ServiceRoute (design ChannelRouting RouteTest): what a message to the queue would make, written nowhere.
function previewRoute(p) {
    if (!access.has("SUPPORT_POLICY_EDIT") && !access.has("SUPPORT_CASE_MANAGE"))
        denied("PERMISSION_DENIED", "SUPPORT_POLICY_EDIT or SUPPORT_CASE_MANAGE is required")
    const queue = cases.queueOf(p.requestCategoryId)
    if (!queue) denied("QUEUE_UNAVAILABLE", "Choose a service queue")
    cases.requireOrganization(queue.organizationPartyId)
    const channelEnumId = p.channelEnumId || "SrcEmail"
    const route = routeFor(channelEnumId, queue.category.requestCategoryId, text(p.emailAccountId))
    const message = {
        emailMessageId: null,
        fromAddress: text(p.fromAddress),
        fromName: null,
        subject: text(p.subject),
        inReplyTo: text(p.inReplyTo),
        referencesHeader: text(p.referencesHeader),
        headersString: text(p.headersString)
    }
    if (!message.fromAddress) denied("SENDER_REQUIRED", "Give the sender's address to test")
    // the sender as the gateway would have authenticated it, unless the test's header fields give a From (senderTrust)
    const trust = headerValues(message.headersString, "From").length ? senderTrust(message) : {authenticated: true, problem: null}
    const decision = resolveMail(message, queue, route, trust)
    const sender = decision.sender
    const policy = cases.policyOf(queue.organizationPartyId)
    const joined = decision.requestId ? one(REQUEST, {requestId: decision.requestId}) : null
    const outcomes = {
        join: "Adds the message to " + (joined?.requestName ? "“" + joined.requestName + "”" : "request " + decision.requestId),
        followUp: "Makes a follow-up case of case " + decision.followUpOf + ", which is closed",
        case: "Makes a case in " + (queue.category.description || queue.category.requestCategoryId),
        held:
            "Holds it for review in " +
            (queue.category.description || queue.category.requestCategoryId) +
            ": " +
            (decision.reason || ""),
        ignore: "Makes nothing: " + (decision.reason || "")
    }
    return {
        preview: {
            outcome: decision.action,
            outcomeText: outcomes[decision.action],
            serviceRouteId: route?.serviceRouteId || null,
            routeText: route ? routeText(route) : "No route: the queue's defaults (attach automatic mail, no acknowledgement)",
            requestId: decision.requestId || null,
            threadBy: decision.threadBy || null,
            automatic: decision.automatic || null,
            senderKind: sender.kind,
            senderPartyId: sender.partyId || null,
            senderName: sender.partyId ? cases.partyName(sender.partyId) : sender.address || "",
            customerPartyId: decision.customerPartyId || null,
            customerName: decision.customerPartyId ? cases.partyName(decision.customerPartyId) : "",
            requestTypeEnumId: route?.requestTypeEnumId || listOf(queue.queue.offeredTypeEnumIds)[0] || "RqtSupport",
            priority: route?.defaultPriority ?? 5,
            acknowledged: ["case", "followUp"].includes(decision.action) && route?.acknowledge === "Y",
            followUpOf: decision.followUpOf || null,
            mergedFrom: decision.mergedFrom || null,
            unknownSenderEnumId: route?.unknownSenderEnumId || policy?.unknownSenderEnumId || "SusReview"
        }
    }
}
function routeText(route) {
    const parts = [enumText(route.channelEnumId)]
    if (route.emailAccountId)
        parts.push(
            one("moqui.basic.email.EmailAccount", {emailAccountId: route.emailAccountId})?.emailAddress || route.emailAccountId
        )
    if (route.siteId) parts.push(one("mantle.public.PublicSite", {siteId: route.siteId})?.name || route.siteId)
    return parts.filter(Boolean).join(" · ")
}

// ===== the queue's public form (F10, F61) =====
// create#IntakeToken / remove#IntakeToken for a queue: the token an ExternalAccessCapability on the queue's RequestCategory
// (scope CaseIntake), its life the web form route's (else 60 days); a new one revokes the queue's earlier tokens.
const externalAccess = () => ec.resource.script("component://mr-mantle/service/mantle/party/ExternalAccess.js")
function createToken(p) {
    const ea = externalAccess()
    ea.requireIssuer("RequestCategory", p.requestCategoryId)
    ea.revokeActive("RequestCategory", p.requestCategoryId, intakeScope, null)
    const route = routeFor("SrcWebForm", p.requestCategoryId)
    const made = ea.create({
        recordType: "RequestCategory",
        recordId: p.requestCategoryId,
        scopes: intakeScope,
        validDays: route?.tokenValidDays || 60
    })
    return {token: made.token, url: made.url, capabilityId: made.capabilityId, thruDate: made.thruDate}
}
function removeToken(p) {
    const ea = externalAccess()
    ea.requireIssuer("RequestCategory", p.requestCategoryId)
    ea.revokeActive("RequestCategory", p.requestCategoryId, intakeScope, null)
    return {}
}
// The queue a public form's token names, with the form's settings (the queue's offered types, its web form route, the
// limits), or null for a token that is not a queue's in effect. organizationPartyId, when the form is a site's (a PASS
// Support mount), is the organization the site serves: a queue's token of another organization is none (SEC-PSS-66). The
// business host's /r/<token> form serves no one organization, so its token alone names the queue.
function formTarget(token, organizationPartyId) {
    let checked = null
    try {
        checked = externalAccess().check({
            recordType: "RequestCategory",
            scope: intakeScope,
            token,
            organizationPartyId: organizationPartyId || null
        })
    } catch (error) {
        return null
    }
    const queue = cases.queueOf(checked?.recordId)
    if (!queue) return null
    const route = routeFor("SrcWebForm", queue.category.requestCategoryId)
    const offered = listOf(queue.queue.offeredTypeEnumIds)
    const types = offered.length ? offered : [route?.requestTypeEnumId || "RqtSupport"]
    return {
        requestCategoryId: queue.category.requestCategoryId,
        organizationPartyId: queue.organizationPartyId,
        route,
        hourlyLimit: route?.rateLimitPerHour || formHourlyLimit,
        addressLimit: addressHourlyLimit,
        settings: {
            defaultType: route?.requestTypeEnumId && types.includes(route.requestTypeEnumId) ? route.requestTypeEnumId : types[0],
            offeredTypes: types,
            accountId: route?.emailAccountId || null,
            publicForm: {captcha: "N", files: "Y", maxMb: 10, maxFiles: 5, confirm: route?.acknowledge === "Y" ? "Y" : "N"}
        }
    }
}
// The request a queue's public form makes (create#IntakeRequest has checked the fields and the limits): a case for a
// customer the organization serves, found by the address; else held for review (a person made with no Customer role), or
// nothing when the route's unknown-sender rule ignores it. Its files and acknowledgement are create#IntakeRequest's.
function formRequest(p) {
    const target = p.target
    const sender = senderOf(p.emailAddress, target.organizationPartyId)
    const isCase = sender.kind === "customer"
    if (sender.kind === "unknown") {
        const policy =
            target.route?.unknownSenderEnumId || cases.policyOf(target.organizationPartyId)?.unknownSenderEnumId || "SusReview"
        if (policy === "SusIgnore") return {requestId: null, ignored: true}
    }
    const party = sender.partyId
        ? sender
        : (() => {
              const partyId = call("mantle.party.PartyServices.create#Person", {
                  firstName: p.firstName,
                  lastName: p.lastName
              }).partyId
              const contactMechId = call("mantle.party.ContactServices.create#EmailAddress", {
                  partyId,
                  emailAddress: p.emailAddress,
                  contactMechPurposeId: "EmailPrimary"
              }).contactMechId
              return {partyId, contactMechId}
          })()
    const requestId = call(R + "create#Request", {
        requestName: p.requestName,
        description: p.description,
        statusId: "ReqSubmitted",
        requestTypeEnumId: p.requestTypeEnumId,
        requestCategoryId: target.requestCategoryId,
        priority: target.route?.defaultPriority ?? 5,
        salesChannelEnumId: "ScWeb",
        filedByPartyId: party.partyId,
        customerPartyId: isCase ? sender.customerPartyId : null,
        emailContactMechId: party.contactMechId || null,
        // the address was typed into the form, not proven (SEC-PSS-28): staff see "sender not verified" until a reply from it
        senderVerified: "N"
    }).requestId
    if (!isCase)
        noteHeld(
            requestId,
            sender.kind === "staff"
                ? "From staff: held for review, not a case"
                : "A sender the public form could not match to a customer"
        )
    return {requestId, isCase}
}

// ===== the forum (F12) =====
// What create#CaseFromTopic files: with a route for the topic's site and category, a Submitted request in the route's queue on
// channel ScForum with the route's type and priority. It is a case only under the case rule (F62, F79): the poster's customer
// side, the poster when it is a customer the organization serves, else the served customer it is a contact of. Any other
// poster (a public forum member who is no customer, or staff) is held for review like mail from an unknown sender: the poster
// stays the request's Customer party as with no route, the rule makes no case, and review#HeldRequest's Accept gives the
// poster the Customer role by an agent's decision. With no route, the request as before (a draft in the category PASS passes).
function forumIntake(p) {
    const route = forumRoute(p.siteId, p.forumContactListId)
    if (!route) return {routed: false}
    const queue = cases.queueOf(route.requestCategoryId)
    const posterPartyId = p.posterPartyId
    const served = posterPartyId
        ? cases.customerSidesOf(posterPartyId).filter(id => cases.servedCustomer(id, queue.organizationPartyId))
        : []
    const customerPartyId = served.includes(posterPartyId) ? posterPartyId : served[0] || null
    const staff = !!posterPartyId && (cases.isInternal(posterPartyId) || cases.organizationsOf(posterPartyId).length > 0)
    return {
        routed: true,
        serviceRouteId: route.serviceRouteId,
        requestCategoryId: route.requestCategoryId,
        requestTypeEnumId: route.requestTypeEnumId || listOf(queue?.queue?.offeredTypeEnumIds)[0] || "RqtSupport",
        priority: route.defaultPriority ?? 5,
        customerPartyId: customerPartyId || posterPartyId || null,
        held: !customerPartyId,
        heldReason: customerPartyId
            ? null
            : staff
              ? "From staff: held for review, not a case"
              : "A forum poster who is no customer: held for review",
        statusId: "ReqSubmitted",
        salesChannelEnumId: "ScForum"
    }
}

// ===== calls (design ChannelSessions LogCall) =====
// log#CaseCall: a call on a case, as a Phone communication event filed on it: in from or out to the case's contact (its
// Reporter, else its customer, or the one given: the customer or a contact of it), when, how long, the summary and the
// outcome; an internal call is not customer-visible (RecInternal) and, with one that reached no one, never a response.
function logCall(p) {
    cases.requirePermission("SUPPORT_CASE_EDIT")
    const theCase = cases.caseOf(p.requestId)
    const summary = text(p.summary)
    if (!summary) denied("SUMMARY_REQUIRED", "Say what the call was about")
    const direction = p.direction === "in" ? "in" : p.direction === "out" || blank(p.direction) ? "out" : null
    if (!direction) denied("DIRECTION_INVALID", "A call is in or out")
    const outcome = text(p.outcomeEnumId) || "CcoReached"
    if (!callOutcomes.includes(outcome)) denied("OUTCOME_INVALID", outcome + " is not a call outcome")
    const customerPartyId = theCase.customerPartyId
    // the case's contact: its reporter when that is the customer's side (an agent who entered the case is not), else its customer
    const reporterPartyId =
        theCase.parties
            .filter(row => row.roleTypeId === "Reporter")
            .map(row => row.partyId)
            .find(partyId => !cases.isInternal(partyId) && !cases.organizationsOf(partyId).length) || null
    const contactPartyId = text(p.contactPartyId) || reporterPartyId || customerPartyId
    const isContact =
        contactPartyId === customerPartyId ||
        contactPartyId === reporterPartyId ||
        cases.customerSidesOf(contactPartyId).includes(customerPartyId)
    if (!contactPartyId || !isContact) denied("CONTACT_UNAVAILABLE", "Choose the customer or one of its contacts")
    const agentPartyId = ec.user.userAccount?.partyId || null
    if (!agentPartyId) denied("AGENT_REQUIRED", "Logging a call needs a user with a party")
    const startMs = ms(p.occurredDate) ?? Number(ms(now()))
    if (startMs > Number(ms(now())) + 60000) denied("DATE_INVALID", "A call is logged after it happened")
    const minutes = blank(p.durationMinutes) ? 0 : Number(p.durationMinutes)
    if (!(minutes >= 0 && minutes <= 24 * 60)) denied("DURATION_INVALID", "A call lasts 0 to 1440 minutes")
    const out = direction === "out"
    const body = "<p>" + escape(summary).replace(/\n/g, "<br>") + "</p>"
    const communicationEventId = call("create#" + COMM, {
        communicationEventTypeId: "Phone",
        audienceEnumId: truthy(p.internal) ? "RecInternal" : "RecExternal",
        contactMechTypeEnumId: "CmtTelecomNumber",
        statusId: out ? "CeSent" : "CeReceived",
        fromPartyId: out ? agentPartyId : contactPartyId,
        toPartyId: out ? contactPartyId : agentPartyId,
        entryDate: now(),
        datetimeStarted: new Date(startMs),
        datetimeEnded: new Date(startMs + Math.round(minutes * 60000)),
        subject: (L(out ? "Call to" : "Call from") + " " + cases.partyName(contactPartyId)).substring(0, 255),
        contentType: "text/html",
        body,
        reasonEnumId: outcome
    }).communicationEventId
    call("create#mantle.party.communication.CommunicationEventPurpose", {
        communicationEventId,
        purposeEnumId: "CpCustomerService"
    })
    // filed on the case last, so its rules (the customer's reply, the first response) see the purposes
    call("create#mantle.request.RequestCommEvent", {requestId: theCase.requestId, communicationEventId})
    return {communicationEventId}
}

// ===== held requests (design ChannelRouting; F62) =====
// A held request is Submitted in a service queue with no case profile. The caller names the queues whose held requests it shows.
const submittedIn = (entity, queueIds) =>
    find(entity).condition("requestCategoryId", "in", queueIds).condition("statusId", "ReqSubmitted")
const heldCount = queueIds => (queueIds.length ? submittedIn(REQUEST, queueIds).count() - submittedIn(CASE, queueIds).count() : 0)
// The requests held in the queues, newest first, however many new cases came in after them
function heldRequests(queueIds, limit = 50) {
    const wanted = Math.min(limit, heldCount(queueIds))
    const held = []
    for (let offset = 0; held.length < wanted; offset += 100) {
        const page = Array.from(submittedIn(REQUEST, queueIds).orderBy("-requestDate,requestId").offset(offset).limit(100).list())
        if (!page.length) break
        const requestIds = page.map(row => row.requestId)
        const caseIds = new Set(
            Array.from(find(PROFILE).condition("requestId", "in", requestIds).selectField("requestId").list()).map(
                row => row.requestId
            )
        )
        held.push(...page.filter(row => !caseIds.has(row.requestId)))
    }
    return held.slice(0, wanted)
}
// The organization's restricted queues that have ended: what is held in one waits until it is current again, as nobody may work in
// it and Projects does not triage it (QueueAccess.js). An ended queue that was open is Projects' to triage.
const endedHeldQueueIds = organizationPartyId =>
    queueAccess
        .restrictedQueues()
        .filter(
            row => !row.queue && one(CATEGORY, {requestCategoryId: row.requestCategoryId})?.ownerPartyId === organizationPartyId
        )
        .map(row => row.requestCategoryId)
// Whether the user may decide what is held in a queue: one they may work in, as for every change of a case. What is held in
// another (a restricted queue is its team's alone) is not theirs to read either.
function decidesHeldIn(requestCategoryId) {
    const queue = cases.queueOf(requestCategoryId)
    return !!queue && queueAccess.canWork(queue.queue, queue.organizationPartyId)
}
// review#HeldRequest: accept a held request as a case (its sender, or the customer given, the customer: the sender takes the
// Customer role when it is neither staff nor another organization's), or dismiss it (Cancelled). Needs SUPPORT_CASE_EDIT, the
// queue's organization and a queue the user may work in; refuses a request that is not held (NOT_HELD).
function reviewHeld(p) {
    cases.requirePermission("SUPPORT_CASE_EDIT")
    const request = find(REQUEST, {requestId: p.requestId}).forUpdate(true).one()
    const queue = request ? cases.queueOf(request.requestCategoryId) : null
    // the same words for one that is not there, so that they do not tell what a restricted queue holds
    const unavailable = () =>
        denied("RECORD_UNAVAILABLE", "Request " + (p.requestId || "") + " is not available: who may work in its queue decides it")
    if (!queue) unavailable()
    const organizationPartyId = cases.requireOrganization(queue.organizationPartyId)
    if (!decidesHeldIn(request.requestCategoryId)) unavailable()
    if (one(PROFILE, {requestId: request.requestId}) || request.statusId !== "ReqSubmitted")
        denied("NOT_HELD", "Request " + request.requestId + " is not held for review")
    if (p.decision === "dismiss") {
        request.set("statusId", "ReqCancelled")
        request.set("requestResolutionEnumId", "RrRejected")
        request.update()
        call("mantle.request.RequestServices.add#RequestComment", {
            requestId: request.requestId,
            body: L("Dismissed in review") + (text(p.reason) ? ": " + text(p.reason) : "")
        })
        return {requestId: request.requestId, isCase: false, statusId: "ReqCancelled"}
    }
    if (p.decision !== "accept") denied("DECISION_INVALID", "Accept or dismiss the request")
    const parties = cases.currentRows(PARTY, {requestId: request.requestId})
    // the sender: a held forum request's poster (its Customer party, not yet a customer), else the request's reporter
    const senderPartyId =
        parties.find(row => row.roleTypeId === "Customer")?.partyId || parties.find(row => row.roleTypeId === "Reporter")?.partyId
    let customerPartyId = text(p.customerPartyId)
    if (!customerPartyId) {
        if (!senderPartyId || cases.isInternal(senderPartyId) || cases.organizationsOf(senderPartyId).length)
            denied("CUSTOMER_REQUIRED", "Choose the customer this request is from")
        if (!one("mantle.party.PartyRole", {partyId: senderPartyId, roleTypeId: "Customer"}))
            call("create#mantle.party.PartyRole", {partyId: senderPartyId, roleTypeId: "Customer"})
        customerPartyId = senderPartyId
    }
    if (!cases.servedCustomer(customerPartyId, organizationPartyId))
        denied("CUSTOMER_UNAVAILABLE", "Customer " + customerPartyId + " is not available")
    // the chosen customer is the request's only Customer party
    for (const row of parties.filter(row => row.roleTypeId === "Customer" && row.partyId !== customerPartyId)) {
        row.set("thruDate", now())
        row.update()
    }
    // a held request may name no organization yet: the user was checked for its queue's above
    if (!parties.some(row => row.roleTypeId === "Customer" && row.partyId === customerPartyId))
        uncheckedCall("create#" + PARTY, {
            requestId: request.requestId,
            partyId: customerPartyId,
            roleTypeId: "Customer",
            fromDate: now()
        })
    const made = cases.ensureCase({requestId: request.requestId})
    if (!made.isCase) denied("NOT_A_CASE", "Request " + request.requestId + " is not a case: " + (made.reason || ""))
    return {requestId: request.requestId, isCase: true, statusId: request.statusId}
}

// work with artifact authorization off (each operation checks its own permission and organization)
function runInternal(work) {
    const wasDisabled = ec.artifactExecution.disableAuthz()
    try {
        return work()
    } finally {
        if (!wasDisabled) ec.artifactExecution.enableAuthz()
    }
}

const operations = {saveRoute, previewRoute, mailIntake, createToken, removeToken, logCall, reviewHeld}
;({
    // for create#RequestFromEmail, create#IntakeRequest, create#CaseFromTopic and Customer Service's reads
    queueOfValue,
    formTarget,
    formRequest: p => runInternal(() => formRequest(p)),
    forumIntake: p => runInternal(() => forumIntake(p)),
    noteHeld: (requestId, reason) => runInternal(() => noteHeld(requestId, reason)),
    currentRoutes,
    routeFor,
    routeText,
    heldRequests,
    heldCount,
    endedHeldQueueIds,
    decidesHeldIn,
    siteOrganizations,
    endSiteRoutes,
    automaticReason,
    // whether a stored message's From is its sender (the trusted gateway authenticated it), for every mail intake
    // (RequestServices create#WorkItemFromEmail, find#EmailRequest, findOrCreate#EmailSender; SEC-BAP-84)
    senderTrust: message => runInternal(() => senderTrust(message)),
    // whether find#EmailRequest may join a message to a request by its references (SEC-BAP-97)
    mayJoinByReference: (message, requestId, referencedIds) =>
        runInternal(() => mayJoinByReference(message, requestId, referencedIds)),
    // the text blocks a route may acknowledge with (Customer Service's options name the same)
    serviceGroupOf,
    // each operation checks its own permission and organization, and reads and writes with artifact authorization off
    execute: (op, parameters) => {
        if (!operations[op]) throw new Error("Unknown support channel operation " + op)
        return runInternal(() => operations[op](parameters))
    }
})
