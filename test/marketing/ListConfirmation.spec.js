// Who confirms for a mailing list, and what the list writes to its people (MarketingAudiences.js, SubscriptionMessages.js;
// mantle.marketing.AudienceServices): people whom staff add are asked by the list's confirmation message and accept with its link, also
// for a list that is offered nowhere; staff accept nobody there, one by one or by an import; nobody who withdrew or is suppressed is
// written to; a list that cannot ask leaves them pending and says why; the messages of many wait for the ledger's job. The notices of
// joining and leaving go out once for each change when the policy names a template. Who left by the lists' own service withdrew as well and
// is asked no more, until they ask to join again themselves; one confirmation answers every request that still waits. Nothing is sent:
// the queue is asserted, and the one message attempted at once is captured. Standalone: a spec-local organization, users, site, lists,
// relay, profile and templates.
// Run: ./moq test mr-mantle --spec ListConfirmation
const lib = ec.resource.script("component://mr-mantle/test/marketing/MarketingSpecLib.js")
const {make, row, rows, run, system, organization, user, as, staffAccept} = lib
const capture = ec.factory.getTool("MailCapture")
const L = "mantle.marketing.AudienceServices."
const CONSENT = "mantle.party.ConsentServices."
const P = "mantle.marketing.MarketingPortalServices."
const CLP = "mantle.marketing.contact.ContactListParty"
const REQUEST = "mantle.marketing.contact.SubscriptionRequest"
const POLICY = "mantle.marketing.contact.ContactListPolicy"
const D = "mantle.party.MessageDelivery"
const LISTS = "mantle.marketing.ContactListServices."
const END = LISTS + "end#ContactListParty"
const CLASSIFY = "mantle.marketing.SegmentServices.classify#Recipients"
const prefix = "MKCF"
const org = prefix + "_ORG",
    site = prefix + "_SITE"
// asks (each confirms, offered nowhere), mute (each confirms, no message chosen), open and other (staff accept, both notices), bare (staff
// accept, no notice)
const list = Object.fromEntries(["asks", "mute", "open", "other", "bare"].map(key => [key, prefix + "_" + key.toUpperCase()]))
const users = {}
const dayMs = 86400000
const ago = days => new Date(Date.now() - days * dayMs)
const settle = () => ec.factory.waitWorkerPoolEmpty(50)
const id = name => prefix + "_" + name.toUpperCase()
const addressOf = name => name.toLowerCase() + "@mkcf.example.test"
const statusOf = (key, name) =>
    rows(CLP, {contactListId: list[key], partyId: id(name)}).sort((a, b) => Number(b.fromDate) - Number(a.fromDate))[0]
        ?.statusId ?? null
const deliveries = (name, sourceEnumId) => (settle(), rows(D, {recipientPartyId: id(name), sourceEnumId}))
const asked = name => deliveries(name, "MdsrcSubscriptionVerify")
const told = name =>
    deliveries(name, "MdsrcSubscriptionNotice")
        .map(delivery => delivery.eventKey.split(":")[1])
        .sort()
        .join()
const askCodes = out => Array.from(out.results || []).map(result => result.outcome + ":" + (result.askCode || ""))
const add = (key, names, fields = {}) =>
    as(users.consent, L + "request#Subscriptions", {
        contactListId: list[key],
        partyIdList: names.map(id),
        sourceEnumId: "PcsForm",
        evidenceText: "Signed the sheet at the fair",
        ...fields
    })
const leave = (key, name, fields = {}) =>
    system(() =>
        run(CONSENT + "unsubscribe#ContactListParty", {contactListId: list[key], partyId: id(name), confirmed: true, ...fields})
    )
// the tokens of the links in the messages sent to a person, in the order they went out
const linksTo = name =>
    Array.from(capture.getMessages())
        .filter(message => Array.from(message.toList || []).includes(addressOf(name)))
        .map(message => /VerifySubscription\?token=([A-Za-z0-9_-]+)/.exec(String(message.body || ""))?.[1])
const built = delivery => system(() => run(P + "build#VerificationDelivery", {deliveryId: delivery.messageDeliveryId}))

function template(name, contentLocation) {
    make("moqui.basic.email.EmailTemplate", {
        emailTemplateId: prefix + name,
        emailServerId: prefix + "_RELAY",
        fromAddress: "hello@mkcf.example.test",
        subject: ""
    })
    make("mantle.party.MessageTemplate", {
        messageTemplateId: prefix + name,
        organizationPartyId: org,
        templateName: "Spec" + name,
        channelEnumId: "MdcEmail",
        purposeEnumId: "MtpTransactional",
        localeId: "en",
        emailTemplateId: prefix + name,
        fromDate: ago(30)
    })
    if (contentLocation)
        make("mantle.party.MessageTemplateContent", {
            messageTemplateId: prefix + name,
            contentSeqId: "001",
            subject: "About ${listName}",
            bodyLocation: contentLocation,
            variablesJson: JSON.stringify([
                {name: "firstName", label: "First name", fallback: "there", required: false},
                {name: "listName", label: "List", fallback: "our news", required: false}
            ]),
            fromDate: ago(20)
        })
}

spec({
    setupSpec() {
        capture.enable()
        system(() => {
            organization(org, "Confirming")
            users.consent = user(
                prefix,
                "consent",
                [org],
                ["MARKETING_AUDIENCE_VIEW", "MARKETING_AUDIENCE_EDIT", "MARKETING_CONSENT_EDIT", "MARKETING_AUDIENCE_IMPORT"]
            )
            users.joiner = user(prefix, "joiner", [org], [])
            const own = [LISTS + "join#ContactList", LISTS + "leave#ContactList"]
            const {services} = ec.resource.script("component://mr-mantle/test/ServiceGrants.js")
            services(users.consent, [END, LISTS + "add#ContactListParty", CLASSIFY, ...own], [])
            services(users.joiner, own, [])
            make("mantle.public.PublicSite", {
                siteId: site,
                ownerPartyId: org,
                name: "Confirming site",
                statusId: "PsiPublished",
                registrationModeEnumId: "PrmClosed",
                locale: "en",
                timeZone: "UTC",
                policyRevision: 1,
                generation: 1
            })
            make("mantle.public.PublicSiteHost", {hostname: "mkcf.example.test", siteId: site, canonical: "Y"})
            make("mantle.public.PublicSiteApp", {
                siteId: site,
                appMountId: "marketing",
                appCode: "marketing",
                pathPrefix: "/marketing",
                disabled: "N",
                targetId: org
            })
            make("moqui.basic.email.EmailServer", {
                emailServerId: prefix + "_RELAY",
                smtpHost: "relay.mkcf.example.test",
                smtpPort: "9"
            })
            make("moqui.basic.email.EmailAccount", {
                emailAccountId: prefix + "_BOUNCES",
                accountKindEnumId: "EakHosted",
                emailAddress: "bounces@bounce.mkcf.example.test",
                statusId: "EasActive"
            })
            make("mantle.party.MessageSendingProfile", {
                messageSendingProfileId: prefix + "_PROFILE",
                organizationPartyId: org,
                profileName: "Notices",
                channelEnumId: "MdcEmail",
                emailServerId: prefix + "_RELAY",
                fromAddress: "hello@mkcf.example.test",
                purposeEnumId: "MtpTransactional",
                trackingPolicyEnumId: "MtrNone",
                bounceDomain: "bounce.mkcf.example.test",
                fromDate: ago(30)
            })
            const body = "component://mr-mantle/test/marketing/SubscriptionConfirmation.html.fancy-locked"
            template("_CONFIRM", body)
            template("_WELCOME", body)
            template("_GOODBYE", body)
            template("_DRAFT", null)
            for (const [key, contactListId] of Object.entries(list))
                make("mantle.marketing.contact.ContactList", {
                    contactListId,
                    contactListName: "List " + key,
                    contactListTypeEnumId: "NEWSLETTER",
                    contactMechTypeEnumId: "CmtEmailAddress",
                    ownerPartyId: org
                })
            // no value counts as on
            make(POLICY, {contactListId: list.asks, fromDate: ago(10), confirmEmailTemplateId: prefix + "_CONFIRM"})
            for (const key of ["open", "other"])
                staffAccept(list[key], {
                    noticeEmailTemplateId: prefix + "_WELCOME",
                    unsubscribeNoticeEmailTemplateId: prefix + "_GOODBYE"
                })
            staffAccept(list.bare)
            for (const name of ["Ana", "Ben", "Cyd", "Dee", "Eve", "Fay", "Gus", "Hal", "Ivy"]) {
                make("mantle.party.Party", {partyId: id(name), partyTypeEnumId: "PtyPerson"})
                make("mantle.party.Person", {partyId: id(name), firstName: name, lastName: "Confirmspec"})
                make("mantle.party.contact.ContactMech", {
                    contactMechId: id(name) + "_EM",
                    contactMechTypeEnumId: "CmtEmailAddress",
                    infoString: addressOf(name)
                })
                make("mantle.party.contact.PartyContactMech", {
                    partyId: id(name),
                    contactMechId: id(name) + "_EM",
                    contactMechPurposeId: "EmailPrimary",
                    fromDate: ago(30)
                })
            }
            // the joiner agreed to marketing mail
            run("mantle.party.ContactServices.create#EmailAddress", {
                partyId: users.joiner,
                emailAddress: addressOf("joiner"),
                contactMechPurposeId: "EmailPrimary"
            })
            run(CONSENT + "record#PartyConsent", {
                partyId: users.joiner,
                purposeEnumId: "PcpMarketingEmail",
                statusId: "PconGranted",
                sourceEnumId: "PcsForm",
                evidenceText: "Spec"
            })
            // Cyd's address complained; Dee left the list long ago, with only the membership to say so
            for (const name of ["Cyd", "Gus"])
                make("mantle.party.MessageSuppression", {
                    channelEnumId: "MdcEmail",
                    destinationKey: addressOf(name),
                    reasonEnumId: "MsrComplaint",
                    evidenceText: "Spec",
                    fromDate: ago(3)
                })
            make(CLP, {
                contactListId: list.asks,
                partyId: id("Dee"),
                fromDate: ago(20),
                statusId: "CLPT_UNSUBSCRIBED",
                preferredContactMechId: id("Dee") + "_EM"
            })
        })
    },
    cleanupSpec() {
        capture.reset()
        login("john.doe")
    }
})

feature("a person whom staff add is asked at once and confirms by the link, on a list offered nowhere; staff accept nobody", {
    when() {
        capture.clear()
        const out = add("asks", ["Ana"])
        const delivery = asked("Ana")[0]
        const token = linksTo("Ana")[0]
        const member = as(users.consent, L + "get#Member", {contactListId: list.asks, partyId: id("Ana")})
        const byStaff = add("asks", ["Ana"], {accept: true})
        const waiting = statusOf("asks", "Ana")
        const confirmed = system(() =>
            run(P + "verify#Subscription", {input: {siteId: site, token, operationId: prefix + "confirm1"}})
        ).result
        const grant = rows("mantle.party.PartyConsent", {partyId: id("Ana"), contactListId: list.asks})[0]
        return {out, delivery, member, byStaff, waiting, confirmed, grant, acceptedStays: add("asks", ["Ana"])}
    },
    then(r) {
        askCodes(r.out) == ["pending:ASKED"] && r.out.askedCount == 1 && r.out.notAskedCount == 0
        r.delivery.toAddress == addressOf("Ana") && r.delivery.transactional == "Y"
        r.member.capabilities.canConfirm == false && r.member.capabilities.canAsk == true
        r.byStaff.refusal.includes("CONFIRMATION_REQUIRED") && r.byStaff.refusal.includes("confirmation message")
        r.waiting == "CLPT_PENDING"
        r.confirmed.state == "confirmed"
        statusOf("asks", "Ana") == "CLPT_ACCEPTED"
        r.grant.statusId == "PconGranted" && r.grant.sourceEnumId == "PcsEmailLink"
        Array.from(r.acceptedStays.results)[0].reasonCode == "ALREADY_MEMBER"
        asked("Ana").length == 1
    }
})

feature(
    "of several added, who withdrew or is suppressed is not asked; the rest wait for the job, are not asked twice, three times at most",
    {
        when() {
            const out = add("asks", ["Ben", "Cyd", "Dee"])
            const queued = asked("Ben")
            const again = add("asks", ["Ben", "Cyd", "Dee"])
            const ask = name => as(users.consent, L + "ask#Subscription", {contactListId: list.asks, partyId: id(name)})
            const byName = [ask("Ben"), ask("Ben"), ask("Ben")]
            const mute = add("mute", ["Ben"])
            return {
                out,
                queued,
                again,
                byName,
                others: [ask("Cyd"), ask("Dee")],
                mute,
                muteAsking: as(users.consent, L + "get#List", {contactListId: list.mute}).asking,
                request: row(REQUEST, {subscriptionRequestId: Array.from(out.results)[0].subscriptionRequestId})
            }
        },
        then(r) {
            askCodes(r.out) == ["pending:ASKED", "pending:ASK_SUPPRESSED", "pending:ASK_WITHDREW"]
            r.out.askedCount == 1 && r.out.notAskedCount == 2 && r.out.notAskedText.includes("suppressed")
            // kept with the request, for seven days, and left to the ledger's job
            r.queued.length == 1 && r.queued[0].statusId == "MdsQueued" && !r.queued[0].attemptCount
            r.request.verificationDeliveryId == r.queued[0].messageDeliveryId && r.request.siteId == site
            Math.round((Number(r.request.expireDate) - Date.now()) / dayMs) == 7
            askCodes(r.again) == ["existing:ASK_STANDING", "existing:ASK_SUPPRESSED", "existing:ASK_WITHDREW"]
            r.byName.map(out => out.refusal == "") == [true, true, false] && r.byName[2].refusal.includes("ASK_LIMIT")
            asked("Ben").length == 3
            r.others.every(out => out.refusal != "")
            asked("Cyd").length == 0 && asked("Dee").length == 0
            askCodes(r.mute) == ["pending:ASK_NO_MESSAGE"] && statusOf("mute", "Ben") == "CLPT_PENDING"
            r.muteAsking.required && !r.muteAsking.canAsk && r.muteAsking.reasonText.includes("confirmation message")
        }
    }
)

feature("a message still in the queue is stopped when its person withdraws or their address is suppressed", {
    when() {
        add("asks", ["Eve", "Fay"])
        const [eve, fay] = ["Eve", "Fay"].map(name => asked(name)[0])
        leave("asks", "Eve")
        system(() =>
            make("mantle.party.MessageSuppression", {
                channelEnumId: "MdcEmail",
                destinationKey: addressOf("Fay"),
                reasonEnumId: "MsrComplaint",
                evidenceText: "Spec",
                fromDate: ago(0)
            })
        )
        return {eve: built(eve), fay: built(fay)}
    },
    then({eve, fay}) {
        !!eve.suppress && !eve.body
        !!fay.suppress && !fay.body
        // she never confirmed: nothing tells her that she left
        told("Eve") == ""
    }
})

feature(
    "an import takes no acceptance for a list whose people confirm, not even one previewed before; it asks each through the queue",
    {
        when() {
            const file = "First Name,Last Name,Email\nIda,Fair,ida@mkcf.example.test\nJon,Fair,jon@mkcf.example.test\n"
            const evidence = {
                fileName: "fair.csv",
                sourceEnumId: "PcsForm",
                evidenceText: "The fair's sheet",
                evidenceDate: ago(2)
            }
            const preview = (key, fields) =>
                as(users.consent, L + "preview#AudienceImport", {
                    contactListId: list[key],
                    fileText: file,
                    ...evidence,
                    ...fields
                })
            const apply = staged =>
                as(users.consent, L + "apply#AudienceImport", {
                    audienceImportId: staged.audienceImportId,
                    expectedRevision: staged.revision
                })
            const refused = preview("asks", {accept: true})
            // previewed while staff might accept; then the list has each person confirm
            const early = preview("bare", {accept: true})
            const policy = rows(POLICY, {contactListId: list.bare})[0]
            system(() => run("update#" + POLICY, {contactListPolicyId: policy.contactListPolicyId, confirmationRequired: "Y"}))
            const late = apply(early)
            system(() => run("update#" + POLICY, {contactListPolicyId: policy.contactListPolicyId, confirmationRequired: "N"}))
            capture.clear()
            const applied = apply(preview("asks", {}))
            settle()
            const queued = rows(REQUEST, {contactListId: list.asks, requestKindEnumId: "SrkImport"}).map(request =>
                row(D, {messageDeliveryId: request.verificationDeliveryId})
            )
            return {refused, early, late, applied, queued, sent: capture.count()}
        },
        then(r) {
            r.refused.refusal.includes("CONFIRMATION_REQUIRED")
            r.early.refusal == "" && r.late.refusal.includes("CONFIRMATION_REQUIRED")
            rows(CLP, {contactListId: list.bare}).length == 0
            r.applied.pendingCount == 2 && r.applied.acceptedCount == 0 && r.applied.askedCount == 2
            r.queued.length == 2 && r.queued.every(delivery => delivery.statusId == "MdsQueued")
            r.sent == 0
        }
    }
)

feature(
    "the notices go once for each change, one for lists left together, never to a suppressed address, and hold up no unsubscribe",
    {
        when() {
            const accept = {accept: true}
            const joined = add("open", ["Hal", "Gus"], accept)
            add("open", ["Hal"], accept)
            const afterJoin = told("Hal")
            // the one there is before the next list has its own
            const [notice] = deliveries("Hal", "MdsrcSubscriptionNotice")
            add("other", ["Hal"], accept)
            add("bare", ["Hal"], accept)
            const text = system(() => run(L + "build#MembershipNotice", {deliveryId: notice.messageDeliveryId}))
            leave("bare", "Hal")
            const afterBare = told("Hal")
            leave(null, "Hal", {contactListId: null, allMarketing: true})
            const afterAll = told("Hal")
            const late = system(() => run(L + "build#MembershipNotice", {deliveryId: notice.messageDeliveryId}))
            leave("open", "Gus")
            // a template that is not published: the person is unsubscribed all the same
            system(() => {
                const policy = rows(POLICY, {contactListId: list.other})[0]
                run("update#" + POLICY, {
                    contactListPolicyId: policy.contactListPolicyId,
                    unsubscribeNoticeEmailTemplateId: prefix + "_DRAFT"
                })
            })
            add("other", ["Ana"], accept)
            leave("other", "Ana")
            // a membership ended by the lists' own service is a leaving too
            add("open", ["Ben"], accept)
            as(users.consent, END, {contactListId: list.open, partyId: id("Ben")})
            const detail = as(users.consent, L + "get#List", {contactListId: list.other})
            return {joined, afterJoin, notice, afterBare, afterAll, text, late, detail}
        },
        then(r) {
            r.joined.acceptedCount == 2
            r.afterJoin == "joined"
            r.afterBare == "joined,joined"
            r.notice.templateKey == prefix + "_WELCOME" && r.text.subject == "About List open" && !!r.text.body
            // two lists left at once, with one template
            r.afterAll == "joined,joined,left"
            r.late.suppress == "The membership changed since"
            statusOf("open", "Gus") == "CLPT_UNSUBSCRIBED" && told("Gus") == ""
            statusOf("other", "Ana") == "CLPT_UNSUBSCRIBED" && told("Ana") == "joined"
            told("Ben") == "joined,left"
            Array.from(r.detail.templates)
                .find(found => found.emailTypeEnumId == "CONT_UNSUB_NOT")
                .problemText.includes("not a published")
        }
    }
)

feature(
    "one confirmation answers the person's other requests of the list; who then leaves by the lists' own service is asked no more",
    {
        when() {
            const requests = () =>
                rows(REQUEST, {contactListId: list.asks, partyId: id("Ivy")})
                    .map(request => request.statusId + ":" + (request.reasonCode || ""))
                    .sort()
            add("asks", ["Ivy"])
            as(users.consent, L + "ask#Subscription", {contactListId: list.asks, partyId: id("Ivy")})
            const waiting = requests()
            settle()
            const links = linksTo("Ivy")
            system(() =>
                run(P + "verify#Subscription", {input: {siteId: site, token: links[1], operationId: prefix + "confirm2"}})
            )
            const confirmed = requests()
            // the message that came first still opens a page that says so
            const other = system(() => run(P + "get#SubscriptionRequest", {input: {siteId: site, token: links[0]}})).result
            const joined = statusOf("asks", "Ivy")
            as(users.consent, END, {contactListId: list.asks, partyId: id("Ivy")})
            const again = add("asks", ["Ivy"])
            const count = asked("Ivy").length
            // a colleague who leaves a list and joins it again by themselves is written to again
            system(() => run("update#mantle.marketing.contact.ContactList", {contactListId: list.open, isPublic: "Y"}))
            const own = action => as(users.consent, LISTS + action + "#ContactList", {contactListId: list.open}).refusal
            const acts = [own("join"), own("leave"), own("join")]
            const consents = rows("mantle.party.PartyConsent", {partyId: users.consent, contactListId: list.open})
                .sort((a, b) => Number(a.partyConsentId) - Number(b.partyConsentId))
                .map(consent => consent.statusId)
            return {waiting, confirmed, other, joined, again, count, acts, consents}
        },
        then(r) {
            r.waiting.join() == "SrsPending:,SrsPending:ALREADY_PENDING"
            r.confirmed.join() == "SrsAccepted:,SrsAccepted:ALREADY_MEMBER"
            r.other.state == "confirmed" && r.joined == "CLPT_ACCEPTED"
            askCodes(r.again).join() == "pending:ASK_WITHDREW"
            r.count == 2
            r.acts.join("") == "" && r.consents.join() == "PconWithdrawn,PconGranted"
        }
    }
)

feature(
    "who left a private list is written to again once they ask to join it and are accepted, not when they take the request back",
    {
        when() {
            const contactListId = list.other,
                partyId = users.joiner
            const refused = []
            const own = action => refused.push(as(partyId, LISTS + action + "#ContactList", {contactListId}).refusal)
            const accept = () => refused.push(as(users.consent, LISTS + "add#ContactListParty", {contactListId, partyId}).refusal)
            // the membership, what a send to the list makes of them, and the notices of having joined
            const now = () => {
                const [found] = as(users.consent, CLASSIFY, {contactListId, partyIdList: [partyId]}).recipientList
                const joins = deliveries("joiner", "MdsrcSubscriptionNotice").filter(
                    sent => sent.templateKey === prefix + "_WELCOME"
                )
                return [statusOf("other", "joiner"), found.reasonCode, joins.length].join(" ")
            }
            own("join")
            accept()
            own("leave")
            const left = now()
            own("join")
            const asks = now()
            accept()
            const accepted = now()
            own("leave")
            own("join")
            own("leave")
            // staff add them after that: they did not ask
            accept()
            return {refused, left, asks, accepted, added: now()}
        },
        then(r) {
            r.refused.join("") == ""
            r.left == "CLPT_ACCEPTED LIST_WITHDRAWN 1"
            r.asks == "CLPT_PENDING PENDING 1"
            r.accepted == "CLPT_ACCEPTED ELIGIBLE 2"
            r.added == "CLPT_ACCEPTED LIST_WITHDRAWN 3"
        }
    }
)
