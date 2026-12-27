/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md.
 * Smithy's operations (mr-pass plan/design-smithy.md §15), each a method that SmithyServices.xml's wrapper runs through
 * execute(). Here: the public reads (§15.2) of groups, repositories and code, the projections, and what makes a group
 * and a repository. SmithyManage.js adds the settings, groups, repositories, members and quotas of §15.3, and
 * SmithyGit.js its refs, branch rules, webhooks, git access and the push gate. A read of code is the framework's
 * hosting service (org.moqui.git.GitServices) after Smithy's own check; what the caller may not view is Not Found.
 * The rules are SmithyCore.js's. Entity access is privileged here; every projection passes the evaluator first.
 */
const core = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyCore.js")
const {M, forum, VISIBILITY_CODES, VISIBILITY_IDS, RANK, ROLE_CODES, STATUS_CODES, git} = core
const {S, now, me, find, one, fail, missing, invalid, requireUser, page} = forum
const GIT_REPOSITORY = "moqui.resource.GitRepository"
const {yes: flag} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")
/* The framework's merge methods as an operation's words. */
const MERGE_METHODS = {GmmMerge: "merge", GmmSquash: "squash", GmmFastForward: "fastForward", GmmRebase: "rebase"}
const text = value => (value == null ? "" : String(value))
/* The limits of the code pages, the same for every caller (§7). */
const TREE_PAGE = 1000
const TEXT_LIMIT = 1048576
const RENDER_LIMIT = 524288
const DIFF_FILES = 100
const DIFF_LINES = 20000
// a commit's diff as one text (getCommit allDiffs): the host's files (git-server commit-max-diff-files), and their text in
// all, which each script it passes through holds a copy of in its heap (resource-facade script-heap-cap-mib)
const WHOLE_DIFF_BYTES = 4194304
// a file larger than this is not diffed on a page of files: the page links to it alone
const INLINE_FILE_LINES = 3000
// one file asked by its path may be larger than a page of files
const FILE_DIFF_LINES = 50000
const LOG_PAGE = 30
const SCAN_LIMIT = 2000
const SCAN_BATCH = 200
const notAvailable = what => invalid("notAvailable: " + what + " is not available here")
const notBuilt = what => invalid("notBuilt: " + what + " is not built yet")
const cf = () => ec.entity.conditionFactory
const any = conditions => cf().makeCondition(conditions, "or")
const equals = (field, value) => cf().makeCondition(field, "equals", value)

// ===== what a list's query can decide =====
/* What a party holds in a site, for a list's query: its active rows' groups (with their paths, which the subgroups and
   repositories below start with) and repositories, and the repositories of its projects. An operator's lists are not
   narrowed. The evaluator still decides each row. */
function scopeOf(siteId, a) {
    const access = core.siteAccess(siteId, a)
    const scope = {access, all: access.operator, partyId: null, groupIds: [], groupPaths: [], repositoryIds: []}
    if (scope.all || !a.partyId || access.suspended) return scope
    scope.partyId = a.partyId
    const current = entity =>
        Array.from(
            find(entity, {siteId, partyId: a.partyId}).conditionDate("fromDate", "thruDate", null).limit(SCAN_LIMIT).list()
        )
    scope.groupIds = current(M + "SmithyGroupParty").map(row => row.smithyGroupId)
    scope.groupPaths = scope.groupIds.map(groupId => one(M + "SmithyGroup", {smithyGroupId: groupId})?.groupPath).filter(path => !!path)
    scope.repositoryIds = current(M + "SmithyRepositoryParty").map(row => row.repositoryId)
    const projectIds = Array.from(
        find("mantle.work.effort.WorkEffortParty", {partyId: a.partyId})
            .conditionDate("fromDate", "thruDate", null)
            .limit(SCAN_LIMIT)
            .list()
    ).map(row => row.workEffortId)
    if (projectIds.length)
        for (const link of find("mantle.work.effort.WorkEffortGitRepository")
            .condition("workEffortId", "in", projectIds)
            .conditionDate("fromDate", "thruDate", null)
            .limit(SCAN_LIMIT)
            .list())
            scope.repositoryIds.push(link.repositoryId)
    return scope
}
/* A find narrowed to what a scope may view by the row's own fields: a public row, a members-only one for a member, and
   the rows the party holds something on; with no party only what is not hidden. */
function narrowed(query, scope, kind) {
    if (scope.all) return query
    const open = [equals("visibilityEnumId", "SmvPublic")]
    if (scope.access.joined) open.push(equals("visibilityEnumId", "SmvMembers"))
    const pathField = kind === "group" ? "groupPath" : "repositoryPath"
    // '_' in a path is a wildcard of like, so this takes a little more than the evaluator keeps
    for (const path of scope.groupPaths) open.push(cf().makeCondition(pathField, "like", path + "/%"))
    if (kind === "group") {
        if (scope.groupIds.length) open.push(cf().makeCondition("smithyGroupId", "in", scope.groupIds))
        if (scope.partyId) open.push(equals("requestedByPartyId", scope.partyId))
    } else {
        if (scope.groupIds.length) open.push(cf().makeCondition("smithyGroupId", "in", scope.groupIds))
        if (scope.repositoryIds.length) open.push(cf().makeCondition("repositoryId", "in", scope.repositoryIds))
        if (scope.partyId) open.push(equals("ownerPartyId", scope.partyId))
    }
    let out = query.condition(any(open))
    if (!scope.partyId) {
        out = out.condition("hiddenDate", null)
        if (kind === "group") out = out.condition("statusId", "SmgActive")
    }
    return out
}
/* A page of a list: the query's rows from the cursor's place in batches, each kept by the evaluator, until the page is
   full. The cursor's place is the row to go on from, so a later page does not read the earlier ones again. */
function scan(build, pg, keep) {
    const list = []
    let from = pg.offset
    for (;;) {
        const batch = Array.from(build().offset(from).limit(SCAN_BATCH).list())
        for (const [index, row] of batch.entries()) {
            const kept = keep(row)
            if (!kept) continue
            if (list.length === pg.limit) return {list, nextCursor: pg.next(from + index)}
            list.push(kept)
        }
        if (batch.length < SCAN_BATCH) return {list, nextCursor: null}
        from += SCAN_BATCH
    }
}
/* A typed search as a like pattern: its own '%' and '_' match one character there, and contains() decides. */
const likeOf = query => "%" + text(query).replace(/[%_\\]/g, "_") + "%"
const contains = (query, ...values) => values.some(value => text(value).toLowerCase().includes(text(query).toLowerCase()))

// ===== projections =====
const handleOf = (siteId, partyId) => (partyId ? one(S + "PublicSiteProfile", {siteId, partyId})?.handle || null : null)
/* The children of a group the caller may view, narrowed in the query: the caller passes the group's own visibility
   already, so a child is decided by its own fields and by the role held on the group. */
function below(query, r, a, kind) {
    let out = query
    if (!r.access.operator) {
        if (r.rank < RANK.SmrGuest) out = narrowed(out, {...scopeOf(r.group.siteId, a), groupPaths: []}, kind)
        if (kind === "group") out = out.condition("statusId", "SmgActive")
    }
    if (!r.access.staff && r.rank < RANK.SmrOwner) out = out.condition("hiddenDate", null)
    return out
}
/* A group as a caller who may not view it knows it: what a path below it already tells. */
const groupNamed = g => ({groupId: g.smithyGroupId, groupPath: g.groupPath})
/* A group of a repository's or a group's chain: its view when the caller may view that group itself, else its path. */
function chainView(g, a) {
    const rights = core.groupRights(g, a)
    return rights.canView ? groupView(rights, a) : groupNamed(g)
}
function groupView(r, a) {
    const g = r.group
    return {
        groupId: g.smithyGroupId,
        groupPath: g.groupPath,
        pathSegment: g.pathSegment,
        name: g.name,
        description: g.description || "",
        avatarUrl: null,
        // DG12: the page serves it by its group's address (Forum's getAttachment, to who views the group)
        avatarId: g.avatarId || null,
        visibility: VISIBILITY_CODES[g.visibilityEnumId] || "private",
        parentGroupId: g.parentGroupId || null,
        status: STATUS_CODES[g.statusId] || null,
        hidden: r.hidden,
        // counts are of what the caller may view, as the queries decide it: a role on this group is held below it
        repositoryCount: below(find(M + "SmithyRepository", {siteId: g.siteId, smithyGroupId: g.smithyGroupId}), r, a, "repository").count(),
        subgroupCount: below(find(M + "SmithyGroup", {siteId: g.siteId, parentGroupId: g.smithyGroupId}), r, a, "group").count(),
        revision: Number(g.revision || 1)
    }
}
function repositoryView(r) {
    const repo = r.repo
    const hosted = r.git || one(GIT_REPOSITORY, {repositoryId: repo.repositoryId})
    return {
        repositoryId: repo.repositoryId,
        repositoryPath: repo.repositoryPath,
        slug: repo.slug,
        name: repo.name,
        description: hosted?.description || "",
        visibility: VISIBILITY_CODES[repo.visibilityEnumId] || "private",
        effectiveVisibility: VISIBILITY_CODES[VISIBILITY_IDS[r.visibility]],
        groupId: repo.smithyGroupId || null,
        ownerHandle: handleOf(repo.siteId, repo.ownerPartyId),
        defaultBranch: hosted?.branch || "main",
        defaultMergeMethod: MERGE_METHODS[hosted?.defaultMergeMethodEnumId] || "merge",
        archived: !!hosted?.archivedDate,
        mirror: hosted?.repositoryKind === "remote",
        hidden: r.hidden,
        ...forkView(repo, hosted),
        features: {
            issues: repo.issuesEnabled === "Y",
            mergeRequests: repo.mergeRequestsEnabled !== "N",
            pipelines: repo.pipelinesEnabled === "Y",
            forum: repo.forumEnabled === "Y",
            docs: repo.docsEnabled === "Y"
        },
        docsPath: repo.docsPath || "docs",
        pinnedSequence: repo.pinnedSequence == null ? null : Number(repo.pinnedSequence),
        component: repo.componentName ? {name: repo.componentName, version: repo.componentVersion || null} : null,
        // when its refs last changed is the repository's state row (GitRepositoryState), not its configuration
        lastPushAt: one("moqui.resource.GitRepositoryState", {repositoryId: repo.repositoryId})?.lastUpdateDate || null,
        revision: Number(repo.revision || 1)
    }
}
/* A repository's place among forks (§9.2): the parent it names, when the caller may view it, and how many of its forks
   the caller may view. A repository in no fork network asks nothing. */
function forkView(repo, hosted) {
    if (!hosted?.forkNetworkId) return {forkOf: null, forkCount: 0}
    const a = core.actor()
    const viewable = repositoryId => {
        const other = one(M + "SmithyRepository", {repositoryId})
        return other && other.siteId === repo.siteId && core.repositoryViewable(other, a) ? other : null
    }
    const parent = hosted.forkOfRepositoryId ? viewable(hosted.forkOfRepositoryId) : null
    return {
        forkOf: parent ? {repositoryPath: parent.repositoryPath, name: parent.name} : null,
        forkCount: Array.from(
            find(GIT_REPOSITORY, {forkOfRepositoryId: repo.repositoryId}).selectField("repositoryId").limit(SCAN_LIMIT).list()
        ).filter(fork => !!viewable(fork.repositoryId)).length
    }
}
/* What the caller may do in a repository (§5.3), so a page shows only the controls that would be accepted. */
function repositoryCapabilities(r) {
    const signedIn = !!me()
    const confirmed = signedIn && core.confirmedNow()
    const writable = confirmed && !r.git?.archivedDate
    const holds = role => writable && r.rank >= RANK[role]
    return {
        signedIn,
        confirmed,
        role: core.roleCode(r.rank),
        canFileIssue: writable && r.repo.issuesEnabled === "Y",
        canComment: writable,
        canFork: confirmed,
        canPropose: writable,
        canPush: holds("SmrDeveloper"),
        canReview: holds("SmrDeveloper"),
        canTriage: holds("SmrReporter"),
        canMerge: holds("SmrMaintainer"),
        canAdminister: confirmed && r.rank >= RANK.SmrMaintainer,
        // the runs' pages: everyone's with pipelines on, a Maintainer's with them off while there are past runs
        canViewPipelines: core.seesPipelines(r),
        canOwn: confirmed && r.rank >= RANK.SmrOwner,
        // DG12: the pin on its group's Overview is that group's Owner's (updateRepository's rule)
        canPin: confirmed && r.rank >= RANK.SmrOwner && (r.chain?.[0] ? core.groupRights(r.chain[0], core.actor()).rank >= RANK.SmrOwner : true),
        canModerate: confirmed && (r.rank >= RANK.SmrOwner || r.access.staff),
        // DG6: Report is any confirmed viewer's; Hide is the site's staff's and an Owner's of a group above
        canReport: confirmed,
        canHide: confirmed && core.mayHide("repository", r, core.actor())
    }
}
/* A role row as a member: the account by its profile and never its party id; the handle alone when its profile is not
   shown to the caller, an Owner too: a role is given by handle, and its holder is not asked. */
const memberView = (profile, row, fromPath) => ({
    handle: profile?.handle || null,
    displayName: (core.profileShown(profile, core.actor()) && profile.displayName) || "",
    avatarUrl: null,
    role: ROLE_CODES[row.roleEnumId] || null,
    fromPath: fromPath || null,
    fromDate: row.fromDate || null,
    thruDate: row.thruDate || null,
    revision: row.revision == null ? null : Number(row.revision)
})
const refView = ref => ({kind: ref.kind, name: ref.name, fullName: ref.fullName, commitId: ref.commitId})
/* Commits as the pages show them: the author's name and no address, with the combined check state. An address is not
   matched to an account, which would tell whose address it is. */
function commitViews(repositoryId, commits) {
    const list = Array.from(commits || [])
    // the issues a commit names: the numbers of those the caller may read, the rest a count (§8.2)
    const repo = one(M + "SmithyRepository", {repositoryId})
    const a = core.actor()
    const named =
        repo && list.length
            ? issues.commitIssues(
                  core.repositoryRights(repo, a),
                  list.map(commit => commit.commitId),
                  a
              )
            : new Map()
    const ids = list.map(commit => commit.commitId)
    // a commit of a merge request that is still hidden has no answer here for its checks
    const states = list.length ? reviews.soft("get#GitCommitStatuses", {repositoryId, commitIdList: ids}).stateByCommit || {} : {}
    // the author's handle is told only for the account that brought the commit and wrote it (N-PUSHER): the pusher,
    // when the author's address is that account's own, and its profile is shown to the caller
    const handles = new Map()
    if (repo && list.length)
        for (const pusher of Array.from(
            reviews.soft("get#GitCommitPushers", {repositoryId, commitIdList: ids.slice(0, 500)}).pusherList || []
        )) {
            const commit = list.find(one => one.commitId === pusher.commitId)
            const account = pusher.userId ? one("moqui.security.UserAccount", {userId: pusher.userId}) : null
            if (!commit?.authorEmail || !account?.partyId) continue
            if (
                text(account.emailAddress).toLowerCase() !== text(commit.authorEmail).toLowerCase() ||
                !core.confirmed(account.userId)
            )
                continue
            const profile = one(S + "PublicSiteProfile", {siteId: repo.siteId, partyId: account.partyId})
            if (profile && core.profileShown(profile, a)) handles.set(commit.commitId, profile.handle)
        }
    return list.map(commit => ({
        commitId: commit.commitId,
        summary: commit.summary || "",
        message: commit.message || "",
        authorName: commit.authorName || "",
        authorHandle: handles.get(commit.commitId) || null,
        authorDate: commit.authorDate || null,
        committerName: commit.committerName || "",
        commitDate: commit.committerDate || null,
        parentIds: Array.from(commit.parentIds || []),
        checkState: states[commit.commitId] || null,
        issueNumbers: named.get(commit.commitId)?.issueNumbers || []
    }))
}
const lastCommitView = commit =>
    commit?.commitId
        ? {
              commitId: commit.commitId,
              summary: commit.summary || "",
              authorName: commit.authorName || "",
              date: commit.committerDate || commit.authorDate || null
          }
        : null
const fileViews = files =>
    Array.from(files || []).map(file => ({
        path: file.path,
        oldPath: file.oldPath || null,
        status: file.changeType,
        insertions: Number(file.insertions || 0),
        deletions: Number(file.deletions || 0),
        binary: !!file.binary,
        tooLarge: !!file.tooLarge
    }))
/* The part of one file's diff a page asks for (p.diffLineOffset, p.diffLineLimit: lines of its hunks, counted without
 * their headers), at most FILE_DIFF_LINES lines; none for a page of files or with no limit. */
function lineWindow(p) {
    const limit = Math.min(FILE_DIFF_LINES, Math.max(0, Math.floor(Number(p.diffLineLimit) || 0)))
    if (!p.path || !limit) return {}
    return {diffLineOffset: Math.max(0, Math.floor(Number(p.diffLineOffset) || 0)), diffLineLimit: limit}
}
/* What a page asks the host for: one file's diff (path) or a page's, bounded so that the host sends no more than the page
 * shows, as hunks only (the page renders them); for one file only the lines of the part the page shows (lineWindow), so a
 * large file's other lines are not made into values for each script that passes the diff on (mr-pass SmithyDiffScale). */
const diffAsk = (path, part) => ({
    ...(path ? {path, ...(part || {})} : {maxFileDiffLines: INLINE_FILE_LINES}),
    maxDiffLines: path ? FILE_DIFF_LINES : DIFF_LINES,
    withHtml: false
})
/* The diffs a page shows: at most DIFF_FILES files and DIFF_LINES changed lines, none of more than INLINE_FILE_LINES (one
 * file asked by its path: FILE_DIFF_LINES), the rest left to the file list; truncated says some file's diff is left out. A
 * file the host gave a part of (lineWindow) has diffLineCount, the lines of all its hunks, and diffLineOffset, where the
 * part starts. whole: every diff the host gave, for one text of a commit's change (the host was asked for at most WHOLE_DIFF_BYTES). */
function boundedDiffs(files, path, whole) {
    const shown = []
    let lines = 0
    let truncated = false
    const most = whole ? Infinity : path ? FILE_DIFF_LINES : DIFF_LINES
    const mostFiles = whole ? Infinity : DIFF_FILES
    const mostInFile = whole || path ? Infinity : INLINE_FILE_LINES
    for (const file of Array.from(files || [])) {
        if (path && file.path !== path) continue
        const changed = Number(file.insertions || 0) + Number(file.deletions || 0)
        if (file.diffOmitted || shown.length >= mostFiles || lines + changed > most || changed > mostInFile) {
            truncated = true
            continue
        }
        if (file.html == null && file.unifiedDiff == null && file.hunks == null) continue
        lines += changed
        shown.push({
            path: file.path,
            status: file.changeType,
            unifiedDiff: file.unifiedDiff ?? null,
            html: file.html ?? null,
            hunks: file.hunks ?? null,
            ...(file.diffLineCount != null
                ? {diffLineCount: Number(file.diffLineCount), diffLineOffset: Number(file.diffLineOffset || 0)}
                : {})
        })
    }
    return {shown, truncated}
}
/* The framework's entry types that are no file. */
const NOT_FILES = ["dir", "submodule"]
const LANGUAGES = {
    js: "javascript",
    mjs: "javascript",
    ts: "typescript",
    rs: "rust",
    java: "java",
    groovy: "groovy",
    xml: "xml",
    xsd: "xml",
    html: "html",
    css: "css",
    json: "json",
    md: "markdown",
    markdown: "markdown",
    py: "python",
    sh: "shell",
    sql: "sql",
    toml: "toml",
    yaml: "yaml",
    yml: "yaml",
    ftl: "freemarker",
    vue: "vue",
    qvue: "vue"
}
const extension = path => (/\.([A-Za-z0-9]+)$/.exec(path) || [])[1]?.toLowerCase() || ""
const isMarkdown = path => ["md", "markdown"].includes(extension(path))
const markdown = source => StringUtilities.cleanHtml(ec.resource.markdownHtml(source))
/* A raw file's type: an image or a video a page may show as one, else plain text or bytes, never something a browser
   runs. */
const RAW_MEDIA = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime"
}
/* The entry of a path in its directory at a commit (its size, blob id and whether LFS keeps it), or null. */
function treeEntry(repositoryId, commitId, path) {
    const cut = path.lastIndexOf("/")
    const parent = git("get#GitTree", {
        repositoryId,
        revision: commitId,
        path: cut < 0 ? "" : path.slice(0, cut),
        withLastCommit: false
    })
    return Array.from(parent.entryList || []).find(entry => entry.path === path) || null
}
/* A file of a repository at a refPath, after the view check: {r, ref, entry, blob}; Not Found when it is no file. */
function fileAt(p) {
    const r = core.repository(p.repositoryId, p.siteId)
    const ref = core.splitRefPath(p.repositoryId, p.refPath)
    if (ref.empty || !ref.path) missing()
    const entry = treeEntry(p.repositoryId, ref.commitId, ref.path)
    if (!entry || NOT_FILES.includes(entry.type)) missing()
    return {r, ref, entry}
}

// ===== groups and discovery =====
const methods = {}
methods.resolveSmithyPath = p => core.resolvePath(p.siteId, p.path)
methods.getSmithyHome = p => {
    core.site(p.siteId)
    const homeGroupId = one(M + "SmithySite", {siteId: p.siteId})?.homeGroupId
    const home = homeGroupId ? one(M + "SmithyGroup", {smithyGroupId: homeGroupId}) : null
    const shown = home && home.siteId === p.siteId && core.groupRights(home, core.actor()).canView
    return {homeGroupId: shown ? home.smithyGroupId : null, groupPath: shown ? home.groupPath : null}
}
methods.findGroups = p => {
    core.site(p.siteId)
    const a = core.actor()
    const scope = scopeOf(p.siteId, a)
    const pg = page(p, ["smithy-groups", p.siteId, p.parentGroupId, p.query, flag(p.mine)].join(":"))
    if (p.parentGroupId) core.group(p.parentGroupId, p.siteId)
    const mine = flag(p.mine)
    if (mine) requireUser()
    if (mine && !scope.groupIds.length && !scope.all) return {groupList: [], nextCursor: null}
    const build = () => {
        let query = find(M + "SmithyGroup", {siteId: p.siteId})
        if (p.parentGroupId) query = query.condition("parentGroupId", p.parentGroupId)
        else if (!p.query && !mine) query = query.condition("parentGroupId", null)
        if (p.query)
            query = query.condition(
                any(["groupPath", "name"].map(field => cf().makeCondition(field, "like", likeOf(p.query)).ignoreCase()))
            )
        if (mine && !scope.all) query = query.condition("smithyGroupId", "in", scope.groupIds)
        return narrowed(query, scope, "group").orderBy("groupPath")
    }
    const found = scan(build, pg, row => {
        if (p.query && !contains(p.query, row.groupPath, row.name)) return null
        const r = core.groupRights(row, a)
        return r.canView ? r : null
    })
    return {groupList: found.list.map(r => groupView(r, a)), nextCursor: found.nextCursor}
}
methods.getGroup = p => {
    const r = core.group(p.groupId, p.siteId)
    const a = core.actor()
    const signedIn = !!me()
    const confirmed = signedIn && core.confirmedNow()
    return {
        group: groupView(r, a),
        // from the top-level group down to the parent; the name only of a group the caller may view itself
        ancestorList: r.chain
            .slice(1)
            .reverse()
            .map(g => ({...groupNamed(g), name: core.groupRights(g, a).canView ? g.name : null})),
        myRole: core.roleCode(r.rank),
        // DG6: the group's forum (its category is the scope of the forum's reads) and, for its Owners, its report address
        forum: {...kit.forumScope.forumView(r, true), issueMailRoute: kit.forumScope.mailRouteView(r)},
        // the group's news category, for its Owners' landing form (setGroupLanding)
        newsContactListId: confirmed && r.rank >= RANK.SmrOwner ? r.group.newsContactListId || null : null,
        capabilities: {
            canCreateRepository: confirmed && r.rank >= RANK.SmrMaintainer,
            canCreateSubgroup: confirmed && r.rank >= RANK.SmrOwner && r.chain.length < core.MAX_GROUP_DEPTH,
            canOwn: confirmed && r.rank >= RANK.SmrOwner,
            canModerate: confirmed && (r.rank >= RANK.SmrOwner || r.access.staff),
            canReport: confirmed,
            canHide: confirmed && core.mayHide("group", r, a),
            confirmed,
            signedIn
        }
    }
}
methods.findGroupMembers = p => {
    const r = core.group(p.groupId, p.siteId)
    const a = core.actor()
    const pg = page(p, "smithy-group-members:" + p.groupId)
    // a party's role is the highest of its rows on this group and the groups above; fromPath is where that row is
    const best = new Map()
    for (const g of r.chain)
        for (const row of find(M + "SmithyGroupParty", {smithyGroupId: g.smithyGroupId})
            .conditionDate("fromDate", "thruDate", null)
            .limit(SCAN_LIMIT)
            .list()) {
            const rank = RANK[row.roleEnumId] || 0
            if (rank > (best.get(row.partyId)?.rank || 0)) best.set(row.partyId, {row, rank, fromPath: g.groupPath})
        }
    // an Owner sees every member, another viewer the members whose profile is shown to them
    const owner = r.rank >= RANK.SmrOwner
    const shown = [...best.values()]
        .map(entry => ({...entry, profile: one(S + "PublicSiteProfile", {siteId: p.siteId, partyId: entry.row.partyId})}))
        .filter(entry => owner || core.profileShown(entry.profile, a))
        .sort((x, y) => y.rank - x.rank || text(x.profile?.handle).localeCompare(text(y.profile?.handle)))
    return {
        memberList: shown
            .slice(pg.offset, pg.offset + pg.limit)
            .map(({row, fromPath, profile}) => memberView(profile, row, fromPath)),
        nextCursor: shown.length > pg.offset + pg.limit ? pg.next(pg.offset + pg.limit) : null
    }
}
methods.findRepositories = p => {
    core.site(p.siteId)
    const a = core.actor()
    const scope = scopeOf(p.siteId, a)
    // sorted by path: a stored date of the last push to sort by comes with DG2, and pushed is by path until then
    if (p.sort && !["name", "pushed"].includes(p.sort)) invalid("sort must be name or pushed")
    const pg = page(
        p,
        [
            "smithy-repositories",
            p.siteId,
            p.groupId,
            flag(p.includeSubgroups),
            p.ownerHandle,
            p.query,
            flag(p.pinned),
            flag(p.mine),
            p.sort
        ].join(":")
    )
    const parent = p.groupId ? core.group(p.groupId, p.siteId) : null
    // stored paths are lower case; the prefix is checked again in the scan, since '_' is a wildcard of like
    const under = parent && flag(p.includeSubgroups) ? parent.group.groupPath + "/" : ""
    let ownerPartyId = null
    if (p.ownerHandle) {
        // a handle's namespace is there for the caller as its page is
        const profile = one(S + "PublicSiteProfile", {siteId: p.siteId, handle: text(p.ownerHandle).toLowerCase()})
        if (!core.accountShown(profile, a)) missing()
        ownerPartyId = profile.partyId
    }
    const mine = flag(p.mine)
    if (mine) requireUser()
    if (mine && !scope.all && !scope.partyId) return {repositoryList: [], nextCursor: null}
    const build = () => {
        let query = find(M + "SmithyRepository", {siteId: p.siteId})
        if (under) query = query.condition("repositoryPath", "like", under + "%")
        else if (parent) query = query.condition("smithyGroupId", p.groupId)
        if (ownerPartyId) query = query.condition("ownerPartyId", ownerPartyId)
        if (p.query)
            query = query.condition(
                any(["repositoryPath", "name"].map(field => cf().makeCondition(field, "like", likeOf(p.query)).ignoreCase()))
            )
        if (flag(p.pinned)) query = query.condition("pinnedSequence", "not-equals", null)
        if (mine && !scope.all) {
            // the caller's namespace, the repositories it has a row on, and those of the groups it has a row on
            const own = [equals("ownerPartyId", scope.partyId)]
            if (scope.repositoryIds.length) own.push(cf().makeCondition("repositoryId", "in", scope.repositoryIds))
            if (scope.groupIds.length) own.push(cf().makeCondition("smithyGroupId", "in", scope.groupIds))
            query = query.condition(any(own))
        }
        return narrowed(query, scope, "repository").orderBy(flag(p.pinned) ? "pinnedSequence,repositoryPath" : "repositoryPath")
    }
    const found = scan(build, pg, row => {
        if (!text(row.repositoryPath).startsWith(under)) return null
        if (p.query && !contains(p.query, row.repositoryPath, row.name)) return null
        const r = core.repositoryRights(row, a)
        return r.canView ? r : null
    })
    return {repositoryList: found.list.map(repositoryView), nextCursor: found.nextCursor}
}
methods.getRepository = p => {
    const r = core.repository(p.repositoryId, p.siteId)
    const a = core.actor()
    const urls = git("get#GitCloneUrls", {repositoryId: p.repositoryId})
    // the page's own address clones only where Smithy is the site's root app (§4.4, Git)
    const mount = ec.resource.script("component://mr-mantle/service/mantle/public/PublicApps.js")
    const pageUrl =
        mount.mount(p.siteId, "smithy")?.base === ""
            ? mount.pageUrl(p.siteId, "smithy", "/" + r.repo.repositoryPath + ".git")
            : null
    const groupRow = r.chain[0]
    return {
        repository: repositoryView(r),
        // the group as the caller may view it: a role on the repository alone tells no more of it than its path
        group: groupRow ? chainView(groupRow, a) : null,
        cloneUrls: {page: pageUrl, https: urls.httpsUrl || null, ssh: urls.sshUrl || null},
        myRole: core.roleCode(r.rank),
        // DG6: the repository's forum, when it has one
        forum: kit.forumScope.forumView(r, false),
        capabilities: repositoryCapabilities(r),
        counts: {
            // issues are DG3's
            openIssues: 0,
            // one whose text is held is not counted
            openMergeRequests:
                r.repo.mergeRequestsEnabled === "N"
                    ? 0
                    : find("moqui.resource.GitMergeRequest", {repositoryId: p.repositoryId})
                          .condition("statusId", "in", ["GmrDraft", "GmrOpen"])
                          .condition("hiddenDate", null)
                          .count()
        }
    }
}

// ===== code =====
methods.getTree = p => {
    core.repository(p.repositoryId, p.siteId)
    const ref = core.splitRefPath(p.repositoryId, p.refPath)
    const offset = p.offset == null || p.offset === "" ? 0 : Number(p.offset)
    if (!Number.isInteger(offset) || offset < 0) invalid("offset must be a whole number")
    const none = {ref: refView(ref), path: ref.path, isFile: false, entryList: [], hasMore: false, lastCommit: null, readme: null}
    if (ref.empty) return {...none, empty: true}
    const tree = git("get#GitTree", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path})
    if (!tree.commitId) missing()
    const lastCommit = lastCommitView(
        Array.from(
            git("get#GitLog", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path || null, limit: 1})
                .commitList || []
        )[0]
    )
    if (tree.isFile) return {...none, isFile: true, lastCommit, empty: false}
    const entries = Array.from(tree.entryList || [])
    const readmeEntry = entries.find(
        entry => !NOT_FILES.includes(entry.type) && /^readme\.(md|markdown)$/i.test(entry.name) && !entry.lfs
    )
    let readme = null
    if (readmeEntry && Number(readmeEntry.size || 0) <= RENDER_LIMIT) {
        const blob = git("get#GitBlob", {repositoryId: p.repositoryId, revision: ref.commitId, path: readmeEntry.path})
        if (blob.text != null) readme = {path: readmeEntry.path, html: markdown(blob.text)}
    }
    return {
        ...none,
        entryList: entries.slice(offset, offset + TREE_PAGE).map(entry => ({
            name: entry.name,
            path: entry.path,
            type: entry.type,
            size: entry.size ?? null,
            lfs: !!entry.lfs,
            lastCommit: lastCommitView(entry.lastCommit)
        })),
        hasMore: entries.length > offset + TREE_PAGE,
        lastCommit,
        readme,
        empty: false
    }
}
methods.getBlob = p => {
    const {ref, entry} = fileAt(p)
    const size = Number(entry.size || 0)
    const tooLarge = size > TEXT_LIMIT
    const lfs = !!entry.lfs
    const blob = lfs || tooLarge ? {} : git("get#GitBlob", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path})
    const shown = blob.text != null ? blob.text : null
    // Git reports lfsOid only after checking this repository's link and stored bytes.
    // Otherwise a canonical pointer is just a small text blob. Never look it up across repositories.
    const pointer = !lfs && size <= 1024 && shown != null
        ? /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([0-9a-f]{64})\r?\nsize [0-9]+\r?\n?$/.exec(shown)
        : null
    return {
        ref: refView(ref),
        path: ref.path,
        size,
        binary: lfs ? true : tooLarge ? false : !!blob.binary,
        ...(lfs ? {lfsOid: entry.lfsOid} : pointer ? {missingLfsOid: pointer[1]} : {}),
        lfs,
        tooLarge,
        text: shown,
        html: shown != null && isMarkdown(ref.path) && !flag(p.plain) && size <= RENDER_LIMIT ? markdown(shown) : null,
        language: LANGUAGES[extension(ref.path)] || null,
        blobId: entry.objectId || null,
        lastCommit: lastCommitView(
            Array.from(
                git("get#GitLog", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path, limit: 1}).commitList ||
                    []
            )[0]
        )
    }
}
/* Raw: the file's bytes, or its text, with a type no browser runs: text, a raster image or a video inline, else an
   octet stream. An LFS file is fetched by git-lfs, not here. */
methods.downloadBlob = p => {
    const {ref, entry} = fileAt(p)
    if (entry.lfs) notAvailable("A file kept in Git LFS")
    const blob = git("get#GitBlob", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path})
    if (blob.text == null && blob.bytes == null) missing()
    const media = RAW_MEDIA[extension(ref.path)]
    return {
        file: {
            filename: ref.path.slice(ref.path.lastIndexOf("/") + 1),
            mimeType: blob.binary ? media || "application/octet-stream" : "text/plain; charset=utf-8",
            size: Number(blob.size || 0),
            inline: !blob.binary || !!media
        },
        text: blob.text ?? null,
        bytes: blob.bytes ?? null
    }
}
/* A framework read whose refusal is the request's own (a file too large or binary for blame, a tree too large to
   archive): Unprocessable with its text; nothing out is Not Found. */
function gitOrRefuse(name, parameters) {
    const out = ec.service
        .sync()
        .name(core.GIT + name)
        .parameters(parameters)
        .call()
    if (ec.message.hasError()) {
        const problem = text(ec.message.getErrorsString()).split("\n")[0]
        ec.message.clearErrors()
        ec.logger.warn("Smithy read " + name + " of " + parameters.repositoryId + " refused: " + problem)
        invalid(problem.slice(0, 200))
    }
    return out || {}
}
/* Blame: the file's text and, for each run of lines, the commit that last changed them. An author's address is not
   returned, and none is matched to an account. */
methods.getBlame = p => {
    const {ref, entry} = fileAt(p)
    if (entry.lfs) invalid("A file kept in Git LFS has no blame")
    if (Number(entry.size || 0) > TEXT_LIMIT) invalid("The file is too large for blame")
    const blame = gitOrRefuse("get#GitBlame", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path})
    if (!blame.commitId) missing()
    const blob = git("get#GitBlob", {repositoryId: p.repositoryId, revision: ref.commitId, path: ref.path})
    return {
        ref: refView(ref),
        path: ref.path,
        text: blob.text ?? null,
        hunkList: Array.from(blame.hunkList || []).map(hunk => ({
            startLine: Number(hunk.startLine),
            lineCount: Number(hunk.lineCount),
            commitId: hunk.commitId,
            summary: hunk.summary || "",
            authorName: hunk.authorName || "",
            authorHandle: null,
            date: hunk.authorDate || null
        }))
    }
}
/* A tree at a ref as a zip or tar.gz: the framework writes the file and the transport streams it (PassAuthority.js
   DOWNLOADS). The framework has no cap by client, so until Smithy keeps one an archive is for a signed-in account. */
methods.downloadArchive = p => {
    const r = core.repository(p.repositoryId, p.siteId)
    if (!["zip", "tar.gz"].includes(p.format)) invalid("format must be zip or tar.gz")
    const ref = core.splitRefPath(p.repositoryId, p.refPath)
    if (ref.path) invalid("An archive is of a branch, a tag or a commit, with no path after it")
    if (ref.empty) missing()
    // a public repository's archive of a branch or a tag is anyone's (design-smithy §15.2: need any), so addons.xml's
    // current and release locations work for ./moq component-get; any other needs an account. The host has no cap of
    // archive builds by client, so a visitor is not given one by commit id, which would build one for every commit
    if (r.visibility !== 1 || r.hidden || ref.kind === "commit") requireUser()
    const made = gitOrRefuse("get#GitArchive", {repositoryId: p.repositoryId, revision: ref.commitId, format: p.format})
    if (!made.archiveLocation) missing()
    return {
        file: {
            filename: made.fileName,
            mimeType: made.contentType || "application/octet-stream",
            size: Number(made.archiveSize || 0)
        },
        commitId: made.commitId || ref.commitId,
        location: made.archiveLocation
    }
}
methods.findCommits = p => {
    core.repository(p.repositoryId, p.siteId)
    const ref = core.splitRefPath(p.repositoryId, p.refPath)
    const limit = p.limit == null || p.limit === "" ? LOG_PAGE : Number(p.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid("limit must be from 1 through 100")
    if (p.afterCommitId && !/^[0-9a-f]{40}$/.test(p.afterCommitId)) invalid("afterCommitId must be a commit id")
    if (ref.empty) return {ref: refView(ref), path: ref.path, commitList: [], hasMore: false}
    const log = git("get#GitLog", {
        repositoryId: p.repositoryId,
        revision: ref.commitId,
        path: ref.path || null,
        afterCommitId: p.afterCommitId || null,
        limit
    })
    return {
        ref: refView(ref),
        path: ref.path,
        commitList: commitViews(p.repositoryId, log.commitList),
        hasMore: !!log.hasMore
    }
}
methods.getCommit = p => {
    const r = core.repository(p.repositoryId, p.siteId)
    if (!core.HEX.test(text(p.commitId))) missing()
    // allDiffs: the counts come with the diffs, so the change is read once
    const whole = !p.path && flag(p.allDiffs)
    const found = git("get#GitCommit", {repositoryId: p.repositoryId, commitId: p.commitId, stats: !whole})
    if (!found.commit?.commitId || !String(found.commit.commitId).startsWith(p.commitId.toLowerCase())) missing()
    const commitId = found.commit.commitId
    // one diff call: the file of path, or every file of a commit that changed no more than the page shows; a larger
    // commit has its file list and no diffs here, and the page asks for a file's by path
    if (p.path && !Array.from(found.fileList || []).some(file => file.path === p.path)) missing()
    // the first files' diffs (the host diffs at most 300); the rest are in the file list
    const diffed = Array.from(
        git("get#GitCommitDiff", {
            repositoryId: p.repositoryId,
            commitId,
            path: p.path || null,
            ...lineWindow(p),
            ...(whole ? {withHtml: false, maxDiffBytes: WHOLE_DIFF_BYTES} : {})
        }).fileDiffList || []
    )
    const files = whole ? diffed : Array.from(found.fileList || [])
    const total = key => (whole ? diffed.reduce((sum, file) => sum + Number(file[key] || 0), 0) : Number(found[key] || 0))
    const diffs = boundedDiffs(diffed, p.path || null, whole)
    const statuses = git("get#GitCommitStatuses", {repositoryId: p.repositoryId, commitId})
    // the issues the commit names that the caller may read, and a count of the other items it names (§8.2)
    const named = issues.linkedIssues(r, commitId, core.actor(), found.commit.message)
    // the branches and tags that contain it (N-CONTAINS), the default branch first
    const contained = reviews.soft("get#GitCommitRefs", {repositoryId: p.repositoryId, commitId, limit: 50})
    return {
        commit: commitViews(p.repositoryId, [found.commit])[0],
        refList: Array.from(contained.refList || []).map(ref => ({
            kind: ref.refType,
            name: ref.shortName,
            fullName: ref.refName,
            isDefaultBranch: !!ref.isDefaultBranch
        })),
        refsTruncated: !!contained.truncated,
        fileList: fileViews(files),
        insertions: total("insertions"),
        deletions: total("deletions"),
        fileDiffList: diffs.shown,
        truncated: diffs.truncated || !!found.filesTruncated || (!p.path && !whole && files.length > DIFF_FILES),
        // what a check says, never whose account set it: that is a user id and a login name
        statusList: Array.from(statuses.statusList || []).map(status => ({
            context: status.context,
            state: status.state,
            description: status.description || "",
            targetUrl: status.targetUrl || null,
            createdDate: status.createdDate || null
        })),
        linkedIssues: named.linkedIssues,
        // the merge requests it names (!n, or #n where no issue has the number), or whose head or merge it is
        linkedMergeRequests: reviews.commitRequests(r, found.commit, core.actor()),
        hiddenItemCount: named.hiddenItemCount
    }
}
methods.getCompare = p => {
    const r = core.repository(p.repositoryId, p.siteId)
    // the head may be a branch of another repository of the fork network (a fork against its parent, §9.2), which the
    // caller views too
    let headRepository = r.repo
    if (p.headRepositoryPath && text(p.headRepositoryPath).toLowerCase() !== r.repo.repositoryPath) {
        const other = one(M + "SmithyRepository", {repositoryPath: text(p.headRepositoryPath).toLowerCase()})
        if (!other || other.siteId !== p.siteId || !core.repositoryRights(other, core.actor()).canView) missing()
        headRepository = other
    }
    const across = headRepository.repositoryId !== r.repo.repositoryId
    if (!p.head) invalid("head is required")
    // each side is a branch, a tag or a commit id (as a refPath's ref is found), and the compare is of their commits
    const refs = git("get#GitRefs", {repositoryId: p.repositoryId})
    const head = core.refOf(headRepository.repositoryId, p.head, across ? undefined : refs)
    const base = core.refOf(p.repositoryId, p.base || "", refs)
    if (base.empty) missing()
    const compared = reviews.hosted(core.GIT + "get#GitCompare", {
        repositoryId: p.repositoryId,
        base: base.commitId,
        head: across ? head.fullName : head.commitId,
        ...(across ? {headRepositoryId: headRepository.repositoryId} : {}),
        withDiffs: flag(p.withDiffs),
        ...(flag(p.withDiffs) ? diffAsk(p.path || null, lineWindow(p)) : {}),
        // a trial merge only when the page asks for it
        checkMergeable: flag(p.checkMergeable),
        ...reviews.forVisitor()
    })
    reviews.refuseBusy(compared.problem)
    if (/^GitNotInNetwork: /.test(text(compared.problem))) invalid("Those repositories are not forks of one repository")
    const out = compared.out
    if (compared.problem != null || !out.headCommitId || !out.baseCommitId) missing()
    const diffs = boundedDiffs(flag(p.withDiffs) ? out.fileList : [], p.path || null)
    const open =
        head.kind === "branch" && base.kind === "branch"
            ? Array.from(
                  find("moqui.resource.GitMergeRequest", {
                      repositoryId: p.repositoryId,
                      sourceRef: head.name,
                      targetRef: base.name,
                      sourceRepositoryId: across ? headRepository.repositoryId : null
                  })
                      .condition("statusId", "in", ["GmrDraft", "GmrOpen"])
                      .condition("hiddenDate", null)
                      .limit(1)
                      .list()
              )[0]
            : null
    return {
        baseCommitId: out.baseCommitId,
        headCommitId: out.headCommitId,
        mergeBaseId: out.mergeBaseId || null,
        aheadBy: Number(out.aheadBy || 0),
        behindBy: Number(out.behindBy || 0),
        commitList: commitViews(headRepository.repositoryId, out.commitList),
        commitsTruncated: !!out.commitsTruncated,
        fileList: fileViews(out.fileList),
        fileDiffList: diffs.shown,
        truncated: diffs.truncated || !!out.filesTruncated,
        insertions: Number(out.insertions || 0),
        deletions: Number(out.deletions || 0),
        mergeable: !flag(p.checkMergeable) || out.mergeable == null ? null : !!out.mergeable,
        conflictPaths: Array.from(out.conflictPaths || []),
        openMergeRequestNum: open?.mergeRequestNum ?? null
    }
}
// how long the comparisons of one list of branches may take in all
const REF_COMPARE_MS = 5000
methods.findRefs = p => {
    const r = core.repository(p.repositoryId, p.siteId)
    if (p.refType && !["branch", "tag"].includes(p.refType)) invalid("refType must be branch or tag")
    const pg = page(p, ["smithy-refs", p.repositoryId, p.refType, p.query, flag(p.namesOnly)].join(":"))
    const refs = git("get#GitRefs", {repositoryId: p.repositoryId, refType: p.refType || null})
    const word = text(p.query).toLowerCase()
    const defaultBranch = refs.defaultBranch || "main"
    const shown = Array.from(refs.refList || [])
        .filter(ref => ["branch", "tag"].includes(ref.refType) && (!word || text(ref.shortName).toLowerCase().includes(word)))
        // the default branch first, then branches by name and tags newest first
        .sort((x, y) => {
            const lead = ref =>
                ref.refType === "branch" && ref.shortName === defaultBranch ? 0 : ref.refType === "branch" ? 1 : 2
            if (lead(x) !== lead(y)) return lead(x) - lead(y)
            return x.refType === "tag"
                ? text(y.commitDate).localeCompare(text(x.commitDate))
                : text(x.shortName).localeCompare(text(y.shortName))
        })
    // ahead and behind the default branch, a rule's protection and the open merge request are the Branches page's: asked
    // with refType branch and without namesOnly; a ref picker asks for names
    const detailed = p.refType === "branch" && !flag(p.namesOnly)
    // a hidden merge request's number is shown only to whom its list shows it (SmithyReviews listCondition): an Owner, the
    // site's staff and its author (SEC-PFS-109)
    const userId = core.actor().userId || null
    const seesHidden = r.rank >= RANK.SmrOwner || !!r.access?.staff
    const openBySource = new Map(
        detailed
            ? Array.from(
                  find("moqui.resource.GitMergeRequest", {repositoryId: p.repositoryId})
                      .condition("statusId", "in", ["GmrDraft", "GmrOpen"])
                      .limit(SCAN_LIMIT)
                      .list()
              )
                  .filter(request => seesHidden || !request.hiddenDate || (!!userId && request.authorUserId === userId))
                  .map(request => [request.sourceRef, request.mergeRequestNum])
            : []
    )
    // how far a branch is from the default one is left out (null) where the host has no answer now, and for the branches
    // left when the list's time is up, so the list shows whatever its comparisons cost
    const until = Date.now() + REF_COMPARE_MS
    let comparing = true
    const distance = ref => {
        if (!comparing || Date.now() >= until) return null
        const {out, problem} = reviews.hosted(core.GIT + "get#GitCompare", {
            repositoryId: p.repositoryId,
            base: defaultBranch,
            head: ref.refName,
            withFiles: false,
            ...reviews.forVisitor()
        })
        // none free now: the branches after it are not asked for either
        if (reviews.busy(problem)) comparing = false
        return problem == null && out.headCommitId ? out : null
    }
    return {
        defaultBranch,
        refList: shown.slice(pg.offset, pg.offset + pg.limit).map(ref => {
            const compared = detailed && ref.shortName !== defaultBranch ? distance(ref) : null
            return {
                name: ref.shortName,
                refType: ref.refType,
                commitId: ref.commitId,
                summary: ref.summary || "",
                date: ref.commitDate || null,
                aheadBy: compared ? Number(compared.aheadBy || 0) : null,
                behindBy: compared ? Number(compared.behindBy || 0) : null,
                protected: detailed
                    ? !!git("get#GitBranchRules", {repositoryId: p.repositoryId, refName: ref.refName, refType: "branch"})
                          .protected
                    : null,
                mergeRequestNum: detailed ? (openBySource.get(ref.shortName) ?? null) : null,
                // releases are DG7's
                releaseTag: null
            }
        }),
        nextCursor: shown.length > pg.offset + pg.limit ? pg.next(pg.offset + pg.limit) : null
    }
}

// ===== making a group and a repository =====
function sequenced(entityName, fields) {
    const value = ec.entity.makeValue(entityName)
    value.setSequencedIdPrimary()
    for (const [name, field] of Object.entries(fields)) value.set(name, field)
    value.create()
    return value
}
const visibilityId = (code, fallback) =>
    code ? core.idOfCode(VISIBILITY_CODES, code) || invalid("visibility must be public, members or private") : fallback
/* Who writes: a signed-in caller with a confirmed address (an operator needs none) who is not suspended on the site. */
function writer(siteId) {
    const partyId = requireUser()
    const access = core.siteAccess(siteId, core.actor())
    if (!access.operator && !core.confirmedNow())
        fail("Unauthorized", "addressUnconfirmed: Confirm your email address to continue")
    if (access.suspended) fail("Unauthorized", "accessDenied: Your account is suspended on this site")
    return {partyId, access}
}
/* The site's PublicSite row locked, so a group path, a handle and a repository's path are not taken at the same time.
   Taken once the caller is known to be one who may write, so that nobody else holds the site's row. */
const lockNames = siteId => one(S + "PublicSite", {siteId}, true)
/* The Owner row a group starts with, or that an approved request gives its requester. */
function grantOwner(group, partyId, addedByPartyId) {
    const fields = {roleEnumId: "SmrOwner", fromDate: now(), thruDate: null, addedByPartyId}
    const row = one(M + "SmithyGroupParty", {smithyGroupId: group.smithyGroupId, partyId}, true)
    if (row) forum.update(row, {...fields, revision: Number(row.revision || 1) + 1})
    else forum.create(M + "SmithyGroupParty", {smithyGroupId: group.smithyGroupId, partyId, siteId: group.siteId, ...fields, revision: 1})
}
/* What a group's row holds beside its path, name, visibility and request: empty on a new group. */
const GROUP_SETTINGS = [
    "avatarId",
    "contactListId",
    "newsContactListId",
    "workEffortId",
    "issueRepositoryId",
    "landingRepositoryId",
    "landingPath",
    "agreementEnumId",
    "agreementPath",
    "runnerPoolId",
    "outsideRunnerPoolId",
    "maxRepositoryBytes",
    "maxLfsBytes",
    "runnerMinutesMonthly",
    "hiddenDate",
    "hiddenByPartyId",
    "hideReason"
]
/* A new group after its caller's own checks (who may make it): the name rules, the nesting, the visibility's ceiling and
   the row, a top-level one (no parent) or a subgroup of parent (a group's rights). The site's PublicSite row is locked by
   the caller, so a group path and a handle are not taken at the same time. g: siteId, partyId, access, parent,
   pathSegment, name, description, visibility, statusId, reason. */
function makeGroup(g) {
    const {siteId, partyId, parent} = g
    const pathSegment = text(g.pathSegment)
    if (!core.validGroupSegment(pathSegment))
        invalid("nameInvalid[pathSegment]: A group's path is 2 to 39 lower case letters, digits, underscores or hyphens")
    const name = text(g.name).trim() || pathSegment
    if (name.length > 255) invalid("name is too long")
    if (parent && (parent.group.statusId !== "SmgActive" || parent.chain.length >= core.MAX_GROUP_DEPTH))
        invalid("policyRefused[" + (g.parentField || "groupId") + "]: Subgroups nest to four levels, below an active group")
    const visibilityEnumId = visibilityId(g.visibility, parent ? VISIBILITY_IDS[parent.visibility] : "SmvPrivate")
    if (parent && core.visibilityRank(visibilityEnumId) < parent.visibility)
        invalid("policyRefused[visibility]: A subgroup is no wider than its group")
    const groupPath = parent ? parent.group.groupPath + "/" + pathSegment : pathSegment
    // an operator's page role is an Owner's everywhere, so an old path holds nothing against one
    const own = {all: !!g.access?.operator}
    const free = parent
        ? core.siblingFree(siteId, parent.group.smithyGroupId, null, pathSegment) && !core.pathHeld(siteId, groupPath, partyId, own)
        : core.nameFree(siteId, pathSegment, partyId, "group", own)
    if (!free) invalid("nameTaken[pathSegment]: That name is taken")
    const statusId = g.statusId || "SmgActive"
    const fields = {
        siteId,
        parentGroupId: parent?.group.smithyGroupId || null,
        pathSegment,
        groupPath,
        name,
        description: text(g.description) || null,
        visibilityEnumId,
        statusId,
        requestedByPartyId: partyId,
        requestReason: text(g.reason) || null,
        decidedByPartyId: null,
        decidedDate: null,
        decisionReason: null,
        createdByPartyId: partyId,
        createdDate: now(),
        revision: 1
    }
    // a refused request's path is free: its row, which the path's unique index holds, is taken over, with nothing of
    // the request it was (its limits, a hide, its settings) left on it
    const refused = one(M + "SmithyGroup", {siteId, groupPath}, true)
    const created = refused
        ? forum.update(refused, {...Object.fromEntries(GROUP_SETTINGS.map(name => [name, null])), ...fields})
        : sequenced(M + "SmithyGroup", fields)
    if (refused) find(M + "SmithyGroupParty", {smithyGroupId: refused.smithyGroupId}).deleteAll()
    // the path is taken: a redirect from it ends
    core.releasePath(siteId, groupPath)
    // an active top-level group has an Owner from the start; a subgroup's Owners are its parent's
    if (!parent && statusId === "SmgActive") grantOwner(created, partyId, partyId)
    return created
}
/* create#Group: a top-level group by the site's owner or an operator, or a subgroup by an Owner of its parent; for
   operators, seed data and specs. The operations are requestGroup and createSubgroup (SmithyManage.js). */
function createGroup(p) {
    core.site(p.siteId)
    const {partyId, access} = writer(p.siteId)
    const parent = p.parentGroupId ? core.group(p.parentGroupId, p.siteId) : null
    if (parent) core.requireRole(parent, "SmrOwner")
    else if (!access.owner) fail("Unauthorized", "accessDenied: Only the site's owner makes a group")
    lockNames(p.siteId)
    const created = makeGroup({...p, partyId, access, parent, parentField: "parentGroupId"})
    return {groupId: created.smithyGroupId, groupPath: created.groupPath}
}
/* A new repository after its caller's own checks (who may make it, the policy and the limits): the name rules, the
   visibility's ceiling, the hosted repository (a new one of repositoryKind, or with bindRepositoryId one that is
   there), the Smithy row and the path. r: siteId, partyId, access, parent (a group's rights; none: the namespace of
   partyId), slug, name, description, visibility, repositoryKind, branch, bindRepositoryId. */
function makeRepository(r) {
    const {siteId, partyId, parent} = r
    if (parent && parent.group.statusId !== "SmgActive") invalid("policyRefused[groupId]: The group is not active")
    const namespace = parent ? parent.group.groupPath : handleOf(siteId, partyId)
    if (!namespace) invalid("policyRefused[groupId]: Choose a handle before making a personal repository")
    const slug = text(r.slug || r.name).toLowerCase()
    if (!core.validSlug(slug))
        invalid("nameInvalid[slug]: A repository's name is letters, digits, '.', '_' and '-', and does not end in .git")
    const name = text(r.name).trim() || slug
    if (name.length > 255) invalid("name is too long")
    // private unless asked: a repository is never made wider than was said
    const visibilityEnumId = visibilityId(r.visibility, "SmvPrivate")
    if (parent && core.visibilityRank(visibilityEnumId) < parent.visibility)
        invalid("policyRefused[visibility]: A repository is no wider than its group")
    const repositoryPath = namespace + "/" + slug
    // a top-level group and what is below it hold a bounded count of repositories
    const top = parent ? parent.chain[parent.chain.length - 1] : null
    if (
        top &&
        find(M + "SmithyRepository", {siteId})
            .condition("repositoryPath", "like", top.groupPath + "/%")
            .count() >= core.GROUP_REPOSITORY_LIMIT
    )
        invalid("quotaExceeded: The group has as many repositories as a group may have")
    if (!pathFree(siteId, parent?.group.smithyGroupId || null, parent ? null : partyId, slug, repositoryPath, partyId, r.access))
        invalid("nameTaken[slug]: That name is taken")
    let repositoryId = text(r.bindRepositoryId)
    if (repositoryId) {
        if (!one(GIT_REPOSITORY, {repositoryId}) || one(M + "SmithyRepository", {repositoryId}))
            invalid("repositoryId names no hosted repository that Smithy does not have")
    } else if (r.forkOfRepositoryId) {
        // a fork (§9.2): the git host makes it of its parent's kind, with the parent's branches and tags, sharing its objects
        do repositoryId = "smr" + ec.entity.sequencedIdPrimary(M + "SmithyRepository", 0, 50)
        while (one(GIT_REPOSITORY, {repositoryId}))
        const forked = reviews.hosted(core.GIT + "fork#GitRepository", {
            sourceRepositoryId: r.forkOfRepositoryId,
            repositoryId,
            description: text(r.description).slice(0, 255) || null
        })
        if (/^GitArchived: /.test(text(forked.problem))) fail("Conflict", "repositoryArchived: This repository is archived")
        if (forked.problem != null) fail("Unprocessable", "The fork could not be made")
    } else {
        const repositoryKind = r.repositoryKind || "local"
        if (!["local", "db"].includes(repositoryKind)) invalid("repositoryKind must be local or db")
        do repositoryId = "smr" + ec.entity.sequencedIdPrimary(M + "SmithyRepository", 0, 50)
        while (one(GIT_REPOSITORY, {repositoryId}))
        const made = {
            repositoryId,
            repositoryKind,
            branch: text(r.branch) || "main",
            description: text(r.description).slice(0, 255) || null
        }
        ec.service
            .sync()
            .name("create#" + GIT_REPOSITORY)
            .parameters(made)
            .call()
        ec.service
            .sync()
            .name(core.GIT + "init#GitRepository")
            .parameters({repositoryId})
            .call()
        if (ec.message.hasError()) fail("Unprocessable", "The repository could not be made")
    }
    const created = forum.create(M + "SmithyRepository", {
        repositoryId,
        siteId,
        smithyGroupId: parent?.group.smithyGroupId || null,
        ownerPartyId: parent ? null : partyId,
        slug,
        name,
        visibilityEnumId,
        issuesEnabled: "N",
        mergeRequestsEnabled: "Y",
        pipelinesEnabled: "N",
        forumEnabled: "N",
        docsEnabled: "N",
        nextIssueNumber: 1,
        createdByPartyId: partyId,
        createdDate: now(),
        revision: 1
    })
    core.setPath(created, {repositoryPath})
    // a repository made, bound or forked where the agreement is required has its branch rules from the start (§9.4)
    agreements.keepRules(repositoryId)
    return {repositoryId, repositoryPath}
}
/* Whether a repository's name is free in its group (among its subgroups and repositories) or its personal namespace,
   and its path taken by no repository and held by no old path against the party (§4.3; an operator's page role is an
   Owner's everywhere). exceptRepositoryId: the repository that is being moved. */
function pathFree(siteId, groupId, ownerPartyId, slug, repositoryPath, partyId, access, exceptRepositoryId) {
    if (!core.siblingFree(siteId, groupId, ownerPartyId, slug)) return false
    const holder = one(M + "SmithyRepository", {repositoryPath})
    if (holder && holder.repositoryId !== exceptRepositoryId) return false
    const hosted = find(GIT_REPOSITORY, {repositoryPath})
    if ((exceptRepositoryId ? hosted.condition("repositoryId", "not-equals", exceptRepositoryId) : hosted).count() > 0)
        return false
    return !core.pathHeld(siteId, repositoryPath, partyId, {all: !!access?.operator, repositoryId: exceptRepositoryId})
}
/* create#Repository: a new hosted repository in a group by its Maintainer, or in the caller's namespace by the site's
   staff. bind#Repository (bind): a hosted repository that is there, of any kind, a remote mirror included, bound to a
   group by an operator. For operators, seed data and specs; the operation is createRepository (SmithyManage.js). */
function createRepository(p, bind) {
    core.site(p.siteId)
    const {partyId, access} = writer(p.siteId)
    if (bind && !access.operator) fail("Unauthorized", "accessDenied: Only an operator binds a repository that is there")
    if (bind && !p.groupId) invalid("groupId is required")
    const parent = p.groupId ? core.group(p.groupId, p.siteId) : null
    if (parent) core.requireRole(parent, "SmrMaintainer")
    else if (!access.owner) fail("Unauthorized", "accessDenied: Only the site's owner makes a personal repository")
    if (bind && !text(p.repositoryId)) invalid("repositoryId is required")
    lockNames(p.siteId)
    return makeRepository({...p, partyId, access, parent, bindRepositoryId: bind ? p.repositoryId : null})
}

// ===== the operations of §15.3, in their own modules =====
const kit = {
    core,
    methods,
    flag,
    text,
    handleOf,
    groupView,
    repositoryView,
    memberView,
    visibilityId,
    writer,
    grantOwner,
    lockNames,
    makeGroup,
    makeRepository,
    pathFree,
    MERGE_METHODS,
    GIT_REPOSITORY,
    commitViews,
    fileViews,
    boundedDiffs,
    diffAsk,
    lineWindow,
    // DG7: what the site's lists share with the code's (a list's query, its scan, a typed search)
    scopeOf,
    narrowed,
    scan,
    likeOf,
    contains,
    // DG5: when an outside pipeline run waits for a Maintainer's approval (SmithySite and SmithyGroup outsideRunApproval)
    OUTSIDE_APPROVALS: ["first", "always", "never"]
}
// issues (§15.4): its own module; what the other modules need of it is in the kit
const issues = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyIssues.js")(kit)
kit.issues = issues
ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyManage.js")(kit)
const gitModule = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyGit.js")(kit)
// merge requests, forks and page edits (§15.5), and the contributor agreement (§9.4): each names the other through the kit
const reviews = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyReviews.js")(kit)
kit.reviews = reviews
const agreements = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyAgreements.js")(kit)
kit.agreement = agreements
// the forum inside Smithy, Report and Hide, the report address (§15.7); its views are read by getGroup and getRepository
const forumScope = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyForum.js")(kit)
kit.forumScope = forumScope
// pipelines (§15.6): the operations, the engine's run check and run URL, and the merge box's runs
const pipelines = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyPipelines.js")(kit)
kit.pipelines = pipelines
// surface lock review: grade test/surface/** changes on merge requests
const surface = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithySurface.js")(kit)
kit.surface = surface
// the site (§15.8): landing, Docs, releases, the component directory, search and redirects
const siteModule = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithySite.js")(kit)
// GitHub (§15.9): the import, the claim of its placeholders, and push mirrors
const importModule = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithyImport.js")(kit)

// ===== dispatch =====
const NUMBERS = [
    "limit",
    "offset",
    "expectedRevision",
    "defaultMaxRepositories",
    "defaultRepositoryBytes",
    "defaultLfsBytes",
    "defaultRunnerMinutes",
    "groupRepositoryBytes",
    "groupLfsBytes",
    "groupRunnerMinutes",
    "maxEditBytes",
    "outsideRunMaxJobs",
    "pinnedSequence",
    "requiredApprovals",
    "maxRepositories",
    "maxRepositoryBytes",
    "maxLfsBytes",
    "runnerMinutesMonthly",
    "issueNumber",
    "duplicateOfNumber",
    "mergeRequestNum",
    "oldLine",
    "newLine",
    "runNum",
    "afterChunkSeq",
    "pageIndex",
    "diffLineOffset",
    "diffLineLimit"
]
/* Lists of ids or handles, and the one field that holds a post's text. */
const LISTS = ["labelIds", "assigneeHandles", "attachmentIds", "reviewerHandles", "postIds"]
const TEXTS = ["body", "value", "notes"]
/* A file's text as a page's editor sends it: bounded here well above the site's maxEditBytes, which commitFile holds. */
const FILE_TEXTS = ["content", "csv"]
/* A review's pending line comments: at most 50 maps of a line comment's own fields. */
const COMMENT_FIELDS = ["threadId", "commitId", "path", "oldLine", "newLine", "body", "sourceFormat"]
const FLAGS = [
    "mine",
    "includeSubgroups",
    "pinned",
    "plain",
    "withDiffs",
    "checkMergeable",
    "namesOnly",
    "allDiffs",
    "withReadme",
    "archived",
    "issuesEnabled",
    "mergeRequestsEnabled",
    "pipelinesEnabled",
    "forumEnabled",
    "docsEnabled",
    "allowForcePush",
    "allowDelete",
    "requireMergeRequest",
    "dismissStaleApprovals",
    "excludePusherApprovals",
    "active",
    "bot",
    "confidential",
    "asNewIssue",
    "draft",
    "deleteSourceBranch",
    "resolved",
    "agent",
    "enabled",
    "hidden",
    "watch",
    "approvalRequired",
    "published",
    "announce",
    "deleteRefs"
]
/* An import's options: a map of the two flags. */
const OPTION_FLAGS = ["issues", "pullRequests"]
function execute(operation, p) {
    const schema = ec.resource.script("component://mr-mantle/service/mantle/smithy/SmithySchema.js")[operation]
    const fn = methods[operation]
    if (!schema || !fn) missing()
    for (const [field, value] of Object.entries(p || {})) {
        if (!schema.fields.includes(field)) invalid("Unsupported field: " + field)
        if (value == null) continue
        const kind = typeof value
        if (LISTS.includes(field)) {
            if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== "string" || item.length > 64))
                invalid("Invalid list field: " + field)
            continue
        }
        if (TEXTS.includes(field)) {
            if (kind !== "string" || value.length > 200000) invalid("Invalid field type: " + field)
            continue
        }
        if (FILE_TEXTS.includes(field)) {
            if (kind !== "string" || value.length > 8388608) invalid("Invalid field type: " + field)
            continue
        }
        if (field === "commentList") {
            const plain = item =>
                !!item &&
                typeof item === "object" &&
                !Array.isArray(item) &&
                Object.entries(item).every(
                    ([name, entry]) =>
                        COMMENT_FIELDS.includes(name) &&
                        (entry == null || (["string", "number"].includes(typeof entry) && String(entry).length <= 200000))
                )
            if (!Array.isArray(value) || value.length > 50 || !value.every(plain)) invalid("Invalid list field: " + field)
            continue
        }
        if (field === "options") {
            if (
                kind !== "object" ||
                Array.isArray(value) ||
                !Object.entries(value).every(
                    ([name, entry]) =>
                        OPTION_FLAGS.includes(name) && (entry == null || ["boolean", "string"].includes(typeof entry))
                )
            )
                invalid("Invalid field type: " + field)
            continue
        }
        if (
            NUMBERS.includes(field)
                ? !["number", "string"].includes(kind)
                : FLAGS.includes(field)
                  ? !["boolean", "string"].includes(kind)
                  : kind !== "string"
        )
            invalid("Invalid field type: " + field)
        if (kind === "string" && value.length > 4096) invalid("Field is too long: " + field)
    }
    const out = privileged(() => core.withMemo(() => fn(p || {})))
    // a change of roles: the companion projects of confidential issues keep exactly the Owners as members
    if (ROLE_CHANGES.includes(operation)) privileged(() => core.withMemo(() => issues.syncSite(p.siteId)))
    return out
}
const ROLE_CHANGES = ["setGroupMember", "leaveGroup", "setRepositoryMember", "transferRepository", "decideGroupRequest"]
function guardedCheck(work) {
    try {
        return privileged(() => core.withMemo(work))
    } catch (error) {
        ec.logger.error("The contributor agreement could not be checked: " + (error?.message || error))
        ec.message.clearErrors()
        return ["agreementUnsigned: The contributor agreement could not be checked now, so nothing is taken; try again"]
    }
}
function privileged(work) {
    const was = ec.artifactExecution.disableAuthz()
    try {
        return work()
    } finally {
        if (!was) ec.artifactExecution.enableAuthz()
    }
}
;({
    execute,
    methods,
    createGroup: p => privileged(() => createGroup(p || {})),
    createRepository: p => privileged(() => createRepository(p || {}, false)),
    bindRepository: p => privileged(() => createRepository(p || {}, true)),
    rights: (repositoryId, userId) => privileged(() => core.rights(repositoryId, userId)),
    nameFree: (siteId, name, forPartyId, kind) => privileged(() => core.nameFree(siteId, name, forPartyId, kind)),
    // the push gate and the LFS upload check (SmithyGitServices.xml): the problems that refuse, none to accept
    checkPush: context => privileged(() => core.withMemo(() => gitModule.checkPush(context))),
    checkLfsUpload: context => privileged(() => core.withMemo(() => gitModule.checkLfsUpload(context))),
    accountCard: siteId => privileged(() => core.withMemo(() => gitModule.accountCard(siteId))),
    // what the rules call of issues (SmithyIssueServices.xml): a public task's issue, the line of a status change, the
    // tasks Projects hides, and the issues a commit message names
    ensureIssue: p => privileged(() => core.withMemo(() => issues.ensureIssue(p || {}))),
    noteTaskStatus: p => privileged(() => core.withMemo(() => issues.noteTaskStatus(p || {}))),
    taskIssue: (workEffortId, userId) => privileged(() => core.withMemo(() => issues.taskIssue(workEffortId, userId))),
    hiddenTaskIds: (userId, projectIds, workEffortIds) =>
        privileged(() => core.withMemo(() => issues.hiddenTaskIds(userId, projectIds, workEffortIds))),
    taskHidden: (workEffortId, userId) => privileged(() => core.withMemo(() => issues.taskHidden(workEffortId, userId))),
    taskReference: p => privileged(() => core.withMemo(() => issues.taskReference(p || {}))),
    issueReferences: p => privileged(() => core.withMemo(() => issues.issueReferences(p || {}))),
    // what the rules call of merge requests and the agreement (SmithyReviewServices.xml, SmithyAgreementServices.xml)
    ensureMergeRequest: mergeRequestId => privileged(() => core.withMemo(() => reviews.ensure(mergeRequestId))),
    handleMergeRequestEvent: p => privileged(() => core.withMemo(() => reviews.handleEvent(p || {}))),
    syncMergeRequestHidden: communicationEventId =>
        privileged(() => core.withMemo(() => reviews.syncHidden(communicationEventId))),
    reviewCommentPost: p => privileged(() => core.withMemo(() => reviews.reviewCommentPost(p || {}))),
    reviewThreadSettled: p => privileged(() => core.withMemo(() => reviews.reviewThreadSettled(p || {}))),
    computeAgreement: mergeRequestId => privileged(() => core.withMemo(() => agreements.compute(mergeRequestId))),
    checkSurface: mergeRequestId => privileged(() => core.withMemo(() => surface.check(mergeRequestId))),
    agreementTargetMoved: context => privileged(() => core.withMemo(() => agreements.targetMoved(context || {}))),
    authorSigned: p => privileged(() => core.withMemo(() => agreements.authorSigned(p || {}))),
    // the agreement's enforcement (Smithy.gitecas.xml): the problems that refuse, none to accept. It fails closed: its own
    // error refuses
    agreementWrite: context => guardedCheck(() => agreements.checkWrite(context || {})),
    agreementBrought: context => privileged(() => core.withMemo(() => agreements.brought(context || {}))),
    // DG6: a report by mail filed as its confirmed sender, and the day's limit of pipeline runs
    fileMailReport: p => privileged(() => core.withMemo(() => forumScope.fileMailReport(p || {}))),
    fileSenderReport: p => privileged(() => core.withMemo(() => forumScope.fileSenderReport(p || {}))),
    countPipelineRun: p => privileged(() => core.withMemo(() => forumScope.countPipelineRun(p || {}))),
    // DG5: the engine's hooks (SmithyPipelineServices.xml, git-ci run-check-service and run-url-service)
    checkRun: p => privileged(() => core.withMemo(() => pipelines.checkRun(p || {}))),
    runUrl: p => privileged(() => core.withMemo(() => pipelines.runUrl(p || {}))),
    // the git server's outbound check (SmithyGitServices.check#Outbound, git-server outbound-check-service)
    checkOutbound: p => privileged(() => core.withMemo(() => pipelines.checkOutbound(p || {}))),
    // DG7: the component a default branch's move names (Smithy.gitecas.xml SmithyComponent), the redirect PASS's
    // resolver asks for before Not Found, and the card of a forum topic that announced a release
    readComponent: p => privileged(() => core.withMemo(() => siteModule.readComponent(p || {}))),
    resolveRedirect: p => privileged(() => siteModule.resolveRedirect(p || {})),
    releaseCard: link => privileged(() => core.withMemo(() => siteModule.releaseCard(link))),
    // DG8: a step of a GitHub import, the job that steps them, and the claim of an import's placeholders by a GitHub
    // sign-in (SmithyImportServices.xml)
    runImport: p => privileged(() => core.withMemo(() => importModule.runStep(p || {}))),
    runImports: () => privileged(() => importModule.runImports()),
    // what a push mirror's receipt is of (the input without its secret)
    mirrorReceipt: p => kit.mirrorReceipt(p || {}),
    claimGithub: userId => privileged(() => core.withMemo(() => importModule.claimGithub(userId, false))),
    ssoLinked: p => privileged(() => core.withMemo(() => importModule.ssoLinked(p || {}))),
    mirrorFailure: p => privileged(() => core.withMemo(() => importModule.mirrorFailure(p || {}))),
    deploymentNotice: p => privileged(() => core.withMemo(() => kit.deploymentNotice(p || {}))),
    // the import's head fetch, apart from the fetch itself: what it asks for (headRefMap) and what it takes (takeFetchedHeads)
    importHeads: (name, ctx, pulls, fetched) => privileged(() => core.withMemo(() => kit.importHeads[name](ctx, pulls, fetched))),
    ensureGroupCategory: groupId => privileged(() => core.ensureGroupCategory(groupId)),
    ensureAccountCategory: siteId => privileged(() => core.ensureAccountCategory(siteId))
})
