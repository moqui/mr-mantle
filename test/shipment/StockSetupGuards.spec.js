// The warehouse setup writes of mr-marble's MR Upgrade, round 2 (plan/MR-Upgrade.md §11 Stock and shipping): a picklist's
// status changes through change#ShipmentLoadStatus (SHIPMENT_LOAD_EDIT, the facility scope, the status flow, its revision);
// a location, a box type and a carrier's method are changed at the version the caller read (STALE_REVISION), a box type
// keeps its code, gross weight and capacity. Spec-local organizations, facilities and users.
// Run: ./moq test mr-mantle --spec StockSetupGuards
const settle = () => ec.resource.script("component://mr-mantle/test/account/AccountingSettlementFixtures.js")
let f, other, loader, plain, otherLoader, editor, mover
const one = (entity, key) => settle().lib.one(entity, key)
spec({
    setupSpec() {
        login("john.doe")
        ec.artifactExecution.disableAuthz()
        f = settle().fixtures("SPEC_SSG")
        other = settle().fixtures("SPEC_SSG_B")
        for (const [facilityId, org] of [
            ["SPEC_SSG_WH", f.org],
            ["SPEC_SSG_WH_B", other.org]
        ])
            settle().call("create#mantle.facility.Facility", {facilityId, facilityTypeEnumId: "FcTpWarehouse", ownerPartyId: org})
        settle().call("create#mantle.facility.Facility", {
            facilityId: "SPEC_SSG_CHILD",
            facilityTypeEnumId: "FcTpWarehouse",
            parentFacilityId: "SPEC_SSG_WH"
        })
        settle().call("create#mantle.party.Party", {partyId: "SPEC_SSG_CARRIER", partyTypeEnumId: "PtyOrganization"})
        settle().call("create#mantle.party.PartyRole", {partyId: "SPEC_SSG_CARRIER", roleTypeId: "Carrier"})
        loader = settle().user(f, "LOAD", ["SHIPMENT_LOAD_EDIT"])
        plain = settle().user(f, "PLAIN", ["SHIPMENT_PICK"])
        otherLoader = settle().user(other, "LOAD", ["SHIPMENT_LOAD_EDIT"])
        editor = settle().user(f, "EDIT", ["FACILITY_EDIT", "SHIPPING_CARRIER_EDIT"])
        mover = settle().user(f, "MOVE", ["STOCK_MOVE"])
    },
    setup() {
        ec.artifactExecution.disableAuthz()
    },
    cleanup() {
        login("john.doe")
    }
})

feature("a picklist's status changes along its flow by a load editor of its facility, at its revision", {
    when() {
        const W = "mantle.work.ShipmentWorkServices."
        login(loader)
        const {workEffortId} = settle().call(W + "store#ShipmentLoad", {
            facilityId: "SPEC_SSG_CHILD",
            workEffortName: "Spec picklist"
        })
        const stamp = () => one("mantle.work.effort.WorkEffort", {workEffortId}).lastUpdatedStamp
        const status = (statusId, extra = {}) => Object.assign({workEffortId, statusId, lastUpdatedStamp: stamp()}, extra)
        const stale = settle().rejected(
            W + "change#ShipmentLoadStatus",
            status("WeApproved", {lastUpdatedStamp: Number(stamp()) - 1000})
        )
        const flow = settle().rejected(W + "change#ShipmentLoadStatus", status("WeClosed"))
        login(plain)
        const plainRefused = settle().rejected(W + "change#ShipmentLoadStatus", status("WeApproved"))
        login(otherLoader)
        const otherOrg = settle().rejected(W + "change#ShipmentLoadStatus", status("WeApproved"))
        login(loader)
        settle().call(W + "change#ShipmentLoadStatus", status("WeApproved"))
        login("john.doe")
        return {stale, flow, plainRefused, otherOrg, load: one("mantle.work.effort.WorkEffort", {workEffortId})}
    },
    then({stale, flow, plainRefused, otherOrg, load}) {
        stale.includes("STALE_REVISION")
        flow.includes("STATUS_FLOW")
        plainRefused.includes("PERMISSION_DENIED")
        otherOrg.includes("RECORD_UNAVAILABLE")
        load.facilityId == "SPEC_SSG_CHILD"
        load.ownerPartyId == f.org
        load.statusId == "WeApproved"
    }
})

feature("a location, a box type and a carrier's method change at the version the caller read", {
    when() {
        login(editor)
        settle().call("mantle.facility.FacilityServices.store#FacilityLocation", {
            facilityId: "SPEC_SSG_WH",
            locationSeqId: "SSG-A1",
            isNew: true,
            description: "Spec bin"
        })
        const location = () => one("mantle.facility.FacilityLocation", {facilityId: "SPEC_SSG_WH", locationSeqId: "SSG-A1"})
        const staleLocation = settle().rejected("mantle.facility.FacilityServices.store#FacilityLocation", {
            facilityId: "SPEC_SSG_WH",
            locationSeqId: "SSG-A1",
            description: "Stale",
            lastUpdatedStamp: Number(location().lastUpdatedStamp) - 1000
        })
        const B = "mantle.shipment.PackagingServices.store#ShipmentBoxType"
        const {shipmentBoxTypeId} = settle().call(B, {
            description: "Spec carton",
            pseudoId: "SPEC-CARTON",
            gatewayBoxId: "spec_box",
            defaultGrossWeight: 2,
            boxCapacity: 10,
            isNew: "Y"
        })
        const box = () => one("mantle.shipment.ShipmentBoxType", {shipmentBoxTypeId})
        const staleBox = settle().rejected(B, {
            shipmentBoxTypeId,
            description: "Stale",
            lastUpdatedStamp: Number(box().lastUpdatedStamp) - 1000
        })
        settle().call(B, {shipmentBoxTypeId, description: "Spec carton large", lastUpdatedStamp: box().lastUpdatedStamp})
        const C = "mantle.shipment.carrier.CarrierSetupServices.store#CarrierShipmentMethod"
        const method = {carrierPartyId: "SPEC_SSG_CARRIER", shipmentMethodEnumId: "ShMthGround"}
        settle().call(C, Object.assign({description: "Spec ground"}, method))
        const row = () => one("mantle.shipment.carrier.CarrierShipmentMethod", method)
        const staleMethod = settle().rejected(
            C,
            Object.assign({description: "Stale", lastUpdatedStamp: Number(row().lastUpdatedStamp) - 1000}, method)
        )
        settle().call(C, Object.assign({remove: "Y"}, method))
        login("john.doe")
        return {staleLocation, staleBox, staleMethod, location: location(), box: box()}
    },
    then({staleLocation, staleBox, staleMethod, location, box}) {
        staleLocation.includes("STALE_REVISION") && location.description == "Spec bin"
        staleBox.includes("STALE_REVISION") && staleMethod.includes("STALE_REVISION")
        box.description == "Spec carton large" && box.pseudoId == "SPEC-CARTON" && box.gatewayBoxId == "spec_box"
        box.defaultGrossWeight == 2 && box.boxCapacity == 10
    }
})

feature("a product's quantity over two assets moves once when the request is sent twice (move#ProductStock)", {
    when() {
        const call = settle().call
        for (const locationSeqId of ["SSG-P1", "SSG-B1"])
            call("create#mantle.facility.FacilityLocation", {
                facilityId: "SPEC_SSG_WH",
                locationSeqId,
                locationTypeEnumId: "FltPick"
            })
        call("create#mantle.product.Product", {
            productId: "SPEC_SSG_MV",
            productName: "Spec move",
            productTypeEnumId: "PtAsset",
            assetTypeEnumId: "AstTpInventory",
            amountUomId: "OTH_ea",
            ownerPartyId: f.org
        })
        for (const [assetId, quantity] of [
            ["SPEC_SSG_MV1", 3],
            ["SPEC_SSG_MV2", 2]
        ])
            call("create#mantle.product.asset.Asset", {
                assetId,
                assetTypeEnumId: "AstTpInventory",
                statusId: "AstAvailable",
                productId: "SPEC_SSG_MV",
                ownerPartyId: f.org,
                facilityId: "SPEC_SSG_WH",
                locationSeqId: "SSG-P1",
                hasQuantity: "Y",
                quantityOnHandTotal: quantity,
                availableToPromiseTotal: quantity
            })
        const move = {
            operationKey: "spec-ssg-move",
            facilityId: "SPEC_SSG_WH",
            productId: "SPEC_SSG_MV",
            quantity: 4,
            fromLocationSeqId: "SSG-P1",
            toLocationSeqId: "SSG-B1"
        }
        const M = "mantle.shipment.WarehouseTaskServices.move#ProductStock"
        login(plain)
        const refused = settle().rejected(M, move)
        login(mover)
        const first = settle().call(M, move)
        const again = settle().call(M, move)
        login("john.doe")
        const at = locationSeqId =>
            settle()
                .lib.rows("mantle.product.asset.Asset", {productId: "SPEC_SSG_MV", locationSeqId})
                .reduce((sum, row) => sum + toDecimal(row.quantityOnHandTotal ?? 0).toNumber(), 0)
        return {refused, first, again, moved: at("SSG-B1"), left: at("SSG-P1")}
    },
    then({refused, first, again, moved, left}) {
        refused.includes("PERMISSION_DENIED")
        first.movedCount == 2 && again.alreadyApplied == true
        moved == 4 && left == 1
    }
})

feature("a product move makes the container asked for once, and puts what it moves in the pool named", {
    when() {
        const call = settle().call
        call("create#mantle.product.asset.AssetPool", {
            assetPoolId: "SPEC_SSG_POOL",
            pseudoId: "SPEC_SSG_POOL",
            ownerPartyId: f.org,
            description: "Spec pool"
        })
        const move = {
            operationKey: "spec-ssg-container",
            facilityId: "SPEC_SSG_WH",
            productId: "SPEC_SSG_MV",
            quantity: 1,
            fromLocationSeqId: "SSG-P1",
            toLocationSeqId: "SSG-B1",
            newContainerSerialNumber: "SPEC-SSG-PLATE",
            toAssetPoolId: "SPEC_SSG_POOL"
        }
        const M = "mantle.shipment.WarehouseTaskServices.move#ProductStock"
        // another owner's pool, or a closed location, is refused with nothing made; an empty container of the number that is
        // there is used, unless a shipment is to be picked into it
        call("create#mantle.product.asset.AssetPool", {
            assetPoolId: "SPEC_SSG_POOL2",
            pseudoId: "SPEC_SSG_POOL2",
            ownerPartyId: f.customer,
            description: "Spec pool of another"
        })
        const otherPool = settle().rejected(M, Object.assign({}, move, {toAssetPoolId: "SPEC_SSG_POOL2"}))
        call("create#mantle.facility.FacilityLocation", {
            facilityId: "SPEC_SSG_WH",
            locationSeqId: "SSG-CLOSED",
            locationTypeEnumId: "FltPick",
            thruDate: ec.user.nowTimestamp - 86400000
        })
        const closed = settle().rejected(M, Object.assign({}, move, {toLocationSeqId: "SSG-CLOSED"}))
        const made = settle().lib.rows("mantle.product.asset.Container", {serialNumber: "SPEC-SSG-PLATE"}).length
        for (const kind of ["EMPTY", "TOTE"])
            call("create#mantle.product.asset.Container", {
                containerId: "SPEC_SSG_" + kind,
                serialNumber: "SPEC-SSG-" + kind,
                facilityId: "SPEC_SSG_WH",
                locationSeqId: "SSG-B1",
                containerTypeEnumId: "CtBinShelf"
            })
        call("create#mantle.shipment.Shipment", {
            shipmentTypeEnumId: "ShpTpSales",
            statusId: "ShipScheduled",
            fromPartyId: f.org,
            toPartyId: f.customer,
            originFacilityId: "SPEC_SSG_WH",
            pickContainerId: "SPEC_SSG_TOTE"
        })
        login(mover)
        const tote = settle().rejected(
            M,
            Object.assign({}, move, {fromLocationSeqId: "SSG-B1", newContainerSerialNumber: "SPEC-SSG-TOTE"})
        )
        const reused = settle().call(
            M,
            Object.assign({}, move, {
                operationKey: "spec-ssg-container-0",
                fromLocationSeqId: "SSG-B1",
                newContainerSerialNumber: "SPEC-SSG-EMPTY"
            })
        )
        const first = settle().call(M, move)
        const again = settle().call(M, move)
        const taken = settle().rejected(M, Object.assign({}, move, {operationKey: "spec-ssg-container-2", fromLocationSeqId: "SSG-B1"}))
        login("john.doe")
        const {rows} = settle().lib
        return {
            otherPool,
            closed,
            tote,
            made,
            reused,
            first,
            again,
            taken,
            containers: rows("mantle.product.asset.Container", {serialNumber: "SPEC-SSG-PLATE"}).map(row => ({
                facilityId: row.facilityId,
                locationSeqId: row.locationSeqId,
                containerTypeEnumId: row.containerTypeEnumId
            })),
            inside: rows("mantle.product.asset.Asset", {containerId: first.newContainerId}).map(row => ({
                quantity: toDecimal(row.quantityOnHandTotal ?? 0).toNumber(),
                assetPoolId: row.assetPoolId
            }))
        }
    },
    then({otherPool, closed, tote, made, reused, first, again, taken, containers, inside}) {
        otherPool.includes("POOL_UNAVAILABLE") && closed.includes("LOCATION_CLOSED") && made == 0
        tote.includes("SERIAL_DUPLICATE")
        reused.movedCount == 1 && reused.newContainerId == "SPEC_SSG_EMPTY" && reused.containerMade == false
        first.containerMade == true && first.movedCount == 1 && again.alreadyApplied == true && again.newContainerId == first.newContainerId
        taken.includes("SERIAL_DUPLICATE")
        containers == [{facilityId: "SPEC_SSG_WH", locationSeqId: "SSG-B1", containerTypeEnumId: "CtBinShelf"}]
        inside == [{quantity: 1, assetPoolId: "SPEC_SSG_POOL"}]
    }
})

feature("a retry of a product move after a partial failure moves no asset from where it went since (SOURCE_MOVED)", {
    when() {
        const call = settle().call
        call("create#mantle.facility.FacilityLocation", {
            facilityId: "SPEC_SSG_WH",
            locationSeqId: "SSG-X1",
            locationTypeEnumId: "FltPick"
        })
        // the second asset fails the first run (equipment is not stock), then becomes stock and moves elsewhere
        for (const [assetId, quantity, assetTypeEnumId] of [
            ["SPEC_SSG_RT1", 3, "AstTpInventory"],
            ["SPEC_SSG_RT2", 2, "AstTpEquipment"]
        ])
            call("create#mantle.product.asset.Asset", {
                assetId,
                assetTypeEnumId,
                statusId: "AstAvailable",
                productId: "SPEC_SSG_MV",
                ownerPartyId: f.org,
                facilityId: "SPEC_SSG_WH",
                locationSeqId: "SSG-P1",
                hasQuantity: "Y",
                quantityOnHandTotal: quantity,
                availableToPromiseTotal: quantity
            })
        const move = {
            operationKey: "spec-ssg-retry",
            facilityId: "SPEC_SSG_WH",
            productId: "SPEC_SSG_MV",
            quantity: 5,
            fromLocationSeqId: "SSG-P1",
            toLocationSeqId: "SSG-B1"
        }
        const M = "mantle.shipment.WarehouseTaskServices.move#ProductStock"
        login(mover)
        const first = settle().call(M, move)
        login("john.doe")
        call("update#mantle.product.asset.Asset", {
            assetId: "SPEC_SSG_RT2",
            assetTypeEnumId: "AstTpInventory",
            locationSeqId: "SSG-X1"
        })
        login(mover)
        const retry = settle().call(M, move)
        login("john.doe")
        const asset = id => settle().lib.one("mantle.product.asset.Asset", {assetId: id})
        return {first, retry, moved: asset("SPEC_SSG_RT2")}
    },
    then({first, retry, moved}) {
        first.movedCount == 1 && first.failedCount == 1
        retry.alreadyApplied == true
        retry.results.find(r => r.key == "SPEC_SSG_RT2").reasonCode == "SOURCE_MOVED"
        moved.locationSeqId == "SSG-X1" && toDecimal(moved.quantityOnHandTotal).toNumber() == 2
    }
})
