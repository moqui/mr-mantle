// Marketing's campaigns (impl-marketing P2; design-marketing §3 Campaigns and CampaignDetail, §12, §14.1, §14.3;
// mantle.marketing.CampaignServices over MarketingCampaigns.js, MarketingCosts.js and MarketingPolicies.js): a campaign is made in an
// organization of the author's scope, organizationPartyId alone (no MarketingOrganization row, 12 #48), and another organization's
// author finds none of it; the native flow (start only with the approval of the current revision, completion refused with its
// pending work, cancellation); every write at the revision read; the organization's successor mirrored, refused once it has costs;
// a link to another organization's record refused; a cost manual or one Accounting line, never both, a line counted once and within
// its amount, read with Accounting's own permission and masked without it, corrected by reversal; duplication; a one-day campaign
// saved and approved; the policy at the
// revision read and the vocabulary; the lifecycle participant's moves. Standalone: spec-local organizations, users and records.
// Run: ./moq test mr-mantle --spec Campaigns
const lib = ec.resource.script("component://mr-mantle/test/marketing/MarketingSpecLib.js")
const {make, row, rows, system, organization, user, as, C, revisionOf, campaign} = lib
const prefix = "MKC"
const orgA = prefix + "_ORG_A",
    orgB = prefix + "_ORG_B"
const users = {}
const view = ["MARKETING_VIEW"]
const edit = ["MARKETING_VIEW", "MARKETING_CAMPAIGN_EDIT"]

spec({
    setupSpec() {
        system(() => {
            organization(orgA, "Campaigns A")
            organization(orgB, "Campaigns B")
            users.author = user(prefix, "author", [orgA], edit)
            users.finance = user(prefix, "finance", [orgA], edit.concat(["ACCOUNTING_VIEW"]))
            users.authorB = user(prefix, "authorB", [orgB], edit)
            // Marketing in every organization, Accounting in B's books only (P2 review)
            users.financeB = user(prefix, "financeB", [orgB], edit.concat(["ACCOUNTING_VIEW"]))
            ec.resource.script("component://mr-mantle/test/AreaGrants.js").grantArea(users.financeB, "MARKETING")
            users.reader = user(prefix, "reader", [orgA], view)
            users.configurer = user(prefix, "configurer", [orgA], ["MARKETING_VIEW", "MARKETING_CONFIGURE"])
            users.approver = user(prefix, "approver", [orgA], ["MARKETING_VIEW", "MARKETING_APPROVE"])
            users.operator = user(prefix, "operator", [], ["MARKETING_OWNER_CHANGE"])
            users.mate = user(prefix, "mate", [orgA], edit)
            make("mantle.marketing.contact.ContactList", {
                contactListId: prefix + "_LST_A",
                contactListName: "List A",
                contactListTypeEnumId: "NEWSLETTER",
                ownerPartyId: orgA
            })
            make("mantle.marketing.contact.ContactList", {
                contactListId: prefix + "_LST_B",
                contactListName: "List B",
                contactListTypeEnumId: "NEWSLETTER",
                ownerPartyId: orgB
            })
            make("mantle.marketing.contact.ContactList", {
                contactListId: prefix + "_MBX_A",
                contactListName: "Mailbox A",
                contactListTypeEnumId: "MAILBOX",
                ownerPartyId: orgA
            })
            // Accounting lines of A: a posted ledger debit of 300 and a bill's item of 200, both in USD
            make("mantle.ledger.transaction.AcctgTrans", {
                acctgTransId: prefix + "_AT",
                organizationPartyId: orgA,
                isPosted: "Y",
                amountUomId: "USD",
                transactionDate: new Date()
            })
            make("mantle.ledger.transaction.AcctgTransEntry", {
                acctgTransId: prefix + "_AT",
                acctgTransEntrySeqId: "01",
                debitCreditFlag: "D",
                amount: 300,
                description: "Print ads"
            })
            make("mantle.account.invoice.Invoice", {
                invoiceId: prefix + "_INV",
                invoiceTypeEnumId: "InvoiceSales",
                fromPartyId: orgB,
                toPartyId: orgA,
                statusId: "InvoiceIncoming",
                currencyUomId: "USD"
            })
            ec.resource.script("component://mr-mantle/service/mantle/account/InvoiceOrganizations.js").restore({
                invoiceId: prefix + "_INV", direction: "payable", statusId: "InvoiceReceived"
            })
            make("mantle.account.invoice.InvoiceItem", {
                invoiceId: prefix + "_INV",
                invoiceItemSeqId: "01",
                quantity: 1,
                amount: 200,
                description: "Banners"
            })
        })
    }
})

feature(
    "a campaign is made in the author's organization, the field alone with no organization row; another organization's author finds none of it",
    {
        when() {
            const id = campaign(users.author, orgA, {campaignName: "Spring launch"})
            const made = row("mantle.marketing.campaign.MarketingCampaign", {marketingCampaignId: id})
            const organizationRows = rows("mantle.marketing.campaign.MarketingCampaignParty", {
                marketingCampaignId: id,
                roleTypeId: "MarketingOrganization"
            })
            const managerRows = rows("mantle.marketing.campaign.MarketingCampaignParty", {
                marketingCampaignId: id,
                roleTypeId: "MarketingCampaignManager"
            })
            return {
                id,
                made,
                organizationRows,
                managerRows,
                otherOrganization: as(users.author, C + "create#Campaign", {organizationPartyId: orgB, campaignName: "Not mine"}),
                readerCreate: as(users.reader, C + "create#Campaign", {organizationPartyId: orgA, campaignName: "Reader's"}),
                readerGet: as(users.reader, C + "get#Campaign", {marketingCampaignId: id}),
                otherGet: as(users.authorB, C + "get#Campaign", {marketingCampaignId: id}),
                otherFind: as(users.authorB, C + "find#Campaigns", {text: "Spring launch"}),
                ownFind: as(users.reader, C + "find#Campaigns", {text: "spring LAUNCH"})
            }
        },
        then({
            id,
            made,
            organizationRows,
            managerRows,
            otherOrganization,
            readerCreate,
            readerGet,
            otherGet,
            otherFind,
            ownFind
        }) {
            made.organizationPartyId == orgA && made.statusId == "MKTG_CAMP_PLANNED" && made.campaignRevision == 1
            made.createdByUserId == users.author
            organizationRows.length == 0
            managerRows.length == 1 && managerRows[0].partyId == users.author
            otherOrganization.refusal.includes("ORGANIZATION_DENIED")
            readerCreate.refusal.includes("PERMISSION_DENIED")
            readerGet.refusal == "" && readerGet.campaign.organizationName == "Campaigns A"
            readerGet.capabilities.canEdit == false
            otherGet.refusal.includes("RECORD_UNAVAILABLE")
            otherFind.campaignList.length == 0
            ownFind.campaignList.map(found => found.marketingCampaignId).includes(id)
        }
    }
)

feature(
    "the native flow: start needs the current revision's approval, completion is refused with its pending work, cancellation ends it",
    {
        when() {
            const id = campaign(users.author, orgA, {campaignName: "Flow"})
            const step = (username, verb, extra = {}) =>
                as(
                    username,
                    C + verb + "#Campaign",
                    Object.assign({marketingCampaignId: id, expectedRevision: revisionOf(id).expectedRevision}, extra)
                )
            const startPlanned = step(users.author, "start")
            const completePlanned = step(users.author, "complete")
            // approved through the approval services
            as(users.author, C + "request#MarketingApproval", {targetId: id})
            as(users.approver, C + "decide#MarketingApproval", {
                targetId: id,
                targetRevision: revisionOf(id).targetRevision,
                decision: "approve"
            })
            const readerStart = step(users.reader, "start")
            const started = step(users.author, "start")
            // a child campaign still open is pending work
            const childId = campaign(users.author, orgA, {campaignName: "Flow child", parentCampaignId: id})
            const completeWithChild = step(users.author, "complete")
            as(users.author, C + "cancel#Campaign", {
                marketingCampaignId: childId,
                expectedRevision: revisionOf(childId).expectedRevision,
                reason: "Merged into the parent"
            })
            const completed = step(users.author, "complete")
            const cancelClosed = step(users.author, "cancel")
            return {
                startPlanned,
                completePlanned,
                readerStart,
                started,
                completeWithChild,
                completed,
                cancelClosed,
                child: revisionOf(childId).row,
                done: revisionOf(id).row
            }
        },
        then({startPlanned, completePlanned, readerStart, started, completeWithChild, completed, cancelClosed, child, done}) {
            startPlanned.refusal.includes("STATUS_INVALID")
            completePlanned.refusal.includes("STATUS_INVALID")
            readerStart.refusal.includes("PERMISSION_DENIED")
            started.refusal == "" && started.statusId == "MKTG_CAMP_INPROGRESS"
            completeWithChild.refusal.includes("PENDING_WORK") && completeWithChild.refusal.includes("1 open related campaigns")
            child.statusId == "MKTG_CAMP_CANCELLED"
            completed.refusal == "" && done.statusId == "MKTG_CAMP_COMPLETED"
            cancelClosed.refusal.includes("CAMPAIGN_CLOSED")
        }
    }
)

feature(
    "every write names the revision it read: none and a stale one are refused; a material change raises the approval revision",
    {
        when() {
            const id = campaign(users.author, orgA, {campaignName: "Revisions"})
            const read = revisionOf(id)
            const none = as(users.author, C + "store#Campaign", {marketingCampaignId: id, campaignSummary: "x"})
            const summary = as(users.author, C + "store#Campaign", {
                marketingCampaignId: id,
                expectedRevision: read.expectedRevision,
                campaignSummary: "Plan"
            })
            const stale = as(users.author, C + "store#Campaign", {
                marketingCampaignId: id,
                expectedRevision: read.expectedRevision,
                campaignSummary: "Late"
            })
            const afterSummary = revisionOf(id)
            const budget = as(users.author, C + "store#CampaignBudget", {
                marketingCampaignId: id,
                expectedRevision: afterSummary.expectedRevision,
                budgetedCost: "1500",
                explanation: "More print"
            })
            const otherStore = as(users.authorB, C + "store#Campaign", {
                marketingCampaignId: id,
                expectedRevision: revisionOf(id).expectedRevision,
                campaignSummary: "B"
            })
            return {none, summary, stale, afterSummary, budget, after: revisionOf(id), otherStore}
        },
        then({none, summary, stale, afterSummary, budget, after, otherStore}) {
            none.refusal.includes("REVISION_REQUIRED")
            summary.refusal == "" && summary.campaignRevision == 1
            stale.refusal.includes("STALE_REVISION")
            // a summary is no material change; the budget is
            afterSummary.targetRevision == 1
            budget.refusal == "" && budget.changed == true && after.targetRevision == 2
            after.row.budgetedCost.toNumber() == 1500
            otherStore.refusal.includes("RECORD_UNAVAILABLE")
        }
    }
)

// MKT-UI-002: a campaign's Through day is its last, so a one-day campaign's From and Through are the same day
feature("a one-day campaign, From and Through the same day, is saved and approved; one that ends before its start is refused", {
    when() {
        const day = days => ec.l10n.format(new Date(Date.now() + days * 86400000), "yyyy-MM-dd")
        const id = campaign(users.author, orgA, {campaignName: "One day", fromDate: day(2), thruDate: day(2)})
        const requested = as(users.author, C + "request#MarketingApproval", {targetId: id})
        const decided = as(users.approver, C + "decide#MarketingApproval", {
            targetId: id,
            targetRevision: revisionOf(id).targetRevision,
            decision: "approve"
        })
        const backwards = as(users.author, C + "create#Campaign", {
            organizationPartyId: orgA,
            campaignName: "Backwards",
            fromDate: day(3),
            thruDate: day(2),
            costUomId: "USD"
        })
        return {requested, decided, approved: revisionOf(id).row, backwards}
    },
    then({requested, decided, approved, backwards}) {
        requested.refusal == "" && decided.refusal == ""
        approved.statusId == "MKTG_CAMP_APPROVED"
        backwards.refusal.includes("DATES_INVALID")
    }
})

feature("the organization's successor is mirrored to organizationPartyId; a link of another organization's record is refused", {
    when() {
        system(() =>
            make("mantle.party.PartyRelationship", {
                fromPartyId: users.mate,
                toPartyId: orgB,
                relationshipTypeEnumId: "PrtAgent",
                toRoleTypeId: "OrgInternal",
                fromDate: 0
            })
        )
        // the author of both organizations moves a campaign of A to B
        system(() =>
            make("mantle.party.PartyRelationship", {
                fromPartyId: users.author,
                toPartyId: orgB,
                relationshipTypeEnumId: "PrtAgent",
                toRoleTypeId: "OrgInternal",
                fromDate: 0
            })
        )
        const id = campaign(users.author, orgA, {campaignName: "Moving"})
        const moved = as(users.author, C + "store#CampaignParty", {
            marketingCampaignId: id,
            expectedRevision: revisionOf(id).expectedRevision,
            roleTypeId: "MarketingOrganization",
            partyId: orgB
        })
        const after = revisionOf(id).row
        const organizationRows = rows("mantle.marketing.campaign.MarketingCampaignParty", {
            marketingCampaignId: id,
            roleTypeId: "MarketingOrganization"
        })
        const linked = as(users.author, C + "store#CampaignAssociation", {
            marketingCampaignId: id,
            associationKindEnumId: "CakList",
            sourceId: prefix + "_LST_B"
        })
        const foreign = as(users.author, C + "store#CampaignAssociation", {
            marketingCampaignId: id,
            associationKindEnumId: "CakList",
            sourceId: prefix + "_LST_A"
        })
        const mailbox = as(users.author, C + "store#CampaignAssociation", {
            marketingCampaignId: id,
            associationKindEnumId: "CakList",
            sourceId: prefix + "_MBX_A"
        })
        // a page is linked as campaign content (P14), never by association; an event is a registration event's (P16)
        const event = as(users.author, C + "store#CampaignAssociation", {
            marketingCampaignId: id,
            associationKindEnumId: "CakPage",
            sourceId: "X"
        })
        const back = as(users.author, C + "store#CampaignParty", {
            marketingCampaignId: id,
            expectedRevision: revisionOf(id).expectedRevision,
            roleTypeId: "MarketingOrganization",
            partyId: orgA
        })
        return {moved, after, organizationRows, linked, foreign, mailbox, event, back}
    },
    then({moved, after, organizationRows, linked, foreign, mailbox, event, back}) {
        moved.refusal == "" && after.organizationPartyId == orgB && after.campaignRevision == 2
        // the organization is the field alone (12 #48): no party row is written for it
        organizationRows.length == 0
        linked.refusal == "" && !!linked.campaignAssociationId
        foreign.refusal.includes("RECORD_UNAVAILABLE")
        mailbox.refusal.includes("RECORD_UNAVAILABLE")
        event.refusal.includes("KIND_UNAVAILABLE")
        // its links are B's: the organization stays
        back.refusal.includes("ORGANIZATION_IN_USE")
    }
})

feature(
    "a cost is manual or one Accounting line, counted once and within its amount, read with Accounting's permission and masked without it, corrected by reversal",
    {
        when() {
            const id = campaign(users.finance, orgA, {campaignName: "Costs"})
            const other = campaign(users.finance, orgA, {campaignName: "Costs too"})
            const cost = (username, fields, campaignId = id) =>
                as(username, C + "store#CampaignCost", Object.assign({marketingCampaignId: campaignId}, fields))
            const ledger = {acctgTransId: prefix + "_AT", acctgTransEntrySeqId: "01"}
            const both = cost(
                users.finance,
                Object.assign({costSourceEnumId: "CcsManual", amount: "10", description: "x"}, ledger)
            )
            const forbidden = cost(users.author, Object.assign({amount: "100"}, ledger))
            const linked = cost(users.finance, Object.assign({amount: "250", operationKey: prefix + "-K1"}, ledger))
            const retry = cost(users.finance, Object.assign({amount: "250", operationKey: prefix + "-K1"}, ledger))
            // M6: the key for another request (another amount) is refused
            const changed = cost(users.finance, Object.assign({amount: "240", operationKey: prefix + "-K1"}, ledger))
            const twice = cost(users.finance, Object.assign({amount: "10"}, ledger))
            const exceeds = cost(users.finance, Object.assign({amount: "60"}, ledger), other)
            const rest = cost(users.finance, Object.assign({amount: "50"}, ledger), other)
            const bill = cost(users.finance, {invoiceId: prefix + "_INV", invoiceItemSeqId: "01", amount: "200"})
            const manual = cost(users.author, {amount: "40", description: "Event booth"})
            const reversal = cost(users.author, {reversalOfCostId: manual.campaignCostId})
            const again = cost(users.author, {reversalOfCostId: manual.campaignCostId})
            const recount = cost(users.finance, Object.assign({amount: "250"}, ledger))
            // A's line is outside the books financeB reads, whatever their Marketing scope
            const outsideBooks = cost(users.financeB, Object.assign({amount: "1"}, ledger), other)
            return {
                outsideBooks,
                asFinanceB: as(users.financeB, C + "find#CampaignCosts", {marketingCampaignId: id}),
                both,
                forbidden,
                linked,
                retry,
                changed,
                twice,
                exceeds,
                rest,
                bill,
                manual,
                reversal,
                again,
                recount,
                actual: revisionOf(id).row.actualCost,
                asFinance: as(users.finance, C + "find#CampaignCosts", {marketingCampaignId: id}),
                asReader: as(users.reader, C + "find#CampaignCosts", {marketingCampaignId: id})
            }
        },
        then({
            outsideBooks,
            asFinanceB,
            both,
            forbidden,
            linked,
            retry,
            changed,
            twice,
            exceeds,
            rest,
            bill,
            manual,
            reversal,
            again,
            recount,
            actual,
            asFinance,
            asReader
        }) {
            both.refusal.includes("COST_SOURCE_INVALID")
            forbidden.refusal.includes("SOURCE_FORBIDDEN")
            linked.refusal == "" &&
                retry.refusal == "" &&
                retry.alreadyApplied == true &&
                retry.campaignCostId == linked.campaignCostId
            changed.refusal.includes("OPERATION_KEY_CONFLICT")
            twice.refusal.includes("SOURCE_ALREADY_COUNTED")
            // 250 of the line's 300 is the first campaign's: 60 more passes it, 50 does not
            exceeds.refusal.includes("ALLOCATION_EXCEEDS")
            rest.refusal == ""
            bill.refusal == ""
            manual.refusal == "" && reversal.refusal == "" && again.refusal.includes("ALREADY_REVERSED")
            // 250 + 200 + 40 - 40, the line counted once
            recount.refusal.includes("SOURCE_ALREADY_COUNTED")
            actual.toNumber() == 450
            asFinance.costs.length == 4 && asFinance.costs.some(found => found.description.includes("Print ads"))
            asReader.refusal == "" && asReader.summary.actualText.includes("450")
            asReader.costs
                .filter(found => found.costSourceEnumId != "CcsManual")
                .every(found => found.description == "An Accounting line")
            outsideBooks.refusal.includes("SOURCE_FORBIDDEN")
            asFinanceB.refusal == "" &&
                asFinanceB.costs
                    .filter(found => found.costSourceEnumId != "CcsManual")
                    .every(found => found.description == "An Accounting line" && found.sourceRef == "Not shown")
        }
    }
)

feature(
    "a campaign duplicates as a new planned campaign; the policy is stored at the revision read; the vocabulary offers each value once",
    {
        when() {
            const id = campaign(users.author, orgA, {campaignName: "Template"})
            as(users.author, C + "store#CampaignAssociation", {
                marketingCampaignId: id,
                associationKindEnumId: "CakList",
                sourceId: prefix + "_LST_A"
            })
            const copy = as(users.author, C + "duplicate#Campaign", {marketingCampaignId: id})
            const copyRow = copy.marketingCampaignId ? revisionOf(copy.marketingCampaignId).row : null
            const copyLinks = rows("mantle.marketing.campaign.CampaignAssociation", {
                marketingCampaignId: copy.marketingCampaignId
            })
            const first = as(users.configurer, C + "store#MarketingPolicy", {
                organizationPartyId: orgA,
                currencyUomId: "USD",
                selfApprovalAllowed: "N"
            })
            const stale = as(users.configurer, C + "store#MarketingPolicy", {organizationPartyId: orgA, currencyUomId: "EUR"})
            const noCurrency = as(users.configurer, C + "store#MarketingPolicy", {
                organizationPartyId: orgA,
                currencyUomId: "OTH_ea",
                expectedPolicyId: first.marketingPolicyId
            })
            const preview = as(users.configurer, C + "preview#MarketingPolicy", {
                organizationPartyId: orgA,
                selfApprovalAllowed: "Y"
            })
            // P15 review: the test addresses and tracking hosts are store#MarketingPolicy's parameters (P8 had testAddresses on
            // store#CampaignBudget, so Campaign defaults dropped them)
            const second = as(users.configurer, C + "store#MarketingPolicy", {
                organizationPartyId: orgA,
                currencyUomId: "EUR",
                testAddresses: "tester@mkc.example.test",
                trackingDomains: "Partner.Example.test",
                changeReason: "Billing in euros",
                expectedPolicyId: first.marketingPolicyId
            })
            const policy = as(users.configurer, C + "get#MarketingPolicy", {organizationPartyId: orgA})
            const third = as(users.configurer, C + "store#MarketingPolicy", {
                organizationPartyId: orgA,
                testAddresses: "",
                audienceLimit: 50,
                expectedPolicyId: second.marketingPolicyId
            })
            const thirdPolicy = as(users.configurer, C + "get#MarketingPolicy", {organizationPartyId: orgA}).policy
            const authorPolicy = as(users.author, C + "get#MarketingPolicy", {organizationPartyId: orgA})
            const vocabulary = as(users.configurer, C + "store#Vocabulary", {
                organizationPartyId: orgA,
                vocabularyKindEnumId: "MvkUtmSource",
                vocabularyCode: "Newsletter",
                label: "Newsletter"
            })
            const taken = as(users.configurer, C + "store#Vocabulary", {
                organizationPartyId: orgA,
                vocabularyKindEnumId: "MvkUtmSource",
                vocabularyCode: "newsletter"
            })
            const badEnum = as(users.configurer, C + "store#Vocabulary", {
                organizationPartyId: orgA,
                vocabularyKindEnumId: "MvkListType",
                enumId: "MKC_NOT"
            })
            const offered = as(users.reader, C + "find#Vocabulary", {organizationPartyId: orgA})
            return {
                copy,
                copyRow,
                copyLinks,
                first,
                stale,
                noCurrency,
                preview,
                second,
                policy,
                third,
                thirdPolicy,
                authorPolicy,
                vocabulary,
                taken,
                badEnum,
                offered
            }
        },
        then({
            copy,
            copyRow,
            copyLinks,
            first,
            stale,
            noCurrency,
            preview,
            second,
            policy,
            third,
            thirdPolicy,
            authorPolicy,
            vocabulary,
            taken,
            badEnum,
            offered
        }) {
            copy.refusal == "" && copyRow.campaignName == "Copy of Template" && copyRow.statusId == "MKTG_CAMP_PLANNED"
            copyLinks.length == 1
            first.refusal == "" && stale.refusal.includes("STALE_REVISION")
            noCurrency.refusal.includes("CURRENCY_INVALID")
            preview.refusal == "" && preview.findings.some(found => found.kind == "selfApproval")
            policy.policy.changeReason == "Billing in euros" && policy.history[1].changeReason == ""
            second.refusal == "" && policy.policy.currencyUomId == "EUR" && policy.history.length == 2
            policy.policy.testAddresses == "tester@mkc.example.test" && policy.policy.trackingDomains == "partner.example.test"
            policy.history.filter(found => found.thruDateText).length == 1
            // a field not given stays, one given empty is cleared
            third.refusal == "" && thirdPolicy.currencyUomId == "EUR" && thirdPolicy.trackingDomains == "partner.example.test"
            thirdPolicy.testAddresses == "" && thirdPolicy.audienceLimit == 50
            authorPolicy.refusal.includes("PERMISSION_DENIED")
            vocabulary.refusal == "" && taken.refusal.includes("VALUE_TAKEN") && badEnum.refusal.includes("VALUE_INVALID")
            offered.vocabularyList.map(found => found.value).includes("newsletter")
        }
    }
)

feature("the lifecycle participant lists a user's open campaign roles to an owner-change holder and moves them to a colleague", {
    when() {
        const id = campaign(users.author, orgA, {campaignName: "Leaving"})
        const lookup = as(users.operator, C + "find#OwnedCampaignRoles", {userId: users.author})
        const readerLookup = as(users.reader, C + "find#OwnedCampaignRoles", {userId: users.author})
        const resourceId = rows("mantle.marketing.campaign.MarketingCampaignParty", {
            marketingCampaignId: id,
            roleTypeId: "MarketingCampaignManager"
        })[0].marketingCampaignPartyId
        const toOutsider = as(users.operator, C + "transfer#CampaignRole", {
            fromUserId: users.author,
            toUserId: users.authorB,
            campaignResourceId: resourceId
        })
        const readerMove = as(users.reader, C + "transfer#CampaignRole", {
            fromUserId: users.author,
            toUserId: users.mate,
            campaignResourceId: resourceId
        })
        const moved = as(users.operator, C + "transfer#CampaignRole", {
            fromUserId: users.author,
            toUserId: users.mate,
            campaignResourceId: resourceId,
            reason: "Left"
        })
        const managers = rows("mantle.marketing.campaign.MarketingCampaignParty", {
            marketingCampaignId: id,
            roleTypeId: "MarketingCampaignManager"
        })
            .filter(found => !found.thruDate)
            .map(found => found.partyId)
        const notOwned = as(users.operator, C + "transfer#CampaignRole", {
            fromUserId: users.author,
            toUserId: users.mate,
            campaignResourceId: resourceId
        })
        const later = as(users.operator, C + "find#OwnedCampaignRoles", {userId: users.author})
        return {resourceId, lookup, readerLookup, toOutsider, readerMove, moved, managers, notOwned, later}
    },
    then({resourceId, lookup, readerLookup, toOutsider, readerMove, moved, managers, notOwned, later}) {
        lookup.refusal == ""
        lookup.resourceList.find(found => found.resourceId == resourceId).organizationPartyId == orgA
        readerLookup.refusal.includes("PERMISSION_DENIED")
        toOutsider.refusal.includes("NOT_EMPLOYED")
        readerMove.refusal.includes("PERMISSION_DENIED")
        moved.refusal == "" && moved.transferred == true
        managers.join() == users.mate
        notOwned.refusal.includes("RECORD_UNAVAILABLE")
        !later.resourceList.some(found => found.resourceId == resourceId)
    }
})

// SEC-BAP-82: a campaign's file is written under Mantle's content root settings (here set apart, so the setting is seen
// to be read), never where the author's own content-root preference points, with its name safe in a location
feature("a campaign's file is kept under the content root setting, whatever the author's own preference says", {
    when() {
        const id = campaign(users.author, orgA, {campaignName: "Files"})
        login(users.author)
        ec.user.setPreference("mantle.content.root", "runtime://tmp/mkc-content-root-moved")
        ec.user.setPreference("mantle.content.large.root", "runtime://tmp/mkc-content-root-moved")
        let out
        try {
            out = withConf("mantle@content-root", "dbresource://spec-mkc-root", () =>
                as(users.author, C + "create#CampaignAsset", {marketingCampaignId: id, contentFile: uploadedFile("C# brief.txt", "Brief")})
            )
        } finally {
            login(users.author)
            ec.user.setPreference("mantle.content.root", null)
            ec.user.setPreference("mantle.content.large.root", null)
        }
        const asset = system(() => row("mantle.record.RecordContent", {recordContentId: out.campaignAssetId}))
        return {id, out, asset, moved: system(() => ec.resource.getLocationReference("runtime://tmp/mkc-content-root-moved").getExists())}
    },
    then({id, out, asset, moved}) {
        out.refusal == ""
        asset.contentLocation == "dbresource://spec-mkc-root/marketingCampaign/" + id + "/content_" + out.campaignAssetId + "/C_ brief.txt"
        system(() => ec.resource.getLocationReference(asset.contentLocation).getText()) == "Brief"
        !moved
    }
})

feature("a returning contributor has a new ID, exact as-of boundaries and protection against a stale end", {
    when() {
        const marketingCampaignId = campaign(users.author, orgA, {campaignName: "Returns"})
        const entity = "mantle.marketing.campaign.MarketingCampaignParty"
        const key = {marketingCampaignId, roleTypeId: "MarketingCampaignContributor", partyId: users.mate}
        const begin = Date.now() - 60000
        const first = system(() => make(entity, {...key, fromDate: begin, thruDate: begin + 10000})).marketingCampaignPartyId
        const second = system(() => make(entity, {...key, fromDate: begin + 20000})).marketingCampaignPartyId
        const overlap = as(users.author, "update#" + entity, {marketingCampaignPartyId: first, thruDate: begin + 20001})
        // the organization role is retired (12 #48): a new row of it is refused
        const otherOrg = as(users.author, "create#" + entity, {
            marketingCampaignId, partyId: orgB, roleTypeId: "MarketingOrganization", fromDate: begin + 120000
        })
        const stale = as(users.author, C + "store#CampaignParty", {
            ...key, action: "end", marketingCampaignPartyId: first, expectedRevision: revisionOf(marketingCampaignId).expectedRevision
        })
        const at = offset => as(users.reader, C + "get#Campaign", {marketingCampaignId, asOf: begin + offset})
            .parties.filter(item => item.current && item.roleTypeId === key.roleTypeId)
            .map(item => item.marketingCampaignPartyId)
        return {first, second, overlap, otherOrg, stale, before: at(9999), gap: at(10000), back: at(20000)}
    },
    then({first, second, overlap, otherOrg, stale, before, gap, back}) {
        !!first && !!second && first != second
        overlap.refusal.includes("DATED_OVERLAP") && otherOrg.refusal.includes("ROLE_RETIRED")
        stale.refusal.includes("RECORD_UNAVAILABLE")
        before == [first] && gap == [] && back == [second]
    }
})
