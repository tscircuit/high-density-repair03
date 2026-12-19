import type { ConnectivityMap } from "circuit-json-to-connectivity-map"
import type { SimpleRouteJson } from "../../types"
import { obstacleSharesNet, sharesNet } from "./netUtils"

type RouteOwner = { routeIndex: number; rootConnectionName: string }
type Obstacle = SimpleRouteJson["obstacles"][number]

export type BroadNetMatchers = {
  routesShareNet: (left: RouteOwner, right: RouteOwner) => boolean
  forObstacle: (obstacle: Obstacle) => (route: RouteOwner) => boolean
}

// Bound each byte table to 1 MiB; larger inputs retain the uncached predicate.
const MAX_MATCH_CELLS = 1_048_576

/** One synchronous broad-force call; its passes change coordinates, not nets. */
export const createBroadNetMatchers = (
  routeCount: number,
  obstacleCount: number,
  connMap?: ConnectivityMap,
): BroadNetMatchers => {
  const validRouteCount =
    Number.isInteger(routeCount) && routeCount > 0 ? routeCount : 0
  const validObstacleCount =
    Number.isInteger(obstacleCount) && obstacleCount >= 0 ? obstacleCount : 0
  const routeMatches =
    validRouteCount > 0 && validRouteCount * validRouteCount <= MAX_MATCH_CELLS
      ? new Uint8Array(validRouteCount * validRouteCount)
      : undefined
  const cacheObstacles =
    validRouteCount > 0 &&
    validRouteCount * validObstacleCount <= MAX_MATCH_CELLS
  const obstacleMatchers = new WeakMap<
    Obstacle,
    (route: RouteOwner) => boolean
  >()

  return {
    routesShareNet: (left, right) => {
      const canCache =
        routeMatches !== undefined &&
        Number.isInteger(left.routeIndex) &&
        Number.isInteger(right.routeIndex) &&
        left.routeIndex >= 0 &&
        left.routeIndex < validRouteCount &&
        right.routeIndex >= 0 &&
        right.routeIndex < validRouteCount
      const index = canCache
        ? left.routeIndex * validRouteCount + right.routeIndex
        : -1
      const cached = canCache ? routeMatches[index] : undefined
      if (cached) return cached === 2
      const result = sharesNet(
        left.rootConnectionName,
        right.rootConnectionName,
        connMap,
      )
      if (canCache) routeMatches[index] = result ? 2 : 1
      return result
    },
    forObstacle: (obstacle) => {
      let matcher = obstacleMatchers.get(obstacle)
      if (matcher) return matcher
      const routeMatches = cacheObstacles
        ? new Uint8Array(validRouteCount)
        : undefined
      matcher = (route) => {
        const canCache =
          routeMatches !== undefined &&
          Number.isInteger(route.routeIndex) &&
          route.routeIndex >= 0 &&
          route.routeIndex < validRouteCount
        const cached = canCache ? routeMatches[route.routeIndex] : undefined
        if (cached) return cached === 2
        const result = obstacleSharesNet(
          route.rootConnectionName,
          obstacle,
          connMap,
        )
        if (canCache) routeMatches[route.routeIndex] = result ? 2 : 1
        return result
      }
      obstacleMatchers.set(obstacle, matcher)
      return matcher
    },
  }
}
