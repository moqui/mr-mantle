// Manufacturing P2's method services (impl-manufacturing P2): operation templates and their dated instructions, copying
// them into a routing, the release request and its notices, a BOM consuming at the routing's second operation, the
// validation's cycle and overlapping window, the clone, and the BOM and routing CSV imports; and the operations of a draft
// placed and linked as the lanes of a routing do it (store#RoutingOperation place, linkAction). Its own organization, users in
// spec-local groups holding the Moqui permissions, products and work center; nothing from BOSS.
const S = "mantle.product.BomServices.",
    R = "mantle.work.RoutingServices."
const find = (n, p = {}) => ec.entity.find(n).condition(p).disableAuthz(),
    one = (n, p) => find(n, p).one(),
    list = (n, p) => Array.from(find(n, p).list())
function as(user, fn) {
    login(user)
    ec.artifactExecution.disableAuthz()
    try {
        return fn()
    } finally {
        ec.message.clearErrors()
        login("john.doe")
    }
}
function invoke(n, p) {
    try {
        const out = call(n, p) || {},
            error = ec.message.getErrorsString()
        ec.message.clearErrors()
        return Object.assign({}, out, {error})
    } catch (e) {
        ec.message.clearErrors()
        return {error: String(e.message || e)}
    }
}
const ORG = "MTT_ORG"
let cutId, weldId, routeId, bomId
spec({
    setupSpec() {
        as("john.doe", () => {
            const groups = {
                MTT_METHOD_VIEW: ["METHOD_VIEW"],
                MTT_METHOD_EDIT: ["METHOD_VIEW", "METHOD_EDIT"],
                MTT_METHOD_APPROVE: ["METHOD_VIEW", "METHOD_APPROVE"]
            }
            for (const [group, permissions] of Object.entries(groups)) {
                call("create#moqui.security.UserGroup", {userGroupId: group})
                for (const permission of permissions)
                    call("create#moqui.security.UserGroupPermission", {
                        userGroupId: group,
                        userPermissionId: permission,
                        fromDate: "2000-01-01T00:00:00Z"
                    })
            }
            for (const id of [ORG, "MTT_OTHER"]) {
                call("create#mantle.party.Party", {partyId: id, partyTypeEnumId: "PtyOrganization"})
                call("create#mantle.party.Organization", {partyId: id, organizationName: id})
                call("create#mantle.party.PartyRole", {partyId: id, roleTypeId: "OrgInternal"})
            }
            // MTT_FAR_APPROVER approves methods of the other organization only: no notice of this one's requests
            for (const [id, group, organizationId = ORG] of [
                ["MTT_ENGINEER", "MTT_METHOD_EDIT"],
                ["MTT_APPROVER", "MTT_METHOD_APPROVE"],
                ["MTT_READER", "MTT_METHOD_VIEW"],
                ["MTT_FAR_APPROVER", "MTT_METHOD_APPROVE", "MTT_OTHER"]
            ]) {
                call("create#mantle.party.Party", {partyId: id, partyTypeEnumId: "PtyPerson"})
                call("create#mantle.party.Person", {partyId: id, firstName: id})
                call("create#moqui.security.UserAccount", {
                    userId: id,
                    username: id.toLowerCase(),
                    partyId: id,
                    currentPassword: "16ac58bbfa332c1c55bd98b53e60720bfa90d394",
                    passwordHashType: "SHA"
                })
                call("create#moqui.security.UserGroupMember", {userId: id, userGroupId: group, fromDate: "2000-01-01T00:00:00Z"})
                call("create#mantle.party.PartyRelationship", {
                    fromPartyId: id,
                    toPartyId: organizationId,
                    relationshipTypeEnumId: "PrtAgent",
                    toRoleTypeId: "OrgInternal",
                    fromDate: "2000-01-01T00:00:00Z"
                })
            }
            for (const [id, owner, type] of [
                ["MTT_FIN", ORG, "PtAsset"],
                ["MTT_FIN2", ORG, "PtAsset"],
                ["MTT_SUB", ORG, "PtAsset"],
                ["MTT_RAW", ORG, "PtAsset"],
                ["MTT_KIT", ORG, "PtPickAssembly"]
            ])
                call("create#mantle.product.Product", {
                    productId: id,
                    productName: id,
                    ownerPartyId: owner,
                    productTypeEnumId: type,
                    amountUomId: "OTH_ea"
                })
            for (const [facilityId, facilityName] of [
                ["MTT_CENTER", "Template line"],
                ["MTT_BENCH", "Bench"]
            ]) {
                call("create#mantle.facility.Facility", {
                    facilityId,
                    facilityName,
                    ownerPartyId: ORG,
                    facilityTypeEnumId: "FcTpWarehouse"
                })
                call("create#mantle.work.production.WorkCenter", {facilityId, changeReason: "Spec line"})
            }
        })
    },
    cleanup() {
        ec.message.clearErrors()
        ec.artifactExecution.enableAuthz()
    }
})
const template = name => ({
    organizationPartyId: ORG,
    workEffortName: name,
    estimatedSetupTime: 0.5,
    estimatedWorkTime: 0.1,
    timeUomId: "TF_hr",
    methodBatchQuantity: 1,
    methodQuantityUomId: "OTH_ea",
    methodWorkCenterId: "MTT_CENTER",
    methodRequiredEvidence: "Photo of the joint",
    changeReason: "Operation catalogue"
})
feature("an engineer keeps operation templates and publishes dated instructions; a reader reads them without times", {
    when() {
        return as("mtt_engineer", () => {
            const cut = invoke(R + "store#OperationTemplate", template("Cut")),
                weld = invoke(R + "store#OperationTemplate", template("Weld"))
            cutId = cut.template?.workEffortId
            weldId = weld.template?.workEffortId
            const first = invoke(R + "store#OperationInstruction", {
                workEffortId: weldId,
                contentText: "# Weld\nClamp, tack, weld.",
                filename: "weld.md",
                changeReason: "First instruction"
            })
            const second = invoke(R + "store#OperationInstruction", {
                workEffortId: weldId,
                contentText: "# Weld\nClamp, tack, weld, inspect.",
                filename: "weld.md",
                fromDate: Date.now() + 60000,
                changeReason: "Second instruction"
            })
            // the instruction is kept on the entity: the generic file services can neither remove nor replace it
            const C = "mantle.work.effort.WorkEffortContent"
            const removed = invoke("delete#" + C, {workEffortContentId: first.workEffortContentId}),
                replaced = invoke("update#" + C, {
                    workEffortContentId: first.workEffortContentId,
                    contentLocation: "dbresource://mantle/content/elsewhere.md"
                }),
                forged = invoke("create#" + C, {
                    workEffortId: weldId,
                    contentTypeEnumId: "WectInstruction",
                    contentLocation: "dbresource://mantle/content/forged.md",
                    fromDate: Date.now() + 120000
                }),
                kept = one(C, {workEffortContentId: first.workEffortContentId})
            const noUnit = invoke(R + "store#OperationTemplate", Object.assign(template("No unit"), {methodQuantityUomId: null}))
            const reader = as("mtt_reader", () => ({
                found: invoke(R + "find#OperationTemplates", {organizationPartyId: ORG, text: "WELD"}),
                store: invoke(R + "store#OperationTemplate", template("Refused"))
            }))
            return {cut, weld, first, second, removed, replaced, forged, kept, noUnit, reader}
        })
    },
    then({cut, weld, first, second, removed, replaced, forged, kept, noUnit, reader}) {
        cut.error == ""
        weld.error == ""
        weld.template.methodRequiredEvidence == "Photo of the joint"
        first.error == ""
        first.instructionRows[0].contentHash.length == 64
        second.error == ""
        second.instructionRows.length == 2
        // the first is in effect until the second starts
        second.instructionRows[1].thruDate != null
        second.template.instruction.workEffortContentId == first.workEffortContentId
        removed.error.includes("cannot be removed")
        replaced.error.includes("cannot be changed")
        forged.error.includes("store#OperationInstruction")
        kept.contentLocation == first.instructionRows[0].contentLocation
        kept.contentHash == first.instructionRows[0].contentHash
        noUnit.error.includes("unit")
        reader.found.error == ""
        reader.found.templateRows.length == 1
        reader.found.templateRows[0].estimatedSetupTime === undefined
        reader.found.templateRows[0].instruction != null
        reader.store.error.includes("edit authority")
    }
})
feature("a routing is built from two templates; archive blocks new copies; only the approver releases, on request", {
    when() {
        const built = as("mtt_engineer", () => {
            const route = invoke(R + "store#Routing", {organizationPartyId: ORG, workEffortName: "Frame", changeReason: "New"})
            routeId = route.routing?.workEffortId
            const copied = invoke(R + "copy#RoutingOperations", {
                workEffortId: routeId,
                sourceWorkEffortIds: [cutId, weldId],
                changeReason: "From the catalogue"
            })
            const archived = invoke(R + "store#OperationTemplate", {
                workEffortId: cutId,
                methodArchived: "Y",
                changeReason: "Retired cut"
            })
            const blocked = invoke(R + "copy#RoutingOperations", {
                workEffortId: routeId,
                sourceWorkEffortIds: [cutId],
                changeReason: "Refused"
            })
            const detail = call(R + "get#RoutingDetail", {workEffortId: routeId})
            const release = invoke(R + "release#RoutingDraft", {
                workEffortId: routeId,
                expectedRevision: detail.expectedRevision,
                changeReason: "Refused"
            })
            const requested = invoke(R + "request#RoutingRelease", {workEffortId: routeId, changeReason: "Ready"})
            return {route, copied, archived, blocked, release, requested}
        })
        const inbox = () =>
            list("moqui.security.user.NotificationMessage", {topic: "RoutingRelease", recordId: routeId}).flatMap(message =>
                list("moqui.security.user.NotificationMessageUser", {notificationMessageId: message.notificationMessageId})
            )
        const before = inbox().map(row => ({userId: row.userId, viewed: !!row.viewedDate}))
        const released = as("mtt_approver", () => {
            const detail = call(R + "get#RoutingDetail", {workEffortId: routeId})
            return invoke(R + "release#RoutingDraft", {
                workEffortId: routeId,
                expectedRevision: detail.expectedRevision,
                changeReason: "Frame routing approved"
            })
        })
        return Object.assign(built, {before, after: inbox().map(row => !!row.viewedDate), released})
    },
    then({copied, archived, blocked, release, requested, before, after, released}) {
        copied.error == ""
        copied.copiedOperationIds.length == 2
        copied.operationRows.length == 2
        copied.operationRows.map(o => o.workEffortName).join(",") == "Cut,Weld"
        one("mantle.work.method.WorkEffortMethod", {workEffortId: copied.copiedOperationIds[1]}).sourceWorkEffortId == weldId
        archived.error == ""
        blocked.error.includes("archived")
        release.error.includes("approve authority")
        requested.error == ""
        requested.notified == true
        before.some(row => row.userId === "MTT_APPROVER" && !row.viewed)
        !before.some(row => row.userId === "MTT_ENGINEER")
        !before.some(row => row.userId === "MTT_FAR_APPROVER")
        released.error == ""
        released.releasedOperationRows.length == 2
        after.length > 0 && after.every(Boolean)
    }
})
feature("a BOM consumes at the second operation; validation names a cycle and an overlapping window", {
    when() {
        const ops = as("mtt_reader", () => call(R + "get#RoutingDetail", {workEffortId: routeId})).releasedOperationRows
        const engineer = as("mtt_engineer", () => {
            const bom = invoke(S + "store#Bom", {
                productId: "MTT_FIN",
                organizationPartyId: ORG,
                routingWorkEffortId: routeId,
                changeReason: "Frame method"
            })
            bomId = bom.productBom?.productBomId
            const line = invoke(S + "store#BomItem", {
                productBomId: bomId,
                productId: "MTT_RAW",
                quantity: 2,
                operationWorkEffortId: ops[1].workEffortId,
                changeReason: "Consumed at welding"
            })
            const sub = call(S + "store#Bom", {productId: "MTT_SUB", organizationPartyId: ORG, changeReason: "Sub"}).productBom
            call(S + "store#BomItem", {productBomId: sub.productBomId, productId: "MTT_FIN", quantity: 1, changeReason: "Loop"})
            return {bom, line, sub}
        })
        const approve = id =>
            as("mtt_approver", () => {
                const d = call(S + "get#BomDetail", {productBomId: id})
                return invoke(S + "release#BomDraft", {
                    productBomId: id,
                    expectedRevision: d.expectedRevision,
                    changeReason: "Ok"
                })
            })
        const first = approve(bomId),
            sub = approve(engineer.sub.productBomId)
        const cycle = as("mtt_engineer", () => {
            call(S + "store#BomItem", {productBomId: bomId, productId: "MTT_SUB", quantity: 1, changeReason: "Makes a loop"})
            return invoke(S + "validate#BomDraft", {productBomId: bomId})
        })
        // a release scheduled ahead: a draft validated for before it overlaps its window
        const later = Date.now() + 3600000
        const scheduled = as("mtt_approver", () => {
            const d = call(S + "get#BomDetail", {productBomId: engineer.sub.productBomId})
            return invoke(S + "release#BomDraft", {
                productBomId: engineer.sub.productBomId,
                expectedRevision: d.expectedRevision,
                fromDate: later,
                changeReason: "Scheduled"
            })
        })
        const overlap = as("mtt_engineer", () => {
            call(S + "store#BomItem", {
                productBomId: engineer.sub.productBomId,
                productId: "MTT_RAW",
                quantity: 1,
                changeReason: "Another draft"
            })
            return invoke(S + "validate#BomDraft", {productBomId: engineer.sub.productBomId})
        })
        const lineRow = one("mantle.product.bom.ProductBomItem", {productBomItemId: engineer.line.bomItemId})
        return {engineer, first, sub, cycle, scheduled, overlap, lineRow, secondOp: ops[1].workEffortId}
    },
    then({engineer, first, sub, cycle, scheduled, overlap, lineRow, secondOp}) {
        engineer.bom.error == ""
        engineer.line.error == ""
        first.error == ""
        first.bomItemRows[0].operationWorkEffortId == secondOp
        sub.error == ""
        cycle.valid == false
        cycle.findings.some(f => f.message.includes("BOM cycle"))
        scheduled.error == ""
        overlap.valid == false
        overlap.findings.some(f => f.message.includes("Overlapping effective window"))
        lineRow.statusId == "PbiReleased"
    }
})
feature("a clone copies the released method as drafts; CSV imports apply the good version and name the bad one", {
    when() {
        return as("mtt_engineer", () => {
            const clone = invoke(S + "clone#Bom", {
                productBomId: bomId,
                methodCode: "ALT",
                asOfDate: ec.user.nowTimestamp,
                changeReason: "Alternative"
            })
            const bomCsv = [
                "productId,methodCode,componentProductId,quantity,quantityUomId",
                "MTT_FIN2,MAIN,MTT_RAW,3,OTH_ea",
                "MTT_SUB,CSV,MTT_RAW,1,NOT_A_UNIT",
                "MTT_KIT,MAIN,MTT_RAW,1,OTH_ea"
            ].join("\n")
            const preview = invoke(S + "import#BomCsv", {organizationPartyId: ORG, csvText: bomCsv, changeReason: "Import"})
            const applied = invoke(S + "import#BomCsv", {
                organizationPartyId: ORG,
                csvText: bomCsv,
                preview: false,
                changeReason: "Import"
            })
            const failedBeforeCorrection = list("mantle.product.bom.ProductBom", {productId: "MTT_SUB", methodCode: "CSV"})
            const originalId = applied.versionRows[0].recordId
            const line = list("mantle.product.bom.ProductBomItem", {productBomId: originalId})[0]
            invoke(S + "store#BomItem", {
                productBomId: originalId,
                bomItemId: line.productBomItemId,
                quantity: 5,
                changeReason: "Adjust draft"
            })
            const correctedCsv = bomCsv.replace("NOT_A_UNIT", "OTH_ea") + "\nMTT_SUB,CSV,MTT_RAW,1,OTH_ea"
            const retry = invoke(S + "import#BomCsv", {
                organizationPartyId: ORG,
                csvText: correctedCsv,
                preview: false,
                changeReason: "Correct unit"
            })
            const repeated = invoke(S + "import#BomCsv", {
                organizationPartyId: ORG,
                csvText: correctedCsv,
                preview: false,
                changeReason: "Retry"
            })
            const routingCsv = [
                "routingName,operationName,setupTime,runTime,quantityUomId,workCenterId",
                "Paint,Prime,0.2,0.05,OTH_ea,MTT_CENTER",
                "Paint,Coat,0.2,0.05,OTH_ea,MTT_CENTER",
                "Pack,Box,0,0.01,OTH_ea,NO_CENTER"
            ].join("\n")
            const routes = invoke(R + "import#RoutingCsv", {
                organizationPartyId: ORG,
                csvText: routingCsv,
                preview: false,
                changeReason: "Import"
            })
            const reader = as("mtt_reader", () =>
                invoke(S + "import#BomCsv", {organizationPartyId: ORG, csvText: bomCsv, changeReason: "Refused"})
            )
            return {clone, preview, applied, failedBeforeCorrection, retry, repeated, routes, reader}
        })
    },
    then({clone, preview, applied, failedBeforeCorrection, retry, repeated, routes, reader}) {
        clone.error == ""
        clone.productBom.methodCode == "ALT"
        clone.draftItemRows.length == 1
        preview.error == ""
        preview.preview == true
        preview.readyCount == 1
        preview.versionRows.find(v => v.productId === "MTT_SUB").status == "failed"
        preview.versionRows.find(v => v.productId === "MTT_KIT").status == "skipped"
        applied.importedCount == 1
        applied.failedCount == 1
        applied.versionRows.find(v => v.productId === "MTT_SUB").messages[0].includes("Line 3")
        list("mantle.product.bom.ProductBom", {productId: "MTT_FIN2"}).length == 1
        list("mantle.product.bom.ProductBomItem", {productBomId: applied.versionRows[0].recordId, statusId: "PbiDraft"}).length == 1
        failedBeforeCorrection.length == 0
        retry.importedCount == 1
        retry.failedCount == 0
        retry.versionRows.find(v => v.productId === "MTT_FIN2").status == "skipped"
        repeated.importedCount == 0
        repeated.skippedCount == 3
        toDecimal(list("mantle.product.bom.ProductBomItem", {productBomId: applied.versionRows[0].recordId})[0].quantity).eq(5) == true
        list("mantle.product.bom.ProductBomItem", {productBomId: retry.versionRows[1].recordId, statusId: "PbiDraft"}).length == 2
        routes.importedCount == 1
        routes.failedCount == 1
        list("mantle.work.effort.WorkEffort", {parentWorkEffortId: routes.versionRows[0].recordId}).length == 2
        reader.error.includes("edit authority")
    }
})
// the lanes routing: Saw 10, Drill 20, Glue 21, each a draft, and calls of an engineer on it with the revision just read
let lanesId, saw, drill, glue
const lanesDetail = (p = {}) => call(R + "get#RoutingDetail", Object.assign({workEffortId: lanesId}, p))
const drawn = p =>
    invoke(
        R + "store#RoutingOperation",
        Object.assign({expectedRevision: lanesDetail().expectedRevision, changeReason: "Drawn"}, p)
    )
const orderOf = detail => detail.nextOperationRows.map(o => o.workEffortName + " " + o.sequenceNum).join(", ")
const approveLanes = () =>
    as("mtt_approver", () =>
        invoke(R + "release#RoutingDraft", {
            workEffortId: lanesId,
            expectedRevision: lanesDetail().expectedRevision,
            changeReason: "Lanes approved"
        })
    )
feature("a draft's operation takes a work center and a place in the sequence; what stays as it is writes nothing", {
    when() {
        return as("mtt_engineer", () => {
            lanesId = call(R + "store#Routing", {organizationPartyId: ORG, workEffortName: "Lanes", changeReason: "New"}).routing
                .workEffortId
            const add = (workEffortName, sequenceNum) =>
                call(R + "store#RoutingOperation", {
                    workEffortId: lanesId,
                    workEffortName,
                    sequenceNum,
                    estimatedWorkTime: 2,
                    methodWorkCenterId: "MTT_CENTER",
                    changeReason: "New"
                }).operationWorkEffortId
            saw = add("Saw", 10)
            drill = add("Drill", 20)
            glue = add("Glue", 21)
            const start = lanesDetail()
            const same = drawn({
                operationWorkEffortId: drill,
                place: true,
                previousOperationId: saw,
                methodWorkCenterId: "MTT_CENTER"
            })
            const kept = lanesDetail().expectedRevision === start.expectedRevision
            const center = drawn({
                operationWorkEffortId: drill,
                place: true,
                previousOperationId: saw,
                methodWorkCenterId: "MTT_BENCH"
            })
            const last = drawn({operationWorkEffortId: saw, place: true, previousOperationId: glue})
            const first = drawn({operationWorkEffortId: glue, place: true, previousOperationId: null, methodWorkCenterId: ""})
            // no number is free between Glue 10 and a Drill put at 11: Drill goes up by one
            call(R + "store#RoutingOperation", {operationWorkEffortId: drill, sequenceNum: 11, changeReason: "Close"})
            const between = drawn({operationWorkEffortId: saw, place: true, previousOperationId: glue})
            const stale = drawn({operationWorkEffortId: saw, place: true, expectedRevision: start.expectedRevision})
            const blind = drawn({operationWorkEffortId: saw, place: true, expectedRevision: null})
            const unexplained = drawn({operationWorkEffortId: saw, place: true, changeReason: ""})
            const elsewhere = drawn({operationWorkEffortId: saw, place: true, previousOperationId: weldId})
            const notCenter = drawn({
                operationWorkEffortId: saw,
                place: true,
                previousOperationId: glue,
                methodWorkCenterId: "MTT_NONE"
            })
            const reader = as("mtt_reader", () => ({
                refused: drawn({operationWorkEffortId: saw, place: true}),
                detail: lanesDetail()
            }))
            return {
                start,
                same,
                kept,
                center,
                last,
                first,
                between,
                stale,
                blind,
                unexplained,
                elsewhere,
                notCenter,
                reader,
                end: lanesDetail()
            }
        })
    },
    then({start, same, kept, center, last, first, between, stale, blind, unexplained, elsewhere, notCenter, reader, end}) {
        orderOf(start) == "Saw 10, Drill 20, Glue 21"
        start.placeAllowed == true
        same.error == ""
        same.changed == false
        kept == true
        center.error == ""
        center.nextOperationRows[1].methodWorkCenterId == "MTT_BENCH"
        center.nextOperationRows[1].estimatedWorkTime == 2
        orderOf(center) == "Saw 10, Drill 20, Glue 21"
        orderOf(last) == "Drill 20, Glue 21, Saw 31"
        // a place alone keeps the work center
        last.nextOperationRows[2].methodWorkCenterId == "MTT_CENTER"
        orderOf(first) == "Glue 10, Drill 20, Saw 31"
        first.nextOperationRows[0].methodWorkCenterId == null
        orderOf(between) == "Glue 10, Saw 11, Drill 12"
        stale.error.includes("changed")
        blind.error.includes("expected revision")
        unexplained.error.includes("change reason")
        elsewhere.error.includes("not in this routing")
        notCenter.error != ""
        reader.refused.error.includes("edit authority")
        reader.detail.placeAllowed == false
        reader.detail.nextOperationRows.length == 3
        reader.detail.nextOperationRows[0].estimatedWorkTime === undefined
        orderOf(end) == orderOf(between)
    }
})
feature("an arrow is one predecessor more or less; one that makes a loop is refused, in the operation's form too", {
    when() {
        return as("mtt_engineer", () => {
            const link = (operationWorkEffortId, predecessorWorkEffortId, linkAction = "add") =>
                drawn({operationWorkEffortId, predecessorWorkEffortId, linkAction})
            const order = link(drill, saw, "remove")
            const added = link(saw, glue),
                second = link(drill, saw),
                again = link(drill, saw)
            const loop = link(glue, drill),
                self = link(glue, glue)
            const form = invoke(R + "store#RoutingOperation", {
                operationWorkEffortId: glue,
                methodPredecessorIds: drill,
                changeReason: "Loop"
            })
            const foreign = link(drill, weldId),
                other = link(drill, glue, "turn")
            const removed = link(drill, saw, "remove")
            // a draft from before the check, or a data load: Glue is in two loops, and each arrow of them can be taken away
            const loops = [
                [glue, saw],
                [glue, drill],
                [drill, glue]
            ]
            for (const [workEffortId, predecessorWorkEffortId] of loops)
                call("create#mantle.work.method.WorkEffortMethodPredecessor", {workEffortId, predecessorWorkEffortId})
            const looped = call(R + "validate#RoutingDraft", {workEffortId: lanesId}).valid
            const untied = loops.map(([operation, predecessor]) => link(operation, predecessor, "remove").error)
            return {
                order,
                added,
                second,
                again,
                loop,
                self,
                form,
                foreign,
                other,
                removed,
                looped,
                untied,
                valid: call(R + "validate#RoutingDraft", {workEffortId: lanesId}).valid
            }
        })
    },
    then({order, added, second, again, loop, self, form, foreign, other, removed, looped, untied, valid}) {
        const waits = detail => detail.nextOperationRows.map(o => o.methodPredecessorIds || "").join("|")
        order.error.includes("not a predecessor")
        waits(added) == "|" + glue + "|"
        waits(second) == "|" + glue + "|" + saw
        again.changed == false
        loop.error.includes("wait for itself")
        self.error.includes("wait for itself")
        form.error.includes("wait for itself")
        foreign.error.includes("not in this routing")
        other.error.includes("Add or remove")
        waits(removed) == "|" + glue + "|"
        looped == false
        untied.join("|") == "||"
        valid == true
    }
})
feature("nothing drawn changes a routing whose release is requested, nor an operation as released", {
    when() {
        const place = p => as("mtt_engineer", () => drawn(Object.assign({place: true, previousOperationId: drill}, p)))
        const requested = as("mtt_engineer", () => {
            // Glue 10, Drill 11, Saw 12: no number is free between Glue and Drill
            for (const [operationWorkEffortId, sequenceNum] of [
                [drill, 11],
                [saw, 12]
            ])
                call(R + "store#RoutingOperation", {operationWorkEffortId, sequenceNum, changeReason: "Close"})
            call(R + "request#RoutingRelease", {workEffortId: lanesId, changeReason: "Ready"})
            return lanesDetail()
        })
        const waiting = place({operationWorkEffortId: saw}),
            waitingArrow = place({operationWorkEffortId: drill, place: false, linkAction: "add", predecessorWorkEffortId: glue})
        const released = approveLanes()
        const standards = () =>
            list("mantle.work.method.RoutingOperationStandard", {routingWorkEffortId: lanesId}).map(row => row.getMap())
        const before = JSON.stringify(standards())
        const whole = place({operationWorkEffortId: saw})
        // Saw's standards staged: Saw can move, Glue and Drill stay as released
        as("mtt_engineer", () => call(R + "store#RoutingOperation", {operationWorkEffortId: saw, changeReason: "Stage"}))
        const other = place({operationWorkEffortId: glue}),
            arrow = place({operationWorkEffortId: drill, place: false, linkAction: "add", predecessorWorkEffortId: saw}),
            pushed = place({operationWorkEffortId: saw, previousOperationId: glue})
        // a request that names an arrow or a place and leaves out the rest is held as one, never saved as the operation's form
        const noAction = place({
                operationWorkEffortId: drill,
                place: false,
                previousOperationId: null,
                predecessorWorkEffortId: glue
            }),
            noActionDraft = place({operationWorkEffortId: saw, place: false, predecessorWorkEffortId: glue}),
            noPlace = place({operationWorkEffortId: drill, place: false, previousOperationId: glue})
        const states = as("mtt_engineer", () => lanesDetail()).nextOperationRows.map(o => o.workEffortName + " " + o.methodDraft)
        const moved = place({operationWorkEffortId: saw, previousOperationId: null})
        const earlier = as("mtt_engineer", () => lanesDetail({asOfDate: "2020-01-01T00:00:00Z"}))
        const past = place({operationWorkEffortId: saw, previousOperationId: glue, asOfDate: "2020-01-01T00:00:00Z"})
        return {
            requested,
            waiting,
            waitingArrow,
            released,
            whole,
            other,
            arrow,
            pushed,
            noAction,
            noActionDraft,
            noPlace,
            states,
            moved,
            earlier,
            past,
            before,
            after: JSON.stringify(standards())
        }
    },
    then({
        requested,
        waiting,
        waitingArrow,
        released,
        whole,
        other,
        arrow,
        pushed,
        noAction,
        noActionDraft,
        noPlace,
        states,
        moved,
        earlier,
        past,
        before,
        after
    }) {
        requested.placeAllowed == false
        requested.placeHeldReason.includes("waits for approval")
        waiting.error.includes("waits for approval")
        waitingArrow.error.includes("waits for approval")
        released.error == ""
        released.released == true
        whole.error.includes("as released")
        other.error.includes("as released")
        arrow.error.includes("as released")
        // it would give Drill another number
        pushed.error.includes("Drill is as released")
        noAction.error.includes("as released")
        noActionDraft.error.includes("Add or remove")
        noPlace.error.includes("as released")
        states.join() == "Glue N,Drill N,Saw Y"
        moved.error == ""
        orderOf(moved) == "Saw 5, Glue 10, Drill 11"
        moved.releasedOperationRows.map(o => o.workEffortName).join() == "Glue,Drill,Saw"
        earlier.placeHeldReason.includes("earlier release")
        past.error.includes("earlier release")
        after == before
    }
})
