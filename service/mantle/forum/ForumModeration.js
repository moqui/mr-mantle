/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md.
 * Forum moderation: flags and review, sanctions, policies and rules, trust, the classifier queue, topic actions
 * and restructuring, timers and operational runs. Forum.js calls this with the shared core and its methods map.
 */
// hemp: mr-mantle:process/ReviewPost
;(core, methods) => {
    const {
        F,
        S,
        E,
        now,
        millis,
        stamp,
        seqId,
        me,
        find,
        one,
        rows,
        create,
        update,
        pick,
        fail,
        missing,
        invalid,
        requireUser,
        active,
        member,
        isOperator,
        site,
        revision,
        bump,
        listMember,
        categoryAccess,
        category,
        topic,
        postVisible,
        isAuthor,
        trustLevel,
        json,
        page,
        receipt,
        protectOwner,
        review,
        audit,
        systemAudit,
        staff,
        allocateInternal,
        plainText,
        clearAnswer,
        softDelete,
        POLICY_NUMBERS,
        POLICY_FLAGS,
        POLICY_CHOICES,
        TRUST_ORDER,
        trustRank,
        policy,
        ruleRegex,
        censor,
        memberStateFor,
        memberBlocks,
        targetOf,
        targetKind,
        targetIdOf,
        mailKind,
    } = core
    /* The site's forum mail on the delivery ledger in these states (decision R11). */
    const forumMail = (siteId, states) =>
        find('mantle.party.MessageDelivery', { siteId })
            .condition('sourceEnumId', 'in', [
                'MdsrcForumNotice',
                'MdsrcForumDigest',
            ])
            .condition('statusId', 'in', states)
    /* What a decision on a held message does: ForumLists.js gives it (Forum.js, once both are made). */
    let heldDecider = null
    /* A review item as the API answers it: the entity's fields with its target, reason and state as words. A party under
       review is an account that asks to join. */
    const reviewView = (r, fields) => ({
        ...pick(r, fields),
        // why the reader does not decide it (ownPostReason), said in place of the forms that would
        ...((reason) => (reason ? { ownPost: true, ownPostReason: reason } : {}))(ownPostReason(r)),
        targetType: r.targetPartyId ? 'account' : targetKind(r),
        targetId: targetIdOf(r),
        reasonFamily: core.wordOf('reviewReason', r.reasonEnumId),
        state: core.wordOf('reviewStatus', r.statusId),
    })
    methods.flagPost = (p) =>
        receipt(p, 'flagPost', () => {
            const st = one(F + 'ForumPostState', {
                communicationEventId: p.postId,
            })
            if (!st) missing()
            const { a } = topic(st.rootCommEventId, p.siteId, false, true)
            if (!a.canFlag)
                fail(
                    'Unauthorized',
                    a.writeRefusal || 'Reporting is not permitted',
                )
            const event = one(E + 'CommunicationEvent', {
                communicationEventId: p.postId,
            })
            if (!postVisible(st, event, a)) missing()
            if (!p.reason) invalid('A reason is required')
            if (isAuthor(event))
                invalid('Edit or delete your own post instead of reporting it')
            one(S + 'PublicSite', { siteId: p.siteId }, true)
            const r = review(
                p.siteId,
                a.category.contactListId,
                'post',
                p.postId,
                st.revision,
                'flag',
            )
            if (
                !one(F + 'ForumReviewReport', {
                    forumReviewItemId: r.forumReviewItemId,
                    reporterPartyId: requireUser(),
                })
            )
                create(F + 'ForumReviewReport', {
                    forumReviewItemId: r.forumReviewItemId,
                    reporterPartyId: me(),
                    reason: p.reason,
                    evidence: event.body,
                    createdDate: now(),
                })
            const lockedState = one(
                F + 'ForumPostState',
                { communicationEventId: p.postId },
                true,
            )
            const hidden = hideIfFlagged(
                p.siteId,
                lockedState,
                event,
                r.forumReviewItemId,
            )
            return {
                reviewId: r.forumReviewItemId,
                state: core.wordOf('reviewStatus', r.statusId),
                hidden,
            }
        })
    /* Where the signed-in internal user moderates, for the Comms moderation mount: sites where they are an active
       owner or moderator, and bound categories where they are a list owner or moderator. A public account has no
       BOSS mount, so it gets none. */
    methods.findModerationScopes = () => {
        const partyId = me()
        const internal = !!partyId && core.internalParty(partyId)
        if (!internal) return { internal: false, scopeList: [] }
        const out = []
        const siteName = (siteId) =>
            one(S + 'PublicSite', { siteId })?.name || siteId
        const siteIds = [
            ...new Set([
                ...core.operatedSites(),
                ...rows(S + 'PublicSiteParty', { partyId }, 200)
                    .filter(
                        (m) =>
                            active(m) &&
                            m.statusId === 'PspActive' &&
                            ['PsroOwner', 'PsroModerator'].includes(m.roleEnumId),
                    )
                    .map((m) => m.siteId),
            ]),
        ]
        const opens = (siteId) => {
            try {
                return !!site(siteId)
            } catch (e) {
                ec.message.clearErrors()
                return false
            }
        }
        for (const siteId of siteIds) {
            try {
                // one they can open, as every page of it asks
                site(siteId)
                staff(siteId, null)
                out.push({
                    siteId,
                    siteName: siteName(siteId),
                    contactListId: null,
                    name: siteName(siteId),
                })
            } catch (e) {
                ec.message.clearErrors()
            }
        }
        for (const lp of rows(
            'mantle.marketing.contact.ContactListParty',
            { partyId },
            500,
        ).filter(
            (lp) =>
                active(lp) &&
                ['ListOwner', 'ListModerator'].includes(lp.roleTypeId),
        )) {
            const c = one(F + 'ForumCategory', {
                contactListId: lp.contactListId,
            })
            if (!c || siteIds.includes(c.siteId)) continue
            if (!opens(c.siteId) || !categoryAccess(c.contactListId, partyId)?.canModerate) continue
            out.push({
                siteId: c.siteId,
                siteName: siteName(c.siteId),
                contactListId: c.contactListId,
                name:
                    one('mantle.marketing.contact.ContactList', {
                        contactListId: c.contactListId,
                    })?.contactListName || c.contactListId,
            })
        }
        return { internal: true, scopeList: out }
    }
    /* The scope of a moderation read: a category and what is below it, as a set of ids, or null. */
    function moderationScope(p) {
        if (p.scopeContactListId == null || p.scopeContactListId === '')
            return null
        if (p.contactListId && p.contactListId !== p.scopeContactListId)
            invalid('Give a category or a scope, not both')
        const c = one(F + 'ForumCategory', {
            contactListId: p.scopeContactListId,
        })
        if (!c || c.siteId !== p.siteId) missing()
        return core.categorySubtree(p.siteId, p.scopeContactListId)
    }
    methods.findReviews = (p) => {
        site(p.siteId)
        // The queue is the scope's staff's. An Owner of a record who is not staff of the scope asked for (a personal
        // repository's, or a repository whose Owner is not its group's) has a queue of their own: the items of the
        // records they moderate, found before the page is cut.
        // A scope (scopeContactListId): the queue of a category and of what is below it, for one who moderates that
        // category, as an Owner does the category of their group or repository.
        const scope = moderationScope(p)
        let own = null
        try {
            staff(p.siteId, scope ? p.scopeContactListId : p.contactListId)
        } catch (e) {
            if (!['Unauthorized', 'NotFound'].includes(e.moquiErrorKind) || !me())
                throw e
            own = core
                .recordScopes(p.siteId)
                .filter((id) => !p.contactListId || id === p.contactListId)
                .filter((id) => !scope || scope.has(id))
            if (!own.length) throw e
        }
        const pg = page(
            p,
            'reviews:' +
                p.siteId +
                ':' +
                (p.contactListId || '') +
                ':' +
                (p.scopeContactListId || ''),
        )
        // A post of a record is its moderators' by recordAccess who may read that post: the Owners alone for a
        // confidential issue and for a staff post, never the category's or the site's staff who may not view it.
        const shownTo = (r) => {
            // a report on a repository or a group, and a held report: by its app's rule
            const scoped = core.reviewScoped(r)
            if (scoped != null) return scoped
            const record = core.reviewRecord(r)
            if (record) return core.reviewReadable(r, record)
            return (
                !own &&
                (!r.contactListId ||
                    categoryAccess(r.contactListId)?.canModerate)
            )
        }
        const fields =
            'reviewId=forumReviewItemId targetRevision revision claimedByPartyId claimExpireDate createdDate linkedReviewId'
        const query = () => {
            let q = find(F + 'ForumReviewItem', {
                siteId: p.siteId,
                ...(p.contactListId ? { contactListId: p.contactListId } : {}),
            }).condition('statusId', 'in', ['FriPending', 'FriClaimed'])
            if (own) q = q.condition('contactListId', 'in', own)
            else if (scope) q = q.condition('contactListId', 'in', [...scope])
            return q.orderBy('createdDate,forumReviewItemId')
        }
        if (own) {
            // each row is decided before it counts toward the page; the cursor is the place to go on from
            const shown = []
            let from = pg.offset,
                nextCursor = null
            scan: for (;;) {
                const batch = Array.from(query().offset(from).limit(100).list())
                for (const [index, r] of batch.entries()) {
                    if (!shownTo(r)) continue
                    if (shown.length === pg.limit) {
                        nextCursor = pg.next(from + index)
                        break scan
                    }
                    shown.push(r)
                }
                if (batch.length < 100) break
                from += 100
            }
            return {
                reviewList: shown.map((r) => reviewView(r, fields)),
                nextCursor,
            }
        }
        const list = Array.from(
            query()
                .offset(pg.offset)
                .limit(pg.limit + 1)
                .list(),
        )
        return {
            reviewList: list
                .slice(0, pg.limit)
                .filter(shownTo)
                .map((r) => reviewView(r, fields)),
            nextCursor:
                list.length > pg.limit ? pg.next(pg.offset + pg.limit) : null,
        }
    }
    methods.getReview = (p) => {
        const r = one(F + 'ForumReviewItem', {
            forumReviewItemId: p.reviewId,
            siteId: p.siteId,
        })
        if (!r) missing()
        core.reviewStaff(p.siteId, r)
        return {
            review: reviewView(
                r,
                'reviewId=forumReviewItemId targetRevision revision claimedByPartyId claimExpireDate createdDate decisionReason linkedReviewId detail',
            ),
            post:
                targetKind(r) === 'post'
                    ? (() => {
                          const st = one(F + 'ForumPostState', {
                                  communicationEventId: r.targetRecordId,
                              }),
                              event = one(E + 'CommunicationEvent', {
                                  communicationEventId: r.targetRecordId,
                              })
                          return st && event
                              ? {
                                    title: event.subject,
                                    body: core.memberHtml(
                                        event.body || '',
                                        p.siteId,
                                    ),
                                    revision: st.revision,
                                }
                              : null
                      })()
                    : null,
            context:
                targetKind(r) === 'post'
                    ? (() => {
                          const st = one(F + 'ForumPostState', {
                              communicationEventId: r.targetRecordId,
                          })
                          const t = st
                              ? one(F + 'ForumTopic', {
                                    rootCommEventId: st.rootCommEventId,
                                })
                              : null
                          return t?.kindCode === 'private'
                              ? privateContext(r, st)
                              : null
                      })()
                    : null,
            // a repository or a group (its path, name and whether it is hidden), as its app gives it
            target: core.TARGET_TYPES.includes(targetKind(r))
                ? core.scopeAnswer('targetInfo', targetKind(r), r.targetRecordId)
                : null,
            // a held message: who sent it and what it waits for; its text is the item's detail
            held: (() => {
                const held = core.heldMail(r)
                return held
                    ? {
                          ...pick(
                              held,
                              'senderAddress senderName subject createdDate expireDate',
                          ),
                          targetType: mailKind(held),
                          state: core.wordOf('heldMailStatus', held.statusId),
                      }
                    : null
            })(),
            notes: rows(
                F + 'ForumReviewNote',
                { forumReviewItemId: r.forumReviewItemId },
                30,
            ).map((v) => pick(v, 'noteId=forumReviewNoteId staffPartyId noteText createdDate')),
            reports: reportsShown(p.siteId, r),
        }
    }
    /* The reports of a review item as its reader may see them. A report on a repository or a group is decided by more
       than the site's staff (a moderator of the scope above, who is no Owner of the target), and they are not told who
       reported it: no reporter, and the reporter's handle and name taken out of the evidence. */
    function reportsShown(siteId, r) {
        const list = rows(F + 'ForumReviewReport', { forumReviewItemId: r.forumReviewItemId })
        const siteStaff = (() => {
            try {
                staff(siteId, null)
                return true
            } catch (e) {
                ec.message.clearErrors()
                return false
            }
        })()
        if (!core.TARGET_TYPES.includes(targetKind(r)) || siteStaff)
            return list.map((v) =>
                pick(v, 'reporterPartyId reason evidence createdDate'),
            )
        return list.map((v) => {
            const profile = one(S + 'PublicSiteProfile', {
                siteId,
                partyId: v.reporterPartyId,
            })
            let evidence = String(v.evidence || '')
            for (const name of [profile?.displayName, profile?.handle])
                if (name && String(name).length >= 2)
                    evidence = evidence
                        .split(new RegExp(core.escapeRegex(String(name)), 'gi'))
                        .join('[reporter]')
            return {
                reporterPartyId: null,
                reason: v.reason,
                evidence,
                createdDate: v.createdDate,
            }
        })
    }
    methods.addReviewNote = (p) =>
        receipt(p, 'addReviewNote', () => {
            const r = one(F + 'ForumReviewItem', {
                siteId: p.siteId,
                forumReviewItemId: p.reviewId,
            })
            if (!r) missing()
            core.reviewStaff(p.siteId, r)
            if (!p.body || p.body.length > 10000)
                invalid('A note of at most 10000 characters is required')
            const noteId = seqId(F + 'ForumReviewNote')
            create(F + 'ForumReviewNote', {
                forumReviewNoteId: noteId,
                forumReviewItemId: r.forumReviewItemId,
                staffPartyId: requireUser(),
                noteText: p.body,
                createdDate: now(),
            })
            audit(
                p.siteId,
                r.contactListId,
                'review',
                r.forumReviewItemId,
                'note',
                'Staff note recorded',
                r.revision,
                r.revision,
            )
            return { noteId }
        })
    /* Whether a post is the caller's own: another moderator decides what is reported or held of it. */
    const ownPost = (postId) =>
        isAuthor(one(E + 'CommunicationEvent', { communicationEventId: postId }))
    /* The review items that ask about what a post says: a report, a word rule's and an appeal. */
    const ABOUT_POST = ['FrrFlag', 'FrrRule', 'FrrAppeal']
    /* Why the caller does not decide a review item on a post of their own, with who does, or null when they may: what is
       reported, held by a rule or appealed is another's to decide, and while such an item waits so is every other of that
       post; a post that only waits (their own mail that the gateway marked) they release themselves. */
    function ownPostReason(r) {
        if (targetKind(r) !== 'post' || !ownPost(r.targetRecordId)) return null
        const held =
            one(F + 'ForumPostState', { communicationEventId: r.targetRecordId })
                ?.statusId === 'FpsPending'
        const asked =
            ABOUT_POST.includes(r.reasonEnumId) ||
            find(F + 'ForumReviewItem', {
                siteId: r.siteId,
                ...targetOf('post', r.targetRecordId),
            })
                .condition('reasonEnumId', 'in', ABOUT_POST)
                .condition('statusId', 'in', ['FriPending', 'FriClaimed'])
                .count() > 0
        if (held && !asked) return null
        if (!core.othersModerate(r))
            return isOperator(r.siteId)
                ? 'This is your own post, and nobody else moderates it here: another operator of the site decides on it'
                : "This is your own post, and nobody else moderates it here: the site's operator decides on it"
        return core.confidentialRecord(r)
            ? 'This is your own post: another Owner decides on it'
            : "This is your own post: another moderator, or the site's staff, decides on it"
    }
    /* A review item to claim or decide, locked after its site's row: the caller's right is asked first, on a read without
       a lock, and again on the row as it is once locked. Nobody decides what is asked of a post of their own. */
    function reviewForDecision(p) {
        requireUser()
        site(p.siteId)
        const read = (lock) => {
            const r = one(
                F + 'ForumReviewItem',
                { forumReviewItemId: p.reviewId, siteId: p.siteId },
                lock,
            )
            if (!r) missing()
            core.reviewStaff(p.siteId, r)
            const own = ownPostReason(r)
            if (own) fail('Conflict', own)
            return r
        }
        read(false)
        one(S + 'PublicSite', { siteId: p.siteId }, true)
        return read(true)
    }
    methods.claimReview = (p) => {
        const r = reviewForDecision(p)
        revision(r, p.expectedRevision)
        if (!['FriPending', 'FriClaimed'].includes(r.statusId))
            fail('Conflict', 'Review has ended')
        if (
            r.claimedByPartyId &&
            r.claimedByPartyId !== me() &&
            millis(r.claimExpireDate) > millis(now())
        )
            fail('Conflict', 'Another moderator holds this review')
        update(r, {
            statusId: 'FriClaimed',
            claimedByPartyId: requireUser(),
            claimExpireDate: millis(now()) + 1800000,
            revision: Number(r.revision) + 1,
        })
        return { revision: Number(r.revision) }
    }
    /* The caller's access as one who removes or restores a post by a decision: that of its category; in the conversation of
       a record (an issue), whether they moderate it only as its Owner and not as staff; staff in a private one. */
    function deciderAccess(t, event) {
        if (t.kindCode === 'category')
            return categoryAccess(event.contactListId)
        const a =
            t.kindCode === 'record' && t.contactListId
                ? categoryAccess(t.contactListId)
                : null
        return {
            canModerate: true,
            scopeOwnerOnly:
                t.kindCode === 'record' &&
                !core.isSiteStaff(t.siteId) &&
                !(a?.canModerate && !a.scopeOwnerOnly),
        }
    }
    /* What Restore asks of a removed post, wherever it is restored from (a topic's Restore, an appeal granted): the caller,
       with their access a, may bring it back. */
    function checkRestore(st, a) {
        if (!['FpsDeleted', 'FpsHidden', 'FpsRejected'].includes(st.statusId))
            fail('Conflict', 'Post is not removed')
        // An Owner of the scope moderates others' posts in it, and does not undo what staff removed.
        if (st.removedByCode === 'staff' && a?.scopeOwnerOnly)
            fail(
                'Conflict',
                "The site's staff removed this post: ask them to restore it",
            )
        if (st.statusId !== 'FpsDeleted' && ownPost(st.communicationEventId))
            fail(
                'Conflict',
                "This is your own post: another moderator, or the site's staff, restores it",
            )
        // Retention replaced its text with a tombstone: there is nothing left to restore.
        if (st.textRemovedDate)
            fail('Conflict', 'Retention removed this post\'s text; it cannot be restored')
    }
    /* A removed post shown again, by the rules of checkRestore; the caller counts it (recount, or firstShown). */
    function restorePost(st, a) {
        checkRestore(st, a)
        update(st, {
            statusId: 'FpsApproved',
            approvedRevision: st.revision,
            deletedDate: null,
            deletedByPartyId: null,
            deleteReason: null,
            removedByCode: null,
        })
    }
    /* What the first showing of a post brings, one that waited in the queue until now: it counts in its topic, which
       moves up, and as a contribution of its author, and those who follow it are told. */
    function firstShown(siteId, st, t, event) {
        update(t, {
            visiblePostCount: Number(t.visiblePostCount) + 1,
            lastActivity: now(),
            revision: Number(t.revision) + 1,
        })
        const m = one(
            F + 'ForumMemberState',
            { siteId, partyId: event.fromPartyId },
            true,
        )
        if (m)
            update(m, {
                approvedContributions: Number(m.approvedContributions) + 1,
            })
        // A record's post has no category of its own and no internal mailbox.
        if (t.kindCode !== 'record')
            allocateInternal(
                st.communicationEventId,
                event.contactListId,
                event.fromPartyId,
            )
        create(F + 'ForumOutbox', {
            forumOutboxId: seqId(F + 'ForumOutbox'),
            siteId,
            communicationEventId: st.communicationEventId,
            eventTypeCode: 'post',
            statusId: 'FobPending',
            createdDate: now(),
        })
    }
    /* Whether readers saw a post before it was removed: it has a revision that was approved, which an edit of the removed post
       keeps, or its followers were told of it (one edited while removed before that was so has only the event). */
    const wasShown = (st) =>
        st.approvedRevision != null ||
        find(F + 'ForumOutbox', {
            communicationEventId: st.communicationEventId,
            eventTypeCode: 'post',
        }).count() > 0
    /* An appeal granted restores the post, by Restore's rules; where they refuse, so is the approval. A post that was held
       and refused, so never shown, is shown as one approved from the queue is; one that readers saw comes back as Restore
       brings it, counted, with nobody told twice. */
    function grantAppeal(siteId, st, t, event) {
        if (!t || !event) missing()
        // restored since, in its topic: the approval only records that the author was right
        if (st.statusId === 'FpsApproved') return
        // its author withdrew it, or staff deleted it for a reason of its own: not the decision that is appealed
        // (only a topic of a category has a Restore for staff)
        if (st.statusId === 'FpsDeleted')
            fail(
                'Conflict',
                t.kindCode === 'category'
                    ? 'This post was deleted since: restore it in its topic first, or dismiss the appeal'
                    : 'This post was deleted since: dismiss the appeal',
            )
        const shown = wasShown(st)
        // a private message that was held and refused reached nobody; only its conversation's participants release one
        if (t.kindCode === 'private' && !shown)
            fail(
                'Conflict',
                'This private message was never delivered, and staff deliver none: its author can send it again',
            )
        restorePost(st, deciderAccess(t, event))
        if (shown) recount(t)
        else firstShown(siteId, st, t, event)
    }
    methods.decideReview = (p) => {
        const r = reviewForDecision(p)
        revision(r, p.expectedRevision)
        if (!['FriPending', 'FriClaimed'].includes(r.statusId))
            fail('Conflict', 'Review has ended')
        if (
            !['approved', 'rejected', 'dismissed'].includes(p.decision) ||
            !p.reason
        )
            invalid('Decision and reason required')
        if (
            r.claimedByPartyId &&
            r.claimedByPartyId !== me() &&
            millis(r.claimExpireDate) > millis(now())
        )
            fail('Conflict', 'Another moderator holds this review')
        if (targetKind(r) === 'post') {
            const st = one(
                F + 'ForumPostState',
                { communicationEventId: r.targetRecordId },
                true,
            )
            if (!st || Number(st.revision) !== Number(r.targetRevision))
                fail('Conflict', 'Post changed; review current evidence')
            const event = one(E + 'CommunicationEvent', {
                    communicationEventId: r.targetRecordId,
                }),
                t = one(
                    F + 'ForumTopic',
                    { rootCommEventId: st.rootCommEventId },
                    true,
                )
            if (r.reasonEnumId === 'FrrAppeal') {
                // Granted, it restores the post; refused or dismissed, it changes nothing of it.
                if (p.decision === 'approved')
                    grantAppeal(p.siteId, st, t, event)
            } else if (st.statusId === 'FpsHidden' && p.decision !== 'rejected') {
                // A post hidden by reports returns when staff dismiss the reports or approve the post.
                update(st, { statusId: 'FpsApproved' })
                if (st.communicationEventId !== t.rootCommEventId)
                    update(t, {
                        visiblePostCount: Number(t.visiblePostCount) + 1,
                        revision: Number(t.revision) + 1,
                    })
            } else if (
                p.decision === 'approved' &&
                st.statusId === 'FpsPending'
            ) {
                // a private conversation's held message is its participants' to release (Forum.js releaseHeldMessage)
                if (t.kindCode === 'private')
                    fail('Conflict', "A held private message is released by its conversation's participants")
                update(st, {
                    statusId: 'FpsApproved',
                    approvedRevision: st.revision,
                })
                firstShown(p.siteId, st, t, event)
            } else if (p.decision === 'rejected') {
                if (st.statusId === 'FpsApproved')
                    update(t, {
                        visiblePostCount: Math.max(
                            0,
                            Number(t.visiblePostCount) - 1,
                        ),
                        revision: Number(t.revision) + 1,
                    })
                update(st, {
                    statusId: 'FpsRejected',
                    removedByCode: core.removedBy(st, deciderAccess(t, event)),
                })
                clearAnswer(
                    t,
                    { category: { contactListId: r.contactListId } },
                    r.targetRecordId,
                    p.reason,
                )
            }
        } else if (r.targetPartyId) {
            const m = member(p.siteId, r.targetPartyId)
            if (!m || Number(m.revision) !== Number(r.targetRevision))
                fail('Conflict', 'Membership changed')
            // Dismissing the review item is not a decision about the membership.
            if (p.decision !== 'dismissed')
                update(m, {
                    statusId: p.decision === 'approved' ? 'PspActive' : 'PspEnded',
                    stateSetByPartyId: me(),
                    revision: Number(m.revision) + 1,
                })
        } else if (core.TARGET_TYPES.includes(targetKind(r))) {
            // A report on a repository or a group: rejected hides it (its app's Hide, as the decider), and dismissed or
            // approved leaves it as it is.
            core.scopeAnswer(
                'decideTarget',
                targetKind(r),
                r.targetRecordId,
                p.decision,
                p.reason,
            )
        } else if (targetKind(r) === 'mail') {
            if (heldDecider) heldDecider(r, p.decision)
        }
        audit(
            p.siteId,
            r.contactListId,
            targetKind(r),
            targetIdOf(r),
            p.decision,
            p.reason,
            r.revision,
            Number(r.revision) + 1,
        )
        update(r, {
            statusId: core.idOf('reviewStatus', p.decision),
            decisionReason: p.reason,
            revision: Number(r.revision) + 1,
        })
        bump(p.siteId)
        return {
            state: core.wordOf('reviewStatus', r.statusId),
            revision: Number(r.revision),
        }
    }
    const TOPIC_ACTIONS = [
        'close',
        'reopen',
        'title',
        'category',
        'wiki',
        'pin',
        'unpin',
        'unlist',
        'list',
        'slow',
        'timer',
        'delete',
        'restore',
        'move-posts',
        'split',
        'merge',
    ]
    methods.applyTopicAction = (p) => {
        requireUser()
        site(p.siteId)
        // the caller's right first, then the locks, so a refused call holds none (SEC-PFS-105)
        if (!topic(p.rootCommEventId, p.siteId).a.canModerate)
            fail('Unauthorized', 'Moderator access required')
        one(S + 'PublicSite', { siteId: p.siteId }, true)
        const { t, event, a } = topic(p.rootCommEventId, p.siteId, true)
        if (!a.canModerate) fail('Unauthorized', 'Moderator access required')
        revision(t, p.expectedRevision)
        if (!p.reason) invalid('A reason is required')
        if (!TOPIC_ACTIONS.includes(p.action))
            invalid('Unsupported topic action')
        if (['move-posts', 'split', 'merge'].includes(p.action)) {
            // Each root change is one transaction: a failure leaves both topics as they were.
            const before = Number(t.revision),
                out = restructure(p, t, event, a)
            audit(
                p.siteId,
                event.contactListId,
                'topic',
                t.rootCommEventId,
                p.action,
                p.reason + ' → ' + out.rootCommEventId,
                before,
                before + 1,
            )
            bump(p.siteId)
            return { revision: before + 1, ...out }
        }
        if (p.action === 'category') {
            const target = category(p.targetContactListId, p.siteId)
            if (!target.canModerate)
                fail('Unauthorized', 'Destination moderator access required')
            if (p.confirmAudience !== true)
                invalid('Review and confirm the destination audience')
            if (
                Number(p.expectedGeneration) !==
                audienceRevision(p.siteId, a, target)
            )
                fail('Conflict', 'Audience changed; preview the move again')
            const cf = ec.entity.conditionFactory
            let after = ''
            const sourceListId = event.contactListId
            for (;;) {
                let query = find(E + 'CommunicationEvent', {
                    contactListId: sourceListId,
                }).condition(
                    cf.makeCondition(
                        [
                            cf.makeCondition(
                                'communicationEventId',
                                'equals',
                                t.rootCommEventId,
                            ),
                            cf.makeCondition(
                                'rootCommEventId',
                                'equals',
                                t.rootCommEventId,
                            ),
                        ],
                        'or',
                    ),
                )
                if (after)
                    query = query.condition(
                        'communicationEventId',
                        'greater',
                        after,
                    )
                const events = Array.from(
                    query.orderBy('communicationEventId').limit(100).list(),
                )
                for (const item of events) {
                    update(item, { contactListId: p.targetContactListId })
                    find(F + 'ForumReviewItem', {
                        siteId: p.siteId,
                        ...targetOf('post', item.communicationEventId),
                    }).updateAll({ contactListId: p.targetContactListId })
                    for (const review of rows(
                        F + 'ForumReviewItem',
                        {
                            siteId: p.siteId,
                            ...targetOf('post', item.communicationEventId),
                        },
                        100,
                    ))
                        if (['FriPending', 'FriClaimed'].includes(review.statusId))
                            update(review, {
                                statusId: 'FriPending',
                                claimedByPartyId: null,
                                claimExpireDate: null,
                                revision: Number(review.revision) + 1,
                            })
                }
                after = events[events.length - 1]?.communicationEventId || after
                if (events.length < 100) break
            }
        } else if (p.action === 'title') {
            if (!p.title) invalid('Title required')
            update(event, { subject: p.title })
        } else if (['pin', 'unpin', 'unlist', 'list'].includes(p.action)) {
            update(
                t,
                p.action === 'pin' || p.action === 'unpin'
                    ? { pinned: p.action === 'pin' ? 'Y' : 'N' }
                    : { unlisted: p.action === 'unlist' ? 'Y' : 'N' },
            )
        } else if (p.action === 'slow') {
            const seconds = Number(p.slowIntervalSeconds || 0)
            if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400)
                invalid('Slow mode is 0–86400 seconds')
            update(t, { slowIntervalSeconds: seconds })
        } else if (p.action === 'timer') {
            if (p.timerAction === 'cancel')
                find(F + 'ForumTopicTimer', {
                    rootCommEventId: t.rootCommEventId,
                    statusId: 'FttPending',
                }).updateAll({ statusId: 'FttCancelled', lastError: p.reason })
            else {
                if (!TIMER_ACTIONS.includes(p.timerAction))
                    invalid('Invalid timer action')
                if (!(millis(p.dueDate) > millis(now())))
                    invalid('A timer is due in the future')
                create(F + 'ForumTopicTimer', {
                    forumTopicTimerId: seqId(F + 'ForumTopicTimer'),
                    siteId: p.siteId,
                    rootCommEventId: t.rootCommEventId,
                    contactListId: event.contactListId,
                    actionCode: p.timerAction,
                    dueDate: millis(p.dueDate),
                    statusId: 'FttPending',
                    reason: p.reason,
                    createdByPartyId: me(),
                    revision: 1,
                })
            }
        } else if (p.action === 'delete' || p.action === 'restore') {
            const postId = p.postId || t.rootCommEventId,
                st = one(
                    F + 'ForumPostState',
                    { communicationEventId: postId },
                    true,
                )
            if (!st || st.rootCommEventId !== t.rootCommEventId) missing()
            const isRoot = postId === t.rootCommEventId
            if (p.action === 'delete') {
                if (st.statusId === 'FpsDeleted')
                    fail('Conflict', 'Already deleted')
                // Deleting the root hides the whole topic from readers; replies keep their state for a restore.
                if (isRoot)
                    update(st, {
                        statusId: 'FpsDeleted',
                        deletedDate: now(),
                        deletedByPartyId: me(),
                        deleteReason: p.reason,
                        removedByCode: core.removedBy(st, a),
                    })
                else
                    softDelete(
                        st,
                        one(E + 'CommunicationEvent', {
                            communicationEventId: postId,
                        }),
                        t,
                        a,
                        p.reason,
                    )
            } else {
                restorePost(st, a)
                // a deleted first post kept its place in the count, a rejected one lost it
                recount(t)
            }
        } else if (p.action === 'wiki') {
            // Wiki mode opens one post to versioned edits by eligible members; every edit stays in its history.
            const st = one(
                F + 'ForumPostState',
                { communicationEventId: p.postId },
                true,
            )
            if (!st || st.rootCommEventId !== t.rootCommEventId) missing()
            if (typeof p.active !== 'boolean')
                invalid('active must be true or false')
            update(st, { wiki: p.active ? 'Y' : 'N' })
        } else
            update(event, {
                statusId: p.action === 'close' ? 'CeResolved' : 'CeReceived',
            })
        audit(
            p.siteId,
            p.action === 'category'
                ? p.targetContactListId
                : event.contactListId,
            'topic',
            t.rootCommEventId,
            p.action,
            p.action === 'category'
                ? 'Moved from ' +
                      event.contactListId +
                      ' to ' +
                      p.targetContactListId +
                      ': ' +
                      p.reason
                : p.reason,
            t.revision,
            Number(t.revision) + 1,
        )
        update(t, {
            revision: Number(t.revision) + 1,
            ...(p.action === 'category'
                ? { contactListId: p.targetContactListId }
                : {}),
        })
        bump(p.siteId)
        return { revision: Number(t.revision) }
    }
    methods.findActions = (p) => {
        const scope = moderationScope(p)
        staff(p.siteId, scope ? p.scopeContactListId : p.contactListId)
        const pg = page(
            p,
            'actions:' + p.siteId + ':' + (p.scopeContactListId || ''),
        )
        let actions = find(F + 'ForumModerationAction', {
            siteId: p.siteId,
            ...(p.contactListId ? { contactListId: p.contactListId } : {}),
        })
        if (scope) actions = actions.condition('contactListId', 'in', [...scope])
        const candidates = Array.from(
            actions
                .orderBy('-createdDate,forumModerationActionId')
                .offset(pg.offset)
                .limit(pg.limit + 1)
                .list(),
        )
        return {
            nextCursor:
                candidates.length > pg.limit
                    ? pg.next(pg.offset + pg.limit)
                    : null,
            actionList: candidates
                .slice(0, pg.limit)
                .filter((v) => {
                    if (!['post', 'topic', 'review'].includes(targetKind(v)))
                        return true
                    try {
                        const review =
                            targetKind(v) === 'review'
                                ? one(F + 'ForumReviewItem', {
                                      forumReviewItemId: v.targetRecordId,
                                  })
                                : null
                        const state =
                            targetKind(v) === 'post'
                                ? one(F + 'ForumPostState', {
                                      communicationEventId: v.targetRecordId,
                                  })
                                : review && targetKind(review) === 'post'
                                  ? one(F + 'ForumPostState', {
                                        communicationEventId: review.targetRecordId,
                                    })
                                  : null
                        const root =
                            state?.rootCommEventId ||
                            (targetKind(v) === 'topic' ? v.targetRecordId : null)
                        return (
                            !root ||
                            topic(root, p.siteId, false, true).a.canModerate
                        )
                    } catch (error) {
                        if (error.moquiErrorKind === 'NotFound') return false
                        throw error
                    }
                })
                .map((v) => ({
                    ...pick(
                        v,
                        'actionId=forumModerationActionId contactListId staffPartyId reason beforeRevision afterRevision createdDate',
                    ),
                    targetType: targetKind(v),
                    targetId: targetIdOf(v),
                    action: v.actionCode ?? null,
                })),
        }
    }
    /* A sanction as the API answers it: its kind as a word. */
    const sanctionView = (s) => ({
        ...pick(s, 'sanctionId=forumSanctionId revision contactListId fromDate thruDate reason'),
        kind: core.wordOf('sanctionType', s.sanctionTypeEnumId),
    })
    /* Staff act only on lower-ranked parties: operator > site owner > site moderator > list owner > list moderator > member. */
    function rank(siteId, contactListId, partyId, actor) {
        if (actor && isOperator(siteId)) return 5
        const m = member(siteId, partyId)
        const siteRole =
            active(m) && m.statusId === 'PspActive'
                ? { PsroOwner: 4, PsroModerator: 3 }[m.roleEnumId] || 0
                : 0
        const lm = contactListId ? listMember(contactListId, partyId) : null
        // an Owner of the group or repository a category is bound to ranks as the list's owner there
        const listRole =
            { ListOwner: 2, ListModerator: 1 }[lm?.roleTypeId] ||
            (contactListId && core.scopeOwner(contactListId, partyId) ? 2 : 0)
        return Math.max(siteRole, listRole)
    }
    function requireHigherRank(siteId, contactListId, targetPartyId) {
        const self = me()
        if (targetPartyId === self) invalid('Staff cannot sanction themselves')
        if (
            rank(siteId, contactListId, self, true) <=
            rank(siteId, contactListId, targetPartyId, false)
        )
            fail(
                'Unauthorized',
                'Only higher-ranked staff can sanction this member',
            )
    }
    methods.setSanction = (p) =>
        receipt(p, 'setSanction', () => {
            staff(p.siteId, p.contactListId)
            const target = member(p.siteId, p.targetPartyId)
            if (!target) missing()
            requireHigherRank(p.siteId, p.contactListId, p.targetPartyId)
            if (p.thruDate && millis(p.thruDate) <= millis(now()))
                invalid('Sanction expiry must be in the future')
            if (
                target.roleEnumId === 'PsroOwner' &&
                p.kind === 'suspend' &&
                !p.contactListId
            )
                protectOwner(p.siteId, p.targetPartyId)
            if (!['silence', 'suspend'].includes(p.kind) || !p.reason)
                invalid('Sanction kind and reason required')
            const sanctionId = seqId(F + 'ForumSanction')
            create(F + 'ForumSanction', {
                forumSanctionId: sanctionId,
                revision: 1,
                siteId: p.siteId,
                contactListId: p.contactListId,
                partyId: p.targetPartyId,
                sanctionTypeEnumId: core.idOf('sanctionType', p.kind),
                fromDate: now(),
                thruDate: p.thruDate,
                reason: p.reason,
                staffPartyId: me(),
            })
            audit(
                p.siteId,
                p.contactListId,
                'member',
                p.targetPartyId,
                p.kind,
                p.reason,
                null,
                null,
            )
            bump(p.siteId)
            return { sanctionId }
        })
    methods.endSanction = (p) => {
        site(p.siteId)
        // the caller's right first, then the locks, so a refused call holds none (SEC-PFS-105)
        const seen = one(F + 'ForumSanction', { siteId: p.siteId, forumSanctionId: p.sanctionId })
        if (!seen) missing()
        staff(p.siteId, seen.contactListId)
        one(S + 'PublicSite', { siteId: p.siteId }, true)
        const sanction = one(
            F + 'ForumSanction',
            { siteId: p.siteId, forumSanctionId: p.sanctionId },
            true,
        )
        if (!sanction) missing()
        staff(p.siteId, sanction.contactListId)
        // ending a sanction asks what setting one asks: never one's own, and only above the member's rank
        requireHigherRank(p.siteId, sanction.contactListId, sanction.partyId)
        revision(
            { revision: Number(sanction.revision || 1) },
            p.expectedRevision,
        )
        if (!p.reason) invalid('A reason is required')
        const next = Number(sanction.revision || 1) + 1
        update(sanction, { thruDate: now(), revision: next })
        audit(
            p.siteId,
            sanction.contactListId,
            'member',
            sanction.partyId,
            'end-sanction',
            p.reason,
            next - 1,
            next,
        )
        bump(p.siteId)
        return { revision: next }
    }
    methods.getMember = (p) => {
        const a = staff(p.siteId, p.contactListId)
        // An Owner of a group or repository, or a category's own owner or moderator, moderates the category and nothing
        // of the site: they see the member's sanctions and actions in that scope and their posts there, never the
        // member's membership or activity across the site, which are the site's staff's.
        if (a && !a.siteStaff) {
            const scope = [...core.categorySubtree(p.siteId, p.contactListId)]
            return {
                membership: null,
                memberState: null,
                sanctionList: Array.from(
                    find(F + 'ForumSanction', {
                        siteId: p.siteId,
                        partyId: p.targetPartyId,
                    })
                        .condition('contactListId', 'in', scope)
                        .limit(100)
                        .list(),
                ).map(sanctionView),
                scopeActivity: {
                    postCount: find(E + 'CommunicationEvent', {
                        fromPartyId: p.targetPartyId,
                    })
                        .condition('contactListId', 'in', scope)
                        .count(),
                    actionList: Array.from(
                        find(F + 'ForumModerationAction', {
                            siteId: p.siteId,
                            ...targetOf('member', p.targetPartyId),
                        })
                            .condition('contactListId', 'in', scope)
                            .orderBy('-createdDate')
                            .limit(20)
                            .list(),
                    ).map((v) => ({
                        ...pick(v, 'actionId=forumModerationActionId contactListId reason createdDate'),
                        action: v.actionCode ?? null,
                    })),
                },
            }
        }
        return {
            membership: (() => {
                const m = member(p.siteId, p.targetPartyId)
                return {
                    state: core.wordOf('memberStatus', m?.statusId),
                    role: core.wordOf('siteRole', m?.roleEnumId),
                    ...pick(m, 'joinedDate revision'),
                }
            })(),
            memberState: (() => {
                const ms = one(F + 'ForumMemberState', {
                    siteId: p.siteId,
                    partyId: p.targetPartyId,
                })
                return {
                    trustLevel: core.wordOf('trustLevel', ms?.trustLevelEnumId),
                    ...pick(
                        ms,
                        'trustLocked trustReason approvedContributions lastPostedDate topicsEntered postsRead readingSeconds visitDays revision',
                    ),
                }
            })(),
            sanctionList: rows(F + 'ForumSanction', {
                siteId: p.siteId,
                partyId: p.targetPartyId,
                ...(p.contactListId ? { contactListId: p.contactListId } : {}),
            }).map(sanctionView),
        }
    }
    methods.getHealth = (p) => {
        site(p.siteId, true)
        const runs = methods.findRuns(p)
        return {
            backend: 'local',
            search: 'database',
            runList: runs.runList,
            nextCursor: runs.nextCursor,
            outboxLagSeconds: (() => {
                const first = Array.from(
                    find(F + 'ForumOutbox', {
                        siteId: p.siteId,
                        statusId: 'FobPending',
                    })
                        .orderBy('createdDate')
                        .limit(1)
                        .list(),
                )[0]
                return first
                    ? Math.max(
                          0,
                          Math.floor(
                              (millis(now()) - millis(first.createdDate)) / 1000,
                          ),
                      )
                    : 0
            })(),
            pendingOutbox: find(F + 'ForumOutbox', {
                siteId: p.siteId,
                statusId: 'FobPending',
            }).count(),
            // the forum's mail on the delivery ledger (decision R11)
            failedDeliveries: forumMail(p.siteId, ['MdsFailed']).count(),
            uncertainDeliveries: forumMail(p.siteId, [
                'MdsUncertain',
                'MdsSending',
            ]).count(),
            conversionFailures: find(F + 'ForumJobRun', {
                siteId: p.siteId,
                statusId: 'FjrFailed',
            }).count(),
            scanFailures: find(F + 'ForumAttachment', {
                siteId: p.siteId,
                statusId: 'FasQuarantined',
            }).count(),
            scanBacklog: find(F + 'ForumAttachment', {
                siteId: p.siteId,
                statusId: 'FasPending',
            }).count(),
            generation: Number(site(p.siteId).generation),
        }
    }
    methods.storePolicy = (p) => {
        const s = site(p.siteId, true)
        revision(s, p.expectedRevision)
        if (!p.config) invalid('A policy configuration is required')
        validPolicy(p.config)
        // A section saves only its own settings; the rest carry over from the current revision.
        const config = { ...policy(p.siteId), ...p.config }
        const rev = Number(s.policyRevision) + 1
        create(F + 'ForumPolicy', {
            siteId: p.siteId,
            policyRevision: rev,
            config: JSON.stringify(config),
            createdDate: now(),
        })
        update(s, { policyRevision: rev, generation: Number(s.generation) + 1 })
        if (p.reason)
            audit(
                p.siteId,
                null,
                'site',
                p.siteId,
                'policy',
                p.reason,
                rev - 1,
                rev,
            )
        return { revision: rev }
    }
    methods.getPolicy = (p) => {
        const s = site(p.siteId, true)
        return { policy: policy(p.siteId), revision: Number(s.policyRevision) }
    }

    methods.findRuns = (p) => {
        site(p.siteId, true)
        const pg = page(p, 'runs:' + p.siteId),
            list = Array.from(
                find(F + 'ForumJobRun', { siteId: p.siteId })
                    .orderBy('-createdDate,forumJobRunId')
                    .offset(pg.offset)
                    .limit(pg.limit + 1)
                    .list(),
            )
        return {
            runList: list
                .slice(0, pg.limit)
                .map((v) => ({
                    ...pick(
                        v,
                        'runId=forumJobRunId checkpoint successCount failedCount createdDate',
                    ),
                    jobType: v.jobTypeCode ?? null,
                    state: core.wordOf('jobRunStatus', v.statusId),
                })),
            nextCursor:
                list.length > pg.limit ? pg.next(pg.offset + pg.limit) : null,
        }
    }
    methods.manageRun = (p) => {
        site(p.siteId, true)
        const run = one(F + 'ForumJobRun', { forumJobRunId: p.runId }, true)
        if (!run || (run.siteId !== p.siteId && !(isOperator() && !run.siteId)))
            missing()
        if (!p.reason) invalid('A recovery reason is required')
        if (p.action === 'cancel' && run.statusId === 'FjrPending')
            update(run, { statusId: 'FjrCancelled' })
        else if (
            ['retry', 'resume'].includes(p.action) &&
            ['FjrFailed', 'FjrCancelled'].includes(run.statusId)
        ) {
            find(F + 'ForumJobItem', {
                forumJobRunId: p.runId,
                statusId: 'FjiFailed',
            }).updateAll({ statusId: 'FjiPending' })
            const config = JSON.parse(run.checkpoint)
            const op = String(run.jobTypeCode || '').startsWith('op-')
            // Import runs change a staging site's data: an operator recovers them.
            if (String(run.jobTypeCode).startsWith('op-import') && !isOperator(p.siteId))
                fail('Unauthorized', 'An operator recovers import runs')
            // A resumed operation run continues from its checkpoint; a retry, or any other job, starts its pass again.
            if (!(op && p.action === 'resume')) {
                delete config.after
                if (run.jobTypeCode === 'op-retention') config.classIndex = 0
            }
            if (run.jobTypeCode === 'tracking') {
                config.phase = 'markers'
                config.after = ''
            }
            update(run, {
                statusId: 'FjrPending',
                checkpoint: JSON.stringify(config),
                failedCount: 0,
                ...(op && p.action === 'retry' ? { successCount: 0 } : {}),
            })
        } else fail('Conflict', 'Job state changed')
        // A member's export or erasure request follows its run, so a cancelled one can be asked for again.
        for (const r of rows(F + 'ForumDataRequest', { forumJobRunId: p.runId }))
            update(r, {
                statusId: p.action === 'cancel' ? 'FdrCancelled' : 'FdrRunning',
                revision: Number(r.revision || 1) + 1,
            })
        audit(p.siteId, null, 'run', p.runId, p.action, p.reason, null, null)
        return { state: core.wordOf('jobRunStatus', run.statusId) }
    }
    methods.previewTopicAction = (p) => {
        const { t, event, a } = topic(p.rootCommEventId, p.siteId)
        if (!a.canModerate) fail('Unauthorized', 'Moderator access required')
        if (['move-posts', 'split', 'merge'].includes(p.action)) {
            const dest = destination(p, a)
            if (!dest.a.canModerate)
                fail('Unauthorized', 'Destination moderator access required')
            const states =
                p.action === 'merge'
                    ? Array.from(
                          find(F + 'ForumPostState', {
                              rootCommEventId: t.rootCommEventId,
                          })
                              .limit(20000)
                              .list(),
                      )
                    : selection(t, p.postIds)
            const ids = states.map((s) => s.communicationEventId)
            return {
                title: event.subject,
                action: p.action,
                sourceVisibility: core.wordOf('categoryVisibility', a.category.visibilityEnumId),
                targetVisibility: core.wordOf('categoryVisibility', dest.a.category.visibilityEnumId),
                targetRootCommEventId: dest.t?.rootCommEventId || null,
                selectedPostIds: ids.slice(0, 100),
                visiblePostCount: states.filter(
                    (s) => s.statusId === 'FpsApproved',
                ).length,
                replyCount: Math.max(0, ids.length - (p.postIds?.length || 0)),
                attachmentCount: ids.reduce(
                    (n, postId) =>
                        n +
                        find(F + 'ForumAttachment', {
                            communicationEventId: postId,
                        }).count(),
                    0,
                ),
                acceptedAnswerAffected:
                    !!t.acceptedAnswerId &&
                    (p.action === 'merge' || ids.includes(t.acceptedAnswerId)),
                watcherCount: find(F + 'ForumPreference', {
                    siteId: p.siteId,
                    scopeTypeCode: 'topic',
                    scopeId: t.rootCommEventId,
                    watchLevelEnumId: 'FwlWatching',
                }).count(),
                expectedRevision: Number(t.revision),
                expectedGeneration: audienceRevision(p.siteId, a, dest.a),
            }
        }
        const target = p.targetContactListId
            ? category(p.targetContactListId, p.siteId)
            : a
        if (!target.canModerate)
            fail('Unauthorized', 'Destination moderator access required')
        return {
            title: event.subject,
            sourceVisibility: core.wordOf('categoryVisibility', a.category.visibilityEnumId),
            targetVisibility: core.wordOf('categoryVisibility', target.category.visibilityEnumId),
            visiblePostCount: t.visiblePostCount,
            expectedRevision: Number(t.revision),
            expectedGeneration: audienceRevision(p.siteId, a, target),
        }
    }
    function validPolicy(config) {
        for (const [k, v] of Object.entries(config)) {
            if (POLICY_NUMBERS[k]) {
                const [, min, max] = POLICY_NUMBERS[k]
                if (!Number.isInteger(v) || v < min || v > max)
                    invalid(k + ' must be ' + min + '–' + max)
            } else if (k in POLICY_FLAGS) {
                if (typeof v !== 'boolean')
                    invalid(k + ' must be true or false')
            } else if (POLICY_CHOICES[k]) {
                if (!POLICY_CHOICES[k][1].includes(v)) invalid('Invalid ' + k)
            } else invalid('Unsupported policy: ' + k)
        }
    }
    function validRule(type, pattern) {
        if (!['word', 'regex', 'link'].includes(type))
            invalid('Invalid rule type')
        if (!pattern || String(pattern).length > 200)
            invalid('A pattern of 1–200 characters is required')
        if (type === 'regex') {
            // Patterns run on every post: refuse nested quantifiers and back references that can backtrack badly.
            if (
                /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/.test(
                    pattern,
                ) ||
                /\\[1-9]/.test(pattern)
            )
                invalid('Nested repetition and back references are not allowed')
            // the pattern as the rules match it, in linear time (ForumCore ruleRegex, SEC-PFS-90): look-around is refused too
            try {
                StringUtilities.regexTest(String(pattern), '', true)
            } catch (e) {
                invalid('Invalid pattern')
            }
        }
    }
    methods.storeRule = (p) =>
        receipt(p, 'storeRule', () => {
            site(p.siteId, true)
            validRule(p.ruleType, p.pattern)
            if (!['block', 'approve', 'flag', 'censor'].includes(p.action))
                invalid('Invalid rule action')
            if (p.contactListId) category(p.contactListId, p.siteId)
            let r = p.ruleId
                ? one(F + 'ForumRule', { forumRuleId: p.ruleId }, true)
                : null
            if (p.ruleId && (!r || r.siteId !== p.siteId)) missing()
            if (r) revision(r, p.expectedRevision)
            const fields = {
                contactListId: p.contactListId || null,
                ruleTypeEnumId: core.idOf('ruleType', p.ruleType),
                pattern: p.pattern,
                actionEnumId: core.idOf('ruleAction', p.action),
                disabled: p.active === false ? 'Y' : 'N',
                priority: Number(p.sequenceNum || 0),
                revision: Number(r?.revision || 0) + 1,
            }
            r = r
                ? update(r, fields)
                : create(F + 'ForumRule', {
                      forumRuleId: seqId(F + 'ForumRule'),
                      siteId: p.siteId,
                      createdDate: now(),
                      ...fields,
                  })
            audit(
                p.siteId,
                fields.contactListId,
                'rule',
                r.forumRuleId,
                'store',
                p.reason || '',
                fields.revision - 1,
                fields.revision,
            )
            return { ruleId: r.forumRuleId, revision: fields.revision }
        })
    methods.findRules = (p) => {
        site(p.siteId, true)
        return {
            ruleList: Array.from(
                find(F + 'ForumRule', { siteId: p.siteId })
                    .orderBy('priority,forumRuleId')
                    .limit(200)
                    .list(),
            ).map((r) => {
                const row = {
                    ...pick(r, 'ruleId=forumRuleId contactListId pattern priority revision'),
                    enabled: r.disabled === 'Y' ? 'N' : 'Y',
                    ruleType: core.wordOf('ruleType', r.ruleTypeEnumId),
                    action: core.wordOf('ruleAction', r.actionEnumId),
                }
                // a rule the matcher does not take (look-around, from before SEC-PFS-90) is skipped on every post: said
                try {
                    ruleRegex(r)
                    row.invalid = false
                } catch (e) {
                    row.invalid = true
                }
                return row
            }),
        }
    }
    /* A bounded test against sample text: what each action would do, with no post written. */
    methods.testRule = (p) => {
        site(p.siteId, true)
        // counted against the requester (SEC-PFS-90): each test compiles and runs a pattern on a sample
        ec.resource
            .script('component://mr-mantle/service/mantle/party/ExternalAccess.js')
            .throttle('forum-rule-test', 60, 'Wait a few minutes before testing a rule again')
        validRule(p.ruleType, p.pattern)
        if (String(p.body || '').length > 10000)
            invalid('Sample text is limited to 10000 characters')
        const re = ruleRegex({
            ruleType: p.ruleType,
            ruleTypeEnumId: core.idOf('ruleType', p.ruleType),
            pattern: p.pattern,
        })
        const sample = String(p.body || '')
        return {
            matched: re.test(sample),
            censored: censor(WebUtilities.encodeHtml(sample), re),
        }
    }
    function earnedTrust(m, pol) {
        const entered = Number(m.topicsEntered || 0),
            read = Number(m.postsRead || 0),
            minutes = Number(m.readingSeconds || 0) / 60,
            days = Number(m.visitDays || 0)
        if (!(
            entered >= pol.basicTopicsEntered &&
            read >= pol.basicPostsRead &&
            minutes >= pol.basicReadingMinutes &&
            days >= pol.basicVisitDays
        ))
            return 'new'
        if (!(
            days >= pol.memberVisitDays &&
            entered >= pol.memberTopicsEntered &&
            read >= pol.memberPostsRead &&
            minutes >= pol.memberReadingMinutes
        ))
            return 'basic'
        if (!(
            days >= pol.regularVisitDays &&
            entered >= pol.regularTopicsEntered &&
            read >= pol.regularPostsRead &&
            Number(m.approvedContributions || 0) >=
                pol.regularApprovedContributions
        ))
            return 'member'
        return 'regular'
    }
    /* Worker step: promotion only, never past an owner lock or a recent sanction. Trust grants no staff authority. */
    function recomputeMemberTrust(siteId, partyId) {
        const m = one(F + 'ForumMemberState', { siteId, partyId }, true)
        if (!m || m.trustLocked === 'Y') return { changed: false }
        const pol = policy(siteId)
        // Any sanction in force within the abuse-free window, however long ago it began, holds promotion.
        const cut = stamp(millis(now()) - pol.abuseFreeDays * 86400000),
            cf = ec.entity.conditionFactory
        if (
            find(F + 'ForumSanction', { siteId, partyId })
                .condition(
                    cf.makeCondition(
                        [
                            cf.makeCondition('thruDate', 'equals', null),
                            cf.makeCondition('thruDate', 'greater-equals', cut),
                        ],
                        'or',
                    ),
                )
                .count() > 0
        )
            return { changed: false }
        const earned = earnedTrust(m, pol)
        if (trustRank(earned) <= trustRank(core.wordOf('trustLevel', m.trustLevelEnumId)))
            return { changed: false }
        update(m, {
            trustLevelEnumId: core.idOf('trustLevel', earned),
            trustSetDate: now(),
            revision: Number(m.revision) + 1,
        })
        return { changed: true, trustLevel: earned }
    }
    function recomputeTrust() {
        const run =
            one(F + 'ForumJobRun', { forumJobRunId: 'TRUST_SCAN' }, true) ||
            create(F + 'ForumJobRun', {
                forumJobRunId: 'TRUST_SCAN',
                jobTypeCode: 'trust',
                statusId: 'FjrRunning',
                checkpoint: '',
                createdDate: now(),
                successCount: 0,
                failedCount: 0,
            })
        const [afterSite, afterParty] = String(run.checkpoint || '|').split('|')
        const cf = ec.entity.conditionFactory
        let q = find(F + 'ForumMemberState', {})
        if (afterSite)
            q = q.condition(
                cf.makeCondition(
                    [
                        cf.makeCondition('siteId', 'greater', afterSite),
                        cf.makeCondition(
                            [
                                cf.makeCondition('siteId', 'equals', afterSite),
                                cf.makeCondition(
                                    'partyId',
                                    'greater',
                                    afterParty,
                                ),
                            ],
                            'and',
                        ),
                    ],
                    'or',
                ),
            )
        const batch = Array.from(q.orderBy('siteId,partyId').limit(500).list())
        let changed = 0,
            failed = 0
        for (const m of batch)
            try {
                if (
                    ec.service
                        .sync()
                        .requireNewTransaction(true)
                        .throwOnError(true)
                        .name(
                            'mantle.forum.ModerationWorkerServices.recompute#MemberTrust',
                        )
                        .parameters({ siteId: m.siteId, partyId: m.partyId })
                        .call().result.changed
                )
                    changed++
            } catch (e) {
                ec.message.clearErrors()
                failed++
                ec.logger.error(
                    'Trust recompute for ' +
                        m.siteId +
                        '/' +
                        m.partyId +
                        ' failed: ' +
                        String(e?.message || e).split('\n')[0],
                )
            }
        const last = batch[batch.length - 1]
        update(run, {
            checkpoint:
                batch.length < 500 ? '' : last.siteId + '|' + last.partyId,
            successCount: Number(run.successCount || 0) + batch.length - failed,
            failedCount: Number(run.failedCount || 0) + failed,
        })
        return { inspected: batch.length, changed, failed }
    }
    methods.setTrust = (p) => {
        site(p.siteId, true)
        if (!TRUST_ORDER.includes(p.trustLevel)) invalid('Invalid trust level')
        if (!p.reason) invalid('A reason is required')
        if (!member(p.siteId, p.targetPartyId)) missing()
        const m = memberStateFor(p.siteId, p.targetPartyId)
        revision(m, p.expectedRevision)
        const before = Number(m.revision)
        update(m, {
            trustLevelEnumId: core.idOf('trustLevel', p.trustLevel),
            trustLocked: p.locked === true ? 'Y' : 'N',
            trustReason: p.reason,
            trustSetDate: now(),
            revision: before + 1,
        })
        audit(
            p.siteId,
            null,
            'member',
            p.targetPartyId,
            'trust-' + p.trustLevel + (p.locked === true ? '-locked' : ''),
            p.reason,
            before,
            before + 1,
        )
        return { trustLevel: p.trustLevel, revision: before + 1 }
    }
    /* ---- Flag hiding and automatic review ---- */
    /* Enough distinct basic-or-higher reporters hide a post until staff decide; the author's own and repeat reports do not count. */
    function hideIfFlagged(siteId, st, event, reviewId) {
        if (st.statusId !== 'FpsApproved') return false
        const pol = policy(siteId)
        const reporters = rows(
            F + 'ForumReviewReport',
            { forumReviewItemId: reviewId },
            100,
        ).filter(
            (r) =>
                r.reporterPartyId !== event.fromPartyId &&
                trustRank(trustLevel(siteId, r.reporterPartyId)) >= 1 &&
                !memberBlocks(siteId, event.fromPartyId, r.reporterPartyId),
        )
        if (reporters.length < pol.flagHideCount) return false
        const t = one(
            F + 'ForumTopic',
            { rootCommEventId: st.rootCommEventId },
            true,
        )
        update(st, { statusId: 'FpsHidden' })
        if (st.communicationEventId !== t.rootCommEventId)
            update(t, {
                visiblePostCount: Math.max(0, Number(t.visiblePostCount) - 1),
                revision: Number(t.revision) + 1,
            })
        if (t.acceptedAnswerId === st.communicationEventId)
            update(t, { acceptedAnswerId: null })
        systemAudit(
            siteId,
            event.contactListId || t.contactListId,
            'post',
            st.communicationEventId,
            'auto-hide',
            reporters.length + ' community reports',
        )
        bump(siteId)
        return true
    }
    function classifyPost(outboxId) {
        const box = one(F + 'ForumOutbox', { forumOutboxId: outboxId }, true)
        if (!box || box.statusId !== 'FobClassify') return { classified: false }
        const service = ec.factory.getConfValue('pass@classifier-service')
        const st = one(F + 'ForumPostState', {
                communicationEventId: box.communicationEventId,
            }),
            event = one(E + 'CommunicationEvent', {
                communicationEventId: box.communicationEventId,
            })
        // A confidential record's text is never sent to the classifier, whenever its item was queued.
        if (
            !service ||
            !st ||
            !event ||
            st.statusId === 'FpsDeleted' ||
            core.postVisibility(st, event) === 'staff' ||
            !core.classifiable(st.rootCommEventId)
        ) {
            update(box, { statusId: 'FobComplete' })
            return { classified: false }
        }
        let result
        try {
            // Its own transaction, so a failing classifier cannot roll back this queue item's bookkeeping.
            result = ec.service
                .sync()
                .requireNewTransaction(true)
                .throwOnError(true)
                .name(service)
                .parameters({
                    siteId: box.siteId,
                    postId: box.communicationEventId,
                    revision: Number(st.revision),
                    text: plainText(event.body),
                })
                .call()
        } catch (e) {
            ec.message.clearErrors()
            const attempts = Number(box.cursor || 0) + 1
            update(box, {
                cursor: String(attempts),
                statusId: attempts >= 3 ? 'FobFailed' : 'FobClassify',
            })
            ec.logger.error(
                'Forum classifier for post ' +
                    box.communicationEventId +
                    ' failed (attempt ' +
                    attempts +
                    '): ' +
                    String(e?.message || e).split('\n')[0],
            )
            return { classified: false }
        }
        if (result?.decision === 'review') {
            const r = review(
                box.siteId,
                event.contactListId ||
                    one(F + 'ForumTopic', {
                        rootCommEventId: st.rootCommEventId,
                    })?.contactListId,
                'post',
                box.communicationEventId,
                Number(st.revision),
                'classifier',
            )
            update(r, {
                detail: JSON.stringify({
                    model: String(result.model || ''),
                    version: String(result.version || ''),
                    reason: String(result.reason || '').slice(0, 1000),
                }),
            })
        }
        update(box, { statusId: 'FobComplete' })
        return { classified: true, decision: result?.decision || 'none' }
    }
    function classifyPosts() {
        let done = 0,
            failed = 0
        for (const box of Array.from(
            find(F + 'ForumOutbox', { statusId: 'FobClassify' })
                .orderBy('createdDate,forumOutboxId')
                .limit(100)
                .list(),
        ))
            try {
                ec.service
                    .sync()
                    .requireNewTransaction(true)
                    .throwOnError(true)
                    .name('mantle.forum.ModerationWorkerServices.classify#Post')
                    .parameters({ outboxId: box.forumOutboxId })
                    .call()
                done++
            } catch (e) {
                ec.message.clearErrors()
                failed++
                ec.logger.error(
                    'Forum classification ' +
                        box.forumOutboxId +
                        ' failed: ' +
                        String(e?.message || e).split('\n')[0],
                )
            }
        return { done, failed }
    }
    /* ---- Bulk decisions and appeals ---- */
    methods.decideReviews = (p) => {
        requireUser()
        site(p.siteId)
        if (!Array.isArray(p.reviewIds) || !p.reviewIds.length)
            invalid('Select at least one review')
        const results = []
        for (const reviewId of p.reviewIds) {
            // Each decision is its own transaction with its own checks; one refusal does not undo the others.
            try {
                const r = one(F + 'ForumReviewItem', {
                    forumReviewItemId: reviewId,
                    siteId: p.siteId,
                })
                if (!r) missing()
                const out = ec.service
                    .sync()
                    .requireNewTransaction(true)
                    .throwOnError(true)
                    .name('mantle.forum.ModerationServices.decide#Review')
                    .parameters({
                        input: {
                            siteId: p.siteId,
                            reviewId,
                            decision: p.decision,
                            reason: p.reason,
                            expectedRevision: Number(r.revision),
                        },
                    })
                    .call().result
                results.push({ reviewId, ok: true, state: out.state })
            } catch (e) {
                ec.message.clearErrors()
                // each item's failure as the authority's envelope shows a failure (SEC-PFS-104): a refusal's reason and its
                // own text, never a nested call's internal text, which stays in the log under the correlation id
                const shown = ec.resource
                    .script('component://mr-mantle/script/PassAuthority.js')
                    .envelope(e, { siteId: p.siteId, operation: 'decideReview' })
                results.push({
                    reviewId,
                    ok: false,
                    reason: shown.reason || null,
                    error: shown.message,
                })
            }
        }
        return { results }
    }
    /* An author appeals a rejection with a new linked review item; the decision itself is never reopened. */
    methods.appealReview = (p) =>
        receipt(p, 'appealReview', () => {
            site(p.siteId)
            const r = one(F + 'ForumReviewItem', {
                forumReviewItemId: p.reviewId,
                siteId: p.siteId,
            })
            if (!r || targetKind(r) !== 'post') missing()
            const event = one(E + 'CommunicationEvent', {
                communicationEventId: r.targetRecordId,
            })
            if (!isAuthor(event)) missing()
            if (r.statusId !== 'FriRejected')
                fail('Conflict', 'Only a rejected decision can be appealed')
            if (!p.reason || p.reason.length > 2000)
                invalid(
                    'An appeal reason of at most 2000 characters is required',
                )
            const st = one(F + 'ForumPostState', {
                communicationEventId: r.targetRecordId,
            })
            if (!st) missing()
            // The appeal is of the post as it is now: its author may have changed it since the decision.
            const appeal = review(
                p.siteId,
                r.contactListId,
                'post',
                r.targetRecordId,
                st.revision,
                'appeal',
            )
            update(appeal, { linkedReviewId: r.forumReviewItemId, detail: p.reason })
            return {
                reviewId: appeal.forumReviewItemId,
                state: core.wordOf('reviewStatus', appeal.statusId),
            }
        })
    /* The actor's own removed posts with the safe staff reason, so an author can understand and appeal a decision, and
       those that an appeal brought back (restored), so the author reads its outcome. */
    methods.findMyReviews = (p) => {
        site(p.siteId)
        const partyId = requireUser()
        const list = []
        for (const st of Array.from(
            find(F + 'ForumPostSearch', {
                siteId: p.siteId,
                fromPartyId: partyId,
                statusId: 'FpsRejected',
            })
                .orderBy('-entryDate')
                .limit(50)
                .list(),
        )) {
            const decided = Array.from(
                find(F + 'ForumReviewItem', {
                    siteId: p.siteId,
                    ...targetOf('post', st.communicationEventId),
                })
                    .orderBy('-createdDate')
                    .limit(5)
                    .list(),
            )
            const rejected = decided.find((r) => r.statusId === 'FriRejected')
            if (!rejected) continue
            const appeal = decided.find(
                (r) =>
                    r.reasonEnumId === 'FrrAppeal' &&
                    r.linkedReviewId === rejected.forumReviewItemId,
            )
            list.push({
                reviewId: rejected.forumReviewItemId,
                postId: st.communicationEventId,
                title: st.subject,
                decisionReason: rejected.decisionReason,
                appealState: appeal ? core.wordOf('reviewStatus', appeal.statusId) : null,
                restored: false,
            })
        }
        for (const appeal of Array.from(
            find(F + 'ForumPostAppeal', {
                siteId: p.siteId,
                fromPartyId: partyId,
                statusId: 'FriApproved',
                postStatusId: 'FpsApproved',
            })
                .orderBy('-createdDate')
                .limit(50)
                .list(),
        )) {
            if (list.some((row) => row.postId === appeal.communicationEventId))
                continue
            list.push({
                reviewId: appeal.linkedReviewId,
                postId: appeal.communicationEventId,
                title: appeal.subject,
                decisionReason: appeal.decisionReason,
                appealState: core.wordOf('reviewStatus', appeal.statusId),
                restored: true,
            })
        }
        return { reviewList: list }
    }
    /* ---- Topic tools: selection, relocation and timers ---- */
    const TIMER_ACTIONS = ['close', 'reopen', 'unpin', 'list', 'unlist']
    /* A moved post takes its whole reply subtree, so no reply is left pointing into another thread. */
    function selection(t, postIds) {
        if (!Array.isArray(postIds) || !postIds.length || postIds.length > 100)
            invalid('Select 1–100 posts')
        const picked = new Set(),
            queue = [...postIds]
        while (queue.length) {
            const postId = queue.shift()
            if (picked.has(postId)) continue
            const st = one(F + 'ForumPostState', {
                communicationEventId: postId,
            })
            if (!st || st.rootCommEventId !== t.rootCommEventId)
                invalid('Selected posts must belong to this topic')
            if (postId === t.rootCommEventId)
                invalid('Move the whole topic with merge or a category change')
            picked.add(postId)
            if (picked.size > 1000) invalid('The selection is too large')
            for (const child of rows(
                F + 'ForumPostSearch',
                {
                    rootCommEventId: t.rootCommEventId,
                    parentCommEventId: postId,
                },
                1000,
            ))
                queue.push(child.communicationEventId)
        }
        return Array.from(picked)
            .map((postId) =>
                one(F + 'ForumPostState', { communicationEventId: postId }),
            )
            .sort((a, b) => Number(a.ordinal) - Number(b.ordinal))
    }
    function relocate(states, dest, destListId, newRootId) {
        const ids = new Set(states.map((s) => s.communicationEventId))
        let next = Number(dest.nextOrdinal || 1)
        const destRoot = dest.rootCommEventId,
            destEvent = one(E + 'CommunicationEvent', {
                communicationEventId: destRoot,
            })
        for (const st of states) {
            const postId = st.communicationEventId,
                ev = one(
                    E + 'CommunicationEvent',
                    { communicationEventId: postId },
                    true,
                ),
                isRoot = postId === newRootId
            update(ev, {
                rootCommEventId: isRoot ? null : destRoot,
                parentCommEventId: isRoot
                    ? null
                    : ids.has(ev.parentCommEventId)
                      ? ev.parentCommEventId
                      : destRoot,
                contactListId: destListId,
                subject: isRoot ? ev.subject : destEvent?.subject || ev.subject,
            })
            update(
                one(
                    F + 'ForumPostState',
                    { communicationEventId: postId },
                    true,
                ),
                {
                    rootCommEventId: destRoot,
                    ordinal: next++,
                },
            )
            for (const entity of [
                'ForumReaction',
                'ForumPoll',
                'ForumBookmark',
            ])
                find(F + entity, { communicationEventId: postId }).updateAll({
                    rootCommEventId: destRoot,
                })
            // Open reviews now sit in the destination audience; a claim made under the old one is released.
            for (const r of rows(
                F + 'ForumReviewItem',
                { siteId: dest.siteId, ...targetOf('post', postId) },
                100,
            ))
                update(
                    r,
                    ['FriPending', 'FriClaimed'].includes(r.statusId)
                        ? {
                              contactListId: destListId,
                              statusId: 'FriPending',
                              claimedByPartyId: null,
                              claimExpireDate: null,
                              revision: Number(r.revision) + 1,
                          }
                        : { contactListId: destListId },
                )
        }
        update(dest, { nextOrdinal: next })
    }
    /* Counters are derived again after a structural change; they never decide access. */
    function recount(t) {
        let visible = 0,
            reactions = 0,
            last = null
        for (const st of Array.from(
            find(F + 'ForumPostSearch', {
                rootCommEventId: t.rootCommEventId,
                statusId: 'FpsApproved',
            })
                .limit(20000)
                .list(),
        )) {
            // a staff post (an approved post whose event is internal) is not counted, as before the split (#32)
            if (core.postVisibility(st, st) !== 'approved') continue
            // nor is a state change of an issue or a merge request, which is no comment
            if (st.postKindCode !== 'event') visible++
            reactions += Number(st.reactionCount || 0)
            if (!last || millis(st.entryDate) > millis(last))
                last = st.entryDate
        }
        update(t, {
            visiblePostCount: visible,
            reactionCount: reactions,
            lastActivity: last || t.lastActivity,
            revision: Number(t.revision) + 1,
        })
    }
    function retireTopic(t, targetRoot) {
        for (const entity of [
            'ForumTopicTag',
            'ForumTopicUser',
            'ForumTopicTimer',
        ])
            find(F + entity, { rootCommEventId: t.rootCommEventId }).deleteAll()
        find(F + 'ForumDraft', {
            rootCommEventId: t.rootCommEventId,
        }).updateAll({
            rootCommEventId: targetRoot,
        })
        find(F + 'ForumPermalink', {
            targetRootCommEventId: t.rootCommEventId,
        }).updateAll({ targetRootCommEventId: targetRoot })
        // A root that was merged before and split out again has an old alias of its own; it is replaced.
        find(F + 'ForumPermalink', {
            oldRootCommEventId: t.rootCommEventId,
        }).deleteAll()
        find(F + 'ForumPermalink', {
            oldRootCommEventId: targetRoot,
        }).deleteAll()
        create(F + 'ForumPermalink', {
            oldRootCommEventId: t.rootCommEventId,
            siteId: t.siteId,
            targetRootCommEventId: targetRoot,
            createdDate: now(),
        })
        t.delete()
    }
    /* The destination of a move, split or merge, with the same audience confirmation a category move needs. */
    function destination(p, a) {
        if (p.action === 'split') {
            const target = p.targetContactListId
                ? category(p.targetContactListId, p.siteId)
                : a
            return { a: target, t: null }
        }
        if (
            !p.targetRootCommEventId ||
            p.targetRootCommEventId === p.rootCommEventId
        )
            invalid('Choose a different destination topic')
        const out = topic(p.targetRootCommEventId, p.siteId, true)
        return { a: out.a, t: out.t }
    }
    function checkAudience(p, a, target) {
        if (!target.canModerate)
            fail('Unauthorized', 'Destination moderator access required')
        if (target.category.contactListId === a.category.contactListId) return
        if (p.confirmAudience !== true)
            invalid('Review and confirm the destination audience')
        if (
            Number(p.expectedGeneration) !==
            audienceRevision(p.siteId, a, target)
        )
            fail('Conflict', 'Audience changed; preview the move again')
    }
    function restructure(p, t, event, a) {
        const root = one(F + 'ForumPostState', { communicationEventId: t.rootCommEventId })
        if (a.scopeOwnerOnly && root?.removedByCode === 'staff')
            fail(
                'Conflict',
                "The site's staff removed this topic: ask them to move, split or merge it",
            )
        const dest = destination(p, a)
        checkAudience(p, a, dest.a)
        const destListId = dest.a.category.contactListId
        if (p.action === 'merge') {
            const states = Array.from(
                find(F + 'ForumPostState', {
                    rootCommEventId: t.rootCommEventId,
                })
                    .orderBy('ordinal')
                    .limit(20000)
                    .list(),
            )
            relocate(states, dest.t, destListId, null)
            recount(dest.t)
            retireTopic(t, dest.t.rootCommEventId)
            return {
                rootCommEventId: dest.t.rootCommEventId,
                moved: states.length,
            }
        }
        const states = selection(t, p.postIds)
        if (
            t.acceptedAnswerId &&
            states.some((s) => s.communicationEventId === t.acceptedAnswerId)
        )
            update(t, { acceptedAnswerId: null })
        let target = dest.t
        if (p.action === 'split') {
            if (!p.title || p.title.length > 250)
                invalid('A title of at most 250 characters is required')
            const newRoot = states[0].communicationEventId
            update(
                one(
                    E + 'CommunicationEvent',
                    { communicationEventId: newRoot },
                    true,
                ),
                {
                    subject: p.title,
                },
            )
            target = create(F + 'ForumTopic', {
                rootCommEventId: newRoot,
                siteId: p.siteId,
                contactListId: destListId,
                kindCode: 'category',
                revision: 0,
                nextOrdinal: 1,
                visiblePostCount: 0,
                reactionCount: 0,
                lastActivity: now(),
                pinned: 'N',
                unlisted: 'N',
                slowIntervalSeconds: 0,
            })
            relocate(states, target, destListId, newRoot)
        } else relocate(states, target, destListId, null)
        recount(target)
        recount(t)
        return { rootCommEventId: target.rootCommEventId, moved: states.length }
    }
    function fireTimer(timerId) {
        const timer = one(F + 'ForumTopicTimer', { forumTopicTimerId: timerId }, true)
        if (!timer || timer.statusId !== 'FttPending') return { fired: false }
        const t = one(
            F + 'ForumTopic',
            { rootCommEventId: timer.rootCommEventId },
            true,
        )
        const end = (state, error) => {
            update(timer, {
                statusId: core.idOf('timerStatus', state),
                lastError: error || null,
            })
            return { fired: state === 'done', state }
        }
        // The scope is checked when the timer fires: a moved topic or a creator who lost moderation cancels it.
        if (!t || t.contactListId !== timer.contactListId)
            return end('cancelled', 'Topic moved or removed')
        if (t.kindCode === 'record')
            return end('cancelled', 'A record conversation has no timers')
        if (
            !categoryAccess(t.contactListId, timer.createdByPartyId)
                ?.canModerate
        )
            return end(
                'cancelled',
                'Timer creator no longer moderates this category',
            )
        const event = one(
            E + 'CommunicationEvent',
            { communicationEventId: t.rootCommEventId },
            true,
        )
        if (timer.actionCode === 'close' || timer.actionCode === 'reopen')
            update(event, {
                statusId:
                    timer.actionCode === 'close' ? 'CeResolved' : 'CeReceived',
            })
        else if (timer.actionCode === 'unpin') update(t, { pinned: 'N' })
        else update(t, { unlisted: timer.actionCode === 'unlist' ? 'Y' : 'N' })
        update(t, { revision: Number(t.revision) + 1 })
        systemAudit(
            t.siteId,
            t.contactListId,
            'topic',
            t.rootCommEventId,
            'timer-' + timer.actionCode,
            timer.reason,
            timer.createdByPartyId,
        )
        bump(t.siteId)
        return end('done')
    }
    function fireTimers() {
        let fired = 0,
            failed = 0
        for (const timer of Array.from(
            find(F + 'ForumTopicTimer', { statusId: 'FttPending' })
                .condition('dueDate', 'less-equals', now())
                .orderBy('dueDate,forumTopicTimerId')
                .limit(100)
                .list(),
        ))
            try {
                ec.service
                    .sync()
                    .requireNewTransaction(true)
                    .throwOnError(true)
                    .name(
                        'mantle.forum.ModerationWorkerServices.fire#TopicTimer',
                    )
                    .parameters({ timerId: timer.forumTopicTimerId })
                    .call()
                fired++
            } catch (e) {
                ec.message.clearErrors()
                failed++
                ec.logger.error(
                    'Forum topic timer ' +
                        timer.forumTopicTimerId +
                        ' failed: ' +
                        String(e?.message || e).split('\n')[0],
                )
            }
        return { fired, failed }
    }
    /* A report on a private post lets scoped staff see that post and one visible post on each side. Wider context needs a
       recorded escalation and a site owner's approval; every view of private evidence is audited. */
    function privateContext(r, st) {
        const detail = json(r.detail, {})
        const span = detail.escalation?.approvedBy ? 10 : 1
        const near = (op, order) =>
            Array.from(
                find(F + 'ForumPostSearch', {
                    rootCommEventId: st.rootCommEventId,
                    statusId: 'FpsApproved',
                })
                    .condition('ordinal', op, Number(st.ordinal))
                    .orderBy(order)
                    .limit(span)
                    .list(),
            )
        const context = [
            ...near('less', '-ordinal').reverse(),
            ...near('greater', 'ordinal'),
        ]
        systemAudit(
            r.siteId,
            null,
            'review',
            r.forumReviewItemId,
            'private-evidence-view',
            span > 1
                ? 'Escalated context'
                : 'Reported post with adjacent context',
            me(),
        )
        return context.map((v) => ({
            postId: v.communicationEventId,
            ordinal: Number(v.ordinal),
            body: core.memberHtml(v.body || '', r.siteId),
        }))
    }
    methods.escalateReview = (p) => {
        requireUser()
        site(p.siteId)
        const r = one(
            F + 'ForumReviewItem',
            { forumReviewItemId: p.reviewId, siteId: p.siteId },
            true,
        )
        if (!r || targetKind(r) !== 'post') missing()
        core.reviewStaff(p.siteId, r)
        // Escalation shows a private conversation's context to the site's owner: a record has none to show.
        if (core.reviewRecord(r)) core.notForRecord()
        if (!p.reason) invalid('A reason is required')
        const detail = json(r.detail, {})
        if (p.active === true) {
            // Approval is the site owner's, recorded separately from the request.
            site(p.siteId, true)
            if (!detail.escalation)
                fail('Conflict', 'No escalation was requested')
            // by another owner than the one who asked for it (SEC-PFS-83, the owner's decision of 2026-11-18)
            if (detail.escalation.requestedBy === me())
                fail(
                    'Unauthorized',
                    'Another site owner approves an escalation you asked for',
                )
            detail.escalation.approvedBy = me()
            detail.escalation.approvedAt = millis(now())
            detail.escalation.approvalReason = p.reason
        } else
            detail.escalation = {
                requestedBy: me(),
                requestedAt: millis(now()),
                reason: p.reason,
            }
        update(r, {
            detail: JSON.stringify(detail),
            revision: Number(r.revision) + 1,
        })
        audit(
            p.siteId,
            r.contactListId,
            'review',
            r.forumReviewItemId,
            p.active === true ? 'escalation-approved' : 'escalation-requested',
            p.reason,
            Number(r.revision) - 1,
            Number(r.revision),
        )
        return { revision: Number(r.revision), escalation: detail.escalation }
    }
    /* ---- Stage 2 email participation: routes, reply tokens and the inbound handler ---- */
    /* Policy revisions only grow, so their sum over the site and both category chains changes whenever either audience can. */
    function audienceRevision(siteId, source, target) {
        let total = Number(
            one(S + 'PublicSite', { siteId })?.policyRevision || 0,
        )
        for (const start of [source.category, target.category]) {
            const seen = new Set()
            for (let c = start; c && !seen.has(c.contactListId);) {
                seen.add(c.contactListId)
                total += Number(c.policyRevision || 0)
                c = c.parentContactListId
                    ? one(F + 'ForumCategory', {
                          contactListId: c.parentContactListId,
                      })
                    : null
            }
        }
        return total
    }
    return {
        onHeld: (decide) => {
            heldDecider = decide
        },
        recount,
        recomputeTrust,
        recomputeMemberTrust,
        classifyPosts,
        classifyPost,
        fireTimers,
        fireTimer,
    }
}
