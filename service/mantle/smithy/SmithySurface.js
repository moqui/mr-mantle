/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md.
 * Surface lock review for merge requests:
 * grades changed test/surface/** files between the merge base and the head commit,
 * checks ## Surface changes reasons for minor changes and pathApproverGroupId head
 * approvals for significant changes, writes the reserved surface/review commit status,
 * and maintains one up-to-date graded comment on the merge request conversation.
 */
kit => {
    const {core, text} = kit
    const {M, GIT, forum} = core
    const {F, E, now, find, one, rows, create, update} = forum
    const GMR = "moqui.resource.GitMergeRequest"
    const SMR = M + "SmithyMergeRequest"
    const RULE = "moqui.resource.GitBranchRule"
    const REVIEWER = "moqui.resource.GitMergeRequestReviewer"
    const CONTEXT = "surface/review"
    const COMMENT_KIND = "surface"
    const SURFACE_PATH = /(?:^|\/)test\/surface\/[^/]+\.txt$/
    const reviews = () => kit.reviews
    const publicApps = () => ec.resource.script("component://mr-mantle/service/mantle/public/PublicApps.js")

    const isSurfacePath = path => SURFACE_PATH.test(text(path))
    const baseName = path => {
        const parts = text(path).split("/")
        return parts[parts.length - 1] || ""
    }

    // ===== fact parsing and grading (matches moqui-devkit/src/surface/{fact,grade}.rs) =====
    function parseFact(line) {
        const key = []
        const attributes = {}
        for (const word of text(line).split(" ")) {
            if (!word) continue
            const eq = word.indexOf("=")
            if (eq >= 0) attributes[word.slice(0, eq)] = word.slice(eq + 1)
            else key.push(word)
        }
        return {key: key.join(" "), attributes}
    }

    function factsOf(source) {
        const out = new Map()
        for (const raw of text(source).replace(/\r\n?/g, "\n").split("\n")) {
            if (!raw.trim()) continue
            const parsed = parseFact(raw)
            if (!out.has(parsed.key)) out.set(parsed.key, {line: raw, attributes: parsed.attributes})
        }
        return out
    }

    function gradeAdded(fileName, key, attributes) {
        if (fileName === "authz.txt") return "significant"
        const words = key.split(" ")
        const requiredIn =
            words[0] === "service" &&
            words[2] === "in" &&
            attributes.required === "Y" &&
            !Object.hasOwn(attributes, "default")
        const strictField =
            words[0] === "entity" &&
            words[2] === "field" &&
            (attributes.pk === "Y" || attributes["not-null"] === "Y")
        return requiredIn || strictField ? "significant" : "minor"
    }

    function relaxed(name, oldVal, newVal) {
        return (
            (name === "required" || name === "not-null") &&
            oldVal === "Y" &&
            (newVal === "N" || newVal === undefined)
        )
    }

    function gradeChanged(fileName, oldAttr, newAttr) {
        if (fileName === "authz.txt") return "significant"
        const names = new Set([...Object.keys(oldAttr), ...Object.keys(newAttr)])
        for (const name of names) {
            if (oldAttr[name] === newAttr[name]) continue
            if (!relaxed(name, oldAttr[name], newAttr[name])) return "significant"
        }
        return "minor"
    }

    function sameAttributes(left, right) {
        const lKeys = Object.keys(left)
        const rKeys = Object.keys(right)
        if (lKeys.length !== rKeys.length) return false
        for (const key of lKeys) if (left[key] !== right[key]) return false
        return true
    }

    function gradeFile(fileName, oldText, newText) {
        const oldFacts = factsOf(oldText)
        const newFacts = factsOf(newText)
        const out = []
        for (const [key, entry] of newFacts.entries()) {
            const prev = oldFacts.get(key)
            if (!prev) {
                out.push({
                    file: fileName,
                    key,
                    change: "added",
                    grade: gradeAdded(fileName, key, entry.attributes),
                    old: null,
                    new: entry.line
                })
            } else if (!sameAttributes(prev.attributes, entry.attributes)) {
                out.push({
                    file: fileName,
                    key,
                    change: "changed",
                    grade: gradeChanged(fileName, prev.attributes, entry.attributes),
                    old: prev.line,
                    new: entry.line
                })
            }
        }
        for (const [key, prev] of oldFacts.entries()) {
            if (!newFacts.has(key)) {
                out.push({
                    file: fileName,
                    key,
                    change: "removed",
                    grade: "significant",
                    old: prev.line,
                    new: null
                })
            }
        }
        out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        return out
    }

    function overallGrade(gradedList) {
        let best = "same"
        for (const item of gradedList) {
            if (item.grade === "significant") return "significant"
            if (item.grade === "minor") best = "minor"
        }
        return best
    }

    // ===== description reasons (## Surface changes) =====
    function normalizeKey(value) {
        return text(value)
            .trim()
            .replace(/^`+|`+$/g, "")
            .replace(/\s+/g, " ")
            .trim()
    }

    function parseReasons(description) {
        const reasons = new Map()
        let inSection = false
        for (const raw of text(description).replace(/\r\n?/g, "\n").split("\n")) {
            const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw)
            if (heading) {
                inSection = heading[2].trim().toLowerCase() === "surface changes"
                continue
            }
            if (!inSection) continue
            const bullet = /^\s*[-*]\s+(.+?)\s*:\s*(.+?)\s*$/.exec(raw)
            if (!bullet) continue
            const factKey = normalizeKey(bullet[1])
            const reason = bullet[2].trim()
            if (factKey && reason) reasons.set(factKey, reason)
        }
        return reasons
    }

    function reasonFor(reasons, item) {
        const candidates = [item.key, item.new, item.old, item.file + " " + item.key]
        for (const candidate of candidates) {
            if (!candidate) continue
            const norm = normalizeKey(candidate)
            if (reasons.has(norm)) return reasons.get(norm)
        }
        return null
    }

    function descriptionOf(mr, row) {
        if (row?.rootCommEventId) {
            const rev = Array.from(
                find(F + "ForumPostRevision", {communicationEventId: row.rootCommEventId})
                    .orderBy("-revision")
                    .limit(1)
                    .list()
            )[0]
            if (rev?.sourceText != null && String(rev.sourceText).trim()) return String(rev.sourceText)
        }
        return text(mr.description)
    }

    // ===== branch rules and head approvals (matches moqui-git/src/rules.rs) =====
    function glob(pattern, value) {
        const p = text(pattern)
        const s = text(value)
        let pi = 0
        let si = 0
        let starP = -1
        let starS = 0
        while (si < s.length) {
            if (pi < p.length && p[pi] === "*") {
                starP = pi
                starS = si
                pi++
            } else if (pi < p.length && p[pi] === s[si]) {
                pi++
                si++
            } else if (starP >= 0) {
                pi = starP + 1
                starS++
                si = starS
            } else {
                return false
            }
        }
        while (pi < p.length && p[pi] === "*") pi++
        return pi === p.length
    }

    function ruleMatchesRef(refPattern, targetRef) {
        const pattern = text(refPattern).trim()
        if (!pattern) return false
        const branch = text(targetRef).replace(/^refs\/heads\//, "")
        if (pattern.startsWith("refs/")) return glob(pattern, "refs/heads/" + branch)
        return glob(pattern, branch)
    }

    function inUserGroup(userId, userGroupId) {
        if (!userId || !userGroupId) return false
        return (
            find("moqui.security.UserGroupMember", {userId, userGroupId})
                .conditionDate("fromDate", "thruDate", now())
                .limit(1)
                .list().length > 0
        )
    }

    function hasSignificantApproval(mr, changedPaths) {
        const head = text(mr.headCommitId).toLowerCase()
        if (!head) return false
        const rules = Array.from(find(RULE, {repositoryId: mr.repositoryId}).list()).filter(rule =>
            ruleMatchesRef(rule.refPattern, mr.targetRef)
        )
        const withGroup = rules.filter(rule => !!text(rule.pathApproverGroupId).trim())
        if (!withGroup.length) return false
        const pathMatched = withGroup.filter(rule => {
            const patterns = text(rule.protectedPaths)
                .split(",")
                .map(entry => entry.trim())
                .filter(Boolean)
            return patterns.length > 0 && changedPaths.some(path => patterns.some(pattern => glob(pattern, path)))
        })
        const activeRules = pathMatched.length > 0 ? pathMatched : withGroup
        const groups = Array.from(new Set(activeRules.map(rule => text(rule.pathApproverGroupId).trim())))
        const approvers = rows(REVIEWER, {mergeRequestId: mr.mergeRequestId, statusId: "GmrrApproved"}, 200)
            .filter(
                reviewer =>
                    text(reviewer.reviewedCommitId).toLowerCase() === head &&
                    reviewer.userId &&
                    reviewer.userId !== mr.authorUserId &&
                    (!mr.importedByUserId || reviewer.userId !== mr.importedByUserId)
            )
            .map(reviewer => reviewer.userId)
        if (!approvers.length) return false
        return groups.every(groupId => approvers.some(userId => inUserGroup(userId, groupId)))
    }

    // ===== MR comment (single up-to-date comment per merge request) =====
    function renderComment(summary) {
        const lines = ["## Surface review", ""]
        lines.push("Status: **" + summary.state + "** — " + summary.description)
        lines.push("")
        if (!summary.gradedList.length) {
            lines.push("No surface facts changed.")
            return lines.join("\n")
        }
        const sig = summary.gradedList.filter(item => item.grade === "significant")
        const minor = summary.gradedList.filter(item => item.grade === "minor")
        if (sig.length) {
            lines.push("### Significant (" + sig.length + ")")
            for (const item of sig) lines.push("- `" + item.file + "` " + item.change + ": `" + item.key + "`")
            lines.push("")
        }
        if (minor.length) {
            lines.push("### Minor (" + minor.length + ")")
            for (const item of minor) {
                const tag = summary.missingReasons.includes(item.key) ? " _(missing reason)_" : ""
                lines.push("- `" + item.file + "` " + item.change + ": `" + item.key + "`" + tag)
            }
            lines.push("")
        }
        return lines.join("\n").trim()
    }

    function upsertComment(row, summary) {
        if (!row?.rootCommEventId) return null
        const existingState = Array.from(
            find(F + "ForumPostState", {rootCommEventId: row.rootCommEventId, postKindCode: COMMENT_KIND})
                .orderBy("ordinal")
                .limit(1)
                .list()
        )[0]
        if (!summary.gradedList.length && !existingState) return null
        const topic = one(F + "ForumTopic", {rootCommEventId: row.rootCommEventId}, true)
        const first = one(E + "CommunicationEvent", {communicationEventId: row.rootCommEventId})
        if (!topic || !first) return null
        const markdown = renderComment(summary)
        const rendered = forum.renderSource("markdown", markdown)
        const stamp = now()
        if (existingState) {
            const event = one(E + "CommunicationEvent", {communicationEventId: existingState.communicationEventId}, true)
            if (!event) return existingState.communicationEventId
            if (event.body === rendered) return existingState.communicationEventId
            const nextRev = Number(existingState.revision || 1) + 1
            update(event, {body: rendered})
            update(existingState, {revision: nextRev, approvedRevision: nextRev})
            create(F + "ForumPostRevision", {
                communicationEventId: existingState.communicationEventId,
                revision: nextRev,
                sourceFormatCode: "markdown",
                sourceText: markdown,
                sanitizedBody: rendered,
                editorPartyId: null,
                editedDate: stamp,
                publicHistoryAllowed: "Y"
            })
            update(topic, {revision: Number(topic.revision || 1) + 1, lastActivity: stamp})
            return existingState.communicationEventId
        }
        const postId = forum.id()
        const ordinal = Number(topic.nextOrdinal || 2)
        create(E + "CommunicationEvent", {
            communicationEventId: postId,
            communicationEventTypeId: "Message",
            audienceEnumId: "RecPublic",
            contactListId: null,
            fromPartyId: null,
            rootCommEventId: row.rootCommEventId,
            parentCommEventId: row.rootCommEventId,
            subject: first.subject,
            body: rendered,
            statusId: "CeReceived",
            entryDate: stamp
        })
        update(topic, {
            nextOrdinal: ordinal + 1,
            visiblePostCount: Number(topic.visiblePostCount || 0) + 1,
            revision: Number(topic.revision || 1) + 1,
            lastActivity: stamp
        })
        create(F + "ForumPostState", {
            communicationEventId: postId,
            rootCommEventId: row.rootCommEventId,
            ordinal,
            revision: 1,
            statusId: "FpsApproved",
            approvedRevision: 1,
            wiki: "N",
            reactionCount: 0,
            postKindCode: COMMENT_KIND
        })
        create(F + "ForumPostRevision", {
            communicationEventId: postId,
            revision: 1,
            sourceFormatCode: "markdown",
            sourceText: markdown,
            sanitizedBody: rendered,
            editorPartyId: null,
            editedDate: stamp,
            publicHistoryAllowed: "Y"
        })
        return postId
    }

    // ===== main entry point: check#MergeRequest =====
    function blobText(repositoryId, commitId, path) {
        if (!commitId || !path) return ""
        return reviews().soft("get#GitBlob", {repositoryId, revision: commitId, path, includeHidden: true}).text ?? ""
    }

    function check(mergeRequestId) {
        const mr = mergeRequestId ? one(GMR, {mergeRequestId}) : null
        if (!mr || !reviews().OPEN.includes(mr.statusId) || !mr.headCommitId) {
            return {
                grade: "same",
                state: "success",
                statusContext: CONTEXT,
                description: "Merge request is not open",
                changedFiles: [],
                gradedList: [],
                missingReasons: [],
                approved: false,
                commentPostId: null
            }
        }
        const row = one(SMR, {mergeRequestId})
        const repo = one(M + "SmithyRepository", {repositoryId: mr.repositoryId})
        const diff = reviews().diffOf(mr, false)
        const baseCommitId = diff.mergeBaseId || diff.baseCommitId || mr.baseCommitId || null
        const headCommitId = diff.headCommitId || mr.headCommitId
        const files = Array.from(diff.fileList || []).filter(
            entry => isSurfacePath(entry.path) || isSurfacePath(entry.oldPath)
        )
        const changedFiles = []
        const gradedList = []
        for (const entry of files) {
            const path = text(entry.path)
            const oldPath = text(entry.oldPath || entry.path)
            const changeType = text(entry.changeType)
            if (oldPath && path && oldPath !== path) {
                if (isSurfacePath(oldPath)) {
                    changedFiles.push(oldPath)
                    gradedList.push(...gradeFile(baseName(oldPath), blobText(mr.repositoryId, baseCommitId, oldPath), ""))
                }
                if (isSurfacePath(path)) {
                    changedFiles.push(path)
                    gradedList.push(...gradeFile(baseName(path), "", blobText(mr.repositoryId, headCommitId, path)))
                }
                continue
            }
            const targetPath = path || oldPath
            changedFiles.push(targetPath)
            const oldText = changeType === "added" ? "" : blobText(mr.repositoryId, baseCommitId, oldPath)
            const newText = changeType === "deleted" ? "" : blobText(mr.repositoryId, headCommitId, path)
            gradedList.push(...gradeFile(baseName(targetPath), oldText, newText))
        }
        const grade = overallGrade(gradedList)
        const reasons = parseReasons(descriptionOf(mr, row))
        const minorFacts = gradedList.filter(item => item.grade === "minor")
        const missingReasons = minorFacts.filter(item => reasonFor(reasons, item) == null).map(item => item.key)
        const sigCount = gradedList.filter(item => item.grade === "significant").length
        let state = "success"
        let description = "No surface changes"
        let approved = false
        if (grade === "significant") {
            approved = hasSignificantApproval(mr, changedFiles)
            if (approved) {
                state = "success"
                description = "Significant surface changes approved (" + sigCount + ")"
            } else {
                state = "pending"
                description = "Surface changes: needs approval (" + sigCount + " significant)"
            }
        } else if (grade === "minor") {
            if (missingReasons.length > 0) {
                state = "failure"
                description =
                    "Minor surface changes need reasons under ## Surface changes (" + missingReasons.length + " missing)"
            } else {
                state = "success"
                description = "Minor surface changes explained (" + minorFacts.length + ")"
            }
        }
        let commentPostId = null
        if (!mr.hiddenDate) {
            const targetUrl = repo
                ? publicApps().pageUrl(
                      repo.siteId,
                      "smithy",
                      "/" + repo.repositoryPath + "/-/merge-requests/" + Number(mr.mergeRequestNum)
                  ) || null
                : null
            const written = reviews().hosted(GIT + "create#GitCommitStatus", {
                repositoryId: mr.repositoryId,
                commitId: mr.headCommitId,
                state,
                context: CONTEXT,
                includeHidden: true,
                description: description.slice(0, 250),
                targetUrl
            })
            if (written.problem != null) {
                ec.logger.warn("The surface status of merge request " + mergeRequestId + " was not written: " + written.problem)
            }
            commentPostId = upsertComment(row, {grade, state, description, gradedList, missingReasons, approved})
        }
        return {
            grade,
            state,
            statusContext: CONTEXT,
            description,
            changedFiles,
            gradedList,
            missingReasons,
            approved,
            commentPostId
        }
    }

    return {check, parseFact, gradeFile, overallGrade, parseReasons}
}
