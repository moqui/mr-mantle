// Run with moqui test --acceptance --spec SmithyReviewScale
const lib = ec.resource.script("component://mr-mantle/test/smithy/SmithySpecLib.js")
const SITE = "SCALE_SITE"
const ids = {}
spec({
    requires: ["git"],
    setupSpec() {
        login(lib.OPERATOR)
        lib.site(SITE)
        Object.assign(ids, lib.tracker(SITE, "SCALE", "scalegroup"))
    }
})

feature("review counts include a repository after 200 others and more than 5000 reviewer assignments", {
    when() {
        // Closed requests exercise the totals without loading a discussion for each synthetic record.
        const insert = (entity, size, fields) => {
            for (let start = 0; start < size; start += 200) {
                const rows = []
                for (let i = start; i < Math.min(size, start + 200); i++)
                    rows.push(ec.entity.makeValue(entity).setAll(fields(i)))
                ec.entity.createBulk(rows)
            }
        }
        const repo = i => ({repositoryId: "SCALE_R" + i, repositoryPath: "scalegroup/000" + i})
        const key = i => ({mergeRequestId: "SCALE_M" + i})
        const disabled = ec.artifactExecution.disableAuthz()
        try {
            insert("moqui.resource.GitRepository", 201, repo)
            insert("mantle.smithy.SmithyRepository", 201, i => ({
                ...repo(i), siteId: SITE, smithyGroupId: ids.groupId, slug: "000" + i, visibilityEnumId: "SmvPublic"
            }))
            insert("moqui.resource.GitMergeRequest", 5001, i => ({
                ...key(i), repositoryId: ids.repositoryId, mergeRequestNum: 1000 + i, title: "Volume test",
                createdDate: ec.user.nowTimestamp, statusId: "GmrClosed"
            }))
            insert("moqui.resource.GitMergeRequestReviewer", 5001, i => ({
                ...key(i), userId: "SCALE_MAINT", statusId: "GmrrRequested"
            }))
        } finally {
            if (!disabled) ec.artifactExecution.enableAuthz()
        }
        const filter = {reviewerHandle: "scalemaint", query: "Volume test", state: "open"}
        return {
            repo: lib.op("SCALE_STRANGER", SITE, "findMergeRequests", {repositoryId: ids.repositoryId, ...filter}),
            group: lib.op("SCALE_STRANGER", SITE, "findMergeRequests", {groupId: ids.groupId, ...filter})
        }
    },
    then({repo, group}) {
        group.counts.closed == 5001
        repo.counts.closed == 5001
        group.mergeRequestList.length == 0
    }
})
