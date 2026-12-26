// get#InvoiceCapabilities: a record screen's read of what the user may do with an invoice and the revision a change posts
// back, the header of get#InvoiceFinanceDetail without its lists. A receivables editor may finalize a draft and not approve
// it, an approver may approve it, a reader who may not view the side is refused, and the revision is the one
// change#InvoiceState takes.
// Run: ./moq test mr-mantle --spec InvoiceCapabilities
const helper = () => ec.resource.script("component://mr-mantle/test/ledger/AccountingReceivablesFixtures.js")
const native = (name, p) => helper().call("mantle.account.InvoiceServices." + name, p)
let f, draft
spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        f = helper().fixtures("SPEC_INVCAP")
        login(f.users.ar)
        draft = helper().draft(f)
    },
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        login("john.doe")
    },
    cleanupSpec() {
        login("john.doe")
        helper().cleanupLocks(f.org)
    }
})
feature("the side's editor may finalize a draft, an approver may approve it, and the revision is the one a change posts", {
    when() {
        login(f.users.ar)
        const ar = native("get#InvoiceCapabilities", {invoiceId: draft.invoiceId})
        const detail = native("get#InvoiceFinanceDetail", {invoiceId: draft.invoiceId})
        login(f.users.approve)
        const approver = native("get#InvoiceCapabilities", {invoiceId: draft.invoiceId})
        login(f.users.edit)
        const editOnly = helper().rejected("mantle.account.InvoiceServices.get#InvoiceCapabilities", {invoiceId: draft.invoiceId})
        login(f.users.ar)
        const finalized = native("change#InvoiceState", {
            invoiceId: draft.invoiceId,
            action: "finalize",
            lastUpdatedStamp: ar.lastUpdatedStamp,
            operationKey: "spec-invcap-finalize"
        })
        const after = native("get#InvoiceCapabilities", {invoiceId: draft.invoiceId})
        return {ar, detail, approver, editOnly, finalized, after}
    },
    then({ar, detail, approver, editOnly, finalized, after}) {
        ar.organizationPartyId == f.org
        ar.receivable == true
        ar.statusId == "InvoiceInProcess"
        ar.capabilities.canFinalize == true
        ar.capabilities.canApprove == false
        ar.capabilities.canCancel == true
        ar.capabilities.canResume == false
        ar.sourceVersion == detail.invoice.sourceVersion
        JSON.stringify(ar.capabilities) == JSON.stringify(detail.capabilities)
        approver.capabilities.canApprove == true
        approver.capabilities.canFinalize == false
        editOnly.includes("PERMISSION_DENIED")
        finalized.statusId == "InvoiceFinalized"
        after.statusId == "InvoiceFinalized"
        after.capabilities.canFinalize == false
        after.capabilities.canSend == true
        Number(after.lastUpdatedStamp) == Number(finalized.lastUpdatedStamp)
    }
})
feature(
    "a finalized invoice is marked sent once a delivery is on its way or out, a queued one included; not before, nor on a failed one",
    {
        when() {
            login(f.users.ar)
            const invoice = helper().draft(f)
            let read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            native("change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "finalize",
                lastUpdatedStamp: read.lastUpdatedStamp,
                operationKey: "spec-invcap-finalize-2"
            })
            read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            const unsent = helper().rejected("mantle.account.InvoiceServices.change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "sent",
                lastUpdatedStamp: read.lastUpdatedStamp
            })
            ec.artifactExecution.disableAuthz()
            const delivery = (statusId, n) =>
                ec.service
                    .sync()
                    .name("create#mantle.party.MessageDelivery")
                    .parameters({
                        eventKey: "spec-invcap-" + n + "-" + invoice.invoiceId,
                        sourceEnumId: "MdsrcInvoice",
                        channelEnumId: "MdcEmail",
                        toAddress: "billing@example.com",
                        organizationPartyId: f.org,
                        statusId,
                        attemptCount: 0,
                        createdDate: ec.user.nowTimestamp,
                        recordEntityName: "mantle.account.invoice.Invoice",
                        recordId: invoice.invoiceId
                    })
                    .disableAuthz()
                    .call()
            // a delivery that failed for good, or was suppressed, leaves the customer with nothing: not sent
            delivery("MdsFailed", "failed")
            delivery("MdsSuppressed", "suppressed")
            read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            const failedOnly = helper().rejected("mantle.account.InvoiceServices.change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "sent",
                lastUpdatedStamp: read.lastUpdatedStamp
            })
            // a send queued in the outbound ledger, not yet attempted: no stored message yet
            ec.service
                .sync()
                .name("create#mantle.party.MessageDelivery")
                .parameters({
                    eventKey: "spec-invcap-" + invoice.invoiceId,
                    sourceEnumId: "MdsrcInvoice",
                    channelEnumId: "MdcEmail",
                    toAddress: "billing@example.com",
                    organizationPartyId: f.org,
                    statusId: "MdsQueued",
                    attemptCount: 0,
                    createdDate: ec.user.nowTimestamp,
                    recordEntityName: "mantle.account.invoice.Invoice",
                    recordId: invoice.invoiceId
                })
                .disableAuthz()
                .call()
            read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            const sent = native("change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "sent",
                lastUpdatedStamp: read.lastUpdatedStamp
            })
            return {unsent, failedOnly, sent}
        },
        then({unsent, failedOnly, sent}) {
            unsent.includes("DELIVERY_REQUIRED")
            failedOnly.includes("DELIVERY_REQUIRED")
            sent.statusId == "InvoiceSent"
        }
    }
)

// the finalize of a receivable asks approval where a rule of its kind applies, though the organization's invoiceApprovalRequired
// is N (not the switch alone): the editor's finalize waits for an approver, who then issues it
feature("a receivable a rule of its kind applies to waits for its approval at finalize, though invoice approval is off", {
    when() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        // an administrator who works for the organization may approve and open it, by no grant of its own to open it
        const administratorId = f.org + "_ADMIN"
        for (const [name, fields] of [
            ["create#mantle.party.Party", {partyId: administratorId, partyTypeEnumId: "PtyPerson"}],
            ["create#moqui.security.UserAccount", {userId: administratorId, username: administratorId, partyId: administratorId}],
            ["create#moqui.security.UserGroupMember", {userId: administratorId, userGroupId: "ADMIN", fromDate: 0}],
            [
                "create#mantle.party.PartyRelationship",
                {fromPartyId: administratorId, toPartyId: f.org, relationshipTypeEnumId: "PrtEmployee", fromDate: 0}
            ]
        ])
            helper().call(name, fields)
        // the bills' editor may approve too, and may not open a customer's invoice
        helper().call("create#moqui.security.UserGroupPermission", {userGroupId: f.users.ap, userPermissionId: "INVOICE_APPROVE", fromDate: 0})
        const ruleId = ec.service
            .sync()
            .name("create#mantle.approval.ApprovalPolicy")
            .parameters({
                organizationPartyId: f.org,
                approvalKindEnumId: "AakInvoice",
                sequenceNum: 1,
                approverRoleEnumId: "AprPermission",
                fromDate: "2000-01-01 00:00:00"
            })
            .disableAuthz()
            .call().approvalPolicyId
        try {
            login(f.users.ar)
            const invoice = helper().draft(f)
            let read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            const refused = helper().rejected("mantle.account.InvoiceServices.change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "finalize",
                lastUpdatedStamp: read.lastUpdatedStamp
            })
            // its editor asks for the approval: the approvers who may open it are told, once however often it is asked, until
            // it is decided
            const ask = () => native("request#InvoiceApproval", {invoiceId: invoice.invoiceId, lastUpdatedStamp: read.lastUpdatedStamp})
            ask()
            const {notifiedCount} = ask()
            const told = () =>
                helper()
                    .lib.rows("moqui.security.user.NotificationMessage", {topic: "InvoiceApproval", recordId: invoice.invoiceId})
                    .flatMap(row =>
                        helper().lib.rows("moqui.security.user.NotificationMessageUser", {notificationMessageId: row.notificationMessageId})
                    )
                    .filter(row => !row.viewedDate)
                    .map(row => row.userId)
            const waiting = told()
            const capabilities = read.capabilities
            login(f.users.approve)
            const approverId = ec.user.userId
            read = native("get#InvoiceCapabilities", {invoiceId: invoice.invoiceId})
            const approved = native("change#InvoiceState", {
                invoiceId: invoice.invoiceId,
                action: "approve",
                lastUpdatedStamp: read.lastUpdatedStamp,
                operationKey: "spec-invcap-rule-approve"
            })
            return {capabilities, refused, waiting, notifiedCount, approvers: [approverId, administratorId], approved, decided: told()}
        } finally {
            login("john.doe")
            ec.artifactExecution.disableAuthz()
            ec.service
                .sync()
                .name("update#mantle.approval.ApprovalPolicy")
                .parameters({approvalPolicyId: ruleId, thruDate: ec.user.nowTimestamp})
                .disableAuthz()
                .call()
        }
    },
    then({capabilities, refused, waiting, notifiedCount, approvers, approved, decided}) {
        capabilities.approvalRequired == true && capabilities.canRequestApproval == true
        waiting.sort().join() == approvers.sort().join() && notifiedCount == 2 && decided.length == 0
        refused.includes("APPROVAL_REQUIRED")
        approved.statusId == "InvoiceFinalized"
    }
})
