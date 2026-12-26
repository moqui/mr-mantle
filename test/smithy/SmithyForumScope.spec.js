// The forum inside Smithy (mr-pass plan/design-smithy.md §12.5, §15.7; plans/Dogfood.md §6.1, §6.4; SmithyForum.js
// setScopeForum and convertTopicToIssue, SmithyScope.js categoryView, Forum.js scopeOf, ForumCore.js sanctioned): a group's
// category is its forum when its Owner turns it on, and a repository's subcategory is under it; a read with a scope
// (scopeContactListId) gives the scope's subtree only, and a topic of another category is Not Found in it; the category
// is no wider than its group: a private group's is Not Found to a stranger and to a site moderator with no role through
// every scoped read, and in no unscoped one, while a Guest of the group reads and posts; a narrowed group narrows its
// category, and a widened group widens it; an Owner grants the appeal of what an Owner refused, not of what staff did; a
// topic of the repository's category or of a group above it becomes an issue of the repository, by a Reporter, and stays
// linked to it, unless fewer read the topic than the issue; a silence its Owner sets in a group's category refuses an
// issue in that group's repositories and not elsewhere; and a category of the site is linked to a scope by the site's owners only, never opening it to more readers, and what was in the scope's
// own category moves to it.
// Spec-local site, groups, db repositories and accounts. Regression suite: these are rules.
// Run: ./moq test mr-mantle --spec SmithyForumScope
const lib = ec.resource.script("component://mr-mantle/test/smithy/SmithySpecLib.js")
const SITE = "SFS_SITE"
const ids = {}
const op = (username, operation, input) => lib.op(username, SITE, operation, input)
const kind = out => out.kind || null
const revisionOf = (entity, key) => Number(lib.row("mantle.smithy." + entity, key).revision || 1)
/* A topic by an account whose last post is long ago; gives its root. */
function topic(username, contactListId, title, body) {
    lib.settled(SITE, username)
    const out = op(username, "publishPost", {contactListId, title, body, operationId: "sfs-" + ec.user.randomString(12)})
    if (out.kind) throw new Error("No topic: " + out.message)
    return out.rootCommEventId
}
const titles = out => (out.topicList || []).map(row => row.title).sort()
/* Every scoped read of the forum as a user: the kind of each refusal, or what it found. */
const scoped = (username, scopeContactListId, rootCommEventId) => ({
    topics: kind(op(username, "findTopics", {scopeContactListId})),
    categories: kind(op(username, "findCategories", {scopeContactListId})),
    search: kind(op(username, "searchForum", {query: "SFSWORD", scopeContactListId})),
    tags: kind(op(username, "findTags", {scopeContactListId})),
    feed: kind(op(null, "getFeed", {format: "rss", scopeContactListId})),
    topic: kind(op(username, "getTopic", {rootCommEventId, scopeContactListId}))
})

spec({
    requires: ["git"],
    setupSpec() {
        login(lib.OPERATOR)
        lib.site(SITE)
        lib.make("mantle.public.PublicSiteHost", {siteId: SITE, hostname: "sfs.example.test", canonical: "Y"})
        Object.assign(ids, lib.tracker(SITE, "SFS", "sfsgroup"))
        lib.account(SITE, "SFS_MOD", {member: true, siteRole: "moderator"})
        // a private group whose Owner is the tracker's, with one Guest
        ids.privateGroup = lib.createGroup(lib.OPERATOR, {siteId: SITE, pathSegment: "sfsprivate", visibility: "private"}).groupId
        lib.role(SITE, {groupId: ids.privateGroup}, "SFS_OWNER", "SmrOwner")
        lib.role(SITE, {groupId: ids.privateGroup}, "SFS_REPORTER", "SmrGuest")
        // another public group with a tracker of its own
        ids.otherGroup = lib.createGroup(lib.OPERATOR, {siteId: SITE, pathSegment: "sfsother", visibility: "public"}).groupId
        ids.otherRepository = lib.createRepository(lib.OPERATOR, {
            siteId: SITE,
            groupId: ids.otherGroup,
            slug: "code",
            visibility: "public"
        }).repositoryId
        lib.issuesOn(SITE, ids.otherRepository)
        lib.role(SITE, {groupId: ids.otherGroup}, "SFS_OWNER", "SmrOwner")
        // a category of the site that is no group's
        ids.outside = lib.make("mantle.marketing.contact.ContactList", {
            contactListTypeEnumId: "MAILBOX",
            contactListName: "General",
            isPublic: "N",
            postingEnumId: "ClpAnyUser"
        }).contactListId
        lib.make("mantle.forum.ForumCategory", {
            contactListId: ids.outside,
            siteId: SITE,
            slug: ids.outside,
            sequenceNum: 0,
            statusId: "FcsPublished",
            visibilityEnumId: "FcvPublic",
            modeEnumId: "FcmDiscussion",
            policyRevision: 1
        })
    }
})

feature("an Owner turns a group's forum on and a repository's under it; a scoped read gives the subtree only", {
    when() {
        const before = op(null, "getGroup", {groupId: ids.groupId}).forum
        const revision = revisionOf("SmithyGroup", {smithyGroupId: ids.groupId})
        const notOwner = op("SFS_MAINT", "setScopeForum", {groupId: ids.groupId, enabled: true, expectedRevision: revision})
        // a repository's forum is inside its group's
        const early = op("SFS_OWNER", "setScopeForum", {
            repositoryId: ids.repositoryId,
            enabled: true,
            expectedRevision: revisionOf("SmithyRepository", {repositoryId: ids.repositoryId})
        })
        const group = op("SFS_OWNER", "setScopeForum", {groupId: ids.groupId, enabled: true, expectedRevision: revision})
        const repository = op("SFS_OWNER", "setScopeForum", {
            repositoryId: ids.repositoryId,
            enabled: true,
            expectedRevision: revisionOf("SmithyRepository", {repositoryId: ids.repositoryId})
        })
        Object.assign(ids, {groupCategory: group.contactListId, repositoryCategory: repository.contactListId})
        ids.groupTopic = topic("SFS_AUTHOR", ids.groupCategory, "SFS in the group", "SFSWORD of the group")
        ids.repositoryTopic = topic("SFS_AUTHOR", ids.repositoryCategory, "SFS in the repository", "SFSWORD of the repository")
        ids.outsideTopic = topic("SFS_AUTHOR", ids.outside, "SFS outside", "SFSWORD of the site")
        const feed = op(null, "getFeed", {format: "rss", scopeContactListId: ids.groupCategory}).body
        return {
            before,
            notOwner,
            early,
            group,
            category: lib.row("mantle.forum.ForumCategory", {contactListId: ids.groupCategory}),
            child: lib.row("mantle.forum.ForumCategory", {contactListId: ids.repositoryCategory}),
            views: [
                op(null, "getGroup", {groupId: ids.groupId}).forum,
                op(null, "getRepository", {repositoryId: ids.repositoryId}).forum
            ],
            all: titles(op(null, "findTopics", {})),
            inGroup: titles(op(null, "findTopics", {scopeContactListId: ids.groupCategory})),
            inRepository: titles(op(null, "findTopics", {scopeContactListId: ids.repositoryCategory})),
            categoryOutside: kind(op(null, "findTopics", {scopeContactListId: ids.groupCategory, contactListId: ids.outside})),
            categories: (op(null, "findCategories", {scopeContactListId: ids.groupCategory}).categoryList || [])
                .map(row => row.contactListId)
                .sort(),
            search: titles(op(null, "searchForum", {query: "SFSWORD", scopeContactListId: ids.repositoryCategory})),
            // the search ignores case
            searchLower: titles(op(null, "searchForum", {query: "sfsword", scopeContactListId: ids.repositoryCategory})),
            feed: ["SFS in the group", "SFS in the repository", "SFS outside"].map(title => feed.includes(title)),
            feedLink: feed.includes("https://sfs.example.test/code/sfsgroup/-/forum/t/" + ids.groupTopic),
            topicInside: kind(op(null, "getTopic", {rootCommEventId: ids.groupTopic, scopeContactListId: ids.groupCategory})),
            topicOutside: kind(op(null, "getTopic", {rootCommEventId: ids.outsideTopic, scopeContactListId: ids.groupCategory})),
            topicAbove: kind(op(null, "getTopic", {rootCommEventId: ids.groupTopic, scopeContactListId: ids.repositoryCategory})),
            // the address a bound category's pages (its list archive, its held mail) are at: its group's forum
            scopedUrl: (() => {
                const was = ec.artifactExecution.disableAuthz()
                try {
                    return ec.resource
                        .script("component://mr-mantle/service/mantle/forum/ForumCore.js")
                        .forumUrl(SITE, ids.repositoryCategory)
                } finally {
                    if (!was) ec.artifactExecution.enableAuthz()
                }
            })()
        }
    },
    then({
        before,
        notOwner,
        early,
        group,
        category,
        child,
        views,
        all,
        inGroup,
        inRepository,
        categoryOutside,
        categories,
        search,
        searchLower,
        feed,
        feedLink,
        topicInside,
        topicOutside,
        topicAbove,
        scopedUrl
    }) {
        // made with the group, and not a forum until its Owner says
        before.enabled == false
        before.contactListId == null
        notOwner.reason == "accessDenied"
        early.reason == "policyRefused"
        group.enabled == true
        category.statusId == "FcsPublished"
        category.visibilityEnumId == "FcvPublic"
        child.parentContactListId == ids.groupCategory
        views.map(view => view.enabled) == [true, true]
        views.map(view => view.contactListId) == [ids.groupCategory, ids.repositoryCategory]
        all == ["SFS in the group", "SFS in the repository", "SFS outside"]
        inGroup == ["SFS in the group", "SFS in the repository"]
        inRepository == ["SFS in the repository"]
        categoryOutside == "NotFound"
        categories == [ids.groupCategory, ids.repositoryCategory].sort()
        search == ["SFS in the repository"]
        searchLower == ["SFS in the repository"]
        feed == [true, true, false]
        feedLink == true
        topicInside == null
        topicOutside == "NotFound"
        topicAbove == "NotFound"
        scopedUrl == "https://sfs.example.test/code/sfsgroup/code/-/forum"
    }
})

feature(
    "a private group's category is Not Found to a stranger through every scoped read; a Guest reads and posts; a narrowed group narrows its category",
    {
        when() {
            const on = op("SFS_OWNER", "setScopeForum", {
                groupId: ids.privateGroup,
                enabled: true,
                expectedRevision: revisionOf("SmithyGroup", {smithyGroupId: ids.privateGroup})
            })
            const root = topic("SFS_REPORTER", on.contactListId, "SFS private words", "SFSWORD kept private")
            // the other group's forum is on while it is public, then the group is members only
            const other = op("SFS_OWNER", "setScopeForum", {
                groupId: ids.otherGroup,
                enabled: true,
                expectedRevision: revisionOf("SmithyGroup", {smithyGroupId: ids.otherGroup})
            })
            const open = kind(op(null, "findTopics", {scopeContactListId: other.contactListId}))
            op("SFS_OWNER", "updateGroup", {groupId: ids.otherGroup, visibility: "members", expectedRevision: other.revision})
            return {
                category: lib.row("mantle.forum.ForumCategory", {contactListId: on.contactListId}).visibilityEnumId,
                stranger: scoped("SFS_STRANGER", on.contactListId, root),
                moderator: scoped("SFS_MOD", on.contactListId, root),
                guest: scoped("SFS_REPORTER", on.contactListId, root),
                guestTopics: titles(op("SFS_REPORTER", "findTopics", {scopeContactListId: on.contactListId})),
                // and in no read without a scope
                unscoped: {
                    topics: titles(op("SFS_STRANGER", "findTopics", {})).includes("SFS private words"),
                    categories: (op("SFS_STRANGER", "findCategories", {}).categoryList || []).some(
                        row => row.contactListId === on.contactListId
                    ),
                    search: titles(op("SFS_STRANGER", "searchForum", {query: "kept private"})).length,
                    topic: kind(op("SFS_STRANGER", "getTopic", {rootCommEventId: root})),
                    reply: kind(
                        op("SFS_STRANGER", "publishPost", {
                            rootCommEventId: root,
                            body: "Let me in",
                            operationId: "sfs-stranger-reply"
                        })
                    )
                },
                open,
                narrowed: lib.row("mantle.forum.ForumCategory", {contactListId: other.contactListId}).visibilityEnumId,
                closed: kind(op(null, "findTopics", {scopeContactListId: other.contactListId})),
                member: kind(op("SFS_STRANGER", "findTopics", {scopeContactListId: other.contactListId}))
            }
        },
        then({category, stranger, moderator, guest, guestTopics, unscoped, open, narrowed, closed, member}) {
            category == "FcvCategory"
            const hidden = {
                topics: "NotFound",
                categories: "NotFound",
                search: "NotFound",
                tags: "NotFound",
                feed: "NotFound",
                topic: "NotFound"
            }
            stranger == hidden
            // a site moderator who may not view the group reads nothing of its forum
            moderator == hidden
            // the feed is the public's, and a private scope has none
            guest == {topics: null, categories: null, search: null, tags: null, feed: "NotFound", topic: null}
            guestTopics == ["SFS private words"]
            unscoped == {topics: false, categories: false, search: 0, topic: "NotFound", reply: "NotFound"}
            open == null
            narrowed == "FcvMembers"
            closed == "NotFound"
            // a member of the site reads a members only group's forum
            member == null
        }
    }
)

feature("a topic of the scope becomes an issue of a repository of it, by a Reporter, and stays linked to it", {
    when() {
        const rootPost = ids.groupTopic
        const input = {
            repositoryId: ids.repositoryId,
            rootCommEventId: ids.groupTopic,
            postIds: [rootPost],
            title: "SFS from the forum"
        }
        const stranger = op("SFS_STRANGER", "convertTopicToIssue", {...input, operationId: "sfs-convert-1"})
        lib.settled(SITE, "SFS_REPORTER")
        const made = op("SFS_REPORTER", "convertTopicToIssue", {...input, operationId: "sfs-convert-2"})
        const issue = op("SFS_REPORTER", "getIssue", {repositoryId: ids.repositoryId, issueNumber: made.issueNumber}).issue
        const text = (op("SFS_REPORTER", "getPosts", {rootCommEventId: issue.topic.rootCommEventId}).postList || [])
            .map(post => post.body)
            .join(" ")
        const record = lib.row("mantle.smithy.SmithyIssue", {
            repositoryId: ids.repositoryId,
            issueNumber: made.issueNumber
        }).rootCommEventId
        return {
            stranger,
            made,
            issue,
            text,
            // the conversation of a record, and a topic of another forum, do not become issues here
            ofRecord: op("SFS_REPORTER", "convertTopicToIssue", {
                ...input,
                rootCommEventId: record,
                postIds: [record],
                operationId: "sfs-convert-3"
            }),
            outside: op("SFS_REPORTER", "convertTopicToIssue", {
                ...input,
                rootCommEventId: ids.outsideTopic,
                postIds: [ids.outsideTopic],
                operationId: "sfs-convert-4"
            }),
            links: op("SFS_STRANGER", "getTopicLinks", {rootCommEventId: ids.groupTopic}).linkList,
            topic: op(null, "getTopic", {rootCommEventId: ids.groupTopic}).topic,
            // a category read by the site's members only: its topic is no public issue, and is a confidential one
            narrower: (() => {
                lib.set("mantle.forum.ForumCategory", {contactListId: ids.groupCategory}, {visibilityEnumId: "FcvMembers"})
                lib.settled(SITE, "SFS_REPORTER")
                const open = op("SFS_REPORTER", "convertTopicToIssue", {...input, operationId: "sfs-convert-5"})
                lib.settled(SITE, "SFS_REPORTER")
                const confidential = op("SFS_REPORTER", "convertTopicToIssue", {
                    ...input,
                    confidential: true,
                    operationId: "sfs-convert-6"
                })
                lib.set("mantle.forum.ForumCategory", {contactListId: ids.groupCategory}, {visibilityEnumId: "FcvPublic"})
                return [open.reason, confidential.issueNumber > made.issueNumber]
            })()
        }
    },
    then({stranger, made, issue, text, ofRecord, outside, links, topic, narrower}) {
        narrower == ["policyRefused", true]
        stranger.reason == "accessDenied"
        made.issueNumber >= 1
        issue.title == "SFS from the forum"
        issue.discussion.rootCommEventId == ids.groupTopic
        text.includes("SFSWORD of the group") == true
        text.includes("@sfsauthor") == true
        ofRecord.kind == "Unprocessable"
        outside.kind == "Unprocessable"
        links.map(link => link.sourceType + " " + link.path) == ["issue /code/sfsgroup/code/-/issues/" + made.issueNumber]
        // the topic stays
        topic.rootCommEventId == ids.groupTopic
    }
})

feature("an Owner removes and restores others' posts in the scope, not what staff removed nor by moving it, and nobody decides on a post of their own", {
    when() {
        const theirs = topic("SFS_AUTHOR", ids.groupCategory, "SFS to moderate", "To moderate")
        const own = topic("SFS_OWNER", ids.groupCategory, "SFS of the Owner", "Of the Owner")
        const act = (username, action, root = theirs) => {
            const out = op(username, "applyTopicAction", {rootCommEventId: root, action, reason: "Spec",
                expectedRevision: Number(lib.row("mantle.forum.ForumTopic", {rootCommEventId: root}).revision)})
            return [kind(out), lib.row("mantle.forum.ForumPostState", {communicationEventId: root}).removedByCode]
        }
        const {reviewId} = op("SFS_REPORTER", "flagPost", {postId: own, reason: "Spam", operationId: "sfs-flag-own"})
        const decide = username => kind(op(username, "decideReview", {reviewId, decision: "dismissed", reason: "It is fine",
            expectedRevision: Number(lib.row("mantle.forum.ForumReviewItem", {forumReviewItemId: reviewId}).revision)}))
        lib.settled(SITE, "SFS_AUTHOR")
        const reply = op("SFS_AUTHOR", "publishPost", {rootCommEventId: theirs, body: "And more", operationId: "sfs-moderate-reply"}).postId
        const restructure = (username, input) => {
            const out = op(username, "applyTopicAction", {rootCommEventId: theirs, reason: "Spec",
                expectedRevision: Number(lib.row("mantle.forum.ForumTopic", {rootCommEventId: theirs}).revision), ...input})
            return [kind(out), (out.message || "").includes("site's staff removed")]
        }
        const split = username => restructure(username, {action: "split", postIds: [reply], title: "SFS split"})
        const merge = username => restructure(username, {action: "merge", targetRootCommEventId: own})
        const queued = (op("SFS_OWNER", "findReviews", {contactListId: ids.groupCategory}).reviewList || [])
            .find(row => row.reviewId === reviewId)
        return {
            queued,
            byOwner: [act("SFS_OWNER", "delete"), act("SFS_OWNER", "restore")],
            byStaff: [act("SFS_MOD", "delete"), act("SFS_OWNER", "restore")],
            moved: [split("SFS_OWNER"), merge("SFS_OWNER"), split("SFS_MOD")],
            restored: act("SFS_MOD", "restore"),
            ownDecision: decide("SFS_OWNER"),
            staffDecision: decide("SFS_MOD")
        }
    },
    then({queued, byOwner, byStaff, moved, restored, ownDecision, staffDecision}) {
        queued.ownPost == true && queued.ownPostReason.includes("another moderator")
        byOwner == [[null, "scope"], [null, null]]
        byStaff == [[null, "staff"], ["Conflict", "staff"]]
        moved == [["Conflict", true], ["Conflict", true], [null, false]]
        restored == [null, null]
        ownDecision == "Conflict"
        staffDecision == null
    }
})

feature("an Owner grants the appeal of what an Owner refused in the scope, a topic's post or an issue's comment, never of what staff refused", {
    when() {
        const theirs = topic("SFS_AUTHOR", ids.groupCategory, "SFS to appeal", "To appeal")
        lib.settled(SITE, "SFS_AUTHOR")
        const {rootCommEventId: issue, issueNumber} = lib.file("SFS_AUTHOR", SITE, ids.repositoryId, "SFS issue to appeal")
        const read = () => op("SFS_OWNER", "getIssue", {repositoryId: ids.repositoryId, issueNumber}).issue
        const counts = []
        const decide = (username, reviewId, decision) => {
            const out = op(username, "decideReview", {reviewId, decision, reason: "Spec",
                expectedRevision: Number(lib.row("mantle.forum.ForumReviewItem", {forumReviewItemId: reviewId}).revision)})
            return out.kind ? out.message : out.state
        }
        /* A reply refused by one and appealed by its author: who removed it, what the Owner's and the staff's approval answer
           and the post's state after them. */
        const appeal = (root, by) => {
            lib.settled(SITE, "SFS_AUTHOR")
            const {postId} = op("SFS_AUTHOR", "publishPost", {rootCommEventId: root, body: "A reply", operationId: "sfs-" + ec.user.randomString(12)})
            const {reviewId} = op("SFS_REPORTER", "flagPost", {postId, reason: "Rude", operationId: "sfs-" + ec.user.randomString(12)})
            counts.push(read().commentCount)
            decide(by, reviewId, "rejected")
            counts.push(read().commentCount)
            const post = () => lib.row("mantle.forum.ForumPostState", {communicationEventId: postId})
            const removedBy = post().removedByCode
            const appealed = op("SFS_AUTHOR", "appealReview", {reviewId, reason: "Look again", operationId: "sfs-" + ec.user.randomString(12)})
            const owner = decide("SFS_OWNER", appealed.reviewId, "approved")
            const afterOwner = post().statusId
            const staff = owner === "approved" ? null : decide("SFS_MOD", appealed.reviewId, "approved")
            counts.push(read().commentCount)
            return [removedBy, owner.includes("site's staff removed") ? "refused" : owner, afterOwner, staff, post().statusId]
        }
        const topicByOwner = appeal(theirs, "SFS_OWNER"),
            topicByStaff = appeal(theirs, "SFS_MOD")
        // the lines of its state are no comments of the issue
        for (const state of ["closed", "open"])
            op("SFS_OWNER", "setIssueState", {repositoryId: ids.repositoryId, issueNumber, state, expectedRevision: read().revision})
        const lines = ec.entity.find("mantle.forum.ForumPostState")
            .condition({rootCommEventId: issue, postKindCode: "event"}).disableAuthz().count()
        counts.length = 0
        const issueByOwner = appeal(issue, "SFS_OWNER"),
            issueByStaff = appeal(issue, "SFS_MOD")
        // a comment its author deleted after the appeal: an issue has no Restore to send the staff to
        lib.settled(SITE, "SFS_AUTHOR")
        const {postId} = op("SFS_AUTHOR", "publishPost", {rootCommEventId: issue, body: "Taken back", operationId: "sfs-" + ec.user.randomString(12)})
        const {reviewId} = op("SFS_REPORTER", "flagPost", {postId, reason: "Rude", operationId: "sfs-" + ec.user.randomString(12)})
        decide("SFS_OWNER", reviewId, "rejected")
        const appealed = op("SFS_AUTHOR", "appealReview", {reviewId, reason: "Look again", operationId: "sfs-" + ec.user.randomString(12)})
        op("SFS_AUTHOR", "deletePost", {postId,
            expectedRevision: Number(lib.row("mantle.forum.ForumPostState", {communicationEventId: postId}).revision)})
        const deleted = decide("SFS_OWNER", appealed.reviewId, "approved")
        return {topicByOwner, topicByStaff, issueByOwner, issueByStaff, lines, counts, deleted}
    },
    then({topicByOwner, topicByStaff, issueByOwner, issueByStaff, lines, counts, deleted}) {
        // with, without and with the comment again, then the same of a second one
        lines == 2
        counts == [1, 0, 1, 2, 1, 2]
        deleted == "This post was deleted since: dismiss the appeal"
        topicByOwner == ["scope", "approved", "FpsApproved", null, "FpsApproved"]
        topicByStaff == ["staff", "refused", "FpsRejected", "approved", "FpsApproved"]
        issueByOwner == ["scope", "approved", "FpsApproved", null, "FpsApproved"]
        issueByStaff == ["staff", "refused", "FpsRejected", "approved", "FpsApproved"]
    }
})

feature("a silence its Owner sets in a group's category refuses an issue in that group and not elsewhere", {
    when() {
        const silence = (username, operationId) =>
            op(username, "setSanction", {
                contactListId: ids.groupCategory,
                targetPartyId: "SFS_AUTHOR",
                kind: "silence",
                reason: "Off topic again and again",
                operationId
            })
        const maintainer = silence("SFS_MAINT", "sfs-silence-1")
        const owner = silence("SFS_OWNER", "sfs-silence-2")
        lib.settled(SITE, "SFS_AUTHOR")
        // the repository's conversations are in its own category, which is under the group's
        const here = lib.file("SFS_AUTHOR", SITE, ids.repositoryId, "SFS silenced here")
        const elsewhere = lib.file("SFS_AUTHOR", SITE, ids.otherRepository, "SFS heard elsewhere")
        return {
            maintainer,
            owner,
            here,
            elsewhere,
            topic: kind(
                op("SFS_AUTHOR", "publishPost", {
                    contactListId: ids.repositoryCategory,
                    title: "SFS more",
                    body: "More",
                    operationId: "sfs-silenced-topic"
                })
            ),
            log: (op("SFS_OWNER", "findActions", {scopeContactListId: ids.groupCategory}).actionList || [])
                .map(action => action.action)
                .includes("silence"),
            // the Owner reads what the member did in the scope, not the member's activity across the site; the site's
            // moderator reads that too
            ownerMember: (() => {
                const out = op("SFS_OWNER", "getMember", {contactListId: ids.groupCategory, targetPartyId: "SFS_AUTHOR"})
                return [out.memberState, out.membership, out.sanctionList.length, out.scopeActivity.postCount >= 2]
            })(),
            staffMember: !!op("SFS_MOD", "getMember", {contactListId: ids.groupCategory, targetPartyId: "SFS_AUTHOR"}).memberState
                ?.trustLevel
        }
    },
    then({maintainer, owner, here, elsewhere, topic, log, ownerMember, staffMember}) {
        ownerMember == [null, null, 1, true]
        staffMember == true
        maintainer.kind == "Unauthorized"
        !!owner.sanctionId == true
        here.kind == "Unauthorized"
        here.reason == "accessDenied"
        elsewhere.issueNumber >= 1
        topic == "Unauthorized"
        log == true
    }
})

feature("a widened group widens its category; the site's owners link a category to a scope, never opening it, and what was in the scope's own moves to it", {
    when() {
        const groupRevision = groupId => revisionOf("SmithyGroup", {smithyGroupId: groupId})
        // the other group was narrowed to members: widened again, its forum is the public's again
        op("SFS_OWNER", "updateGroup", {groupId: ids.otherGroup, visibility: "public", expectedRevision: groupRevision(ids.otherGroup)})
        const widened = lib.row("mantle.forum.ForumCategory", {
            contactListId: lib.row("mantle.smithy.SmithyGroup", {smithyGroupId: ids.otherGroup}).contactListId
        }).visibilityEnumId
        // a category nobody reads yet (not published): linking it to a public group's forum would publish it
        const unpublished = lib.make("mantle.marketing.contact.ContactList", {
            contactListTypeEnumId: "MAILBOX",
            contactListName: "Staff room",
            isPublic: "N",
            postingEnumId: "ClpAnyUser"
        }).contactListId
        lib.make("mantle.forum.ForumCategory", {
            contactListId: unpublished,
            siteId: SITE,
            slug: unpublished,
            sequenceNum: 0,
            statusId: "FcsDisabled",
            visibilityEnumId: "FcvMembers",
            modeEnumId: "FcmDiscussion",
            policyRevision: 1
        })
        const opened = op(lib.OPERATOR, "setScopeForum", {
            groupId: ids.otherGroup,
            contactListId: unpublished,
            expectedRevision: groupRevision(ids.otherGroup)
        })
        // the public category of the site linked to the private group: narrower, so it may be, by the site's owners only
        const own = lib.row("mantle.smithy.SmithyGroup", {smithyGroupId: ids.privateGroup}).contactListId
        const byOwner = op("SFS_OWNER", "setScopeForum", {
            groupId: ids.privateGroup,
            contactListId: ids.outside,
            expectedRevision: groupRevision(ids.privateGroup)
        })
        const linked = op(lib.OPERATOR, "setScopeForum", {
            groupId: ids.privateGroup,
            contactListId: ids.outside,
            expectedRevision: groupRevision(ids.privateGroup)
        })
        return {
            widened,
            opened: opened.reason,
            byOwner: byOwner.reason,
            linked: linked.contactListId,
            // the private group's topic is in the linked category now, its posts with it, and the old category is out
            topics: Array.from(
                ec.entity
                    .find("mantle.forum.ForumPostSearch")
                    .condition({siteId: SITE, contactListId: ids.outside})
                    .disableAuthz()
                    .list()
            )
                .map(post => post.subject)
                .includes("SFS private words"),
            left: Array.from(
                ec.entity.find("mantle.forum.ForumTopic").condition({siteId: SITE, contactListId: own}).disableAuthz().list()
            ).length,
            old: lib.row("mantle.forum.ForumCategory", {contactListId: own}).statusId,
            stranger: kind(op("SFS_STRANGER", "getTopic", {rootCommEventId: ids.outsideTopic}))
        }
    },
    then({widened, opened, byOwner, linked, topics, left, old, stranger}) {
        widened == "FcvPublic"
        opened == "policyRefused"
        byOwner == "accessDenied"
        linked == ids.outside
        topics == true
        left == 0
        old == "FcsDisabled"
        // what the private group's forum holds is the group's: Not Found to a stranger
        stranger == "NotFound"
    }
})
