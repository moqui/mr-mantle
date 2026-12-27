// Regression spec for interactive case operations, reserved status contexts, Smithy surface gate, and status audit logs:
// - operation= and operation-ref= declared on the 9 interactive order/shipment/invoice/payment services.
// - reserved status prefixes surface/ and journey/ enforced on create#GitCommitStatus.
// - SmithySurfaceServices.check#MergeRequest and SECA on merge request events grade unchanged, minor
//   (missing vs provided ## Surface changes reason), and significant (unapproved vs approved by
//   pathApproverGroupId on current head, invalidated by new push), writing surface/review and updating one comment.
// - Shipment.statusId and WorkEffort.statusId have enable-audit-log enabled and record EntityAuditLog rows.
// Run: ./moq test mr-mantle --spec SmithySurfaceGateAndCaseOps
const lib = ec.resource.script("component://mr-mantle/test/smithy/SmithySpecLib.js")
const SITE = "SMSF_SITE"
const APPROVER_GROUP = "SMSF_SURFACE_APPROVERS"
const ids = {}

const op = (username, operation, input) => lib.op(username, SITE, operation, {repositoryId: ids.repositoryId, ...input})
const save = (username, input) => op(username, "commitFile", {operationId: "smsf-save-" + ec.user.randomString(10), ...input})
const request = (username, mergeRequestNum) => op(username, "getMergeRequest", {mergeRequestNum})
const mrRow = mergeRequestNum =>
    ec.entity
        .find("moqui.resource.GitMergeRequest")
        .condition({repositoryId: ids.repositoryId, mergeRequestNum})
        .disableAuthz()
        .one()
const smithyMr = mergeRequestId =>
    ec.entity.find("mantle.smithy.SmithyMergeRequest").condition({mergeRequestId}).disableAuthz().one()
const surfaceComments = mergeRequestId => {
    const row = smithyMr(mergeRequestId)
    if (!row) return []
    return Array.from(
        ec.entity
            .find("mantle.forum.ForumPostState")
            .condition({rootCommEventId: row.rootCommEventId, postKindCode: "surface"})
            .disableAuthz()
            .list()
    )
}
const surfaceCheck = mergeRequestNum => {
    const read = request(lib.OPERATOR, mergeRequestNum)
    return read.checkList.find(check => check.context === "surface/review") || null
}

const BASE_SERVICES = [
    "service demo.SampleServices.do#Thing authenticate=true read-only=N transaction=use-or-begin type=inline",
    "service demo.SampleServices.do#Thing in itemId required=Y type=String",
    ""
].join("\n")

const BASE_ENTITIES = [
    "entity demo.SampleItem field sampleItemId pk=Y type=id",
    "entity demo.SampleItem field description pk=N type=text-medium",
    ""
].join("\n")

const BASE_AUTHZ = ["authz DEMO_GROUP artifact=demo.SampleServices action=all", ""].join("\n")

spec({
    requires: ["git"],
    setupSpec() {
        login(lib.OPERATOR)
        lib.site(SITE)
        for (const name of ["SMSF_OWNER", "SMSF_APPROVER", "SMSF_DEV", "SMSF_OTHER"]) {
            lib.account(SITE, name, {handle: name.toLowerCase().replace("_", "")})
        }
        ids.groupId = lib.createGroup(lib.OPERATOR, {siteId: SITE, pathSegment: "smsfgroup", visibility: "public"}).groupId
        ids.repositoryId = lib.createRepository(lib.OPERATOR, {
            siteId: SITE,
            groupId: ids.groupId,
            slug: "sample-app",
            visibility: "public"
        }).repositoryId
        lib.role(SITE, {groupId: ids.groupId}, "SMSF_OWNER", "SmrOwner")
        lib.role(SITE, {repositoryId: ids.repositoryId}, "SMSF_APPROVER", "SmrMaintainer")
        lib.role(SITE, {repositoryId: ids.repositoryId}, "SMSF_DEV", "SmrDeveloper")
        lib.role(SITE, {repositoryId: ids.repositoryId}, "SMSF_OTHER", "SmrDeveloper")

        // Approver user group for protected surface paths (B10.2)
        if (!ec.entity.find("moqui.security.UserGroup").condition("userGroupId", APPROVER_GROUP).disableAuthz().one()) {
            lib.run("create#moqui.security.UserGroup", {
                userGroupId: APPROVER_GROUP,
                description: "Sample surface approvers"
            })
        }
        lib.run("create#moqui.security.UserGroupMember", {
            userGroupId: APPROVER_GROUP,
            userId: "SMSF_APPROVER",
            fromDate: new Date(Date.now() - 60000)
        })

        // Initial commit with baseline surface files
        lib.commit(ids.repositoryId, "Initial surface", {
            "README.md": "# Sample App\n",
            "test/surface/services.txt": BASE_SERVICES,
            "test/surface/entities.txt": BASE_ENTITIES,
            "test/surface/authz.txt": BASE_AUTHZ
        })

        // Protect main with protectedPaths + pathApproverGroupId
        lib.run("create#moqui.resource.GitBranchRule", {
            repositoryId: ids.repositoryId,
            refPattern: "main",
            requireMergeRequest: "Y",
            protectedPaths: "test/surface/**",
            pathApproverGroupId: APPROVER_GROUP,
            requiredStatusContexts: "surface/review"
        })
    }
})

feature("T1: interactive order, shipment, invoice and payment services declare operation and valid operation-ref", {
    when() {
        const expected = [
            ["component://mr-mantle/service/mantle/order/OrderServices.xml", "mantle.order.OrderServices.place#Order", "place", "Order", "order.place", "orderId"],
            ["component://mr-mantle/service/mantle/order/OrderServices.xml", "mantle.order.OrderServices.approve#Order", "approve", "Order", "order.approve", "orderId"],
            ["component://mr-mantle/service/mantle/shipment/ShipmentServices.xml", "mantle.shipment.ShipmentServices.ship#OrderPart", "ship", "OrderPart", "shipment.order.ship", "orderId"],
            ["component://mr-mantle/service/mantle/shipment/ShipmentServices.xml", "mantle.shipment.ShipmentServices.ship#Shipment", "ship", "Shipment", "shipment.ship", "shipmentId"],
            ["component://mr-mantle/service/mantle/account/InvoiceServices.xml", "mantle.account.InvoiceServices.create#Invoice", "create", "Invoice", "invoice.create", "operationKey"],
            ["component://mr-mantle/service/mantle/account/InvoiceServices.xml", "mantle.account.InvoiceServices.send#Invoice", "send", "Invoice", "invoice.send", "invoiceId"],
            ["component://mr-mantle/service/mantle/account/InvoiceServices.xml", "mantle.account.InvoiceServices.approve#Payable", "approve", "Payable", "invoice.payable.approve", "invoiceId"],
            ["component://mr-mantle/service/mantle/account/PaymentServices.xml", "mantle.account.PaymentServices.create#InvoicePayment", "create", "InvoicePayment", "payment.invoice.create", "invoiceId"],
            ["component://mr-mantle/service/mantle/account/PaymentServices.xml", "mantle.account.PaymentServices.apply#PaymentForInvoice", "apply", "PaymentForInvoice", "payment.invoice.apply", "paymentId"]
        ]
        const xmlText = {}
        const checked = expected.map(([location, serviceName, verb, noun, opName, opRef]) => {
            if (!xmlText[location]) xmlText[location] = ec.resource.getLocationText(location)
            const tagRe = new RegExp('<service\\b[^>]*\\bverb="' + verb + '"[^>]*\\bnoun="' + noun + '"[^>]*>')
            const tag = (tagRe.exec(xmlText[location]) || [])[0] || ""
            const attrOf = name => (new RegExp('\\b' + name + '="([^"]+)"').exec(tag) || [])[1] || null
            const declaredOp = attrOf("operation")
            const declaredRef = attrOf("operation-ref")
            const def = ec.service.getServiceDefinition(serviceName)
            const inParams = def?.inParameterInfoMap ? Object.keys(def.inParameterInfoMap) : []
            return {
                serviceName,
                declaredOp,
                expectedOp: opName,
                declaredRef,
                expectedRef: opRef,
                refIsInParam: declaredRef != null && inParams.includes(declaredRef)
            }
        })
        return {checked}
    },
    then({checked}) {
        checked.length === 9
        checked.every(item => item.declaredOp === item.expectedOp)
        checked.every(item => item.declaredRef === item.expectedRef)
        checked.every(item => item.refIsInParam === true)
    }
})

feature("T2: surface/ and journey/ status contexts are reserved to the system", {
    when() {
        const conf = ec.factory.getConfValue("git-server@reserved-status-contexts") || ""
        const head = lib.run("org.moqui.git.GitServices.get#GitRefs", {
            repositoryId: ids.repositoryId,
            refType: "branch"
        }).refList.find(ref => ref.shortName === "main").commitId
        // Give SMSF_DEV direct git update access so the refusal proves reserved-prefix enforcement, not repo authz.
        const callAs = (username, context) => {
            login(username)
            ec.message.pushErrors()
            let problem = null
            try {
                ec.service
                    .sync()
                    .name("org.moqui.git.GitServices.create#GitCommitStatus")
                    .parameters({repositoryId: ids.repositoryId, commitId: head, context, state: "success", description: "try"})
                    .call()
                if (ec.message.hasError()) problem = ec.message.getErrorsString()
            } catch (e) {
                problem = String(e)
            } finally {
                ec.message.clearErrors()
                ec.message.popErrors()
                login(lib.OPERATOR)
            }
            return problem
        }
        // Grant SMSF_OWNER explicit AT_SERVICE authz on create#GitCommitStatus so reserved-status-contexts is what refuses.
        const grp = "SMSF_STATUS_TEST"
        if (!ec.entity.find("moqui.security.UserGroup").condition("userGroupId", grp).disableAuthz().one()) {
            lib.run("create#moqui.security.UserGroup", {userGroupId: grp, description: "Surface test status writer"})
            lib.run("create#moqui.security.ArtifactGroup", {artifactGroupId: grp, description: "create#GitCommitStatus"})
            lib.run("create#moqui.security.ArtifactGroupMember", {
                artifactGroupId: grp,
                artifactTypeEnumId: "AT_SERVICE",
                artifactName: "org.moqui.git.GitServices.create#GitCommitStatus"
            })
            lib.run("create#moqui.security.ArtifactAuthz", {
                artifactAuthzId: grp,
                userGroupId: grp,
                artifactGroupId: grp,
                authzTypeEnumId: "AUTHZT_ALWAYS",
                authzActionEnumId: "AUTHZA_ALL"
            })
            lib.run("create#moqui.security.UserGroupMember", {
                userGroupId: grp,
                userId: "SMSF_OWNER",
                fromDate: new Date(Date.now() - 60000)
            })
        }
        const surfaceRefused = callAs("SMSF_OWNER", "surface/review")
        const journeyRefused = callAs("SMSF_OWNER", "journey/sample")
        const customAllowed = callAs("SMSF_OWNER", "custom/check")
        return {conf, surfaceRefused, journeyRefused, customAllowed}
    },
    then({conf, surfaceRefused, journeyRefused, customAllowed}) {
        conf.split(",").map(s => s.trim()).includes("surface/")
        conf.split(",").map(s => s.trim()).includes("journey/")
        String(surfaceRefused || "").includes("GitReservedContext")
        String(journeyRefused || "").includes("GitReservedContext")
        customAllowed == null
    }
})

feature("T3: unchanged surface MR gets surface/review success with no extra comment", {
    when() {
        lib.settled(SITE, "SMSF_DEV")
        const readmeBlob = op("SMSF_DEV", "getEditContext", {refPath: "main/README.md"}).blobId
        const saved = save("SMSF_DEV", {
            branch: "main",
            action: "update",
            path: "README.md",
            content: "# Sample App\nUpdated docs.\n",
            baseBlobId: readmeBlob,
            destination: "newBranch",
            newBranchName: "docs-only",
            message: "Update README"
        })
        const mr = mrRow(saved.mergeRequestNum)
        const check = surfaceCheck(saved.mergeRequestNum)
        const comments = surfaceComments(mr.mergeRequestId)
        return {saved, check, commentCount: comments.length}
    },
    then({saved, check, commentCount}) {
        saved.mergeRequestNum === 1
        check != null
        check.state === "success"
        commentCount === 0
    }
})

feature("T3: minor surface change fails without ## Surface changes reason and passes once explained, updating one comment", {
    when() {
        lib.settled(SITE, "SMSF_DEV")
        const blobId = op("SMSF_DEV", "getEditContext", {refPath: "main/test/surface/services.txt"}).blobId
        const minorText =
            BASE_SERVICES + "service demo.SampleServices.do#Thing in optionalNote required=N type=String\n"
        const saved = save("SMSF_DEV", {
            branch: "main",
            action: "update",
            path: "test/surface/services.txt",
            content: minorText,
            baseBlobId: blobId,
            destination: "newBranch",
            newBranchName: "minor-without-reason",
            message: "Add optionalNote parameter"
        })
        const mr = mrRow(saved.mergeRequestNum)
        const withoutReason = surfaceCheck(saved.mergeRequestNum)
        const commentsBefore = surfaceComments(mr.mergeRequestId)

        // Now add ## Surface changes reason in a new MR with explanation
        lib.settled(SITE, "SMSF_DEV")
        const withReasonSaved = save("SMSF_DEV", {
            branch: "main",
            action: "update",
            path: "test/surface/services.txt",
            content: minorText,
            baseBlobId: blobId,
            destination: "newBranch",
            newBranchName: "minor-with-reason",
            message: [
                "Add optionalNote parameter",
                "",
                "## Surface changes",
                "- service demo.SampleServices.do#Thing in optionalNote: caller passes an optional note"
            ].join("\n")
        })
        const mr2 = mrRow(withReasonSaved.mergeRequestNum)
        const withReason = surfaceCheck(withReasonSaved.mergeRequestNum)
        const commentsMr2 = surfaceComments(mr2.mergeRequestId)

        // Re-running check#MergeRequest on MR 1 after updating its description updates the single comment in place
        const row1 = smithyMr(mr.mergeRequestId)
        const rev = ec.entity
            .find("mantle.forum.ForumPostRevision")
            .condition("communicationEventId", row1.rootCommEventId)
            .orderBy("-revision")
            .disableAuthz()
            .list()[0]
        const nextRev = Number(rev.revision) + 1
        lib.run("create#mantle.forum.ForumPostRevision", {
            communicationEventId: row1.rootCommEventId,
            revision: nextRev,
            sourceFormatCode: "markdown",
            sourceText: "## Surface changes\n- service demo.SampleServices.do#Thing in optionalNote: explained now\n",
            sanitizedBody: "<p>explained now</p>",
            editedDate: new Date(),
            publicHistoryAllowed: "Y"
        })
        const rechecked = lib.run("mantle.smithy.SmithySurfaceServices.check#MergeRequest", {
            mergeRequestId: mr.mergeRequestId
        })
        const commentsAfter = surfaceComments(mr.mergeRequestId)
        return {
            withoutReason,
            commentsBefore: commentsBefore.length,
            withReason,
            commentsMr2: commentsMr2.length,
            rechecked,
            commentsAfter: commentsAfter.length,
            sameCommentId: commentsBefore[0]?.communicationEventId === commentsAfter[0]?.communicationEventId
        }
    },
    then({withoutReason, commentsBefore, withReason, commentsMr2, rechecked, commentsAfter, sameCommentId}) {
        withoutReason != null
        withoutReason.state === "failure"
        commentsBefore === 1
        withReason != null
        withReason.state === "success"
        commentsMr2 === 1
        rechecked.grade === "minor"
        rechecked.state === "success"
        rechecked.missingReasons.length === 0
        commentsAfter === 1
        sameCommentId === true
    }
})

feature("T3: significant surface change is pending until approved on current head by pathApproverGroupId", {
    when() {
        lib.settled(SITE, "SMSF_DEV")
        const blobId = op("SMSF_DEV", "getEditContext", {refPath: "main/test/surface/entities.txt"}).blobId
        // Removing a field is significant (B4.2)
        const removedField = "entity demo.SampleItem field sampleItemId pk=Y type=id\n"
        const saved = save("SMSF_DEV", {
            branch: "main",
            action: "update",
            path: "test/surface/entities.txt",
            content: removedField,
            baseBlobId: blobId,
            destination: "newBranch",
            newBranchName: "sig-change",
            message: "Remove description field from SampleItem"
        })
        const mr = mrRow(saved.mergeRequestNum)
        const initialCheck = surfaceCheck(saved.mergeRequestNum)
        const initialComments = surfaceComments(mr.mergeRequestId)

        // Approval by a developer NOT in pathApproverGroupId keeps status pending
        lib.settled(SITE, "SMSF_OTHER")
        op("SMSF_OTHER", "submitReview", {
            mergeRequestNum: saved.mergeRequestNum,
            decision: "approve",
            operationId: "smsf-rev-" + ec.user.randomString(10)
        })
        const afterNonApprover = surfaceCheck(saved.mergeRequestNum)

        // Approval by a member of pathApproverGroupId on current head flips status to success
        lib.settled(SITE, "SMSF_APPROVER")
        op("SMSF_APPROVER", "submitReview", {
            mergeRequestNum: saved.mergeRequestNum,
            decision: "approve",
            operationId: "smsf-rev-" + ec.user.randomString(10)
        })
        const afterApprover = surfaceCheck(saved.mergeRequestNum)

        // Pushing a new commit to the source branch invalidates the old head's approval and updates the single comment
        const headBlob = op("SMSF_DEV", "getEditContext", {refPath: "sig-change/test/surface/entities.txt"}).blobId
        lib.settled(SITE, "SMSF_DEV")
        save("SMSF_DEV", {
            branch: "sig-change",
            action: "update",
            path: "test/surface/entities.txt",
            content: removedField + "entity demo.SampleItem field requiredCode not-null=Y pk=N type=id\n",
            baseBlobId: headBlob,
            destination: "branch",
            message: "Add not-null field on branch"
        })
        lib.settle(ids.repositoryId)
        const afterNewHead = surfaceCheck(saved.mergeRequestNum)
        const finalComments = surfaceComments(mr.mergeRequestId)

        return {
            initialCheck,
            initialComments: initialComments.length,
            afterNonApprover,
            afterApprover,
            afterNewHead,
            finalComments: finalComments.length,
            sameCommentId: initialComments[0]?.communicationEventId === finalComments[0]?.communicationEventId
        }
    },
    then({initialCheck, initialComments, afterNonApprover, afterApprover, afterNewHead, finalComments, sameCommentId}) {
        initialCheck != null
        initialCheck.state === "pending"
        initialCheck.description.includes("needs approval")
        initialComments === 1
        afterNonApprover.state === "pending"
        afterApprover.state === "success"
        afterNewHead.state === "pending"
        finalComments === 1
        sameCommentId === true
    }
})

feature("T4: Shipment.statusId and WorkEffort.statusId record EntityAuditLog rows on status change", {
    when() {
        const shipmentId = "SMSF_SHP_" + ec.user.randomString(6)
        lib.run("create#mantle.shipment.Shipment", {
            shipmentId,
            shipmentTypeEnumId: "ShpTpSales",
            statusId: "ShipInput"
        })
        lib.run("update#mantle.shipment.Shipment", {shipmentId, statusId: "ShipScheduled"})
        const shipmentLogs = Array.from(
            ec.entity
                .find("moqui.entity.EntityAuditLog")
                .condition({
                    changedEntityName: "mantle.shipment.Shipment",
                    changedFieldName: "statusId",
                    pkPrimaryValue: shipmentId
                })
                .disableAuthz()
                .list()
        )

        const workEffortId = "SMSF_WE_" + ec.user.randomString(6)
        lib.run("create#mantle.work.effort.WorkEffort", {
            workEffortId,
            workEffortTypeEnumId: "WetTask",
            workEffortName: "Sample Task",
            statusId: "WeInPlanning"
        })
        lib.run("update#mantle.work.effort.WorkEffort", {workEffortId, statusId: "WeInProgress"})
        const workLogs = Array.from(
            ec.entity
                .find("moqui.entity.EntityAuditLog")
                .condition({
                    changedEntityName: "mantle.work.effort.WorkEffort",
                    changedFieldName: "statusId",
                    pkPrimaryValue: workEffortId
                })
                .disableAuthz()
                .list()
        )
        return {
            shipmentLogs: shipmentLogs.map(r => [r.oldValueText || null, r.newValueText]),
            workLogs: workLogs.map(r => [r.oldValueText || null, r.newValueText])
        }
    },
    then({shipmentLogs, workLogs}) {
        shipmentLogs.some(([oldVal, newVal]) => oldVal === "ShipInput" && newVal === "ShipScheduled")
        workLogs.some(([oldVal, newVal]) => oldVal === "WeInPlanning" && newVal === "WeInProgress")
    }
})
