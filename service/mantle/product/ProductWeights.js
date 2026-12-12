/* CC0 1.0 Universal plus Grant of Patent License. See LICENSE.md.
 * A product's weight for shipping (plans/Data-Model-Review.md, fault B4): its ProductUomDimension of ShippingWeight, else
 * of Weight (with no market segment), which the catalog services and screens write; else the legacy ProductDimension of
 * the same types, until the migration converts those rows (Data-Model-Review, section 12 #43). Carrier rating, package
 * weights and the Shop's checkout read it, so a weight entered through the catalog is the weight rated.
 */
const UOM_DIMENSION = "mantle.product.ProductUomDimension"
const LEGACY = "mantle.product.ProductDimension"
const TYPES = ["ShippingWeight", "Weight"]
const filled = row => row != null && row.value != null && String(row.value) !== ""

// {value, uomId} of a product's weight, or null when it has none.
function weightOf(productId) {
    if (!productId) return null
    for (const type of TYPES) {
        const found = Array.from(
            ec.entity
                .find(UOM_DIMENSION)
                .condition({productId, uomDimensionTypeId: type})
                .disableAuthz()
                .orderBy("productUomDimensionId")
                .list()
        ).find(row => !row.marketSegmentId && filled(row))
        if (found) return {value: found.value, uomId: found.uomId || null}
    }
    for (const type of TYPES) {
        const legacy = ec.entity.find(LEGACY).condition({productId, dimensionTypeId: type}).disableAuthz().useCache(true).one()
        if (filled(legacy)) return {value: legacy.value, uomId: legacy.valueUomId || null}
    }
    return null
}

;({weightOf})
