// What a mailing list writes to its people: the confirmation message, and the notices of joining and leaving (mantle.marketing). CC0 1.0
// Universal plus Grant of Patent License. Internal: MarketingAudiences.js (people whom staff add), MarketingPortal.js (people who ask
// themselves), ConsentServices.xml and ContactListServices.xml (a membership that changed) call it.
//
// - The confirmation message is the same for both: the published template of the list's policy, from a ready transactional profile of the
//   organization, with a link that each attempt makes and that works for seven days, at most three a day to an address.
// - A person whom staff add is asked when the list's policy has each person confirm (a list with no policy counts so), and only then. Nobody
//   is asked whose address is suppressed, for whatever reason, or who withdrew from the list or its purpose, however new the evidence is:
//   these come back by their own act alone. One already asked, whose link still works, is not asked again unless a person names them.
//   Each request keeps what became of it (SubscriptionRequest.askCode); who is not asked stays pending, never accepted.
// - The message is kept with the request, in its transaction. One person's is attempted once that commits; those of many people wait for the
//   ledger's job (run#Deliveries), which goes by its own batch and the profile's hourly limit and quiet hours. What stopped it to be asked is
//   checked again before each attempt.
// - The notices: a list whose policy names a template tells its member that they joined (noticeEmailTemplateId) or left
//   (unsubscribeNoticeEmailTemplateId), once for each change, after the change has committed, so that nothing about a notice holds up an
//   unsubscribe. Leaving all of an organization's lists at once is one message for each template. Never to a suppressed address, never about
//   a request that was not confirmed yet.
// hemp: mr-mantle:process/JoinList mr-mantle:process/LeaveList
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const suppressions = () => ec.resource.script("component://mr-mantle/service/mantle/party/MessageSuppressions.js")
const audiences = () => ec.resource.script("component://mr-mantle/service/mantle/marketing/MarketingAudiences.js").audience
const apps = () => ec.resource.script("component://mr-mantle/service/mantle/public/PublicApps.js")
const templates = () => ec.resource.script("component://mr-mantle/service/mantle/party/MessageTemplates.js")
const profiles = () => ec.resource.script("component://mr-mantle/service/mantle/party/MessageSendingProfiles.js")
const {find, one, rows, ms, call, uncheckedCall} = lib

const LIST = "mantle.marketing.contact.ContactList"
const CLP = "mantle.marketing.contact.ContactListParty"
const REQUEST = "mantle.marketing.contact.SubscriptionRequest"
const TOKEN = "mantle.marketing.contact.SubscriptionRequestToken"
const DELIVERY = "mantle.party.MessageDelivery"
const VERIFY = "MdsrcSubscriptionVerify"
const NOTICE = "MdsrcSubscriptionNotice"
const limits = {requestDays: 7, addressMails: 3}
const DAY = 86400000
const EMAIL = "CmtEmailAddress"
// the policy's template of each notice
const notices = {
    joined: {field: "noticeEmailTemplateId", subject: "You are subscribed"},
    left: {field: "unsubscribeNoticeEmailTemplateId", subject: "You are unsubscribed"}
}
// what became of the asking, kept on the request and shown where people are added
const askTexts = {
    ASKED: "Asked to confirm",
    ASK_CHANNEL: "A list of phone numbers has no confirmation message; its policy can let staff accept with evidence",
    ASK_NO_MESSAGE: "The list has no published confirmation message: choose one in its subscription policy",
    ASK_NO_PROFILE: "The organization has no ready sending profile for transactional email",
    ASK_NO_SITE: "The organization has no published site with a page to confirm on",
    ASK_SUPPRESSED: "Their address is suppressed",
    ASK_WITHDREW: "They left before, so only they can come back",
    ASK_STANDING: "Asked already, and the link still works",
    ASK_LIMIT: "Their address got its confirmation messages of today"
}

const {textOrNull: text, nowMillis: nowMs} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
const L = words => ec.l10n.localize(words)
const esc = value =>
    String(value ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[c])
const askText = code => (askTexts[code] ? L(askTexts[code]) : "")
// the same on its own, as a request or an import's row says it
const askLine = code => (askText(code) && !["ASKED", "ASK_STANDING"].includes(code) ? L("Not asked") + ". " : "") + askText(code)
const addressOf = contactMechId =>
    contactMechId ? one("mantle.party.contact.ContactMech", {contactMechId})?.infoString || "" : ""
const isSuppressed = (address, organizationPartyId) =>
    suppressions().suppressedOf("MdcEmail", [address], organizationPartyId).suppressed.length > 0

// A limit's count (the framework's attempt buckets, as the sign-in limits): whether this one is still allowed.
function allowed(key, limit, windowMillis) {
    return !!ec.service
        .sync()
        .throwOnError(true)
        .name("org.moqui.public.AccountServices.record#Attempt")
        .parameters({input: {key, limit, windowMillis}})
        .requireNewTransaction(true)
        .call().result.allowed
}
const addressKey = address => ec.user.singleUseCodeHash("mkt-address:" + address)
// one confirmation message more to an address, whoever asks for it
const mailAllowed = address => allowed("mkt-mail:" + addressKey(String(address).toLowerCase()), limits.addressMails, DAY)

// ===== what a message needs =====
// The organization's sending profile for these messages: a ready email profile for transactional mail (purpose transactional, or none
// set). A promotional profile never sends them (P7 review), so with none nothing is sent, and the readiness names the missing profile.
function profileFor(organizationPartyId) {
    return (
        Array.from(find("mantle.party.MessageSendingProfile", {organizationPartyId, channelEnumId: "MdcEmail"}).list())
            .filter(
                row =>
                    (!row.purposeEnumId || row.purposeEnumId === "MtpTransactional") &&
                    lib.active(row) &&
                    profiles().readinessOf(row).ready
            )
            .sort((a, b) => String(a.messageSendingProfileId).localeCompare(String(b.messageSendingProfileId)))[0] || null
    )
}
// The published content of a template a policy names: its EmailTemplate's Comms template of the organization, in use, with a published
// content. {template, content} or null.
function publishedOf(emailTemplateId, organizationPartyId) {
    const id = text(emailTemplateId)
    const template = id ? one("mantle.party.MessageTemplate", {emailTemplateId: id}) : null
    if (!template || template.organizationPartyId !== organizationPartyId || template.channelEnumId !== "MdcEmail") return null
    if (template.thruDate != null && ms(template.thruDate) <= nowMs()) return null
    const content = templates().currentOf(templates().contentsOf(template.messageTemplateId))
    return content ? {template, content} : null
}
const confirmationOf = (policy, organizationPartyId) => publishedOf(policy?.confirmEmailTemplateId, organizationPartyId)
// The site whose page confirms a request that names none: the one the policy offers the list on, else the first published site whose
// Marketing mount serves the organization.
function siteOf(policy, organizationPartyId) {
    const mounted = audiences()
        .offerSites(organizationPartyId)
        .map(site => site.siteId)
    return (
        mounted
            .filter(siteId => siteId === policy?.siteId)
            .concat(mounted)
            .find(
                siteId =>
                    one("mantle.public.PublicSite", {siteId})?.statusId === "PsiPublished" &&
                    !!apps().pageUrl(siteId, "marketing", "/VerifySubscription")
            ) || null
    )
}
const confirmationRequired = policy => policy?.confirmationRequired !== "N"
// Whether a list asks the people whom staff add to confirm, and what keeps it from doing so: {required, canAsk, askCode, reasonText}.
function askState(list, policy) {
    if (!confirmationRequired(policy)) return {required: false, canAsk: false, askCode: null, reasonText: ""}
    const organizationPartyId = list.ownerPartyId
    const askCode =
        (list.contactMechTypeEnumId || EMAIL) !== EMAIL
            ? "ASK_CHANNEL"
            : !confirmationOf(policy, organizationPartyId)
              ? "ASK_NO_MESSAGE"
              : !profileFor(organizationPartyId)
                ? "ASK_NO_PROFILE"
                : !siteOf(policy, organizationPartyId)
                  ? "ASK_NO_SITE"
                  : null
    return {required: true, canAsk: !askCode, askCode, reasonText: askText(askCode)}
}
// What a notice that is chosen lacks to be sent, in words, or "".
function noticeProblem(kind, list, policy) {
    const emailTemplateId = policy?.[notices[kind].field]
    if (!emailTemplateId) return ""
    if ((list.contactMechTypeEnumId || EMAIL) !== EMAIL) return L("Not sent: a list of phone numbers sends no notice")
    if (!publishedOf(emailTemplateId, list.ownerPartyId))
        return L("Not sent: the template is not a published message template of the organization")
    if (!profileFor(list.ownerPartyId))
        return L("Not sent: the organization has no ready sending profile for transactional email")
    return ""
}

// ===== the confirmation message =====
// Queue the verification message of a request's rows (a transactional delivery of the ledger): the deliveryId, or null when the
// organization has no ready transactional profile or the topics' policies no published confirmation. Its attempt runs on a service worker
// once the request commits (attempt#VerificationDelivery), never inside the request (P7 review): a request that sends and one that does
// not (a member already, a refusal, the mail limit) take the same time to answer. attempt false leaves it to the ledger's job.
function queueVerification(group, rowsOfGroup, organizationPartyId, address, {inTransaction = false, attempt = true} = {}) {
    const profile = profileFor(organizationPartyId)
    const confirmation = rowsOfGroup
        .map(row => confirmationOf(audiences().currentPolicy(row.contactListId), organizationPartyId))
        .find(Boolean)
    if (!profile || !confirmation) {
        ec.logger.warn(
            "Subscription request " +
                group +
                ": no verification sent, the organization " +
                organizationPartyId +
                " has " +
                (!profile ? "no ready transactional sending profile" : "no published confirmation template on the topics")
        )
        return null
    }
    const queued = call("mantle.party.MessageServices.queue#Delivery", {
        eventKey: "mkt-verify:" + group,
        sourceEnumId: VERIFY,
        recipientPartyId: rowsOfGroup[0].partyId,
        toAddress: address,
        channelEnumId: "MdcEmail",
        templateKey: confirmation.template.emailTemplateId,
        siteId: rowsOfGroup[0].siteId || null,
        organizationPartyId,
        sendingProfileId: profile.messageSendingProfileId,
        transactional: true,
        inTransaction
    })
    if (attempt && queued.deliveryId && queued.created)
        ec.service
            .special()
            .name("mantle.marketing.MarketingPortalServices.attempt#VerificationDelivery")
            .parameters({deliveryId: queued.deliveryId})
            .registerOnCommit()
    return queued.deliveryId || null
}
// Whether a person was asked to confirm this list and can still do so: a pending request whose link works, and whose message was not
// refused for good.
const standing = (contactListId, partyId) =>
    rows(REQUEST, {contactListId, partyId, statusId: "SrsPending"}).some(
        row =>
            row.verificationDeliveryId &&
            row.expireDate != null &&
            ms(row.expireDate) > nowMs() &&
            !["MdsFailed", "MdsSuppressed"].includes(
                one(DELIVERY, {messageDeliveryId: row.verificationDeliveryId})?.statusId ?? "MdsFailed"
            )
    )
// Ask the person of a pending request that staff filed (MarketingAudiences.js fileOne, in its transaction): what became of it, an askTexts
// code, or null when the list has nobody confirm. again: a person named them, so a link that still works does not keep them from it.
function ask({list, policy, subscriptionRequestId, partyId, address, suppressed, withdrew, again = false, attempt = false}) {
    const state = askState(list, policy)
    if (!state.required) return null
    const askCode =
        state.askCode ||
        (suppressed ? "ASK_SUPPRESSED" : null) ||
        (withdrew ? "ASK_WITHDREW" : null) ||
        (!again && standing(list.contactListId, partyId) ? "ASK_STANDING" : null) ||
        (!mailAllowed(address) ? "ASK_LIMIT" : null) ||
        "ASKED"
    const changes = {subscriptionRequestId, askCode}
    if (askCode === "ASKED") {
        const siteId = siteOf(policy, list.ownerPartyId)
        Object.assign(changes, {
            requestGroupId: subscriptionRequestId,
            siteId,
            expireDate: new Date(nowMs() + limits.requestDays * DAY)
        })
        changes.verificationDeliveryId = queueVerification(
            subscriptionRequestId,
            [{contactListId: list.contactListId, partyId, siteId}],
            list.ownerPartyId,
            address,
            {inTransaction: true, attempt}
        )
    }
    uncheckedCall("update#" + REQUEST, changes)
    return askCode
}
// attempt#VerificationDelivery (after a request commits, on a service worker): one attempt of a verification delivery; a later
// one is the ledger's job (run#Deliveries). Any other delivery is left alone.
function attemptVerification(p) {
    const delivery = one(DELIVERY, {messageDeliveryId: text(p.deliveryId)})
    if (!delivery || delivery.sourceEnumId !== VERIFY) return {}
    ec.message.pushErrors()
    try {
        ec.service
            .sync()
            .name("mantle.party.MessageServices.attempt#Delivery")
            .parameters({deliveryId: delivery.messageDeliveryId})
            .disableAuthz()
            .requireNewTransaction(true)
            .call()
        if (ec.message.hasError())
            ec.logger.error(
                "Verification delivery " + delivery.messageDeliveryId + " attempt failed: " + ec.message.getErrorsString()
            )
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
    }
    return {}
}
// Why a person whom staff added is not written to any more, or null: their address blocked, their place on the list no longer waiting
// (they left, or were accepted), or a withdrawal since.
function stopped(row, address) {
    const list = one(LIST, {contactListId: row.contactListId})
    if (!list || audiences().archived(list)) return "The list is archived"
    if (isSuppressed(address, list.ownerPartyId)) return "The address is suppressed"
    const member = Array.from(
        find(CLP, {contactListId: row.contactListId, partyId: row.partyId})
            .conditionDate("fromDate", "thruDate", ec.user.nowTimestamp)
            .orderBy("-fromDate")
            .list()
    )[0]
    if (member?.statusId !== "CLPT_PENDING") return "The person no longer waits on the list"
    if (audiences().withdrawalOf(list, audiences().currentPolicy(list.contactListId), row.partyId, row.contactMechId).withdrew)
        return "The person withdrew"
    return null
}
// build#VerificationDelivery (the ledger's source, before each attempt): the confirmation template's content (its declared
// variables' fallbacks and the topics' names; nothing the visitor typed), with the confirmation link this attempt makes; a
// request decided or expired is suppressed, and so is one of a person whom staff added and who may not be asked any more.
function buildVerification(p) {
    const delivery = one(DELIVERY, {messageDeliveryId: text(p.deliveryId)})
    const group = delivery ? String(delivery.eventKey || "").replace(/^mkt-verify:/, "") : null
    const rowsOfGroup = group ? rows(REQUEST, {requestGroupId: group}) : []
    if (!rowsOfGroup.length) return {suppress: "The subscription request is gone"}
    const first = rowsOfGroup[0]
    if (first.expireDate != null && ms(first.expireDate) <= nowMs()) return {suppress: "The subscription request expired"}
    const pending = rowsOfGroup.filter(row => row.statusId === "SrsPending")
    if (!pending.length) return {suppress: "The subscription request is decided"}
    const suppress = first.requestKindEnumId === "SrkPublic" ? null : stopped(first, delivery.toAddress)
    if (suppress) return {suppress}
    const template = one("mantle.party.MessageTemplate", {emailTemplateId: delivery.templateKey})
    const content = template ? templates().currentOf(templates().contentsOf(template.messageTemplateId)) : null
    if (!template || template.organizationPartyId !== delivery.organizationPartyId || !content)
        return {suppress: "The confirmation template is not published"}
    const names = pending.map(row => one(LIST, {contactListId: row.contactListId})?.contactListName || row.contactListId)
    const rendered = templates().render(content, {listName: names.join(", ")})
    const token = ec.user.randomString(40).replace(/[^A-Za-z0-9_-]/g, "")
    // of the request being delivered, whoever's call this is
    uncheckedCall("create#" + TOKEN, {
        tokenHash: ec.user.singleUseCodeHash(token),
        requestGroupId: group,
        createdDate: ec.user.nowTimestamp,
        thruDate: first.expireDate || null
    })
    const url = apps().pageUrl(first.siteId, "marketing", "/VerifySubscription?token=" + encodeURIComponent(token))
    if (!url) return {suppress: "The site has no Marketing page to confirm on"}
    return withLink(rendered, {
        subject: L("Please confirm your subscription"),
        url,
        label: L("Confirm my subscription"),
        note: L("The link opens a page where you confirm; opening it alone changes nothing.")
    })
}
// A rendered template with a link after it, in both of its forms.
function withLink(rendered, {subject, url, label, note = ""}) {
    const small = note ? "<p><small>" + esc(note) + "</small></p>" : ""
    return {
        bodyParameters: {},
        subject: rendered.subject || subject,
        body: (rendered.body || "") + '<p><a href="' + esc(url) + '">' + esc(label) + "</a></p>" + small,
        bodyText: plainOf(rendered) + "\n\n" + label + ": " + url + "\n"
    }
}
const plainOf = rendered => (rendered.bodyText || StringUtilities.stripTags(String(rendered.body || ""))).trim()

// ===== the notices =====
// A membership that changed tells its person once the change commits, when the policy names a template for it: changes, each
// {contactListPartyId, contactListId, partyId, contactMechId}, all joined or all left. What goes wrong here is logged and holds up nothing.
function tellLater(kind, changes) {
    if (!changes.length) return
    try {
        ec.service
            .special()
            .name("mantle.marketing.AudienceServices.queue#MembershipNotices")
            .parameters({kind, changes, changedMillis: nowMs()})
            .registerOnCommit()
    } catch (error) {
        ec.logger.error("Notice of " + changes.length + " list memberships (" + kind + ") was not asked for: " + error.message)
    }
}
// The same for one who has just joined by a service of the lists (join#ContactList, add#ContactListParty).
function tellJoined(contactListId, partyId) {
    if (!audiences().currentPolicy(contactListId)?.noticeEmailTemplateId) return
    const member = lib.rowInEffect(rows(CLP, {contactListId, partyId}))
    if (member) tellLater("joined", [changeOf(member)])
}
// And for one whose membership ended by a service of the lists (end#ContactListParty), who was on the list.
function tellEnded(member) {
    if (!["CLPT_ACCEPTED", "CLPT_IN_USE"].includes(member.statusId)) return
    if (audiences().currentPolicy(member.contactListId)?.unsubscribeNoticeEmailTemplateId) tellLater("left", [changeOf(member)])
}
const changeOf = member => ({
    contactListPartyId: member.contactListPartyId,
    contactListId: member.contactListId,
    partyId: member.partyId,
    contactMechId: member.preferredContactMechId || null
})
// Whether a person is on a list now, not waiting for it and not gone from it.
const onList = (contactListId, partyId) =>
    ["CLPT_ACCEPTED", "CLPT_IN_USE"].includes(lib.rowInEffect(rows(CLP, {contactListId, partyId}))?.statusId)
// queue#MembershipNotices (after the change commits, on a service worker): one delivery for each template, sent by the ledger's job.
function queueNotices(p) {
    const notice = notices[p.kind]
    if (!notice) throw new Error("Unknown list notice " + p.kind)
    const byTemplate = new Map()
    for (const change of Array.from(p.changes || [])) {
        const list = one(LIST, {contactListId: change.contactListId})
        const policy = list ? audiences().currentPolicy(list.contactListId) : null
        const emailTemplateId = policy?.[notice.field]
        if (!emailTemplateId) continue
        const problem = noticeProblem(p.kind, list, policy)
        if (problem) {
            ec.logger.warn("List " + list.contactListId + " notice (" + p.kind + "): " + problem)
            continue
        }
        if (!byTemplate.has(emailTemplateId)) byTemplate.set(emailTemplateId, {list, policy, changes: []})
        byTemplate.get(emailTemplateId).changes.push(change)
    }
    let queuedCount = 0
    for (const [emailTemplateId, {list, policy, changes}] of byTemplate) {
        const {partyId, contactMechId} = changes[0]
        const organizationPartyId = list.ownerPartyId
        const named = contactMechId ? audiences().destinationOf(partyId, EMAIL, contactMechId) : null
        const address = (named || audiences().destinationOf(partyId, EMAIL, null))?.infoString
        if (!address || isSuppressed(address, organizationPartyId)) continue
        const queued = call("mantle.party.MessageServices.queue#Delivery", {
            eventKey: "mkt-notice:" + p.kind + ":" + changes[0].contactListPartyId + ":" + p.changedMillis,
            sourceEnumId: NOTICE,
            recipientPartyId: partyId,
            toAddress: address,
            channelEnumId: "MdcEmail",
            templateKey: emailTemplateId,
            siteId: siteOf(policy, organizationPartyId),
            organizationPartyId,
            sendingProfileId: profileFor(organizationPartyId).messageSendingProfileId,
            transactional: true,
            bodyParameters: {kind: p.kind, contactListPartyIds: changes.map(change => change.contactListPartyId).join(",")}
        })
        if (queued.created) queuedCount++
    }
    return {queuedCount}
}
// build#MembershipNotice (the ledger's source, before each attempt): the notice template's content with the names of the lists it is still
// true of, and for a new member the link that leaves again, on a site with email preferences.
function buildNotice(p) {
    const delivery = one(DELIVERY, {messageDeliveryId: text(p.deliveryId)})
    const saved = lib.json(delivery?.parametersJson, {}) || {}
    const notice = notices[saved.kind]
    if (!notice) return {suppress: "The notice is gone"}
    if (isSuppressed(delivery.toAddress, delivery.organizationPartyId)) return {suppress: "The address is suppressed"}
    const members = String(saved.contactListPartyIds || "")
        .split(",")
        .map(contactListPartyId => one(CLP, {contactListPartyId}))
        .filter(row => row && onList(row.contactListId, row.partyId) === (saved.kind === "joined"))
    if (!members.length) return {suppress: "The membership changed since"}
    const published = publishedOf(delivery.templateKey, delivery.organizationPartyId)
    if (!published) return {suppress: "The notice's template is not published"}
    const listName = members
        .map(row => one(LIST, {contactListId: row.contactListId})?.contactListName || row.contactListId)
        .join(", ")
    const rendered = templates().render(published.content, {listName})
    if (saved.kind === "joined" && delivery.siteId && apps().mount(delivery.siteId, "account")) {
        const link = call("mantle.party.ConsentServices.create#UnsubscribeToken", {
            contactListId: members[0].contactListId,
            partyId: delivery.recipientPartyId,
            contactMechId: members[0].preferredContactMechId || null,
            siteId: delivery.siteId
        })
        return withLink(rendered, {subject: L(notice.subject), url: link.unsubscribeUrl, label: L("Unsubscribe")})
    }
    return {
        bodyParameters: {},
        subject: rendered.subject || L(notice.subject),
        body: rendered.body || "",
        bodyText: plainOf(rendered)
    }
}

const operations = {queueNotices, buildNotice}
;({
    limits,
    allowed,
    addressKey,
    mailAllowed,
    profileFor,
    confirmationOf,
    confirmationRequired,
    askState,
    askText,
    askLine,
    noticeProblem,
    queueVerification,
    attemptVerification,
    buildVerification,
    ask,
    tellLater,
    tellJoined,
    tellEnded,
    execute(op, parameters) {
        if (!Object.hasOwn(operations, op)) throw new Error("Unknown list message operation " + op)
        const wasDisabled = ec.artifactExecution.disableAuthz()
        try {
            return operations[op](parameters || {})
        } finally {
            if (!wasDisabled) ec.artifactExecution.enableAuthz()
        }
    }
})
