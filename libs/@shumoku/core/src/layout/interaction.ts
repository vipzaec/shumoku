// Copyright (C) 2026-present Akitoshi Saeki
// SPDX-License-Identifier: AGPL-3.0-only
// For commercial licensing, contact: contact@shumoku.dev

/**
 * Interactive layout operations
 *
 * Logic for runtime node manipulation:
 * - Collision detection between nodes
 * - Node move with port tracking and edge re-routing
 */

import { newId } from '../ids.js'
import type { BlockSpacing, Link, NetworkGraph, Node, NodePort, Subgraph } from '../models/types.js'
import { createEngine, resolveNodeSize } from './engine/index.js'
import { portBox, portLabelBox } from './port-geometry.js'
import type { ResolvedEdge, ResolvedPort } from './resolved-types.js'
import { routeEdges } from './route-edges.js'

/** Minimum gap between nodes during collision resolution */
const DEFAULT_NODE_GAP = 8

function spacedRect(
  rect: { x: number; y: number; w: number; h: number },
  spacing?: BlockSpacing,
): { x: number; y: number; w: number; h: number } {
  const left = Math.max(0, spacing?.left ?? 0)
  const right = Math.max(0, spacing?.right ?? 0)
  const top = Math.max(0, spacing?.top ?? 0)
  const bottom = Math.max(0, spacing?.bottom ?? 0)
  return {
    x: rect.x + (right - left) / 2,
    y: rect.y + (bottom - top) / 2,
    w: rect.w + left + right,
    h: rect.h + top + bottom,
  }
}

function unspacePosition(
  position: { x: number; y: number },
  spacing?: BlockSpacing,
): { x: number; y: number } {
  return {
    x: position.x - (Math.max(0, spacing?.right ?? 0) - Math.max(0, spacing?.left ?? 0)) / 2,
    y: position.y - (Math.max(0, spacing?.bottom ?? 0) - Math.max(0, spacing?.top ?? 0)) / 2,
  }
}

/**
 * Process-wide engine used for the free helpers below
 * (nodesOverlap / resolvePosition / collectObstacles / etc.).
 * Callers that hold their own engine can use its methods
 * (engine.tryPlace / engine.resolvePosition /
 * engine.resolveAgainstObstacles) instead.
 */
let _engine: ReturnType<typeof createEngine> | null = null
function defaultEngine() {
  if (!_engine) _engine = createEngine()
  return _engine
}

/**
 * Check if two centre-based rectangles overlap with a gap.
 * Free function for callers that want to do their own
 * collision math; the engine's `tryPlace` is preferred for
 * full placement validation.
 */
export function nodesOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
  gap = DEFAULT_NODE_GAP,
): boolean {
  // Same predicate the engine uses internally for
  // resolveAgainstObstacles.
  return (
    a.x - a.w / 2 - gap < b.x + b.w / 2 &&
    a.x + a.w / 2 + gap > b.x - b.w / 2 &&
    a.y - a.h / 2 - gap < b.y + b.h / 2 &&
    a.y + a.h / 2 + gap > b.y - b.h / 2
  )
}

/**
 * Collect all obstacles as centre-based rects, excluding
 * entities related to `excludeId`. Both nodes and subgraphs
 * are treated as rectangles.
 */
export function collectObstacles(
  excludeId: string,
  excludeParent: string | undefined,
  nodes: Map<string, Node>,
  subgraphs?: Map<string, Subgraph>,
): { x: number; y: number; w: number; h: number }[] {
  const obstacles: { x: number; y: number; w: number; h: number }[] = []

  for (const [nid, n] of nodes) {
    if (nid === excludeId) continue
    if (n.metadata?.['presentationRole'] === 'subgraph-boundary-port') continue
    if (!n.position) continue
    const size = resolveNodeSize(n)
    obstacles.push(
      spacedRect(
        { x: n.position.x, y: n.position.y, w: size.width, h: size.height },
        n.style?.outerSpacing,
      ),
    )
  }

  if (subgraphs) {
    for (const [sgId, sg] of subgraphs) {
      if (sgId === excludeId) continue
      if (!sg.bounds) continue
      if (excludeParent && isChildOf(excludeParent, sgId, subgraphs)) continue
      obstacles.push(spacedRect(boundsToRect(sg.bounds), sg.style?.outerSpacing))
    }
  }

  return obstacles
}

/** Placement and movement collide only with peers at the same hierarchy level. */
export function collectPeerObstacles(
  excludeId: string,
  parent: string | undefined,
  nodes: Map<string, Node>,
  subgraphs?: Map<string, Subgraph>,
): { x: number; y: number; w: number; h: number }[] {
  const obstacles: { x: number; y: number; w: number; h: number }[] = []
  for (const peer of nodes.values()) {
    if (
      peer.id === excludeId ||
      peer.parent !== parent ||
      peer.metadata?.['presentationRole'] === 'subgraph-boundary-port' ||
      !peer.position
    )
      continue
    const size = resolveNodeSize(peer)
    obstacles.push(
      spacedRect(
        { x: peer.position.x, y: peer.position.y, w: size.width, h: size.height },
        peer.style?.outerSpacing,
      ),
    )
  }
  for (const group of subgraphs?.values() ?? []) {
    if (group.id === excludeId || group.parent !== parent || !group.bounds) continue
    obstacles.push(spacedRect(boundsToRect(group.bounds), group.style?.outerSpacing))
  }
  return obstacles
}

/**
 * Resolve position of any rectangle against all obstacles
 * (nodes + subgraphs). Delegates to the engine's geometric
 * solver so editor / renderer / layout all use the same
 * collision rules.
 */
export function resolvePosition(
  rect: { x: number; y: number; w: number; h: number },
  obstacles: { x: number; y: number; w: number; h: number }[],
  gap = DEFAULT_NODE_GAP,
): { x: number; y: number } {
  return defaultEngine().resolveAgainstObstacles(rect, obstacles, gap)
}

/**
 * Resolve a node's position against all other entities.
 * Wrapper around `resolvePosition` for the legacy id-based
 * API.
 */
export function resolveNodePosition(
  id: string,
  x: number,
  y: number,
  nodes: Map<string, Node>,
  gap = DEFAULT_NODE_GAP,
  subgraphs?: Map<string, Subgraph>,
): { x: number; y: number } {
  const node = nodes.get(id)
  if (!node) return { x, y }
  const size = resolveNodeSize(node)
  const obstacles = collectPeerObstacles(id, node.parent, nodes, subgraphs)
  const spaced = spacedRect({ x, y, w: size.width, h: size.height }, node.style?.outerSpacing)
  return unspacePosition(resolvePosition(spaced, obstacles, gap), node.style?.outerSpacing)
}

/**
 * **Geometric** placement for a single unpositioned node: find the
 * point nearest `initial` that doesn't overlap a peer node or subgraph
 * at the same hierarchy level. The graph's link structure is deliberately
 * ignored — this is the primitive for "drop the node exactly where the user clicked",
 * "paste at cursor", "convert BOM item to diagram node at the canvas
 * edge", i.e. user-driven placement where the surrounding topology
 * should not influence the outcome.
 *
 * For **structural** placement (re-layout based on link flow, pin a
 * set of nodes, arrange a selection), use `layoutNetwork` with its
 * `fixed` / `hints` options instead. The two APIs stay separate
 * because their intents differ: `placeNode` is O(existing obstacles)
 * geometry, `layoutNetwork` is a full Sugiyama run.
 */
export function placeNode(
  node: Node,
  graph: { nodes: Map<string, Node>; subgraphs?: Map<string, Subgraph> },
  initial: { x: number; y: number },
  gap = DEFAULT_NODE_GAP,
): { x: number; y: number } {
  const size = resolveNodeSize(node)
  const obstacles = collectPeerObstacles(node.id, node.parent, graph.nodes, graph.subgraphs)
  const spaced = spacedRect(
    { x: initial.x, y: initial.y, w: size.width, h: size.height },
    node.style?.outerSpacing,
  )
  return unspacePosition(resolvePosition(spaced, obstacles, gap), node.style?.outerSpacing)
}

/** Check if parentId is sgId or a descendant of sgId */
function isChildOf(
  parentId: string | undefined,
  sgId: string,
  subgraphs: Map<string, Subgraph>,
): boolean {
  let current = parentId
  const visited = new Set<string>()
  while (current) {
    if (current === sgId) return true
    if (visited.has(current)) return false
    visited.add(current)
    const sg = subgraphs.get(current)
    current = sg?.parent
  }
  return false
}

/**
 * Move a node and update the layout reactively:
 * 1. Resolve collisions
 * 2. Update node position
 * 3. Update port positions (sticky to node)
 * 4. Re-route edges (port-anchored ResolvedEdge; renderer draws Bezier from ports)
 *
 * Returns a new partial layout with updated nodes, ports, and edges.
 */
/** Padding inside subgraph bounds around child nodes */
const SUBGRAPH_PADDING = 20
const SUBGRAPH_LABEL_HEIGHT = 28

/**
 * A port on a nested container's outline is outside that container by design,
 * but its label still needs room inside every enclosing container. Grow only
 * those ancestor hulls; moving their child blocks would discard manual layout.
 */
export function protectNestedBoundaryPortLabels(
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  ports: Map<string, ResolvedPort>,
  affectedGroupIds?: ReadonlySet<string>,
): void {
  const depth = (id: string): number => {
    let count = 0
    let current = subgraphs.get(id)?.parent
    const seen = new Set([id])
    while (current && !seen.has(current)) {
      seen.add(current)
      count++
      current = subgraphs.get(current)?.parent
    }
    return count
  }
  const groups = [...subgraphs.keys()].sort((a, b) => depth(b) - depth(a))
  for (const groupId of groups) {
    if (affectedGroupIds && !affectedGroupIds.has(groupId)) continue
    const group = subgraphs.get(groupId)
    if (!group?.bounds) continue
    let x = group.bounds.x
    let y = group.bounds.y
    let right = x + group.bounds.width
    let bottom = y + group.bounds.height
    for (const port of ports.values()) {
      const owner = nodes.get(port.nodeId)
      if (owner?.metadata?.['presentationRole'] !== 'subgraph-boundary-port') continue
      let current = owner.parent
      const seen = new Set<string>()
      while (current && current !== groupId && !seen.has(current)) {
        seen.add(current)
        current = subgraphs.get(current)?.parent
      }
      if (current !== groupId || owner.parent === groupId) continue
      for (const box of [portBox(port), portLabelBox(port)]) {
        if (!box) continue
        x = Math.min(x, box.x - SUBGRAPH_PADDING)
        y = Math.min(y, box.y - SUBGRAPH_PADDING - SUBGRAPH_LABEL_HEIGHT)
        right = Math.max(right, box.x + box.width + SUBGRAPH_PADDING)
        bottom = Math.max(bottom, box.y + box.height + SUBGRAPH_PADDING)
      }
    }
    if (
      x === group.bounds.x &&
      y === group.bounds.y &&
      right === group.bounds.x + group.bounds.width &&
      bottom === group.bounds.y + group.bounds.height
    )
      continue
    subgraphs.set(groupId, { ...group, bounds: { x, y, width: right - x, height: bottom - y } })
    // Its own interface markers must follow the newly enlarged outline.
    for (const [nodeId, node] of nodes) {
      if (
        node.parent !== groupId ||
        node.metadata?.['presentationRole'] !== 'subgraph-boundary-port'
      )
        continue
      let firstPoint: { x: number; y: number } | undefined
      for (const [portId, port] of ports) {
        if (port.nodeId !== nodeId) continue
        const modelPort = node.ports?.find((candidate) => `${nodeId}:${candidate.id}` === portId)
        const side = modelPort?.placement?.side ?? port.side
        const offset = Math.max(0.08, Math.min(0.92, modelPort?.placement?.offset ?? 0.5))
        const point = {
          x: side === 'left' ? x : side === 'right' ? right : x + (right - x) * offset,
          y: side === 'top' ? y : side === 'bottom' ? bottom : y + (bottom - y) * offset,
        }
        firstPoint ??= point
        ports.set(portId, { ...port, absolutePosition: point, side })
      }
      if (firstPoint) nodes.set(nodeId, { ...node, position: firstPoint })
    }
  }
}

/** Convert bounds (top-left based) to center-based rect for collision detection */
function boundsToRect(b: { x: number; y: number; width: number; height: number }) {
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height }
}

/** Shift all nodes, ports, and child subgraphs within a subgraph by (dx, dy) */
function shiftContents(
  sgId: string,
  dx: number,
  dy: number,
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  ports: Map<string, ResolvedPort>,
): void {
  for (const [nodeId, node] of nodes) {
    if (node.parent !== sgId) continue
    if (!node.position) continue
    nodes.set(nodeId, { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } })
    for (const [portId, port] of ports) {
      if (port.nodeId !== nodeId) continue
      ports.set(portId, {
        ...port,
        absolutePosition: { x: port.absolutePosition.x + dx, y: port.absolutePosition.y + dy },
      })
    }
  }
  for (const [childId, child] of subgraphs) {
    if (child.parent !== sgId) continue
    if (!child.bounds) continue
    subgraphs.set(childId, {
      ...child,
      bounds: { ...child.bounds, x: child.bounds.x + dx, y: child.bounds.y + dy },
    })
    shiftContents(childId, dx, dy, nodes, subgraphs, ports)
  }
}

/**
 * Rebalance the entire layout after any mutation.
 * Uniform algorithm:
 *   1. Recompute subgraph bounds (bottom-up, deepest first)
 *   2. Resolve subgraph vs subgraph sibling collisions
 *   3. Resolve subgraph vs free node collisions (push nodes away)
 */
export function rebalanceSubgraphs(
  nodes: Map<string, Node>,
  subgraphs: Map<string, Subgraph>,
  ports: Map<string, ResolvedPort>,
  opts: {
    subgraphPadding?: number
    subgraphLabelHeight?: number
    /** Layout direction retained for API compatibility. */
    direction?: 'TB' | 'BT' | 'LR' | 'RL'
    /** Keep manually placed peers fixed while updating container hulls and boundary ports. */
    preservePositions?: boolean
    /** Recompute only the edited container and its ancestors during a drag. */
    affectedGroupIds?: ReadonlySet<string>
  } = {},
): void {
  const padding = opts.subgraphPadding ?? SUBGRAPH_PADDING
  const labelHeight = opts.subgraphLabelHeight ?? SUBGRAPH_LABEL_HEIGHT
  // Build depth map
  const depthOf = (sgId: string, visited = new Set<string>()): number => {
    if (visited.has(sgId)) return 0
    visited.add(sgId)
    const sg = subgraphs.get(sgId)
    if (!sg?.parent) return 0
    return 1 + depthOf(sg.parent, visited)
  }

  // Sort subgraphs deepest-first
  const sorted = [...subgraphs.keys()].sort((a, b) => depthOf(b) - depthOf(a))

  /**
   * Bottom-up hull recompute: each subgraph's bounds are the
   * tight bbox of its positioned children + padding + a label
   * band offset placed per `direction`. Factored out so we can
   * run it once initially and again after pass 3 in case
   * pushing free nodes shifted any subgraph's children.
   */
  const recomputeHulls = () => {
    for (const sgId of sorted) {
      if (opts.affectedGroupIds && !opts.affectedGroupIds.has(sgId)) continue
      const sg = subgraphs.get(sgId)
      if (!sg) continue

      let minX = Number.POSITIVE_INFINITY
      let minY = Number.POSITIVE_INFINITY
      let maxX = Number.NEGATIVE_INFINITY
      let maxY = Number.NEGATIVE_INFINITY
      let hasChildren = false

      for (const n of nodes.values()) {
        if (n.parent !== sgId) continue
        if (n.metadata?.['presentationRole'] === 'subgraph-boundary-port') continue
        if (!n.position) continue
        hasChildren = true
        const size = resolveNodeSize(n)
        const hw = size.width / 2
        const hh = size.height / 2
        const spacing = n.style?.outerSpacing
        minX = Math.min(minX, n.position.x - hw - Math.max(0, spacing?.left ?? 0))
        minY = Math.min(minY, n.position.y - hh - Math.max(0, spacing?.top ?? 0))
        maxX = Math.max(maxX, n.position.x + hw + Math.max(0, spacing?.right ?? 0))
        maxY = Math.max(maxY, n.position.y + hh + Math.max(0, spacing?.bottom ?? 0))
        // A port label belongs to the node and must remain inside the same
        // container. Include its real rendered box in the hull calculation.
        for (const port of ports.values()) {
          if (port.nodeId !== n.id) continue
          const box = portLabelBox(port)
          if (!box) continue
          minX = Math.min(minX, box.x)
          minY = Math.min(minY, box.y)
          maxX = Math.max(maxX, box.x + box.width)
          maxY = Math.max(maxY, box.y + box.height)
        }
      }
      for (const child of subgraphs.values()) {
        if (child.parent !== sgId) continue
        if (!child.bounds) continue
        hasChildren = true
        const spacing = child.style?.outerSpacing
        minX = Math.min(minX, child.bounds.x - Math.max(0, spacing?.left ?? 0))
        minY = Math.min(minY, child.bounds.y - Math.max(0, spacing?.top ?? 0))
        maxX = Math.max(
          maxX,
          child.bounds.x + child.bounds.width + Math.max(0, spacing?.right ?? 0),
        )
        maxY = Math.max(
          maxY,
          child.bounds.y + child.bounds.height + Math.max(0, spacing?.bottom ?? 0),
        )
      }

      if (!hasChildren) continue

      // The SVG renderer always paints a subgraph title along the top edge,
      // regardless of the child-flow direction. Reserve the title band there
      // as well, otherwise LR/RL groups let their first child overlap it.
      const bounds = {
        x: minX - padding,
        y: minY - padding - labelHeight,
        width: maxX - minX + padding * 2,
        height: maxY - minY + padding * 2 + labelHeight,
      }
      if (opts.preservePositions && sg.bounds) {
        // Dragging one child may enlarge its parent, but it must not shrink
        // or shift a manually sized container elsewhere in the diagram.
        const x = Math.min(bounds.x, sg.bounds.x)
        const y = Math.min(bounds.y, sg.bounds.y)
        const right = Math.max(bounds.x + bounds.width, sg.bounds.x + sg.bounds.width)
        const bottom = Math.max(bounds.y + bounds.height, sg.bounds.y + sg.bounds.height)
        subgraphs.set(sgId, {
          ...sg,
          bounds: { x, y, width: right - x, height: bottom - y },
        })
      } else {
        subgraphs.set(sgId, { ...sg, bounds })
      }
    }
  }

  /**
   * Sibling-subgraph collision pass. Shallowest-first so a
   * shift at level N propagates correctly to deeper checks.
   * Returns true iff anything moved.
   */
  const resolveSiblingCollisions = (): boolean => {
    let moved = false
    for (const sgId of [...sorted].reverse()) {
      const sg = subgraphs.get(sgId)
      if (!sg?.bounds) continue
      const parentId = sg.parent

      for (const [otherId] of subgraphs) {
        if (otherId === sgId) continue
        const other = subgraphs.get(otherId)
        if (!other?.bounds || other.parent !== parentId) continue

        const a = spacedRect(boundsToRect(sg.bounds), sg.style?.outerSpacing)
        const b = spacedRect(boundsToRect(other.bounds), other.style?.outerSpacing)
        const resolved = defaultEngine().resolveAgainstObstacles(b, [a], DEFAULT_NODE_GAP)
        const dx = resolved.x - b.x
        const dy = resolved.y - b.y
        if (dx === 0 && dy === 0) continue

        subgraphs.set(otherId, {
          ...other,
          bounds: { ...other.bounds, x: other.bounds.x + dx, y: other.bounds.y + dy },
        })
        shiftContents(otherId, dx, dy, nodes, subgraphs, ports)
        moved = true
      }
    }
    return moved
  }

  /**
   * Push free nodes away from subgraphs they don't belong to.
   * Returns true iff anything moved.
   */
  const pushFreeNodes = (): boolean => {
    let moved = false
    for (const [nodeId, node] of nodes) {
      if (!node.position) continue
      if (node.metadata?.['presentationRole'] === 'subgraph-boundary-port') continue
      const size = resolveNodeSize(node)
      const obstacles = collectPeerObstacles(nodeId, node.parent, nodes, subgraphs)
      const spaced = spacedRect(
        { x: node.position.x, y: node.position.y, w: size.width, h: size.height },
        node.style?.outerSpacing,
      )
      const resolved = unspacePosition(resolvePosition(spaced, obstacles), node.style?.outerSpacing)
      if (resolved.x !== node.position.x || resolved.y !== node.position.y) {
        const dx = resolved.x - node.position.x
        const dy = resolved.y - node.position.y
        nodes.set(nodeId, { ...node, position: resolved })
        moved = true
        for (const [portId, port] of ports) {
          if (port.nodeId !== nodeId) continue
          ports.set(portId, {
            ...port,
            absolutePosition: {
              x: port.absolutePosition.x + dx,
              y: port.absolutePosition.y + dy,
            },
          })
        }
      }
    }
    return moved
  }

  // Iterate until the layout stabilises. Each round:
  //   1. recompute hulls (bottom-up)
  //   2. resolve subgraph sibling collisions
  //   3. push free nodes away from foreign subgraphs
  // Either mutation can invalidate the other (e.g. shifting a
  // deep child grows its parent, which may now collide with the
  // parent's own sibling). The cap is intentionally low — for
  // shumoku-typical nesting depth ≤3 the layout converges
  // within 2–3 rounds; anything beyond suggests pathological
  // input we'd rather degrade than spin on.
  if (!opts.preservePositions) {
    const MAX_ROUNDS = 5
    for (let round = 0; round < MAX_ROUNDS; round++) {
      recomputeHulls()
      const a = resolveSiblingCollisions()
      const b = pushFreeNodes()
      if (!a && !b) break
    }
  }
  // Final recompute so the hulls reflect the post-converge state.
  recomputeHulls()
  // Boundary connectors do not enlarge the VM container. Seat their single
  // shared port on its actual outline after the container has settled.
  for (const [nodeId, node] of nodes) {
    if (node.metadata?.['presentationRole'] !== 'subgraph-boundary-port' || !node.parent) continue
    const bounds = subgraphs.get(node.parent)?.bounds
    if (!bounds) continue
    const boundaryPort = node.ports?.[0]
    const side = boundaryPort?.placement?.side ?? 'left'
    const rawOffset = boundaryPort?.placement?.offset ?? 0.5
    const offset = Math.max(0.08, Math.min(0.92, rawOffset))
    const point = {
      x:
        side === 'left'
          ? bounds.x
          : side === 'right'
            ? bounds.x + bounds.width
            : bounds.x + bounds.width * offset,
      y:
        side === 'top'
          ? bounds.y
          : side === 'bottom'
            ? bounds.y + bounds.height
            : bounds.y + bounds.height * offset,
    }
    nodes.set(nodeId, { ...node, position: point })
    for (const [portId, port] of ports) {
      if (port.nodeId !== nodeId) continue
      ports.set(portId, { ...port, absolutePosition: point, side })
    }
  }
  protectNestedBoundaryPortLabels(nodes, subgraphs, ports, opts.affectedGroupIds)
}

function groupAndAncestors(id: string | undefined, subgraphs: Map<string, Subgraph>): Set<string> {
  const result = new Set<string>()
  let current = id
  while (current && !result.has(current)) {
    result.add(current)
    current = subgraphs.get(current)?.parent
  }
  return result
}

export async function moveNode(
  id: string,
  x: number,
  y: number,
  layout: {
    nodes: Map<string, Node>
    ports: Map<string, ResolvedPort>
    subgraphs?: Map<string, Subgraph>
  },
  links: Link[],
  gap = DEFAULT_NODE_GAP,
  routeFn = routeEdges,
  opts: { preview?: boolean } = {},
): Promise<{
  nodes: Map<string, Node>
  ports: Map<string, ResolvedPort>
  edges: Map<string, ResolvedEdge>
  subgraphs?: Map<string, Subgraph>
} | null> {
  const node = layout.nodes.get(id)
  if (!node?.position) return null

  // Only direct peers can block an interactive move. Other containers may
  // have oversized or overlapping hulls, but must never eject a child from
  // its own parent when the operator moves it by a few pixels.
  const size = resolveNodeSize(node)
  const spaced = spacedRect({ x, y, w: size.width, h: size.height }, node.style?.outerSpacing)
  const { x: finalX, y: finalY } = unspacePosition(
    resolvePosition(
      spaced,
      collectPeerObstacles(id, node.parent, layout.nodes, layout.subgraphs),
      gap,
    ),
    node.style?.outerSpacing,
  )

  const dx = finalX - node.position.x
  const dy = finalY - node.position.y
  if (dx === 0 && dy === 0) return null

  // 2. Update node position
  const newNodes = new Map(layout.nodes)
  newNodes.set(id, { ...node, position: { x: finalX, y: finalY } })

  // 3. Update port positions
  const newPorts = new Map(layout.ports)
  for (const [portId, port] of layout.ports) {
    if (port.nodeId !== id) continue
    newPorts.set(portId, {
      ...port,
      absolutePosition: {
        x: port.absolutePosition.x + dx,
        y: port.absolutePosition.y + dy,
      },
    })
  }

  // 4. Rebalance subgraphs: expand bounds + push siblings
  let newSubgraphs: Map<string, Subgraph> | undefined
  if (layout.subgraphs && !opts.preview) {
    newSubgraphs = new Map(layout.subgraphs)
    rebalanceSubgraphs(newNodes, newSubgraphs, newPorts, {
      preservePositions: true,
      affectedGroupIds: groupAndAncestors(node.parent, newSubgraphs),
    })
  }

  // 5. Re-route edges
  const edges = await routeFn(newNodes, newPorts, links, newSubgraphs)

  return { nodes: newNodes, ports: newPorts, edges, subgraphs: newSubgraphs }
}

/**
 * Move an entire subgraph (bounds + all contents) by delta from its current position.
 * Resolves sibling collisions after the move.
 */
export async function moveSubgraph(
  sgId: string,
  x: number,
  y: number,
  layout: {
    nodes: Map<string, Node>
    ports: Map<string, ResolvedPort>
    subgraphs: Map<string, Subgraph>
  },
  links: Link[],
  routeFn = routeEdges,
  opts: { preview?: boolean } = {},
): Promise<{
  nodes: Map<string, Node>
  ports: Map<string, ResolvedPort>
  edges: Map<string, ResolvedEdge>
  subgraphs: Map<string, Subgraph>
} | null> {
  const sg = layout.subgraphs.get(sgId)
  if (!sg?.bounds) return null

  const dx = x - sg.bounds.x
  const dy = y - sg.bounds.y
  if (dx === 0 && dy === 0) return null

  const newNodes = new Map(layout.nodes)
  const newPorts = new Map(layout.ports)
  const newSubgraphs = new Map(layout.subgraphs)

  // Shift the subgraph bounds
  newSubgraphs.set(sgId, { ...sg, bounds: { ...sg.bounds, x, y } })

  // Shift all contents
  shiftContents(sgId, dx, dy, newNodes, newSubgraphs, newPorts)

  // Resolve sibling collisions at this level and above
  if (!opts.preview)
    rebalanceSubgraphs(newNodes, newSubgraphs, newPorts, {
      preservePositions: true,
      affectedGroupIds: groupAndAncestors(sgId, newSubgraphs),
    })

  // Re-route edges
  const edges = await routeFn(newNodes, newPorts, links, newSubgraphs)

  return { nodes: newNodes, ports: newPorts, edges, subgraphs: newSubgraphs }
}

// ============================================================================
// Link operations
// ============================================================================

/**
 * Check if a link already exists between two ports.
 */
export function linkExists(
  links: Link[],
  fromNodeId: string,
  fromPort: string,
  toNodeId: string,
  toPort: string,
): boolean {
  return links.some((link) => {
    const { from, to } = link
    // Check both directions
    return (
      (from.node === fromNodeId &&
        from.port === fromPort &&
        to.node === toNodeId &&
        to.port === toPort) ||
      (from.node === toNodeId &&
        from.port === toPort &&
        to.node === fromNodeId &&
        to.port === fromPort)
    )
  })
}

/**
 * Whether the given port already appears as an endpoint of any link.
 *
 * A physical port models one cable termination, so it can host at most
 * one link at a time. Callers use this to reject attempts to wire a
 * second link onto an already-connected port — `linkExists` only
 * catches exact-duplicate links, which isn't enough for the "1 port =
 * 1 link" invariant.
 */
export function isPortLinked(links: Link[], nodeId: string, portId: string): boolean {
  return links.some(
    ({ from, to }) =>
      (from.node === nodeId && from.port === portId) || (to.node === nodeId && to.port === portId),
  )
}

/**
 * Add a link between two ports (existing or new).
 *
 * If fromPortId/toPortId refer to existing ports, use them.
 * If toTarget is a nodeId (no port), create a new port on that node.
 *
 * Returns the updated graph with the new link, or null if invalid.
 */
export function addLink(
  graph: NetworkGraph,
  fromPortId: string,
  toPortId: string,
): NetworkGraph | null {
  // Parse "nodeId:portName"
  const fromParts = fromPortId.split(':')
  const toParts = toPortId.split(':')
  if (fromParts.length < 2 || toParts.length < 2) return null

  const fromNode = fromParts[0]
  const fromPort = fromParts.slice(1).join(':')
  const toNode = toParts[0]
  const toPort = toParts.slice(1).join(':')

  if (!fromNode || !fromPort || !toNode || !toPort) return null

  // Don't link same node
  if (fromNode === toNode) return null

  // Check duplicate
  if (linkExists(graph.links, fromNode, fromPort, toNode, toPort)) return null

  const newLink: Link = {
    id: `link-${Date.now()}`,
    from: { node: fromNode, port: fromPort },
    to: { node: toNode, port: toPort },
  }

  return {
    ...graph,
    links: [...graph.links, newLink],
  }
}

// ============================================================================
// Port operations
// ============================================================================

type Side = 'top' | 'bottom' | 'left' | 'right'

/** Default port size */
const PORT_SIZE = 8

/**
 * Determine which side of a node was clicked based on click position.
 */
export function detectClickSide(
  clickX: number,
  clickY: number,
  node: Node & { position: { x: number; y: number } },
): Side {
  const size = resolveNodeSize(node)
  const cx = node.position.x
  const cy = node.position.y
  const hw = size.width / 2
  const hh = size.height / 2

  // Distance to each edge
  const dTop = Math.abs(clickY - (cy - hh))
  const dBottom = Math.abs(clickY - (cy + hh))
  const dLeft = Math.abs(clickX - (cx - hw))
  const dRight = Math.abs(clickX - (cx + hw))

  const min = Math.min(dTop, dBottom, dLeft, dRight)
  if (min === dTop) return 'top'
  if (min === dBottom) return 'bottom'
  if (min === dLeft) return 'left'
  return 'right'
}

/** Minimum spacing between ports on an edge */
const PORT_SPACING = 24

/**
 * Count ports per side for a node.
 */
function countPortsPerSide(nodeId: string, ports: Map<string, ResolvedPort>): Record<Side, number> {
  const counts: Record<Side, number> = { top: 0, bottom: 0, left: 0, right: 0 }
  for (const port of ports.values()) {
    if (port.nodeId === nodeId && port.side) counts[port.side]++
  }
  return counts
}

/**
 * Compute the minimum node size based on port counts.
 * Width must fit max(top, bottom) ports, height must fit max(left, right) ports.
 */
function computeMinSize(
  counts: Record<Side, number>,
  baseSize: { width: number; height: number },
): { width: number; height: number } {
  const hPorts = Math.max(counts.top, counts.bottom)
  const vPorts = Math.max(counts.left, counts.right)
  return {
    width: Math.max(baseSize.width, (hPorts + 1) * PORT_SPACING),
    height: Math.max(baseSize.height, (vPorts + 1) * PORT_SPACING),
  }
}

/**
 * Redistribute all ports on a given side of a node evenly along the edge.
 * Mutates the ports map in place.
 */
function redistributePorts(
  nodeId: string,
  side: Side,
  node: Node & { position: { x: number; y: number } },
  ports: Map<string, ResolvedPort>,
): void {
  const size = resolveNodeSize(node)
  const cx = node.position.x
  const cy = node.position.y
  const hw = size.width / 2
  const hh = size.height / 2

  const sidePorts: ResolvedPort[] = []
  for (const port of ports.values()) {
    if (port.nodeId === nodeId && port.side === side) sidePorts.push(port)
  }
  if (sidePorts.length === 0) return

  for (const [i, port] of sidePorts.entries()) {
    const ratio = (i + 1) / (sidePorts.length + 1)
    let ax: number
    let ay: number
    switch (side) {
      case 'top':
        ax = cx - hw + size.width * ratio
        ay = cy - hh
        break
      case 'bottom':
        ax = cx - hw + size.width * ratio
        ay = cy + hh
        break
      case 'left':
        ax = cx - hw
        ay = cy - hh + size.height * ratio
        break
      case 'right':
        ax = cx + hw
        ay = cy - hh + size.height * ratio
        break
    }
    ports.set(port.id, { ...port, absolutePosition: { x: ax, y: ay } })
  }
}

/**
 * Recalculate node size and redistribute all ports evenly.
 * Shared by addPort and removePort.
 */
function rebalanceNode(
  nodeId: string,
  nodes: Map<string, Node>,
  ports: Map<string, ResolvedPort>,
): void {
  const node = nodes.get(nodeId)
  if (!node?.position) return

  const size = resolveNodeSize(node)
  const counts = countPortsPerSide(nodeId, ports)
  const minSize = computeMinSize(counts, size)

  if (minSize.width !== size.width || minSize.height !== size.height) {
    // Node size is computed from content; if ports require more space,
    // we cannot directly enlarge it (it's derived). The port layout
    // already uses computeNodeSize, so just redistribute.
  }

  const sides: Side[] = ['top', 'bottom', 'left', 'right']
  for (const s of sides) {
    redistributePorts(nodeId, s, node as Node & { position: { x: number; y: number } }, ports)
  }
}

/**
 * Add an unnamed port to a node on the specified side. The port is appended
 * to `Node.ports` (the data model) and to the resolved-port map (layout).
 * Label stays empty — the renderer hides labelless ports' label rectangle,
 * and the user can name it later from the detail panel.
 */
export function addPort(
  nodeId: string,
  side: Side,
  nodes: Map<string, Node>,
  ports: Map<string, ResolvedPort>,
  _existingLinks: Link[],
): { nodes: Map<string, Node>; ports: Map<string, ResolvedPort>; portId: string } | null {
  const node = nodes.get(nodeId)
  if (!node) return null

  const portKey = newId('port')
  const portId = `${nodeId}:${portKey}`

  const nodePort: NodePort = { id: portKey, label: '', connectors: [], source: 'custom' }

  const newNodes = new Map(nodes)
  newNodes.set(nodeId, { ...node, ports: [...(node.ports ?? []), nodePort] })

  const newPorts = new Map(ports)
  newPorts.set(portId, {
    id: portId,
    nodeId,
    label: '',
    absolutePosition: { x: 0, y: 0 },
    side,
    size: { width: PORT_SIZE, height: PORT_SIZE },
  })

  rebalanceNode(nodeId, newNodes, newPorts)

  return { nodes: newNodes, ports: newPorts, portId }
}

/**
 * Remove a port and redistribute remaining ports on the same node.
 * Also removes any links that reference this port.
 * Returns updated nodes, ports, and links.
 */
export function removePort(
  portId: string,
  nodes: Map<string, Node>,
  ports: Map<string, ResolvedPort>,
  links: Link[],
): { nodes: Map<string, Node>; ports: Map<string, ResolvedPort>; links: Link[] } | null {
  const port = ports.get(portId)
  if (!port) return null

  const nodeId = port.nodeId
  // ResolvedPort.id is `${nodeId}:${nodePort.id}` — strip the prefix to
  // get the underlying NodePort.id (which is what link endpoints reference
  // and what we need to drop from `Node.ports`).
  const portKey = portId.startsWith(`${nodeId}:`) ? portId.slice(nodeId.length + 1) : portId

  // Remove links referencing this port
  const newLinks = links.filter((l) => {
    return !(
      (l.from.node === nodeId && l.from.port === portKey) ||
      (l.to.node === nodeId && l.to.port === portKey)
    )
  })

  const node = nodes.get(nodeId)
  const newNodes = new Map(nodes)
  if (node) {
    newNodes.set(nodeId, {
      ...node,
      ports: node.ports?.filter((p) => p.id !== portKey),
    })
  }

  const newPorts = new Map(ports)
  newPorts.delete(portId)

  rebalanceNode(nodeId, newNodes, newPorts)

  return { nodes: newNodes, ports: newPorts, links: newLinks }
}

/**
 * Move a port to the nearest edge of its node based on cursor position.
 * Changes the port's side and redistributes all ports.
 * Returns null if the side didn't change.
 */
export function movePort(
  portId: string,
  svgX: number,
  svgY: number,
  nodes: Map<string, Node>,
  ports: Map<string, ResolvedPort>,
): { nodes: Map<string, Node>; ports: Map<string, ResolvedPort> } | null {
  const port = ports.get(portId)
  if (!port) return null

  const node = nodes.get(port.nodeId)
  if (!node?.position) return null

  const newSide = detectClickSide(svgX, svgY, node as Node & { position: { x: number; y: number } })
  if (newSide === port.side) return null

  const newPorts = new Map(ports)
  newPorts.set(portId, { ...port, side: newSide })

  const newNodes = new Map(nodes)
  rebalanceNode(port.nodeId, newNodes, newPorts)

  return { nodes: newNodes, ports: newPorts }
}
