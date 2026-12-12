// The creates a person's form sends (mr-marble's finds and quick creates): create#Payment, create#Invoice, create#Request,
// create#Task, create#Project, create#Account and, for a new product, store#Product take an operation key (EntityLib.js
// operation). A repeat of one request by its user makes nothing and answers the first; the key for another request is refused;
// with no key each call makes one. Standalone: spec-local parties. Run: ./moq test mr-mantle --spec CreateOnce
const ORG = "CONCE_ORG",
    OTHER = "CONCE_CUST"
const make = (entity, values) => call("create#" + entity, values)
const count = (entity, conditions) => ec.entity.find(entity).condition(conditions).disableAuthz().useCache(false).count()
// each create: its service, its request, another request, the id it answers, and the records it made
const creates = {
    payment: {
        service: "mantle.account.PaymentServices.create#Payment",
        request: {fromPartyId: OTHER, toPartyId: ORG, amount: "12.50", paymentInstrumentEnumId: "PiCash"},
        other: {amount: "13"},
        id: "paymentId",
        made: () => count("mantle.account.payment.Payment", {fromPartyId: OTHER, toPartyId: ORG})
    },
    invoice: {
        service: "mantle.account.InvoiceServices.create#Invoice",
        request: {fromPartyId: ORG, toPartyId: OTHER},
        other: {invoiceTypeEnumId: "InvoiceReturn"},
        id: "invoiceId",
        made: () => count("mantle.account.invoice.Invoice", {fromPartyId: ORG, toPartyId: OTHER})
    },
    request: {
        service: "mantle.request.RequestServices.create#Request",
        request: {requestName: "Conce request", customerPartyId: OTHER},
        other: {requestName: "Conce another"},
        id: "requestId",
        made: () => count("mantle.request.Request", {requestName: "Conce request"})
    },
    project: {
        service: "mantle.work.ProjectServices.create#Project",
        request: {workEffortName: "Conce project", clientPartyId: OTHER},
        other: {workEffortName: "Conce another"},
        id: "workEffortId",
        made: () => count("mantle.work.effort.WorkEffort", {workEffortName: "Conce project"})
    },
    task: {
        service: "mantle.work.TaskServices.create#Task",
        request: {workEffortName: "Conce task"},
        other: {workEffortName: "Conce another"},
        id: "workEffortId",
        made: () => count("mantle.work.effort.WorkEffort", {workEffortName: "Conce task"})
    },
    product: {
        service: "mantle.product.CatalogRecordServices.store#Product",
        request: {productName: "Conce product", productTypeEnumId: "PtService", ownerPartyId: ORG, createOnly: true},
        other: {productName: "Conce another"},
        id: "productId",
        made: () => count("mantle.product.Product", {productName: "Conce product"})
    },
    account: {
        service: "mantle.sales.AccountServices.create#Account",
        request: {organizationPartyId: ORG, organizationName: "Conce account"},
        other: {organizationName: "Conce another"},
        id: "partyId",
        made: () => count("mantle.party.Organization", {organizationName: "Conce account"})
    }
}

spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        for (const [partyId, roleTypeId] of [
            [ORG, "OrgInternal"],
            [OTHER, "Customer"]
        ]) {
            make("mantle.party.Party", {partyId, partyTypeEnumId: "PtyOrganization"})
            make("mantle.party.Organization", {partyId, organizationName: "Conce " + roleTypeId})
            make("mantle.party.PartyRole", {partyId, roleTypeId})
        }
    },
    // other specs take the first products they find
    cleanupSpec() {
        ec.entity.find("mantle.product.Product").condition("ownerPartyId", ORG).disableAuthz().deleteAll()
    }
})

// each kind's answers, for a feature's one when
function answers(kind) {
    const {service, request, other, id, made} = creates[kind]
    const run = values => {
        let out = {},
            error = ""
        try {
            out = call(service, Object.assign({}, request, values)) || {}
            error = Array.from(ec.message.errors || []).join(" | ")
        } catch (thrown) {
            error = String(thrown.message || thrown)
        }
        ec.message.clearAll()
        return {id: out[id], alreadyApplied: !!out.alreadyApplied, error}
    }
    const operationKey = "conce-" + kind
    const first = run({operationKey})
    const again = run({operationKey})
    const madeOnce = made()
    const changed = run(Object.assign({operationKey}, other))
    const noKey = run({})
    return {kind, first, again, madeOnce, changed, noKey, madeBoth: made()}
}

feature("each create asked for twice with one operation key makes one; another request under the key is refused", {
    when() {
        return {all: Object.keys(creates).map(answers)}
    },
    then({all}) {
        all.filter(row => !row.first.id || row.first.error || row.first.alreadyApplied) == []
        all.filter(row => row.again.id !== row.first.id || !row.again.alreadyApplied || row.madeOnce !== 1) == []
        all.filter(row => !row.changed.error.includes("OPERATION_KEY_CONFLICT")) == []
        // with no key, each call makes one
        all.filter(row => !row.noKey.id || row.noKey.alreadyApplied || row.madeBoth !== 2) == []
    }
})
