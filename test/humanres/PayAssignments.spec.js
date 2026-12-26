// People's pay assignments and compensation (mantle.humanres.PayrollSetupServices find#Assignments, assign#PayStructure,
// store#PayrollProfile, get#Compensation; EmploymentServices create#EmploymentSalary as P23 extends it; PeopleServices'
// pay change; IronStone People design §8.1, §8 PayAssignments, §4 Employee360's Compensation and EmploymentChange; PE-08,
// PE-12; impl-people P23, F4, F33): overlapping primary assignments refused (one per employment and date, or the one in effect
// replaced from the date with a reason), the assignment's employer, currency, published structure, inputs and elections checked,
// a structure in use not ended; a first salary asked directly waiting as a pay change for the payroll approver (the user's call of
// Nov 12, 2026, P24 review), a later one through the approved pay change or by an audited repair (PAYROLL_REPAIR, which sets one at once), the row in effect ended, a later or same-dated one refused, PAYROLL_EDIT and the employer's scope
// required; a pay change (the first salary too) waiting for the employer's payroll approvers with a notice naming no one and no
// amount, never decided by who asked, then applied, a manager reading the salary of the one change a rule routes to them alone,
// and HR neither asking for it nor reading it (the user's calls of Nov 12, 2026); compensation absent for HR without PAYROLL_VIEW, with the same
// parameters, and another employer's employment missing to its payroll; the tax profile holding the demonstration localization's
// declared fields alone, benefits added and ended, and the readiness clear once salary, assignment and profile are in place;
// the employees import's first salary (the user's call of Nov 12, 2026) written at once for an importer who holds PAYROLL_EDIT,
// its columns alone refused for one who does not with the same row, and a salary present never changed by import.
// Standalone: spec-local organizations, people, employments, structures, groups and users, with artifact authorization disabled
// (the rules are the services' own checks). Run: ./moq test mr-mantle --spec PayAssignments
const prefix = "PAY_ASGN_SPEC"
const orgA = prefix + "_A",
    orgB = prefix + "_B",
    since = "2001-01-01T00:00:00Z"
const G = "mantle.humanres.PayrollSetupServices."
const P = "mantle.humanres.PeopleServices."
const SALARY = "mantle.humanres.EmploymentServices.create#EmploymentSalary"
const day = 24 * 60 * 60 * 1000
const state = {}

// a call as a user: its result with its error text ("" when it succeeds), in its own transaction
function run(username, service, parameters = {}) {
    login(username)
    ec.artifactExecution.disableAuthz()
    ec.message.pushErrors()
    try {
        const out = ec.service.sync().name(service).parameters(parameters).requireNewTransaction(true).call() || {}
        return Object.assign({}, out, {error: ec.message.hasError() ? ec.message.getErrorsString() : ""})
    } catch (error) {
        return {error: String(error.message || error)}
    } finally {
        ec.message.clearErrors()
        ec.message.popErrors()
        login("john.doe")
        ec.artifactExecution.disableAuthz()
    }
}
// the reason code of a refusal, or "" when the call succeeds
const code = out => (out.error ? /[A-Z][A-Z0-9_]{3,}(?=:)/.exec(out.error)?.[0] || out.error : "")
const rows = (entity, conditions) => Array.from(ec.entity.find(entity).condition(conditions).disableAuthz().list())
const ms = value => (value == null ? null : ec.user.timestampMillis(value))
// a day from today in the user's zone, as the screens' date fields give it
const dayText = offset => ec.l10n.format(new Date(Date.now() + offset * day), "yyyy-MM-dd")
const dayMs = offset => ec.user.timestampMillis(dayText(offset))
function organization(partyId, name) {
    call("create#mantle.party.Party", {partyId, partyTypeEnumId: "PtyOrganization", ownerPartyId: partyId})
    call("create#mantle.party.Organization", {partyId, organizationName: name})
    call("create#mantle.party.PartyRole", {partyId, roleTypeId: "OrgInternal"})
}
function person(kind) {
    const partyId = prefix + "_" + kind
    call("create#mantle.party.Party", {partyId, partyTypeEnumId: "PtyPerson"})
    call("create#mantle.party.Person", {partyId, firstName: "Pay", lastName: kind})
    return partyId
}
const employ = (partyId, organizationPartyId) =>
    call("mantle.humanres.EmploymentServices.create#Employment", {
        fromPartyId: partyId,
        toPartyId: organizationPartyId,
        fromDate: since
    }).partyRelationshipId
// a user of a spec-local group with the permissions: the person given, else a new agent of the organizations
function user(kind, permissions, organizationPartyIds, partyId = null) {
    const id = prefix + "_U_" + kind
    call("create#moqui.security.UserGroup", {userGroupId: id, description: "Pay assignments " + kind})
    for (const permission of permissions)
        call("create#moqui.security.UserGroupPermission", {userGroupId: id, userPermissionId: permission, fromDate: since})
    if (!partyId) {
        partyId = person("USER_" + kind)
        for (const organizationPartyId of organizationPartyIds)
            call("create#mantle.party.PartyRelationship", {
                relationshipTypeEnumId: "PrtAgent",
                fromPartyId: partyId,
                toPartyId: organizationPartyId,
                toRoleTypeId: "OrgInternal",
                fromDate: since
            })
    }
    call("create#moqui.security.UserAccount", {
        userId: id,
        username: id,
        partyId,
        currentPassword: "16ac58bbfa332c1c55bd98b53e60720bfa90d394",
        passwordHashType: "SHA",
        timeZone: ec.user.userAccount?.timeZone || "America/Chicago"
    })
    call("create#moqui.security.UserGroupMember", {userId: id, userGroupId: id, fromDate: since})
    ec.resource.script("component://mr-mantle/test/ServiceGrants.js").grantEmployment(id, permissions)
    return id
}
// a published component of the employer with one published term (configuration is P22's, made here as data)
function component(organizationPartyId, componentCode, fields) {
    const payrollComponentId = prefix + "_C_" + componentCode
    call("create#mantle.humanres.payroll.PayrollComponent", {
        payrollComponentId,
        organizationPartyId,
        componentCode,
        componentName: componentCode,
        componentKindEnumId: "PckEarning"
    })
    call(
        "create#mantle.humanres.payroll.PayrollComponentTerm",
        Object.assign(
            {payrollComponentId, statusId: "PtsPublished", fromDate: "2000-01-01T00:00:00Z", currencyUomId: "USD"},
            fields
        )
    )
    return payrollComponentId
}
// a structure of the employer, published from since unless told, with its lines (component, eligibility)
function structure(id, organizationPartyId, currencyUomId, lines, statusId = "PtsPublished") {
    call("create#mantle.humanres.payroll.PayrollStructure", {
        payrollStructureId: id,
        organizationPartyId,
        structureName: id,
        currencyUomId,
        payBasisEnumId: "PpbSalaried",
        statusId,
        // published before the employments start, so an assignment before them is refused for the employment's dates
        fromDate: statusId === "PtsPublished" ? "2000-01-01T00:00:00Z" : null
    })
    lines.forEach(([payrollComponentId, eligibilityEnumId], index) =>
        call("create#mantle.humanres.payroll.PayrollStructureComponent", {
            payrollStructureId: id,
            payrollComponentId,
            statusId,
            fromDate: "2000-01-01T00:00:00Z",
            sequenceNum: (index + 1) * 10,
            eligibilityEnumId: eligibilityEnumId || null
        })
    )
    return id
}
function group(id, organizationPartyId, currencyUomId) {
    call("create#mantle.humanres.payroll.PayrollGroup", {
        payrollGroupId: id,
        organizationPartyId,
        groupName: id,
        currencyUomId,
        timePeriodTypeId: "PayrollMonth",
        firstPeriodFromDay: "2026-01-01",
        periodsPerYear: 12,
        payDateOffsetDays: 0,
        prorationEnumId: "PprCalendarDays",
        timeBasisEnumId: "PtbSchedule",
        payrollLocalizationId: "PlzDemonstration",
        liveEnabled: "N",
        fromDate: since
    })
    return id
}
const salaries = partyRelationshipId =>
    rows("mantle.humanres.employment.EmploymentSalary", {partyRelationshipId}).sort((a, b) => ms(a.fromDate) - ms(b.fromDate))
const assignmentsOf = partyRelationshipId =>
    rows("mantle.humanres.payroll.PayrollAssignment", {partyRelationshipId}).sort((a, b) => ms(a.fromDate) - ms(b.fromDate))

spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        organization(orgA, "Pay Assignments Spec A")
        organization(orgB, "Pay Assignments Spec B")
        call("create#mantle.humanres.rate.PayGrade", {payGradeId: prefix + "_BAND", description: "Compensation periods"})
        state.ana = person("ANA")
        state.ben = person("BEN")
        state.cy = person("CY")
        state.mia = person("MIA")
        state.kit = person("KIT")
        state.anaEmp = employ(state.ana, orgA)
        state.benEmp = employ(state.ben, orgA)
        state.cyEmp = employ(state.cy, orgA)
        state.miaEmp = employ(state.mia, orgA)
        state.kitEmp = employ(state.kit, orgB)
        // Mia manages Ana: a pay change's approver only when a rule routes it to the manager (P23 review)
        call("create#mantle.party.PartyRelationship", {
            relationshipTypeEnumId: "PrtManager",
            fromPartyId: state.mia,
            toPartyId: state.ana,
            fromDate: since
        })
        state.payroll = user("PAYROLL", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT"], [orgA])
        state.payrollB = user("PAYROLLB", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT"], [orgB])
        state.reader = user("READER", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW"], [orgA])
        state.config = user("CONFIG", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT", "PAYROLL_CONFIGURE"], [orgA])
        state.hr = user("HR", ["PEOPLE_HR_VIEW", "PEOPLE_HR_EDIT", "PEOPLE_REQUEST_APPROVE"], [orgA])
        state.manager = user("MANAGER", ["PEOPLE_TEAM_VIEW", "PEOPLE_REQUEST_APPROVE"], [], state.mia)
        // P23 review: the employer's payroll approver (a pay change's default route), a payroll editor who approves too (never their
        // own request), an editor reading no employer, and a repairer (PAYROLL_REPAIR, ADMIN's in Mantle's data)
        state.approver = user("APPROVER", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_APPROVE"], [orgA])
        state.payApprover = user(
            "PAYAPPROVER",
            ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT", "PAYROLL_APPROVE"],
            [orgA]
        )
        state.editOnly = user("EDITONLY", ["PAYROLL_EDIT"], [orgA])
        state.repair = user("REPAIR", ["PAYROLL_EDIT", "PAYROLL_REPAIR"], [])
        // the employees import (the user's call of Nov 12, 2026): an importer who may change pay, and an HR importer who may not
        const importer = ["PEOPLE_IMPORT", "PEOPLE_HR_VIEW", "PEOPLE_HR_EDIT"]
        state.importPay = user("IMPORTPAY", importer.concat(["PAYROLL_VIEW", "PAYROLL_EDIT"]), [orgA])
        state.importHr = user("IMPORTHR", importer, [orgA])
        state.salaryComp = component(orgA, "BASE", {basisEnumId: "PcbAmount", amount: "100"})
        state.pensionComp = component(orgA, "PENSION", {
            basisEnumId: "PcbFormula",
            formula: "round(BASE * pensionRate, 2)",
            inputNames: "pensionRate",
            dependencyCodes: "BASE"
        })
        state.structure = structure(prefix + "_S_MONTHLY", orgA, "USD", [
            [state.salaryComp, "PleAll"],
            [state.pensionComp, "PleElected"]
        ])
        state.euro = structure(prefix + "_S_EURO", orgA, "EUR", [[state.salaryComp, "PleAll"]])
        state.draft = structure(prefix + "_S_DRAFT", orgA, "USD", [[state.salaryComp, "PleAll"]], "PtsDraft")
        state.extra = structure(prefix + "_S_EXTRA", orgA, "USD", [[state.salaryComp, "PleAll"]])
        state.structureB = structure(prefix + "_S_B", orgB, "USD", [])
        state.group = group(prefix + "_G_MONTHLY", orgA, "USD")
        state.groupB = group(prefix + "_G_B", orgB, "USD")
    },
    cleanupSpec() {
        ec.message.clearErrors()
        login("john.doe")
    }
})

feature(
    "one primary pay assignment per employment and date: an overlap refused, the one in effect replaced from a date with a reason; the terms checked once",
    {
        when() {
            const assign = (username, extra) =>
                run(
                    username,
                    G + "assign#PayStructure",
                    Object.assign(
                        {
                            partyRelationshipIds: [state.anaEmp],
                            payrollStructureId: state.structure,
                            payrollGroupId: state.group,
                            fromDate: dayText(-30)
                        },
                        extra
                    )
                )
            const outcome = out =>
                out.error
                    ? code(out)
                    : Array.from(out.rows || [])
                          .map(row => row.reasonCode || row.outcome)
                          .join(",")
            const preview = assign(state.payroll, {preview: true})
            const previewWrote = assignmentsOf(state.anaEmp).length
            const first = assign(state.payroll, {inputValues: "pensionRate = 0.05", electedComponentIds: state.pensionComp})
            const overlap = assign(state.payroll, {fromDate: dayText(-10)})
            const noReason = assign(state.payroll, {fromDate: dayText(-10), replaceCurrent: true})
            const replaced = assign(state.payroll, {fromDate: dayText(-10), replaceCurrent: true, reason: "New terms"})
            const sameSecondary = assign(state.payroll, {fromDate: dayText(-5), isPrimary: "N"})
            const secondary = assign(state.payroll, {fromDate: dayText(-5), isPrimary: "N", payrollStructureId: state.extra})
            const history = assignmentsOf(state.anaEmp)
            state.anaAssignment = history[history.length - 1].payrollAssignmentId
            return {
                codes: {
                    preview: outcome(preview),
                    previewWrote,
                    first: outcome(first),
                    overlap: outcome(overlap),
                    noReason: outcome(noReason),
                    replaced: outcome(replaced),
                    sameSecondary: outcome(sameSecondary),
                    secondary: outcome(secondary),
                    hr: outcome(assign(state.hr, {fromDate: dayText(-5)})),
                    reader: outcome(assign(state.reader, {fromDate: dayText(-5)})),
                    otherEmployer: outcome(assign(state.payroll, {partyRelationshipIds: [state.kitEmp], fromDate: dayText(-5)})),
                    otherGroup: outcome(assign(state.payroll, {payrollGroupId: state.groupB})),
                    currency: outcome(assign(state.payroll, {payrollStructureId: state.euro})),
                    draft: outcome(assign(state.payroll, {payrollStructureId: state.draft})),
                    unknownInput: outcome(
                        assign(state.payroll, {partyRelationshipIds: [state.benEmp], inputValues: "bonusRate = 1"})
                    ),
                    shadowInput: outcome(assign(state.payroll, {partyRelationshipIds: [state.benEmp], inputValues: "BASE = 1"})),
                    election: outcome(
                        assign(state.payroll, {partyRelationshipIds: [state.benEmp], electedComponentIds: state.salaryComp})
                    ),
                    beforeEmployment: outcome(
                        assign(state.payroll, {partyRelationshipIds: [state.benEmp], fromDate: "2000-06-01"})
                    ),
                    // Ben and Kit together: Ben's is made, Kit's (another employer's) named and refused, the batch going on
                    batch: outcome(
                        assign(state.payroll, {partyRelationshipIds: [state.benEmp, state.kitEmp], fromDate: dayText(-20)})
                    )
                },
                history: history.map(row => [row.isPrimary, row.thruDate == null ? "open" : "ended"].join(" ")),
                firstEnded: ms(history[0].thruDate) == dayMs(-10),
                // the end is audited with its reason (P23 review: thruDate audited from its first value)
                endAudit: rows("moqui.entity.EntityAuditLog", {
                    changedEntityName: "mantle.humanres.payroll.PayrollAssignment",
                    changedFieldName: "thruDate",
                    pkPrimaryValue: history[0].payrollAssignmentId
                }).map(row => row.changeReason),
                inputs: JSON.parse(history[0].inputValues || "{}").pensionRate,
                // the election is a PayrollAssignmentComponent row of the assignment
                elected: rows("mantle.humanres.payroll.PayrollAssignmentComponent", {payrollAssignmentId: history[0].payrollAssignmentId})
                    .map(row => row.payrollComponentId)
                    .join(","),
                count: run(state.reader, G + "find#Structures", {organizationPartyId: orgA}).structures?.find(
                    row => row.payrollStructureId === state.structure
                )?.assignmentCount,
                endInUse: code(
                    run(state.config, G + "store#Structure", {
                        payrollStructureId: state.structure,
                        expectedRevision: run(state.config, G + "find#Structures", {payrollStructureId: state.structure})
                            .structure?.revision,
                        end: true
                    })
                )
            }
        },
        then({codes, history, firstEnded, endAudit, inputs, elected, count, endInUse}) {
            codes ==
                {
                    preview: "ready",
                    previewWrote: 0,
                    first: "done",
                    overlap: "PRIMARY_OVERLAP",
                    noReason: "REASON_REQUIRED",
                    replaced: "done",
                    sameSecondary: "STRUCTURE_ASSIGNED",
                    secondary: "done",
                    hr: "PERMISSION_DENIED",
                    reader: "PERMISSION_DENIED",
                    otherEmployer: "EMPLOYMENT_OUTSIDE",
                    otherGroup: "RECORD_UNAVAILABLE",
                    currency: "CURRENCY_MISMATCH",
                    draft: "STRUCTURE_NOT_PUBLISHED",
                    unknownInput: "INPUT_UNKNOWN",
                    shadowInput: "INPUT_INVALID",
                    election: "ELECTION_INVALID",
                    beforeEmployment: "DATE_OUTSIDE",
                    batch: "done,EMPLOYMENT_OUTSIDE"
                }
            history == ["Y ended", "Y open", "N open"]
            firstEnded
            endAudit == ["New terms"]
            inputs == "0.05"
            elected == state.pensionComp
            count == 2
            endInUse == "STILL_ASSIGNED"
        }
    }
)

feature(
    "a first salary asked directly waits for the payroll approver as a pay change, then is set; a later one is refused but to an audited repair, dated, the row in effect ended; a later or same-dated row refused; PAYROLL_EDIT and the employer's scope required",
    {
        when() {
            const set = (username, offset, amount, comments = null, partyRelationshipId = state.anaEmp) =>
                code(
                    run(username, SALARY, {
                        partyRelationshipId,
                        amount,
                        currencyUomId: "USD",
                        timePeriodTypeId: "PayrollMonth",
                        fromDate: dayText(offset),
                        comments
                    })
                )
            // the user's call of Nov 12, 2026 (P24 review): a first salary asked directly is a pay change waiting for approval
            const editOnly = set(state.editOnly, -60, "4000")
            const firstAsked = run(state.payroll, SALARY, {
                partyRelationshipId: state.anaEmp,
                amount: "4000",
                currencyUomId: "USD",
                timePeriodTypeId: "PayrollMonth",
                fromDate: dayText(-60)
            })
            const whileWaiting = salaries(state.anaEmp).length
            const firstKind = rows("mantle.humanres.employment.EmploymentChange", {
                employmentChangeId: firstAsked.employmentChangeId || "-"
            })[0]?.changeKindEnumId
            const firstApproved = run(state.approver, P + "decide#EmploymentChange", {
                employmentChangeId: firstAsked.employmentChangeId,
                decision: "approve"
            })
            const codes = {
                editOnly,
                first: code(firstAsked),
                raise: set(state.payroll, -20, "4200"),
                repairNoReason: set(state.repair, -20, "4200"),
                repaired: set(state.repair, -20, "4200", "Imported at the wrong amount"),
                sameDay: set(state.repair, -20, "4300", "Again"),
                beforeLater: set(state.repair, -40, "4100", "Earlier"),
                hr: set(state.hr, -5, "9000"),
                otherEmployer: set(state.payrollB, -5, "9000")
            }
            const list = salaries(state.anaEmp)
            const audit = rows("moqui.entity.EntityAuditLog", {
                changedEntityName: "mantle.humanres.employment.EmploymentSalary",
                changedFieldName: "thruDate",
                pkPrimaryValue: list[0].employmentSalaryId
            })
            const applied = rows("mantle.humanres.employment.EmploymentChange", {employmentChangeId: firstAsked.employmentChangeId})[0]
            return {
                codes,
                boundSalary:
                    !firstAsked.employmentSalaryId && !!applied.employmentSalaryId &&
                    applied.employmentSalaryId === list[0].employmentSalaryId &&
                    applied.employmentSalaryId !== list[1].employmentSalaryId,
                first: {applied: firstAsked.applied, whileWaiting, firstKind, approved: firstApproved.applied},
                amounts: list.map(row => String(row.amount)),
                endedOnRaise: ms(list[0].thruDate) == dayMs(-20),
                openLast: list[1].thruDate == null,
                auditReasons: audit.map(row => row.changeReason)
            }
        },
        then({codes, boundSalary, first, amounts, endedOnRaise, openLast, auditReasons}) {
            boundSalary
            first == {applied: false, whileWaiting: 0, firstKind: "EckPayChange", approved: true}
            codes ==
                {
                    editOnly: "RECORD_UNAVAILABLE",
                    first: "",
                    raise: "PAY_CHANGE_REQUIRED",
                    repairNoReason: "REASON_REQUIRED",
                    repaired: "",
                    sameDay: "SALARY_EXISTS",
                    beforeLater: "SALARY_SCHEDULED",
                    hr: "PERMISSION_DENIED",
                    otherEmployer: "RECORD_UNAVAILABLE"
                }
            amounts.map(amount => Number(amount)) == [4000, 4200]
            endedOnRaise
            openLast
            auditReasons == ["Imported at the wrong amount"]
        }
    }
)

feature(
    "a pay change waits for the employer's payroll approvers, the first salary too, its notice naming no one and no amount; never decided by who asked or the manager; a rule routes it to the manager, who reads that change's salary alone; HR neither asks for it nor reads it",
    {
        when() {
            const MESSAGE = "moqui.security.user.NotificationMessage"
            const payChange = (username, partyRelationshipId, partyId, extra = {}) =>
                run(
                    username,
                    P + "apply#EmploymentChange",
                    Object.assign(
                        {
                            partyRelationshipId,
                            changeKind: "pay",
                            effectiveDate: dayText(1),
                            salaryAmount: "4500",
                            salaryCurrencyUomId: "USD",
                            salaryPeriodTypeId: "PayrollMonth",
                            reason: "Annual review",
                            expectedRevision: run(state.payroll, G + "get#Compensation", {partyId}).payRevision
                        },
                        extra
                    )
                )
            const decide = (username, employmentChangeId) =>
                run(username, P + "decide#EmploymentChange", {employmentChangeId, decision: "approve"})
            const changeOf = employmentChangeId => rows("mantle.humanres.employment.EmploymentChange", {employmentChangeId})[0]
            const recipients = employmentChangeId =>
                rows(MESSAGE, {topic: "PeopleEmploymentChangeApproval", recordId: employmentChangeId}).flatMap(notice =>
                    rows("moqui.security.user.NotificationMessageUser", {
                        notificationMessageId: notice.notificationMessageId
                    }).map(row => row.userId)
                )
            const salaryOf = (username, employmentChangeId, includeDone = false) =>
                (run(username, P + "find#EmploymentChanges", {partyId: state.ana, includeDone}).changes || []).find(
                    row => row.employmentChangeId === employmentChangeId
                )?.salaryText ?? null
            const hr = payChange(state.hr, state.anaEmp, state.ana)
            const noFrequency = payChange(state.payroll, state.anaEmp, state.ana, {salaryPeriodTypeId: ""})
            const payRevision = run(state.payroll, G + "get#Compensation", {partyId: state.ana}).payRevision
            const preview = run(state.payroll, P + "preview#EmploymentChange", {
                partyRelationshipId: state.anaEmp,
                changeKind: "pay",
                effectiveDate: dayText(1),
                salaryAmount: "4500",
                salaryCurrencyUomId: "USD",
                salaryPeriodTypeId: "PayrollMonth",
                reason: "Annual review"
            })
            const asked = payChange(state.payroll, state.anaEmp, state.ana)
            const waiting = changeOf(asked.employmentChangeId)
            const notices = rows(MESSAGE, {topic: "PeopleEmploymentChangeApproval", recordId: asked.employmentChangeId})
            const title = notices.map(row => String(row.titleText || "")).join(" | ")
            const routedTo = recipients(asked.employmentChangeId)
            const salariesWhileWaiting = salaries(state.anaEmp).length
            const reads = {
                hrSeesPay: (
                    run(state.hr, P + "find#EmploymentChanges", {partyId: state.ana, includeDone: true}).changes || []
                ).some(row => row.changeKindEnumId === "EckPayChange"),
                payroll: salaryOf(state.payroll, asked.employmentChangeId),
                approver: salaryOf(state.approver, asked.employmentChangeId),
                manager: salaryOf(state.manager, asked.employmentChangeId)
            }
            const byManager = decide(state.manager, asked.employmentChangeId)
            const approved = decide(state.approver, asked.employmentChangeId)
            const after = salaries(state.anaEmp)
            // Cy has no salary: his first waits too, and the payroll editor who asked, an approver too, may not decide it
            const first = payChange(state.payApprover, state.cyEmp, state.cy, {effectiveDate: dayText(-20), reason: "Starting"})
            const firstWaiting = changeOf(first.employmentChangeId)?.statusId
            const cyWhileWaiting = salaries(state.cyEmp).length
            const own = decide(state.payApprover, first.employmentChangeId)
            const firstApproved = decide(state.approver, first.employmentChangeId)
            // an employer's rule routes a pay change to the manager: Mia decides it and reads its salary, and nothing else of Ana's pay
            call("create#mantle.approval.ApprovalPolicy", {
                organizationPartyId: orgA,
                approvalKindEnumId: "PakPayChange",
                sequenceNum: 1,
                approverRoleEnumId: "AprManager",
                fromDate: since
            })
            const routed = payChange(state.payroll, state.anaEmp, state.ana, {effectiveDate: dayText(5), salaryAmount: "4600"})
            const manager = {
                routed: salaryOf(state.manager, routed.employmentChangeId),
                appliedBefore: salaryOf(state.manager, asked.employmentChangeId, true),
                compensation: code(run(state.manager, G + "get#Compensation", {partyId: state.ana})),
                approverNow: salaryOf(state.approver, routed.employmentChangeId)
            }
            return {
                codes: {
                    hr: code(hr),
                    noFrequency: code(noFrequency),
                    asked: code(asked),
                    byManager: code(byManager),
                    approved: code(approved),
                    first: code(first),
                    own: code(own),
                    firstApproved: code(firstApproved),
                    routed: code(routed)
                },
                preview: [
                    code(preview),
                    preview.needsApproval,
                    Array.from(preview.route || [])
                        .map(step => (step.unresolved ? "unresolved" : "routed"))
                        .join(","),
                    preview.revision === payRevision
                ],
                waitingStatus: waiting?.statusId,
                // the salary asked for is the change's EmploymentChangePay (K5), not a field of the change
                waitingAmount: String(rows("mantle.humanres.employment.EmploymentChangePay", {employmentChangeId: asked.employmentChangeId})[0]?.salaryAmount),
                noticeCount: notices.length,
                title,
                routedTo,
                salariesWhileWaiting,
                reads,
                applied: approved.applied,
                amounts: after.map(row => Number(String(row.amount))),
                raiseEnded: ms(after[1].thruDate) == dayMs(1),
                firstWaiting,
                cyWhileWaiting,
                firstApplied: firstApproved.applied,
                cySalaries: salaries(state.cyEmp).map(row => Number(String(row.amount))),
                manager
            }
        },
        then(result) {
            result.codes ==
                {
                    hr: "PERMISSION_DENIED",
                    noFrequency: "FREQUENCY_REQUIRED",
                    asked: "",
                    byManager: "NOT_APPROVER",
                    approved: "",
                    first: "",
                    own: "SELF_APPROVAL",
                    firstApproved: "",
                    routed: ""
                }
            // the payroll editor previews it: it waits for the payroll approvers, at the salary revision (P23 review)
            result.preview == ["", true, "routed", true]
            result.waitingStatus == "EchRequested"
            Number(result.waitingAmount) == 4500
            result.noticeCount == 1
            !result.title.includes("4500") && !result.title.includes("4,500") && !result.title.includes("Pay ANA")
            result.title.includes("a pay change")
            result.routedTo.includes(state.approver) && result.routedTo.includes(state.payApprover)
            !result.routedTo.includes(state.manager) && !result.routedTo.includes(state.payroll)
            result.salariesWhileWaiting == 2
            !result.reads.hrSeesPay
            result.reads.payroll.includes("4,500")
            result.reads.approver.includes("4,500")
            result.reads.manager == null
            result.applied
            result.amounts == [4000, 4200, 4500]
            result.raiseEnded
            result.firstWaiting == "EchRequested"
            result.cyWhileWaiting == 0
            result.firstApplied
            result.cySalaries == [4500]
            result.manager.routed.includes("4,600")
            result.manager.appliedBefore == null
            result.manager.compensation == "PERMISSION_DENIED"
            result.manager.approverNow.includes("4,600")
        }
    }
)

feature(
    "compensation is absent for HR without PAYROLL_VIEW, with the same parameters; another employer's payroll is refused; the readiness clears with salary, assignment and tax profile",
    {
        when() {
            const regions = username =>
                Array.from(
                    run(username, P + "get#Employee360", {partyId: state.ana, partyRelationshipId: state.anaEmp}).regions || []
                )
            const read = (username, partyId = state.ana) => run(username, G + "get#Compensation", {partyId})
            const payroll = read(state.payroll)
            const readiness = () =>
                Object.fromEntries(
                    Array.from(run(state.payroll, G + "find#Assignments", {organizationPartyId: orgA}).assignments || []).map(
                        row => [row.partyId, row.readinessCode || "ready"]
                    )
                )
            const before = readiness()
            const profile = (values, extra = {}) =>
                code(
                    run(
                        state.payroll,
                        G + "store#PayrollProfile",
                        Object.assign(
                            {
                                partyRelationshipId: state.anaEmp,
                                payrollLocalizationId: "PlzDemonstration",
                                profileValues: values,
                                expectedRevision: read(state.payroll).profile?.revision,
                                fromDate: dayText(-30)
                            },
                            extra
                        )
                    )
                )
            const profileCodes = {
                unknown: profile("levyRegion = NORTH; filingStatus = single"),
                missing: profile("levyExempt = Y"),
                badChoice: profile("levyRegion = EAST"),
                stale: profile("levyRegion = NORTH", {expectedRevision: "1"}),
                hr: code(
                    run(state.hr, G + "store#PayrollProfile", {
                        partyRelationshipId: state.anaEmp,
                        payrollLocalizationId: "PlzDemonstration",
                        profileValues: "levyRegion = NORTH",
                        expectedRevision: read(state.payroll).profile?.revision
                    })
                ),
                stored: profile("levyRegion = NORTH")
            }
            const benefit = extra =>
                code(
                    run(
                        state.payroll,
                        G + "store#PayrollProfile",
                        Object.assign(
                            {
                                partyRelationshipId: state.anaEmp,
                                benefitTypeId: "Health",
                                fromDate: dayText(-30),
                                expectedRevision: read(state.payroll).benefitRevision
                            },
                            extra
                        )
                    )
                )
            const benefitCodes = {
                stale: benefit({cost: "120.00", expectedRevision: "1"}),
                added: benefit({cost: "120.00", employerPaidPercent: "75"}),
                overlap: benefit({}),
                badShare: benefit({fromDate: dayText(-200), thruDate: dayText(-100), employerPaidPercent: "120"}),
                ended: benefit({endBenefit: true, benefitFromDate: dayText(-30), thruDate: dayText(5)})
            }
            const after = read(state.payroll)
            return {
                regions: {payroll: regions(state.payroll), hr: regions(state.hr)},
                refusals: {
                    hr: code(read(state.hr)),
                    otherPayroll: code(read(state.payrollB)),
                    unknownPerson: code(read(state.payroll, prefix + "_NOBODY"))
                },
                payroll: {
                    salary: payroll.currentSalary?.salaryText || "",
                    structure: payroll.primary?.structureName,
                    canEdit: payroll.canEdit,
                    fields: Array.from(payroll.profile?.fields || []).map(field => field.fieldName)
                },
                before,
                profileCodes,
                benefitCodes,
                after: {
                    readiness: after.readiness.state,
                    region: after.profile.fields.find(field => field.fieldName === "levyRegion")?.valueText,
                    benefits: after.benefits.map(row =>
                        [row.benefitText, row.employerPaidText, row.thruDateText ? "ending" : "open"].join(" ")
                    )
                },
                readinessAfter: readiness(),
                legacyUntouched:
                    rows("mantle.humanres.employment.Employment", {partyRelationshipId: state.anaEmp})[0].taxFederalAllowances ==
                    null
            }
        },
        then(result) {
            result.regions.payroll.includes("compensation")
            !result.regions.hr.includes("compensation")
            result.refusals == {hr: "PERMISSION_DENIED", otherPayroll: "RECORD_UNAVAILABLE", unknownPerson: "RECORD_UNAVAILABLE"}
            result.payroll.salary.includes("4,200")
            result.payroll.structure == state.structure
            result.payroll.canEdit
            result.payroll.fields == ["levyRegion", "levyExempt"]
            result.before[state.ana] == "PROFILE_MISSING"
            result.before[state.cy] == "NO_ASSIGNMENT"
            result.profileCodes ==
                {
                    unknown: "FIELD_UNKNOWN",
                    missing: "FIELD_REQUIRED",
                    badChoice: "VALUE_INVALID",
                    stale: "REVISION_CHANGED",
                    hr: "PERMISSION_DENIED",
                    stored: ""
                }
            result.benefitCodes ==
                {stale: "REVISION_CHANGED", added: "", overlap: "BENEFIT_EXISTS", badShare: "PERCENT_INVALID", ended: ""}
            result.after.readiness == "ready"
            result.after.region == "North (synthetic)"
            result.after.benefits == ["Health Insurance 75% ending"]
            result.readinessAfter[state.ana] == "ready"
            // Ben's first salary is not set (a pay change waits for approval; P23 review)
            result.readinessAfter[state.ben] == "SALARY_MISSING"
            result.legacyUntouched
        }
    }
)

feature(
    "the employees import writes a first salary at once for an importer holding PAYROLL_EDIT, logged and audited; for an HR importer the same row is hired and its salary columns alone refused; a salary present is not changed by import; a staged row's salary is masked for a reader without PAYROLL_VIEW",
    {
        when() {
            const row = {
                firstName: "Imre",
                lastName: "Import",
                workEmail: "imre.import@payassignments.example",
                fromDate: dayText(-3),
                confirmNewPerson: "Y",
                salaryAmount: "4100",
                salaryCurrencyUomId: "USD",
                salaryPeriodTypeId: "PayrollMonth"
            }
            const importRow = (username, operationKey, values = row) => {
                const parameters = {targetId: "employees", scopeKey: orgA, rowValues: values, operationKey}
                const validated = run(username, P + "validate#EmployeeImportRow", parameters)
                const applied = validated.valid ? run(username, P + "apply#EmployeeImportRow", parameters) : {}
                return {validated, applied}
            }
            const outcome = ({validated, applied}) => [
                validated.valid,
                validated.salaryReasonCode || "",
                applied.applied,
                applied.salaryWritten,
                applied.salaryReasonCode || ""
            ]
            const pay = importRow(state.importPay, prefix + "-IMPORT-PAY")
            const again = (salaryAmount, operationKey = prefix + "-IMPORT-PAY") =>
                run(state.importPay, P + "apply#EmployeeImportRow", {
                    targetId: "employees",
                    scopeKey: orgA,
                    rowValues: Object.assign({}, row, {salaryAmount}),
                    operationKey
                })
            // a repeat under the row's key answers its salary; one with other terms finds a salary present and changes nothing
            const repeat = again("4100")
            const present = again("5000")
            const hr = importRow(state.importHr, prefix + "-IMPORT-HR")
            const badFrequency = run(state.importPay, P + "validate#EmployeeImportRow", {
                targetId: "employees",
                scopeKey: orgA,
                rowValues: Object.assign({}, row, {salaryPeriodTypeId: "Month"})
            })
            // P25 review (the user's call of Nov 12, 2026): a staged row's salary is masked for a batch reader without
            // PAYROLL_VIEW, the HR importer included
            const staged = run(state.importHr, "org.moqui.admin.DataTransferServices.stage#Import", {
                targetId: "employees",
                organizationPartyId: orgA,
                sourceText: "firstName,lastName,fromDate,salaryAmount\nSten,Staged," + dayText(-3) + ",4400"
            })
            const stagedRow = Array.from(staged.importRows || [])[0]?.sourceValues || {}
            const payEmp = pay.applied.resultRef
            const written = salaries(payEmp)
            return {
                pay: outcome(pay),
                payText: pay.applied.resultText,
                written: written.map(row => [
                    Number(String(row.amount)),
                    row.currencyUomId,
                    row.timePeriodTypeId,
                    ms(row.fromDate)
                ]),
                audit: rows("moqui.entity.EntityAuditLog", {
                    changedEntityName: "mantle.humanres.employment.EmploymentSalary",
                    changedFieldName: "amount",
                    pkPrimaryValue: written[0].employmentSalaryId
                }).map(row => row.changeReason),
                payChanges: rows("mantle.humanres.employment.EmploymentChange", {
                    partyRelationshipId: payEmp,
                    changeKindEnumId: "EckPayChange"
                }).length,
                repeat: [repeat.applied, repeat.salaryWritten, repeat.salaryReasonCode || "", repeat.resultText],
                hr: outcome(hr),
                hrWarnings: Array.from(hr.validated.warnings || []).join("|"),
                hrText: hr.applied.resultText,
                hrHired: rows("mantle.humanres.employment.Employment", {partyRelationshipId: hr.applied.resultRef || "-"}).length,
                hrSalaries: salaries(hr.applied.resultRef || "-").length,
                present: [present.applied, present.salaryWritten, present.salaryReasonCode],
                badFrequency: [badFrequency.valid, badFrequency.salaryReasonCode],
                staged: [staged.error || "", stagedRow.firstName, stagedRow.salaryAmount]
            }
        },
        then(result) {
            result.pay == [true, "", true, true, ""]
            result.payText.includes("first salary set")
            result.written == [[4100, "USD", "PayrollMonth", dayMs(-3)]]
            result.audit == ["Employee import"]
            result.payChanges == 0
            result.repeat[0] == true
            result.repeat[1] == false
            result.repeat[2] == ""
            result.repeat[3].includes("salary set already")
            result.hr == [true, "PERMISSION_DENIED", true, false, "PERMISSION_DENIED"]
            result.hrWarnings.includes("Salary not imported")
            result.hrText.includes("Salary not imported")
            result.hrHired == 1
            result.hrSalaries == 0
            result.present == [true, false, "PAY_CHANGE_REQUIRED"]
            result.badFrequency == [false, "FREQUENCY_INVALID"]
            result.staged == ["", "Sten", "Restricted"]
        }
    }
)

// SEC-BOS-82: payroll owns an employee's bank accounts through People (Accounting's finance details refuse employees): a payroll
// editor of the employer adds a payroll account and changes it at its revision, read back masked, the person told and the
// writer audited; a payroll reader, another employer's payroll, a person who also works for another internal employer, an
// ended employment with no pay left (allowed while a payroll invoice of it is unpaid), a method of another person, a
// non-payroll account and a stale or malformed change are refused
feature("a payroll editor adds and changes an employee's payroll bank account; others are refused, numbers never answered", {
    when() {
        const B = G + "store#PayrollBankAccount"
        const bankOf = partyRelationshipId => ({
            partyRelationshipId,
            bankName: "Spec Bank",
            accountNumber: "44443333",
            routingNumber: "011000015"
        })
        // Dev works for A and B at once; Gus left A with nothing owed, then a payroll invoice of his employment is unpaid
        const dev = person("DEV")
        const devEmp = employ(dev, orgA)
        employ(dev, orgB)
        const gus = person("GUS")
        const gusEmp = employ(gus, orgA)
        call("update#mantle.party.PartyRelationship", {partyRelationshipId: gusEmp, thruDate: new Date(Date.now() - 30 * day)})
        const gusNothingOwed = code(run(state.payroll, B, bankOf(gusEmp)))
        call("create#mantle.account.invoice.Invoice", {
            invoiceTypeEnumId: "InvoicePayroll",
            fromPartyId: gus,
            toPartyId: orgA,
            partyRelationshipId: gusEmp,
            statusId: "InvoiceIncoming",
            invoiceDate: ec.user.nowTimestamp,
            currencyUomId: "USD"
        })
        const gusOwed = code(run(state.payroll, B, bankOf(gusEmp)))
        const devBoth = code(run(state.payroll, B, bankOf(devEmp)))
        // Ana signs in, so the change is told to her
        user("ANA_SELF", [], [], state.ana)
        const anaOther = call("mantle.account.PaymentMethodServices.create#BankAccount", {
            ownerPartyId: state.ana,
            bankName: "Ana Savings",
            accountNumber: "99990000",
            routingNumber: "011000015"
        }).paymentMethodId
        const notPayroll = code(
            run(state.payroll, B, {
                partyRelationshipId: state.anaEmp,
                paymentMethodId: anaOther,
                lastUpdatedStamp: rows("mantle.account.method.PaymentMethod", {paymentMethodId: anaOther})[0].lastUpdatedStamp,
                bankName: "Made payroll"
            })
        )
        const add = {
            partyRelationshipId: state.anaEmp,
            bankName: "Ana Bank",
            accountNumber: "123456789",
            routingNumber: "011000015"
        }
        const refusals = {
            reader: code(run(state.reader, B, add)),
            otherPayroll: code(run(state.payrollB, B, add)),
            routing: code(run(state.payroll, B, Object.assign({}, add, {routingNumber: "12345"}))),
            missing: code(run(state.payroll, B, {partyRelationshipId: state.anaEmp, bankName: "Ana Bank"}))
        }
        const {as, asked} = ec.resource.script("component://mr-mantle/test/RecentAuthCalls.js")
        const unconfirmed = asked(as(state.payroll, 6, B, add))
        const added = run(state.payroll, B, add)
        const read = () => JSON.parse(JSON.stringify(run(state.payroll, G + "get#Compensation", {partyId: state.ana})))
        const first = read()
        const row = first.paymentMethods.find(method => method.paymentMethodId == added.paymentMethodId)
        const change = {partyRelationshipId: state.anaEmp, paymentMethodId: added.paymentMethodId, bankName: "Ana New Bank"}
        const stale = code(run(state.payroll, B, Object.assign({lastUpdatedStamp: 1}, change)))
        const changeUnconfirmed = asked(as(state.payroll, 6, B, Object.assign({lastUpdatedStamp: row.lastUpdatedStamp}, change)))
        const changed = as(state.payroll, 1, B, Object.assign({lastUpdatedStamp: row.lastUpdatedStamp}, change))
        const kitMethod = call("mantle.account.PaymentMethodServices.create#BankAccount", {
            ownerPartyId: state.kit,
            bankName: "Kit Bank",
            accountNumber: "55554444",
            routingNumber: "011000015"
        }).paymentMethodId
        const otherPerson = code(
            run(state.payroll, B, {
                partyRelationshipId: state.anaEmp,
                paymentMethodId: kitMethod,
                lastUpdatedStamp: rows("mantle.account.method.PaymentMethod", {paymentMethodId: kitMethod})[0].lastUpdatedStamp,
                bankName: "Taken"
            })
        )
        const method = id => rows("mantle.account.method.PaymentMethod", {paymentMethodId: id})[0]
        const auditedBy = (id, changedFieldName) =>
            rows("moqui.entity.EntityAuditLog", {
                changedEntityName: "mantle.account.method.PaymentMethod",
                changedFieldName,
                pkPrimaryValue: id
            }).map(row => row.changedByUserId)
        const notices = rows("moqui.security.user.NotificationMessage", {topic: "PayrollBankAccountChanged"})
        const bank = id => rows("mantle.account.method.BankAccount", {paymentMethodId: id})[0]
        return {
            refusals,
            unconfirmed: [unconfirmed, changeUnconfirmed],
            added: added.error,
            row,
            firstText: JSON.stringify(first),
            stale,
            changed: changed.error,
            newId: changed.paymentMethodId,
            oldId: added.paymentMethodId,
            oldEnded: method(added.paymentMethodId).thruDate != null,
            newPurpose: method(changed.paymentMethodId)?.purposeEnumId,
            newBank: bank(changed.paymentMethodId)?.bankName,
            newNumber: bank(changed.paymentMethodId)?.accountNumber,
            otherPerson,
            gusNothingOwed,
            gusOwed,
            devBoth,
            notPayroll,
            notified: [added.notifiedCount, changed.notifiedCount],
            noticeText: JSON.stringify(notices.map(row => row.messageJson || row.titleText || "")),
            noticeCount: notices.length,
            purposeBy: auditedBy(changed.paymentMethodId, "purposeEnumId"),
            endedBy: auditedBy(added.paymentMethodId, "thruDate")
        }
    },
    then(result) {
        result.refusals ==
            {
                reader: "PERMISSION_DENIED",
                otherPayroll: "RECORD_UNAVAILABLE",
                routing: "ROUTING_NUMBER_INVALID",
                missing: "BANK_DETAILS_REQUIRED"
            }
        result.unconfirmed == [true, true]
        result.added == ""
        result.row.payroll == true
        result.row.referenceText == "Ana Bank •••• 6789"
        !result.firstText.includes("123456789")
        result.stale == "REVISION_CHANGED"
        result.changed == ""
        result.newId != result.oldId
        result.oldEnded
        result.newPurpose == "PmpPayroll"
        result.newBank == "Ana New Bank"
        result.newNumber == "123456789"
        result.otherPerson == "PAYMENT_METHOD_UNAVAILABLE"
        result.gusNothingOwed == "EMPLOYMENT_ENDED"
        result.gusOwed == ""
        result.devBoth == "EMPLOYED_ELSEWHERE"
        result.notPayroll == "PAYMENT_METHOD_UNAVAILABLE"
        result.notified == [1, 1]
        result.noticeCount >= 2
        !result.noticeText.includes("123456789")
        result.purposeBy.includes(state.payroll)
        result.endedBy.includes(state.payroll)
    }
})

// SEC-BOS-114: a payroll editor who is an employee changes no pay input of their own employment (structure, profile, benefits,
// pay rate, payroll bank account): SELF_APPROVAL, the same calls answered for another employee. SEC-BOS-116: a tax profile's values are stored encrypted.
feature("a payroll editor changes no pay input of their own employment; a tax profile's values are stored encrypted", {
    when() {
        const self = person("SELFPAY")
        const selfEmp = employ(self, orgA)
        const editor = user("SELFPAY", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT"], [orgA], self)
        const profile = partyRelationshipId =>
            code(
                run(editor, G + "store#PayrollProfile", {
                    partyRelationshipId,
                    payrollLocalizationId: "PlzDemonstration",
                    profileValues: "levyRegion = NORTH",
                    expectedRevision: "0",
                    fromDate: dayText(-30)
                })
            )
        const assign = partyRelationshipId =>
            Array.from(
                run(editor, G + "assign#PayStructure", {
                    partyRelationshipIds: [partyRelationshipId],
                    payrollStructureId: state.extra,
                    payrollGroupId: state.group,
                    isPrimary: "N",
                    fromDate: dayText(-30),
                    preview: true
                }).rows || []
            ).map(row => row.reasonCode || row.outcome)
        const rate = partyId =>
            code(
                run(editor, "mantle.humanres.RateServices.create#RateAmount", {
                    partyId,
                    ratePurposeEnumId: "RaprVendor",
                    rateAmount: "99",
                    rateCurrencyUomId: "USD",
                    fromDate: since
                })
            )
        // round 2: the editor's own assignment and pay rate another editor set, ended or changed by the editor; the benefit
        // branch; a first salary by a repairer who is the employee; and the same profile store answered for another employee
        const ownAssigned = run(state.payroll, G + "assign#PayStructure", {partyRelationshipIds: [selfEmp], payrollStructureId: state.extra,
            payrollGroupId: state.group, isPrimary: "N", fromDate: dayText(-30)}).rows?.[0]?.payrollAssignmentId
        const ownAssignment = rows("mantle.humanres.payroll.PayrollAssignment", {payrollAssignmentId: ownAssigned})[0]
        const endOwn = code(run(editor, G + "assign#PayStructure", {end: true, payrollAssignmentId: ownAssigned,
            expectedRevision: String(ms(ownAssignment.lastUpdatedStamp)), reason: "Spec"}))
        const ownRateId = run(state.payroll, "mantle.humanres.RateServices.create#RateAmount", {partyId: self, ratePurposeEnumId: "RaprVendor",
            rateAmount: "50", rateCurrencyUomId: "USD", fromDate: since}).rateAmountId
        const updateOwnRate = code(run(editor, "mantle.humanres.RateServices.update#RateAmount", {rateAmountId: ownRateId, rateAmount: "90"}))
        const ownBenefit = code(run(editor, G + "store#PayrollProfile", {partyRelationshipId: selfEmp, benefitTypeId: "Health",
            fromDate: dayText(-30), expectedRevision: "0", cost: "10"}))
        const repairParty = person("SELFREPAIR")
        const repairEmp = employ(repairParty, orgA)
        const repairer = user("SELFREPAIR", ["PEOPLE_DIRECTORY_VIEW", "PAYROLL_VIEW", "PAYROLL_EDIT", "PAYROLL_REPAIR"], [orgA], repairParty)
        const ownSalary = code(run(repairer, SALARY, {partyRelationshipId: repairEmp, amount: "9000", currencyUomId: "USD",
            timePeriodTypeId: "PayrollMonth", fromDate: dayText(-10)}))
        const bank = partyRelationshipId => code(run(editor, G + "store#PayrollBankAccount", {partyRelationshipId, bankName: "Spec Bank",
            accountNumber: "44443333", routingNumber: "011000015"}))
        const otherProfile = profile(state.cyEmp)
        const stored = String(
            ec.entity.runSqlStatement(
                "transactional",
                `SELECT PROFILE_VALUES FROM PAYROLL_TAX_PROFILE WHERE PARTY_RELATIONSHIP_ID = '${state.anaEmp}'`,
                1
            ).records[0][0]
        )
        return {
            own: {profile: profile(selfEmp), assign: assign(selfEmp), rate: rate(self), end: endOwn, rateUpdate: updateOwnRate,
                benefit: ownBenefit, salary: ownSalary, bank: bank(selfEmp)},
            other: {assign: assign(state.cyEmp), rate: rate(state.cy), profile: otherProfile, bank: bank(state.cyEmp)},
            stored,
            read: rows("mantle.humanres.payroll.PayrollTaxProfile", {partyRelationshipId: state.anaEmp})[0].profileValues
        }
    },
    then({own, other, stored, read}) {
        own ==
            {
                profile: "SELF_APPROVAL",
                assign: ["SELF_APPROVAL"],
                rate: "SELF_APPROVAL",
                end: "SELF_APPROVAL",
                rateUpdate: "SELF_APPROVAL",
                benefit: "SELF_APPROVAL",
                salary: "SELF_APPROVAL",
                bank: "SELF_APPROVAL"
            }
        other == {assign: ["ready"], rate: "", profile: "", bank: ""}
        stored.startsWith("v2:") && !stored.includes("NORTH")
        read.includes("NORTH")
    }
})

feature("a replacement benefit keeps its own ID when it starts on a cancelled benefit's date", {
    when() {
        const read = partyId => run(state.payroll, G + "get#Compensation", {partyId})
        const benefit = (values, partyId = state.ben, partyRelationshipId = state.benEmp) =>
            run(state.payroll, G + "store#PayrollProfile", Object.assign({
                partyRelationshipId,
                benefitTypeId: "Health",
                expectedRevision: read(partyId).benefitRevision
            }, values))
        const fromDate = dayText(20)
        const first = benefit({fromDate})
        const cancellation = {endBenefit: true, employmentBenefitId: first.employmentBenefitId, thruDate: dayText(10)}
        const cancelled = benefit(cancellation)
        const replacement = benefit({fromDate})
        const wrongOwner = benefit({endBenefit: true, employmentBenefitId: replacement.employmentBenefitId}, state.ana, state.anaEmp)
        const stale = benefit(cancellation)
        const ambiguous = benefit({endBenefit: true, benefitFromDate: fromDate})
        const ended = benefit({endBenefit: true, employmentBenefitId: replacement.employmentBenefitId, thruDate: dayText(30)})
        return {
            ids: [first.employmentBenefitId, replacement.employmentBenefitId],
            ended: [cancelled.employmentBenefitId, ended.employmentBenefitId],
            errors: [wrongOwner, stale, ambiguous].map(code),
            history: read(state.ben).benefits.map(row => [row.employmentBenefitId, row.thruDateText, row.state])
        }
    },
    then({ids, ended, errors, history}) {
        ids.every(Boolean)
        ids[0] != ids[1]
        ended == ids
        errors == ["RECORD_UNAVAILABLE", "BENEFIT_ENDED", "RECORD_UNAVAILABLE"]
        history.length == 2
        history.every(row => ids.includes(row[0]) && !!row[1])
        history.find(row => row[0] === ids[0])[2] == "ended"
        history.find(row => row[0] === ids[1])[2] == "future"
    }
})

feature("a tax profile that could not be decrypted is shown as not readable and stays as it is until its values are entered again", {
    when() {
        const keys = ec.resource.script("component://mr-mantle/test/LostKeys.js")
        const inEffect = () =>
            rows("mantle.humanres.payroll.PayrollTaxProfile", {partyRelationshipId: state.anaEmp}).find(row => row.thruDate == null)
        const at = ["PAYROLL_TAX_PROFILE", "PROFILE_VALUES", "PAYROLL_TAX_PROFILE_ID", inEffect().payrollTaxProfileId]
        const lost = keys.lose(...at)
        const read = () => run(state.payroll, G + "get#Compensation", {partyId: state.ana})
        const shown = read()
        const store = profileValues =>
            code(
                run(state.payroll, G + "store#PayrollProfile", {
                    partyRelationshipId: state.anaEmp,
                    payrollLocalizationId: "PlzDemonstration",
                    profileValues,
                    expectedRevision: read().profile?.revision
                })
            )
        // the form as it was opened, with no value
        const unchanged = store({levyRegion: "", levyExempt: ""})
        const kept = keys.stored(...at) === lost && inEffect().payrollTaxProfileId === at[3]
        const entered = store({levyRegion: "NORTH"})
        const after = read()
        return {shown, unchanged, kept, entered, after}
    },
    then({shown, unchanged, kept, entered, after}) {
        shown.profile.isUnreadable
        shown.profile.fields.every(field => field.value == null && field.valueText === "Not readable")
        shown.readiness.reasonCode == "PROFILE_UNREADABLE"
        unchanged == "FIELD_REQUIRED"
        kept
        entered == ""
        !after.profile.isUnreadable
        after.readiness.state == "ready"
    }
})

feature("concurrent first salaries, bands and benefits serialize by employment or grade", {
    when() {
        const results = []
        const partyRelationshipId = state.miaEmp
        const payGradeId = prefix + "_BAND"
        for (const [entity, key] of [
            ["employment.EmploymentSalary", {partyRelationshipId, amount: "4000"}],
            ["employment.EmploymentBenefit", {partyRelationshipId, benefitTypeId: "Health"}],
            ["rate.PayGradeSalary", {payGradeId, amount: "4100"}]
        ]) {
            results.push(parallel(2, (i, p) => {
                ec.artifactExecution.disableAuthz()
                try {
                    call("create#mantle.humanres." + p.entity, Object.assign({fromDate: p.date + i}, p.key))
                    return "written"
                } catch (error) {
                    ec.message.clearErrors()
                    return String(error.message)
                }
            }, {entity, key, date: dayMs(1)}, {transaction: false}))
        }
        return {results}
    },
    then({results}) {
        results.every(pair => pair.includes("written"))
        results.every(pair => pair.some(message => message.includes("DATED_OVERLAP")))
    }
})
