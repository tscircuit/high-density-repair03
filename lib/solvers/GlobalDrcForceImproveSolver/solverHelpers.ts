import {
  pointToSegmentDistance,
  segmentToSegmentMinDistance,
} from "@tscircuit/math-utils"
import type { ConnectivityMap } from "circuit-json-to-connectivity-map"
import type { AutoroutingDrcEngine } from "../../drc"
import { RELAXED_DRC_OPTIONS } from "./drcPresets"
import { hasClosedBroadForceContext } from "./broadForceContext"
import { PREFERRED_VIA_TO_VIA_CLEARANCE, getDrcErrors } from "./getDrcErrors"
import { convertToCircuitJson } from "../utils/convertToCircuitJson"
import {
  getConnMapAwareSrj,
  getRootConnectionName,
  obstacleSharesNet,
  sharesNet,
} from "./netUtils"
import {
  BROAD_FORCE_PASSES,
  BROAD_MAX_MOVE,
  BROAD_SPATIAL_CELL_SIZE_MIN,
  CLEARANCE_SLACK,
  COORDINATE_EPSILON,
  MAX_ERROR_MOVE,
  POSITION_EPSILON,
  PREFERRED_TRACE_TO_PAD_CLEARANCE,
  TRACE_PAD_REPAIR_MAX_MOVE,
  VIA_PAIR_REPAIR_MAX_MOVE,
  getTraceToPadEdgeClearance,
  getViaEdgeToPadEdgeClearance,
} from "./solverConfig"
import {
  clampToBounds,
  clampValue,
  createSpatialIndex,
  expandBounds2d,
  getSpatialCandidateIndexes,
  type SpatialIndex,
} from "./spatialIndex"
import type { DrcEvaluator, DrcSnapshot, PcbTraceId } from "./types"
import type {
  Bounds2D,
  MutableRoute,
  Point,
  Segment,
  ViaNode,
} from "./internalTypes"
import type { SimpleRouteJson, SimplifiedPcbTraces } from "../../types"
import type { HighDensityRoute } from "../../types/high-density-types"
import { convertHdRouteToSimplifiedRoute } from "../../utils/convertHdRouteToSimplifiedRoute"
import { mapZToLayerName } from "../../utils/mapZToLayerName"
import { findPadClearanceViaPosition } from "./findPadClearanceViaPosition"
import { findTraceClearanceViaPositions } from "./findTraceClearanceViaPositions"
import {
  createBroadNetMatchers,
  type BroadNetMatchers,
} from "./broadNetMatchers"

const cloneRoute = (route: HighDensityRoute): MutableRoute => ({
  ...route,
  route: route.route.map((point) => ({ ...point })),
  vias: route.vias.map((via) => ({ ...via })),
})

export const cloneRoutes = (routes: HighDensityRoute[]): MutableRoute[] =>
  routes.map(cloneRoute)

export const cloneRoutesForIndexes = (
  routes: HighDensityRoute[],
  routeIndexes: readonly number[],
): MutableRoute[] => {
  const copiedIndexes = new Set(routeIndexes)
  return routes.map((route, routeIndex) =>
    copiedIndexes.has(routeIndex) ? cloneRoute(route) : route,
  )
}

const areSameXY = (left: Point, right: Point) =>
  Math.abs(left.x - right.x) <= COORDINATE_EPSILON &&
  Math.abs(left.y - right.y) <= COORDINATE_EPSILON

const OBSTACLE_TRACE_ERROR_TYPES = [
  "pcb_smtpad",
  "pcb_plated_hole",
  "pcb_hole",
  "pcb_keepout",
]

const getDrcErrorType = (error: Record<string, unknown>) =>
  typeof error.type === "string"
    ? error.type
    : typeof error.error_type === "string"
      ? error.error_type
      : undefined

export const isTraceObstacleDrcError = (error: Record<string, unknown>) => {
  if (getDrcErrorType(error) === "pcb_pad_trace_clearance_error") return true

  const message =
    typeof error.message === "string" ? error.message.toLowerCase() : ""
  return (
    (message.includes("pcb_trace") || message.includes("pcb trace")) &&
    OBSTACLE_TRACE_ERROR_TYPES.some((type) => message.includes(type))
  )
}

const createSimplifiedTraces = (
  srj: SimpleRouteJson,
  routes: HighDensityRoute[],
  includeTraces = true,
): {
  traces: SimplifiedPcbTraces
  traceRouteIndexById: Map<string, number>
  traceConnectionNameById: Map<PcbTraceId, string>
} => {
  const traces: SimplifiedPcbTraces = []
  const traceRouteIndexById = new Map<string, number>()
  const traceConnectionNameById = new Map<PcbTraceId, string>()
  const routesByConnectionName = new Map<
    string,
    Array<{ route: HighDensityRoute; routeIndex: number }>
  >()
  for (let routeIndex = 0; routeIndex < routes.length; routeIndex += 1) {
    const route = routes[routeIndex]
    if (!route) continue
    const groupedRoutes = routesByConnectionName.get(route.connectionName)
    if (groupedRoutes) {
      groupedRoutes.push({ route, routeIndex })
    } else {
      routesByConnectionName.set(route.connectionName, [{ route, routeIndex }])
    }
  }

  for (const connection of srj.connections) {
    const hdRoutes = routesByConnectionName.get(connection.name) ?? []

    for (let i = 0; i < hdRoutes.length; i += 1) {
      const hdRoute = hdRoutes[i]
      if (!hdRoute) continue
      const traceId = `${connection.name}_${i}`

      if (includeTraces)
        traces.push({
          type: "pcb_trace",
          pcb_trace_id: traceId,
          connection_name:
            connection.netConnectionName ??
            connection.rootConnectionName ??
            connection.name,
          route: convertHdRouteToSimplifiedRoute(
            hdRoute.route.route,
            srj.layerCount,
            {
              traceThickness:
                hdRoute.route.traceThickness ??
                connection.nominalTraceWidth ??
                srj.nominalTraceWidth ??
                srj.minTraceWidth,
              viaDiameter: hdRoute.route.viaDiameter ?? srj.minViaDiameter,
              connectionPoints: connection.pointsToConnect,
            },
          ),
        })
      traceRouteIndexById.set(traceId, hdRoute.routeIndex)
      traceConnectionNameById.set(traceId, connection.name)
    }
  }

  return { traces, traceRouteIndexById, traceConnectionNameById }
}

const getDrcErrorSeverity = (error: Record<string, unknown>) => {
  const message = typeof error.message === "string" ? error.message : ""
  const gapMatch = message.match(/gap: (-?\d+(?:\.\d+)?)mm/)
  const requiredMatch = message.match(/required: (-?\d+(?:\.\d+)?)mm/)
  if (gapMatch && requiredMatch) {
    const gap = Number.parseFloat(gapMatch[1]!)
    const required = Number.parseFloat(requiredMatch[1]!)
    if (Number.isFinite(gap) && Number.isFinite(required)) {
      return Math.max(0, required - gap)
    }
  }

  if (gapMatch) {
    const gap = Number.parseFloat(gapMatch[1]!)
    const required = RELAXED_DRC_OPTIONS.traceClearance ?? 0.1
    if (Number.isFinite(gap)) {
      return Math.max(0, required - gap)
    }
  }

  return 1
}

const getTopologyRepairDrcErrorSeverity = (error: Record<string, unknown>) => {
  const minimumClearance = Number(error.minimum_clearance)
  const worstActualClearance = Number(error.worst_actual_clearance)
  if (
    Number.isFinite(minimumClearance) &&
    Number.isFinite(worstActualClearance)
  ) {
    return Math.max(0, minimumClearance - worstActualClearance)
  }
  return getDrcErrorSeverity(error)
}

const restoreFirstTraceContact = (error: Record<string, unknown>) => ({
  ...error,
  center:
    typeof error.first_contact_center === "object"
      ? error.first_contact_center
      : error.center,
  message:
    typeof error.first_contact_message === "string"
      ? error.first_contact_message
      : error.message,
  actual_clearance:
    typeof error.first_actual_clearance === "number"
      ? error.first_actual_clearance
      : error.actual_clearance,
})

type DrcSnapshotPolicy = {
  projectEngineError: (
    error: Record<string, unknown>,
  ) => Record<string, unknown>
  getErrorSeverity: (error: Record<string, unknown>) => number
}

const STANDARD_DRC_SNAPSHOT_POLICY: DrcSnapshotPolicy = {
  projectEngineError: restoreFirstTraceContact,
  getErrorSeverity: getDrcErrorSeverity,
}

const TOPOLOGY_REPAIR_DRC_SNAPSHOT_POLICY: DrcSnapshotPolicy = {
  projectEngineError: (error) => error,
  getErrorSeverity: getTopologyRepairDrcErrorSeverity,
}

const getDrcIssueScore = (
  errors: Array<Record<string, unknown>>,
  getErrorSeverity: DrcSnapshotPolicy["getErrorSeverity"] = getDrcErrorSeverity,
) => errors.reduce((score, error) => score + getErrorSeverity(error), 0)

const createDrcSnapshot = (
  srj: SimpleRouteJson,
  routes: HighDensityRoute[],
  drcEvaluator?: DrcEvaluator,
  connMap?: ConnectivityMap,
  autoroutingDrcEngine?: AutoroutingDrcEngine,
  policy: DrcSnapshotPolicy = STANDARD_DRC_SNAPSHOT_POLICY,
): DrcSnapshot => {
  const routesOnlyEvaluator = drcEvaluator?.inputMode === "routes-only"
  let drcSrj =
    (autoroutingDrcEngine && !drcEvaluator) || routesOnlyEvaluator
      ? srj
      : getConnMapAwareSrj(srj, connMap)
  let { traces, traceRouteIndexById, traceConnectionNameById } =
    createSimplifiedTraces(drcSrj, routes, !routesOnlyEvaluator)
  const drcResult = drcEvaluator?.({
    srj: drcSrj,
    routes,
    traces,
  })

  if (drcResult) {
    const rawErrors = Array.isArray(drcResult) ? drcResult : drcResult.errors
    const rawErrorsWithCenters = Array.isArray(drcResult)
      ? drcResult
      : (drcResult.errorsWithCenters ?? drcResult.errors)
    const errors = rawErrors as Array<Record<string, unknown>>
    const errorsWithCenters = rawErrorsWithCenters as Array<
      Record<string, unknown>
    >

    return {
      rawErrors: errors,
      errors: errorsWithCenters,
      count: errors.length,
      issueScore: getDrcIssueScore(errorsWithCenters, policy.getErrorSeverity),
      legacyIssueScore: getDrcIssueScore(
        errorsWithCenters.filter((error) => !isViaPadDrcError(error)),
        policy.getErrorSeverity,
      ),
      traceRouteIndexById,
      traceConnectionNameById,
    }
  }

  // Preserve the established fallback input even if an opted-in external
  // evaluator returns no result at runtime.
  if (routesOnlyEvaluator) {
    drcSrj = getConnMapAwareSrj(srj, connMap)
    const fallbackInput = createSimplifiedTraces(drcSrj, routes)
    traces = fallbackInput.traces
    traceRouteIndexById = fallbackInput.traceRouteIndexById
    traceConnectionNameById = fallbackInput.traceConnectionNameById
  }

  const drc =
    autoroutingDrcEngine?.evaluate(traces) ??
    getDrcErrors(
      convertToCircuitJson(
        drcSrj,
        traces,
        drcSrj.minTraceWidth,
        drcSrj.minViaDiameter,
      ),
      {
        ...RELAXED_DRC_OPTIONS,
        traceClearance:
          drcSrj.minTraceToPadEdgeClearance ??
          RELAXED_DRC_OPTIONS.traceClearance,
        viaClearance:
          drcSrj.minTraceToPadEdgeClearance ?? RELAXED_DRC_OPTIONS.viaClearance,
      },
    )

  const rawErrors = drc.errors as unknown as Array<Record<string, unknown>>
  const rawErrorsWithCenters = (
    drc.errorsWithCenters.length > 0 ? drc.errorsWithCenters : drc.errors
  ).map((error) =>
    policy.projectEngineError(error as unknown as Record<string, unknown>),
  )
  return {
    rawErrors,
    errors: rawErrorsWithCenters,
    count: rawErrors.length,
    issueScore: getDrcIssueScore(rawErrorsWithCenters, policy.getErrorSeverity),
    legacyIssueScore: getDrcIssueScore(
      rawErrorsWithCenters.filter((error) => !isViaPadDrcError(error)),
      policy.getErrorSeverity,
    ),
    traceRouteIndexById,
    traceConnectionNameById,
  }
}

export const getDrcSnapshot = (
  srj: SimpleRouteJson,
  routes: HighDensityRoute[],
  drcEvaluator?: DrcEvaluator,
  connMap?: ConnectivityMap,
  autoroutingDrcEngine?: AutoroutingDrcEngine,
) =>
  createDrcSnapshot(
    srj,
    routes,
    drcEvaluator,
    connMap,
    autoroutingDrcEngine,
    STANDARD_DRC_SNAPSHOT_POLICY,
  )

export const getTopologyRepairDrcSnapshot = (
  srj: SimpleRouteJson,
  routes: HighDensityRoute[],
  drcEvaluator?: DrcEvaluator,
  connMap?: ConnectivityMap,
  autoroutingDrcEngine?: AutoroutingDrcEngine,
) =>
  createDrcSnapshot(
    srj,
    routes,
    drcEvaluator,
    connMap,
    autoroutingDrcEngine,
    TOPOLOGY_REPAIR_DRC_SNAPSHOT_POLICY,
  )

export const collectViaNodes = (
  routes: HighDensityRoute[],
  srj: SimpleRouteJson,
): ViaNode[] => {
  const vias: ViaNode[] = []

  for (let routeIndex = 0; routeIndex < routes.length; routeIndex += 1) {
    const route = routes[routeIndex]
    if (!route) continue
    let seenIndexes: Set<number> | undefined

    for (let index = 0; index < route.route.length - 1; index += 1) {
      const current = route.route[index]
      const next = route.route[index + 1]
      if (!current || !next) continue
      // Existing plated holes provide this transition without adding a via.
      if (current.toNextSegmentType === "through_obstacle") continue
      if (current.z === next.z || !areSameXY(current, next)) continue
      const routeSeenIndexes = (seenIndexes ??= new Set<number>())

      const pointIndexes = [index, index + 1]
      for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const point = route.route[cursor]
        if (!point || !areSameXY(point, current)) break
        pointIndexes.push(cursor)
      }
      for (let cursor = index + 2; cursor < route.route.length; cursor += 1) {
        const point = route.route[cursor]
        if (!point || !areSameXY(point, current)) break
        pointIndexes.push(cursor)
      }

      // The initial pair and the two disjoint cursor ranges never repeat an index.
      const uniquePointIndexes = pointIndexes
      if (
        uniquePointIndexes.some((pointIndex) =>
          routeSeenIndexes.has(pointIndex),
        )
      ) {
        continue
      }
      for (const pointIndex of uniquePointIndexes) {
        routeSeenIndexes.add(pointIndex)
      }

      const endpointPointIndexes = uniquePointIndexes.filter(
        (pointIndex) =>
          pointIndex === 0 || pointIndex === route.route.length - 1,
      )
      const hasTaggedTerminal = endpointPointIndexes.some((pointIndex) =>
        Boolean(route.route[pointIndex]?.pcb_port_id),
      )

      let minZ = 0
      let maxZ = srj.layerCount - 1
      if (srj.allowBlindAndBuriedVias) {
        const endpointZ = uniquePointIndexes.map((i) => route.route[i]!.z)
        minZ = Math.min(...endpointZ)
        maxZ = Math.max(...endpointZ)
      }
      vias.push({
        routeIndex,
        rootConnectionName: getRootConnectionName(route),
        pointIndexes: uniquePointIndexes,
        zLayers: Array.from({ length: maxZ - minZ + 1 }, (_, z) => minZ + z),
        x: current.x,
        y: current.y,
        radius: (route.viaDiameter ?? srj.minViaDiameter ?? 0.3) / 2,
        movable: endpointPointIndexes.length === 0,
        canCanonicalize:
          endpointPointIndexes.length === 0 || !hasTaggedTerminal,
      })
    }
  }

  return vias
}

const collectSegmentsForRoute = (
  route: MutableRoute,
  routeIndex: number,
): Segment[] => {
  const segments: Segment[] = []

  for (let index = 0; index < route.route.length - 1; index += 1) {
    const start = route.route[index]
    const end = route.route[index + 1]
    if (!start || !end) continue
    if (start.z !== end.z || areSameXY(start, end)) continue
    segments.push({
      routeIndex,
      rootConnectionName: getRootConnectionName(route),
      startIndex: index,
      endIndex: index + 1,
      start,
      end,
      z: start.z,
      radius: (route.traceThickness ?? 0.1) / 2,
    })
  }

  return segments
}

const collectSegments = (routes: MutableRoute[]): Segment[] =>
  routes.flatMap((route, routeIndex) =>
    collectSegmentsForRoute(route, routeIndex),
  )

const getViaBounds = (via: ViaNode): Bounds2D => ({
  minX: via.x,
  minY: via.y,
  maxX: via.x,
  maxY: via.y,
})

const getSegmentBounds = (segment: Segment): Bounds2D => ({
  minX: Math.min(segment.start.x, segment.end.x),
  minY: Math.min(segment.start.y, segment.end.y),
  maxX: Math.max(segment.start.x, segment.end.x),
  maxY: Math.max(segment.start.y, segment.end.y),
})

const getObstacleBounds = (
  obstacle: SimpleRouteJson["obstacles"][number],
): Bounds2D => ({
  minX: obstacle.center.x - obstacle.width / 2,
  minY: obstacle.center.y - obstacle.height / 2,
  maxX: obstacle.center.x + obstacle.width / 2,
  maxY: obstacle.center.y + obstacle.height / 2,
})

export const getObstacleZLayers = (
  obstacle: SimpleRouteJson["obstacles"][number],
  layerCount: number,
) => {
  if (obstacle.zLayers && obstacle.zLayers.length > 0) {
    return obstacle.zLayers
  }

  const zLayers = Array.from({ length: layerCount }, (_, z) => z).filter((z) =>
    obstacle.layers.includes(mapZToLayerName(z, layerCount)),
  )

  return zLayers.length > 0
    ? zLayers
    : Array.from({ length: layerCount }, (_, z) => z)
}

const getBroadSpatialInteractionDistance = (
  srj: SimpleRouteJson,
  vias: ViaNode[],
  segments: Segment[],
) => {
  const maxViaRadius = vias.reduce(
    (currentMax, via) => Math.max(currentMax, via.radius),
    (srj.minViaDiameter ?? 0.3) / 2,
  )
  const maxSegmentRadius = segments.reduce(
    (currentMax, segment) => Math.max(currentMax, segment.radius),
    srj.minTraceWidth / 2,
  )
  const traceClearance =
    (srj.minTraceToPadEdgeClearance ??
      RELAXED_DRC_OPTIONS.traceClearance ??
      0.1) + CLEARANCE_SLACK

  return Math.max(
    maxViaRadius * 2 + PREFERRED_VIA_TO_VIA_CLEARANCE + CLEARANCE_SLACK,
    maxViaRadius + maxSegmentRadius + traceClearance,
    maxSegmentRadius * 2 + traceClearance,
    maxSegmentRadius + getTraceToPadEdgeClearance(srj) + CLEARANCE_SLACK,
    maxViaRadius + getViaEdgeToPadEdgeClearance(srj)! + CLEARANCE_SLACK,
  )
}

const projectPointOntoLineSegment = (
  point: Point,
  start: Point,
  end: Point,
) => {
  const segmentX = end.x - start.x
  const segmentY = end.y - start.y
  const lengthSquared = segmentX * segmentX + segmentY * segmentY
  if (lengthSquared <= POSITION_EPSILON) {
    return { x: start.x, y: start.y, t: 0 }
  }

  const t = clampValue(
    ((point.x - start.x) * segmentX + (point.y - start.y) * segmentY) /
      lengthSquared,
    0,
    1,
  )

  return {
    x: start.x + segmentX * t,
    y: start.y + segmentY * t,
    t,
  }
}

const pointToSegmentProjection = (point: Point, segment: Segment) =>
  projectPointOntoLineSegment(point, segment.start, segment.end)

export const getPointToObstacleDistance = (
  point: Point,
  obstacle: SimpleRouteJson["obstacles"][number],
): number => {
  if (obstacle.shape === "circle") {
    const centerDistance = Math.hypot(
      point.x - obstacle.center.x,
      point.y - obstacle.center.y,
    )
    return Math.max(0, centerDistance - obstacle.width / 2)
  }
  const halfWidth = obstacle.width / 2
  const halfHeight = obstacle.height / 2
  const dx = Math.max(Math.abs(point.x - obstacle.center.x) - halfWidth, 0)
  const dy = Math.max(Math.abs(point.y - obstacle.center.y) - halfHeight, 0)
  return Math.hypot(dx, dy)
}

const pointIsInsideRectObstacle = (
  point: Point,
  obstacle: SimpleRouteJson["obstacles"][number],
) =>
  point.x >= obstacle.center.x - obstacle.width / 2 - COORDINATE_EPSILON &&
  point.x <= obstacle.center.x + obstacle.width / 2 + COORDINATE_EPSILON &&
  point.y >= obstacle.center.y - obstacle.height / 2 - COORDINATE_EPSILON &&
  point.y <= obstacle.center.y + obstacle.height / 2 + COORDINATE_EPSILON

const getSameNetObstacleContainingPoint = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  point: Point & { z: number },
  connMap?: ConnectivityMap,
) =>
  srj.obstacles.find(
    (obstacle) =>
      obstacleSharesNet(getRootConnectionName(route), obstacle, connMap) &&
      getObstacleZLayers(obstacle, srj.layerCount).includes(point.z) &&
      pointIsInsideRectObstacle(point, obstacle),
  )

const getNearestObstacleNearPoint = (
  srj: SimpleRouteJson,
  point: Point,
  maxDistance = 0.6,
  predicate?: (obstacle: SimpleRouteJson["obstacles"][number]) => boolean,
) => {
  let nearestObstacle:
    | {
        obstacle: SimpleRouteJson["obstacles"][number]
        distance: number
      }
    | undefined

  for (const obstacle of srj.obstacles) {
    const distance = getPointToObstacleDistance(point, obstacle)
    if (distance > maxDistance) continue
    if (predicate && !predicate(obstacle)) continue
    if (!nearestObstacle || distance < nearestObstacle.distance) {
      nearestObstacle = {
        obstacle,
        distance,
      }
    }
  }

  return nearestObstacle?.obstacle
}

export const getRectRepulsion = (
  point: Point,
  obstacle: SimpleRouteJson["obstacles"][number],
  requiredDistance: number,
): { direction: Point; penetration: number } | undefined => {
  if (obstacle.shape === "circle") {
    const dx = point.x - obstacle.center.x
    const dy = point.y - obstacle.center.y
    const distance = Math.hypot(dx, dy)
    const penetration = requiredDistance + obstacle.width / 2 - distance
    if (penetration <= 0) return undefined
    let direction: Point = { x: 1, y: 0 }
    if (distance > POSITION_EPSILON) {
      direction = { x: dx / distance, y: dy / distance }
    }
    return { direction, penetration }
  }
  const halfWidth = obstacle.width / 2
  const halfHeight = obstacle.height / 2
  const closestX = clampValue(
    point.x,
    obstacle.center.x - halfWidth,
    obstacle.center.x + halfWidth,
  )
  const closestY = clampValue(
    point.y,
    obstacle.center.y - halfHeight,
    obstacle.center.y + halfHeight,
  )
  let separationX = point.x - closestX
  let separationY = point.y - closestY
  let distance = Math.hypot(separationX, separationY)

  if (distance <= POSITION_EPSILON) {
    const dxToSide = halfWidth - Math.abs(point.x - obstacle.center.x)
    const dyToSide = halfHeight - Math.abs(point.y - obstacle.center.y)
    if (dxToSide < dyToSide) {
      separationX = point.x >= obstacle.center.x ? 1 : -1
      separationY = 0
      distance = 0
    } else {
      separationX = 0
      separationY = point.y >= obstacle.center.y ? 1 : -1
      distance = 0
    }
  }

  const penetration = requiredDistance - distance
  if (penetration <= 0) return undefined

  const directionLength = Math.hypot(separationX, separationY)
  return {
    direction: {
      x: directionLength > POSITION_EPSILON ? separationX / directionLength : 1,
      y: directionLength > POSITION_EPSILON ? separationY / directionLength : 0,
    },
    penetration,
  }
}

const getRepulsionPointForError = (
  srj: SimpleRouteJson,
  error: Record<string, unknown>,
  center: Point,
  obstacleFilter?: (obstacle: SimpleRouteJson["obstacles"][number]) => boolean,
) => {
  const message = error.message
  if (typeof message !== "string" || !message.includes("pcb_")) {
    return center
  }

  const referencedPadIds = Array.isArray(error.pcb_pad_ids)
    ? error.pcb_pad_ids.filter((id): id is string => typeof id === "string")
    : []
  const referencedObstacle = srj.obstacles.find(
    (obstacle) =>
      referencedPadIds.some((id) => obstacle.connectedTo.includes(id)) &&
      (obstacleFilter?.(obstacle) ?? true),
  )
  if (referencedObstacle) return referencedObstacle.center

  return (
    getNearestObstacleNearPoint(srj, center, 0.6, obstacleFilter)?.center ??
    center
  )
}

const getCoincidentPointIndexes = (route: MutableRoute, pointIndex: number) => {
  const point = route.route[pointIndex]
  if (!point) return []
  const pointIndexes = [pointIndex]

  for (let cursor = pointIndex - 1; cursor >= 0; cursor -= 1) {
    const candidate = route.route[cursor]
    if (!candidate || !areSameXY(candidate, point)) break
    pointIndexes.push(cursor)
  }
  for (let cursor = pointIndex + 1; cursor < route.route.length; cursor += 1) {
    const candidate = route.route[cursor]
    if (!candidate || !areSameXY(candidate, point)) break
    pointIndexes.push(cursor)
  }

  return [...new Set(pointIndexes)]
}

const getMovableCoincidentPointIndexes = (
  route: MutableRoute,
  pointIndex: number,
) => {
  if (pointIndex <= 0 || pointIndex >= route.route.length - 1) return undefined

  const pointIndexes = getCoincidentPointIndexes(route, pointIndex)
  if (
    pointIndexes.includes(0) ||
    pointIndexes.includes(route.route.length - 1)
  ) {
    return undefined
  }

  return pointIndexes
}

const pointIsInsideBounds = (point: Point, bounds: SimpleRouteJson["bounds"]) =>
  point.x >= bounds.minX - COORDINATE_EPSILON &&
  point.x <= bounds.maxX + COORDINATE_EPSILON &&
  point.y >= bounds.minY - COORDINATE_EPSILON &&
  point.y <= bounds.maxY + COORDINATE_EPSILON

const getPointBoundsClearance = (
  point: Point,
  bounds: SimpleRouteJson["bounds"],
) =>
  Math.min(
    point.x - bounds.minX,
    bounds.maxX - point.x,
    point.y - bounds.minY,
    bounds.maxY - point.y,
  )

const pointIsOnSegment = (point: Point, start: Point, end: Point) => {
  const segmentX = end.x - start.x
  const segmentY = end.y - start.y
  const pointX = point.x - start.x
  const pointY = point.y - start.y
  const cross = segmentX * pointY - segmentY * pointX
  if (Math.abs(cross) > COORDINATE_EPSILON) return false

  const minX = Math.min(start.x, end.x) - COORDINATE_EPSILON
  const maxX = Math.max(start.x, end.x) + COORDINATE_EPSILON
  const minY = Math.min(start.y, end.y) - COORDINATE_EPSILON
  const maxY = Math.max(start.y, end.y) + COORDINATE_EPSILON

  return (
    point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY
  )
}

const pointIsInsideOutline = (
  point: Point,
  outline: NonNullable<SimpleRouteJson["outline"]>,
) => {
  if (outline.length < 3) return true

  for (let index = 0; index < outline.length; index += 1) {
    const start = outline[index]
    const end = outline[(index + 1) % outline.length]
    if (!start || !end) continue
    if (pointIsOnSegment(point, start, end)) return true
  }

  let inside = false
  for (
    let index = 0, previousIndex = outline.length - 1;
    index < outline.length;
    previousIndex = index, index += 1
  ) {
    const current = outline[index]
    const previous = outline[previousIndex]
    if (!current || !previous) continue

    const intersects =
      current.y > point.y !== previous.y > point.y &&
      point.x <
        ((previous.x - current.x) * (point.y - current.y)) /
          (previous.y - current.y) +
          current.x

    if (intersects) inside = !inside
  }

  return inside
}

const getPointOutlineClearance = (
  point: Point,
  outline: NonNullable<SimpleRouteJson["outline"]>,
) => {
  let minDistance = Number.POSITIVE_INFINITY

  for (let index = 0; index < outline.length; index += 1) {
    const start = outline[index]
    const end = outline[(index + 1) % outline.length]
    if (!start || !end) continue
    // A separated coordinate interval is a lower bound on Euclidean distance.
    // Keep the tolerance band so pruning cannot change boundary decisions.
    const searchDistance = minDistance + COORDINATE_EPSILON
    if (
      Math.min(start.x, end.x) - point.x > searchDistance ||
      point.x - Math.max(start.x, end.x) > searchDistance ||
      Math.min(start.y, end.y) - point.y > searchDistance ||
      point.y - Math.max(start.y, end.y) > searchDistance
    )
      continue
    minDistance = Math.min(
      minDistance,
      pointToSegmentDistance(point, start, end),
    )
  }

  return minDistance
}

const normalizeVector = (x: number, y: number) => {
  const length = Math.hypot(x, y)
  if (length <= POSITION_EPSILON) return undefined
  return { x: x / length, y: y / length }
}

const getOutlineSignedArea = (
  outline: NonNullable<SimpleRouteJson["outline"]>,
) => {
  let signedArea = 0

  for (let index = 0; index < outline.length; index += 1) {
    const current = outline[index]
    const next = outline[(index + 1) % outline.length]
    if (!current || !next) continue
    signedArea += current.x * next.y - next.x * current.y
  }

  return signedArea / 2
}

const getBoundsInwardNormal = (
  point: Point,
  bounds: SimpleRouteJson["bounds"],
) => {
  const leftClearance = point.x - bounds.minX
  const rightClearance = bounds.maxX - point.x
  const bottomClearance = point.y - bounds.minY
  const topClearance = bounds.maxY - point.y
  const minClearance = Math.min(
    leftClearance,
    rightClearance,
    bottomClearance,
    topClearance,
  )

  let inwardX = 0
  let inwardY = 0

  if (leftClearance <= minClearance + COORDINATE_EPSILON) inwardX += 1
  if (rightClearance <= minClearance + COORDINATE_EPSILON) inwardX -= 1
  if (bottomClearance <= minClearance + COORDINATE_EPSILON) inwardY += 1
  if (topClearance <= minClearance + COORDINATE_EPSILON) inwardY -= 1

  return normalizeVector(inwardX, inwardY)
}

const getOutlineInwardNormal = (
  point: Point,
  outline: NonNullable<SimpleRouteJson["outline"]>,
) => {
  const isInside = pointIsInsideOutline(point, outline)
  let nearestEdge:
    | {
        projection: Point
        start: Point
        end: Point
        distance: number
      }
    | undefined

  for (let index = 0; index < outline.length; index += 1) {
    const start = outline[index]
    const end = outline[(index + 1) % outline.length]
    if (!start || !end) continue

    const projection = projectPointOntoLineSegment(point, start, end)
    const distance = Math.hypot(point.x - projection.x, point.y - projection.y)
    if (!nearestEdge || distance < nearestEdge.distance) {
      nearestEdge = { projection, start, end, distance }
    }
  }

  if (!nearestEdge) return undefined

  const normalFromClosestPoint = normalizeVector(
    isInside
      ? point.x - nearestEdge.projection.x
      : nearestEdge.projection.x - point.x,
    isInside
      ? point.y - nearestEdge.projection.y
      : nearestEdge.projection.y - point.y,
  )
  if (normalFromClosestPoint) return normalFromClosestPoint

  const edgeX = nearestEdge.end.x - nearestEdge.start.x
  const edgeY = nearestEdge.end.y - nearestEdge.start.y
  const edgeLength = Math.hypot(edgeX, edgeY)
  if (edgeLength <= POSITION_EPSILON) return undefined

  const isCounterClockwise = getOutlineSignedArea(outline) >= 0
  return {
    x: isCounterClockwise ? -edgeY / edgeLength : edgeY / edgeLength,
    y: isCounterClockwise ? edgeX / edgeLength : -edgeX / edgeLength,
  }
}

const getPointBoardInwardNormal = (srj: SimpleRouteJson, point: Point) =>
  srj.outline && srj.outline.length >= 3
    ? getOutlineInwardNormal(point, srj.outline)
    : getBoundsInwardNormal(point, srj.bounds)

const pointIsInsideBoard = (srj: SimpleRouteJson, point: Point) =>
  srj.outline && srj.outline.length >= 3
    ? pointIsInsideOutline(point, srj.outline)
    : pointIsInsideBounds(point, srj.bounds)

export const getPointBoardClearance = (
  srj: SimpleRouteJson,
  point: Point,
): number => {
  if (srj.outline && srj.outline.length >= 3) {
    const clearance = getPointOutlineClearance(point, srj.outline)
    return pointIsInsideOutline(point, srj.outline) ? clearance : -clearance
  }

  return getPointBoundsClearance(point, srj.bounds)
}

export const getSegmentBoardClearance = (
  srj: SimpleRouteJson,
  start: Point,
  end: Point,
): number => {
  if (
    Math.abs(start.x - end.x) <= COORDINATE_EPSILON &&
    Math.abs(start.y - end.y) <= COORDINATE_EPSILON
  ) {
    return Math.min(
      getPointBoardClearance(srj, start),
      getPointBoardClearance(srj, end),
    )
  }

  if (srj.outline && srj.outline.length >= 3) {
    if (
      !pointIsInsideOutline(start, srj.outline) ||
      !pointIsInsideOutline(end, srj.outline)
    ) {
      return Math.min(
        getPointBoardClearance(srj, start),
        getPointBoardClearance(srj, end),
      )
    }

    let minDistance = Number.POSITIVE_INFINITY
    const minX = Math.min(start.x, end.x)
    const maxX = Math.max(start.x, end.x)
    const minY = Math.min(start.y, end.y)
    const maxY = Math.max(start.y, end.y)
    for (let index = 0; index < srj.outline.length; index += 1) {
      const edgeStart = srj.outline[index]
      const edgeEnd = srj.outline[(index + 1) % srj.outline.length]
      if (!edgeStart || !edgeEnd) continue
      const searchDistance = minDistance + COORDINATE_EPSILON
      if (
        Math.min(edgeStart.x, edgeEnd.x) - maxX > searchDistance ||
        minX - Math.max(edgeStart.x, edgeEnd.x) > searchDistance ||
        Math.min(edgeStart.y, edgeEnd.y) - maxY > searchDistance ||
        minY - Math.max(edgeStart.y, edgeEnd.y) > searchDistance
      )
        continue
      minDistance = Math.min(
        minDistance,
        segmentToSegmentMinDistance(start, end, edgeStart, edgeEnd),
      )
    }
    return minDistance
  }

  if (
    !pointIsInsideBounds(start, srj.bounds) ||
    !pointIsInsideBounds(end, srj.bounds)
  ) {
    return Math.min(
      getPointBoardClearance(srj, start),
      getPointBoardClearance(srj, end),
    )
  }

  return Math.min(
    getPointBoundsClearance(start, srj.bounds),
    getPointBoundsClearance(end, srj.bounds),
  )
}

const getBoardEdgeProximityThreshold = (
  srj: SimpleRouteJson,
  featureRadius: number,
) =>
  featureRadius +
  Math.max(
    PREFERRED_TRACE_TO_PAD_CLEARANCE,
    srj.defaultObstacleMargin ?? 0,
    RELAXED_DRC_OPTIONS.traceClearance ?? 0.1,
  )

const moveReducesClearanceIntoBoardEdgeZone = (
  currentClearance: number,
  nextClearance: number,
  edgeProximityThreshold: number,
) =>
  nextClearance < currentClearance - COORDINATE_EPSILON &&
  Math.min(currentClearance, nextClearance) <=
    edgeProximityThreshold + COORDINATE_EPSILON

const clipTranslationAgainstBoardEdge = (
  dx: number,
  dy: number,
  inwardNormal: Point,
  currentClearance: number,
  edgeProximityThreshold: number,
) => {
  const dot = dx * inwardNormal.x + dy * inwardNormal.y
  const maxOutwardMotion = Math.max(
    0,
    currentClearance - edgeProximityThreshold,
  )
  const minAllowedDot = -maxOutwardMotion

  if (dot >= minAllowedDot - COORDINATE_EPSILON) {
    return { x: dx, y: dy }
  }

  const adjustment = minAllowedDot - dot
  return {
    x: dx + inwardNormal.x * adjustment,
    y: dy + inwardNormal.y * adjustment,
  }
}

const clipPointTranslationAwayFromBoardEdge = (
  srj: SimpleRouteJson,
  point: Point,
  dx: number,
  dy: number,
  featureRadius: number,
) => {
  const inwardNormal = getPointBoardInwardNormal(srj, point)
  if (!inwardNormal) return { x: dx, y: dy }

  return clipTranslationAgainstBoardEdge(
    dx,
    dy,
    inwardNormal,
    getPointBoardClearance(srj, point),
    getBoardEdgeProximityThreshold(srj, featureRadius),
  )
}

const clipPointIndexesTranslationAwayFromBoardEdge = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndexes: number[],
  dx: number,
  dy: number,
  featureRadius: number,
) => {
  const uniquePointIndexes = [...new Set(pointIndexes)].sort(
    (left, right) => left - right,
  )
  let translation = { x: dx, y: dy }
  const edgeProximityThreshold = getBoardEdgeProximityThreshold(
    srj,
    featureRadius,
  )

  for (let pass = 0; pass < Math.max(1, uniquePointIndexes.length); pass += 1) {
    let changed = false

    for (const pointIndex of uniquePointIndexes) {
      const point = route.route[pointIndex]
      if (!point) continue

      const inwardNormal = getPointBoardInwardNormal(srj, point)
      if (!inwardNormal) continue

      const clippedTranslation = clipTranslationAgainstBoardEdge(
        translation.x,
        translation.y,
        inwardNormal,
        getPointBoardClearance(srj, point),
        edgeProximityThreshold,
      )

      if (
        Math.abs(clippedTranslation.x - translation.x) > POSITION_EPSILON ||
        Math.abs(clippedTranslation.y - translation.y) > POSITION_EPSILON
      ) {
        translation = clippedTranslation
        changed = true
      }
    }

    if (!changed) break
  }

  return translation
}

const getRoutePointIndexesMinBoardClearance = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndexes: number[],
  translatedPoints?: Map<number, Point>,
) => {
  const uniquePointIndexes = [...new Set(pointIndexes)].sort(
    (left, right) => left - right,
  )
  if (uniquePointIndexes.length === 0) return Number.POSITIVE_INFINITY

  const movedPointIndexes = new Set(uniquePointIndexes)
  const getPoint = (pointIndex: number) =>
    translatedPoints?.get(pointIndex) ?? route.route[pointIndex]

  let minClearance = Number.POSITIVE_INFINITY

  for (const pointIndex of uniquePointIndexes) {
    const point = getPoint(pointIndex)
    if (!point) continue
    minClearance = Math.min(minClearance, getPointBoardClearance(srj, point))
  }

  for (
    let pointIndex = 0;
    pointIndex < route.route.length - 1;
    pointIndex += 1
  ) {
    if (
      !movedPointIndexes.has(pointIndex) &&
      !movedPointIndexes.has(pointIndex + 1)
    ) {
      continue
    }

    const start = getPoint(pointIndex)
    const end = getPoint(pointIndex + 1)
    if (!start || !end) continue
    minClearance = Math.min(
      minClearance,
      getSegmentBoardClearance(srj, start, end),
    )
  }

  return minClearance
}

const canCertifyInteriorBoardTranslation = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndexes: number[],
  dx: number,
  dy: number,
  featureRadius: number,
): boolean => {
  // The original geometry remains authoritative near edges and for arbitrary
  // outlines. Only certify a finite, data-only rectangle's strict interior.
  const coordinateLimit = 10_000
  const outlineDescriptor = Object.getOwnPropertyDescriptor(srj, "outline")
  const outline = outlineDescriptor?.value
  if (
    !Array.isArray(outline) ||
    (outline.length !== 4 && outline.length !== 5)
  ) {
    return false
  }
  const marginDescriptor = Object.getOwnPropertyDescriptor(
    srj,
    "defaultObstacleMargin",
  )
  if (
    (marginDescriptor && !("value" in marginDescriptor)) ||
    (!marginDescriptor && "defaultObstacleMargin" in srj)
  ) {
    return false
  }
  const clearanceDescriptor = Object.getOwnPropertyDescriptor(
    RELAXED_DRC_OPTIONS,
    "traceClearance",
  )
  if (!clearanceDescriptor || !("value" in clearanceDescriptor)) return false
  const margin = marginDescriptor?.value ?? 0
  const traceClearance = clearanceDescriptor.value ?? 0.1
  if (
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Number.isFinite(featureRadius) ||
    featureRadius < 0 ||
    Math.abs(dx) > coordinateLimit ||
    Math.abs(dy) > coordinateLimit ||
    !Number.isFinite(margin) ||
    !Number.isFinite(traceClearance)
  ) {
    return false
  }

  const vertices: Point[] = []
  for (let index = 0; index < outline.length; index += 1) {
    const vertex = Object.getOwnPropertyDescriptor(outline, index)?.value
    if (!vertex || typeof vertex !== "object") return false
    const x = Object.getOwnPropertyDescriptor(vertex, "x")?.value
    const y = Object.getOwnPropertyDescriptor(vertex, "y")?.value
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > coordinateLimit ||
      Math.abs(y) > coordinateLimit
    ) {
      return false
    }
    vertices.push({ x, y })
  }
  const [first, second, third, fourth, closing] = vertices
  if (!first || !second || !third || !fourth) return false
  if (closing && (closing.x !== first.x || closing.y !== first.y)) return false
  const startsVertical =
    first.x === second.x &&
    second.y === third.y &&
    third.x === fourth.x &&
    fourth.y === first.y
  const startsHorizontal =
    first.y === second.y &&
    second.x === third.x &&
    third.y === fourth.y &&
    fourth.x === first.x
  if (!startsVertical && !startsHorizontal) return false
  const minX = Math.min(first.x, third.x)
  const maxX = Math.max(first.x, third.x)
  const minY = Math.min(first.y, third.y)
  const maxY = Math.max(first.y, third.y)
  if (maxX - minX < 1 || maxY - minY < 1) return false

  const points = Object.getOwnPropertyDescriptor(route, "route")?.value
  if (!Array.isArray(points)) return false
  const threshold =
    featureRadius +
    Math.max(PREFERRED_TRACE_TO_PAD_CLEARANCE, margin, traceClearance)
  // For coordinates bounded by 10,000 and rectangle sides at least 1,
  // edge-projection error is below 1e-8. Normalizing at clearance >= 0.16
  // bounds normal error by 1e-8, and L1 motion here is below 10,000, so
  // outward-dot roundoff stays below 1e-4. Reserve an extra 0.001 beyond
  // the original coordinate epsilon for these errors.
  // A rectangle's incident segments stay in the endpoints' convex interior;
  // L1 displacement also bounds outward motion along every unit normal.
  const interiorMargin = threshold + 2 * COORDINATE_EPSILON
  const movement = Math.abs(dx) + Math.abs(dy)
  for (const pointIndex of pointIndexes) {
    if (
      !Number.isInteger(pointIndex) ||
      pointIndex < 0 ||
      pointIndex >= points.length
    ) {
      return false
    }
    for (let index = pointIndex - 1; index <= pointIndex + 1; index += 1) {
      if (index < 0 || index >= points.length) continue
      const point = Object.getOwnPropertyDescriptor(points, index)?.value
      if (!point || typeof point !== "object") return false
      const x = Object.getOwnPropertyDescriptor(point, "x")?.value
      const y = Object.getOwnPropertyDescriptor(point, "y")?.value
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        Math.abs(x) > coordinateLimit ||
        Math.abs(y) > coordinateLimit
      ) {
        return false
      }
      const requiredClearance =
        interiorMargin + (index === pointIndex ? movement : 0)
      if (
        x - minX <= requiredClearance ||
        maxX - x <= requiredClearance ||
        y - minY <= requiredClearance ||
        maxY - y <= requiredClearance
      ) {
        return false
      }
    }
  }
  return true
}

type ClosedBoardTranslationContext = {
  srj: SimpleRouteJson
  minX: number
  maxX: number
  minY: number
  maxY: number
  preferredClearance: number
}

const closedBoardContextByRoute = new WeakMap<
  MutableRoute,
  ClosedBoardTranslationContext
>()
// Public calls keep their live descriptor path even if callers replace WeakMap
// methods. Only owned clones inside a certified synchronous broad call enter.
const getClosedBoardContext = closedBoardContextByRoute.get.bind(
  closedBoardContextByRoute,
)
const deleteClosedBoardContext = closedBoardContextByRoute.delete.bind(
  closedBoardContextByRoute,
)

const prepareClosedBoardTranslationContext = (
  srj: SimpleRouteJson,
): ClosedBoardTranslationContext | undefined => {
  const coordinateLimit = 10_000
  const outlineDescriptor = Object.getOwnPropertyDescriptor(srj, "outline")
  const outline = outlineDescriptor?.value
  if (
    !Array.isArray(outline) ||
    (outline.length !== 4 && outline.length !== 5)
  ) {
    return undefined
  }
  const marginDescriptor = Object.getOwnPropertyDescriptor(
    srj,
    "defaultObstacleMargin",
  )
  if (
    (marginDescriptor && !("value" in marginDescriptor)) ||
    (!marginDescriptor && "defaultObstacleMargin" in srj)
  ) {
    return undefined
  }
  const clearanceDescriptor = Object.getOwnPropertyDescriptor(
    RELAXED_DRC_OPTIONS,
    "traceClearance",
  )
  if (!clearanceDescriptor || !("value" in clearanceDescriptor))
    return undefined
  const margin = marginDescriptor?.value ?? 0
  const traceClearance = clearanceDescriptor.value ?? 0.1
  if (!Number.isFinite(margin) || !Number.isFinite(traceClearance))
    return undefined
  const vertices: Point[] = []
  for (let index = 0; index < outline.length; index += 1) {
    const vertex = Object.getOwnPropertyDescriptor(outline, index)?.value
    if (!vertex || typeof vertex !== "object") return undefined
    const x = Object.getOwnPropertyDescriptor(vertex, "x")?.value
    const y = Object.getOwnPropertyDescriptor(vertex, "y")?.value
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > coordinateLimit ||
      Math.abs(y) > coordinateLimit
    ) {
      return undefined
    }
    vertices.push({ x, y })
  }
  const [first, second, third, fourth, closing] = vertices
  if (!first || !second || !third || !fourth) return undefined
  if (closing && (closing.x !== first.x || closing.y !== first.y))
    return undefined
  const startsVertical =
    first.x === second.x &&
    second.y === third.y &&
    third.x === fourth.x &&
    fourth.y === first.y
  const startsHorizontal =
    first.y === second.y &&
    second.x === third.x &&
    third.y === fourth.y &&
    fourth.x === first.x
  if (!startsVertical && !startsHorizontal) return undefined
  const minX = Math.min(first.x, third.x)
  const maxX = Math.max(first.x, third.x)
  const minY = Math.min(first.y, third.y)
  const maxY = Math.max(first.y, third.y)
  if (maxX - minX < 1 || maxY - minY < 1) return undefined
  return {
    srj,
    minX,
    maxX,
    minY,
    maxY,
    preferredClearance: Math.max(
      PREFERRED_TRACE_TO_PAD_CLEARANCE,
      margin,
      traceClearance,
    ),
  }
}

const canCertifyClosedInteriorBoardTranslation = (
  context: ClosedBoardTranslationContext,
  route: MutableRoute,
  pointIndexes: number[],
  dx: number,
  dy: number,
  featureRadius: number,
): boolean => {
  const coordinateLimit = 10_000
  if (
    !Number.isFinite(dx) ||
    !Number.isFinite(dy) ||
    !Number.isFinite(featureRadius) ||
    featureRadius < 0 ||
    Math.abs(dx) > coordinateLimit ||
    Math.abs(dy) > coordinateLimit
  ) {
    return false
  }
  const points = route.route
  const threshold = featureRadius + context.preferredClearance
  const interiorMargin = threshold + 2 * COORDINATE_EPSILON
  const movement = Math.abs(dx) + Math.abs(dy)
  for (const pointIndex of pointIndexes) {
    if (
      !Number.isInteger(pointIndex) ||
      pointIndex < 0 ||
      pointIndex >= points.length
    ) {
      return false
    }
    for (let index = pointIndex - 1; index <= pointIndex + 1; index += 1) {
      if (index < 0 || index >= points.length) continue
      const point = points[index]
      if (!point || typeof point !== "object") return false
      const x = point.x
      const y = point.y
      if (
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        Math.abs(x) > coordinateLimit ||
        Math.abs(y) > coordinateLimit
      ) {
        return false
      }
      const requiredClearance =
        interiorMargin + (index === pointIndex ? movement : 0)
      if (
        x - context.minX <= requiredClearance ||
        context.maxX - x <= requiredClearance ||
        y - context.minY <= requiredClearance ||
        context.maxY - y <= requiredClearance
      ) {
        return false
      }
    }
  }
  return true
}

export const getSafeTranslationForPointIndexes = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndexes: number[],
  dx: number,
  dy: number,
  featureRadius: number,
): Point | undefined => {
  const sortedPointIndexes = [...new Set(pointIndexes)].sort(
    (left, right) => left - right,
  )
  if (sortedPointIndexes.length === 0) return undefined
  const closedBoardContext = getClosedBoardContext(route)
  if (
    closedBoardContext?.srj === srj
      ? canCertifyClosedInteriorBoardTranslation(
          closedBoardContext,
          route,
          sortedPointIndexes,
          dx,
          dy,
          featureRadius,
        )
      : canCertifyInteriorBoardTranslation(
          srj,
          route,
          sortedPointIndexes,
          dx,
          dy,
          featureRadius,
        )
  ) {
    return Math.abs(dx) <= POSITION_EPSILON && Math.abs(dy) <= POSITION_EPSILON
      ? undefined
      : { x: dx, y: dy }
  }
  const translation = clipPointIndexesTranslationAwayFromBoardEdge(
    srj,
    route,
    sortedPointIndexes,
    dx,
    dy,
    featureRadius,
  )
  if (
    Math.abs(translation.x) <= POSITION_EPSILON &&
    Math.abs(translation.y) <= POSITION_EPSILON
  ) {
    return undefined
  }
  const translatedPoints = new Map<number, Point>()

  for (const pointIndex of sortedPointIndexes) {
    const point = route.route[pointIndex]
    if (!point) continue

    const translatedPoint = {
      x: point.x + translation.x,
      y: point.y + translation.y,
    }
    translatedPoints.set(pointIndex, translatedPoint)
  }

  const currentMinClearance = getRoutePointIndexesMinBoardClearance(
    srj,
    route,
    sortedPointIndexes,
  )
  const translatedMinClearance = getRoutePointIndexesMinBoardClearance(
    srj,
    route,
    sortedPointIndexes,
    translatedPoints,
  )

  if (translatedMinClearance < featureRadius - COORDINATE_EPSILON) {
    return undefined
  }

  const edgeProximityThreshold = getBoardEdgeProximityThreshold(
    srj,
    featureRadius,
  )
  if (
    moveReducesClearanceIntoBoardEdgeZone(
      currentMinClearance,
      translatedMinClearance,
      edgeProximityThreshold,
    )
  ) {
    return undefined
  }

  return translation
}

const moveRoutePoint = (
  routes: MutableRoute[],
  routeIndex: number,
  pointIndex: number,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
  featureRadius: number,
) => {
  const route = routes[routeIndex]
  if (!route) return false

  const pointIndexes = getMovableCoincidentPointIndexes(route, pointIndex)
  if (!pointIndexes) return false
  const translation = getSafeTranslationForPointIndexes(
    srj,
    route,
    pointIndexes,
    dx,
    dy,
    featureRadius,
  )
  if (!translation) {
    return false
  }

  let changed = false
  for (const candidateIndex of pointIndexes) {
    const point = route.route[candidateIndex]
    if (!point) continue
    point.x += translation.x
    point.y += translation.y
    clampToBounds(point, srj.bounds)
    changed = true
  }

  return changed
}

const getEndpointPointIndexesIfTranslationPreservesConnection = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndex: number,
  dx: number,
  dy: number,
  connMap?: ConnectivityMap,
) => {
  const point = route.route[pointIndex]
  if (
    !point ||
    point.pcb_port_id ||
    (pointIndex !== 0 && pointIndex !== route.route.length - 1)
  ) {
    return undefined
  }

  const connectionObstacle = getSameNetObstacleContainingPoint(
    srj,
    route,
    point,
    connMap,
  )
  if (!connectionObstacle) return undefined

  const nextPoint = { ...point, x: point.x + dx, y: point.y + dy }
  if (
    !pointIsInsideBoard(srj, nextPoint) ||
    !pointIsInsideRectObstacle(nextPoint, connectionObstacle)
  ) {
    return undefined
  }

  return getCoincidentPointIndexes(route, pointIndex)
}

const getMovableOrConnectedEndpointPointIndexes = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndex: number,
  dx: number,
  dy: number,
  connMap?: ConnectivityMap,
) =>
  getMovableCoincidentPointIndexes(route, pointIndex) ??
  getEndpointPointIndexesIfTranslationPreservesConnection(
    srj,
    route,
    pointIndex,
    dx,
    dy,
    connMap,
  )

const moveSegmentByTranslation = (
  routes: MutableRoute[],
  segment: Segment,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
) => {
  const route = routes[segment.routeIndex]
  if (!route) return false

  const startIndexes = getMovableOrConnectedEndpointPointIndexes(
    srj,
    route,
    segment.startIndex,
    dx,
    dy,
    connMap,
  )
  const endIndexes = getMovableOrConnectedEndpointPointIndexes(
    srj,
    route,
    segment.endIndex,
    dx,
    dy,
    connMap,
  )
  if (!startIndexes || !endIndexes) return false

  const pointIndexes = [...new Set([...startIndexes, ...endIndexes])]
  const translation = getSafeTranslationForPointIndexes(
    srj,
    route,
    pointIndexes,
    dx,
    dy,
    segment.radius,
  )
  if (!translation) {
    return false
  }

  let changed = false
  for (const pointIndex of pointIndexes) {
    const point = route.route[pointIndex]
    if (!point) continue
    point.x += translation.x
    point.y += translation.y
    clampToBounds(point, srj.bounds)
    changed = true
  }

  return changed
}

const moveRoutePointIndexesByTranslation = (
  route: MutableRoute,
  pointIndexes: number[],
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
  featureRadius: number,
) => {
  const translation = getSafeTranslationForPointIndexes(
    srj,
    route,
    pointIndexes,
    dx,
    dy,
    featureRadius,
  )
  if (!translation) return false

  let changed = false
  for (const pointIndex of pointIndexes) {
    const point = route.route[pointIndex]
    if (!point) continue
    point.x += translation.x
    point.y += translation.y
    clampToBounds(point, srj.bounds)
    changed = true
  }

  return changed
}

const routeEndpointPreservesConnectionAfterTranslation = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndex: number,
  dx: number,
  dy: number,
  connMap?: ConnectivityMap,
) => {
  const point = route.route[pointIndex]
  if (!point) return false
  if (point.pcb_port_id) return false

  const connectionObstacle = getSameNetObstacleContainingPoint(
    srj,
    route,
    point,
    connMap,
  )
  if (!connectionObstacle) return false

  return pointIsInsideRectObstacle(
    { ...point, x: point.x + dx, y: point.y + dy },
    connectionObstacle,
  )
}

const getEndpointConnectionObstacle = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  pointIndex: number,
  connMap?: ConnectivityMap,
) => {
  const point = route.route[pointIndex]
  if (!point || point.pcb_port_id) return undefined
  return getSameNetObstacleContainingPoint(srj, route, point, connMap)
}

const clampTranslationToEndpointConnectionObstacles = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  dx: number,
  dy: number,
  connMap?: ConnectivityMap,
) => {
  let minDx = Number.NEGATIVE_INFINITY
  let maxDx = Number.POSITIVE_INFINITY
  let minDy = Number.NEGATIVE_INFINITY
  let maxDy = Number.POSITIVE_INFINITY

  for (const pointIndex of [0, route.route.length - 1]) {
    const point = route.route[pointIndex]
    const obstacle = getEndpointConnectionObstacle(
      srj,
      route,
      pointIndex,
      connMap,
    )
    if (!point || !obstacle) return undefined

    minDx = Math.max(minDx, obstacle.center.x - obstacle.width / 2 - point.x)
    maxDx = Math.min(maxDx, obstacle.center.x + obstacle.width / 2 - point.x)
    minDy = Math.max(minDy, obstacle.center.y - obstacle.height / 2 - point.y)
    maxDy = Math.min(maxDy, obstacle.center.y + obstacle.height / 2 - point.y)
  }

  if (minDx > maxDx || minDy > maxDy) return undefined

  return {
    x: clampValue(dx, minDx, maxDx),
    y: clampValue(dy, minDy, maxDy),
  }
}

const moveRouteByTranslationPreservingEndpointConnections = (
  routes: MutableRoute[],
  routeIndex: number,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
  featureRadius: number,
  connMap?: ConnectivityMap,
) => {
  const route = routes[routeIndex]
  if (!route || route.route.length === 0) return false

  const endpointClippedTranslation =
    clampTranslationToEndpointConnectionObstacles(srj, route, dx, dy, connMap)
  if (!endpointClippedTranslation) return false

  const pointIndexes = route.route.map((_, pointIndex) => pointIndex)
  const translation = getSafeTranslationForPointIndexes(
    srj,
    route,
    pointIndexes,
    endpointClippedTranslation.x,
    endpointClippedTranslation.y,
    featureRadius,
  )
  if (!translation) return false

  const lastPointIndex = route.route.length - 1
  if (
    !routeEndpointPreservesConnectionAfterTranslation(
      srj,
      route,
      0,
      translation.x,
      translation.y,
      connMap,
    ) ||
    !routeEndpointPreservesConnectionAfterTranslation(
      srj,
      route,
      lastPointIndex,
      translation.x,
      translation.y,
      connMap,
    )
  ) {
    return false
  }

  let changed = false
  for (const point of route.route) {
    point.x += translation.x
    point.y += translation.y
    clampToBounds(point, srj.bounds)
    changed = true
  }

  return changed
}

const routeHasInternalLayerTransition = (route: MutableRoute) => {
  for (let index = 0; index < route.route.length - 1; index += 1) {
    const point = route.route[index]
    const nextPoint = route.route[index + 1]
    if (!point || !nextPoint) continue
    if (point.z !== nextPoint.z && areSameXY(point, nextPoint)) {
      return true
    }
  }

  return false
}

const segmentVectorsAreCollinear = (
  left: Point,
  middle: Point,
  right: Point,
) => {
  const leftX = middle.x - left.x
  const leftY = middle.y - left.y
  const rightX = right.x - middle.x
  const rightY = right.y - middle.y
  return Math.abs(leftX * rightY - leftY * rightX) <= COORDINATE_EPSILON
}

const pointIsOnSegmentLine = (
  point: HighDensityRoute["route"][number],
  segment: Segment,
) => {
  if (point.z !== segment.z) return false
  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const pointX = point.x - segment.start.x
  const pointY = point.y - segment.start.y
  return Math.abs(segmentX * pointY - segmentY * pointX) <= COORDINATE_EPSILON
}

const getCollinearRunPointIndexes = (route: MutableRoute, segment: Segment) => {
  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const axisLineTolerance = Math.max(
    COORDINATE_EPSILON,
    (route.traceThickness ?? 0.1) * 0.12,
  )
  const isHorizontal = Math.abs(segmentY) <= axisLineTolerance
  const isVertical = Math.abs(segmentX) <= axisLineTolerance
  let startIndex = segment.startIndex
  let endIndex = segment.endIndex

  if (isHorizontal || isVertical) {
    const lineCoordinate = isHorizontal
      ? (segment.start.y + segment.end.y) / 2
      : (segment.start.x + segment.end.x) / 2
    while (startIndex > 0) {
      const previousPoint = route.route[startIndex - 1]
      if (
        !previousPoint ||
        previousPoint.z !== segment.z ||
        Math.abs(
          (isHorizontal ? previousPoint.y : previousPoint.x) - lineCoordinate,
        ) > axisLineTolerance
      ) {
        break
      }
      startIndex -= 1
    }

    while (endIndex < route.route.length - 1) {
      const nextPoint = route.route[endIndex + 1]
      if (
        !nextPoint ||
        nextPoint.z !== segment.z ||
        Math.abs((isHorizontal ? nextPoint.y : nextPoint.x) - lineCoordinate) >
          axisLineTolerance
      ) {
        break
      }
      endIndex += 1
    }

    return Array.from(
      { length: endIndex - startIndex + 1 },
      (_, index) => startIndex + index,
    )
  }

  while (startIndex > 0) {
    const previousPoint = route.route[startIndex - 1]
    const currentPoint = route.route[startIndex]
    const nextPoint = route.route[startIndex + 1]
    if (
      !previousPoint ||
      !currentPoint ||
      !nextPoint ||
      previousPoint.z !== segment.z ||
      !pointIsOnSegmentLine(previousPoint, segment) ||
      !segmentVectorsAreCollinear(previousPoint, currentPoint, nextPoint)
    ) {
      break
    }
    startIndex -= 1
  }

  while (endIndex < route.route.length - 1) {
    const previousPoint = route.route[endIndex - 1]
    const currentPoint = route.route[endIndex]
    const nextPoint = route.route[endIndex + 1]
    if (
      !previousPoint ||
      !currentPoint ||
      !nextPoint ||
      nextPoint.z !== segment.z ||
      !pointIsOnSegmentLine(nextPoint, segment) ||
      !segmentVectorsAreCollinear(previousPoint, currentPoint, nextPoint)
    ) {
      break
    }
    endIndex += 1
  }

  return Array.from(
    { length: endIndex - startIndex + 1 },
    (_, index) => startIndex + index,
  )
}

const getMovableCollinearRunPointIndexes = (
  route: MutableRoute,
  segment: Segment,
) => {
  const runPointIndexes = getCollinearRunPointIndexes(route, segment)
  if (runPointIndexes.length <= 2) return undefined

  const movablePointIndexes: number[] = []
  for (const pointIndex of runPointIndexes) {
    const coincidentIndexes = getMovableCoincidentPointIndexes(
      route,
      pointIndex,
    )
    if (!coincidentIndexes) return undefined
    movablePointIndexes.push(...coincidentIndexes)
  }

  return [...new Set(movablePointIndexes)]
}

const moveCollinearSegmentRunByTranslation = (
  routes: MutableRoute[],
  segment: Segment,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
) => {
  const route = routes[segment.routeIndex]
  if (!route) return false

  const movablePointIndexes = getMovableCollinearRunPointIndexes(route, segment)
  if (!movablePointIndexes) return false

  return moveRoutePointIndexesByTranslation(
    route,
    movablePointIndexes,
    dx,
    dy,
    srj,
    segment.radius,
  )
}

const routePointIsLayerTransition = (
  route: MutableRoute,
  pointIndex: number,
) => {
  const point = route.route[pointIndex]
  if (!point) return false
  const previousPoint = route.route[pointIndex - 1]
  const nextPoint = route.route[pointIndex + 1]
  return (
    (previousPoint &&
      previousPoint.z !== point.z &&
      areSameXY(previousPoint, point)) ||
    (nextPoint && nextPoint.z !== point.z && areSameXY(nextPoint, point))
  )
}

const routePointCanMoveAsLocalSpan = (
  route: MutableRoute,
  pointIndex: number,
) =>
  pointIndex > 0 &&
  pointIndex < route.route.length - 1 &&
  !routePointIsLayerTransition(route, pointIndex)

const segmentOverlapsBounds = (segment: Segment, bounds: Bounds2D) =>
  getSegmentBounds(segment).maxX >= bounds.minX - COORDINATE_EPSILON &&
  getSegmentBounds(segment).minX <= bounds.maxX + COORDINATE_EPSILON &&
  getSegmentBounds(segment).maxY >= bounds.minY - COORDINATE_EPSILON &&
  getSegmentBounds(segment).minY <= bounds.maxY + COORDINATE_EPSILON

const routeSegmentCanJoinLocalObstacleSpan = (
  route: MutableRoute,
  segment: Segment,
  obstacleBounds: Bounds2D,
) => {
  const start = route.route[segment.startIndex]
  const end = route.route[segment.endIndex]
  if (!start || !end) return false
  if (start.z !== segment.z || end.z !== segment.z) return false
  if (!segmentOverlapsBounds(segment, obstacleBounds)) return false
  return (
    routePointCanMoveAsLocalSpan(route, segment.startIndex) ||
    routePointCanMoveAsLocalSpan(route, segment.endIndex)
  )
}

const getLocalObstacleSpanPointIndexes = (
  route: MutableRoute,
  segment: Segment,
  obstacle: SimpleRouteJson["obstacles"][number],
  requiredDistance: number,
) => {
  const obstacleBounds = expandBounds2d(
    getObstacleBounds(obstacle),
    requiredDistance,
  )
  let startSegmentIndex = segment.startIndex
  let endSegmentIndex = segment.startIndex

  while (startSegmentIndex > 0) {
    const leftSegment = {
      ...segment,
      startIndex: startSegmentIndex - 1,
      endIndex: startSegmentIndex,
      start: route.route[startSegmentIndex - 1]!,
      end: route.route[startSegmentIndex]!,
    }
    if (
      !route.route[startSegmentIndex - 1] ||
      !routeSegmentCanJoinLocalObstacleSpan(route, leftSegment, obstacleBounds)
    ) {
      break
    }
    startSegmentIndex -= 1
  }

  while (endSegmentIndex < route.route.length - 2) {
    const rightSegment = {
      ...segment,
      startIndex: endSegmentIndex + 1,
      endIndex: endSegmentIndex + 2,
      start: route.route[endSegmentIndex + 1]!,
      end: route.route[endSegmentIndex + 2]!,
    }
    if (
      !route.route[endSegmentIndex + 2] ||
      !routeSegmentCanJoinLocalObstacleSpan(route, rightSegment, obstacleBounds)
    ) {
      break
    }
    endSegmentIndex += 1
  }

  const pointIndexes: number[] = []
  for (
    let index = startSegmentIndex;
    index <= endSegmentIndex + 1;
    index += 1
  ) {
    if (routePointCanMoveAsLocalSpan(route, index)) {
      pointIndexes.push(index)
    }
  }

  return [...new Set(pointIndexes)]
}

const moveLocalObstacleSpanByTranslation = (
  routes: MutableRoute[],
  segment: Segment,
  obstacle: SimpleRouteJson["obstacles"][number],
  requiredDistance: number,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
) => {
  const route = routes[segment.routeIndex]
  if (!route) return false

  const pointIndexes = getLocalObstacleSpanPointIndexes(
    route,
    segment,
    obstacle,
    requiredDistance,
  )
  if (pointIndexes.length <= 2) return false

  return moveRoutePointIndexesByTranslation(
    route,
    pointIndexes,
    dx,
    dy,
    srj,
    segment.radius,
  )
}

const getDirectionAwayFromPoint = (segment: Segment, point: Point) => {
  const projection = pointToSegmentProjection(point, segment)
  const separationX = projection.x - point.x
  const separationY = projection.y - point.y
  const distance = Math.hypot(separationX, separationY)
  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const segmentLength = Math.hypot(segmentX, segmentY)
  const fallbackSign = segment.routeIndex % 2 === 0 ? 1 : -1

  return {
    projection,
    direction:
      distance > POSITION_EPSILON
        ? {
            x: separationX / distance,
            y: separationY / distance,
          }
        : segmentLength > POSITION_EPSILON
          ? {
              x: (-segmentY / segmentLength) * fallbackSign,
              y: (segmentX / segmentLength) * fallbackSign,
            }
          : { x: 1, y: 0 },
  }
}

const insertDetourPointAwayFromPoint = (
  routes: MutableRoute[],
  segment: Segment,
  point: Point,
  srj: SimpleRouteJson,
  scale: number,
) => {
  const route = routes[segment.routeIndex]
  if (!route) return false

  const { projection, direction } = getDirectionAwayFromPoint(segment, point)
  const detourTranslation = clipPointTranslationAwayFromBoardEdge(
    srj,
    projection,
    direction.x * MAX_ERROR_MOVE * scale,
    direction.y * MAX_ERROR_MOVE * scale,
    segment.radius,
  )
  if (
    Math.abs(detourTranslation.x) <= POSITION_EPSILON &&
    Math.abs(detourTranslation.y) <= POSITION_EPSILON
  ) {
    return false
  }
  const detourPoint = {
    ...route.route[segment.startIndex]!,
    x: projection.x + detourTranslation.x,
    y: projection.y + detourTranslation.y,
  }
  clampToBounds(detourPoint, srj.bounds)
  if (
    pointToSegmentDistance(detourPoint, segment.start, segment.end) <=
    COORDINATE_EPSILON
  ) {
    return false
  }

  const startPoint = route.route[segment.startIndex]
  const endPoint = route.route[segment.endIndex]
  if (!startPoint || !endPoint) return false

  const currentMinClearance = getSegmentBoardClearance(
    srj,
    startPoint,
    endPoint,
  )
  const detourMinClearance = Math.min(
    getPointBoardClearance(srj, detourPoint),
    getSegmentBoardClearance(srj, startPoint, detourPoint),
    getSegmentBoardClearance(srj, detourPoint, endPoint),
  )
  if (detourMinClearance < segment.radius - COORDINATE_EPSILON) return false

  const edgeProximityThreshold = getBoardEdgeProximityThreshold(
    srj,
    segment.radius,
  )
  if (
    moveReducesClearanceIntoBoardEdgeZone(
      currentMinClearance,
      detourMinClearance,
      edgeProximityThreshold,
    )
  ) {
    return false
  }

  route.route.splice(segment.endIndex, 0, detourPoint)
  return true
}

const translateVia = (
  routes: MutableRoute[],
  via: ViaNode,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
) => {
  const route = routes[via.routeIndex]
  if (!route) return false
  const translation = clipPointTranslationAwayFromBoardEdge(
    srj,
    via,
    dx,
    dy,
    via.radius,
  )
  if (
    Math.abs(translation.x) <= POSITION_EPSILON &&
    Math.abs(translation.y) <= POSITION_EPSILON
  ) {
    return false
  }

  const nextPosition = {
    x: via.x + translation.x,
    y: via.y + translation.y,
  }
  const currentClearance = getPointBoardClearance(srj, via)
  const nextClearance = getPointBoardClearance(srj, nextPosition)
  if (nextClearance < via.radius - COORDINATE_EPSILON) return false

  const edgeProximityThreshold = getBoardEdgeProximityThreshold(srj, via.radius)
  if (
    moveReducesClearanceIntoBoardEdgeZone(
      currentClearance,
      nextClearance,
      edgeProximityThreshold,
    )
  ) {
    return false
  }

  via.x += translation.x
  via.y += translation.y
  clampToBounds(via, srj.bounds)
  for (const pointIndex of via.pointIndexes) {
    const point = route.route[pointIndex]
    if (!point) continue
    point.x = via.x
    point.y = via.y
  }
  return true
}

export const getSameRootViaSite = ({
  routes,
  via,
  srj,
}: {
  routes: MutableRoute[]
  via: ViaNode
  srj: SimpleRouteJson
}): ViaNode[] => {
  if (!Number.isInteger(via.routeIndex)) return []
  const currentRoute = routes[via.routeIndex]
  if (!currentRoute || via.routeIndex < 0 || via.routeIndex >= routes.length)
    return []

  const currentRouteVias = collectViaNodes([currentRoute], srj)
  const currentVia = currentRouteVias.find((candidate) =>
    candidate.pointIndexes.some((pointIndex) =>
      via.pointIndexes.includes(pointIndex),
    ),
  )
  if (!currentVia) return []

  const siteVias: ViaNode[] = []
  for (let routeIndex = 0; routeIndex < routes.length; routeIndex += 1) {
    const route = routes[routeIndex]
    if (
      !route ||
      getRootConnectionName(route) !== currentVia.rootConnectionName
    )
      continue

    // Grouping remains live and route-local. Reuse only the target route's
    // collection; unrelated roots cannot contribute to the filtered site.
    const routeVias =
      routeIndex === via.routeIndex
        ? currentRouteVias
        : collectViaNodes([route], srj)
    for (const candidate of routeVias) {
      candidate.routeIndex = routeIndex
      if (
        candidate.rootConnectionName === currentVia.rootConnectionName &&
        Math.hypot(candidate.x - currentVia.x, candidate.y - currentVia.y) <=
          COORDINATE_EPSILON
      ) {
        siteVias.push(candidate)
      }
    }
  }
  return siteVias
}

const translateSameRootViaSite = (
  routes: MutableRoute[],
  via: ViaNode,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
) => {
  const siteVias = getSameRootViaSite({ routes, via, srj })
  if (
    siteVias.length === 0 ||
    siteVias.some(
      (candidate) =>
        !candidate.movable || routes[candidate.routeIndex] === undefined,
    )
  )
    return false

  const representativeVia = siteVias.reduce((largest, candidate) =>
    candidate.radius > largest.radius ? candidate : largest,
  )
  if (!translateVia(routes, representativeVia, dx, dy, srj)) return false

  for (const candidate of siteVias) {
    if (candidate === representativeVia) continue
    candidate.x = representativeVia.x
    candidate.y = representativeVia.y
    const route = routes[candidate.routeIndex]!
    for (const pointIndex of candidate.pointIndexes) {
      const point = route.route[pointIndex]
      if (!point) continue
      point.x = representativeVia.x
      point.y = representativeVia.y
    }
  }
  return true
}

const moveVia = (
  routes: MutableRoute[],
  via: ViaNode,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
) =>
  via.movable &&
  getSameRootViaSite({ routes, via, srj }).length <= 1 &&
  translateVia(routes, via, dx, dy, srj)

const moveSegmentAwayFromPoint = (
  routes: MutableRoute[],
  segment: Segment,
  point: Point,
  srj: SimpleRouteJson,
  scale = 1,
) => {
  const { projection, direction } = getDirectionAwayFromPoint(segment, point)
  const move = MAX_ERROR_MOVE * scale
  const startWeight = 1 - projection.t
  const endWeight = projection.t

  const movedStart = moveRoutePoint(
    routes,
    segment.routeIndex,
    segment.startIndex,
    direction.x * move * startWeight,
    direction.y * move * startWeight,
    srj,
    segment.radius,
  )
  const movedEnd = moveRoutePoint(
    routes,
    segment.routeIndex,
    segment.endIndex,
    direction.x * move * endWeight,
    direction.y * move * endWeight,
    srj,
    segment.radius,
  )

  if (movedStart || movedEnd) {
    return true
  }

  return insertDetourPointAwayFromPoint(routes, segment, point, srj, scale)
}

const moveSegmentAwayFromObstacle = (
  routes: MutableRoute[],
  segment: Segment,
  obstacle: SimpleRouteJson["obstacles"][number],
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
  scale = 1,
) => {
  const requiredDistance =
    segment.radius + getTraceToPadEdgeClearance(srj) + CLEARANCE_SLACK
  const repulsion = getSegmentRectRepulsion(segment, obstacle, requiredDistance)
  if (!repulsion) return false

  const move = Math.min(
    TRACE_PAD_REPAIR_MAX_MOVE * Math.abs(scale),
    repulsion.penetration + CLEARANCE_SLACK,
  )
  const dx = repulsion.direction.x * move
  const dy = repulsion.direction.y * move

  const route = routes[segment.routeIndex]
  if (!route) return false
  const shouldTryRouteTranslationFirst = !routeHasInternalLayerTransition(route)
  if (
    shouldTryRouteTranslationFirst &&
    moveRouteByTranslationPreservingEndpointConnections(
      routes,
      segment.routeIndex,
      dx,
      dy,
      srj,
      segment.radius,
      connMap,
    )
  ) {
    return true
  }
  const movedSegment =
    moveLocalObstacleSpanByTranslation(
      routes,
      segment,
      obstacle,
      requiredDistance,
      dx,
      dy,
      srj,
    ) ||
    moveCollinearSegmentRunByTranslation(routes, segment, dx, dy, srj) ||
    moveSegmentByTranslation(routes, segment, dx, dy, srj, connMap)
  if (movedSegment) return true

  if (
    !shouldTryRouteTranslationFirst &&
    moveRouteByTranslationPreservingEndpointConnections(
      routes,
      segment.routeIndex,
      dx,
      dy,
      srj,
      segment.radius,
      connMap,
    )
  ) {
    return true
  }

  const halfWidth = obstacle.width / 2
  const halfHeight = obstacle.height / 2
  const detourPoints =
    Math.abs(repulsion.direction.y) >= Math.abs(repulsion.direction.x)
      ? [
          {
            ...route.route[segment.startIndex]!,
            x: obstacle.center.x - halfWidth - requiredDistance,
            y:
              obstacle.center.y +
              repulsion.direction.y * (halfHeight + requiredDistance),
          },
          {
            ...route.route[segment.startIndex]!,
            x: obstacle.center.x + halfWidth + requiredDistance,
            y:
              obstacle.center.y +
              repulsion.direction.y * (halfHeight + requiredDistance),
          },
        ]
      : [
          {
            ...route.route[segment.startIndex]!,
            x:
              obstacle.center.x +
              repulsion.direction.x * (halfWidth + requiredDistance),
            y: obstacle.center.y - halfHeight - requiredDistance,
          },
          {
            ...route.route[segment.startIndex]!,
            x:
              obstacle.center.x +
              repulsion.direction.x * (halfWidth + requiredDistance),
            y: obstacle.center.y + halfHeight + requiredDistance,
          },
        ]

  const orderedDetourPoints = detourPoints
    .map((point) => {
      const { t } = pointToSegmentProjection(point, segment)
      const projectionPoint = {
        x: segment.start.x + (segment.end.x - segment.start.x) * t,
        y: segment.start.y + (segment.end.y - segment.start.y) * t,
      }
      const translation = clipPointTranslationAwayFromBoardEdge(
        srj,
        projectionPoint,
        point.x - projectionPoint.x,
        point.y - projectionPoint.y,
        segment.radius,
      )

      point.x = projectionPoint.x + translation.x
      point.y = projectionPoint.y + translation.y
      clampToBounds(point, srj.bounds)

      return {
        point,
        t,
        moved:
          Math.abs(translation.x) > POSITION_EPSILON ||
          Math.abs(translation.y) > POSITION_EPSILON,
        awayFromObstacleMotion:
          translation.x * repulsion.direction.x +
          translation.y * repulsion.direction.y,
      }
    })
    .sort((a, b) => a.t - b.t)

  if (!orderedDetourPoints.some(({ moved }) => moved)) {
    return false
  }
  if (
    !orderedDetourPoints.some(
      ({ awayFromObstacleMotion }) =>
        awayFromObstacleMotion > COORDINATE_EPSILON,
    )
  ) {
    return false
  }

  const normalizedDetourPoints = orderedDetourPoints.map(({ point }) => point)
  if (
    normalizedDetourPoints.every(
      (point) =>
        pointToSegmentDistance(point, segment.start, segment.end) <=
        COORDINATE_EPSILON,
    )
  ) {
    return false
  }

  if (normalizedDetourPoints.some((point) => !pointIsInsideBoard(srj, point))) {
    return false
  }

  const startPoint = route.route[segment.startIndex]
  const endPoint = route.route[segment.endIndex]
  const firstDetourPoint = normalizedDetourPoints[0]
  const secondDetourPoint = normalizedDetourPoints[1]
  if (!startPoint || !endPoint || !firstDetourPoint || !secondDetourPoint) {
    return false
  }

  const currentMinClearance = getSegmentBoardClearance(
    srj,
    startPoint,
    endPoint,
  )
  const detourMinClearance = Math.min(
    getPointBoardClearance(srj, firstDetourPoint),
    getPointBoardClearance(srj, secondDetourPoint),
    getSegmentBoardClearance(srj, startPoint, firstDetourPoint),
    getSegmentBoardClearance(srj, firstDetourPoint, secondDetourPoint),
    getSegmentBoardClearance(srj, secondDetourPoint, endPoint),
  )
  if (detourMinClearance < segment.radius - COORDINATE_EPSILON) {
    return false
  }

  const edgeProximityThreshold = getBoardEdgeProximityThreshold(
    srj,
    segment.radius,
  )
  if (
    moveReducesClearanceIntoBoardEdgeZone(
      currentMinClearance,
      detourMinClearance,
      edgeProximityThreshold,
    )
  ) {
    return false
  }

  route.route.splice(segment.endIndex, 0, ...normalizedDetourPoints)
  return true
}

const getNearestSegment = (
  segments: Segment[],
  point: Point,
  routeIndex?: number,
) => {
  let best:
    | {
        segment: Segment
        distance: number
      }
    | undefined

  for (const segment of segments) {
    if (routeIndex !== undefined && segment.routeIndex !== routeIndex) continue
    const projection = pointToSegmentProjection(point, segment)
    const distance = Math.hypot(projection.x - point.x, projection.y - point.y)
    if (!best || distance < best.distance) {
      best = { segment, distance }
    }
  }

  return best?.segment
}

const getNearestVia = (vias: ViaNode[], point: Point, routeIndex?: number) => {
  let best:
    | {
        via: ViaNode
        distance: number
      }
    | undefined

  for (const via of vias) {
    if (routeIndex !== undefined && via.routeIndex !== routeIndex) continue
    const distance = Math.hypot(via.x - point.x, via.y - point.y)
    if (!best || distance < best.distance) {
      best = { via, distance }
    }
  }

  return best?.via
}

const getNearestViaPair = (vias: ViaNode[], point: Point) => {
  const nearest = vias
    .map((via) => ({
      via,
      distance: Math.hypot(via.x - point.x, via.y - point.y),
    }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 2)
    .map(({ via }) => via)

  return nearest.length === 2 ? (nearest as [ViaNode, ViaNode]) : undefined
}

const moveViaAwayFromPoint = (
  routes: MutableRoute[],
  via: ViaNode,
  point: Point,
  srj: SimpleRouteJson,
) => {
  const separationX = via.x - point.x
  const separationY = via.y - point.y
  const distance = Math.hypot(separationX, separationY)
  const directionX = distance > POSITION_EPSILON ? separationX / distance : 1
  const directionY = distance > POSITION_EPSILON ? separationY / distance : 0

  return moveVia(
    routes,
    via,
    directionX * MAX_ERROR_MOVE,
    directionY * MAX_ERROR_MOVE,
    srj,
  )
}

type SegmentContact = {
  leftT: number
  rightT: number
  leftPoint: Point
  rightPoint: Point
}

const getClosestSegmentContact = (
  left: Segment,
  right: Segment,
): SegmentContact => {
  const leftStartProjection = pointToSegmentProjection(left.start, right)
  const leftEndProjection = pointToSegmentProjection(left.end, right)
  const rightStartProjection = pointToSegmentProjection(right.start, left)
  const rightEndProjection = pointToSegmentProjection(right.end, left)

  const candidates: SegmentContact[] = [
    {
      leftT: 0,
      rightT: leftStartProjection.t,
      leftPoint: left.start,
      rightPoint: leftStartProjection,
    },
    {
      leftT: 1,
      rightT: leftEndProjection.t,
      leftPoint: left.end,
      rightPoint: leftEndProjection,
    },
    {
      leftT: rightStartProjection.t,
      rightT: 0,
      leftPoint: rightStartProjection,
      rightPoint: right.start,
    },
    {
      leftT: rightEndProjection.t,
      rightT: 1,
      leftPoint: rightEndProjection,
      rightPoint: right.end,
    },
  ]
  let closest = candidates[0]!
  let closestDistance = Math.hypot(
    closest.leftPoint.x - closest.rightPoint.x,
    closest.leftPoint.y - closest.rightPoint.y,
  )
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index]!
    const distance = Math.hypot(
      candidate.leftPoint.x - candidate.rightPoint.x,
      candidate.leftPoint.y - candidate.rightPoint.y,
    )
    if (distance < closestDistance) {
      closest = candidate
      closestDistance = distance
    }
  }
  return closest
}

const moveSegmentByDistribution = (
  routes: MutableRoute[],
  segment: Segment,
  dx: number,
  dy: number,
  srj: SimpleRouteJson,
  t: number,
) => {
  const clampedT = clampValue(t, 0, 1)
  const startWeight = 1 - clampedT
  const endWeight = clampedT
  const movedStart = moveRoutePoint(
    routes,
    segment.routeIndex,
    segment.startIndex,
    dx * startWeight,
    dy * startWeight,
    srj,
    segment.radius,
  )
  const movedEnd = moveRoutePoint(
    routes,
    segment.routeIndex,
    segment.endIndex,
    dx * endWeight,
    dy * endWeight,
    srj,
    segment.radius,
  )

  return movedStart || movedEnd
}

const pushViaViaPair = (
  routes: MutableRoute[],
  left: ViaNode,
  right: ViaNode,
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
  maxMove = BROAD_MAX_MOVE,
  allowSameNet = false,
  netMatchers?: BroadNetMatchers,
) => {
  if (
    !allowSameNet &&
    (netMatchers
      ? netMatchers.routesShareNet(left, right)
      : sharesNet(left.rootConnectionName, right.rootConnectionName, connMap))
  ) {
    return false
  }

  const requiredDistance =
    left.radius +
    right.radius +
    PREFERRED_VIA_TO_VIA_CLEARANCE +
    CLEARANCE_SLACK
  const separationX = left.x - right.x
  const separationY = left.y - right.y
  const distance = Math.hypot(separationX, separationY)
  const penetration = requiredDistance - distance
  if (penetration <= 0) return false

  const fallbackAngle = (left.routeIndex * 97 + right.routeIndex * 13) * 1.618
  const directionX =
    distance > POSITION_EPSILON
      ? separationX / distance
      : Math.cos(fallbackAngle)
  const directionY =
    distance > POSITION_EPSILON
      ? separationY / distance
      : Math.sin(fallbackAngle)
  const movableCount = Number(left.movable) + Number(right.movable)
  if (movableCount === 0) return false

  const move = Math.min(maxMove, penetration / movableCount)
  const movedLeft = moveVia(
    routes,
    left,
    directionX * move,
    directionY * move,
    srj,
  )
  const movedRight = moveVia(
    routes,
    right,
    -directionX * move,
    -directionY * move,
    srj,
  )
  return movedLeft || movedRight
}

const tryCanonicalizeVia = (
  routes: MutableRoute[],
  viaToKeep: ViaNode,
  viaToMove: ViaNode,
  srj: SimpleRouteJson,
) => {
  if (!viaToMove.canCanonicalize) return false
  const dx = viaToKeep.x - viaToMove.x
  const dy = viaToKeep.y - viaToMove.y
  if (
    !viaToMove.movable &&
    Math.hypot(dx, dy) > viaToMove.radius + COORDINATE_EPSILON
  ) {
    return false
  }

  const route = routes[viaToMove.routeIndex]
  if (!route) return false
  const previousPosition = { x: viaToMove.x, y: viaToMove.y }
  const previousRoutePoints = viaToMove.pointIndexes.map((pointIndex) => {
    const point = route.route[pointIndex]
    return point ? { pointIndex, x: point.x, y: point.y } : undefined
  })
  const moved = translateVia(routes, viaToMove, dx, dy, srj)
  if (moved && areSameXY(viaToMove, viaToKeep)) return true

  viaToMove.x = previousPosition.x
  viaToMove.y = previousPosition.y
  for (const previousPoint of previousRoutePoints) {
    if (!previousPoint) continue
    const point = route.route[previousPoint.pointIndex]
    if (!point) continue
    point.x = previousPoint.x
    point.y = previousPoint.y
  }
  return false
}

const canonicalizeSameNetViaPair = (
  routes: MutableRoute[],
  left: ViaNode,
  right: ViaNode,
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
) => {
  if (!sharesNet(left.rootConnectionName, right.rootConnectionName, connMap)) {
    return false
  }

  const [viaToKeep, viaToMove] = !left.canCanonicalize
    ? [left, right]
    : !right.canCanonicalize
      ? [right, left]
      : left.routeIndex <= right.routeIndex
        ? [left, right]
        : [right, left]
  return tryCanonicalizeVia(routes, viaToKeep, viaToMove, srj)
}

const pushViaSegmentPair = (
  routes: MutableRoute[],
  via: ViaNode,
  segment: Segment,
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
  maxMove = BROAD_MAX_MOVE,
  moveDivisor = 2,
  translateSharedViaSite = false,
  netMatchers?: BroadNetMatchers,
) => {
  if (
    netMatchers
      ? netMatchers.routesShareNet(via, segment)
      : sharesNet(via.rootConnectionName, segment.rootConnectionName, connMap)
  )
    return false

  const projection = pointToSegmentProjection(via, segment)
  const separationX = via.x - projection.x
  const separationY = via.y - projection.y
  const distance = Math.hypot(separationX, separationY)
  const requiredDistance =
    via.radius +
    segment.radius +
    (srj.minTraceToPadEdgeClearance ??
      RELAXED_DRC_OPTIONS.traceClearance ??
      0.1) +
    CLEARANCE_SLACK
  const penetration = requiredDistance - distance
  if (penetration <= 0) return false

  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const segmentLength = Math.hypot(segmentX, segmentY)
  const fallbackSign = via.routeIndex % 2 === 0 ? 1 : -1
  const directionX =
    distance > POSITION_EPSILON
      ? separationX / distance
      : segmentLength > POSITION_EPSILON
        ? (-segmentY / segmentLength) * fallbackSign
        : 1
  const directionY =
    distance > POSITION_EPSILON
      ? separationY / distance
      : segmentLength > POSITION_EPSILON
        ? (segmentX / segmentLength) * fallbackSign
        : 0
  const move = Math.min(maxMove, penetration / moveDivisor)
  const movedVia = translateSharedViaSite
    ? translateSameRootViaSite(
        routes,
        via,
        directionX * move,
        directionY * move,
        srj,
      )
    : moveVia(routes, via, directionX * move, directionY * move, srj)
  const movedSegment = moveSegmentByDistribution(
    routes,
    segment,
    -directionX * move,
    -directionY * move,
    srj,
    projection.t,
  )
  return movedVia || movedSegment
}

const pushSegmentSegmentPair = (
  routes: MutableRoute[],
  left: Segment,
  right: Segment,
  srj: SimpleRouteJson,
  connMap?: ConnectivityMap,
  netMatchers?: BroadNetMatchers,
) => {
  if (
    left.z !== right.z ||
    (netMatchers
      ? netMatchers.routesShareNet(left, right)
      : sharesNet(left.rootConnectionName, right.rootConnectionName, connMap))
  ) {
    return false
  }

  const requiredDistance =
    left.radius +
    right.radius +
    (RELAXED_DRC_OPTIONS.traceClearance ?? 0.1) +
    CLEARANCE_SLACK
  // Grid cells are deliberately coarse. Read live endpoints, since earlier
  // pairs in this pass may have moved them, and keep boundary cases on the
  // existing exact path rather than changing its rounding or tie order.
  const rejectionDistance = requiredDistance + POSITION_EPSILON
  if (
    Math.min(left.start.x, left.end.x) - Math.max(right.start.x, right.end.x) >
      rejectionDistance ||
    Math.min(right.start.x, right.end.x) - Math.max(left.start.x, left.end.x) >
      rejectionDistance ||
    Math.min(left.start.y, left.end.y) - Math.max(right.start.y, right.end.y) >
      rejectionDistance ||
    Math.min(right.start.y, right.end.y) - Math.max(left.start.y, left.end.y) >
      rejectionDistance
  )
    return false

  const candidate = getClosestSegmentContact(left, right)
  const separationX = candidate.leftPoint.x - candidate.rightPoint.x
  const separationY = candidate.leftPoint.y - candidate.rightPoint.y
  const distance = Math.hypot(separationX, separationY)
  const penetration = requiredDistance - distance
  if (penetration <= 0) return false

  const leftVectorX = left.end.x - left.start.x
  const leftVectorY = left.end.y - left.start.y
  const fallbackLength = Math.hypot(leftVectorX, leftVectorY)
  const fallbackSign = (left.routeIndex + right.routeIndex) % 2 === 0 ? 1 : -1
  const directionX =
    distance > POSITION_EPSILON
      ? separationX / distance
      : fallbackLength > POSITION_EPSILON
        ? (-leftVectorY / fallbackLength) * fallbackSign
        : 1
  const directionY =
    distance > POSITION_EPSILON
      ? separationY / distance
      : fallbackLength > POSITION_EPSILON
        ? (leftVectorX / fallbackLength) * fallbackSign
        : 0
  const move = Math.min(BROAD_MAX_MOVE, penetration / 2)
  const movedLeft = moveSegmentByDistribution(
    routes,
    left,
    directionX * move,
    directionY * move,
    srj,
    candidate.leftT,
  )
  const movedRight = moveSegmentByDistribution(
    routes,
    right,
    -directionX * move,
    -directionY * move,
    srj,
    candidate.rightT,
  )
  return movedLeft || movedRight
}

const obstacleAppliesToSegment = (
  obstacle: SimpleRouteJson["obstacles"][number],
  segment: Segment,
  layerCount: number,
) => getObstacleZLayers(obstacle, layerCount).includes(segment.z)

const getNearestTraceObstacleSegmentPair = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  routeIndex: number,
  center: Point,
  connMap?: ConnectivityMap,
) => {
  const route = routes[routeIndex]
  if (!route) return undefined

  const routeSegments = collectSegmentsForRoute(route, routeIndex)
  if (routeSegments.length === 0) return undefined

  const rootConnectionName = getRootConnectionName(route)
  const nearestSegment = getNearestSegment(routeSegments, center)
  if (!nearestSegment) return undefined
  const obstacleForNearestSegment = getNearestObstacleNearPoint(
    srj,
    center,
    0.6,
    (candidate) =>
      !obstacleSharesNet(rootConnectionName, candidate, connMap) &&
      obstacleAppliesToSegment(candidate, nearestSegment, srj.layerCount),
  )
  if (obstacleForNearestSegment) {
    return { obstacle: obstacleForNearestSegment, segment: nearestSegment }
  }

  const obstacle = getNearestObstacleNearPoint(
    srj,
    center,
    0.6,
    (candidate) =>
      !obstacleSharesNet(rootConnectionName, candidate, connMap) &&
      routeSegments.some((segment) =>
        obstacleAppliesToSegment(candidate, segment, srj.layerCount),
      ),
  )
  if (!obstacle) return undefined

  const segment = getNearestSegment(
    routeSegments.filter((candidate) =>
      obstacleAppliesToSegment(obstacle, candidate, srj.layerCount),
    ),
    center,
  )
  if (!segment) return undefined

  return { obstacle, segment }
}

const getSegmentRectRepulsion = (
  segment: Segment,
  obstacle: SimpleRouteJson["obstacles"][number],
  requiredDistance: number,
) => {
  const halfWidth = obstacle.width / 2
  const halfHeight = obstacle.height / 2
  const rejectionDistance = requiredDistance + POSITION_EPSILON
  if (
    Math.min(segment.start.x, segment.end.x) - (obstacle.center.x + halfWidth) >
      rejectionDistance ||
    obstacle.center.x - halfWidth - Math.max(segment.start.x, segment.end.x) >
      rejectionDistance ||
    Math.min(segment.start.y, segment.end.y) -
      (obstacle.center.y + halfHeight) >
      rejectionDistance ||
    obstacle.center.y - halfHeight - Math.max(segment.start.y, segment.end.y) >
      rejectionDistance
  )
    return undefined
  const obstacleCorners = [
    {
      x: obstacle.center.x - halfWidth,
      y: obstacle.center.y - halfHeight,
    },
    {
      x: obstacle.center.x + halfWidth,
      y: obstacle.center.y - halfHeight,
    },
    {
      x: obstacle.center.x + halfWidth,
      y: obstacle.center.y + halfHeight,
    },
    {
      x: obstacle.center.x - halfWidth,
      y: obstacle.center.y + halfHeight,
    },
  ]
  const projectedCandidates = [obstacle.center, ...obstacleCorners].map(
    (point) => pointToSegmentProjection(point, segment),
  )
  const candidates = [
    { point: segment.start, t: 0 },
    { point: segment.end, t: 1 },
    {
      point: {
        x: (segment.start.x + segment.end.x) / 2,
        y: (segment.start.y + segment.end.y) / 2,
      },
      t: 0.5,
    },
    ...projectedCandidates.map((projection) => ({
      point: { x: projection.x, y: projection.y },
      t: projection.t,
    })),
  ]

  let best:
    | {
        direction: Point
        penetration: number
        normality: number
        t: number
      }
    | undefined

  const segmentLength = Math.hypot(
    segment.end.x - segment.start.x,
    segment.end.y - segment.start.y,
  )
  for (const candidate of candidates) {
    const repulsion = getRectRepulsion(
      candidate.point,
      obstacle,
      requiredDistance,
    )
    if (!repulsion) continue
    const normality =
      segmentLength > POSITION_EPSILON
        ? Math.abs(
            ((segment.end.x - segment.start.x) * repulsion.direction.y -
              (segment.end.y - segment.start.y) * repulsion.direction.x) /
              segmentLength,
          )
        : 0
    if (
      !best ||
      repulsion.penetration > best.penetration + POSITION_EPSILON ||
      (Math.abs(repulsion.penetration - best.penetration) <= POSITION_EPSILON &&
        normality > best.normality)
    ) {
      best = {
        ...repulsion,
        normality,
        t: candidate.t,
      }
    }
  }

  return best
}

const pushMovablesAwayFromObstacles = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  vias: ViaNode[],
  segments: Segment[],
  viaSpatialIndex: SpatialIndex,
  segmentSpatialIndex: SpatialIndex,
  spatialCellSize: number,
  connMap?: ConnectivityMap,
  netMatchers?: BroadNetMatchers,
) => {
  let changed = false
  const traceObstacleClearance = getTraceToPadEdgeClearance(srj)
  const maximumTraceRadius = segments.reduce(
    (maximum, segment) => Math.max(maximum, segment.radius),
    0,
  )
  // Preserve the existing addition order for minimum-width traces. Even tiny
  // rounding differences can change subsequent repair candidate selection.
  const traceObstacleSearchDistance =
    maximumTraceRadius + traceObstacleClearance + CLEARANCE_SLACK
  const viaObstacleClearance = getViaEdgeToPadEdgeClearance(srj)
  const requiredViaObstacleDistance =
    vias.reduce((maximum, via) => Math.max(maximum, via.radius), 0) +
    viaObstacleClearance +
    CLEARANCE_SLACK

  for (const obstacle of srj.obstacles) {
    if (obstacle.isCopperPour) continue
    const obstacleBounds = getObstacleBounds(obstacle)
    const sharesObstacleNet = netMatchers?.forObstacle(obstacle)

    const nearbyViaIndexes = getSpatialCandidateIndexes(
      viaSpatialIndex,
      expandBounds2d(obstacleBounds, requiredViaObstacleDistance),
      spatialCellSize,
    )
    for (const viaIndex of nearbyViaIndexes) {
      const via = vias[viaIndex]
      if (!via) continue
      if (
        sharesObstacleNet
          ? sharesObstacleNet(via)
          : obstacleSharesNet(via.rootConnectionName, obstacle, connMap)
      )
        continue
      const repulsion = getRectRepulsion(
        via,
        obstacle,
        via.radius + viaObstacleClearance + CLEARANCE_SLACK,
      )
      if (!repulsion) continue
      const move = Math.min(BROAD_MAX_MOVE, repulsion.penetration)
      changed =
        moveVia(
          routes,
          via,
          repulsion.direction.x * move,
          repulsion.direction.y * move,
          srj,
        ) || changed
    }

    const nearbySegmentIndexes = getSpatialCandidateIndexes(
      segmentSpatialIndex,
      expandBounds2d(obstacleBounds, traceObstacleSearchDistance),
      spatialCellSize,
    )
    for (const segmentIndex of nearbySegmentIndexes) {
      const segment = segments[segmentIndex]
      if (!segment) continue
      if (
        (sharesObstacleNet
          ? sharesObstacleNet(segment)
          : obstacleSharesNet(segment.rootConnectionName, obstacle, connMap)) ||
        !obstacleAppliesToSegment(obstacle, segment, srj.layerCount)
      ) {
        continue
      }
      const repulsion = getSegmentRectRepulsion(
        segment,
        obstacle,
        segment.radius + traceObstacleClearance + CLEARANCE_SLACK,
      )
      if (!repulsion) continue
      const move = Math.min(BROAD_MAX_MOVE, repulsion.penetration)
      changed =
        moveSegmentByDistribution(
          routes,
          segment,
          repulsion.direction.x * move,
          repulsion.direction.y * move,
          srj,
          repulsion.t,
        ) || changed
    }
  }

  return changed
}

const applyBroadRepulsionPass = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  connMap?: ConnectivityMap,
  allowSameNetViaPairs = false,
  netMatchers?: BroadNetMatchers,
): boolean => {
  let changed = false
  const vias = collectViaNodes(routes, srj)
  const segments = collectSegments(routes)
  const spatialInteractionDistance = getBroadSpatialInteractionDistance(
    srj,
    vias,
    segments,
  )
  const spatialCellSize = Math.max(
    BROAD_SPATIAL_CELL_SIZE_MIN,
    spatialInteractionDistance * 2,
  )
  const viaSpatialIndex = createSpatialIndex(
    vias,
    getViaBounds,
    spatialCellSize,
  )
  const segmentSpatialIndex = createSpatialIndex(
    segments,
    getSegmentBounds,
    spatialCellSize,
  )

  for (let leftIndex = 0; leftIndex < vias.length; leftIndex += 1) {
    const left = vias[leftIndex]
    if (!left) continue
    const nearbyViaIndexes = getSpatialCandidateIndexes(
      viaSpatialIndex,
      expandBounds2d(getViaBounds(left), spatialInteractionDistance),
      spatialCellSize,
    )
    for (const rightIndex of nearbyViaIndexes) {
      if (rightIndex <= leftIndex) continue
      const right = vias[rightIndex]
      if (!right) continue
      changed =
        pushViaViaPair(
          routes,
          left,
          right,
          srj,
          connMap,
          BROAD_MAX_MOVE,
          allowSameNetViaPairs,
          netMatchers,
        ) || changed
    }
  }

  for (let viaIndex = 0; viaIndex < vias.length; viaIndex += 1) {
    const via = vias[viaIndex]
    if (!via) continue
    const nearbySegmentIndexes = getSpatialCandidateIndexes(
      segmentSpatialIndex,
      expandBounds2d(getViaBounds(via), spatialInteractionDistance),
      spatialCellSize,
    )
    for (const segmentIndex of nearbySegmentIndexes) {
      const segment = segments[segmentIndex]
      if (!segment) continue
      changed =
        pushViaSegmentPair(
          routes,
          via,
          segment,
          srj,
          connMap,
          BROAD_MAX_MOVE,
          2,
          false,
          netMatchers,
        ) || changed
    }
  }

  for (let leftIndex = 0; leftIndex < segments.length; leftIndex += 1) {
    const left = segments[leftIndex]
    if (!left) continue
    const nearbySegmentIndexes = getSpatialCandidateIndexes(
      segmentSpatialIndex,
      expandBounds2d(getSegmentBounds(left), spatialInteractionDistance),
      spatialCellSize,
    )
    for (const rightIndex of nearbySegmentIndexes) {
      if (rightIndex <= leftIndex) continue
      const right = segments[rightIndex]
      if (!right) continue
      changed =
        pushSegmentSegmentPair(
          routes,
          left,
          right,
          srj,
          connMap,
          netMatchers,
        ) || changed
    }
  }

  return (
    pushMovablesAwayFromObstacles(
      srj,
      routes,
      vias,
      segments,
      viaSpatialIndex,
      segmentSpatialIndex,
      spatialCellSize,
      connMap,
      netMatchers,
    ) || changed
  )
}

const applyBroadViaSegmentCleanupPass = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  connMap?: ConnectivityMap,
  netMatchers?: BroadNetMatchers,
): boolean => {
  let changed = false
  const vias = collectViaNodes(routes, srj)
  const segments = collectSegments(routes)
  const spatialInteractionDistance = getBroadSpatialInteractionDistance(
    srj,
    vias,
    segments,
  )
  const spatialCellSize = Math.max(
    BROAD_SPATIAL_CELL_SIZE_MIN,
    spatialInteractionDistance * 2,
  )
  const segmentSpatialIndex = createSpatialIndex(
    segments,
    getSegmentBounds,
    spatialCellSize,
  )

  for (const via of vias) {
    const nearbySegmentIndexes = getSpatialCandidateIndexes(
      segmentSpatialIndex,
      expandBounds2d(getViaBounds(via), spatialInteractionDistance),
      spatialCellSize,
    )
    for (const segmentIndex of nearbySegmentIndexes) {
      const segment = segments[segmentIndex]
      if (!segment) continue
      changed =
        pushViaSegmentPair(
          routes,
          via,
          segment,
          srj,
          connMap,
          BROAD_MAX_MOVE,
          1.75,
          false,
          netMatchers,
        ) || changed
    }
  }

  return changed
}

/** Extend native speculative attempts without replaying their common passes.
 * Each returned candidate owns its geometry. A new incumbent starts over. */
export const createBroadRepulsionCandidateRunner = ({
  srj,
  effort,
  connMap,
}: {
  srj: SimpleRouteJson
  effort: number
  connMap?: ConnectivityMap
}): ((
  routes: HighDensityRoute[],
  passMultiplier: number,
) => HighDensityRoute[]) => {
  let incumbent: HighDensityRoute[] | undefined
  let mutableRoutes: MutableRoute[] = []
  let netMatchers: BroadNetMatchers
  let completedPasses = 0
  let settled = false
  let changed = false

  return (routes, passMultiplier) => {
    const maxPasses = Math.max(
      2,
      Math.round(BROAD_FORCE_PASSES * Math.max(1, effort) * passMultiplier),
    )
    if (routes !== incumbent || maxPasses < completedPasses) {
      incumbent = routes
      mutableRoutes = cloneRoutes(routes)
      netMatchers = createBroadNetMatchers(
        mutableRoutes.length,
        srj.obstacles.length,
        connMap,
      )
      completedPasses = 0
      settled = false
      changed = false
    } else if (changed && !settled && completedPasses < maxPasses) {
      // materializeRoutes shares point arrays; detach before extending a
      // rejected proposal so its snapshot and any observers remain unchanged.
      mutableRoutes = cloneRoutes(mutableRoutes)
    }

    while (completedPasses < maxPasses && !settled) {
      completedPasses += 1
      if (
        !applyBroadRepulsionPass(srj, mutableRoutes, connMap, true, netMatchers)
      ) {
        settled = true
        break
      }
      changed = true
    }
    return changed ? materializeRoutes(mutableRoutes) : routes
  }
}

export const applyBroadRepulsionForces = (
  srj: SimpleRouteJson,
  routes: HighDensityRoute[],
  effort: number,
  passMultiplier = 1,
  connMap?: ConnectivityMap,
  allowSameNetViaPairs = false,
  runFinalViaSegmentCleanup = true,
) => {
  // This certificate enables only board translation preparation here. It does
  // not activate force-pair rejection or change this branch's force geometry.
  const closedBoardEligible = hasClosedBroadForceContext(
    srj,
    routes,
    effort,
    passMultiplier,
    connMap,
    allowSameNetViaPairs,
    runFinalViaSegmentCleanup,
  )
  const mutableRoutes = cloneRoutes(routes)
  const netMatchers = createBroadNetMatchers(
    mutableRoutes.length,
    srj.obstacles.length,
    connMap,
  )
  const maxPasses = Math.max(
    2,
    Math.round(BROAD_FORCE_PASSES * Math.max(1, effort) * passMultiplier),
  )
  const closedBoardContext = closedBoardEligible
    ? prepareClosedBoardTranslationContext(srj)
    : undefined
  if (closedBoardContext) {
    for (const route of mutableRoutes)
      closedBoardContextByRoute.set(route, closedBoardContext)
  }
  try {
    let changed = false

    for (let pass = 0; pass < maxPasses; pass += 1) {
      const passChanged = applyBroadRepulsionPass(
        srj,
        mutableRoutes,
        connMap,
        allowSameNetViaPairs,
        netMatchers,
      )
      if (!passChanged) break
      changed = true
    }

    if (changed && runFinalViaSegmentCleanup) {
      applyBroadViaSegmentCleanupPass(srj, mutableRoutes, connMap, netMatchers)
    }

    return changed ? materializeRoutes(mutableRoutes) : routes
  } finally {
    if (closedBoardContext) {
      for (const route of mutableRoutes) deleteClosedBoardContext(route)
    }
  }
}

const deriveVias = (route: MutableRoute): MutableRoute["vias"] => {
  const vias: MutableRoute["vias"] = []
  for (let index = 0; index < route.route.length - 1; index += 1) {
    const current = route.route[index]
    const next = route.route[index + 1]
    if (!current || !next) continue
    if (current.toNextSegmentType === "through_obstacle") continue
    if (current.z === next.z || !areSameXY(current, next)) continue

    const via = {
      x: current.x,
      y: current.y,
    }
    const previousVia = vias.at(-1)
    if (previousVia && areSameXY(previousVia, via)) continue
    vias.push(via)
  }
  return vias
}

const materializeRoute = (route: MutableRoute): HighDensityRoute => ({
  ...route,
  vias: deriveVias(route),
})

export const materializeRoutes = (routes: MutableRoute[]): HighDensityRoute[] =>
  routes.map(materializeRoute)

export const materializeRoutesForIndexes = (
  routes: MutableRoute[],
  routeIndexes: readonly number[],
): HighDensityRoute[] => {
  const changedIndexes = new Set(routeIndexes)
  return routes.map((route, routeIndex) =>
    changedIndexes.has(routeIndex) ? materializeRoute(route) : route,
  )
}

const parseTraceRouteIndex = (error: Record<string, unknown>) => {
  const traceId = error.pcb_trace_id
  if (typeof traceId !== "string") return undefined
  const match = traceId.match(/^trace_(\d+)/)
  return match ? Number.parseInt(match[1]!, 10) : undefined
}

const getErrorCenter = (error: Record<string, unknown>): Point | undefined => {
  const center = error.center ?? error.pcb_center
  if (!center || typeof center !== "object") return undefined
  const maybeCenter = center as Record<string, unknown>
  return typeof maybeCenter.x === "number" && typeof maybeCenter.y === "number"
    ? { x: maybeCenter.x, y: maybeCenter.y }
    : undefined
}

export const getCenteredErrors = (errors: Array<Record<string, unknown>>) =>
  errors.filter((error) => Boolean(getErrorCenter(error)))

export const getTargetedClearanceSweepErrors = (
  errors: Array<Record<string, unknown>>,
  effort: number,
) => {
  const maxErrors = Math.max(2, Math.round(12 * Math.max(1, effort)))
  return errors
    .filter((error) => getDrcErrorType(error) === "pcb_trace_error")
    .slice(0, maxErrors)
}

export const isViaDrcError = (error: Record<string, unknown>): boolean =>
  getDrcErrorType(error) === "pcb_via_clearance_error" ||
  Array.isArray(error.pcb_via_ids)

export const getViaDrcIssueCount = (
  snapshot: DrcSnapshot,
  includeViaPadErrors = true,
) =>
  snapshot.errors.filter(
    (error) =>
      isViaDrcError(error) && (includeViaPadErrors || !isViaPadDrcError(error)),
  ).length

export const isForbiddenPadDrillError = (
  error: Record<string, unknown>,
): boolean => {
  return (
    getDrcErrorType(error) === "pcb_placement_error" &&
    Array.isArray(error.pcb_via_ids) &&
    error.pcb_via_ids.length === 1 &&
    Array.isArray(error.pcb_pad_ids)
  )
}

export const isViaPadDrcError = (error: Record<string, unknown>) =>
  getDrcErrorType(error) === "pcb_pad_pad_clearance_error" &&
  Array.isArray(error.pcb_via_ids) &&
  error.pcb_via_ids.length === 1

const getDrcErrorIdentity = (error: Record<string, unknown>) => {
  const identifiers = Object.entries(error)
    .filter(
      ([key, value]) =>
        key !== "source_trace_id" &&
        (key.endsWith("_id") || key.endsWith("_ids")) &&
        value !== undefined &&
        value !== "",
    )
    .sort(([keyA], [keyB]) => keyA.localeCompare(keyB))
  const normalizedMessage =
    typeof error.message === "string"
      ? error.message.replace(/-?\d+\.\d+/g, "#")
      : ""
  return JSON.stringify([
    getDrcErrorType(error),
    identifiers,
    normalizedMessage,
  ])
}

export const hasNewDrcErrorIdentities = (
  candidateErrors: Array<Record<string, unknown>>,
  inputErrors: Array<Record<string, unknown>>,
) => {
  const inputIdentities = new Set(inputErrors.map(getDrcErrorIdentity))
  return candidateErrors.some(
    (error) => !inputIdentities.has(getDrcErrorIdentity(error)),
  )
}

export const getNonViaPadDrcIssueCount = (snapshot: DrcSnapshot) =>
  Math.max(
    snapshot.errors.filter((error) => !isViaPadDrcError(error)).length,
    snapshot.count - snapshot.errors.filter(isViaPadDrcError).length,
  )

export const getRepairDrcIssueCount = (snapshot: DrcSnapshot) => {
  const legacyIssueCount = getNonViaPadDrcIssueCount(snapshot)
  return legacyIssueCount > 0 ? legacyIssueCount : snapshot.count
}

export const getRepairDrcIssueScore = (snapshot: DrcSnapshot) => {
  if (getNonViaPadDrcIssueCount(snapshot) === 0) return snapshot.issueScore
  const legacyErrors = snapshot.errors.filter(
    (error) => !isViaPadDrcError(error),
  )
  if (snapshot.errors.some(isViaPadDrcError)) {
    return getDrcIssueScore(legacyErrors)
  }
  return snapshot.legacyIssueScore ?? getDrcIssueScore(legacyErrors)
}

const getTraceObstaclePairIdentity = (
  error: Record<string, unknown>,
  snapshot: DrcSnapshot,
): string | undefined => {
  const traceId = error.pcb_trace_id
  if (typeof traceId !== "string" || traceId.length === 0) return undefined
  const explicitObstacleId = [
    error.pcb_pad_id,
    error.pcb_smtpad_id,
    error.pcb_plated_hole_id,
    error.pcb_hole_id,
    error.pcb_keepout_id,
    error.pcb_obstacle_id,
  ].find((id): id is string => typeof id === "string" && id.length > 0)
  const message = error.worst_contact_message ?? error.message
  const quotedObstacle =
    typeof message === "string"
      ? message.match(
          /\b(?:pcb_smtpad|pcb_plated_hole|pcb_hole|pcb_keepout)\s+"([^"]+)"/,
        )?.[1]
      : undefined
  // Reference DRC may render IDs as readable names, e.g. pcb_smtpad[#pad_1].
  const obstacleId =
    explicitObstacleId ??
    quotedObstacle?.match(/\[#([^\]]+)\]/)?.[1] ??
    quotedObstacle
  if (!obstacleId) return undefined
  // Compare logical connections, not positional fragment IDs or net aliases.
  // Splitting/reordering one connection preserves its electrical short to a
  // pad; another connection on the same net still has a distinct identity.
  const connectionName = snapshot.traceConnectionNameById?.get(traceId)
  return JSON.stringify([
    connectionName === undefined ? "trace" : "connection",
    connectionName ?? traceId,
    obstacleId,
  ])
}

const getTraceObstacleOverlapErrors = (
  snapshot: DrcSnapshot,
): Array<Record<string, unknown>> => {
  const overlaps: Array<Record<string, unknown>> = []
  // Custom evaluators may omit contacts from the force-targeting list or
  // enrich only that list. Check both without changing repair targeting.
  const errors = snapshot.rawErrors
    ? snapshot.rawErrors.concat(snapshot.errors)
    : snapshot.errors
  for (const error of errors) {
    // Structured trace/obstacle IDs identify contacts even when an external
    // evaluator's message contains no trace or obstacle words.
    const pairIdentity = getTraceObstaclePairIdentity(error, snapshot)
    if (!pairIdentity && !isTraceObstacleDrcError(error)) continue
    // A pair can have a safe first contact and an overlapping later segment.
    // Standard snapshots restore the first contact for force targeting, so
    // acceptance must explicitly inspect the worst contact instead.
    const clearance = error.worst_actual_clearance ?? error.actual_clearance
    const message = error.worst_contact_message ?? error.message
    const overlapsCopper =
      typeof clearance === "number" && Number.isFinite(clearance)
        ? clearance < -COORDINATE_EPSILON
        : typeof message === "string" &&
          message.includes("(accidental contact)")
    if (!overlapsCopper) continue
    overlaps.push(error)
  }
  return overlaps
}

const getTraceObstacleOverlapIds = (
  snapshot: DrcSnapshot,
): Set<string | symbol> =>
  new Set(
    getTraceObstacleOverlapErrors(snapshot).map(
      (error) =>
        getTraceObstaclePairIdentity(error, snapshot) ??
        Symbol("unidentified trace-obstacle contact"),
    ),
  )

export const getNewTraceObstacleOverlapConnectionNames = (
  candidateSnapshot: DrcSnapshot,
  inputSnapshot: DrcSnapshot,
): Set<HighDensityRoute["connectionName"]> | undefined => {
  const inputOverlaps = getTraceObstacleOverlapIds(inputSnapshot)
  const connectionNames = new Set<HighDensityRoute["connectionName"]>()
  for (const error of getTraceObstacleOverlapErrors(candidateSnapshot)) {
    const pairIdentity = getTraceObstaclePairIdentity(error, candidateSnapshot)
    // Unknown contacts still require the complete checkpoint. Do not guess
    // a route from an opaque error ID or a positional trace-name suffix.
    if (!pairIdentity) return undefined
    if (inputOverlaps.has(pairIdentity)) continue
    const traceId = error.pcb_trace_id
    const connectionName =
      typeof traceId === "string"
        ? candidateSnapshot.traceConnectionNameById?.get(traceId)
        : undefined
    if (connectionName === undefined) return undefined
    connectionNames.add(connectionName)
  }
  return connectionNames
}

export const hasNewTraceObstacleOverlaps = (
  candidateSnapshot: DrcSnapshot,
  bestSnapshot: DrcSnapshot,
): boolean => {
  const candidateOverlaps = getTraceObstacleOverlapIds(candidateSnapshot)
  if (candidateOverlaps.size === 0) return false
  const bestOverlaps = getTraceObstacleOverlapIds(bestSnapshot)
  return [...candidateOverlaps].some((id) => !bestOverlaps.has(id))
}

/** Cheap native-engine rejection; accepted proposals still receive full DRC. */
export const hasNewRouteObstacleOverlaps = ({
  srj,
  routes,
  referenceRoutes,
  referenceSnapshot,
  inputSnapshot,
  engine,
}: {
  srj: SimpleRouteJson
  routes: HighDensityRoute[]
  referenceRoutes: HighDensityRoute[]
  referenceSnapshot: DrcSnapshot
  inputSnapshot: DrcSnapshot
  engine: AutoroutingDrcEngine
}): boolean => {
  const relevantNames =
    getNewTraceObstacleOverlapConnectionNames(
      referenceSnapshot,
      inputSnapshot,
    ) ?? new Set<string>()
  // Local proposals retain unchanged route objects. A missed name only skips
  // this rejection shortcut: every remaining proposal still receives full DRC.
  for (let index = 0; index < routes.length; index++) {
    if (routes[index] !== referenceRoutes[index])
      relevantNames.add(routes[index]!.connectionName)
  }
  const { traces, traceRouteIndexById, traceConnectionNameById } =
    createSimplifiedTraces(srj, routes)
  const traceIds = new Set<string>()
  for (const [id, name] of traceConnectionNameById) {
    if (relevantNames.has(name)) traceIds.add(id)
  }
  // Keep the full trace order for via ownership/deduplication; the engine builds
  // and checks obstacle-query geometry only for the selected trace owners.
  const errors = engine.getObstacleContactErrors(traces, traceIds)
  return hasNewTraceObstacleOverlaps(
    {
      errors,
      count: errors.length,
      issueScore: getDrcIssueScore(errors),
      traceRouteIndexById,
      traceConnectionNameById,
    },
    inputSnapshot,
  )
}

export const isDrcSnapshotCountBetter = (
  candidateSnapshot: DrcSnapshot,
  bestSnapshot: DrcSnapshot,
) => {
  const candidateDrillCount = candidateSnapshot.errors.filter(
    isForbiddenPadDrillError,
  ).length
  const bestDrillCount = bestSnapshot.errors.filter(
    isForbiddenPadDrillError,
  ).length
  if (candidateDrillCount > bestDrillCount) return false
  const candidateLegacyCount = getNonViaPadDrcIssueCount(candidateSnapshot)
  const bestLegacyCount = getNonViaPadDrcIssueCount(bestSnapshot)
  if (candidateLegacyCount !== bestLegacyCount) {
    return candidateLegacyCount < bestLegacyCount
  }
  if (candidateLegacyCount > 0) return false
  return candidateSnapshot.count < bestSnapshot.count
}

/**
 * Repair forbidden pad drills first, then established copper DRC types before
 * via-to-pad clearance. Detection remains complete throughout the search.
 */
export const getLegacyFirstRepairErrors = (
  errors: Array<Record<string, unknown>>,
) => {
  const drillErrors = errors.filter(isForbiddenPadDrillError)
  if (drillErrors.length > 0) return drillErrors
  const legacyErrors = errors.filter((error) => !isViaPadDrcError(error))
  return legacyErrors.length > 0 ? legacyErrors : errors
}

export const getSafeTraceLayerDrcIssueCount = (snapshot: DrcSnapshot) =>
  snapshot.errors.filter((error) => {
    const errorType = getDrcErrorType(error)
    return (
      errorType === "pcb_trace_error" ||
      errorType === "pcb_pad_trace_clearance_error"
    )
  }).length

export const getTraceRouteIndexForError = (
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
) => {
  const traceId = error.pcb_trace_id
  return typeof traceId === "string"
    ? (traceRouteIndexById.get(traceId) ?? parseTraceRouteIndex(error))
    : parseTraceRouteIndex(error)
}

const isRouteEndpointEligibleForViaInPad = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  endpoint: MutableRoute["route"][number],
  connMap?: ConnectivityMap,
  viaHoleDiameter?: number,
) => {
  const pcbPortId = endpoint.pcb_port_id
  if (!pcbPortId) return false
  // The same-net via land can extend past the terminal pad; the drilled hole
  // must remain inside the pad copper for a valid via-in-pad transition.
  const viaHoleRadius = (viaHoleDiameter ?? route.viaDiameter) / 2

  return srj.obstacles.some((obstacle) => {
    const obstacleZLayers = getObstacleZLayers(obstacle, srj.layerCount)
    if (
      obstacleZLayers.length !== 1 ||
      obstacleZLayers[0] !== endpoint.z ||
      !obstacle.connectedTo.includes(pcbPortId) ||
      endpoint.x - viaHoleRadius <
        obstacle.center.x - obstacle.width / 2 - POSITION_EPSILON ||
      endpoint.x + viaHoleRadius >
        obstacle.center.x + obstacle.width / 2 + POSITION_EPSILON ||
      endpoint.y - viaHoleRadius <
        obstacle.center.y - obstacle.height / 2 - POSITION_EPSILON ||
      endpoint.y + viaHoleRadius >
        obstacle.center.y + obstacle.height / 2 + POSITION_EPSILON
    ) {
      return false
    }
    return (
      obstacleSharesNet(getRootConnectionName(route), obstacle, connMap) ||
      obstacleSharesNet(route.connectionName, obstacle, connMap)
    )
  })
}

const getRouteEndpointPad = (
  srj: SimpleRouteJson,
  route: MutableRoute,
  endpoint: MutableRoute["route"][number],
  connMap?: ConnectivityMap,
) => {
  const pcbPortId = endpoint.pcb_port_id
  if (!pcbPortId) return undefined

  return srj.obstacles.find((obstacle) => {
    const obstacleZLayers = getObstacleZLayers(obstacle, srj.layerCount)
    if (
      obstacleZLayers.length !== 1 ||
      obstacleZLayers[0] !== endpoint.z ||
      !obstacle.connectedTo.includes(pcbPortId) ||
      !pointIsInsideRectObstacle(endpoint, obstacle)
    ) {
      return false
    }

    return (
      obstacleSharesNet(getRootConnectionName(route), obstacle, connMap) ||
      obstacleSharesNet(route.connectionName, obstacle, connMap)
    )
  })
}

const TERMINAL_ESCAPE_EIGHTH_TURNS = [0, 1, -1, 2, -2, 3, -3, 4] as const

const TERMINAL_ESCAPE_ROTATION_PAIRS = TERMINAL_ESCAPE_EIGHTH_TURNS.flatMap(
  (startRotation) =>
    TERMINAL_ESCAPE_EIGHTH_TURNS.map(
      (endRotation) => [startRotation, endRotation] as const,
    ),
).sort(
  ([startA, endA], [startB, endB]) =>
    Math.abs(startA) + Math.abs(endA) - Math.abs(startB) - Math.abs(endB),
)

export const SAFE_TRACE_LAYER_DIRECTION_VARIANT_COUNT =
  TERMINAL_ESCAPE_ROTATION_PAIRS.length

const getTerminalTangent = (
  points: MutableRoute["route"],
  endpointSide: "start" | "end",
) => {
  const endpoint = endpointSide === "start" ? points[0] : points.at(-1)
  if (!endpoint) return undefined

  const indexes =
    endpointSide === "start"
      ? Array.from({ length: points.length - 1 }, (_, index) => index + 1)
      : Array.from(
          { length: points.length - 1 },
          (_, index) => points.length - index - 2,
        )
  for (const index of indexes) {
    const point = points[index]
    if (!point) continue
    const dx = point.x - endpoint.x
    const dy = point.y - endpoint.y
    const length = Math.hypot(dx, dy)
    if (length <= POSITION_EPSILON) continue
    return { x: dx / length, y: dy / length }
  }
  return undefined
}

const rotateDirection = (direction: Point, eighthTurns: number) => {
  const angle = (eighthTurns * Math.PI) / 4
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  return {
    x: direction.x * cos - direction.y * sin,
    y: direction.x * sin + direction.y * cos,
  }
}

const getExternalViaPoint = ({
  endpoint,
  pad,
  direction,
  requiredDistance,
}: {
  endpoint: Point
  pad: SimpleRouteJson["obstacles"][number]
  direction: Point
  requiredDistance: number
}): Point | undefined => {
  let insideDistance = 0
  let outsideDistance = Math.hypot(pad.width, pad.height) + requiredDistance * 2
  const pointAtDistance = (distance: number) => ({
    x: endpoint.x + direction.x * distance,
    y: endpoint.y + direction.y * distance,
  })
  if (
    getPointToObstacleDistance(pointAtDistance(outsideDistance), pad) <
    requiredDistance
  ) {
    return undefined
  }

  while (outsideDistance - insideDistance > POSITION_EPSILON) {
    const candidateDistance = (insideDistance + outsideDistance) / 2
    if (
      getPointToObstacleDistance(pointAtDistance(candidateDistance), pad) >=
      requiredDistance
    ) {
      outsideDistance = candidateDistance
    } else {
      insideDistance = candidateDistance
    }
  }
  return pointAtDistance(outsideDistance)
}

const isViaInsideBounds = (
  point: Point,
  viaRadius: number,
  bounds: SimpleRouteJson["bounds"],
) =>
  point.x - viaRadius >= bounds.minX - POSITION_EPSILON &&
  point.x + viaRadius <= bounds.maxX + POSITION_EPSILON &&
  point.y - viaRadius >= bounds.minY - POSITION_EPSILON &&
  point.y + viaRadius <= bounds.maxY + POSITION_EPSILON

const appendDistinctRoutePoint = (
  points: MutableRoute["route"],
  point: MutableRoute["route"][number],
) => {
  const previous = points.at(-1)
  // A nearby wire vertex cannot replace the exact anchor of a via.
  if (
    previous &&
    previous.x === point.x &&
    previous.y === point.y &&
    previous.z === point.z &&
    previous.pcb_port_id === point.pcb_port_id
  ) {
    return
  }
  points.push(point)
}

export type SafeTraceLayerMoveSpanExpansion = number | "full"

/**
 * Moves a span containing the reported conflict onto another layer. Layer
 * transitions inside the route stay at their existing coordinates;
 * transitions at connected terminals are moved fully outside their pads. The
 * caller scores every candidate against full-board DRC.
 */
export const applySafeTraceLayerMoveForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  targetZ: number,
  spanExpansion: SafeTraceLayerMoveSpanExpansion,
  connMap?: ConnectivityMap,
  directionVariant = 0,
  adjustViaClearance = false,
) => {
  const errorType = getDrcErrorType(error)
  if (
    errorType !== "pcb_pad_trace_clearance_error" &&
    errorType !== "pcb_trace_error"
  ) {
    return false
  }
  if (targetZ < 0 || targetZ >= srj.layerCount) {
    return false
  }

  const route = routes[routeIndex]
  if (!route || route.route.length < 2) return false

  const originalPoints = route.route.map((point) => ({ ...point }))
  const first = originalPoints[0]
  const last = originalPoints.at(-1)
  if (!first || !last) return false

  const center = getErrorCenter(error)
  if (!center) return false
  const isObstacleError = isTraceObstacleDrcError(error)
  const traceObstaclePair = isObstacleError
    ? getNearestTraceObstacleSegmentPair(
        srj,
        routes,
        routeIndex,
        center,
        connMap,
      )
    : undefined
  const segment = isObstacleError
    ? traceObstaclePair?.segment
    : getNearestSegment(collectSegmentsForRoute(route, routeIndex), center)
  if (!segment || segment.z === targetZ) return false

  let spanStartIndex = segment.startIndex
  let spanEndIndex = segment.endIndex
  const maxExpansions =
    spanExpansion === "full" ? originalPoints.length : spanExpansion
  for (let expansion = 0; expansion < maxExpansions; expansion += 1) {
    let expanded = false
    const precedingPoint = originalPoints[spanStartIndex - 1]
    if (precedingPoint?.z === segment.z) {
      spanStartIndex -= 1
      expanded = true
    }
    const followingPoint = originalPoints[spanEndIndex + 1]
    if (followingPoint?.z === segment.z) {
      spanEndIndex += 1
      expanded = true
    }
    if (!expanded) break
  }

  const movesStartTerminal = spanStartIndex === 0 && first.pcb_port_id
  const movesEndTerminal =
    spanEndIndex === originalPoints.length - 1 && last.pcb_port_id

  const viaRadius = route.viaDiameter / 2
  const rotationPair =
    TERMINAL_ESCAPE_ROTATION_PAIRS[
      directionVariant % SAFE_TRACE_LAYER_DIRECTION_VARIANT_COUNT
    ]!

  let relocatedVia = false
  const getTerminalEscape = (endpointSide: "start" | "end") => {
    const endpoint = endpointSide === "start" ? first : last
    const pad = getRouteEndpointPad(srj, route, endpoint, connMap)
    const tangent = getTerminalTangent(originalPoints, endpointSide)
    if (!pad || !tangent) return undefined
    const rotation =
      endpointSide === "start" ? rotationPair[0] : rotationPair[1]
    const requiredDistance =
      viaRadius + getViaEdgeToPadEdgeClearance(srj) + POSITION_EPSILON
    const escape = getExternalViaPoint({
      endpoint,
      pad,
      direction: rotateDirection(tangent, rotation),
      requiredDistance,
    })
    if (
      !escape ||
      !isViaInsideBounds(escape, viaRadius, srj.bounds) ||
      getPointToObstacleDistance(escape, pad) + POSITION_EPSILON <
        requiredDistance
    ) {
      return undefined
    }
    if (!adjustViaClearance) return escape
    const clearEscape = findPadClearanceViaPosition({
      srj,
      route,
      preferred: escape,
      viaRadius,
      zLayers: [segment.z, targetZ],
      connMap,
    })
    relocatedVia ||= clearEscape !== undefined && clearEscape !== escape
    return clearEscape
  }

  const startEscape = movesStartTerminal
    ? getTerminalEscape("start")
    : undefined
  const endEscape = movesEndTerminal ? getTerminalEscape("end") : undefined
  if (
    (movesStartTerminal && !startEscape) ||
    (movesEndTerminal && !endEscape) ||
    (adjustViaClearance && !relocatedVia)
  ) {
    return false
  }

  const movedRoute: MutableRoute["route"] = []
  for (let index = 0; index < spanStartIndex; index += 1) {
    appendDistinctRoutePoint(movedRoute, originalPoints[index]!)
  }

  const spanStart = originalPoints[spanStartIndex]!
  const precedingSpanPoint = originalPoints[spanStartIndex - 1]
  const startsAtExistingTransition =
    precedingSpanPoint?.x === spanStart.x &&
    precedingSpanPoint.y === spanStart.y
  const spanEnd = originalPoints[spanEndIndex]!
  const followingSpanPoint = originalPoints[spanEndIndex + 1]
  const endsAtExistingTransition =
    followingSpanPoint?.x === spanEnd.x && followingSpanPoint.y === spanEnd.y

  if (movesStartTerminal) {
    appendDistinctRoutePoint(movedRoute, first)
    appendDistinctRoutePoint(movedRoute, {
      ...first,
      ...startEscape!,
      pcb_port_id: undefined,
    })
    appendDistinctRoutePoint(movedRoute, {
      ...first,
      ...startEscape!,
      z: targetZ,
      pcb_port_id: undefined,
    })
  } else {
    if (!startsAtExistingTransition) {
      appendDistinctRoutePoint(movedRoute, {
        ...spanStart,
        pcb_port_id: undefined,
      })
    }
    appendDistinctRoutePoint(movedRoute, {
      ...spanStart,
      z: targetZ,
      pcb_port_id: undefined,
    })
  }

  const firstMovedIndex = spanStartIndex + 1
  const lastMovedIndex = movesEndTerminal ? spanEndIndex - 1 : spanEndIndex
  for (let index = firstMovedIndex; index <= lastMovedIndex; index += 1) {
    appendDistinctRoutePoint(movedRoute, {
      ...originalPoints[index]!,
      z: targetZ,
      pcb_port_id: undefined,
    })
  }

  if (movesEndTerminal) {
    appendDistinctRoutePoint(movedRoute, {
      ...last,
      ...endEscape!,
      z: targetZ,
      pcb_port_id: undefined,
    })
    appendDistinctRoutePoint(movedRoute, {
      ...last,
      ...endEscape!,
      pcb_port_id: undefined,
    })
    appendDistinctRoutePoint(movedRoute, last)
  } else if (!endsAtExistingTransition) {
    appendDistinctRoutePoint(movedRoute, {
      ...spanEnd,
      pcb_port_id: undefined,
    })
  }

  for (
    let index = spanEndIndex + 1;
    index < originalPoints.length;
    index += 1
  ) {
    appendDistinctRoutePoint(movedRoute, originalPoints[index]!)
  }

  for (let index = 1; index < movedRoute.length - 1; index += 1) {
    movedRoute[index]!.pcb_port_id = undefined
  }

  const boardEdgeClearance = srj.minBoardEdgeClearance ?? 0.2
  const originalSegments = collectSegmentsForRoute(route, routeIndex)
  const originalVias = collectViaNodes([route], srj)
  for (let index = 1; index < movedRoute.length; index += 1) {
    const start = movedRoute[index - 1]!
    const end = movedRoute[index]!
    // Changing layers preserves board-edge clearance along existing XY copper.
    if (
      start.z === end.z &&
      !originalSegments.some(
        (segment) =>
          pointIsOnSegment(start, segment.start, segment.end) &&
          pointIsOnSegment(end, segment.start, segment.end),
      ) &&
      getSegmentBoardClearance(srj, start, end) <
        route.traceThickness / 2 + boardEdgeClearance
    ) {
      return false
    }
    if (
      start.z !== end.z &&
      start.toNextSegmentType !== "through_obstacle" &&
      !originalVias.some(
        (via) => areSameXY(via, end) && via.radius >= viaRadius,
      ) &&
      getPointBoardClearance(srj, end) < viaRadius + boardEdgeClearance
    ) {
      return false
    }
  }

  route.route = movedRoute
  return true
}

/**
 * Moves a single-layer terminal-to-terminal route onto another layer and
 * places the required transitions at its connected pad centers. The caller
 * must score the candidate with the full DRC evaluator before accepting it.
 */
export const applyViaInPadLayerMoveForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  targetZ: number,
  connMap?: ConnectivityMap,
  viaHoleDiameter?: number,
) => {
  const errorType = getDrcErrorType(error)
  if (
    errorType !== "pcb_pad_trace_clearance_error" &&
    errorType !== "pcb_trace_error"
  ) {
    return false
  }
  if (targetZ < 0 || targetZ >= srj.layerCount) return false

  const routeIndex = getTraceRouteIndexForError(error, traceRouteIndexById)
  if (routeIndex === undefined) return false
  const route = routes[routeIndex]
  if (!route || route.route.length < 2) return false

  const first = route.route[0]
  const last = route.route.at(-1)
  if (!first || !last || first.z !== last.z || targetZ === first.z) return false
  if (route.route.some((point) => point.z !== first.z)) return false
  if (!first.pcb_port_id || !last.pcb_port_id) return false

  if (
    !isRouteEndpointEligibleForViaInPad(
      srj,
      route,
      first,
      connMap,
      viaHoleDiameter,
    ) ||
    !isRouteEndpointEligibleForViaInPad(
      srj,
      route,
      last,
      connMap,
      viaHoleDiameter,
    )
  ) {
    return false
  }

  const originalPoints = route.route.map((point) => ({ ...point }))
  route.route = [
    originalPoints[0]!,
    { ...originalPoints[0]!, z: targetZ, pcb_port_id: undefined },
    ...originalPoints.slice(1, -1).map((point) => ({
      ...point,
      z: targetZ,
    })),
    { ...originalPoints.at(-1)!, z: targetZ, pcb_port_id: undefined },
    originalPoints.at(-1)!,
  ]
  return true
}

/** Moves an existing terminal-side via to the connected pad center. */
export const applyTerminalViaRelocationForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  endpointSide: "start" | "end",
  connMap?: ConnectivityMap,
  viaHoleDiameter?: number,
) => {
  if (getDrcErrorType(error) !== "pcb_pad_trace_clearance_error") return false
  const routeIndex = getTraceRouteIndexForError(error, traceRouteIndexById)
  if (routeIndex === undefined) return false
  const route = routes[routeIndex]
  if (!route || route.route.length < 4) return false

  const originalPoints = route.route.map((point) => ({ ...point }))
  if (endpointSide === "start") {
    const endpoint = originalPoints[0]!
    if (
      !isRouteEndpointEligibleForViaInPad(
        srj,
        route,
        endpoint,
        connMap,
        viaHoleDiameter,
      )
    ) {
      return false
    }

    let firstChangedZIndex = -1
    for (let index = 1; index < originalPoints.length; index += 1) {
      if (originalPoints[index]!.z !== endpoint.z) {
        firstChangedZIndex = index
        break
      }
    }
    if (firstChangedZIndex <= 0) return false
    const transitionStart = firstChangedZIndex - 1
    if (
      !areSameXY(
        originalPoints[transitionStart]!,
        originalPoints[firstChangedZIndex]!,
      )
    ) {
      return false
    }
    let transitionEnd = firstChangedZIndex
    while (
      transitionEnd + 1 < originalPoints.length &&
      areSameXY(
        originalPoints[firstChangedZIndex]!,
        originalPoints[transitionEnd + 1]!,
      )
    ) {
      transitionEnd += 1
    }
    const targetZ = originalPoints[transitionEnd]!.z
    const layerStack = originalPoints
      .slice(transitionStart, transitionEnd + 1)
      .map((point) => point.z)

    route.route = [
      endpoint,
      ...layerStack.slice(1).map((z) => ({
        ...endpoint,
        z,
        pcb_port_id: undefined,
      })),
      ...originalPoints.slice(1, transitionStart + 1).map((point) => ({
        ...point,
        z: targetZ,
      })),
      ...originalPoints.slice(transitionEnd + 1),
    ]
    return true
  }

  const endpoint = originalPoints.at(-1)!
  if (
    !isRouteEndpointEligibleForViaInPad(
      srj,
      route,
      endpoint,
      connMap,
      viaHoleDiameter,
    )
  ) {
    return false
  }
  let firstChangedZIndex = -1
  for (let index = originalPoints.length - 2; index >= 0; index -= 1) {
    if (originalPoints[index]!.z !== endpoint.z) {
      firstChangedZIndex = index
      break
    }
  }
  if (
    firstChangedZIndex < 0 ||
    firstChangedZIndex >= originalPoints.length - 1
  ) {
    return false
  }
  const transitionEnd = firstChangedZIndex + 1
  if (
    !areSameXY(
      originalPoints[firstChangedZIndex]!,
      originalPoints[transitionEnd]!,
    )
  ) {
    return false
  }
  let transitionStart = firstChangedZIndex
  while (
    transitionStart - 1 >= 0 &&
    areSameXY(
      originalPoints[firstChangedZIndex]!,
      originalPoints[transitionStart - 1]!,
    )
  ) {
    transitionStart -= 1
  }
  const targetZ = originalPoints[transitionStart]!.z
  const layerStack = originalPoints
    .slice(transitionStart, transitionEnd + 1)
    .map((point) => point.z)

  route.route = [
    ...originalPoints.slice(0, transitionStart + 1),
    ...originalPoints
      .slice(transitionEnd + 1, -1)
      .map((point) => ({ ...point, z: targetZ })),
    { ...endpoint, z: targetZ, pcb_port_id: undefined },
    ...layerStack.slice(1, -1).map((z) => ({
      ...endpoint,
      z,
      pcb_port_id: undefined,
    })),
    endpoint,
  ]
  return true
}

export const getTraceRoutePairForError = (
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
): [number, number] | undefined => {
  const primaryTraceId = error.pcb_trace_id
  if (typeof primaryTraceId !== "string") return undefined
  if (Array.isArray(error.pcb_via_ids) && error.pcb_via_ids.length > 0) {
    return undefined
  }

  const explicitTraceIds = Array.isArray(error.pcb_trace_ids)
    ? error.pcb_trace_ids.filter(
        (traceId): traceId is string => typeof traceId === "string",
      )
    : []
  const errorId = error.pcb_trace_error_id
  const encodedPairPrefix = `overlap_${primaryTraceId}_`
  const encodedOtherTraceId =
    typeof errorId === "string" && errorId.startsWith(encodedPairPrefix)
      ? errorId.slice(encodedPairPrefix.length)
      : undefined
  const traceIds = [
    primaryTraceId,
    ...explicitTraceIds,
    ...(encodedOtherTraceId ? [encodedOtherTraceId] : []),
  ]
  const routeIndexes = [
    ...new Set(
      traceIds
        .map((traceId) => traceRouteIndexById.get(traceId))
        .filter((routeIndex): routeIndex is number => routeIndex !== undefined),
    ),
  ]

  return routeIndexes.length >= 2
    ? [routeIndexes[0]!, routeIndexes[1]!]
    : undefined
}

export type TracePairSegmentDisplacement = {
  movedRouteIndex: number
}

/**
 * Resolves one trace-pair constraint by moving only one of the two segments.
 * The endpoint motion is contact-weighted, and the requested displacement is
 * derived from the exact centerline clearance deficit at that contact.
 */
export const applyTracePairSegmentDisplacementForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  routeSide: 0 | 1,
): TracePairSegmentDisplacement | undefined => {
  if (getDrcErrorType(error) !== "pcb_trace_error") return undefined
  const routePair = getTraceRoutePairForError(error, traceRouteIndexById)
  if (!routePair) return undefined

  const centerCandidate = error.worst_contact_center ?? error.center
  if (!centerCandidate || typeof centerCandidate !== "object") return undefined
  const centerRecord = centerCandidate as Record<string, unknown>
  if (
    typeof centerRecord.x !== "number" ||
    typeof centerRecord.y !== "number"
  ) {
    return undefined
  }
  const center = { x: centerRecord.x, y: centerRecord.y }
  const segments = collectSegments(routes)
  const leftSegment = getNearestSegment(segments, center, routePair[0])
  const rightSegment = getNearestSegment(segments, center, routePair[1])
  if (!leftSegment || !rightSegment || leftSegment.z !== rightSegment.z) {
    return undefined
  }

  const contact = getClosestSegmentContact(leftSegment, rightSegment)
  const separationX = contact.leftPoint.x - contact.rightPoint.x
  const separationY = contact.leftPoint.y - contact.rightPoint.y
  const distance = Math.hypot(separationX, separationY)
  const minimumClearance = Number(error.minimum_clearance)
  const requiredClearance = Number.isFinite(minimumClearance)
    ? minimumClearance
    : (RELAXED_DRC_OPTIONS.traceClearance ?? 0.1)
  const penetration =
    leftSegment.radius + rightSegment.radius + requiredClearance - distance
  if (penetration <= POSITION_EPSILON) return undefined

  const movedSegment = routeSide === 0 ? leftSegment : rightSegment
  const contactT = routeSide === 0 ? contact.leftT : contact.rightT
  const distributionFactor = (1 - contactT) ** 2 + contactT ** 2
  if (distributionFactor <= POSITION_EPSILON) return undefined
  const displacement = penetration / distributionFactor
  const movedPoint = routeSide === 0 ? contact.leftPoint : contact.rightPoint
  const stationaryPoint =
    routeSide === 0 ? contact.rightPoint : contact.leftPoint
  const directionSign = routeSide === 0 ? 1 : -1
  const segmentX = movedSegment.end.x - movedSegment.start.x
  const segmentY = movedSegment.end.y - movedSegment.start.y
  const segmentLength = Math.hypot(segmentX, segmentY)
  const fallbackSign =
    (movedSegment.routeIndex +
      (routeSide === 0 ? rightSegment.routeIndex : leftSegment.routeIndex)) %
      2 ===
    0
      ? 1
      : -1
  const directionX =
    distance > POSITION_EPSILON
      ? (movedPoint.x - stationaryPoint.x) / distance
      : segmentLength > POSITION_EPSILON
        ? (-segmentY / segmentLength) * fallbackSign * directionSign
        : directionSign
  const directionY =
    distance > POSITION_EPSILON
      ? (movedPoint.y - stationaryPoint.y) / distance
      : segmentLength > POSITION_EPSILON
        ? (segmentX / segmentLength) * fallbackSign * directionSign
        : 0
  const changed = moveSegmentByDistribution(
    routes,
    movedSegment,
    directionX * displacement,
    directionY * displacement,
    srj,
    contactT,
  )
  return changed
    ? {
        movedRouteIndex: movedSegment.routeIndex,
      }
    : undefined
}

/**
 * Propagates a trace displacement into a newly constrained movable via while
 * keeping the already-repaired trace fixed. The caller evaluates the complete
 * board before accepting the composite candidate.
 */
const getObstacleEscapePoints = (params: {
  point: Point
  obstacle: SimpleRouteJson["obstacles"][number]
  requiredDistance: number
}) => {
  const { point, obstacle, requiredDistance } = params
  const left = obstacle.center.x - obstacle.width / 2
  const right = obstacle.center.x + obstacle.width / 2
  const bottom = obstacle.center.y - obstacle.height / 2
  const top = obstacle.center.y + obstacle.height / 2
  const dx = Math.max(left - point.x, point.x - right, 0)
  const dy = Math.max(bottom - point.y, point.y - top, 0)
  const points: Point[] = []

  if (dx < requiredDistance) {
    const requiredYDistance = Math.sqrt(
      requiredDistance * requiredDistance - dx * dx,
    )
    points.push(
      { x: point.x, y: bottom - requiredYDistance - POSITION_EPSILON },
      { x: point.x, y: top + requiredYDistance + POSITION_EPSILON },
    )
  }
  if (dy < requiredDistance) {
    const requiredXDistance = Math.sqrt(
      requiredDistance * requiredDistance - dy * dy,
    )
    points.push(
      { x: left - requiredXDistance - POSITION_EPSILON, y: point.y },
      { x: right + requiredXDistance + POSITION_EPSILON, y: point.y },
    )
  }
  return points
}

const getViaDisplacementTarget = (params: {
  srj: SimpleRouteJson
  via: ViaNode
  segment: Segment
  segments: Segment[]
  initialTarget: Point
  requiredTraceDistance: number
  requiredObstacleDistance: number
  connMap?: ConnectivityMap
}) => {
  const {
    srj,
    via,
    segment,
    segments,
    initialTarget,
    requiredTraceDistance,
    requiredObstacleDistance,
    connMap,
  } = params
  const minZ = Math.min(...via.zLayers)
  const maxZ = Math.max(...via.zLayers)
  const foreignObstacles = srj.obstacles.filter(
    (obstacle) =>
      !obstacle.isCopperPour &&
      !obstacleSharesNet(via.rootConnectionName, obstacle, connMap) &&
      getObstacleZLayers(obstacle, srj.layerCount).some(
        (z) => z >= minZ && z <= maxZ,
      ),
  )
  const blockingObstacles = foreignObstacles.filter((obstacle) =>
    Boolean(
      getRectRepulsion(initialTarget, obstacle, requiredObstacleDistance),
    ),
  )
  const candidateTargets = [
    initialTarget,
    ...findTraceClearanceViaPositions({
      via,
      segments,
      clearance: requiredTraceDistance - via.radius - segment.radius,
      connMap,
    }),
    ...blockingObstacles.flatMap((obstacle) =>
      getObstacleEscapePoints({
        point: initialTarget,
        obstacle,
        requiredDistance: requiredObstacleDistance,
      }),
    ),
  ]

  return candidateTargets
    .filter((candidateTarget) => {
      if (!isViaInsideBounds(candidateTarget, via.radius, srj.bounds)) {
        return false
      }
      const projection = pointToSegmentProjection(candidateTarget, segment)
      if (
        Math.hypot(
          candidateTarget.x - projection.x,
          candidateTarget.y - projection.y,
        ) <
        requiredTraceDistance - POSITION_EPSILON
      ) {
        return false
      }
      if (
        segments.some(
          (neighbor) =>
            neighbor.z >= minZ &&
            neighbor.z <= maxZ &&
            !sharesNet(
              via.rootConnectionName,
              neighbor.rootConnectionName,
              connMap,
            ) &&
            pointToSegmentDistance(
              candidateTarget,
              neighbor.start,
              neighbor.end,
            ) <
              requiredTraceDistance +
                neighbor.radius -
                segment.radius -
                POSITION_EPSILON,
        )
      ) {
        return false
      }
      return foreignObstacles.every(
        (obstacle) =>
          getPointToObstacleDistance(candidateTarget, obstacle) >=
          requiredObstacleDistance - POSITION_EPSILON,
      )
    })
    .sort(
      (leftTarget, rightTarget) =>
        Math.hypot(leftTarget.x - via.x, leftTarget.y - via.y) -
        Math.hypot(rightTarget.x - via.x, rightTarget.y - via.y),
    )[0]
}

export const applyViaOnlyDisplacementForTraceError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  expectedTraceRouteIndex: number,
  connMap?: ConnectivityMap,
) => {
  if (getDrcErrorType(error) !== "pcb_trace_error") return false
  const errorId =
    typeof error.pcb_trace_error_id === "string"
      ? error.pcb_trace_error_id.toLowerCase()
      : ""
  const message =
    typeof error.message === "string" ? error.message.toLowerCase() : ""
  const identifiesVia =
    typeof error.pcb_via_id === "string" ||
    Array.isArray(error.pcb_via_ids) ||
    errorId.includes("_via_") ||
    message.includes("via")
  if (!identifiesVia) return false
  const routeIndex = getTraceRouteIndexForError(error, traceRouteIndexById)
  if (routeIndex !== expectedTraceRouteIndex) return false
  if (getTraceRoutePairForError(error, traceRouteIndexById)) return false

  const centerCandidate = error.worst_contact_center ?? error.center
  if (!centerCandidate || typeof centerCandidate !== "object") return false
  const centerRecord = centerCandidate as Record<string, unknown>
  if (
    typeof centerRecord.x !== "number" ||
    typeof centerRecord.y !== "number"
  ) {
    return false
  }
  const center = { x: centerRecord.x, y: centerRecord.y }
  const segments = collectSegments(routes)
  const segment = getNearestSegment(segments, center, expectedTraceRouteIndex)
  const viaOwnerIds = Array.isArray(error.pcb_trace_ids)
    ? error.pcb_trace_ids.filter(
        (id): id is string =>
          typeof id === "string" && id !== error.pcb_trace_id,
      )
    : []
  const viaOwnerIndexes = viaOwnerIds
    .map((id) => traceRouteIndexById.get(id))
    .filter((index): index is number => index !== undefined)
  const vias = collectViaNodes(routes, srj)
  const via = getNearestVia(
    viaOwnerIds.length > 0
      ? vias.filter((candidate) =>
          viaOwnerIndexes.includes(candidate.routeIndex),
        )
      : vias,
    center,
  )
  if (
    !segment ||
    !via ||
    !via.movable ||
    sharesNet(via.rootConnectionName, segment.rootConnectionName, connMap)
  ) {
    return false
  }
  const projection = pointToSegmentProjection(via, segment)
  const separationX = via.x - projection.x
  const separationY = via.y - projection.y
  const distance = Math.hypot(separationX, separationY)
  const minimumClearance = Number(error.minimum_clearance)
  const requiredClearance = Number.isFinite(minimumClearance)
    ? minimumClearance
    : (RELAXED_DRC_OPTIONS.traceClearance ?? 0.1)
  const penetration = via.radius + segment.radius + requiredClearance - distance
  if (penetration <= POSITION_EPSILON) return false

  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const segmentLength = Math.hypot(segmentX, segmentY)
  const fallbackSign = via.routeIndex % 2 === 0 ? 1 : -1
  const directionX =
    distance > POSITION_EPSILON
      ? separationX / distance
      : segmentLength > POSITION_EPSILON
        ? (-segmentY / segmentLength) * fallbackSign
        : 1
  const directionY =
    distance > POSITION_EPSILON
      ? separationY / distance
      : segmentLength > POSITION_EPSILON
        ? (segmentX / segmentLength) * fallbackSign
        : 0

  const requiredTraceDistance = via.radius + segment.radius + requiredClearance
  const requiredObstacleDistance =
    via.radius + getViaEdgeToPadEdgeClearance(srj)! + CLEARANCE_SLACK
  const initialTarget = {
    x: via.x + directionX * (penetration + CLEARANCE_SLACK),
    y: via.y + directionY * (penetration + CLEARANCE_SLACK),
  }
  const target = getViaDisplacementTarget({
    srj,
    via,
    segment,
    segments,
    initialTarget,
    requiredTraceDistance,
    requiredObstacleDistance,
    connMap,
  })
  if (!target) return false
  return moveVia(routes, via, target.x - via.x, target.y - via.y, srj)
}

const getTraceSegmentForError = (
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
) => {
  if (getDrcErrorType(error) !== "pcb_trace_error") return undefined
  const center = getErrorCenter(error)
  const route = routes[routeIndex]
  if (!center || !route) return undefined
  const segment = getNearestSegment(
    collectSegmentsForRoute(route, routeIndex),
    center,
  )
  if (!segment) return undefined
  return { center, route, segment }
}

const getSameLayerTraceSpanForError = (
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  spanExpansion: number,
) => {
  const selection = getTraceSegmentForError(routes, error, routeIndex)
  if (!selection) return undefined

  const { route, segment } = selection
  const spanStartIndex = Math.max(0, segment.startIndex - spanExpansion)
  const spanEndIndex = Math.min(
    route.route.length - 1,
    segment.endIndex + spanExpansion,
  )
  const spanPoints = route.route.slice(spanStartIndex, spanEndIndex + 1)
  const start = spanPoints[0]
  const end = spanPoints.at(-1)
  if (
    !start ||
    !end ||
    spanPoints.some((point) => point.z !== start.z) ||
    start.z !== end.z
  ) {
    return undefined
  }

  return { route, spanStartIndex, spanEndIndex, start, end }
}

/** Moves only the conflicting segment of one exact trace pair to another layer. */
export const applyTracePairLayerMoveForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  routeSide: 0 | 1,
  targetZ: number,
  spanExpansion = 0,
  connMap?: ConnectivityMap,
  viaHoleDiameter?: number,
) => {
  if (targetZ < 0 || targetZ >= srj.layerCount) return false
  const routePair = getTraceRoutePairForError(error, traceRouteIndexById)
  if (!routePair) return false

  const routeIndex = routePair[routeSide]
  const selection = getTraceSegmentForError(routes, error, routeIndex)
  if (!selection || selection.segment.z === targetZ) return false
  const { route, segment } = selection

  let spanStartIndex = segment.startIndex
  let spanEndIndex = segment.endIndex
  for (let expansion = 0; expansion < spanExpansion; expansion += 1) {
    const precedingPoint = route.route[spanStartIndex - 1]
    if (precedingPoint?.z === segment.z) spanStartIndex -= 1
    const followingPoint = route.route[spanEndIndex + 1]
    if (followingPoint?.z === segment.z) spanEndIndex += 1
  }
  if (
    (spanStartIndex === 0 &&
      route.route[0]?.pcb_port_id &&
      !isRouteEndpointEligibleForViaInPad(
        srj,
        route,
        route.route[0],
        connMap,
        viaHoleDiameter,
      )) ||
    (spanEndIndex === route.route.length - 1 &&
      route.route.at(-1)?.pcb_port_id &&
      !isRouteEndpointEligibleForViaInPad(
        srj,
        route,
        route.route.at(-1)!,
        connMap,
        viaHoleDiameter,
      ))
  ) {
    return false
  }

  const start = route.route[spanStartIndex]
  const end = route.route[spanEndIndex]
  if (!start || !end || start.z !== end.z) return false
  const movedSpan = route.route
    .slice(spanStartIndex, spanEndIndex + 1)
    .map((point) => ({ ...point, z: targetZ, pcb_port_id: undefined }))
  route.route.splice(
    spanStartIndex,
    spanEndIndex - spanStartIndex + 1,
    { ...start },
    ...movedSpan,
    { ...end },
  )
  return true
}

/** Adds a same-layer dogleg around the exact conflict location for one trace. */
export const applyTraceDetourForError = (
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  halfSpan: number,
  offset: number,
  directionSign: -1 | 1,
) => {
  if (halfSpan <= 0 || offset <= 0) return false
  const selection = getTraceSegmentForError(routes, error, routeIndex)
  if (!selection) return false
  const { center, route, segment } = selection

  const segmentX = segment.end.x - segment.start.x
  const segmentY = segment.end.y - segment.start.y
  const segmentLength = Math.hypot(segmentX, segmentY)
  if (segmentLength <= POSITION_EPSILON) return false
  const projection = pointToSegmentProjection(center, segment)
  const beforeT = clampValue(
    projection.t - halfSpan / segmentLength,
    0.02,
    0.98,
  )
  const afterT = clampValue(projection.t + halfSpan / segmentLength, 0.02, 0.98)
  if (beforeT >= afterT) return false

  const pointAt = (t: number): MutableRoute["route"][number] => ({
    x: segment.start.x + segmentX * t,
    y: segment.start.y + segmentY * t,
    z: segment.z,
  })
  const before = pointAt(beforeT)
  const after = pointAt(afterT)
  const normalX = (-segmentY / segmentLength) * directionSign
  const normalY = (segmentX / segmentLength) * directionSign
  const originalStart = route.route[segment.startIndex]!
  const originalEnd = route.route[segment.endIndex]!
  route.route.splice(
    segment.startIndex,
    2,
    { ...originalStart },
    before,
    {
      ...before,
      x: before.x + normalX * offset,
      y: before.y + normalY * offset,
    },
    { ...after, x: after.x + normalX * offset, y: after.y + normalY * offset },
    after,
    { ...originalEnd },
  )
  return true
}

const MAX_TRACE_LAYER_CORRIDOR_ROUTE_LENGTH = 8

/**
 * Reroutes a short same-layer trace through a corridor on another layer.
 * The caller must score the resulting route against full-board DRC.
 */
export const applyTraceLayerCorridorForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  targetZ: number,
  normalDirectionSign: -1 | 1,
  tangentDirectionSign: -1 | 1,
  reverseEndpointOffsets = false,
) => {
  if (!Number.isInteger(targetZ) || targetZ < 0 || targetZ >= srj.layerCount) {
    return false
  }
  const center = getErrorCenter(error)
  const route = routes[routeIndex]
  const start = route?.route[0]
  const end = route?.route.at(-1)
  if (
    !route ||
    !center ||
    !start ||
    !end ||
    start.z !== end.z ||
    start.z === targetZ ||
    route.jumpers?.length ||
    route.route.some(
      (point) =>
        point.z !== start.z || point.toNextSegmentType === "through_obstacle",
    )
  ) {
    return false
  }

  const routeX = end.x - start.x
  const routeY = end.y - start.y
  const routeLength = Math.hypot(routeX, routeY)
  if (
    routeLength <= POSITION_EPSILON ||
    routeLength > MAX_TRACE_LAYER_CORRIDOR_ROUTE_LENGTH
  ) {
    return false
  }
  const tangent = { x: routeX / routeLength, y: routeY / routeLength }
  const normal = {
    x: tangent.y * normalDirectionSign,
    y: -tangent.x * normalDirectionSign,
  }
  const projectOntoTangent = (point: Point) =>
    (point.x - center.x) * tangent.x + (point.y - center.y) * tangent.y
  const pointOnAxes = (
    tangentPosition: number,
    normalPosition: number,
    z: number,
  ) => ({
    x: center.x + tangent.x * tangentPosition + normal.x * normalPosition,
    y: center.y + tangent.y * tangentPosition + normal.y * normalPosition,
    z,
  })

  const corridorPitch =
    (route.viaDiameter ?? srj.minViaDiameter ?? 0.3) +
    (srj.minTraceToPadEdgeClearance ??
      RELAXED_DRC_OPTIONS.traceClearance ??
      0.1)
  const startNormalOffset =
    (reverseEndpointOffsets ? 1.25 : -0.75) * corridorPitch
  const endNormalOffset =
    (reverseEndpointOffsets ? -0.75 : 1.25) * corridorPitch
  const startTangentPosition =
    projectOntoTangent(start) + corridorPitch * 0.5 * tangentDirectionSign
  const endTangentPosition =
    projectOntoTangent(end) + corridorPitch * tangentDirectionSign
  const startVia = pointOnAxes(startTangentPosition, startNormalOffset, start.z)
  const endVia = pointOnAxes(endTangentPosition, endNormalOffset, start.z)
  const corridorStart = pointOnAxes(
    startTangentPosition,
    corridorPitch * 2,
    targetZ,
  )
  const corridorEnd = pointOnAxes(
    endTangentPosition,
    corridorPitch * 2,
    targetZ,
  )
  const candidateRoute = [
    { ...start },
    startVia,
    { ...startVia, z: targetZ },
    corridorStart,
    corridorEnd,
    { ...endVia, z: targetZ },
    endVia,
    { ...end },
  ]

  const boardEdgeClearance = srj.minBoardEdgeClearance ?? 0
  const viaRadius = (route.viaDiameter ?? srj.minViaDiameter ?? 0.3) / 2
  const traceRadius = route.traceThickness / 2
  if (
    [startVia, endVia].some(
      (via) =>
        getPointBoardClearance(srj, via) + COORDINATE_EPSILON <
        viaRadius + boardEdgeClearance,
    )
  ) {
    return false
  }
  for (let index = 0; index < candidateRoute.length - 1; index += 1) {
    const segmentStart = candidateRoute[index]!
    const segmentEnd = candidateRoute[index + 1]!
    if (segmentStart.z !== segmentEnd.z) continue
    if (
      getSegmentBoardClearance(srj, segmentStart, segmentEnd) +
        COORDINATE_EPSILON <
      traceRadius + boardEdgeClearance
    ) {
      return false
    }
  }

  route.route.splice(0, route.route.length, ...candidateRoute)
  return true
}

/** Replaces a same-layer span around a conflict with a displaced dogleg. */
export const applyTraceSpanDetourForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  spanExpansion: number,
  offset: number,
  directionSign: -1 | 1,
) => {
  if (!Number.isInteger(spanExpansion) || spanExpansion < 1 || offset <= 0) {
    return false
  }
  const span = getSameLayerTraceSpanForError(
    routes,
    error,
    routeIndex,
    spanExpansion,
  )
  if (!span) return false
  const { route, spanStartIndex, spanEndIndex, start, end } = span

  const spanX = end.x - start.x
  const spanY = end.y - start.y
  const spanLength = Math.hypot(spanX, spanY)
  if (spanLength <= POSITION_EPSILON) return false
  const normalX = (-spanY / spanLength) * directionSign * offset
  const normalY = (spanX / spanLength) * directionSign * offset
  const shiftedStart = {
    ...start,
    x: start.x + normalX,
    y: start.y + normalY,
    pcb_port_id: undefined,
  }
  const shiftedEnd = {
    ...end,
    x: end.x + normalX,
    y: end.y + normalY,
    pcb_port_id: undefined,
  }
  if (
    !pointIsInsideBounds(shiftedStart, srj.bounds) ||
    !pointIsInsideBounds(shiftedEnd, srj.bounds)
  ) {
    return false
  }
  route.route.splice(
    spanStartIndex,
    spanEndIndex - spanStartIndex + 1,
    { ...start },
    shiftedStart,
    shiftedEnd,
    { ...end },
  )
  return true
}

/** Replaces a same-layer span around a conflict with a waypoint path. */
export const applyTraceWaypointDetourForError = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  error: Record<string, unknown>,
  routeIndex: number,
  spanExpansion: number,
  waypoint: Point,
) => {
  if (!Number.isInteger(spanExpansion) || spanExpansion < 0) return false
  const span = getSameLayerTraceSpanForError(
    routes,
    error,
    routeIndex,
    spanExpansion,
  )
  if (!span) return false
  const { route, spanStartIndex, spanEndIndex, start, end } = span
  if (
    Math.hypot(waypoint.x - start.x, waypoint.y - start.y) <=
      POSITION_EPSILON ||
    Math.hypot(waypoint.x - end.x, waypoint.y - end.y) <= POSITION_EPSILON ||
    !pointIsInsideBounds(waypoint, srj.bounds)
  ) {
    return false
  }

  route.route.splice(
    spanStartIndex,
    spanEndIndex - spanStartIndex + 1,
    { ...start },
    { x: waypoint.x, y: waypoint.y, z: start.z },
    { ...end },
  )
  return true
}

export const applyTracePairDetourForError = (
  routes: MutableRoute[],
  error: Record<string, unknown>,
  traceRouteIndexById: Map<string, number>,
  routeSide: 0 | 1,
  halfSpan: number,
  offset: number,
  directionSign: -1 | 1,
) => {
  const routePair = getTraceRoutePairForError(error, traceRouteIndexById)
  if (!routePair) return false
  return applyTraceDetourForError(
    routes,
    error,
    routePair[routeSide],
    halfSpan,
    offset,
    directionSign,
  )
}

export const isBetterDrcSnapshot = (
  candidateSnapshot: DrcSnapshot,
  candidateViaIssueCount: number,
  bestIssueCount: number,
  bestIssueScore: number,
  bestViaIssueCount: number,
  bestSnapshot?: DrcSnapshot,
) => {
  if (bestSnapshot) {
    const candidateDrillCount = candidateSnapshot.errors.filter(
      isForbiddenPadDrillError,
    ).length
    const bestDrillCount = bestSnapshot.errors.filter(
      isForbiddenPadDrillError,
    ).length
    if (candidateDrillCount > bestDrillCount) return false
    const candidateLegacyCount = getNonViaPadDrcIssueCount(candidateSnapshot)
    const bestLegacyCount = getNonViaPadDrcIssueCount(bestSnapshot)
    if (candidateLegacyCount !== bestLegacyCount) {
      return candidateLegacyCount < bestLegacyCount
    }
  }

  const candidateIssueCount = getRepairDrcIssueCount(candidateSnapshot)
  const candidateIssueScore = getRepairDrcIssueScore(candidateSnapshot)

  return (
    candidateIssueCount < bestIssueCount ||
    (candidateIssueCount === bestIssueCount &&
      candidateIssueScore < bestIssueScore) ||
    (candidateIssueCount === bestIssueCount &&
      candidateIssueScore === bestIssueScore &&
      candidateViaIssueCount < bestViaIssueCount)
  )
}

export const applyDrcErrorForces = (
  srj: SimpleRouteJson,
  routes: MutableRoute[],
  errors: Array<Record<string, unknown>>,
  traceRouteIndexById: Map<string, number>,
  scale: number,
  connMap?: ConnectivityMap,
  enableCanonicalPairRepairs = true,
  enableSameNetViaCanonicalization = false,
  allowSharedViaSiteMove = true,
  enableTraceViaOwnerTargeting = false,
) => {
  let changed = false
  let vias = collectViaNodes(routes, srj)
  let segments = collectSegments(routes)

  for (const error of errors) {
    const center = getErrorCenter(error)
    if (!center) continue
    let repulsionPoint = center

    const viaIds = error.pcb_via_ids
    const isViaPairError = getDrcErrorType(error) === "pcb_via_clearance_error"
    const isViaPadError = isViaPadDrcError(error)
    const hasReportedViaIds = Array.isArray(viaIds) && viaIds.length > 0
    const hasTraceViaMetadata =
      !isViaPairError &&
      !isViaPadError &&
      !Array.isArray(error.pcb_pad_ids) &&
      hasReportedViaIds &&
      (typeof error.pcb_trace_id === "string" ||
        Array.isArray(error.pcb_trace_ids))
    const hasTargetedTraceViaMetadata =
      enableTraceViaOwnerTargeting && hasTraceViaMetadata
    if (hasReportedViaIds && !hasTraceViaMetadata) {
      repulsionPoint = getRepulsionPointForError(srj, error, center)
      const targetRouteIndex = getTraceRouteIndexForError(
        error,
        traceRouteIndexById,
      )
      const nearestViaPair =
        viaIds.length > 1 ? getNearestViaPair(vias, center) : undefined
      if (nearestViaPair) {
        const shouldCanonicalizeSameNetViaPair =
          enableSameNetViaCanonicalization &&
          getDrcErrorType(error) === "pcb_via_clearance_error" &&
          error.pcb_via_pair_net_relation === "same_net"
        const isCanonicalViaPairError =
          enableCanonicalPairRepairs &&
          getDrcErrorType(error) === "pcb_via_clearance_error"
        changed =
          (shouldCanonicalizeSameNetViaPair
            ? canonicalizeSameNetViaPair(
                routes,
                nearestViaPair[0],
                nearestViaPair[1],
                srj,
                connMap,
              )
            : pushViaViaPair(
                routes,
                nearestViaPair[0],
                nearestViaPair[1],
                srj,
                connMap,
                VIA_PAIR_REPAIR_MAX_MOVE * Math.abs(scale),
                isCanonicalViaPairError,
              )) || changed
      } else {
        const nearestVia = getNearestVia(vias, center, targetRouteIndex)
        if (nearestVia) {
          if (
            isForbiddenPadDrillError(error) &&
            typeof error.minimum_clearance === "number" &&
            typeof error.actual_clearance === "number"
          ) {
            const dx = nearestVia.x - repulsionPoint.x
            const dy = nearestVia.y - repulsionPoint.y
            const distance = Math.hypot(dx, dy)
            const move =
              Math.min(
                MAX_ERROR_MOVE,
                error.minimum_clearance -
                  error.actual_clearance +
                  POSITION_EPSILON,
              ) * scale
            const directionX = distance > POSITION_EPSILON ? dx / distance : 1
            const directionY = distance > POSITION_EPSILON ? dy / distance : 0
            changed =
              moveVia(
                routes,
                nearestVia,
                directionX * move,
                directionY * move,
                srj,
              ) || changed
          } else {
            changed =
              moveViaAwayFromPoint(routes, nearestVia, repulsionPoint, srj) ||
              changed
          }
        }
      }
      continue
    }

    const traceId = error.pcb_trace_id
    const routeIndex = getTraceRouteIndexForError(error, traceRouteIndexById)
    if (hasTargetedTraceViaMetadata && routeIndex === undefined) continue
    const explicitTraceIds = Array.isArray(error.pcb_trace_ids)
      ? error.pcb_trace_ids.filter(
          (explicitTraceId): explicitTraceId is string =>
            typeof explicitTraceId === "string",
        )
      : []
    // A promoted trace-via error maps its movable via owner as the primary
    // route while retaining the fixed, unmapped segment owner in the metadata.
    const hasPromotedViaOwner =
      hasTargetedTraceViaMetadata &&
      typeof traceId === "string" &&
      routeIndex !== undefined &&
      explicitTraceIds.includes(traceId) &&
      explicitTraceIds.some(
        (explicitTraceId) =>
          explicitTraceId !== traceId &&
          !traceRouteIndexById.has(explicitTraceId),
      )
    if (hasPromotedViaOwner) {
      const nearestOwnerVia = getNearestVia(vias, center, routeIndex)
      if (nearestOwnerVia) {
        changed =
          moveViaAwayFromPoint(routes, nearestOwnerVia, center, srj) || changed
        continue
      }
    }
    const traceRoutePair =
      enableCanonicalPairRepairs && !hasTraceViaMetadata
        ? getTraceRoutePairForError(error, traceRouteIndexById)
        : undefined
    if (traceRoutePair) {
      const leftSegment = getNearestSegment(segments, center, traceRoutePair[0])
      const rightSegment = getNearestSegment(
        segments,
        center,
        traceRoutePair[1],
      )
      if (
        leftSegment &&
        rightSegment &&
        pushSegmentSegmentPair(routes, leftSegment, rightSegment, srj, connMap)
      ) {
        changed = true
        continue
      }
    }
    const isObstacleError = isTraceObstacleDrcError(error)
    const traceObstaclePair =
      isObstacleError && routeIndex !== undefined
        ? getNearestTraceObstacleSegmentPair(
            srj,
            routes,
            routeIndex,
            center,
            connMap,
          )
        : undefined
    const nearestSegment = isObstacleError
      ? traceObstaclePair?.segment
      : getNearestSegment(segments, center, routeIndex)
    if (nearestSegment) {
      const nearestObstacle = isObstacleError
        ? traceObstaclePair?.obstacle
        : getNearestObstacleNearPoint(srj, center)
      if (isObstacleError && !nearestObstacle) {
        continue
      }
      repulsionPoint = isObstacleError
        ? (nearestObstacle?.center ?? center)
        : getRepulsionPointForError(srj, error, center)
      const nearestVia = hasTargetedTraceViaMetadata
        ? undefined
        : getNearestVia(vias, center)
      const isExactViaTraceError =
        getDrcErrorType(error) === "pcb_via_trace_clearance_error"
      const traceErrorId =
        typeof error.pcb_trace_error_id === "string"
          ? error.pcb_trace_error_id.toLowerCase()
          : ""
      const traceErrorMessage =
        typeof error.message === "string" ? error.message.toLowerCase() : ""
      const identifiesVia =
        isExactViaTraceError ||
        typeof error.pcb_via_id === "string" ||
        Array.isArray(error.pcb_via_ids) ||
        traceErrorId.includes("_via_") ||
        traceErrorMessage.includes("via")
      const involvesPort =
        Array.isArray(error.pcb_port_ids) && error.pcb_port_ids.length > 0
      if (
        nearestVia &&
        !sharesNet(
          nearestVia.rootConnectionName,
          nearestSegment.rootConnectionName,
          connMap,
        ) &&
        (isExactViaTraceError ||
          Math.hypot(nearestVia.x - center.x, nearestVia.y - center.y) < 0.45)
      ) {
        const pushedViaSegment = pushViaSegmentPair(
          routes,
          nearestVia,
          nearestSegment,
          srj,
          connMap,
          TRACE_PAD_REPAIR_MAX_MOVE * Math.abs(scale),
          1,
          allowSharedViaSiteMove,
        )
        if (pushedViaSegment) {
          changed = true
          if (identifiesVia && !involvesPort) continue
        }
      }

      const shouldUseObstacleMove =
        nearestObstacle !== undefined &&
        (isObstacleError ||
          (!obstacleSharesNet(
            nearestSegment.rootConnectionName,
            nearestObstacle,
            connMap,
          ) &&
            obstacleAppliesToSegment(
              nearestObstacle,
              nearestSegment,
              srj.layerCount,
            )))
      const pointCountBeforeMove =
        routes[nearestSegment.routeIndex]!.route.length
      const movedSegment = shouldUseObstacleMove
        ? moveSegmentAwayFromObstacle(
            routes,
            nearestSegment,
            nearestObstacle!,
            srj,
            connMap,
            scale,
          )
        : moveSegmentAwayFromPoint(
            routes,
            nearestSegment,
            repulsionPoint,
            srj,
            scale,
          )
      // Detours insert vertices, shifting cached via and segment point indices.
      // Refresh before this error's remaining via force or the next error.
      if (
        routes[nearestSegment.routeIndex]!.route.length !== pointCountBeforeMove
      ) {
        vias = collectViaNodes(routes, srj)
        segments = collectSegments(routes)
      }
      changed = movedSegment || changed
    }

    const nearestVia = hasTargetedTraceViaMetadata
      ? undefined
      : getNearestVia(vias, center)
    if (
      nearestVia &&
      Math.hypot(nearestVia.x - center.x, nearestVia.y - center.y) < 0.35
    ) {
      changed =
        moveViaAwayFromPoint(routes, nearestVia, repulsionPoint, srj) || changed
    }
  }

  return changed
}
