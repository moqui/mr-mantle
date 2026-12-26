// An author's appeal of a refused post (ForumModeration.js appealReview, decideReview and grantAppeal): approving it shows
// the post again by the rules of a topic's Restore, and is refused with their reason where they refuse; rejecting or
// dismissing it changes nothing of the post. A post that was held and refused, so never shown, is then shown as one
// approved from the queue (counted, a contribution of its author, its followers told); one readers had seen comes back
// counted, with nobody told twice. The decision appealed stays on record. Spec-local site, category and accounts, through
// the PASS authority as a page's call arrives. An Owner's appeals (a scope) are in SmithyForumScope.
// Regression suite: these are rules. Run: ./moq test mr-mantle --spec ForumAppeals
const lib = ec.resource.script("component://mr-mantle/test/smithy/SmithySpecLib.js")
const SITE = "FAP_SITE"
const ids = {}
const operationId = () => "fap-" + ec.user.randomString(16)
const op = (username, operation, input = {}) => lib.op(username, SITE, operation, input)
const review = reviewId => lib.row("mantle.forum.ForumReviewItem", {forumReviewItemId: reviewId})
const state = postId => lib.row("mantle.forum.ForumPostState", {communicationEventId: postId})
const topicOf = postId => lib.row("mantle.forum.ForumTopic", {rootCommEventId: state(postId).rootCommEventId})
const told = postId =>
    ec.entity.find("mantle.forum.ForumOutbox").condition({communicationEventId: postId, eventTypeCode: "post"}).disableAuthz().count()
const contributions = partyId =>
    Number(lib.row("mantle.forum.ForumMemberState", {siteId: SITE, partyId}).approvedContributions)
/* What a decision may change of a post: its state, what its topic counts, whom it was told to and its author's count. */
const seen = (postId, partyId) => [
    state(postId).statusId,
    Number(topicOf(postId).visiblePostCount),
    told(postId),
    contributions(partyId)
]
const must = out => {
    if (out.kind) throw new Error(out.message)
    return out
}
function post(username, input) {
    lib.settled(SITE, username)
    return must(op(username, "publishPost", {operationId: operationId(), ...input})).postId
}
const reply = (username, body) => post(username, {rootCommEventId: ids.topic, body})
const decide = (username, reviewId, decision, reason = "Spec") =>
    op(username, "decideReview", {reviewId, decision, reason, expectedRevision: Number(review(reviewId).revision)})
const openReview = postId =>
    Array.from(ec.entity.find("mantle.forum.ForumReviewItem").condition({siteId: SITE, targetRecordId: postId}).disableAuthz().list())
        .find(row => ["FriPending", "FriClaimed"].includes(row.statusId)).forumReviewItemId
/* A post refused and appealed by its author: held says that no reader saw it. Gives the post, the decision and the appeal. */
function refused(username, {held = false, by = "FAP_MOD", edited = null} = {}) {
    const postId = reply(username, held ? "<p>faphold, please read</p>" : "<p>Seen by readers</p>")
    if (!held) must(op("FAP_CAL", "flagPost", {postId, reason: "Rude", operationId: operationId()}))
    const decisionId = openReview(postId)
    must(decide(by, decisionId, "rejected", "Not here"))
    if (edited) must(op(username, "updatePost", {postId, body: edited, expectedRevision: Number(state(postId).revision)}))
    const appealId = must(op(username, "appealReview", {reviewId: decisionId, reason: "Read it again", operationId: operationId()})).reviewId
    return {postId, decisionId, appealId}
}
const outcome = (username, postId) => {
    const row = op(username, "findMyReviews").reviewList.find(item => item.postId === postId)
    return row ? [row.appealState, row.restored, row.decisionReason] : null
}

spec({
    setupSpec() {
        login(lib.OPERATOR)
        lib.site(SITE)
        lib.account(SITE, "FAP_OWNER", {member: true, siteRole: "owner", handle: "fapowner"})
        lib.account(SITE, "FAP_MOD", {member: true, siteRole: "moderator", handle: "fapmod"})
        for (const name of ["ANN", "CAL"]) lib.account(SITE, "FAP_" + name, {member: true, handle: "fap" + name.toLowerCase()})
        for (const name of ["OWNER", "MOD", "ANN", "CAL"]) lib.settled(SITE, "FAP_" + name)
        ids.category = lib.make("mantle.marketing.contact.ContactList", {
            contactListTypeEnumId: "MAILBOX",
            contactListName: "FAP general",
            isPublic: "N",
            postingEnumId: "ClpAnyUser"
        }).contactListId
        lib.make("mantle.forum.ForumCategory", {
            contactListId: ids.category,
            siteId: SITE,
            slug: "general",
            sequenceNum: 0,
            statusId: "FcsPublished",
            visibilityEnumId: "FcvPublic",
            modeEnumId: "FcmDiscussion",
            policyRevision: 1
        })
        must(op("FAP_OWNER", "storeRule", {ruleType: "word", pattern: "faphold", action: "approve", operationId: operationId()}))
        ids.topic = post("FAP_CAL", {contactListId: ids.category, title: "FAP topic", body: "<p>The first post</p>"})
    }
})

feature("an appeal granted shows a post that was never shown, as one approved from the queue, and the decision stays on record", {
    when() {
        const {postId, decisionId, appealId} = refused("FAP_ANN", {held: true})
        const before = seen(postId, "FAP_ANN")
        const waiting = outcome("FAP_ANN", postId)
        const granted = decide("FAP_MOD", appealId, "approved", "It is fine after all")
        return {
            before,
            waiting,
            granted,
            after: seen(postId, "FAP_ANN"),
            removedByCode: state(postId).removedByCode,
            decisions: [review(decisionId).statusId, review(appealId).statusId, review(appealId).linkedReviewId === decisionId],
            told: outcome("FAP_ANN", postId)
        }
    },
    then({before, waiting, granted, after, removedByCode, decisions, told}) {
        before[0] == "FpsRejected" && before[2] == 0
        waiting == ["pending", false, "Not here"]
        granted.state == "approved"
        after == ["FpsApproved", before[1] + 1, 1, before[3] + 1]
        removedByCode == null
        decisions == ["FriRejected", "FriApproved", true]
        told == ["approved", true, "It is fine after all"]
    }
})

feature("a post readers had seen comes back counted with nobody told twice, in the text its author changed it to", {
    when() {
        // refused, then edited before the appeal: the appeal is of the text as it is now
        const {postId, appealId} = refused("FAP_ANN", {edited: "<p>Said better</p>"})
        const before = seen(postId, "FAP_ANN")
        const asked = Number(review(appealId).targetRevision)
        // a change after the appeal asks for a new look at it: the decision on what was read before is refused
        const read = Number(review(appealId).revision)
        must(op("FAP_ANN", "updatePost", {postId, body: "<p>Said better still</p>", expectedRevision: 2}))
        const stale = op("FAP_MOD", "decideReview", {reviewId: appealId, decision: "approved", reason: "Spec", expectedRevision: read})
        const unchanged = seen(postId, "FAP_ANN")
        // in a closed topic too, as Restore does
        must(op("FAP_MOD", "applyTopicAction", {rootCommEventId: ids.topic, action: "close", reason: "Spec",
            expectedRevision: Number(topicOf(postId).revision)}))
        const granted = decide("FAP_MOD", appealId, "approved")
        must(op("FAP_MOD", "applyTopicAction", {rootCommEventId: ids.topic, action: "reopen", reason: "Spec",
            expectedRevision: Number(topicOf(postId).revision)}))
        return {before, asked, stale, unchanged, granted, after: seen(postId, "FAP_ANN"), revision: Number(state(postId).approvedRevision)}
    },
    then({before, asked, stale, unchanged, granted, after, revision}) {
        before[0] == "FpsRejected" && before[2] == 1
        asked == 2
        stale.kind == "Conflict"
        unchanged == before
        granted.state == "approved"
        after == ["FpsApproved", before[1] + 1, 1, before[3]]
        revision == 3
    }
})

feature("a post brought in from an earlier forum was seen, though nobody was told of it: edited while removed, it comes back as one", {
    when() {
        const {postId, appealId} = refused("FAP_ANN", {edited: "<p>Said better</p>"})
        // as an import leaves a post: approved at its first revision, with no event for its followers
        ec.entity.find("mantle.forum.ForumOutbox").condition({communicationEventId: postId}).disableAuthz().deleteAll()
        const before = seen(postId, "FAP_ANN")
        const granted = decide("FAP_MOD", appealId, "approved")
        return {before, granted, after: seen(postId, "FAP_ANN")}
    },
    then({before, granted, after}) {
        before[0] == "FpsRejected" && before[2] == 0
        granted.state == "approved"
        after == ["FpsApproved", before[1] + 1, 0, before[3]]
    }
})

feature("rejecting or dismissing an appeal changes nothing of its post, removed or restored since", {
    when() {
        const rejected = refused("FAP_ANN")
        const dismissed = refused("FAP_ANN")
        const restored = refused("FAP_ANN")
        must(op("FAP_MOD", "applyTopicAction", {rootCommEventId: ids.topic, action: "restore", postId: restored.postId, reason: "Spec",
            expectedRevision: Number(topicOf(restored.postId).revision)}))
        // restored since, and its appeal refused all the same: it stays shown
        const cases = [[rejected, "rejected"], [dismissed, "dismissed"], [restored, "rejected"]]
        const outcomes = cases.map(([item, decision]) => {
            const before = seen(item.postId, "FAP_ANN")
            const out = decide("FAP_MOD", item.appealId, decision)
            return [out.state, before[0], JSON.stringify(before) === JSON.stringify(seen(item.postId, "FAP_ANN"))]
        })
        return {outcomes}
    },
    then({outcomes}) {
        outcomes == [["rejected", "FpsRejected", true], ["dismissed", "FpsRejected", true], ["rejected", "FpsApproved", true]]
    }
})

feature("several decided at once: what Restore refuses is refused with its reason and stays as it was, the others are restored", {
    when() {
        const fine = refused("FAP_ANN", {held: true})
        // a moderator's own post, which the site's owner refused
        const own = refused("FAP_MOD", {by: "FAP_OWNER"})
        // retention took the text before the author appealed
        const emptied = refused("FAP_ANN")
        lib.set("mantle.forum.ForumPostState", {communicationEventId: emptied.postId}, {textRemovedDate: ec.user.nowTimestamp})
        // its author took the post back after the appeal
        const deleted = refused("FAP_ANN")
        must(op("FAP_ANN", "deletePost", {postId: deleted.postId, expectedRevision: Number(state(deleted.postId).revision)}))
        // restored in its topic already: the approval records that the author was right
        const restored = refused("FAP_ANN")
        must(op("FAP_MOD", "applyTopicAction", {rootCommEventId: ids.topic, action: "restore", postId: restored.postId, reason: "Spec",
            expectedRevision: Number(topicOf(restored.postId).revision)}))
        const items = [fine, own, emptied, deleted, restored]
        const count = Number(topicOf(fine.postId).visiblePostCount)
        const {results} = must(op("FAP_MOD", "decideReviews", {
            reviewIds: items.map(item => item.appealId), decision: "approved", reason: "Spec"}))
        return {
            count,
            results,
            states: items.map(item => [state(item.postId).statusId, review(item.appealId).statusId]),
            after: Number(topicOf(fine.postId).visiblePostCount)
        }
    },
    then({count, results, states, after}) {
        results.map(row => row.ok) == [true, false, false, false, true]
        results[1].error.includes("This is your own post")
        results[2].error.includes("Retention removed")
        results[3].error.includes("deleted since")
        states == [
            ["FpsApproved", "FriApproved"],
            ["FpsRejected", "FriPending"],
            ["FpsRejected", "FriPending"],
            ["FpsDeleted", "FriPending"],
            ["FpsApproved", "FriApproved"]
        ]
        after == count + 1
    }
})

feature("a private message staff refused after a report comes back to its conversation when its author's appeal is granted", {
    when() {
        lib.settled(SITE, "FAP_ANN")
        const postId = must(op("FAP_ANN", "createConversation", {participantHandles: ["fapcal"], title: "Between us",
            body: "<p>Our words</p>", operationId: operationId()})).rootCommEventId
        const decisionId = must(op("FAP_CAL", "flagPost", {postId, reason: "Rude", operationId: operationId()})).reviewId
        must(decide("FAP_MOD", decisionId, "rejected"))
        const appealId = must(op("FAP_ANN", "appealReview", {reviewId: decisionId, reason: "Read it again", operationId: operationId()})).reviewId
        const before = seen(postId, "FAP_ANN")
        const granted = decide("FAP_MOD", appealId, "approved")
        const read = must(op("FAP_CAL", "getPosts", {rootCommEventId: postId})).postList.map(row => row.visibility)
        return {before, granted, after: seen(postId, "FAP_ANN"), read}
    },
    then({before, granted, after, read}) {
        before == ["FpsRejected", 0, 1, before[3]]
        granted.state == "approved"
        after == ["FpsApproved", 1, 1, before[3]]
        read == ["approved"]
    }
})
