// A Chinese locale shows a person's surname then given name, with a middle name joined by an interpunct. English keeps
// given name, middle name, surname. The stored parts are not rewritten, and an organization's name is unchanged.
// Run: ./moq test mr-mantle --spec PartyNames
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")

function named(locale, read) {
    const before = ec.user.locale
    ec.user.setLocale(locale)
    try {
        return read()
    } finally {
        ec.user.setLocale(before)
    }
}

spec({
    setupSpec() { login("john.doe") },
    setup() { ec.artifactExecution.disableAuthz() },
    cleanup() { ec.artifactExecution.enableAuthz() },
})

feature("a Chinese locale shows the surname then the given name", {
    when() {
        const plain = call("mantle.party.PartyServices.create#Person", {firstName: "伟", lastName: "张"}).partyId
        const withMiddle = call("mantle.party.PartyServices.create#Person", {
            firstName: "伟",
            middleName: "三",
            lastName: "张"
        }).partyId
        const org = call("mantle.party.PartyServices.create#Organization", {organizationName: "织名公司"}).partyId
        return named("zh", () => {
            const names = lib.partyNames([plain, withMiddle, org])
            return {
                plain: names[plain],
                withMiddle: names[withMiddle],
                org: names[org],
                regional: named("zh_CN", () => lib.personName("伟", "  ", "张")),
                script: named("zh-Hans", () => lib.personName("伟", null, "张"))
            }
        })
    },
    then(r) {
        r.plain == "张伟"
        r.withMiddle == "张·三·伟"
        r.org == "织名公司"
        r.regional == "张伟"
        r.script == "张伟"
    },
})

feature("English keeps the given name then the surname", {
    when() {
        const plain = call("mantle.party.PartyServices.create#Person", {firstName: "伟", lastName: "张"}).partyId
        const withMiddle = call("mantle.party.PartyServices.create#Person", {
            firstName: "伟",
            middleName: "三",
            lastName: "张"
        }).partyId
        return named("en", () => {
            const names = lib.partyNames([plain, withMiddle])
            return {plain: names[plain], withMiddle: names[withMiddle]}
        })
    },
    then(r) {
        r.plain == "伟 张"
        r.withMiddle == "伟 三 张"
    },
})
