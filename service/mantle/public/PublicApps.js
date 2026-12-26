/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md.
 * The PASS apps a public site may mount (PublicSiteApp.appCode), the one list the authority keeps. An app with a target is
 * bound to a record of its own type (PublicSiteApp.targetId), which only an operator sets, since the app's pages read
 * that record's business data; its readiness service adds the app's checks to the site's. A new app registers here, in
 * PASS's Apps.js and the PASS runtime's <public-site> mounts (mr-pass docs/Deployment.md). root: the app may mount at
 * '/', a site's one root app; onePerSite: a site has at most one mount of it; core: the site's own four, which a save of
 * its mounts replaces as a set (Forum.js storeMounts), any other app's mount being changed only by a save that names it.
 */
const apps = {
    forum: { root: true, core: true },
    account: { core: true },
    members: { core: true },
    sites: { core: true },
    billing: {
        target: 'organization',
        readiness: 'mantle.account.PortalServices.check#AppReadiness',
        // Shop P6 (F6): the PASS Account hub's card of the app (AccountHub.js)
        accountCard: 'mantle.account.PortalServices.get#AccountCard',
    },
    supplier: {
        target: 'organization',
        readiness: 'mantle.account.PortalServices.check#AppReadiness',
    },
    // Customer Service's Support app (impl-customer-service P13, F56): its target the service organization
    support: {
        target: 'organization',
        readiness: 'mantle.request.CaseFeedbackServices.check#SupportAppReadiness',
        accountCard: 'mantle.request.SupportCaseServices.get#AccountCard',
    },
    // PASS Sales (IronStone impl-sales P13; design-sales §10.1): a seller's customer quotes (and orders, P17), its target the
    // selling organization; its card of the PASS Account hub is the customer's Quotes and orders
    sales: {
        target: 'organization',
        readiness: 'mantle.order.SalesPortalServices.check#SalesAppReadiness',
        accountCard: 'mantle.order.SalesPortalServices.get#AccountCard',
    },
    // PASS Marketing (IronStone impl-marketing P7, F24; design-marketing §13.1): public subscription to an organization's offered
    // lists and its confirmation, its target the organization; the Account Email preferences page carries its context
    marketing: {
        target: 'organization',
        readiness: 'mantle.marketing.MarketingPortalServices.check#MarketingAppReadiness',
    },
    // Shop (mr-pass impl-shop P1, F2, F34): its target the ProductStore it sells from; it may be a site's one root app in
    // place of Forum; a site has one Shop mount; its readiness is Commerce's store readiness (read only)
    shop: {
        target: 'productStore',
        root: true,
        onePerSite: true,
        readiness: 'mantle.product.StoreAdminServices.check#StoreReadiness',
        accountCard: 'mantle.party.ShopCustomerServices.get#AccountCard',
    },
    // Smithy (mr-pass plan/design-smithy.md §4.1): public git hosting, bound to no business record; it may be a site's
    // one root app, where a page's URL is also a clone address; a site has one Smithy mount. Its card of the PASS Account
    // hub is the account's Git access (SSH keys, access tokens) and its repositories (§11 GitAccess)
    smithy: {
        root: true,
        onePerSite: true,
        accountCard: 'mantle.smithy.SmithyServices.get#AccountCard',
        // what the forum asks of Smithy for the conversation of an issue (design-smithy §12.1): the scope module, and the
        // rows whose contactListId binds a category to a group or a repository
        scope: 'component://mr-mantle/service/mantle/smithy/SmithyScope.js',
        scopeEntities: ['mantle.smithy.SmithyGroup', 'mantle.smithy.SmithyRepository'],
    },
}
/* The framework's reserved first path segments (ec.web.reservedPaths: the host's own routes, the framework's screens and
 * its sign-in, token and asset paths, and the first segment of each servlet the conf declares, such as /search and PASS's
 * /trk), the one list of them; there with no request too. */
function frameworkPaths() {
    return Array.from(ec.web.reservedPaths, String)
}
/* The sub-paths the host uses of a segment it reserves only in part (ec.web.reservedSubPaths: ci/runner,
 * .well-known/caldav...), as [segment, sub-path...] in lower case. */
function subPaths() {
    return Array.from(ec.web.reservedSubPaths || [], (path) => String(path).toLowerCase().split('/').filter(Boolean))
}
/* Whether a path of a site (a page's route, a redirect's old path or target, a path destination) is the host's: its first
 * segment one the framework or an app reserves whole (reservedPaths without the segments reserved only in part, so a site
 * serves /.well-known/security.txt and /ci), or a sub-path the host uses of one of those (/ci/runner, /.well-known/caldav). */
function pagePathReserved(path) {
    const segments = String(path || '')
        .split(/[?#]/)[0]
        .split('/')
        .filter(Boolean)
        .map((segment) => segment.toLowerCase())
    if (!segments.length) return false
    const parts = subPaths()
    const partly = new Set(parts.map((sub) => sub[0]))
    const whole = frameworkPaths()
        .concat(APP_PATHS)
        .map((segment) => segment.toLowerCase())
        .filter((segment) => !partly.has(segment))
    if (whole.includes(segments[0])) return true
    return parts.some((sub) => sub.every((part, index) => segments[index] === part))
}
/* The first path segments no app mount, group, handle or other name that owns everything under it may take: the
 * framework's (frameworkPaths, ci and .well-known whole among them), and the apps' own words below. Forum.js storeMounts
 * checks mounts against it, SmithyCore.js the site's one name set. A page path is checked by pagePathReserved. */
const APP_PATHS = [
    // Commerce P14: the Shop mount's feed path (feeds/{feedKey}.{extension}, mr-pass resolve#Route), so a Shop at '/' keeps
    // it from another app's mount, a page route or a redirect
    'feeds',
]
/* Whether a target id names a record of the target type. */
const targets = {
    organization: (targetId) =>
        !!ec.entity
            .find('mantle.party.PartyRole')
            .condition({ partyId: targetId, roleTypeId: 'OrgInternal' })
            .disableAuthz()
            .one(),
    // a real store whose organization is internal (Shop)
    productStore: (targetId) => {
        const store = ec.entity
            .find('mantle.product.store.ProductStore')
            .condition({ productStoreId: targetId })
            .disableAuthz()
            .one()
        return !!store?.organizationPartyId && targets.organization(store.organizationPartyId)
    },
}
/* The organization a target is of: the store's, or the organization itself. */
const targetOrganization = (target, targetId) =>
    target === 'productStore'
        ? ec.entity
              .find('mantle.product.store.ProductStore')
              .condition({ productStoreId: targetId })
              .disableAuthz()
              .one()?.organizationPartyId || null
        : targetId
/* The enabled mount of an app on a site, with its base path ('' for '/'), or null. */
function mount(siteId, app) {
    const m = ec.entity
        .find('mantle.public.PublicSiteApp')
        .condition({ siteId, appCode: app })
        .disableAuthz()
        .list()
        .find((row) => row.disabled !== 'Y')
    return m
        ? {
              app,
              pathPrefix: m.pathPrefix,
              base: m.pathPrefix === '/' ? '' : m.pathPrefix,
              targetId: m.targetId || null,
          }
        : null
}
/* Whether a host row is a theme preview host (Commerce P5, F54): it serves only the preview render, never a page link. */
const isPreviewHost = (host) => host?.hostKindEnumId === 'PshkPreview'
/* The absolute address of an app's page on a site: its canonical host and the app's mount; null when either is missing
 * (a preview host is never one). */
function pageUrl(siteId, app, path) {
    const host = ec.entity
        .find('mantle.public.PublicSiteHost')
        .condition({ siteId, canonical: 'Y' })
        .disableAuthz()
        .one()
    const m = mount(siteId, app)
    if (!host || isPreviewHost(host) || !m) return null
    return 'https://' + host.hostname + m.base + path
}
/* The site of a customer's account, for the links of what the server tells its user (user-facade/account-notices@site-service):
 * the published one they signed in at last, else joined last, whose account pages have an address. Null for an account in a
 * user group, whose user signs in to this server's own applications, and for one of no site. */
function accountSite(userId) {
    const lib = ec.resource.script('component://framework/service/org/moqui/ScriptLib.js')
    const groups = lib.rows('moqui.security.UserGroupMember', { userId })
    if (groups.some((row) => row.userGroupId !== 'ALL_USERS' && lib.active(row))) return null
    const partyId = lib.one('moqui.security.UserAccount', { userId })?.partyId
    const signIns = lib
        .find('moqui.security.public.DelegatedSession', { userId })
        .condition('siteId', 'is-not-null', null)
        .orderBy('-createdDate')
        .limit(20)
        .list()
    const joined = partyId
        ? lib
              .find('mantle.public.PublicSiteParty', { partyId, statusId: 'PspActive' })
              .orderBy('-joinedDate')
              .limit(20)
              .list()
        : []
    for (const siteId of lib.unique([...Array.from(signIns), ...Array.from(joined)].map((row) => row.siteId))) {
        const site = lib.one('mantle.public.PublicSite', { siteId })
        const accountUrl = site?.statusId === 'PsiPublished' ? pageUrl(siteId, 'account', '/Settings') : null
        // the sign-in page has the form that mails a reset link; a theme that shows it alone does so by recover
        if (accountUrl) return { siteName: site.name, accountUrl, resetUrl: pageUrl(siteId, 'account', '/Login?recover=1') }
    }
    return null
}
/* The published sites with a canonical host whose enabled mount of an app targets a record, first by site id: the sites
 * a link to the record can be built on. */
function sitesFor(app, targetId) {
    return Array.from(
        ec.entity
            .find('mantle.public.PublicSiteApp')
            .condition({ appCode: app, targetId })
            .orderBy('siteId')
            .disableAuthz()
            .list(),
    )
        .filter((m) => m.disabled !== 'Y')
        .map((m) => m.siteId)
        .filter(
            (siteId) =>
                ec.entity
                    .find('mantle.public.PublicSite')
                    .condition({ siteId, statusId: 'PsiPublished' })
                    .disableAuthz()
                    .count() > 0 &&
                Array.from(
                    ec.entity
                        .find('mantle.public.PublicSiteHost')
                        .condition({ siteId, canonical: 'Y' })
                        .disableAuthz()
                        .list(),
                ).some((host) => !isPreviewHost(host)),
        )
}
;({
    apps,
    targets,
    targetOrganization,
    mount,
    pageUrl,
    accountSite,
    sitesFor,
    get reservedPaths() {
        return frameworkPaths().concat(APP_PATHS)
    },
    frameworkPaths,
    pagePathReserved,
    isPreviewHost,
})
