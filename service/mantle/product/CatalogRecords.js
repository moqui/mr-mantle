// Catalog record writers enforce native permissions and owner scope for every caller.
const P = "mantle.product.",
    policy = () => ec.resource.script("component://mr-mantle/service/mantle/product/CatalogPolicy.js")
// the associations the catalog row writer keeps: substitutes, the spare parts of an equipment model, and the merchandising
// relations (accessory, add-on, cross-, up- and down-sell, requires, incompatible and the like), which carry no structure.
// A variant, a BOM, a kit component, packaging, a configuration and the manufacturing links have editors of their own.
const substituteAndPartTypes = ["PatEquivalent", "PatReplacement", "PatSparePart"]
const merchandisingTypes = [
    "PatAccessory",
    "PatAddOn",
    "PatAlsoBought",
    "PatCrossSell",
    "PatDownSell",
    "PatUpsell",
    "PatIncompatible",
    "PatRequires",
    "PatRefurbished",
    "PatRepairService",
    "PatRevision"
]
const rowAssocTypes = substituteAndPartTypes.concat(merchandisingTypes)
// What a removed row would leave pointing at nothing: a meter or a maintenance default in use is ended by its product's
// change, not removed
const rowUses = {
    meter: [
        [P + "maintenance.ProductMaintenance", "intervalProductMeterId"],
        [P + "maintenance.AssetMeter", "productMeterId"],
        [P + "maintenance.AssetMaintenance", "intervalProductMeterId"],
        ["mantle.work.maintenance.MaintenanceScheduleTerm", "productMeterId"],
        ["mantle.work.measurement.Measurement", "productMeterId"]
    ],
    maintenance: [
        [P + "maintenance.AssetMaintenance", "productMaintenanceId"],
        ["mantle.work.maintenance.MaintenanceSchedule", "productMaintenanceId"]
    ]
}
// store#CatalogRow operation delete: a product's identification, other identification, unit dimension, meter or maintenance
// default removed, with the product's catalog edit authority, the row on that product, and the reason in the audit log; a
// meter or maintenance default only of equipment and only when nothing uses it (ROW_USED)
function deleteRow(p, product) {
    const why = p.changeReason || "Catalog row removed"
    let entity, keys
    if (p.kind === "identifier") {
        entity = P + "ProductIdentification"
        keys = {productId: p.productId, productIdTypeEnumId: p.productIdTypeEnumId}
    } else if (p.kind === "otherIdentifier") {
        entity = P + "ProductOtherIdentification"
        keys = {productOtherIdentId: p.productOtherIdentId}
    } else if (["dimension", "meter", "maintenance"].includes(p.kind)) {
        entity = kinds[p.kind].entity
        keys = {[kinds[p.kind].id]: p[kinds[p.kind].id]}
    } else throw new Error("A " + p.kind + " row ends by its thru date")
    if (Object.values(keys).some(v => v == null || v === "")) throw new Error("ROW_UNAVAILABLE: Row is not on this product")
    const old = one(entity, keys)
    if (!old || old.productId !== p.productId) throw new Error("ROW_UNAVAILABLE: Row is not on this product")
    if (["meter", "maintenance"].includes(p.kind)) {
        if (product.assetTypeEnumId !== "AstTpEquipment") throw new Error("Equipment templates require an equipment product")
        const id = keys[kinds[p.kind].id]
        for (const [use, field] of rowUses[p.kind])
            if (find(use, {[field]: id}).count())
                throw new Error("ROW_USED: This " + p.kind + " is used by " + use + " and stays")
    }
    const before = map(old)
    call("delete#" + entity, keys)
    ec.resource.script("component://mr-mantle/service/mantle/product/MethodPolicy.js").recordAudit(
        entity,
        keys,
        Object.keys(before).filter(k => !["lastUpdatedStamp"].includes(k) && !(k in keys)),
        before,
        {},
        why
    )
    return {productId: p.productId}
}
const find = (n, p = {}) => policy().find(n, p),
    one = (n, p) => policy().one(n, p),
    list = (n, p = {}) => policy().rows(n, p),
    map = r => policy().map(r),
    ms = v => policy().ms(v),
    fields = (p, n) => policy().pick(p, n.split(","))
const call = (n, p = {}) => policy().call(n, p)
const entityLib = () => ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
function access() {
    const s = policy().scope({}, "edit")
    return Object.assign({}, s, {capabilities: {catalogEdit: s.edit, systemAdmin: s.systemAdmin}})
}
function record(id, need = "read", entity = P + "Product") {
    const s = policy().scope({}, need === "catalogEdit" ? "edit" : "read")
    if (entity === P + "Product") return policy().product(id, s, need === "catalogEdit")
    if (![P + "category.ProductCategory", P + "feature.ProductFeature"].includes(entity))
        throw new Error("Unknown catalog record type")
    const key = entity.endsWith("ProductCategory") ? "productCategoryId" : "productFeatureId",
        r = one(entity, {[key]: id})
    if (!r || (!s.systemAdmin && !s.ownerPartyIds.includes(r.ownerPartyId || "_NA_")))
        throw new Error("Catalog record is not available")
    return r
}
function settings(p) {
    const at = p.asOfDate || ec.user.nowTimestamp,
        row = list(P + "ProductCatalogSetting", {organizationPartyId: p.organizationPartyId})
            .filter(r => policy().active(r, at))
            .sort((a, b) => ms(b.fromDate) - ms(a.fromDate))[0],
        out = Object.assign({}, defaults)
    // the defaults of an organization with no policy row are CatalogSettings.js's
    if (!row)
        Object.assign(
            out,
            ec.resource
                .script("component://mr-mantle/service/mantle/product/CatalogSettings.js")
                .catalogPolicy(null, p.organizationPartyId)
        )
    else for (const key of Object.keys(defaults)) if (row[key] != null) out[key] = row[key]
    return {settings: out}
}
const masterFields =
    "productName,pseudoId,description,comments,productTypeEnumId,productClassEnumId,assetTypeEnumId,assetClassEnumId,amountUomId,amountFixed,amountRequire,salesAllowed,purchaseAllowed,salesIntroductionDate,salesDiscontinuationDate,salesDiscWhenNotAvail,supportDiscontinuationDate,requireInventory,chargeShipping,taxable,returnable,originGeoId,storageTypeEnumId,signatureRequiredEnumId,shippingInsuranceReqd"
const defaults = {
    defaultProductTypeEnumId: "PtAsset",
    defaultAmountUomId: "OTH_ea",
    defaultCurrencyUomId: "USD",
    requiredFields: ["productName", "productTypeEnumId", "amountUomId"],
    allowCostSelfApproval: false,
    variantsEnabled: true,
    packagingEnabled: true,
    priceListsEnabled: true,
    idPolicy: "internal"
}
function prepareProduct(p) {
    const a = access(),
        oldRow = p.productId ? find(P + "Product", {productId: p.productId}).one() : null,
        old = oldRow ? map(oldRow) : null
    if (old) record(p.productId, "catalogEdit")
    if (p.createOnly && old) throw new Error("Product ID is already in use")
    if (old && p.expectedLastUpdatedStamp && ms(p.expectedLastUpdatedStamp) !== ms(old.lastUpdatedStamp))
        throw new Error("Product changed; reload before saving")
    let owner = old?.ownerPartyId || p.ownerPartyId || a.activeOrganizationPartyId || a.organizationPartyIds[0]
    if (
        !a.capabilities.catalogEdit ||
        !owner ||
        (owner === "_NA_" ? !a.capabilities.systemAdmin : !a.capabilities.systemAdmin && !a.organizationPartyIds.includes(owner))
    )
        throw new Error("Catalog editor authority over the owner is required")
    if (old) record(p.productId, "catalogEdit")
    if (p.ownerPartyId && old && p.ownerPartyId !== old.ownerPartyId)
        throw new Error("Changing a product owner requires a separate migration")
    const cfg = owner === "_NA_" ? defaults : settings({organizationPartyId: owner}).settings
    const data = Object.assign(
        {},
        old || {productTypeEnumId: cfg.defaultProductTypeEnumId, amountUomId: cfg.defaultAmountUomId},
        fields(p, masterFields),
        {ownerPartyId: owner}
    )
    if (one("moqui.basic.Enumeration", {enumId: data.productTypeEnumId})?.enumTypeId !== "ProductType")
        throw new Error("Choose a valid product type")
    if (data.amountUomId && one("moqui.basic.Uom", {uomId: data.amountUomId})?.uomTypeEnumId === "UT_CURRENCY_MEASURE")
        throw new Error("A stock unit cannot be a currency")
    if (!String(data.productName || "").trim()) throw new Error("Product name is required")
    if (p.productId && !/^[A-Za-z0-9_.-]{1,40}$/.test(p.productId))
        throw new Error("Product ID must contain 1–40 letters, numbers, dots, dashes or underscores")
    for (const key of [
        "salesAllowed",
        "purchaseAllowed",
        "salesDiscWhenNotAvail",
        "amountRequire",
        "requireInventory",
        "chargeShipping",
        "taxable",
        "returnable",
        "shippingInsuranceReqd"
    ])
        if (data[key] != null && !["Y", "N"].includes(data[key])) throw new Error("Choose Yes or No for " + key)
    if (data.storageTypeEnumId && one("moqui.basic.Enumeration", {enumId: data.storageTypeEnumId})?.enumTypeId !== "StorageType")
        throw new Error("Choose a valid storage type")
    if (
        data.signatureRequiredEnumId &&
        one("moqui.basic.Enumeration", {enumId: data.signatureRequiredEnumId})?.enumTypeId !== "SignatureRequired"
    )
        throw new Error("Choose a valid signature requirement")
    if (old && ["productTypeEnumId", "amountUomId"].some(k => data[k] !== old[k])) {
        if (
            old.statusId !== "PrdDraft" ||
            ["mantle.order.OrderItem", "mantle.product.asset.Asset", "mantle.account.invoice.InvoiceItem"].some(
                entity => find(entity, {productId: p.productId}).count() > 0
            )
        )
            throw new Error("Change type or stock unit only on an unused draft")
    }
    if (!old && cfg.idPolicy === "manual" && !p.productId) throw new Error("This organization requires a manual product ID")
    const save = fields(data, masterFields)
    Object.assign(save, {ownerPartyId: owner, productId: p.productId})
    if (!old) save.statusId = "PrdDraft"
    return {
        parameters: Object.assign({}, save, {createOnly: p.createOnly, expectedLastUpdatedStamp: old?.lastUpdatedStamp}),
        before: old,
        catalogPolicy: cfg
    }
}
function storeProduct(p) {
    access()
    if (p.productId)
        find(P + "Product", {productId: p.productId})
            .forUpdate(true)
            .one()
    const prepared = prepareProduct(p),
        old = prepared.before
    // a new product with an operation key: a repeat of the same request by the same user answers the first and makes none
    const {productName, productTypeEnumId, ownerPartyId} = prepared.parameters
    const operation =
        !old && p.operationKey
            ? entityLib().operation(p, "ProductCreate", null, {
                  productName: productName ?? null,
                  productTypeEnumId: productTypeEnumId ?? null,
                  ownerPartyId: ownerPartyId ?? null
              })
            : null
    if (operation?.old) return entityLib().previous(operation)
    const out = call(
        (old ? "update#" : "create#") + P + "Product",
        fields(prepared.parameters, masterFields + ",ownerPartyId,productId,statusId")
    )
    const productId = old?.productId || out.productId
    if (operation) entityLib().complete(operation, P + "Product", productId, {productId})
    return {productId, alreadyApplied: false}
}

const kinds = {
    category: {
        entity: P + "category.ProductCategoryMember",
        names: "productCategoryId,fromDate,thruDate,sequenceNum,comments,quantity"
    },
    feature: {
        entity: P + "feature.ProductFeatureAppl",
        names: "productFeatureId,fromDate,thruDate,applTypeEnumId,amount,recurringAmount,sequenceNum"
    },
    dimension: {
        entity: P + "ProductUomDimension",
        names: "productUomDimensionId,uomDimensionTypeId,marketSegmentId,value,uomId",
        id: "productUomDimensionId"
    },
    party: {
        entity: P + "ProductParty",
        names: "partyId,roleTypeId,fromDate,thruDate,otherPartyItemId,otherPartyItemName,comments,sequenceNum"
    },
    association: {
        entity: P + "ProductAssoc",
        names: "toProductId,productAssocTypeEnumId,fromDate,thruDate,quantity,reason,sequenceNum"
    },
    meter: {
        entity: P + "maintenance.ProductMeter",
        names: "productMeterId,productMeterTypeId,meterUomId,meterName",
        id: "productMeterId"
    },
    maintenance: {
        entity: P + "maintenance.ProductMaintenance",
        names: "productMaintenanceId,maintenanceTypeEnumId,description,comments,templateWorkEffortId,intervalQuantity,intervalProductMeterId,intervalUomId,repeatCount",
        id: "productMaintenanceId"
    }
}
// A maintenance default's work template (impl-maintenance P6, an owner contract with Maintenance): a maintenance procedure the
// process applicability check admits for the model (not retired, of the model or of any). Empty is no template.
function maintenanceTemplate(data) {
    const templateId = String(data.templateWorkEffortId || "").trim()
    if (!templateId) return
    const checked = ec.service
        .sync()
        .name("mantle.work.ProcessServices.check#ProcessApplicability")
        .parameters({templateWorkEffortId: templateId, productId: data.productId})
        .disableAuthz()
        .call()
    if (!checked?.applicable)
        throw new Error("Work template " + templateId + " cannot be used: " + (checked?.message || "not a maintenance procedure"))
}
function storeRow(p) {
    const product = record(p.productId, "catalogEdit")
    if (p.operation === "delete") return deleteRow(p, product)
    if (["category", "feature"].includes(p.kind) && !p.operation) {
        find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).forUpdate(true).one()
        find(P + "Product", {productId: p.productId})
            .forUpdate(true)
            .one()
        const prepared = prepareRow(p),
            result = call("store#" + prepared.recordEntityName, prepared.parameters),
            target = p.kind === "category" ? "productCategoryId" : "productFeatureId",
            before =
                prepared.beforeRows.find(
                    r => r[target] === prepared.parameters[target] && ms(r.fromDate) === ms(prepared.parameters.fromDate)
                ) || {},
            keys = {productId: p.productId, [target]: prepared.parameters[target], fromDate: prepared.parameters.fromDate}
        ec.resource
            .script("component://mr-mantle/service/mantle/product/MethodPolicy.js")
            .recordAudit(
                prepared.recordEntityName,
                keys,
                kinds[p.kind].names.split(","),
                before,
                Object.assign({}, before, prepared.parameters),
                p.changeReason || "Catalog assignment"
            )
        return result
    }
    if (p.kind === "identifier" || p.kind === "otherIdentifier")
        return call(
            "mantle.product.ProductServices.store#ProductIdentifier",
            Object.assign(fields(p, "productId,productIdTypeEnumId,idValue,productOtherIdentId,productStoreId,marketSegmentId"), {
                other: p.kind === "otherIdentifier"
            }),
            true
        )
    if (p.kind === "kit") {
        record(p.toProductId)
        return call(
            "mantle.product.ProductServices.store#KitComponent",
            fields(p, "productId,toProductId,fromDate,thruDate,quantity,sequenceNum"),
            true
        )
    }
    const spec = Object.prototype.hasOwnProperty.call(kinds, p.kind) ? kinds[p.kind] : null
    if (!spec) throw new Error("Unknown catalog row kind")
    const data = Object.assign(fields(p, spec.names), {productId: p.productId})
    if ("fromDate" in p || spec.names.includes("fromDate")) data.fromDate = p.fromDate || ec.user.nowTimestamp
    if (ms(data.thruDate) != null && ms(data.thruDate) <= ms(data.fromDate))
        throw new Error("End must follow start; use End now on an existing row")
    if (spec.id && data[spec.id]) {
        const old = one(spec.entity, {[spec.id]: data[spec.id]})
        if (!old || old.productId !== p.productId) throw new Error("Row is not on this product")
    }
    if (p.kind === "category") {
        find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).forUpdate(true).one()
        record(data.productCategoryId, "read", P + "category.ProductCategory")
    }
    if (p.kind === "feature") {
        find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).forUpdate(true).one()
        const lockedProduct = find(P + "Product", {productId: p.productId})
            .forUpdate(true)
            .one()
        record(data.productFeatureId, "read", P + "feature.ProductFeature")
        const old = one(spec.entity, {productId: p.productId, productFeatureId: data.productFeatureId, fromDate: data.fromDate})
        if (
            (old?.applTypeEnumId === "PfatDistinguishing" || data.applTypeEnumId === "PfatDistinguishing") &&
            (lockedProduct.statusId || "PrdActive") !== "PrdDraft"
        )
            throw new Error("Distinguishing feature identity is fixed on a used or active variant")
    }
    if (p.kind === "association") {
        // a substitute, or a spare part an equipment model uses in its maintenance (PatSparePart, impl-maintenance P2)
        if (!rowAssocTypes.includes(data.productAssocTypeEnumId))
            throw new Error("Use the dedicated kit, variant, BOM or packaging editor for this association")
        record(data.toProductId)
        if (data.toProductId === p.productId) throw new Error("A product cannot substitute for itself")
    }
    if (p.kind === "party") {
        const party = one("mantle.party.Party", {partyId: data.partyId}),
            a = access()
        if (
            !party ||
            (party.privateOwnerUserId && party.privateOwnerUserId !== ec.user.userId) ||
            (!a.capabilities.systemAdmin &&
                !a.ownerPartyIds.includes(party.ownerPartyId) &&
                !a.organizationPartyIds.includes(party.partyId))
        )
            throw new Error("Party is not available")
        if (!["Customer", "Manufacturer", "Distributor"].includes(data.roleTypeId)) throw new Error("Choose a catalog party role")
    }
    if (p.kind === "dimension") {
        const unit = one("moqui.basic.Uom", {uomId: data.uomId}),
            type = one("moqui.basic.UomDimensionType", {uomDimensionTypeId: data.uomDimensionTypeId})
        const standard = type?.defaultUomId ? one("moqui.basic.Uom", {uomId: type.defaultUomId}) : null
        if (
            !unit ||
            !type ||
            unit.uomTypeEnumId === "UT_CURRENCY_MEASURE" ||
            ((type.uomTypeEnumId || standard?.uomTypeEnumId) &&
                unit.uomTypeEnumId !== (type.uomTypeEnumId || standard?.uomTypeEnumId)) ||
            toDecimal(data.value || 0).compare(0) < 0
        )
            throw new Error("Dimension value and unit do not match its type")
    }
    if (["meter", "maintenance"].includes(p.kind)) {
        if (product.assetTypeEnumId !== "AstTpEquipment") throw new Error("Equipment templates require an equipment product")
        if (p.kind === "maintenance" && toDecimal(data.intervalQuantity || 0).compare(0) <= 0)
            throw new Error("Maintenance interval must be positive")
        if (p.kind === "maintenance") maintenanceTemplate(data)
        if (
            data.intervalProductMeterId &&
            one(P + "maintenance.ProductMeter", {productMeterId: data.intervalProductMeterId})?.productId !== p.productId
        )
            throw new Error("Maintenance meter is not on this product")
    }
    if (p.operation === "expire") {
        const keys = Object.keys(ec.entity.makeValue(spec.entity).getPrimaryKeys())
        const old = one(spec.entity, fields(data, keys.join(",")))
        if (!old || old.productId !== p.productId || !spec.names.includes("thruDate"))
            throw new Error("Dated row is not on this product")
        const end = ec.user.nowTimestamp
        if (ms(old.fromDate) >= ms(end)) throw new Error("Future row must be rescheduled rather than end-dated before its start")
        return call("update#" + spec.entity, Object.assign(fields(data, keys.join(",")), {thruDate: end}), true)
    }
    return call((spec.id && !data[spec.id] ? "create#" : "store#") + spec.entity, data, true)
}
function prepareRow(p) {
    if (!["category", "feature"].includes(p.kind) || p.operation)
        throw new Error("Only category and feature assignments are previewed here")
    const product = record(p.productId, "catalogEdit")
    if (p.kind === "identifier" || p.kind === "otherIdentifier")
        return call(
            "mantle.product.ProductServices.store#ProductIdentifier",
            Object.assign(fields(p, "productId,productIdTypeEnumId,idValue,productOtherIdentId,productStoreId,marketSegmentId"), {
                other: p.kind === "otherIdentifier"
            }),
            true
        )
    if (p.kind === "kit") {
        record(p.toProductId)
        return call(
            "mantle.product.ProductServices.store#KitComponent",
            fields(p, "productId,toProductId,fromDate,thruDate,quantity,sequenceNum"),
            true
        )
    }
    const spec = Object.prototype.hasOwnProperty.call(kinds, p.kind) ? kinds[p.kind] : null
    if (!spec) throw new Error("Unknown catalog row kind")
    const data = Object.assign(fields(p, spec.names), {productId: p.productId})
    if ("fromDate" in p || spec.names.includes("fromDate")) data.fromDate = p.fromDate || ec.user.nowTimestamp
    if (ms(data.thruDate) != null && ms(data.thruDate) <= ms(data.fromDate))
        throw new Error("End must follow start; use End now on an existing row")
    if (spec.id && data[spec.id]) {
        const old = one(spec.entity, {[spec.id]: data[spec.id]})
        if (!old || old.productId !== p.productId) throw new Error("Row is not on this product")
    }
    if (p.kind === "category") {
        find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).one()
        record(data.productCategoryId, "read", P + "category.ProductCategory")
    }
    if (p.kind === "feature") {
        find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).one()
        const lockedProduct = find(P + "Product", {productId: p.productId}).one()
        record(data.productFeatureId, "read", P + "feature.ProductFeature")
        const old = one(spec.entity, {productId: p.productId, productFeatureId: data.productFeatureId, fromDate: data.fromDate})
        if (
            (old?.applTypeEnumId === "PfatDistinguishing" || data.applTypeEnumId === "PfatDistinguishing") &&
            (lockedProduct.statusId || "PrdActive") !== "PrdDraft"
        )
            throw new Error("Distinguishing feature identity is fixed on a used or active variant")
    }
    if (p.kind === "association") {
        // a substitute, or a spare part an equipment model uses in its maintenance (PatSparePart, impl-maintenance P2)
        if (!rowAssocTypes.includes(data.productAssocTypeEnumId))
            throw new Error("Use the dedicated kit, variant, BOM or packaging editor for this association")
        record(data.toProductId)
        if (data.toProductId === p.productId) throw new Error("A product cannot substitute for itself")
    }
    if (p.kind === "party") {
        const party = one("mantle.party.Party", {partyId: data.partyId}),
            a = access()
        if (
            !party ||
            (party.privateOwnerUserId && party.privateOwnerUserId !== ec.user.userId) ||
            (!a.capabilities.systemAdmin &&
                !a.ownerPartyIds.includes(party.ownerPartyId) &&
                !a.organizationPartyIds.includes(party.partyId))
        )
            throw new Error("Party is not available")
        if (!["Customer", "Manufacturer", "Distributor"].includes(data.roleTypeId)) throw new Error("Choose a catalog party role")
    }
    if (p.kind === "dimension") {
        const unit = one("moqui.basic.Uom", {uomId: data.uomId}),
            type = one("moqui.basic.UomDimensionType", {uomDimensionTypeId: data.uomDimensionTypeId})
        const standard = type?.defaultUomId ? one("moqui.basic.Uom", {uomId: type.defaultUomId}) : null
        if (
            !unit ||
            !type ||
            unit.uomTypeEnumId === "UT_CURRENCY_MEASURE" ||
            ((type.uomTypeEnumId || standard?.uomTypeEnumId) &&
                unit.uomTypeEnumId !== (type.uomTypeEnumId || standard?.uomTypeEnumId)) ||
            toDecimal(data.value || 0).compare(0) < 0
        )
            throw new Error("Dimension value and unit do not match its type")
    }
    if (["meter", "maintenance"].includes(p.kind)) {
        if (product.assetTypeEnumId !== "AstTpEquipment") throw new Error("Equipment templates require an equipment product")
        if (p.kind === "maintenance" && toDecimal(data.intervalQuantity || 0).compare(0) <= 0)
            throw new Error("Maintenance interval must be positive")
        if (p.kind === "maintenance") maintenanceTemplate(data)
        if (
            data.intervalProductMeterId &&
            one(P + "maintenance.ProductMeter", {productMeterId: data.intervalProductMeterId})?.productId !== p.productId
        )
            throw new Error("Maintenance meter is not on this product")
    }
    if (p.operation === "expire") {
        const keys = Object.keys(ec.entity.makeValue(spec.entity).getPrimaryKeys())
        const old = one(spec.entity, fields(data, keys.join(",")))
        if (!old || old.productId !== p.productId || !spec.names.includes("thruDate"))
            throw new Error("Dated row is not on this product")
        const end = ec.user.nowTimestamp
        if (ms(old.fromDate) >= ms(end)) throw new Error("Future row must be rescheduled rather than end-dated before its start")
        return call("update#" + spec.entity, Object.assign(fields(data, keys.join(",")), {thruDate: end}), true)
    }
    if (p.kind === "feature") {
        data.applTypeEnumId = data.applTypeEnumId || "PfatStandard"
        if (one("moqui.basic.Enumeration", {enumId: data.applTypeEnumId})?.enumTypeId !== "ProductFeatureApplType")
            throw new Error("Choose a feature application type")
    }
    const target = p.kind === "category" ? "productCategoryId" : "productFeatureId",
        beforeRows = list(spec.entity, {productId: p.productId}).map(map)
    for (const row of beforeRows)
        if (
            row[target] === data[target] &&
            ms(row.fromDate) !== ms(data.fromDate) &&
            Math.max(ms(row.fromDate) ?? -Infinity, ms(data.fromDate) ?? -Infinity) <
                Math.min(ms(row.thruDate) ?? Infinity, ms(data.thruDate) ?? Infinity)
        )
            throw new Error("Assignment overlaps a dated row; use its key or end it first")
    return {parameters: data, beforeRows, recordEntityName: spec.entity, product: map(product)}
}

function ensureRow(p) {
    if (!["category", "feature"].includes(p.kind)) throw new Error("Choose a category or feature assignment")
    record(p.productId, "catalogEdit")
    find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).forUpdate(true).one()
    find(P + "Product", {productId: p.productId})
        .forUpdate(true)
        .one()
    const spec = kinds[p.kind],
        key = p.kind === "category" ? "productCategoryId" : "productFeatureId"
    record(p[key], "read", p.kind === "category" ? P + "category.ProductCategory" : P + "feature.ProductFeature")
    const current = list(spec.entity, {productId: p.productId, [key]: p[key]}).filter(r =>
        policy().active(r, p.fromDate || ec.user.nowTimestamp)
    )
    if (current.length > 1) throw new Error("Several dated assignment rows apply; review them first")
    if (current.length) {
        if (p.kind === "feature" && p.applTypeEnumId && current[0].applTypeEnumId !== p.applTypeEnumId)
            throw new Error("Existing feature assignment has another application type")
        return {productId: p.productId, fromDate: current[0].fromDate}
    }
    return storeRow(p)
}
// The product lifecycle (moved from IronStone BOSS, MR-Upgrade §6.14). A product with no status is Active, or Discontinued
// once its sales discontinuation date has passed; a draft is activated only when the catalog checks find no error.
const lifecycleMoves = {
    PrdDraft: ["PrdActive"],
    PrdActive: ["PrdDiscontinued"],
    PrdDiscontinued: ["PrdActive", "PrdObsolete"],
    PrdObsolete: []
}
const activationChecks = ["requiredFields", "identifiers", "conversions", "kitCycles"]
function effectiveStatus(product) {
    if (product.statusId) return product.statusId
    const ended = ms(product.salesDiscontinuationDate)
    return ended != null && ended <= ms(ec.user.nowTimestamp) ? "PrdDiscontinued" : "PrdActive"
}
function lockProduct(productId) {
    find("moqui.basic.EnumerationType", {enumTypeId: "ProductFeatureType"}).forUpdate(true).one()
    return find(P + "Product", {productId})
        .forUpdate(true)
        .one()
}
function transitionStatus(p) {
    record(p.productId, "catalogEdit")
    lockProduct(p.productId)
    const before = effectiveStatus(one(P + "Product", {productId: p.productId}))
    if (p.expectedStatusId && p.expectedStatusId !== before) throw new Error("Product status changed; reload before moving it")
    if (!(lifecycleMoves[before] || []).includes(p.statusId))
        throw new Error("Product status transition " + before + " → " + p.statusId + " is not allowed")
    if (p.statusId === "PrdActive") {
        const checked = call("mantle.product.CatalogCheckServices.validate#Catalog", {
            productIds: [p.productId],
            includeInactive: true,
            checkIds: activationChecks
        })
        const failures = Array.from(checked.issueRows || []).filter(row => row.severity === "error")
        if (failures.length) throw new Error("Cannot activate product: " + failures.map(row => row.evidence).join("; "))
    }
    call("update#" + P + "Product", {productId: p.productId, statusId: p.statusId})
    return {productId: p.productId, statusId: p.statusId}
}
// A draft nothing uses: no order, invoice, shipment, asset, production, request or agreement line, and no association either
// way. Its own rows go with it.
const productUses = [
    "mantle.order.OrderItem",
    "mantle.account.invoice.InvoiceItem",
    "mantle.shipment.ShipmentItem",
    "mantle.product.asset.Asset",
    "mantle.work.effort.WorkEffortProduct",
    "mantle.request.RequestItem",
    "mantle.party.agreement.AgreementItem"
]
const draftOwnRows = [
    P + "ProductUomDimension",
    P + "ProductOtherIdentification",
    P + "maintenance.ProductMaintenance",
    P + "maintenance.ProductMeter"
]
function deleteUnusedDraft(p) {
    record(p.productId, "catalogEdit")
    const product = find(P + "Product", {productId: p.productId})
        .forUpdate(true)
        .one()
    if (product.statusId !== "PrdDraft") throw new Error(ec.l10n.localize("Only unused drafts may be deleted"))
    for (const entity of productUses)
        if (find(entity, {productId: p.productId}).count() > 0) throw new Error("Product is used by " + entity)
    if (
        find(P + "ProductAssoc", {toProductId: p.productId}).count() ||
        find(P + "ProductAssoc", {productId: p.productId}).count()
    )
        throw new Error(ec.l10n.localize("Remove product relationships before deleting an unused draft"))
    for (const entity of draftOwnRows) {
        const keys = Object.keys(ec.entity.makeValue(entity).getPrimaryKeys())
        for (const row of list(entity, {productId: p.productId})) call("delete#" + entity, fields(map(row), keys.join(",")))
    }
    call("mantle.product.ProductServices.delete#Product", {productId: p.productId})
    if (one(P + "Product", {productId: p.productId})) throw new Error("Product is used and was not deleted")
    return {productId: p.productId}
}
// Catalog master data (store#CatalogMaster; mr-marble plan/MR-Upgrade.md §11 Catalog): categories, features and feature
// groups, and their links: a category's rollups, identifications and feature groups, a feature group's features. Catalog
// edit authority (PRODUCT_CATALOG_EDIT) over the owner: a record of one of the user's organizations, or a shared one (_NA_ or
// no owner) with catalog administration (PRODUCT_CATALOG_ADMIN); another organization's answers as a missing one. A link is
// written on its first record's authority (an identification's category, a category's feature group's category, a group's
// feature's group) with its other record readable; a rollup is the category tree's (CategoryTree.js storeParent and
// expireParent: edit authority over both categories, so a shared parent's tree changes only with catalog administration,
// and the cycle check). An edit of a record takes its lastUpdatedStamp as the stale guard (STALE_REVISION). A link's
// thruDate ends it; delete is for an identification, and for a rollup that has not started.
const masters = {
    category: {
        entity: P + "category.ProductCategory",
        id: "productCategoryId",
        fields: "pseudoId,productCategoryTypeEnumId,categoryName,description,ownerPartyId"
    },
    feature: {
        entity: P + "feature.ProductFeature",
        id: "productFeatureId",
        fields:
            "productFeatureTypeEnumId,description,numberSpecified,numberUomId,defaultAmount,defaultSequenceNum,abbrev,idCode," +
            "ownerPartyId,numberPerPallet,perPalletTier,tiersPerPallet"
    },
    featureGroup: {entity: P + "feature.ProductFeatureGroup", id: "productFeatureGroupId", fields: "description,ownerPartyId"}
}
const links = {
    categoryIdent: {
        entity: P + "category.ProductCategoryIdent",
        first: ["category", "productCategoryId"],
        id: "productCategoryIdentId",
        fields: "identTypeEnumId,productStoreId,marketSegmentId,idValue"
    },
    categoryFeatureGroup: {
        entity: P + "feature.ProductCategoryFeatGrpAppl",
        first: ["category", "productCategoryId"],
        other: ["featureGroup", "productFeatureGroupId"],
        keys: "productCategoryId,productFeatureGroupId,fromDate",
        fields: "thruDate,applTypeEnumId"
    },
    groupFeature: {
        entity: P + "feature.ProductFeatureGroupAppl",
        first: ["featureGroup", "productFeatureGroupId"],
        other: ["feature", "productFeatureId"],
        keys: "productFeatureGroupId,productFeatureId,fromDate",
        fields: "thruDate,sequenceNum"
    }
}
const shared = owner => !owner || owner === "_NA_"
const blank = value => value == null || String(value).trim() === ""
function masterRecord(kind, id, s, write) {
    const spec = masters[kind]
    const r = id ? one(spec.entity, {[spec.id]: id}) : null
    if (!r || (!s.systemAdmin && !s.ownerPartyIds.includes(r.ownerPartyId || "_NA_")))
        throw new Error("CATALOG_RECORD_UNAVAILABLE: Catalog record " + (id || "") + " is not available")
    if (write && shared(r.ownerPartyId) && !s.admin && !s.systemAdmin)
        throw new Error("PERMISSION_DENIED: A shared catalog record changes with catalog administration (PRODUCT_CATALOG_ADMIN)")
    return r
}
function ownerAllowed(owner, s) {
    if (shared(owner)) {
        if (!s.admin && !s.systemAdmin)
            throw new Error("PERMISSION_DENIED: A shared catalog record needs catalog administration (PRODUCT_CATALOG_ADMIN)")
    } else if (!s.systemAdmin && !s.ownerPartyIds.includes(owner))
        throw new Error("ORGANIZATION_DENIED: Catalog organization is not available")
}
function storeMaster(p) {
    const s = policy().scope({}, "edit")
    const kind = String(p.kind || "")
    if (masters[kind]) {
        const spec = masters[kind]
        const data = fields(p, spec.fields)
        const id = p[spec.id]
        const old = id ? one(spec.entity, {[spec.id]: id}) : null
        if (old) {
            masterRecord(kind, id, s, true)
            if (p.lastUpdatedStamp == null || ms(old.lastUpdatedStamp) !== ms(p.lastUpdatedStamp))
                throw new Error("STALE_REVISION: The record changed; reload before saving")
            if ("ownerPartyId" in data && data.ownerPartyId !== old.ownerPartyId) ownerAllowed(data.ownerPartyId, s)
            call("update#" + spec.entity, Object.assign({[spec.id]: id}, data))
            return {[spec.id]: id}
        }
        if (p.operation === "update") throw new Error("CATALOG_RECORD_UNAVAILABLE: Catalog record " + id + " is not available")
        if (!data.ownerPartyId) data.ownerPartyId = s.organizationPartyId || "_NA_"
        ownerAllowed(data.ownerPartyId, s)
        if (kind === "category" && blank(data.categoryName)) throw new Error("NAME_REQUIRED: Name the category")
        if (kind === "feature" && (blank(data.description) || blank(data.productFeatureTypeEnumId)))
            throw new Error("FEATURE_REQUIRED: Give the feature's type and description")
        const made = call("create#" + spec.entity, Object.assign(id ? {[spec.id]: id} : {}, data))
        return {[spec.id]: made[spec.id] || id}
    }
    // a rollup is the category tree's (CategoryTree.js): both categories' edit authority, the cycle, overlap and dates checks
    if (kind === "categoryRollup") {
        const tree = ec.resource.script("component://mr-mantle/service/mantle/product/CategoryTree.js")
        const edge = fields(p, "productCategoryId,parentProductCategoryId,fromDate,thruDate,sequenceNum")
        return p.operation === "delete"
            ? tree.expireParent(Object.assign(edge, {operation: "delete"}), s)
            : tree.storeParent(edge, s)
    }
    const spec = links[kind]
    if (!spec) throw new Error("Unknown catalog master kind " + kind)
    masterRecord(spec.first[0], p[spec.first[1]], s, true)
    if (spec.other) masterRecord(spec.other[0], p[spec.other[1]], s, false)
    if (spec.id) {
        const id = p[spec.id]
        const old = id ? one(spec.entity, {[spec.id]: id}) : null
        if (id && (!old || old[spec.first[1]] !== p[spec.first[1]]))
            throw new Error("CATALOG_RECORD_UNAVAILABLE: The identification is not available")
        if (p.operation === "delete") {
            if (!old) throw new Error("CATALOG_RECORD_UNAVAILABLE: The identification is not available")
            call("delete#" + spec.entity, {[spec.id]: id})
            return {[spec.id]: id}
        }
        const data = Object.assign(fields(p, spec.fields), {[spec.first[1]]: p[spec.first[1]]})
        if (old) {
            call("update#" + spec.entity, Object.assign({[spec.id]: id}, data))
            return {[spec.id]: id}
        }
        return {[spec.id]: call("create#" + spec.entity, data)[spec.id]}
    }
    const key = fields(p, spec.keys)
    if (p.operation === "delete") {
        if (!spec.deletable) throw new Error("A " + kind + " link ends by its thru date")
        if (!key.fromDate || !one(spec.entity, key)) throw new Error("CATALOG_RECORD_UNAVAILABLE: The link is not available")
        call("delete#" + spec.entity, key)
        return {fromDate: key.fromDate}
    }
    if (!key.fromDate) key.fromDate = ec.user.nowTimestamp
    const data = Object.assign({}, key, fields(p, spec.fields))
    if (ms(data.thruDate) != null && ms(data.thruDate) <= ms(data.fromDate)) throw new Error("End must follow start")
    call((one(spec.entity, key) ? "update#" : "create#") + spec.entity, data)
    return {fromDate: key.fromDate}
}
function execute(op, p) {
    return {storeProduct, storeRow, ensureRow, transitionStatus, deleteUnusedDraft, storeMaster}[op](p)
}
;({execute, settings, masterFields, kinds, prepareProduct, prepareRow, effectiveStatus})
