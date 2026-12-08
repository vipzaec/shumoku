// Copyright (C) 2026-present Akitoshi Saeki
// SPDX-License-Identifier: AGPL-3.0-only
// For commercial licensing, contact: contact@shumoku.dev

/**
 * Edge-routing pass.
 *
 * Now that edges render as cubic Bezier curves directly from port
 * coordinates in the renderer, the routing pass collapses to a
 * trivial constructor: every edge gets a 2-point "polyline" of
 * `[from.absolutePosition, to.absolutePosition]`. The renderer
 * ignores these points for the drawn path and computes a curve from
 * the port sides instead. The points stay on `ResolvedEdge` only so
 * non-rendering consumers (label midpoint, hit testing, static
 * export, BOM cable-length) keep working without a separate code
 * path.
 *
 * History: this file replaces the previous `libavoid-router.ts` (orthogonal
 * routing via libavoid-js WASM + Sugiyama channel routing + bend
 * post-process). All of that became unused when the bezier renderer
 * shipped as the default; keeping it added ~3500 lines of dead code
 * and a 500KB WASM blob to the bundle. See PR #227 for the bezier
 * switch and the refactor that immediately followed.
 *
 * Lane offset post-process: when N>1 edges share a source or target
 * port the curves all leave / arrive at the same point and stack
 * visually on top of each other. The post-process assigns a lateral
 * offset per edge (perpendicular to the port's outward normal) so
 * the curves fan apart at the shared port. Order along the lane is
 * by the peer endpoint's coordinate along the lateral axis, which
 * keeps the lanes parallel to the source→target progression and
 * minimises additional crossings.
 *
 * Bus routing post-process: when N>=3 edges from the same node fan
 * out to roughly-coplanar children (same downstream layer), the
 * router rebuilds them as a single horizontal backbone with vertical
 * stubs ("T-shaped tree"). Each edge becomes a 4-point orthogonal
 * polyline (source port → trunk attach → backbone leave → target
 * port) sharing the middle segment with its siblings via a common
 * `busId`. The bus replaces the default Bezier on a per-edge basis;
 * mixed graphs (some bus, some Bezier) work without extra wiring.
 */

import type { Bounds, Link, Node, Position, Subgraph } from '../models/types.js'
import { bezierCurvePoints } from './bezier-path.js'
import { resolveNodeSize } from './engine/index.js'
import { getLinkWidth } from './link-utils.js'
import type { ResolvedEdge, ResolvedPort } from './resolved-types.js'

/** Centre-to-centre spacing between adjacent lanes, in SVG units. */
const LANE_STRIDE = 8
/** Hard cap on the half-width of the fan; beyond this we accept some overlap rather than spreading edges off the node footprint. */
const LANE_MAX_HALF_WIDTH = 28

/**
 * Minimum fan-out size for bus routing. Below this the edges stay
 * cubic Bezier (less visual noise for 2-way splits). 3 chosen so that
 * "router → 3 subgraphs" already wins the readability trade-off.
 */
const BUS_MIN_GROUP_SIZE = 3
/**
 * Trunk Y position: distance below the source port at which the
 * backbone runs. Small enough that the trunk stays close to the
 * source node (so the backbone reads as "leaves from this node")
 * but large enough to clear the source label area.
 */
const BUS_TRUNK_DROP = 28
/**
 * Maximum target-y spread before the bus is rejected. If the
 * destinations sit on wildly different layers (e.g. fan-out crosses
 * two unrelated tiers) the trunk would have to slant or fork, both
 * of which we'd rather not do — fall back to Bezier instead.
 */
const BUS_MAX_TARGET_Y_SPREAD = 40

/**
 * Vertical stride between adjacent branches' trunk Y values
 * inside a single bus. Without this stride, every branch
 * polyline shares the exact same horizontal trunk segment and
 * the N strokes overlap visually as one line — the viewer
 * can't tell which source port connects to which target. The
 * stride spreads the trunks into N parallel horizontal lanes,
 * preserving the "fan-out from one node" visual while keeping
 * each individual connection traceable.
 */
const BUS_TRUNK_LANE_STRIDE = 6

/** Horizontal clearance between an obstacle's edge and the innermost corridor lane. */
const OBSTACLE_CORRIDOR_MARGIN = 20
/** Vertical clearance between an obstacle's edge and the innermost L-shape jog row. */
const OBSTACLE_JOG_MARGIN = 14
/**
 * When a bus must deflect around an obstacle, each branch gets its
 * own parallel lane instead of all converging on a single corridor.
 * `CORRIDOR_LANE_STRIDE` is the centre-to-centre x spacing between
 * adjacent vertical corridors; `JOG_LANE_STRIDE` is the y spacing
 * between adjacent horizontal jog rows. Stride values picked so the
 * fan reads as N distinct cables rather than one fat smudge.
 */
const CORRIDOR_LANE_STRIDE = 12
const JOG_LANE_STRIDE = 6

/**
 * Produce a `ResolvedEdge` for every link whose endpoints resolve to
 * known ports. Links pointing at a missing port are dropped (matches
 * the previous behaviour of libavoid-router).
 *
 * The function returns a Promise for backwards compatibility with
 * the old WASM-backed router — every existing caller already awaits
 * the result, and async-of-sync incurs zero cost.
 *
 * `nodes` is accepted but unused so the signature mirrors the
 * historical libavoid-router API. Bezier edges read positions off
 * `ports` directly via each `ResolvedPort.absolutePosition`.
 */
export async function routeEdges(
  nodes: Map<string, Node>,
  ports: Map<string, ResolvedPort>,
  links: readonly Link[],
  subgraphs?: Map<string, Subgraph>,
  options: { preview?: boolean } = {},
): Promise<Map<string, ResolvedEdge>> {
  const edges = new Map<string, ResolvedEdge>()
  for (const [i, link] of links.entries()) {
    const linkId = link.id ?? `__link_${i}`
    const fromNodeId = link.from.node
    const toNodeId = link.to.node
    const fromPortId = `${fromNodeId}:${link.from.port}`
    const toPortId = `${toNodeId}:${link.to.port}`
    const fromPort = ports.get(fromPortId)
    const toPort = ports.get(toPortId)
    if (!fromPort || !toPort) continue
    // A shared point sits on a container outline. Its external links leave
    // outward while links to services inside the same container leave inward.
    const fromNode = nodes.get(fromNodeId)
    const toNode = nodes.get(toNodeId)
    const inward = (side: ResolvedPort['side']): ResolvedPort['side'] =>
      ({ left: 'right', right: 'left', top: 'bottom', bottom: 'top' })[side] as ResolvedPort['side']
    const fromBoundary = fromNode?.metadata?.['presentationRole'] === 'subgraph-boundary-port'
    const toBoundary = toNode?.metadata?.['presentationRole'] === 'subgraph-boundary-port'
    const routedFromPort =
      fromBoundary && toNode?.parent === fromNode.parent
        ? { ...fromPort, side: inward(fromPort.side) }
        : fromPort
    const routedToPort =
      toBoundary && fromNode?.parent === toNode.parent
        ? { ...toPort, side: inward(toPort.side) }
        : toPort
    edges.set(linkId, {
      id: linkId,
      fromPortId,
      toPortId,
      fromPort: routedFromPort,
      toPort: routedToPort,
      fromNodeId,
      toNodeId,
      fromEndpoint: link.from,
      toEndpoint: link.to,
      points: [
        { x: fromPort.absolutePosition.x, y: fromPort.absolutePosition.y },
        { x: toPort.absolutePosition.x, y: toPort.absolutePosition.y },
      ],
      width: getLinkWidth(link),
      link,
    })
  }
  // Pointer moves only need a responsive preview. The settled layout is
  // routed again on pointer release, including obstacle and crossing repair.
  if (options.preview) {
    assignLaneOffsets(edges)
    return edges
  }
  // Keep ordinary connections as smooth port-anchored beziers. Only curves
  // that actually enter an unrelated node receive a rounded polyline detour.
  // This preserves the clean default while ensuring a wire never disappears
  // underneath a device after manual placement.
  void assignBusRoutes
  assignLaneOffsets(edges)
  detourAroundObstacles(edges, nodes, subgraphs ?? new Map())
  separateCoincidentDetours(edges, nodes, subgraphs ?? new Map())
  reduceLineCrossings(edges, nodes, subgraphs ?? new Map())
  // Crossing repair can replace smooth paths with detours in an already used
  // corridor, so fan those newly created tracks apart as well.
  separateCoincidentDetours(edges, nodes, subgraphs ?? new Map())
  smoothEndpointDetours(edges, nodes, subgraphs ?? new Map())
  restoreClearCurves(edges, nodes, subgraphs ?? new Map())
  return edges
}

/**
 * Resolve avoidable crossings left after node-aware detours. A crossing is
 * tested against the actual routed polyline or sampled Bezier, not the
 * straight line between endpoints. Reroute one line around the crossing
 * only when doing so strictly reduces the total crossing count. This keeps
 * a dense generated plan from regressing into a bundle of intersecting
 * links while respecting deliberate straight/pass-through settings.
 */
function reduceLineCrossings(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): void {
  if (edges.size > 120) return // bounded layout cost for very large diagrams
  const list = [...edges.values()]
  const sampled = new Map<ResolvedEdge, RoutePoint[]>()
  const extents = new Map<
    ResolvedEdge,
    { minX: number; minY: number; maxX: number; maxY: number }
  >()
  const points = (edge: ResolvedEdge): RoutePoint[] => {
    const cached = sampled.get(edge)
    if (cached) return cached
    const path = edge.route?.points ?? sampleBezier(edge)
    sampled.set(edge, path)
    return path
  }
  const extent = (edge: ResolvedEdge) => {
    const cached = extents.get(edge)
    if (cached) return cached
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    for (const point of points(edge)) {
      box.minX = Math.min(box.minX, point.x)
      box.minY = Math.min(box.minY, point.y)
      box.maxX = Math.max(box.maxX, point.x)
      box.maxY = Math.max(box.maxY, point.y)
    }
    extents.set(edge, box)
    return box
  }
  const intersection = (a: RoutePoint, b: RoutePoint, c: RoutePoint, d: RoutePoint) => {
    const denominator = (d.y - c.y) * (b.x - a.x) - (d.x - c.x) * (b.y - a.y)
    if (Math.abs(denominator) < 1e-8) return null
    const u = ((d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)) / denominator
    const v = ((b.x - a.x) * (a.y - c.y) - (b.y - a.y) * (a.x - c.x)) / denominator
    return u > 0 && u < 1 && v > 0 && v < 1
      ? { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) }
      : null
  }
  const hits = (first: ResolvedEdge, second: ResolvedEdge): RoutePoint[] => {
    const firstBox = extent(first)
    const secondBox = extent(second)
    if (
      firstBox.maxX <= secondBox.minX ||
      secondBox.maxX <= firstBox.minX ||
      firstBox.maxY <= secondBox.minY ||
      secondBox.maxY <= firstBox.minY
    )
      return []
    const a = points(first)
    const b = points(second)
    const crossings: RoutePoint[] = []
    for (const [i, aEnd] of a.entries()) {
      if (i === 0) continue
      for (const [j, bEnd] of b.entries()) {
        if (j === 0) continue
        const aStart = a[i - 1],
          bStart = b[j - 1]
        if (!aStart || !aEnd || !bStart || !bEnd) continue
        const hit = intersection(aStart, aEnd, bStart, bEnd)
        if (!hit) continue
        if (
          [a[0], a.at(-1), b[0], b.at(-1)].some(
            (end) => end && Math.hypot(end.x - hit.x, end.y - hit.y) < 15,
          )
        )
          continue
        crossings.push(hit)
      }
    }
    return crossings
  }
  const total = () => {
    let count = 0
    for (const [i, first] of list.entries())
      for (const second of list.slice(i + 1)) count += hits(first, second).length
    return count
  }
  const touching = (edge: ResolvedEdge) => {
    let count = 0
    for (const other of list) {
      if (other !== edge) count += hits(edge, other).length
    }
    return count
  }
  let score = total()
  if (!score) return
  // Each accepted move removes at least one crossing, so the pass ends.
  for (const _attempt of Array.from({ length: Math.min(24, score * 2) })) {
    let improved = false
    for (const [i, first] of list.entries()) {
      if (improved) break
      for (const second of list.slice(i + 1)) {
        if (improved) break
        const conflict = hits(first, second)[0]
        if (!conflict) continue
        for (const edge of [first, second]) {
          if (
            edge.link.metadata?.['routePolicy'] === 'under' ||
            edge.link.metadata?.['routeShape'] === 'straight'
          )
            continue
          const savedRoute = edge.route
          const savedPoints = edge.points
          const savedFromLane = edge.fromLateralOffset
          const savedToLane = edge.toLateralOffset
          const savedSample = points(edge)
          const oldCrossings = touching(edge)
          const other = edge === first ? second : first
          const otherPath = points(other)
          const barriers: RouteRect[] = []
          for (const [index] of otherPath.entries()) {
            if (index === 0 || index % 2 === 0) continue
            const a = otherPath[index - 1]
            const b = otherPath[Math.min(index + 1, otherPath.length - 1)]
            if (!a || !b) continue
            if (
              [a, b].some(
                (point) =>
                  Math.hypot(
                    point.x - edge.toPort.absolutePosition.x,
                    point.y - edge.toPort.absolutePosition.y,
                  ) < 48,
              )
            )
              continue
            barriers.push({
              x: Math.min(a.x, b.x) - 6,
              y: Math.min(a.y, b.y) - 6,
              width: Math.abs(a.x - b.x) + 12,
              height: Math.abs(a.y - b.y) + 12,
            })
          }
          const candidates: RouteRect[][] = [16, 32, 64, 128, 256].map((radius) => [
            {
              x: conflict.x - radius,
              y: conflict.y - radius,
              width: 2 * radius,
              height: 2 * radius,
            },
          ])
          if (barriers.length) candidates.push(barriers)
          for (const extraObstacles of candidates) {
            const detour = routeViaGrid(edge, nodes, subgraphs, extraObstacles)
            if (!detour) continue
            edge.route = { kind: 'polyline', points: detour, cornerRadius: 12 }
            edge.points = detour
            edge.fromLateralOffset = undefined
            edge.toLateralOffset = undefined
            sampled.delete(edge)
            extents.delete(edge)
            const candidateCrossings = touching(edge)
            if (candidateCrossings < oldCrossings) {
              score += candidateCrossings - oldCrossings
              improved = true
              break
            }
          }
          if (improved) break
          edge.route = savedRoute
          edge.points = savedPoints
          edge.fromLateralOffset = savedFromLane
          edge.toLateralOffset = savedToLane
          sampled.set(edge, savedSample)
          extents.delete(edge)
        }
      }
    }
    if (!improved) break
  }
}

/** Margin (in SVG units) between an automatically routed wire and a node. */
const DETOUR_CLEARANCE = 16
/** The short segment leaving each port in its declared direction. */
const DETOUR_STALK = 28
/** A turn has a cost so equally short routes prefer fewer bends. */
const DETOUR_TURN_COST = 24
/** Number of bezier samples to use when checking for obstacle crossings. */
const DETOUR_SAMPLES = 16

/**
 * Replace each bezier whose path crosses a non-endpoint node or
 * subgraph hull with an orthogonal polyline that routes around
 * the obstacle. Only the edges that actually conflict get
 * rerouted — most edges keep their clean default bezier.
 *
 * This is the layout-level enforcement of the "wires never
 * overlap non-endpoint geometry" invariant (#280). The detection
 * is purely geometric: sample the bezier the renderer would
 * draw, and if any sample sits inside an obstacle bbox, build a
 * detour. Layout doesn't need to know about routing details, and
 * routing doesn't need to feed back into placement — the two
 * concerns stay separate but visually coherent.
 */
function detourAroundObstacles(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): void {
  for (const edge of edges.values()) {
    if (edge.route) continue // bus / lane / preassigned routes are explicit
    // Explicit pass-under is the only way to allow a curve through another
    // block. A smooth line is still required to avoid foreign geometry.
    if (edge.link.metadata?.['routePolicy'] === 'under') continue
    const blocked =
      edge.link.metadata?.['routeShape'] === 'straight'
        ? [
            ...visibleObstacleRects(edge, nodes, subgraphs, 0),
            ...endpointNodeRects(edge, nodes),
          ].some((rect) =>
            segmentCrossesRect(edge.fromPort.absolutePosition, edge.toPort.absolutePosition, rect),
          )
        : findBezierObstacle(edge, nodes, subgraphs) !== null
    if (!blocked) continue
    const points = routeViaGrid(edge, nodes, subgraphs)
    if (!points) continue
    edge.route = { kind: 'polyline', points, cornerRadius: 12 }
    edge.points = points
    // Lane offsets are applied at the bezier port — they fight
    // the polyline corner shape, so clear them for this edge.
    edge.fromLateralOffset = undefined
    edge.toLateralOffset = undefined
  }
}

type RoutePoint = { x: number; y: number }
type RouteRect = { x: number; y: number; width: number; height: number }

function portNormal(side: ResolvedPort['side']): RoutePoint {
  if (side === 'top') return { x: 0, y: -1 }
  if (side === 'bottom') return { x: 0, y: 1 }
  if (side === 'left') return { x: -1, y: 0 }
  return { x: 1, y: 0 }
}

function segmentHitsRect(a: RoutePoint, b: RoutePoint, r: RouteRect): boolean {
  const left = r.x,
    right = r.x + r.width,
    top = r.y,
    bottom = r.y + r.height
  if (a.x === b.x)
    return a.x > left && a.x < right && Math.max(a.y, b.y) > top && Math.min(a.y, b.y) < bottom
  if (a.y === b.y)
    return a.y > top && a.y < bottom && Math.max(a.x, b.x) > left && Math.min(a.x, b.x) < right
  return true
}

/** Find a short orthogonal path on the visibility grid around every unrelated node. */
function routeViaGrid(
  edge: ResolvedEdge,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  extraObstacles: RouteRect[] = [],
): RoutePoint[] | null {
  // A port can sit just outside a neighboring block while the preferred
  // clearance overlaps the port itself. Reduce only the clearance that does
  // not fit, rather than leaving the original curve through the block. Keep
  // at least 4 units so a 12-unit rounded corner cannot cut into the block.
  for (const clearance of [DETOUR_CLEARANCE, 8, 4]) {
    const points = routeViaGridWithClearance(edge, nodes, subgraphs, extraObstacles, clearance)
    if (points) return points
  }
  return null
}

function routeViaGridWithClearance(
  edge: ResolvedEdge,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  extraObstacles: RouteRect[],
  clearance: number,
): RoutePoint[] | null {
  const src = edge.fromPort.absolutePosition
  const tgt = edge.toPort.absolutePosition
  const sn = portNormal(edge.fromPort.side)
  const tn = portNormal(edge.toPort.side)
  const obstacles = [
    ...visibleObstacleRects(edge, nodes, subgraphs, clearance),
    ...endpointNodeRects(edge, nodes),
    ...extraObstacles,
  ]
  const clear = (a: RoutePoint, b: RoutePoint) => obstacles.every((r) => !segmentHitsRect(a, b, r))
  // A neighboring group may be closer than the usual port stalk. Shorten
  // that stalk before giving up; otherwise a perfectly routable wire keeps
  // its original curve simply because the first 28px cross the neighbor.
  const stalk = (point: RoutePoint, normal: RoutePoint) =>
    [DETOUR_STALK, 20, 12, 8, 4, 0]
      .map((distance) => ({ x: point.x + normal.x * distance, y: point.y + normal.y * distance }))
      .find((candidate) => clear(point, candidate))
  const start = stalk(src, sn)
  const end = stalk(tgt, tn)
  if (!start || !end) return null
  const xs = [
    ...new Set([src.x, start.x, end.x, tgt.x, ...obstacles.flatMap((r) => [r.x, r.x + r.width])]),
  ].sort((a, b) => a - b)
  const ys = [
    ...new Set([src.y, start.y, end.y, tgt.y, ...obstacles.flatMap((r) => [r.y, r.y + r.height])]),
  ].sort((a, b) => a - b)
  const at = (ix: number, iy: number): RoutePoint => ({ x: xs[ix] ?? 0, y: ys[iy] ?? 0 })
  const startX = xs.indexOf(start.x),
    startY = ys.indexOf(start.y)
  const endX = xs.indexOf(end.x),
    endY = ys.indexOf(end.y)
  type State = {
    ix: number
    iy: number
    axis: 'h' | 'v' | ''
    cost: number
    key: string
    order: number
  }
  const keyOf = (ix: number, iy: number, axis: State['axis']) => `${ix}:${iy}:${axis}`
  const first: State = {
    ix: startX,
    iy: startY,
    axis: sn.x ? 'h' : 'v',
    cost: 0,
    key: keyOf(startX, startY, sn.x ? 'h' : 'v'),
    order: 0,
  }
  // The visibility grid can contain thousands of states. Sorting the entire
  // frontier before every pop dominates routing on a dense topology. A stable
  // min-heap keeps the same cost/insertion tie-break as Array.sort.
  const queue: State[] = [first]
  let nextOrder = 1
  const before = (a: State, b: State) => a.cost < b.cost || (a.cost === b.cost && a.order < b.order)
  const push = (value: State) => {
    let index = queue.length
    queue.push(value)
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2)
      const candidate = queue[parent]
      if (!candidate || !before(value, candidate)) break
      queue[index] = candidate
      index = parent
    }
    queue[index] = value
  }
  const pop = (): State | undefined => {
    const first = queue[0]
    const last = queue.pop()
    if (!first || !last || queue.length === 0) return first
    let index = 0
    while (true) {
      const left = index * 2 + 1
      if (left >= queue.length) break
      const right = left + 1
      const child =
        right < queue.length && queue[right] && queue[left] && before(queue[right], queue[left])
          ? right
          : left
      const next = queue[child]
      if (!next || !before(next, last)) break
      queue[index] = next
      index = child
    }
    queue[index] = last
    return first
  }
  const costs = new Map([[first.key, 0]])
  const previous = new Map<string, string>()
  const states = new Map([[first.key, first]])
  let found: State | undefined
  while (queue.length) {
    const state = pop()
    if (!state || state.cost !== costs.get(state.key)) continue
    if (state.ix === endX && state.iy === endY) {
      found = state
      break
    }
    for (const [dx, dy, axis] of [
      [1, 0, 'h'],
      [-1, 0, 'h'],
      [0, 1, 'v'],
      [0, -1, 'v'],
    ] as const) {
      const ix = state.ix + dx,
        iy = state.iy + dy
      if (ix < 0 || iy < 0 || ix >= xs.length || iy >= ys.length) continue
      // A route from a port must first travel outward. Turning sideways at
      // the stalk is fine, but immediately reversing it makes the wire look
      // as though it starts inside its own card.
      if (state.key === first.key && dx * sn.x + dy * sn.y < 0) continue
      const a = at(state.ix, state.iy),
        b = at(ix, iy)
      if (!clear(a, b)) continue
      const cost =
        state.cost +
        Math.abs(b.x - a.x) +
        Math.abs(b.y - a.y) +
        (state.axis !== axis ? DETOUR_TURN_COST : 0)
      const key = keyOf(ix, iy, axis)
      if (cost >= (costs.get(key) ?? Infinity)) continue
      const next: State = { ix, iy, axis, cost, key, order: nextOrder++ }
      costs.set(key, cost)
      previous.set(key, state.key)
      states.set(key, next)
      push(next)
    }
  }
  if (!found) return null
  const gridPoints: RoutePoint[] = []
  let key: string | undefined = found.key
  while (key) {
    const state = states.get(key)
    if (!state) break
    gridPoints.push(at(state.ix, state.iy))
    key = previous.get(key)
  }
  gridPoints.reverse()
  const points = [src, ...gridPoints, tgt]
  const unique = points.filter((point, index) => {
    const previous = points[index - 1]
    return !previous || previous.x !== point.x || previous.y !== point.y
  })
  return unique.filter((point, index) => {
    if (index === 0 || index === unique.length - 1) return true
    const previous = unique[index - 1]
    const next = unique[index + 1]
    if (!previous || !next) return true
    const horizontal = previous.y === point.y && point.y === next.y
    const vertical = previous.x === point.x && point.x === next.x
    if (horizontal) return (point.x - previous.x) * (next.x - point.x) <= 0
    if (vertical) return (point.y - previous.y) * (next.y - point.y) <= 0
    return true
  })
}

function obstacleRects(
  edge: ResolvedEdge,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): RouteRect[] {
  return visibleObstacleRects(edge, nodes, subgraphs, DETOUR_CLEARANCE)
}

/**
 * Route one visible half of a paired continuation. Its marker is a visual
 * endpoint, so the other half of the logical link must not make an obstacle
 * disappear. The same container hierarchy and clearance rules as full links
 * apply to this short segment.
 */
export function routeContinuationStub(
  edge: ResolvedEdge,
  half: 'source' | 'destination',
  terminal: Position,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): Position[] {
  const port = half === 'source' ? edge.fromPort : edge.toPort
  const nodeId = half === 'source' ? edge.fromNodeId : edge.toNodeId
  const start = port.absolutePosition
  const direct = [start, terminal]
  if (edge.link.metadata?.['routePolicy'] === 'under') return direct
  const otherSide: ResolvedPort['side'][] = ['left', 'right', 'top', 'bottom']
  // The ordinary router excludes endpoint cards. A continuation marker is
  // outside that card, so its visible stub must not leave a right-side port
  // and then double back through the source card on the way to the marker.
  const ownBody = nodes.get(nodeId)
  const ownRect = ownBody ? nodeBounds(ownBody) : null
  const ownObstacle = ownRect ? [ownRect] : []
  let best: Position[] | null = null
  let bestLength = Infinity
  for (const side of otherSide) {
    const virtualPort: ResolvedPort = {
      ...port,
      id: '__continuation_terminal',
      nodeId: '__continuation_terminal',
      absolutePosition: terminal,
      side,
    }
    const segment: ResolvedEdge = {
      ...edge,
      fromPort: port,
      toPort: virtualPort,
      fromNodeId: nodeId,
      toNodeId: '__continuation_terminal',
    }
    if (
      ![...visibleObstacleRects(segment, nodes, subgraphs, 0), ...ownObstacle].some((rect) =>
        segmentCrossesRect(start, terminal, rect),
      )
    ) {
      return direct
    }
    const points = routeViaGrid(segment, nodes, subgraphs, ownObstacle)
    if (!points) continue
    const length = points.slice(1).reduce((sum, point, index) => {
      const previous = points[index]
      return sum + (previous ? Math.abs(point.x - previous.x) + Math.abs(point.y - previous.y) : 0)
    }, 0)
    if (length < bestLength) {
      best = points
      bestLength = length
    }
  }
  return best ?? direct
}

/**
 * An external wire sees the outermost foreign container, not every card
 * nested inside it. Its own endpoint containers stay open so it can leave or
 * enter them, while sibling containers remain obstacles.
 */
function visibleObstacleRects(
  edge: ResolvedEdge,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  clearance: number,
): RouteRect[] {
  const blocked = new Set<string>()
  for (const [id, group] of subgraphs) {
    if (group.bounds && !endpointInsideGroup(edge, group.bounds)) blocked.add(id)
  }
  const outermost = new Set<string>()
  for (const id of blocked) {
    let parent = subgraphs.get(id)?.parent
    let hasBlockedAncestor = false
    while (parent) {
      if (blocked.has(parent)) {
        hasBlockedAncestor = true
        break
      }
      parent = subgraphs.get(parent)?.parent
    }
    if (!hasBlockedAncestor) outermost.add(id)
  }
  const underBlockedGroup = (node: Node) => {
    let parent = node.parent
    while (parent) {
      if (outermost.has(parent)) return true
      parent = subgraphs.get(parent)?.parent
    }
    return false
  }
  const obstacles: RouteRect[] = []
  for (const [id, node] of nodes) {
    if (id === edge.fromNodeId || id === edge.toNodeId) continue
    if (node.metadata?.['presentationRole'] === 'subgraph-boundary-port') continue
    if (underBlockedGroup(node)) continue
    const b = nodeBounds(node)
    if (b)
      obstacles.push({
        x: b.x - clearance,
        y: b.y - clearance,
        width: b.width + 2 * clearance,
        height: b.height + 2 * clearance,
      })
  }
  for (const id of outermost) {
    const b = subgraphs.get(id)?.bounds
    if (!b) continue
    obstacles.push({
      x: b.x - clearance,
      y: b.y - clearance,
      width: b.width + 2 * clearance,
      height: b.height + 2 * clearance,
    })
  }
  return obstacles
}

/** Fan coincident detours apart without moving their port attachments. */
export function separateCoincidentDetours(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): void {
  type Corridor = { edge: ResolvedEdge; index: number; top: number; bottom: number }
  const byCorridor = new Map<string, Corridor[]>()
  for (const edge of edges.values()) {
    const points = edge.route?.kind === 'polyline' ? edge.route.points : undefined
    if (!points || points.length < 4) continue
    for (const [index, turn] of points.entries()) {
      const before = points[index - 1]
      const rise = points[index + 1]
      const after = points[index + 2]
      if (
        !before ||
        !rise ||
        !after ||
        before.y !== turn.y ||
        turn.x !== rise.x ||
        rise.y !== after.y
      )
        continue
      // A detour may contain several turns. Each internal vertical track can
      // coincide with another link even when the whole route has >4 points.
      const key = `${turn.x}:${after.x >= turn.x ? 'right' : 'left'}`
      const group = byCorridor.get(key) ?? []
      group.push({ edge, index, top: Math.min(turn.y, rise.y), bottom: Math.max(turn.y, rise.y) })
      byCorridor.set(key, group)
    }
  }
  for (const group of byCorridor.values()) {
    if (group.length < 2) continue
    const occupied: Array<{ x: number; top: number; bottom: number }> = []
    group.sort((a, b) => a.edge.fromPort.absolutePosition.y - b.edge.fromPort.absolutePosition.y)
    for (const { edge, index, top, bottom } of group) {
      const points = edge.route?.kind === 'polyline' ? edge.route.points : undefined
      if (!points) continue
      const source = points[index - 1]
      const turn = points[index]
      const rise = points[index + 1]
      const after = points[index + 2]
      if (!source || !turn || !rise || !after) continue
      const obstacles = [
        ...obstacleRects(edge, nodes, subgraphs),
        ...endpointNodeRects(edge, nodes),
      ]
      const clear = (a: RoutePoint, b: RoutePoint) =>
        obstacles.every((obstacle) => !segmentHitsRect(a, b, obstacle))
      const direction = after.x >= turn.x ? 1 : -1
      for (let lane = 0; lane <= group.length * 2 + 2; lane++) {
        // Try the source-side lane first: the target side of an avoiding
        // corridor is often bounded by the very card we route around.
        const step = lane === 0 ? 0 : Math.ceil(lane / 2) * (lane % 2 ? -1 : 1)
        const x = turn.x + step * 12 * direction
        if (direction > 0 && x <= source.x + 8) continue
        if (direction < 0 && x >= source.x - 8) continue
        if (points.length > 4 && direction > 0 && x >= after.x - 8) continue
        if (points.length > 4 && direction < 0 && x <= after.x + 8) continue
        if (
          occupied.some(
            (other) =>
              Math.abs(other.x - x) < 12 &&
              Math.max(other.top, top) < Math.min(other.bottom, bottom),
          )
        )
          continue
        const candidate: RoutePoint[] = points.map((point, pointIndex) =>
          pointIndex === index || pointIndex === index + 1 ? { ...point, x } : point,
        )
        if (
          !candidate.every((point, index) => {
            const previous = candidate[index - 1]
            return index === 0 || (previous !== undefined && clear(previous, point))
          })
        )
          continue
        edge.route = {
          kind: 'polyline',
          points: candidate,
          cornerRadius: edge.route?.kind === 'polyline' ? edge.route.cornerRadius : undefined,
        }
        edge.points = candidate
        occupied.push({ x, top, bottom })
        break
      }
    }
  }
}

/**
 * A left-facing port can connect to a target below and to its right. The
 * ordinary Bezier then doubles back through its own card. A grid detour is
 * safe, but it follows the card for the entire link and can cross an unrelated
 * connection. Escape just one corner of the card, then resume a smooth curve.
 * The same construction works after rotating the port to any of four sides.
 */
function smoothEndpointDetours(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): void {
  const pointAt = (a: RoutePoint, b: RoutePoint, c: RoutePoint, t: number): RoutePoint => {
    const s = 1 - t
    return {
      x: s * s * a.x + 2 * s * t * b.x + t * t * c.x,
      y: s * s * a.y + 2 * s * t * b.y + t * t * c.y,
    }
  }
  const cubicAt = (
    a: RoutePoint,
    b: RoutePoint,
    c: RoutePoint,
    d: RoutePoint,
    t: number,
  ): RoutePoint => {
    const s = 1 - t
    return {
      x: s ** 3 * a.x + 3 * s * s * t * b.x + 3 * s * t * t * c.x + t ** 3 * d.x,
      y: s ** 3 * a.y + 3 * s * s * t * b.y + 3 * s * t * t * c.y + t ** 3 * d.y,
    }
  }
  const length = (points: RoutePoint[]): number =>
    points.reduce((sum, point, index) => {
      const previous = points[index - 1]
      return sum + (previous ? Math.hypot(point.x - previous.x, point.y - previous.y) : 0)
    }, 0)
  const crossing = (a: RoutePoint, b: RoutePoint, c: RoutePoint, d: RoutePoint) => {
    const denominator = (d.y - c.y) * (b.x - a.x) - (d.x - c.x) * (b.y - a.y)
    if (Math.abs(denominator) < 1e-8) return null
    const u = ((d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)) / denominator
    const v = ((b.x - a.x) * (a.y - c.y) - (b.y - a.y) * (a.x - c.x)) / denominator
    return u > 0 && u < 1 && v > 0 && v < 1
      ? { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) }
      : null
  }
  const crossings = (edge: ResolvedEdge, candidate: RoutePoint[]): number => {
    let count = 0
    for (const other of edges.values()) {
      if (other === edge) continue
      const otherPoints =
        other.route?.points ??
        (other.link.metadata?.['routeShape'] === 'straight'
          ? [other.fromPort.absolutePosition, other.toPort.absolutePosition]
          : sampleBezier(other))
      for (const [index, end] of candidate.entries()) {
        const start = candidate[index - 1]
        if (!start) continue
        for (const [otherIndex, otherEnd] of otherPoints.entries()) {
          const otherStart = otherPoints[otherIndex - 1]
          if (!otherStart) continue
          const hit = crossing(start, end, otherStart, otherEnd)
          if (!hit) continue
          if (
            [candidate[0], candidate.at(-1), otherPoints[0], otherPoints.at(-1)].some(
              (terminal) => terminal && Math.hypot(hit.x - terminal.x, hit.y - terminal.y) < 20,
            )
          )
            continue
          count++
        }
      }
    }
    return count
  }
  for (const edge of edges.values()) {
    if (edge.route?.kind !== 'polyline') continue
    if (
      edge.link.metadata?.['routeShape'] === 'straight' ||
      edge.link.metadata?.['routePolicy'] === 'under'
    )
      continue
    const sourceNode = nodes.get(edge.fromNodeId)
    const sourceRect = sourceNode ? endpointNodeRect(sourceNode, edge.fromPort) : null
    if (!sourceRect) continue
    const original = sampleBezier(edge)
    if (
      !original.some((point, index) => {
        const previous = original[index - 1]
        return previous && segmentCrossesRect(previous, point, sourceRect)
      })
    )
      continue
    const source = edge.fromPort.absolutePosition
    const target = edge.toPort.absolutePosition
    const normal = portNormal(edge.fromPort.side)
    const inward = { x: -normal.x, y: -normal.y }
    const forward = (target.x - source.x) * inward.x + (target.y - source.y) * inward.y
    if (forward < 48) continue
    const lateral = normal.x
      ? { x: 0, y: Math.sign(target.y - source.y) }
      : { x: Math.sign(target.x - source.x), y: 0 }
    if (!lateral.x && !lateral.y) continue
    const corner = normal.x
      ? lateral.y > 0
        ? sourceRect.y + sourceRect.height
        : sourceRect.y
      : lateral.x > 0
        ? sourceRect.x + sourceRect.width
        : sourceRect.x
    const lateralDistance =
      Math.abs(corner - (normal.x ? source.y : source.x)) + DETOUR_CLEARANCE + 8
    if (lateralDistance < 40) continue
    const add = (a: RoutePoint, b: RoutePoint, scale: number): RoutePoint => ({
      x: a.x + b.x * scale,
      y: a.y + b.y * scale,
    })
    const radius = 18
    const first = add(source, normal, DETOUR_STALK - radius)
    const firstControl = add(source, normal, DETOUR_STALK)
    const firstEnd = add(firstControl, lateral, radius)
    const second = add(firstControl, lateral, lateralDistance - radius)
    const secondControl = add(firstControl, lateral, lateralDistance)
    const exitPoint = add(secondControl, inward, radius)
    const tailForward = (target.x - exitPoint.x) * inward.x + (target.y - exitPoint.y) * inward.y
    const tailLateral = (target.x - exitPoint.x) * lateral.x + (target.y - exitPoint.y) * lateral.y
    if (tailForward < 24 || tailLateral < 24) continue
    const obstacles = [
      ...visibleObstacleRects(edge, nodes, subgraphs, 8),
      ...endpointNodeRects(edge, nodes),
    ]
    const baselinePoints = edge.route.points
    const baselineCrossings = crossings(edge, baselinePoints)
    const baselineLength = length(baselinePoints)
    let best: { path: string; points: RoutePoint[]; cost: number; crossings: number } | null = null
    for (const reach of [0.6, 0.85, 1.1, 1.3]) {
      for (const drift of [0, 0.1, 0.2]) {
        for (const arrival of [0.06, 0.12, 0.24]) {
          const control1 = add(
            add(exitPoint, inward, tailForward * reach),
            lateral,
            tailLateral * drift,
          )
          const control2 = add(
            target,
            portNormal(edge.toPort.side),
            length([exitPoint, target]) * arrival,
          )
          const points = [source, first]
          for (const step of Array.from({ length: 12 }, (_, index) => (index + 1) / 12))
            points.push(pointAt(first, firstControl, firstEnd, step))
          points.push(second)
          for (const step of Array.from({ length: 12 }, (_, index) => (index + 1) / 12))
            points.push(pointAt(second, secondControl, exitPoint, step))
          for (const step of Array.from({ length: 48 }, (_, index) => (index + 1) / 48))
            points.push(cubicAt(exitPoint, control1, control2, target, step))
          if (
            points.some((point, index) => {
              const previous = points[index - 1]
              return previous && obstacles.some((rect) => segmentCrossesRect(previous, point, rect))
            })
          )
            continue
          const candidateCrossings = crossings(edge, points)
          const candidateLength = length(points)
          if (
            candidateCrossings > baselineCrossings ||
            (candidateCrossings === baselineCrossings && candidateLength >= baselineLength * 0.9)
          )
            continue
          const cost = candidateCrossings * 10000 + candidateLength
          if (best && cost >= best.cost) continue
          best = {
            path: `M ${source.x} ${source.y} L ${first.x} ${first.y} Q ${firstControl.x} ${firstControl.y} ${firstEnd.x} ${firstEnd.y} L ${second.x} ${second.y} Q ${secondControl.x} ${secondControl.y} ${exitPoint.x} ${exitPoint.y} C ${control1.x} ${control1.y} ${control2.x} ${control2.y} ${target.x} ${target.y}`,
            points,
            cost,
            crossings: candidateCrossings,
          }
        }
      }
    }
    if (!best) continue
    edge.route = { kind: 'smooth-detour', path: best.path, points: best.points }
    edge.points = best.points
    edge.fromLateralOffset = undefined
    edge.toLateralOffset = undefined
  }
}

/**
 * Grid routing is a safe fallback, but a moved port can make a direct curve
 * possible again. Try a few port-tangent lengths after all obstacle and line
 * crossing passes. Keep the grid route whenever a curve enters a card or
 * creates another crossing; nearby blocks also retain compact grid turns.
 */
function rounded(corners: RoutePoint[], radius: number): { path: string; points: RoutePoint[] } {
  const first = corners[0]
  if (!first) return { path: '', points: [] }
  let path = `M ${first.x} ${first.y}`
  const points = [first]
  for (let index = 1; index < corners.length - 1; index++) {
    const previous = corners[index - 1]
    const corner = corners[index]
    const next = corners[index + 1]
    if (!previous || !corner || !next) continue
    const incoming = Math.hypot(corner.x - previous.x, corner.y - previous.y)
    const outgoing = Math.hypot(next.x - corner.x, next.y - corner.y)
    if (incoming < 1 || outgoing < 1) {
      path += ` L ${corner.x} ${corner.y}`
      points.push(corner)
      continue
    }
    const reach = Math.min(radius, incoming / 2, outgoing / 2)
    const enter = {
      x: corner.x - ((corner.x - previous.x) / incoming) * reach,
      y: corner.y - ((corner.y - previous.y) / incoming) * reach,
    }
    const exit = {
      x: corner.x + ((next.x - corner.x) / outgoing) * reach,
      y: corner.y + ((next.y - corner.y) / outgoing) * reach,
    }
    path += ` L ${enter.x} ${enter.y} Q ${corner.x} ${corner.y} ${exit.x} ${exit.y}`
    points.push(enter)
    for (let step = 1; step <= 12; step++) {
      const t = step / 12
      const s = 1 - t
      points.push({
        x: s * s * enter.x + 2 * s * t * corner.x + t * t * exit.x,
        y: s * s * enter.y + 2 * s * t * corner.y + t * t * exit.y,
      })
    }
  }
  const last = corners.at(-1)
  if (last) {
    path += ` L ${last.x} ${last.y}`
    points.push(last)
  }
  return { path, points }
}

function restoreClearCurves(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): void {
  const intersects = (
    a: RoutePoint,
    b: RoutePoint,
    c: RoutePoint,
    d: RoutePoint,
  ): RoutePoint | null => {
    const denominator = (d.y - c.y) * (b.x - a.x) - (d.x - c.x) * (b.y - a.y)
    if (Math.abs(denominator) < 1e-8) return null
    const u = ((d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x)) / denominator
    const v = ((b.x - a.x) * (a.y - c.y) - (b.y - a.y) * (a.x - c.x)) / denominator
    return u > 0 && u < 1 && v > 0 && v < 1
      ? { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) }
      : null
  }
  const crossingCount = (edge: ResolvedEdge, candidate: RoutePoint[]): number => {
    let count = 0
    for (const other of edges.values()) {
      if (other === edge) continue
      const path =
        other.route?.points ??
        (other.link.metadata?.['routeShape'] === 'straight'
          ? [other.fromPort.absolutePosition, other.toPort.absolutePosition]
          : sampleBezier(other))
      for (let i = 1; i < candidate.length; i++) {
        const start = candidate[i - 1]
        const end = candidate[i]
        if (!start || !end) continue
        for (let j = 1; j < path.length; j++) {
          const otherStart = path[j - 1]
          const otherEnd = path[j]
          if (!otherStart || !otherEnd) continue
          const hit = intersects(start, end, otherStart, otherEnd)
          if (!hit) continue
          if (
            [candidate[0], candidate.at(-1), path[0], path.at(-1)].some(
              (terminal) => terminal && Math.hypot(hit.x - terminal.x, hit.y - terminal.y) < 20,
            )
          )
            continue
          count++
        }
      }
    }
    return count
  }
  const cubicAt = (
    a: RoutePoint,
    b: RoutePoint,
    c: RoutePoint,
    d: RoutePoint,
    t: number,
  ): RoutePoint => {
    const s = 1 - t
    return {
      x: s ** 3 * a.x + 3 * s * s * t * b.x + 3 * s * t * t * c.x + t ** 3 * d.x,
      y: s ** 3 * a.y + 3 * s * s * t * b.y + 3 * s * t * t * c.y + t ** 3 * d.y,
    }
  }
  for (const edge of edges.values()) {
    if (edge.route?.kind !== 'polyline') continue
    if (
      edge.link.metadata?.['routeShape'] === 'straight' ||
      edge.link.metadata?.['routePolicy'] === 'under'
    )
      continue
    const from = edge.fromPort.absolutePosition
    const to = edge.toPort.absolutePosition
    const distance = Math.hypot(to.x - from.x, to.y - from.y)
    if (distance < 240) continue
    const obstacles = [
      ...visibleObstacleRects(edge, nodes, subgraphs, 8),
      ...endpointNodeRects(edge, nodes),
    ]
    const baselineCrossings = crossingCount(edge, edge.route.points)
    const [_, defaultFrom, defaultTo] = bezierCurvePoints(edge.fromPort, edge.toPort)
    // When an endpoint faces away from its peer, the standard Bezier gives
    // that endpoint zero tangent. A curve then cuts through its own card.
    // Try a modest outward tangent so the wire enters from outside instead
    // of committing to a long rectangular grid route.
    const boost = Math.min(320, Math.max(64, distance * 0.16))
    const needsDeparture = Math.hypot(defaultFrom.x - from.x, defaultFrom.y - from.y) < 8
    const needsArrival = Math.hypot(defaultTo.x - to.x, defaultTo.y - to.y) < 8
    const departures = needsDeparture ? [0, boost, Math.min(320, boost * 1.5)] : [0]
    const arrivals = needsArrival ? [0, boost, Math.min(320, boost * 1.5)] : [0]
    const fromNormal = portNormal(edge.fromPort.side)
    const toNormal = portNormal(edge.toPort.side)
    curveSearch: for (const factor of [1, 0.75, 0.5, 0.35]) {
      for (const departure of departures) {
        for (const arrival of arrivals) {
          const controlFrom = {
            x: from.x + (defaultFrom.x - from.x) * factor + fromNormal.x * departure,
            y: from.y + (defaultFrom.y - from.y) * factor + fromNormal.y * departure,
          }
          const controlTo = {
            x: to.x + (defaultTo.x - to.x) * factor + toNormal.x * arrival,
            y: to.y + (defaultTo.y - to.y) * factor + toNormal.y * arrival,
          }
          const points = Array.from({ length: 65 }, (_, index) =>
            cubicAt(from, controlFrom, controlTo, to, index / 64),
          )
          if (
            points.some((point, index) => {
              const previous = points[index - 1]
              return previous && obstacles.some((rect) => segmentCrossesRect(previous, point, rect))
            })
          )
            continue
          if (crossingCount(edge, points) > baselineCrossings) continue
          const path = `M ${from.x} ${from.y} C ${controlFrom.x} ${controlFrom.y} ${controlTo.x} ${controlTo.y} ${to.x} ${to.y}`
          edge.route = { kind: 'smooth-detour', path, points }
          edge.points = points
          break curveSearch
        }
      }
    }
    if (edge.route?.kind !== 'polyline' || distance < 600) continue
    for (const radius of [96, 72, 48, 32]) {
      const candidate = rounded(edge.route.points, radius)
      if (
        candidate.points.some((point, index) => {
          const previous = candidate.points[index - 1]
          return previous && obstacles.some((rect) => segmentCrossesRect(previous, point, rect))
        })
      )
        continue
      if (crossingCount(edge, candidate.points) > baselineCrossings) continue
      edge.route = { kind: 'smooth-detour', path: candidate.path, points: candidate.points }
      edge.points = candidate.points
      break
    }
  }
}

/**
 * Sample the bezier the renderer would draw for `edge` and find a
 * visible blocker. Segment checks catch a narrow block even when no
 * sampled point happens to land inside it.
 *
 * An unrelated subgraph hull is an obstacle. The source and target
 * ancestors are excluded, so a legitimate edge can enter or leave
 * its own group without detouring around that group.
 */
function findBezierObstacle(
  edge: ResolvedEdge,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
): { x: number; y: number; width: number; height: number } | null {
  const samples = sampleBezier(edge)
  for (const bbox of [
    ...visibleObstacleRects(edge, nodes, subgraphs, 0),
    ...endpointNodeRects(edge, nodes),
  ]) {
    if (samples.some((sample) => pointInRect(sample.x, sample.y, bbox))) return bbox
    for (let i = 1; i < samples.length; i++) {
      const previous = samples[i - 1]
      const current = samples[i]
      if (previous && current && segmentCrossesRect(previous, current, bbox)) return bbox
    }
  }
  return null
}

/** Endpoint cards also block a wire that doubles back through their interior. */
function endpointNodeRects(edge: ResolvedEdge, nodes: Map<string, Node>): RouteRect[] {
  const rects: RouteRect[] = []
  for (const [id, port] of [
    [edge.fromNodeId, edge.fromPort],
    [edge.toNodeId, edge.toPort],
  ] as const) {
    const node = nodes.get(id)
    if (!node || node.metadata?.['presentationRole'] === 'subgraph-boundary-port') continue
    const rect = endpointNodeRect(node, port)
    if (rect) rects.push(rect)
  }
  return rects
}

function endpointNodeRect(node: Node, port: ResolvedPort): RouteRect | null {
  if (node.metadata?.['presentationRole'] === 'subgraph-boundary-port') return null
  const bounds = nodeBounds(node)
  if (!bounds) return null
  const point = port.absolutePosition
  // Layout and renderer can measure text differently. Treat a port within
  // two port widths of the expected outline as the actual outline, on
  // either side of it. A port truly inside the card must remain routable.
  const boundary =
    port.side === 'left'
      ? bounds.x
      : port.side === 'right'
        ? bounds.x + bounds.width
        : port.side === 'top'
          ? bounds.y
          : bounds.y + bounds.height
  const coordinate = port.side === 'left' || port.side === 'right' ? point.x : point.y
  if (Math.abs(coordinate - boundary) > 16) return null
  const rect = { ...bounds }
  if (port.side === 'left') {
    rect.width += rect.x - point.x
    rect.x = point.x
  } else if (port.side === 'right') {
    rect.width = point.x - rect.x
  } else if (port.side === 'top') {
    rect.height += rect.y - point.y
    rect.y = point.y
  } else {
    rect.height = point.y - rect.y
  }
  return rect
}

/** Strict interior intersection for a short sampled Bezier segment. */
function segmentCrossesRect(a: RoutePoint, b: RoutePoint, rect: RouteRect): boolean {
  const inset = 0.01
  let first = 0
  let last = 1
  for (const [start, delta, lower, upper] of [
    [a.x, b.x - a.x, rect.x + inset, rect.x + rect.width - inset],
    [a.y, b.y - a.y, rect.y + inset, rect.y + rect.height - inset],
  ] as const) {
    if (lower >= upper) return false
    if (Math.abs(delta) < 1e-9) {
      if (start <= lower || start >= upper) return false
      continue
    }
    const entry = (lower - start) / delta
    const exit = (upper - start) / delta
    first = Math.max(first, Math.min(entry, exit))
    last = Math.min(last, Math.max(entry, exit))
    if (first >= last) return false
  }
  return first < 1 && last > 0
}

function endpointInsideGroup(edge: ResolvedEdge, bounds: Bounds): boolean {
  const from = edge.fromPort.absolutePosition
  const to = edge.toPort.absolutePosition
  const contains = (point: RoutePoint) =>
    point.x >= bounds.x &&
    point.x <= bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y <= bounds.y + bounds.height
  return contains(from) || contains(to)
}

/** Approximate the renderer's port-anchored bezier with N samples. */
function sampleBezier(edge: ResolvedEdge): Array<{ x: number; y: number }> {
  const [fp, c1, c2, tp] = bezierCurvePoints(
    { ...edge.fromPort, lateralOffset: edge.fromLateralOffset },
    { ...edge.toPort, lateralOffset: edge.toLateralOffset },
  )
  const out: Array<{ x: number; y: number }> = []
  for (let i = 0; i <= DETOUR_SAMPLES; i++) {
    const t = i / DETOUR_SAMPLES
    const mt = 1 - t
    out.push({
      x: mt ** 3 * fp.x + 3 * mt ** 2 * t * c1.x + 3 * mt * t ** 2 * c2.x + t ** 3 * tp.x,
      y: mt ** 3 * fp.y + 3 * mt ** 2 * t * c1.y + 3 * mt * t ** 2 * c2.y + t ** 3 * tp.y,
    })
  }
  return out
}

/** Point-in-rectangle test (strict — touching the edge doesn't count). */
function pointInRect(
  x: number,
  y: number,
  rect: { x: number; y: number; width: number; height: number },
): boolean {
  return x > rect.x && x < rect.x + rect.width && y > rect.y && y < rect.y + rect.height
}

/** Bounding box of a positioned node, or null if it has no position/size. */
function nodeBounds(node: Node): { x: number; y: number; width: number; height: number } | null {
  if (!node.position) return null
  const size = resolveNodeSize(node)
  return {
    x: node.position.x - size.width / 2,
    y: node.position.y - size.height / 2,
    width: size.width,
    height: size.height,
  }
}

/**
 * Bounds-merged union of obstacles that all sit in the same vertical
 * band as the bus source-to-trunk corridor. We treat a tight stack of
 * obstacles as one wider blocker so the deflection corridor lands
 * cleanly to one side of the whole cluster.
 */
function findBlockingObstacles(
  fromY: number,
  trunkY: number,
  sourceXMin: number,
  sourceXMax: number,
  exclude: Set<string>,
  subgraphs: Map<string, Subgraph>,
): Bounds | null {
  const yMin = Math.min(fromY, trunkY)
  const yMax = Math.max(fromY, trunkY)
  let merged: Bounds | null = null
  for (const [id, sg] of subgraphs) {
    if (exclude.has(id)) continue
    const b = sg.bounds
    if (!b) continue
    // y-band overlap with the bus's source-to-trunk corridor
    if (b.y + b.height <= yMin) continue
    if (b.y >= yMax) continue
    // x overlap with any source port column
    if (b.x + b.width <= sourceXMin) continue
    if (b.x >= sourceXMax) continue
    if (!merged) {
      merged = { x: b.x, y: b.y, width: b.width, height: b.height }
    } else {
      const left = Math.min(merged.x, b.x)
      const right = Math.max(merged.x + merged.width, b.x + b.width)
      const top = Math.min(merged.y, b.y)
      const bottom = Math.max(merged.y + merged.height, b.y + b.height)
      merged = { x: left, y: top, width: right - left, height: bottom - top }
    }
  }
  return merged
}

/**
 * Collect every subgraph that contains `nodeId` directly or
 * transitively, plus that node's parent chain. Used to mark a bus's
 * own source/target ancestors as non-obstacles — a child crossing
 * its own container is by definition not a routing problem.
 */
function collectAncestors(
  nodeId: string,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  out: Set<string>,
): void {
  let cur: string | undefined = nodes.get(nodeId)?.parent
  while (cur) {
    if (out.has(cur)) return
    out.add(cur)
    cur = subgraphs.get(cur)?.parent
  }
}

/**
 * Detect fan-out groups and convert them to bus routes (T-shaped
 * polylines sharing a horizontal backbone). Only edges whose source
 * port sits on the `bottom` (or `top`) of its node and whose targets
 * are co-planar enough to share a single backbone Y are eligible —
 * the router prefers to leave noisy edges as Bezier rather than
 * synthesise a misleading bus.
 */
function assignBusRoutes(
  edges: Map<string, ResolvedEdge>,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph> | undefined,
): void {
  // Group by source node + source port side. Children of the same
  // physical node naturally bus together; "side" prevents top-port
  // siblings from being lumped with bottom-port siblings (those
  // produce different fan directions).
  const groups = new Map<string, ResolvedEdge[]>()
  for (const edge of edges.values()) {
    const side = edge.fromPort.side
    if (side !== 'top' && side !== 'bottom') continue
    const key = `${edge.fromNodeId}|${side}`
    const list = groups.get(key)
    if (list) list.push(edge)
    else groups.set(key, [edge])
  }
  for (const group of groups.values()) {
    if (group.length < BUS_MIN_GROUP_SIZE) continue

    // Bus only when source and EVERY target sit in the same parent
    // container. A T-shaped backbone is the right abstraction for
    // "switch fans out to its APs inside the same room"; it's the
    // wrong abstraction for "core switch fans out to subgraphs
    // across the building" — those should render as individual
    // curves so the eye can follow each wire to its destination.
    // Mixed-parent fan-outs fall through to the bezier+lane-offset
    // path.
    const sourceNode = nodes.get(group[0]?.fromNodeId ?? '')
    const sourceParent = sourceNode?.parent ?? null
    const allSameParent = group.every((e) => {
      const targetNode = nodes.get(e.toNodeId)
      return (targetNode?.parent ?? null) === sourceParent
    })
    if (!allSameParent) continue

    const side = group[0]?.fromPort.side as 'top' | 'bottom'
    const fromY = group[0]?.fromPort.absolutePosition.y ?? 0
    const targetYs = group.map((e) => e.toPort.absolutePosition.y)
    const minTargetY = Math.min(...targetYs)
    const maxTargetY = Math.max(...targetYs)
    if (maxTargetY - minTargetY > BUS_MAX_TARGET_Y_SPREAD) continue

    // Trunk runs just before the target row (not just below the
    // source). Putting the trunk near the targets means each branch
    // is short and only the *single* source-to-trunk leg traverses
    // the rows in between; the alternative (trunk near source) gives
    // every branch its own long vertical run, each of which would
    // cross any intervening row of nodes/subgraphs separately.
    const outwardSign = side === 'bottom' ? 1 : -1
    const targetY = side === 'bottom' ? minTargetY : maxTargetY
    const trunkY =
      side === 'bottom'
        ? Math.max(fromY + BUS_TRUNK_DROP, targetY - BUS_TRUNK_DROP / 2)
        : Math.min(fromY - BUS_TRUNK_DROP, targetY + BUS_TRUNK_DROP / 2)

    // Sanity: trunk must lie between source and target on the
    // outward axis. If it doesn't (degenerate or inverted layout) we
    // refuse to bus the group.
    if ((trunkY - fromY) * outwardSign <= 0) continue
    if ((targetY - trunkY) * outwardSign <= 0) continue

    // Branch order along the trunk follows the target x ordering;
    // tie-break by edge id so the assignment is deterministic.
    const sorted = [...group].sort(
      (a, b) =>
        a.toPort.absolutePosition.x - b.toPort.absolutePosition.x || a.id.localeCompare(b.id),
    )

    const busId = `bus:${group[0]?.fromNodeId ?? 'unknown'}:${side}:${sorted[0]?.id ?? 'x'}`

    // Obstacle-aware deflection. The default bus shape drops each
    // source port straight down to the trunk; when that vertical run
    // would punch through an intervening subgraph (e.g. a row of
    // siblings sitting between the source's row and the target's
    // row), we re-shape the source-to-trunk leg as an L: jog out to
    // a corridor that runs to one side of the obstacle, then descend
    // through that corridor before joining the trunk. All branches
    // share the same corridor so the visual still reads as one bus.
    const sourceXs = sorted.map((e) => e.fromPort.absolutePosition.x)
    const sourceXMin = Math.min(...sourceXs)
    const sourceXMax = Math.max(...sourceXs)
    let corridor: { baseX: number; baseJogY: number; goLeft: boolean } | null = null
    if (subgraphs && subgraphs.size > 0) {
      const exclude = new Set<string>()
      const sourceNodeId = group[0]?.fromNodeId
      if (sourceNodeId) collectAncestors(sourceNodeId, nodes, subgraphs, exclude)
      for (const e of sorted) collectAncestors(e.toNodeId, nodes, subgraphs, exclude)
      const blocker = findBlockingObstacles(
        fromY,
        trunkY,
        sourceXMin,
        sourceXMax,
        exclude,
        subgraphs,
      )
      if (blocker) {
        const targetXs = sorted.map((e) => e.toPort.absolutePosition.x)
        const targetCentroid = targetXs.reduce((a, b) => a + b, 0) / targetXs.length
        const blockerCenter = blocker.x + blocker.width / 2
        // Pick the side that keeps the corridor on the same side as
        // the bulk of the targets — avoids the trunk doubling back
        // across the obstacle after we deflect.
        const goLeft = targetCentroid < blockerCenter
        const corridorX = goLeft
          ? blocker.x - OBSTACLE_CORRIDOR_MARGIN
          : blocker.x + blocker.width + OBSTACLE_CORRIDOR_MARGIN
        const jogY =
          side === 'bottom'
            ? blocker.y - OBSTACLE_JOG_MARGIN
            : blocker.y + blocker.height + OBSTACLE_JOG_MARGIN
        // Sanity: jog row must lie between source and obstacle on
        // the outward axis. If the source already sits past the
        // obstacle's near edge (unlikely but possible with deeply
        // nested layouts) the L-shape would invert — fall back to
        // the straight bus rather than draw a bad route.
        const jogValid = side === 'bottom' ? jogY > fromY : jogY < fromY
        if (jogValid) corridor = { baseX: corridorX, baseJogY: jogY, goLeft }
      }
    }

    const N = sorted.length
    for (const [i, edge] of sorted.entries()) {
      const source = edge.fromPort.absolutePosition
      const target = edge.toPort.absolutePosition
      // Branch-specific trunk Y so the N polylines don't all
      // overlap on the same horizontal segment. Branches stride
      // outward from the base trunk by BUS_TRUNK_LANE_STRIDE.
      // Order along the stride follows branch index (== target-
      // x order), so the leftmost target gets the trunk lane
      // furthest from the target row and the rightmost target
      // gets the lane closest to the targets — keeps the lanes
      // monotonic and avoids crossings.
      const branchTrunkY = trunkY - outwardSign * (N - 1 - i) * BUS_TRUNK_LANE_STRIDE
      let points: { x: number; y: number }[]
      if (corridor) {
        // Per-branch lanes. Lane 0 = leftmost target → corridor lane
        // *furthest* from the obstacle (outermost); lane N-1 = closest
        // target → corridor lane just outside the obstacle. The jog
        // row strides in the matching direction so each branch's
        // horizontal jog sits above the next branch's vertical
        // corridor — no two segments share coordinates, no
        // crossings between lanes.
        const corridorSign = corridor.goLeft ? -1 : 1
        const corridorX = corridor.baseX + corridorSign * (N - 1 - i) * CORRIDOR_LANE_STRIDE
        const jogY = corridor.baseJogY - outwardSign * (N - 1 - i) * JOG_LANE_STRIDE
        points = [
          { x: source.x, y: source.y },
          { x: source.x, y: jogY },
          { x: corridorX, y: jogY },
          { x: corridorX, y: branchTrunkY },
          { x: target.x, y: branchTrunkY },
          { x: target.x, y: target.y },
        ]
      } else {
        points = [
          { x: source.x, y: source.y },
          { x: source.x, y: branchTrunkY },
          { x: target.x, y: branchTrunkY },
          { x: target.x, y: target.y },
        ]
      }
      edge.route = {
        kind: 'bus',
        busId,
        branchIndex: i,
        branchCount: sorted.length,
        points,
      }
      // Bus routes already handle the per-branch fan-out; lane offset
      // on the source side would visually fight with the trunk attach
      // points, so we strip any prior assignment.
      edge.fromLateralOffset = undefined
    }
  }
}

/**
 * Assign `fromLateralOffset` / `toLateralOffset` to every edge whose
 * source or target port is shared with at least one other edge. The
 * offsets centre the fan on the port (lane indices symmetric around
 * 0) so the visual centroid is unchanged.
 */
function assignLaneOffsets(edges: Map<string, ResolvedEdge>): void {
  const fromGroups = new Map<string, ResolvedEdge[]>()
  const toGroups = new Map<string, ResolvedEdge[]>()
  for (const edge of edges.values()) {
    // Bus-routed edges already orchestrate their own per-branch
    // fan-out via the trunk; layering another lateral shift on top
    // would only fight with the polyline attach points.
    if (edge.route?.kind === 'bus') continue
    const fromList = fromGroups.get(edge.fromPortId)
    if (fromList) fromList.push(edge)
    else fromGroups.set(edge.fromPortId, [edge])
    const toList = toGroups.get(edge.toPortId)
    if (toList) toList.push(edge)
    else toGroups.set(edge.toPortId, [edge])
  }
  for (const group of fromGroups.values()) {
    if (group.length < 2) continue
    // Sort along the port's lateral axis using the peer (target)
    // position as the comparator. Lanes then fan out in the same
    // order as the targets they connect to, so no two lanes cross
    // each other inside the fan region.
    sortByLateralOrder(
      group,
      (edge) => edge.fromPort,
      (edge) => edge.toPort.absolutePosition,
    )
    const stride = pickStride(group.length)
    for (const [i, edge] of group.entries()) {
      const side = edge.fromPort.side
      const sign = side === 'top' || side === 'right' ? -1 : 1
      edge.fromLateralOffset = (i - (group.length - 1) / 2) * stride * sign
    }
  }
  for (const group of toGroups.values()) {
    if (group.length < 2) continue
    sortByLateralOrder(
      group,
      (edge) => edge.toPort,
      (edge) => edge.fromPort.absolutePosition,
    )
    const stride = pickStride(group.length)
    for (const [i, edge] of group.entries()) {
      const side = edge.toPort.side
      const sign = side === 'top' || side === 'right' ? -1 : 1
      edge.toLateralOffset = (i - (group.length - 1) / 2) * stride * sign
    }
  }
}

/** Shrink `LANE_STRIDE` when the group is wide enough that the full fan would exceed the cap. */
function pickStride(n: number): number {
  if (n <= 1) return 0
  const halfWidth = ((n - 1) / 2) * LANE_STRIDE
  if (halfWidth <= LANE_MAX_HALF_WIDTH) return LANE_STRIDE
  return (LANE_MAX_HALF_WIDTH * 2) / (n - 1)
}

function sortByLateralOrder(
  group: ResolvedEdge[],
  portOf: (edge: ResolvedEdge) => ResolvedPort,
  peerPosOf: (edge: ResolvedEdge) => { x: number; y: number },
): void {
  // For top / bottom ports the lateral axis is x; for left / right
  // it's y. Tie-break by edge id for determinism (same peer
  // coordinate happens when two edges target ports on the same
  // node aligned along the lateral axis).
  const side = portOf(group[0] as ResolvedEdge).side
  const lateralKey: (e: ResolvedEdge) => number =
    side === 'top' || side === 'bottom' ? (e) => peerPosOf(e).x : (e) => peerPosOf(e).y
  group.sort((a, b) => lateralKey(a) - lateralKey(b) || a.id.localeCompare(b.id))
}
