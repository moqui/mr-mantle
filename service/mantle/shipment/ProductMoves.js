// move#ProductStock (mr-marble plan/MR-Upgrade.md §11 Stock and shipping: Quick Move and Select Asset): a quantity of a
// product moved from a location (or a container, or no location) of a facility to a location or a container, through
// move#Stock an asset at a time. The plan, which assets and how much of each, is fixed at the first run and kept under
// the operation key in a transaction of its own before any move: a retry, or a run broken off, moves by the same plan,
// each asset under "<operationKey>/<assetId>", so each move answers its first result and the quantity moves once. Each row
// keeps its planned source (location, container): an asset moved elsewhere since is refused (SOURCE_MOVED), not taken from
// where it is now. A container asked for is made with the plan, so it is made once too.
// CC0 plus patent grant.
const lib = ec.resource.script("component://mr-mantle/service/mantle/ledger/EntityLib.js")
const posting = ec.resource.script("component://mr-mantle/service/mantle/shipment/StockPosting.js")
const {find, denied, call} = lib
const {blank} = ec.resource.script("component://framework/service/org/moqui/ScriptLib.js")

// The container a move makes at the location moved to, {newContainerId, containerMade}: of a serial number no container has, or
// the one of that number there that no asset is in, as a move that moved nothing leaves it (containerMade false), and that no
// shipment still to go out is picked into. Nothing is made at a location that is closed.
const unshipped = ["ShipInput", "ShipScheduled", "ShipPicked", "ShipPacked"]
function newContainer(p, facilityId) {
    const serialNumber = String(p.newContainerSerialNumber).trim()
    if (!blank(p.toContainerId)) denied("CONTAINER_CHOICE", "Move into a new container or into one there is, not both")
    if (blank(p.toLocationSeqId)) denied("DESTINATION_REQUIRED", "Choose the location to make the container at")
    call("mantle.facility.FacilityServices.check#FacilityLocationOpen", {facilityId, locationSeqId: p.toLocationSeqId})
    const same = field => find("mantle.product.asset.Container", {[field]: serialNumber}).limit(1).one()
    const there = same("serialNumber") || same("containerId")
    if (
        there &&
        there.facilityId === facilityId &&
        there.locationSeqId === p.toLocationSeqId &&
        !find("mantle.product.asset.Asset", {containerId: there.containerId}).limit(1).one() &&
        !find("mantle.shipment.Shipment", {pickContainerId: there.containerId}).condition("statusId", "in", unshipped).limit(1).one()
    )
        return {newContainerId: there.containerId, containerMade: false}
    if (there)
        denied("SERIAL_DUPLICATE", "A container has the serial number " + serialNumber + " already; scan it to move into it")
    const out = ec.service
        .sync()
        .name("mantle.product.AssetRecordServices.create#Container")
        .parameters({
            facilityId,
            locationSeqId: p.toLocationSeqId,
            containerTypeEnumId: p.containerTypeEnumId || null,
            serialNumber
        })
        .throwOnError(true)
        .call()
    return {newContainerId: out.containerId, containerMade: true}
}
// A pool that fits the owner of none of the stock is refused before anything is made; one that fits some is each move's to refuse
function requirePool(assetPoolId, ownerPartyIds) {
    const {poolFor} = ec.resource.script("component://mr-mantle/service/mantle/product/AssetPools.js")
    let refusal
    for (const ownerPartyId of ownerPartyIds)
        try {
            return poolFor(assetPoolId, ownerPartyId)
        } catch (error) {
            refusal = error
        }
    throw refusal
}

function moveProduct(p) {
    const begun = posting.preflight(p, "StockProductMove", "STOCK_MOVE", [
        "facilityId",
        "productId",
        "quantity",
        "fromLocationSeqId",
        "fromContainerId",
        "assetPoolId",
        "lotId",
        "toLocationSeqId",
        "toContainerId",
        "newContainerSerialNumber",
        "toAssetPoolId",
        "reason"
    ])
    let planned = begun.previous
    if (!planned) {
        const userScope = posting.scope()
        const facility = posting.facility(userScope, p.facilityId)
        if (blank(p.productId)) denied("PRODUCT_REQUIRED", "Choose the product to move")
        const quantity = toDecimal(blank(p.quantity) ? 0 : p.quantity)
        if (quantity.compare(0) <= 0) denied("QUANTITY_INVALID", "Give a quantity above zero")
        if (blank(p.toLocationSeqId) && blank(p.toContainerId)) denied("DESTINATION_REQUIRED", "Choose where to move it")
        let query = find("mantle.product.asset.Asset", {productId: p.productId, facilityId: facility.facilityId})
            .condition("quantityOnHandTotal", "greater", 0)
            .orderBy("-availableToPromiseTotal,assetId")
        if (!blank(p.fromContainerId)) query = query.condition("containerId", p.fromContainerId)
        else query = query.condition("locationSeqId", blank(p.fromLocationSeqId) ? null : p.fromLocationSeqId)
        if (!blank(p.assetPoolId)) query = query.condition("assetPoolId", p.assetPoolId)
        if (!blank(p.lotId)) query = query.condition("lotId", p.lotId)
        let left = quantity
        const plan = []
        const stockOwners = new Set()
        for (const asset of Array.from(query.list())) {
            if (left.compare(0) <= 0) break
            const take = left.compare(asset.quantityOnHandTotal) < 0 ? left : toDecimal(asset.quantityOnHandTotal)
            stockOwners.add(asset.ownerPartyId)
            // the planned source too: a retry after a partial failure moves from there or not at all (SOURCE_MOVED)
            plan.push({
                assetId: asset.assetId,
                quantity: String(take.toNumber()),
                fromLocationSeqId: asset.locationSeqId || null,
                fromContainerId: asset.containerId || null
            })
            left = left.subtract(take)
        }
        if (!plan.length) denied("NO_STOCK", "No stock of " + p.productId + " there to move")
        if (!blank(p.toAssetPoolId)) requirePool(p.toAssetPoolId, stockOwners)
        planned = ec.transaction.runRequireNew(null, "Error keeping the move's plan", () =>
            posting.complete(begun.op, facility.ownerPartyId, null, null, {
                resultCode: "PLANNED",
                plan,
                shortQuantity: String(left.toNumber()),
                ...(blank(p.newContainerSerialNumber) ? {} : newContainer(p, facility.facilityId))
            })
        )
    }
    const plan = Array.from(planned.plan || [])
    const answer = posting.batch(
        p,
        plan,
        row => row.assetId,
        "mantle.shipment.WarehouseTaskServices.move#Stock",
        row => ({
            assetId: row.assetId,
            quantity: row.quantity,
            toLocationSeqId: p.toLocationSeqId || null,
            toContainerId: planned.newContainerId || p.toContainerId || null,
            toAssetPoolId: p.toAssetPoolId || null,
            reason: p.reason || null,
            checkSource: true,
            fromLocationSeqId: row.fromLocationSeqId || null,
            fromContainerId: row.fromContainerId || null
        })
    )
    return {
        plan,
        shortQuantity: planned.shortQuantity,
        newContainerId: planned.newContainerId || null,
        containerMade: !!planned.containerMade,
        results: answer.results,
        movedCount: answer.okCount,
        failedCount: answer.failedCount,
        alreadyApplied: !!begun.previous
    }
}
;({moveProduct})
