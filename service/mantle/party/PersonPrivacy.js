// An employee's private person data on the contact paths: a contact record, a list, an export, a device's cards, chat's
// directory, a search or a duplicates check reads the same Person and PartyContactMech rows as People's employee record, and
// shows them by the same rule (service/mantle/humanres/Employees.js). A person who has, or had, an employment (PrtEmployee) by
// an internal organization (OrgInternal) is a limited person: their birth date and gender (privateFields) and their private
// contacts (privatePurposes) are for the person themselves and for an HR reader of an employer that keeps them (PEOPLE_HR_VIEW and
// People's employers, People.js capabilities, employers and keepsPerson: a former employer no more once they work for another).
// Any other caller sees the name and the other contacts, with the
// private data left out. EmailPrimary may be a personal address, so it is left out too while the person has a current work
// email (EmailWork), and shown when they have none, as mail and chat need an address.
//
// The caller's own personal contacts (Party.privateOwnerUserId) and people with no such employment are never limited. The rule
// follows the user, never whether authorization is on: a service under a user's page often runs with it off. A call with no user
// is limited like any other reader's, unless its authorization is off (a job, a scan, a feed: nothing is left out of its work).
//
// contactPrivacy(partyIds, forUserId) reads a list of parties in a few queries and answers
//   limits(partyId)               whether the person's private fields are left out for the caller
//   hides(partyId, purposeId)     whether a contact of that purpose is left out for the caller
//   leftOut(partyId)              the purposes whose contacts are left out for the caller, for a find's own condition
//   shown(rows)                   the contact rows ({partyId, contactMechPurposeId}) without those
//   birthDates(partyIds)          a Map of the birth dates the caller is shown, by partyId (mantle.party.PartyDetail has none)
//   leftOutMechs(partyId)         the ids of the contact mechanisms the person has, or had, for purposes left out alone, for a
//                                 record that names one without its purpose (a consent)
// and shownContacts(rows) is that for the rows of a find, whosever they are. openContacts(partyId, rows) is the rows any reader is
// shown, for a copy that all of them share (the search index). withoutLimitedPeople() is the condition that leaves out every limited person.
// forUserId is the user a trusted caller answers for (chat's directory): the person themselves is read from that user, and with
// another user than the current one nobody is taken as an HR reader.
// showAll() is for the script of an app whose own grant is HR work (Marble's Party area, template/party/PartyPrivacy.js in
// mr-marble): once it is called, nothing is left out for the current user for the rest of the call, in Mantle's contact services
// too. It is asked of a script alone, never by a parameter.
// searchLimits(matching, purposeField) keeps a find over parties and their contacts from finding a person by a contact the
// caller is not shown, and shownMatches(partyId, matches) does it for the duplicates check (both described below).
// hemp: mr-mantle:data-statement/ContactInformation#d3kpv
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const {find} = lib
const {unique} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
// read only when a list has somebody the rule may limit
const people = () => ec.resource.script("component://mr-mantle/service/mantle/humanres/People.js")

// the purposes of an employee's private contacts, by the employee record's field, and the private fields of Person
const privatePurposes = {homePhone: "PhoneHome", mobilePhone: "PhoneMobile", homeAddress: "PostalHome"}
const privateFields = ["birthDate", "gender"]
// left out only while the person has a current work email
const personalEmail = "EmailPrimary"
const workEmail = "EmailWork"

const hiddenPurposes = Object.values(privatePurposes)
// the most ids in one condition
const chunkSize = 1000
function inChunks(ids, read) {
    const found = []
    for (let start = 0; start < ids.length; start += chunkSize)
        for (const row of read(ids.slice(start, start + chunkSize)).list()) found.push(row)
    return found
}

// The employments, of any date, by an internal organization of the parties: [{fromPartyId, toPartyId, fromDate, thruDate}].
function employmentsOf(partyIds) {
    const employments = inChunks(partyIds, ids =>
        find("mantle.party.PartyRelationship")
            .condition("fromPartyId", "in", ids)
            .condition("relationshipTypeEnumId", "PrtEmployee")
            .selectField(["fromPartyId", "toPartyId", "fromDate", "thruDate"])
    )
    if (!employments.length) return []
    const internal = new Set(
        inChunks(unique(employments.map(row => row.toPartyId)), ids =>
            find("mantle.party.PartyRole")
                .condition("partyId", "in", ids)
                .condition("roleTypeId", "OrgInternal")
                .selectField("partyId")
        ).map(row => row.partyId)
    )
    return employments.filter(row => internal.has(row.toPartyId))
}

// The user showAll was called for, in this execution: another user's sign-in ends it.
const shownAllKey = "privateContactsShownTo"
const showAll = () => {
    if (ec.user.userId) ec.user.context[shownAllKey] = ec.user.userId
}

// The ids of the parties that are limited persons for the caller.
function limitedPersons(partyIds, forUserId) {
    const userId = forUserId || ec.user.userId || null
    if (!userId && ec.artifactExecution.authzDisabled()) return new Set()
    const current = !!userId && userId === ec.user.userId
    if (current && ec.user.context[shownAllKey] === userId) return new Set()
    const ownPartyId = current
        ? ec.user.userAccount?.partyId
        : userId && find("moqui.security.UserAccount", {userId}).selectField("partyId").one()?.partyId
    const asked = unique(Array.from(partyIds || []).map(id => String(id ?? ""))).filter(id => id && id !== ownPartyId)
    const employed = employmentsOf(asked)
    const limited = new Set(employed.map(row => row.fromPartyId))
    if (!limited.size) return limited
    if (userId)
        for (const row of inChunks(Array.from(limited), ids =>
            find("mantle.party.Party").condition("partyId", "in", ids).condition("privateOwnerUserId", userId).selectField("partyId")
        ))
            limited.delete(row.partyId)
    if (!current || !limited.size) return limited
    // an HR reader reads the people the employers in their People scope keep (a leaver of theirs too, until another employs them)
    const caps = people().capabilities()
    if (!caps.hrView) return limited
    const organizations = ec.resource.script("component://mr-mantle/service/mantle/Access.js").organizations()
    const read = Array.from(people().employers(caps, organizations).organizationPartyIds)
    if (!read.length) return limited
    const employments = new Map(Array.from(limited).map(partyId => [partyId, []]))
    for (const row of employed) employments.get(row.fromPartyId)?.push(row)
    for (const [partyId, held] of employments) if (people().keepsPerson(read, held)) limited.delete(partyId)
    return limited
}

const contactPrivacy = (partyIds, forUserId) => privacyOf(limitedPersons(partyIds, forUserId))
function privacyOf(limited) {
    // the limited persons with a current work email, read when a primary one is asked about
    let reachedAtWork = null
    const hides = (partyId, purposeId) => {
        if (!limited.has(partyId)) return false
        if (hiddenPurposes.includes(purposeId)) return true
        if (purposeId !== personalEmail) return false
        if (!reachedAtWork)
            reachedAtWork = new Set(
                inChunks(Array.from(limited), ids =>
                    find("mantle.party.contact.PartyContactMech")
                        .condition("partyId", "in", ids)
                        .condition("contactMechPurposeId", workEmail)
                        .conditionDate("fromDate", "thruDate", null)
                        .selectField("partyId")
                ).map(row => row.partyId)
            )
        return reachedAtWork.has(partyId)
    }
    return {
        limits: partyId => limited.has(partyId),
        hides,
        leftOut: partyId => hiddenPurposes.concat([personalEmail]).filter(purposeId => hides(partyId, purposeId)),
        shown: rows => Array.from(rows || []).filter(row => !hides(row.partyId, row.contactMechPurposeId)),
        birthDates: partyIds => {
            const ids = unique(Array.from(partyIds || [])).filter(id => id && !limited.has(id))
            return new Map(
                inChunks(ids, some =>
                    find("mantle.party.Person")
                        .condition("partyId", "in", some)
                        .condition("birthDate", "is-not-null", null)
                        .selectField("partyId")
                        .selectField("birthDate")
                ).map(row => [row.partyId, row.birthDate])
            )
        },
        leftOutMechs: partyId => {
            if (!limited.has(partyId)) return new Set()
            const rows = Array.from(
                find("mantle.party.contact.PartyContactMech", {partyId})
                    .selectField("contactMechId")
                    .selectField("contactMechPurposeId")
                    .list()
            )
            const shownIds = new Set(rows.filter(row => !hides(partyId, row.contactMechPurposeId)).map(row => row.contactMechId))
            return new Set(rows.map(row => row.contactMechId).filter(id => !shownIds.has(id)))
        }
    }
}

const shownContacts = (rows, forUserId) => {
    const list = Array.from(rows || [])
    return list.length
        ? contactPrivacy(
              list.map(row => row.partyId),
              forUserId
          ).shown(list)
        : list
}

// Read for one party at a time as the index is built, so it asks for the employment only where a row may be left out.
function openContacts(partyId, rows) {
    const list = Array.from(rows || [])
    const has = purposeId => list.some(row => row.contactMechPurposeId === purposeId)
    if (!hiddenPurposes.some(has) && !(has(personalEmail) && has(workEmail))) return list
    const privacy = privacyOf(new Set(employmentsOf([partyId]).map(row => row.fromPartyId)))
    return list.filter(row => !privacy.hides(partyId, row.contactMechPurposeId))
}

// The conditions that the field is none of the ids, at most chunkSize of them in each.
function noneOf(field, ids) {
    const conditions = []
    for (let start = 0; start < ids.length; start += chunkSize)
        conditions.push(ec.entity.conditionFactory.makeCondition(field, "not-in", ids.slice(start, start + chunkSize)))
    return conditions
}

// The condition that leaves out all the people who are limited for the caller, null for none, for a list whose finds may be by any
// private field.
function withoutLimitedPeople(partyField = "partyId") {
    const employees = find("mantle.party.PartyRelationship")
        .condition("relationshipTypeEnumId", "PrtEmployee")
        .selectField("fromPartyId")
        .distinct(true)
        .list()
    const conditions = noneOf(partyField, Array.from(limitedPersons(Array.from(employees).map(row => row.fromPartyId))))
    return conditions.length ? ec.entity.conditionFactory.makeCondition(conditions, "and") : null
}

// The conditions a find over a view of parties and their contact rows adds beside its own contact criteria, so a person is not
// found by a contact the caller is not shown, and its count stays exact: none when nobody is. matching(find) adds the same
// criteria to a find over EmployeeContactMech (its aliases: the address, phone and emailAddress fields), which finds the people
// to ask about; purposeField is the view's alias of the purpose of the matched contact row.
function searchLimits(matching, purposeField, partyField = "partyId") {
    if (!ec.user.userId && ec.artifactExecution.authzDisabled()) return []
    const candidates = Array.from(
        matching(
            find("mantle.party.contact.EmployeeContactMech")
                .condition("contactMechPurposeId", "in", hiddenPurposes.concat([personalEmail]))
                .selectField("partyId")
                .selectField("contactMechPurposeId")
                .distinct(true)
        ).list()
    )
    if (!candidates.length) return []
    const privacy = contactPrivacy(candidates.map(row => row.partyId))
    const left = candidates.filter(row => privacy.hides(row.partyId, row.contactMechPurposeId))
    const cf = ec.entity.conditionFactory
    const except = (rows, purposes) =>
        rows.length
            ? [
                  cf.makeCondition(
                      [
                          cf.makeCondition(noneOf(partyField, unique(rows.map(row => row.partyId))), "and"),
                          cf.makeCondition(purposeField, "not-in", purposes)
                      ],
                      "or"
                  )
              ]
            : []
    return except(
        left.filter(row => row.contactMechPurposeId !== personalEmail),
        hiddenPurposes
    ).concat(
        except(
            left.filter(row => row.contactMechPurposeId === personalEmail),
            [personalEmail]
        )
    )
}

// Of the matches of a party with others (match#PartyDuplicates: {otherPartyId: [record]}), those the caller is shown: not one by a
// private contact or the birth date of a person, either of the two, who is limited for the caller. A contact is shown when
// one of the purposes the party has it for is; the party's own come with the record (ownPurposeIds, which the answer leaves out).
// Nor one with an applicant, either of the two, the caller does not find (PartyReach.js withoutApplicants).
function shownMatches(partyId, allMatches) {
    const {withoutApplicants} = ec.resource.script("component://mr-mantle/service/mantle/party/PartyReach.js")
    const reached = new Set(withoutApplicants([partyId].concat(Object.keys(allMatches))))
    if (!reached.has(partyId)) return {}
    const matches = Object.fromEntries(Object.entries(allMatches).filter(([otherId]) => reached.has(otherId)))
    const privacy = contactPrivacy([partyId].concat(Object.keys(matches)))
    const shownFor = (id, purposeIds) => purposeIds.some(purposeId => !privacy.hides(id, purposeId))
    const purposesOf = (id, contactMechId) =>
        Array.from(
            find("mantle.party.contact.PartyContactMech")
                .condition("partyId", id)
                .condition("contactMechId", contactMechId)
                .conditionDate("fromDate", "thruDate", null)
                .selectField("contactMechPurposeId")
                .list()
        ).map(row => row.contactMechPurposeId)
    const found = {}
    for (const [otherId, records] of Object.entries(matches)) {
        const kept = Array.from(records).filter(record => {
            if (record.matchType === "birthDate") return !privacy.limits(partyId) && !privacy.limits(otherId)
            if (!record.ownPurposeIds) return true
            return (
                (!privacy.limits(partyId) || shownFor(partyId, Array.from(record.ownPurposeIds))) &&
                (!privacy.limits(otherId) || shownFor(otherId, purposesOf(otherId, record.contactMechId)))
            )
        })
        if (kept.length) found[otherId] = kept.map(({ownPurposeIds, ...record}) => record)
    }
    return found
}

;({
    privatePurposes,
    privateFields,
    contactPrivacy,
    showAll,
    shownContacts,
    openContacts,
    withoutLimitedPeople,
    searchLimits,
    shownMatches
})
