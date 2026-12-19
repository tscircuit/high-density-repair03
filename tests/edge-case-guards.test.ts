import { describe, expect, test } from "bun:test"
import { ConnectivityMap } from "circuit-json-to-connectivity-map"
import { createBroadNetMatchers } from "../lib/solvers/GlobalDrcForceImproveSolver/broadNetMatchers"
import { findTraceClearanceViaPositions } from "../lib/solvers/GlobalDrcForceImproveSolver/findTraceClearanceViaPositions"
import { haveSameForceCandidateGeometry } from "../lib/solvers/GlobalDrcForceImproveSolver/haveSameForceCandidateGeometry"
import type { HighDensityRoute } from "../lib/types/high-density-types"
import { mapZToLayerName } from "../lib/utils/mapZToLayerName"

describe("findTraceClearanceViaPositions zero-length foreign segment", () => {
  test("emits circular clearance boundary candidates for degenerate zero-length foreign segments", () => {
    const candidates = findTraceClearanceViaPositions({
      via: {
        x: 0,
        y: 0,
        radius: 0.15,
        routeIndex: 0,
        pointIndexes: [0],
        zLayers: [0, 1],
        rootConnectionName: "net_a",
        movable: true,
        canCanonicalize: false,
      },
      segments: [
        {
          start: { x: 0.25, y: 0 },
          end: { x: 0.25, y: 0 },
          z: 0,
          radius: 0.05,
          routeIndex: 1,
          startIndex: 0,
          endIndex: 1,
          rootConnectionName: "net_b",
        },
      ],
      clearance: 0.1,
    })

    expect(candidates.length).toBeGreaterThan(0)
    const best = candidates[0]!
    expect(Math.hypot(best.x - 0.25, best.y)).toBeGreaterThanOrEqual(0.3 - 1e-9)
  })
})

describe("haveSameForceCandidateGeometry jumper comparison", () => {
  test("treats cloned routes with identical jumpers as identical geometry", () => {
    const makeRoute = (): HighDensityRoute => ({
      connectionName: "conn_a",
      rootConnectionName: "net_a",
      traceThickness: 0.1,
      viaDiameter: 0.3,
      route: [
        { x: 0, y: 0, z: 0 },
        { x: 2, y: 0, z: 0 },
      ],
      vias: [],
      jumpers: [
        {
          route_type: "jumper",
          start: { x: 0.5, y: 0 },
          end: { x: 1.5, y: 0 },
          footprint: "0603",
        },
      ],
    })

    const left = [makeRoute()]
    const rightSame = [makeRoute()]
    const rightDifferent = [makeRoute()]
    rightDifferent[0]!.jumpers![0]!.end.x = 1.75

    expect(haveSameForceCandidateGeometry(left, rightSame)).toBe(true)
    expect(haveSameForceCandidateGeometry(left, rightDifferent)).toBe(false)
  })
})

describe("createBroadNetMatchers bounds safety", () => {
  test("does not alias out-of-range routeIndex lookups into other cached cells", () => {
    const connMap = new ConnectivityMap({
      net_a: ["route_a", "route_c"],
      net_b: ["route_b"],
    })
    const matchers = createBroadNetMatchers(2, 0, connMap)

    // Out-of-range right.routeIndex=2 on row 0 computes 0*2+2 = 2,
    // which aliases (left=1, right=0) = 1*2+0 = 2 in a flat 2x2 table.
    expect(
      matchers.routesShareNet(
        { routeIndex: 0, rootConnectionName: "route_a" },
        { routeIndex: 2, rootConnectionName: "route_c" },
      ),
    ).toBe(true)

    // Real (1, 0) pair is route_b vs route_a -> must remain false.
    expect(
      matchers.routesShareNet(
        { routeIndex: 1, rootConnectionName: "route_b" },
        { routeIndex: 0, rootConnectionName: "route_a" },
      ),
    ).toBe(false)
  })
})

describe("mapZToLayerName validation", () => {
  test("rejects out-of-range or non-integer layer indices and invalid layerCount", () => {
    expect(mapZToLayerName(0, 2)).toBe("top")
    expect(mapZToLayerName(1, 2)).toBe("bottom")
    expect(mapZToLayerName(1, 4)).toBe("inner1")
    expect(() => mapZToLayerName(-1, 2)).toThrow(RangeError)
    expect(() => mapZToLayerName(2, 2)).toThrow(RangeError)
    expect(() => mapZToLayerName(0.5, 4)).toThrow(RangeError)
    expect(() => mapZToLayerName(Number.NaN, 2)).toThrow(RangeError)
    expect(() => mapZToLayerName(0, 0)).toThrow(RangeError)
  })
})
