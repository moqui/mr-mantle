// A product's account mapping (ProductGlAccount, ProductCategoryGlAccount) answers an invoice line only with a row of the
// type of the account its item type posts to: a category's inventory mapping never takes a sales line's revenue, and a
// product's own revenue mapping comes before its category's (plans/Data-Model-Review.md, fault B1). The type is in the
// key of both entities; get#InvoiceItemGlAccount once took the first row of any type. Spec-local organization, product
// and category. Run: ./moq test mr-mantle --spec ProductAccountMapping
const settle = () => ec.resource.script("component://mr-mantle/test/account/AccountingSettlementFixtures.js")
const PRODUCT = "SPEC_PAM_PRODUCT"
const CATEGORY = "SPEC_PAM_CATEGORY"
let f
const make = (entity, values) => ec.entity.makeValue(entity).setAll(values).createOrUpdate()
const accountOf = direction =>
    ec.service
        .sync()
        .name("mantle.ledger.InvoiceAutoPostServices.get#InvoiceItemGlAccount")
        .parameters({organizationPartyId: f.org, itemTypeEnumId: "ItemProduct", productId: PRODUCT, direction})
        .call().glAccountId

spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        f = settle().fixtures("SPEC_PAM")
        make("mantle.product.Product", {productId: PRODUCT, productTypeEnumId: "PtAsset", productName: "Spec mapped product"})
        make("mantle.product.category.ProductCategory", {productCategoryId: CATEGORY, categoryName: "Spec mapped category"})
        make("mantle.product.category.ProductCategoryMember", {
            productCategoryId: CATEGORY,
            productId: PRODUCT,
            fromDate: ec.user.nowTimestamp
        })
        // the organization's own item type accounts: a sale to 411000000 (GatSales), a purchase to 149000000
        make("mantle.ledger.config.ItemTypeGlAccount", {
            itemTypeEnumId: "ItemProduct",
            organizationPartyId: f.org,
            direction: "O",
            glAccountId: "411000000"
        })
        make("mantle.ledger.config.ItemTypeGlAccount", {
            itemTypeEnumId: "ItemProduct",
            organizationPartyId: f.org,
            direction: "I",
            glAccountId: "149000000"
        })
        // the category's inventory mapping (as the demo's ORG_ZIZI_RETAIL row)
        make("mantle.ledger.config.ProductCategoryGlAccount", {
            productCategoryId: CATEGORY,
            organizationPartyId: f.org,
            glAccountTypeEnumId: "GatInventory",
            glAccountId: "141300000"
        })
    },
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        login("john.doe")
    }
})

feature("a sales line posts to its item type's account, not to a category's inventory mapping", {
    when() {
        const beforeOwn = accountOf("O")
        // the product's own mapping of the sales type, and the category's, which the product's comes before
        make("mantle.ledger.config.ProductCategoryGlAccount", {
            productCategoryId: CATEGORY,
            organizationPartyId: f.org,
            glAccountTypeEnumId: "GatSales",
            glAccountId: "412000000"
        })
        const category = accountOf("O")
        make("mantle.ledger.config.ProductGlAccount", {
            productId: PRODUCT,
            organizationPartyId: f.org,
            glAccountTypeEnumId: "GatSales",
            glAccountId: "413000000"
        })
        return {beforeOwn, category, own: accountOf("O")}
    },
    then({beforeOwn, category, own}) {
        beforeOwn == "411000000"
        category == "412000000"
        own == "413000000"
    }
})
