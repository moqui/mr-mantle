// Shared helpers of the finance modules (ledger and account): entity reads without artifact authorization (each module
// checks its own permissions first), service calls and probes, values for screens and fingerprints, refusals with
// reason codes, privacy-respecting party names, paging, and operation keys. Nothing here authorizes.
const access = ec.resource.script("component://mr-mantle/service/mantle/product/ProductAccess.js")
const zones = ec.resource.script("component://mr-mantle/service/mantle/party/TimeZones.js")
const find = (entity, conditions = {}) => ec.entity.find(entity).condition(conditions).disableAuthz()
const one = (entity, conditions) => find(entity, conditions).one()
// The row of a whole primary key when it also has the values of match (its owner, parent, type), else null. Do not put them in
// one's map: beside the whole key, one() leaves out a map's other fields, so the row of another owner is found. A value that
// is missing (null or undefined) matches no row, not one whose field is empty.
const oneWith = (entity, key, match) => {
    const row = one(entity, key)
    return row && Object.entries(match).every(([name, value]) => value != null && row[name] === value) ? row : null
}
const rows = (entity, conditions) => Array.from(find(entity, conditions).list())
const map = row => (row?.getMap ? row.getMap() : Object.assign({}, row || {}))
// a Date's own millis: its text has none, so Date.parse of it would move it to the start of its second
const ms = value =>
    value == null || value === ""
        ? null
        : value instanceof Date
          ? value.getTime()
          : /^-?\d+$/.test(String(value))
            ? Number(value)
            : Date.parse(String(value))
// Whether a dated row is in effect at a time (now by default): [fromDate, thruDate), from always when it has no start and
// with no end when it has none. Use this in place of a copy. Calendar days with an inclusive end (TimePeriod) are not it.
const active = (row, date = ec.user.nowTimestamp) =>
    (ms(row.fromDate) ?? -Infinity) <= ms(date) && (ms(row.thruDate) ?? Infinity) > ms(date)
// The policy row in effect at a time (now by default) among the rows that apply, or null: the most specific, by rank when the
// rows may be of several scopes (a higher one wins), then the one that started last. Leave out the rows that do not apply and
// the drafts first. A policy whose narrower row sets only some values (ProductionPolicy, WarehousePolicy) is read scope by
// scope instead.
const startOf = row => ms(row.fromDate) ?? 0
const rowInEffect = (candidates, date = ec.user.nowTimestamp, rank = () => 0) =>
    candidates.filter(row => active(row, date)).sort((a, b) => rank(b) - rank(a) || startOf(b) - startOf(a))[0] || null
// The end of a dated row (M4, plans/archive/Data-Model-Review.md): its thruDate, with the end's reason on that field's audit row
// (thruDate_changeReason). The row keeps the changeReason it started with; key is its primary key.
function endRow(entity, key, thruDate, reason) {
    const why = reason == null || String(reason).trim() === "" ? null : String(reason)
    return call("update#" + entity, {...key, thruDate, thruDate_changeReason: why})
}
// The parameters of a save that replaces or changes a row, those the caller did not send taken from the row: a setting a form
// does not show stays as it is, and only one sent empty is cleared. A create (no row) takes them as they are.
function keepUnsent(p, row, fields) {
    const values = Object.assign({}, p)
    if (row) for (const field of fields) if (values[field] === undefined) values[field] = row[field]
    return values
}
const pick = (row, fields) => Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]]))
// A drop-down's options ({value, label}) for its term: a term that is an option's value answers that option alone. A caption
// asks for a value's label with the value as the term and takes the first option; a search that types an exact value gets
// that option alone too.
const selectedOption = (options, term) => {
    const value = term == null ? "" : String(term).trim()
    const exact = value ? options.filter(row => row.value === value) : []
    return exact.length ? exact : options
}
const hash = value => ec.user.singleUseCodeHash(JSON.stringify(value))
// Whether the running service is a person's call (a screen, REST, a script, an app's service): a user, and no Mantle
// service (mantle.*) beneath its own frame on the artifact stack. A Mantle service calling it checks its own, and a call
// with no user (a data load, a job) is the system's (InvoiceWorkflow.js legacyEdit, PostingGuard.requirePostedEdit). Ask
// it from the service's own actions, never from a service it calls, whose frame would be the one beneath.
function personCall() {
    if (!ec.user.userId) return false
    const beneath = Array.from(ec.artifactExecution.getStackArray() || [])
        .filter(frame => frame.typeEnumId === "AT_SERVICE")
        .slice(1)
    return !beneath.some(frame => String(frame.name).startsWith("mantle."))
}
// A refusal a caller tests by its code: the message starts with the code (callers read "CODE: message" from a service's
// errors) and error.reason holds it. It is marked a refusal (moquiRefusal), not a fault, so a web answer with it is a 4xx
// a client does not retry (mr-moqui MD5-5), and it has no moquiErrorKind of its own: a catch that maps a refusal without
// a kind to the kind of its reason code (the portals' NotFound, Unprocessable, Conflict) still does.
function denied(reason, message) {
    const error = new Error(reason + ": " + message)
    error.reason = reason
    error.moquiRefusal = true
    throw error
}
// The reason code of a refusal: error.reason, else the CODE of a "CODE: message" text.
function reasonCode(error) {
    if (error?.reason) return error.reason
    const match = /^([A-Z][A-Z0-9_]+):/.exec(String(error?.message ?? error ?? ""))
    return match ? match[1] : null
}
// Whether a check passes, without failing the caller: {allowed} and, when refused, its reasonCode.
function check(test) {
    try {
        test()
        return {allowed: true, reasonCode: null}
    } catch (error) {
        return {allowed: false, reasonCode: reasonCode(error) || "PERMISSION_DENIED"}
    }
}
// The errors a call left, as an error to throw of their class: marked a refusal (moquiRefusal) when none of them is a
// fault, so the throw is a refusal too (a web answer of 4xx, not retried), a sign-in or an authorization refusal among
// them keeping its kind (moquiErrorKind: a 401 or a 403) but never the framework's own denial, which only its denied
// artifact marks; and a plain error, a fault, when one of them is (mr-moqui MD5-5).
function errorsError() {
    // the marks of the errors' class (ec.message.errorMark): moquiRefusal for refusals of any class, none for a fault
    return Object.assign(new Error(ec.message.getErrorsString()), ec.message.errorMark())
}
const call = (name, parameters = {}) => {
    const out = ec.service.sync().name(name).parameters(parameters).disableAuthz().call() || {}
    if (ec.message.hasError()) throw errorsError()
    return out
}
// Expected independent failures use a separate transaction and error frame. The errors are cleared before the throw
// leaves, so it carries their kind itself.
function probe(name, parameters) {
    ec.message.pushErrors()
    try {
        const result = ec.service.sync().name(name).parameters(parameters).disableAuthz().requireNewTransaction(true).call() || {}
        if (ec.message.hasError()) throw errorsError()
        return result
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
    }
}
// Parsed JSON text, or the fallback for empty or unreadable text.
function json(text, fallback = null) {
    if (text == null || text === "") return fallback
    try {
        return JSON.parse(String(text))
    } catch (error) {
        ec.logger.error("Unreadable JSON: " + error.message)
        return fallback
    }
}
// An amount rounded to its currency, as a decimal.
function money(value, currencyUomId) {
    return ec.l10n.roundCurrency(toDecimal(value ?? 0), currencyUomId)
}
// A positive amount entered for a currency, refused when not a number, not positive (AMOUNT_INVALID) or finer than the
// currency's precision (CURRENCY_PRECISION).
function amount(value, currencyUomId) {
    let decimal
    try {
        decimal = toDecimal(value)
    } catch (_) {
        denied("AMOUNT_INVALID", "Enter a positive amount")
    }
    if (!decimal || decimal.compare(0) <= 0) denied("AMOUNT_INVALID", "Enter a positive amount")
    if (!decimal.eq(ec.l10n.roundCurrency(decimal, currencyUomId)))
        denied("CURRENCY_PRECISION", "The amount exceeds the currency's precision")
    return decimal
}
// A date or stamp as display text in the user's time zone: the day alone at midnight, else with the time.
function dateText(value) {
    if (value == null || value === "") return ""
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value)
    const text = ec.l10n.format(new Date(ms(value)), "yyyy-MM-dd HH:mm")
    return text.endsWith(" 00:00") ? text.slice(0, 10) : text
}
// A SQL DATE is a calendar value, not a timestamp in the viewing user's zone.
function calendarDateText(value) {
    if (value == null || value === "") return ""
    const text = String(value)
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
    const date = new Date(ms(value))
    if (!Number.isFinite(date.getTime())) throw new Error("A calendar date is required")
    return [
        date.getUTCFullYear(),
        String(date.getUTCMonth() + 1).padStart(2, "0"),
        String(date.getUTCDate()).padStart(2, "0")
    ].join("-")
}
// The book day of a record: its calendar day when it has one, else the day of its timestamp in its organization's zone
// (TimeZones.js; the instance's default when no organization is given, never the user's, so every user counts the same
// day), the rule create#Invoice and the apply services date a document and an application by.
function bookDay(day, stamp, organizationPartyId) {
    if (day != null && day !== "") return calendarDateText(day)
    if (stamp == null || stamp === "") return ""
    return zones.dayIn(ms(stamp), zones.organizationZone(organizationPartyId))
}
// The start of a book day (yyyy-MM-dd) in an organization's zone, for postings dated by a timestamp alone.
function dayStartOf(day, organizationPartyId) {
    return zones.dayStart(calendarDateText(day), zones.organizationZone(organizationPartyId))
}
// Today in an organization's zone (bookDay of now).
function todayOf(organizationPartyId) {
    return bookDay(null, ec.user.nowTimestamp, organizationPartyId)
}
// Whether a party is an internal organization (OrgInternal), remembered for the run (an aging reads thousands of invoices).
const internalParties = new Map()
function isInternalParty(partyId) {
    if (!partyId) return false
    if (!internalParties.has(partyId))
        internalParties.set(partyId, !!one("mantle.party.PartyRole", {partyId, roleTypeId: "OrgInternal"}))
    return internalParties.get(partyId)
}
// The internal organization whose books a finance record is in: its organizationPartyId, else the internal organization
// (OrgInternal) among its from and to parties (an invoice's or a payment's), the from party first; for a record with
// neither (a payment application), its payment's, else its invoice's; null when none is.
function internalOrganizationOf(record) {
    if (!record) return null
    if (record.organizationPartyId) return record.organizationPartyId
    for (const partyId of [record.fromPartyId, record.toPartyId]) if (isInternalParty(partyId)) return partyId
    if (record.fromPartyId || record.toPartyId) return null
    if (record.paymentId) {
        const found = internalOrganizationOf(one("mantle.account.payment.Payment", {paymentId: record.paymentId}))
        if (found) return found
    }
    if (record.invoiceId) return internalOrganizationOf(one("mantle.account.invoice.Invoice", {invoiceId: record.invoiceId}))
    return null
}
// A row for a screen: a plain map with <field>Text for each date and stamp, since JSON drops their types. Not for
// fingerprints, which use map.
function display(row) {
    const out = map(row)
    for (const field of Object.keys(out)) {
        if (!/(Date|Stamp)$/.test(field) || out[field] == null) continue
        try {
            out[field + "Text"] = field === "accountingDate" ? calendarDateText(out[field]) : dateText(out[field])
        } catch (error) {
            ec.logger.error("Accounting date " + field + ": " + error.message)
            out[field + "Text"] = ""
        }
    }
    if (out.accountingDate && out.transactionDate) out.transactionDateText = calendarDateText(out.accountingDate)
    return out
}
// A person's display name from the stored parts. In Chinese (a locale whose language is zh) the surname comes first and
// joins the given name with nothing between them; a middle name, when it has text, is joined with an interpunct. Other
// languages keep given name, middle name, surname, separated by spaces. The stored parts are not changed.
function personName(firstName, middleName, lastName) {
    const part = value => String(value ?? "").trim()
    const first = part(firstName)
    const middle = part(middleName)
    const last = part(lastName)
    const locale = String(ec.user.locale || "").toLowerCase()
    if (locale === "zh" || locale.startsWith("zh_") || locale.startsWith("zh-")) {
        if (middle) return [last, middle, first].filter(Boolean).join("·")
        return [last, first].filter(Boolean).join("")
    }
    return [first, middle, last].filter(Boolean).join(" ")
}
// Names of the parties the user may see, by party ID, read in one query; a party another user keeps private is left out.
function partyNames(ids) {
    const unique = [...new Set(ids.filter(Boolean))]
    if (!unique.length) return {}
    const names = {}
    for (const row of find("mantle.party.PartyDetail").condition("partyId", "in", unique).list()) {
        if (row.privateOwnerUserId && row.privateOwnerUserId !== ec.user.userId && !access.systemAdmin()) continue
        names[row.partyId] = row.organizationName || personName(row.firstName, row.middleName, row.lastName) || row.partyId
    }
    return names
}
// One page of a query, with the page fields a form-list reads, both plain and prefixed by field. With options.noLimitCap, a
// request with pageNoLimit (a form-list's export) gets every row on one page, up to that cap.
function page(query, p, field = "records", recordCount, options = {}) {
    const noLimit = options.noLimitCap && (p.pageNoLimit === true || p.pageNoLimit === "true")
    const pageSize = noLimit
        ? Math.max(1, Math.min(recordCount, options.noLimitCap))
        : Math.min(100, Math.max(1, Number(p.pageSize) || 20))
    const pageMaxIndex = Math.max(0, Math.ceil(recordCount / pageSize) - 1)
    const pageIndex = Math.min(pageMaxIndex, Math.max(0, Number(p.pageIndex) || 0))
    const result = {
        recordCount,
        pageSize,
        pageIndex,
        pageMaxIndex,
        pageRangeLow: recordCount ? pageIndex * pageSize + 1 : 0,
        pageRangeHigh: Math.min(recordCount, (pageIndex + 1) * pageSize)
    }
    result.rows = Array.from(
        query
            .offset(pageIndex * pageSize)
            .limit(pageSize)
            .list()
    )
    result[field] = result.rows
    result[field + "Count"] = recordCount
    for (const key of ["PageSize", "PageIndex", "PageMaxIndex", "PageRangeLow", "PageRangeHigh"])
        result[field + key] = result[key[0].toLowerCase() + key.slice(1)]
    return result
}
// One page of a list built in memory, with the same page fields as page; with options.noLimitCap, a request with
// pageNoLimit (an export) gets every row on one page, up to that cap. options.pageIndex names another page parameter.
function pageList(list, p, field, options = {}) {
    const noLimit = options.noLimitCap && (p.pageNoLimit === true || p.pageNoLimit === "true")
    const pageSize = noLimit
        ? Math.max(1, Math.min(list.length, options.noLimitCap))
        : Math.min(100, Math.max(1, Number(p.pageSize) || 20))
    const pageMaxIndex = Math.max(0, Math.ceil(list.length / pageSize) - 1)
    const requested = options.pageIndex != null ? options.pageIndex : p.pageIndex
    const pageIndex = Math.min(pageMaxIndex, Math.max(0, Number(requested) || 0))
    return {
        [field]: list.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize),
        [field + "Count"]: list.length,
        [field + "PageIndex"]: pageIndex,
        [field + "PageSize"]: pageSize,
        [field + "PageMaxIndex"]: pageMaxIndex,
        [field + "PageRangeLow"]: list.length ? pageIndex * pageSize + 1 : 0,
        [field + "PageRangeHigh"]: Math.min(list.length, (pageIndex + 1) * pageSize)
    }
}
// Operation keys (PostingOperation): begin checks the key is the caller's for the same request, finish records the
// result, and previous answers a retry with the first result.
const operationEntity = "mantle.ledger.transaction.PostingOperation"
const receipts = ec.resource.script("component://framework/service/org/moqui/OperationReceipt.js")
// Posting keys are global within Mantle. StockPosting first derives its key from the user, type and
// client key. It learns the owning organization only after locking the stock, and records it on the posting.
function postingRequest(op) {
    return {
        receiptKind: "posting",
        globalKey: "@posting:" + op.operationKey,
        operationType: op.operationType,
        callerKey: op.clientKey || op.operationKey,
        scopeKey: op.clientKey ? null : op.organizationPartyId,
        requestHash: op.requestHash
    }
}
// Authorization and the historical posting lookup precede this call. Keep each preview, its domain
// locks, its first-use checks and its result shape. A committed projection still serves older readers. The preview's id
// is op.previewId: each preview entity names its key for itself (K3).
function confirmPosting(op, preview, recalculate, post, errors) {
    const outcome = receipts.confirm(
        {...postingRequest(op), previewId: op.previewId, fingerprint: op.fingerprint},
        {
            authorized: () => preview.userId === ec.user.userId && preview.organizationPartyId === op.organizationPartyId,
            lockPreview: () => ({
                expireDate: preview.expireDate,
                fingerprint: preview.inputFingerprint,
                inclusiveEnd: errors.inclusiveEnd
            }),
            recalculate,
            apply() {
                const answer = post()
                return {applied: true, resultEntityName: "mantle.ledger.transaction.AcctgTrans", resultId: answer.acctgTransId, answer}
            }
        }
    )
    if (!outcome.applied) throw new Error(outcome.reasonCode === "PREVIEW_EXPIRED" ? errors.expired : errors.changed)
    return outcome.repeated ? {...outcome.answer, alreadyPosted: true} : outcome.answer
}
// Bearer links have a verified capability instead of a user account. Keep their existing posting
// and its request hash (including the capability) until a named capability is a receipt principal.
// The caller has already checked the capability and the subject before any operation lookup.
function capabilityPosting(op) {
    return !ec.user.userId && [
        "SalesQuotePortalRespond", "SupportCaseIntake", "SupportCaseCreate", "SupportCaseReply", "SupportCaseReopen",
        "CustomerReturnSubmit", "SupportReturnEvidence", "OrderChangeSave", "InvoicePayStart"
    ].includes(op.operationType)
}
function beginPosting(op) {
    if (capabilityPosting(op)) return op
    const request = postingRequest(op)
    try {
        // Before conversion a completed posting had no separate receipt. Never redo one of those.
        if (op.old) receipts.previous(request)
        else {
            const {row, duplicate} = receipts.claim(request)
            // A payment run can commit supplier payments and resume the same request later. Its own
            // executeOperationKey and supplier locks protect those independent transactions.
            if (duplicate && (row.completedDate || op.operationType !== "PaymentRunExecute"))
                denied("OPERATION_KEY_CONFLICT", "The operation was already claimed")
        }
        return op
    } catch (error) {
        if (!error.receiptConflict) throw error
        denied("OPERATION_KEY_CONFLICT", "Operation key was used for another request")
    }
}
// A preflight that can return without doing work only checks a prior key. Call beginPosting before
// writing a new result. This keeps skipped imports and already-pending payment attempts unclaimed.
function operation(p, type, organizationPartyId, request, reserve = true) {
    const operationKey = String(p.operationKey || "")
    if (!operationKey || operationKey.length > 40)
        denied("OPERATION_KEY_REQUIRED", "An operation key of at most 40 characters is required")
    const requestHash = hash(request)
    const old = one(operationEntity, {operationKey})
    if (
        old &&
        (old.operationType !== type ||
            old.organizationPartyId !== organizationPartyId ||
            old.userId !== ec.user.userId ||
            old.requestHash !== requestHash)
    )
        denied("OPERATION_KEY_CONFLICT", "Operation key was used for another request")
    const op = {operationKey, requestHash, old, operationType: type, organizationPartyId}
    return old || reserve ? beginPosting(op) : op
}
function complete(op, resultEntityName, resultId, result) {
    // A batch with no representative record publishes only its replay result.
    if (!resultId) resultEntityName = resultId = null
    if (resultId && !resultEntityName) denied("RECORD_REQUIRED", "Name the type of the operation result")
    // Some callers build their own operation after checking a domain-specific key and locking the
    // source. They still claim before publishing the durable audit record and the replay answer together.
    const receipt = capabilityPosting(op) ? null : receipts.claim(postingRequest(op)).row
    if (receipt?.completedDate) denied("OPERATION_KEY_CONFLICT", "Operation was already completed")
    const resultJson = JSON.stringify(result)
    call("create#" + operationEntity, {
        operationKey: op.operationKey,
        operationType: op.operationType,
        organizationPartyId: op.organizationPartyId,
        userId: ec.user.userId,
        submittedDate: ec.user.nowTimestamp,
        completedDate: ec.user.nowTimestamp,
        requestHash: op.requestHash,
        status: "complete",
        resultRecordEntityName: resultEntityName,
        resultRecordId: resultId,
        resultJson
    })
    if (receipt) receipts.complete(receipt, resultJson, resultEntityName, resultId)
}
// A catalog batch (ProductCatalogOperation and its items) extends the OperationReceipt that made it (M6, #45): the
// batch's operationKey is the receipt's scoped key (kind catalog, the batch's operationType, the caller's key and an
// optional scope), the handle every later step names. The receipt is completed with the batch's creation, so a retry of
// the same request answers the same batch (duplicate) and another request under the caller's key is refused.
function claimBatch(operationType, callerKey, scopeKey, request) {
    const asked = {receiptKind: "catalog", operationType, callerKey, scopeKey: scopeKey || null, requestHash: hash(request)}
    try {
        const {row, duplicate} = receipts.claim(asked)
        if (duplicate && !row.completedDate) denied("OPERATION_KEY_CONFLICT", "The operation was already claimed")
        if (!duplicate) receipts.complete(row, JSON.stringify({operationKey: row.operationKey}))
        return {operationKey: row.operationKey, duplicate}
    } catch (error) {
        if (!error.receiptConflict) throw error
        denied("OPERATION_KEY_CONFLICT", "Operation key was used for another request")
    }
}
// A batch's handle as a path segment (a stored file's location): the receipt key without its namespace.
const batchPath = operationKey => String(operationKey).replace(/^@scoped:/, "")
// A link a customer's page writes to an href (a tracking link, an event's join link): an https address with no quote, space
// or angle bracket, else null (SEC-PSF-84).
const httpsUrl = value => (/^https:\/\/[^\s"'<>]+$/i.test(String(value || "")) ? String(value) : null)
function previous(op) {
    return op.old ? Object.assign(json(op.old.resultJson, {}), {alreadyApplied: true}) : null
}
;({
    access,
    find,
    one,
    oneWith,
    rows,
    map,
    ms,
    active,
    rowInEffect,
    endRow,
    keepUnsent,
    pick,
    selectedOption,
    hash,
    personCall,
    denied,
    reasonCode,
    check,
    errorsError,
    call,
    probe,
    json,
    money,
    amount,
    dateText,
    calendarDateText,
    bookDay,
    dayStartOf,
    todayOf,
    internalOrganizationOf,
    display,
    personName,
    partyNames,
    page,
    pageList,
    operationEntity,
    beginPosting,
    confirmPosting,
    operation,
    complete,
    previous,
    claimBatch,
    batchPath,
    httpsUrl
})
