<script lang="ts">
  import type { Node, ResolvedEdge, Subgraph } from '@shumoku/core'
  import { onDestroy } from 'svelte'
  import { continuationGeometry } from '../../lib/continuation'
  import type { LinkOverlaySnippet } from '../../lib/overlays'
  import type { RenderColors } from '../../lib/render-colors'
  import {
    bezierEdgePath,
    computePortLabelPosition,
    getVlanStroke,
    polylinePath,
  } from '../../lib/svg-coords'

  let {
    edge,
    nodes,
    subgraphs,
    colors,
    selected = false,
    overlay,
    onselect,
    oncontextmenu: onctx,
    preventContextMenuDefault = true,
    routeEdit = false,
    onrouteadd,
    onroutemove,
    onrouteremove,
    oncontinuationmove,
    oncontinuationnavigate,
  }: {
    edge: ResolvedEdge
    nodes: Map<string, Node>
    subgraphs: Map<string, Subgraph>
    colors: RenderColors
    selected?: boolean
    overlay?: LinkOverlaySnippet
    /** Click / right-click on this edge. Receives the original event so the
     *  renderer can read modifier keys for additive multi-selection. */
    onselect?: (edgeId: string, e?: MouseEvent) => void
    oncontextmenu?: (edgeId: string, e: MouseEvent) => void
    preventContextMenuDefault?: boolean
    routeEdit?: boolean
    onrouteadd?: (id: string, x: number, y: number) => void
    onroutemove?: (id: string, index: number, x: number, y: number) => void
    onrouteremove?: (id: string, index: number) => void
    oncontinuationmove?: (id: string, index: number, x: number, y: number) => void
    oncontinuationnavigate?: (id: string, index: number, x: number, y: number) => void
  } = $props()

  // Every edge renders as a cubic Bezier flowing out of the source
  // port's normal direction and into the dest port's. The port
  // positions live on `edge.fromPort` / `edge.toPort`; `edge.points`
  // is no longer consulted for the drawn stroke (it's still on the
  // edge for label midpoint + hit testing, but reduced to a degenerate
  // 2-point line by the router pass).
  // Lateral offsets fan multiple edges sharing one port apart at the
  // shared endpoint. Router (`route-edges.ts`) assigns offsets per
  // group of edges; the bezier path computer applies them perpendicular
  // to the port's outward normal.
  //
  // Edges with `edge.route` set were routed orthogonally (bus / polyline)
  // by the router and override the default Bezier; the polyline points
  // are drawn as right-angle segments with rounded corners.
  let terminalPreview = $state<{ index: number; x: number; y: number } | null>(null)
  const continuation = $derived.by(() => {
    if (!terminalPreview) return continuationGeometry(edge, nodes, subgraphs)
    const config = edge.link.metadata?.['continuation']
    if (!config || typeof config !== 'object' || Array.isArray(config))
      return continuationGeometry(edge, nodes, subgraphs)
    const absoluteKey = terminalPreview.index === 0 ? 'source' : 'destination'
    const relativeKey = terminalPreview.index === 0 ? 'sourceRelative' : 'destinationRelative'
    return continuationGeometry(
      {
        ...edge,
        link: {
          ...edge.link,
          metadata: {
            ...edge.link.metadata,
            continuation: {
              ...config,
              [relativeKey]: undefined,
              [absoluteKey]: { x: terminalPreview.x, y: terminalPreview.y },
            },
          },
        },
      },
      // Keep the pointer preview cheap and fluid; resolve obstacle detours
      // only once the marker is released.
      undefined,
      undefined,
    )
  })
  const pathD = $derived(
    continuation?.path ??
      (edge.link.metadata?.['routeShape'] === 'straight' &&
      !edge.route &&
      edge.fromPort &&
      edge.toPort
        ? `M ${edge.fromPort.absolutePosition.x} ${edge.fromPort.absolutePosition.y} L ${edge.toPort.absolutePosition.x} ${edge.toPort.absolutePosition.y}`
        : null) ??
      (edge.route
        ? edge.route.kind === 'smooth-detour'
          ? edge.route.path
          : polylinePath(
              edge.route.points,
              edge.route.kind === 'polyline' && edge.route.cornerRadius !== undefined
                ? edge.route.cornerRadius
                : edge.link.metadata?.['routePolicy'] === 'avoid'
                  ? 12
                  : 6,
            )
        : edge.fromPort && edge.toPort
          ? bezierEdgePath(
              { ...edge.fromPort, lateralOffset: edge.fromLateralOffset },
              { ...edge.toPort, lateralOffset: edge.toLateralOffset },
            )
          : `M ${edge.points[0]?.x ?? 0} ${edge.points[0]?.y ?? 0} L ${edge.points[1]?.x ?? 0} ${edge.points[1]?.y ?? 0}`),
  )

  const link = $derived(edge.link)
  const linkType = $derived(link?.type ?? 'solid')
  const dasharray = $derived(() => {
    switch (linkType) {
      case 'dashed':
        return '5 3'
      default:
        return link?.style?.strokeDasharray ?? ''
    }
  })
  const overviewPattern = $derived.by(() => {
    const lengths = dasharray()
      .split(/[\s,]+/)
      .map(Number)
      .filter((value) => value > 0)
    if (!lengths.length) return 'solid'
    if ((lengths[0] ?? Infinity) <= 2.5) return 'dotted'
    return lengths.length >= 4 ? 'dash-dot' : 'dashed'
  })
  const strokeColor = $derived(
    selected
      ? colors.selection
      : (link?.style?.stroke ?? getVlanStroke(link?.vlan) ?? colors.linkStroke),
  )
  const isDouble = $derived(linkType === 'double')
  // v3 semantic grammar: redundancy links (HA/VC/vPC/MLAG/stack) render as
  // NORMAL wires — the seam link inside the glasses hull (SvgHaHull). Ports,
  // port labels, hit-testing and the metrics overlay all just work; the
  // class only exists as a styling hook.
  const isCoupling = $derived(link?.redundancy !== undefined || edge.coupling === true)
  // primary dependency tree reads as the skeleton; everything else is context
  const strokeOpacity = $derived(
    edge.emphasis === 'secondary' ? 0.45 : edge.emphasis === 'primary' ? 1 : 1,
  )

  const linkLabel = $derived(() => {
    if (!link?.label) return []
    const text = Array.isArray(link.label) ? link.label.join(' / ') : link.label
    return [text]
  })
  const vlanLabel = $derived(() => {
    if (!link?.vlan || link.vlan.length === 0) return ''
    return link.vlan.length === 1 ? `VLAN ${link.vlan[0]}` : `VLAN ${link.vlan.join(', ')}`
  })
  const midpoint = $derived(() => {
    // layout-chosen anchor (label-placement routing stage) wins; the
    // geometric midpoint is only the fallback
    if (edge.labelAnchor) return edge.labelAnchor
    if (edge.points.length < 2) return null
    const midIdx = Math.floor(edge.points.length / 2)
    const a = edge.points[midIdx - 1]
    const b = edge.points[midIdx]
    if (!a || !b) return null
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  })
  let basePathElement = $state<SVGPathElement | null>(null)
  let groupElement = $state<SVGGElement | null>(null)
  const overlayContext = $derived({
    selected,
    groupElement,
    pathElement: basePathElement,
    pathD,
    width: edge.width,
    fromPort: edge.fromPort,
    toPort: edge.toPort,
    fromPortPosition: edge.fromPort?.absolutePosition ?? null,
    toPortPosition: edge.toPort?.absolutePosition ?? null,
    fromPortLabelPosition: edge.fromPort ? computePortLabelPosition(edge.fromPort) : null,
    toPortLabelPosition: edge.toPort ? computePortLabelPosition(edge.toPort) : null,
    routePoints: edge.route?.points ?? null,
  })

  function onclick(e: MouseEvent) {
    e.stopPropagation()
    onselect?.(edge.id, e)
  }
  let badgeClickTimer: ReturnType<typeof setTimeout> | null = null
  let suppressNextBadgeClick = false
  onDestroy(() => {
    if (badgeClickTimer) clearTimeout(badgeClickTimer)
  })
  function onBadgeClick(e: MouseEvent) {
    e.stopPropagation()
    if (suppressNextBadgeClick) {
      suppressNextBadgeClick = false
      return
    }
    if (badgeClickTimer) clearTimeout(badgeClickTimer)
    badgeClickTimer = setTimeout(() => {
      badgeClickTimer = null
      onselect?.(edge.id, e)
    }, 250)
  }
  function onBadgeDoubleClick(e: MouseEvent, index: number) {
    e.preventDefault()
    e.stopPropagation()
    if (badgeClickTimer) clearTimeout(badgeClickTimer)
    badgeClickTimer = null
    navigateToCounterpart(index)
  }
  function navigateToCounterpart(index: number) {
    const counterpart = continuation?.ends[1 - index]
    if (counterpart)
      oncontinuationnavigate?.(edge.id, 1 - index, counterpart.badgeX, counterpart.badgeY)
  }
  function onBadgeKeydown(e: KeyboardEvent, index: number) {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    if (e.key === 'Enter') navigateToCounterpart(index)
    else onselect?.(edge.id)
  }

  function handleContextMenu(e: MouseEvent) {
    if (preventContextMenuDefault) e.preventDefault()
    onselect?.(edge.id, e)
    onctx?.(edge.id, e)
  }
  function addPoint(e: MouseEvent) {
    if (!routeEdit || continuation) return
    e.preventDefault()
    e.stopPropagation()
    onrouteadd?.(edge.id, e.clientX, e.clientY)
  }
  let draggedPoint = $state<number | null>(null)
  let pointDragStart: { x: number; y: number } | null = null
  let draggedTerminal = $state<number | null>(null)
  let terminalDragStart: {
    x: number
    y: number
    badgeX: number
    badgeY: number
    worldPerPixelX: number
    worldPerPixelY: number
  } | null = null
  function terminalDragPosition(e: PointerEvent): { x: number; y: number } | null {
    if (!terminalDragStart) return null
    const dx = e.clientX - terminalDragStart.x
    const dy = e.clientY - terminalDragStart.y
    return {
      x: terminalDragStart.badgeX + terminalDragStart.worldPerPixelX * dx,
      y: terminalDragStart.badgeY + terminalDragStart.worldPerPixelY * dy,
    }
  }
  function previewTerminal(e: PointerEvent) {
    if (draggedTerminal === null) return
    const point = terminalDragPosition(e)
    if (point) terminalPreview = { index: draggedTerminal, ...point }
  }
  function finishTerminal(e: PointerEvent) {
    if (draggedTerminal === null) return
    e.stopPropagation()
    if (
      terminalDragStart &&
      Math.hypot(e.clientX - terminalDragStart.x, e.clientY - terminalDragStart.y) > 4
    ) {
      suppressNextBadgeClick = true
      const point = terminalDragPosition(e)
      const port = draggedTerminal === 0 ? edge.fromPort : edge.toPort
      if (point && port)
        oncontinuationmove?.(
          edge.id,
          draggedTerminal,
          point.x - port.absolutePosition.x,
          point.y - port.absolutePosition.y,
        )
    }
    draggedTerminal = null
    terminalPreview = null
    terminalDragStart = null
  }
  function finishPoint(e: PointerEvent) {
    if (draggedPoint === null) return
    e.stopPropagation()
    if (
      pointDragStart &&
      Math.hypot(e.clientX - pointDragStart.x, e.clientY - pointDragStart.y) > 4
    )
      onroutemove?.(edge.id, draggedPoint, e.clientX, e.clientY)
    draggedPoint = null
    pointDragStart = null
  }
</script>

<g
  class="link-group"
  data-link-id={edge.id}
  data-link-pattern={overviewPattern}
  data-link-type={linkType}
  bind:this={groupElement}
>
  {#if isDouble}
    {@const gap = Math.max(3, Math.round(edge.width * 0.9))}
    <path
      bind:this={basePathElement}
      class="link"
      d={pathD}
      fill="none"
      stroke={strokeColor}
      stroke-width={edge.width + gap * 2}
      stroke-linecap="round"
      pointer-events="none"
    />
    <path
      d={pathD}
      fill="none"
      stroke="white"
      stroke-width={Math.max(1, edge.width)}
      stroke-linecap="round"
      pointer-events="none"
    />
    <path
      d={pathD}
      fill="none"
      stroke={strokeColor}
      stroke-width={Math.max(1, edge.width - Math.round(gap * 0.8))}
      stroke-linecap="round"
      pointer-events="none"
    />
  {:else}
    <path
      bind:this={basePathElement}
      class={isCoupling ? 'link link-ha' : 'link'}
      d={pathD}
      fill="none"
      stroke={strokeColor}
      stroke-width={edge.width}
      stroke-opacity={strokeOpacity}
      stroke-linecap="round"
      stroke-dasharray={dasharray() || undefined}
      pointer-events="none"
    />
  {/if}

  {@render overlay?.(edge, overlayContext)}

  <!-- Keep the connection hit area behind continuation badges so the line cannot
       capture a marker drag where its last segment meets the badge. -->
  <path
    d={pathD}
    fill="none"
    stroke="transparent"
    stroke-width={Math.max(edge.width + 12, 16)}
    stroke-linecap="round"
    class="link-hit"
    {onclick}
    ondblclick={addPoint}
    oncontextmenu={handleContextMenu}
  >
    {#if routeEdit && !continuation}
      <title>Double-click to add a bend</title>
    {/if}
  </path>

  {#if continuation}
    {#each continuation.ends as terminal, index}
      <circle cx={terminal.x} cy={terminal.y} r="4" fill={strokeColor} pointer-events="none" />
      <g
        role="button"
        tabindex="0"
        data-continuation-end={index}
        aria-label={`${continuation.label}: ${index === 0 ? 'source' : 'destination'} marker. Enter to jump to the other end`}
        onclick={onBadgeClick}
        ondblclick={(e) => onBadgeDoubleClick(e, index)}
        onkeydown={(e) => onBadgeKeydown(e, index)}
        onpointerdown={(e) => {
          if (!routeEdit) return
          e.stopPropagation()
          suppressNextBadgeClick = false
          if (badgeClickTimer) clearTimeout(badgeClickTimer)
          badgeClickTimer = null
          draggedTerminal = index
          // Measure the rendered badge at drag start: the camera may use a CSS
          // transform that is not reflected in the SVG screen CTM.
          const badge = e.currentTarget.querySelector('rect')
          const screenBounds = badge?.getBoundingClientRect()
          const badgeWidth = Number(badge?.getAttribute('width')) || continuation.badgeWidth
          const badgeHeight = Number(badge?.getAttribute('height')) || 20
          terminalDragStart = {
            x: e.clientX,
            y: e.clientY,
            badgeX: terminal.badgeX,
            badgeY: terminal.badgeY,
            worldPerPixelX: screenBounds?.width ? badgeWidth / screenBounds.width : 1,
            worldPerPixelY: screenBounds?.height ? badgeHeight / screenBounds.height : 1,
          }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onpointermove={previewTerminal}
        onpointerup={finishTerminal}
        onpointercancel={() => { draggedTerminal = null; terminalPreview = null; terminalDragStart = null }}
        style={routeEdit ? 'cursor: grab; touch-action: none' : 'cursor: pointer'}
      >
        <rect
          x={terminal.badgeX - continuation.badgeWidth / 2}
          y={terminal.badgeY - 10}
          width={continuation.badgeWidth}
          height="20"
          rx="5"
          fill={selected ? colors.selection : '#1e293b'}
          stroke="white"
          stroke-width="1"
        />
        <text
          x={terminal.badgeX}
          y={terminal.badgeY + 3}
          text-anchor="middle"
          font-size="9"
          font-weight="700"
          fill="white"
          pointer-events="none"
        >
          {continuation.displayLabel}
        </text>
        <title>
          One logical connection: {continuation.label}.
          {routeEdit ? 'Drag to move the marker; ' : ''}double-click to jump to the other end.
        </title>
      </g>
    {/each}
  {/if}

  {#if routeEdit && selected && edge.route?.kind === 'polyline' && !continuation}
    {#each edge.route.points.slice(1, -1) as point, index}
      <circle
        cx={point.x}
        cy={point.y}
        r="8"
        fill="white"
        stroke={colors.selection}
        stroke-width="2"
        style="cursor: grab; touch-action: none"
        onpointerdown={(e) => {
    e.stopPropagation()
    draggedPoint = index
    pointDragStart = { x: e.clientX, y: e.clientY }
    e.currentTarget.setPointerCapture(e.pointerId)
  }}
        onpointerup={finishPoint}
        onpointercancel={() => { draggedPoint = null; pointDragStart = null }}
        ondblclick={(e) => {
    e.stopPropagation()
    onrouteremove?.(edge.id, index)
  }}
      >
        <title>Drag to move; double-click to remove</title>
      </circle>
    {/each}
  {/if}

  {#if midpoint() && !continuation}
    {@const mp = midpoint()}
    {#if mp}
      {@const labels = linkLabel()}
      {@const vlan = vlanLabel()}
      {#each labels as label, i}
        <text x={mp.x} y={mp.y - 8 + i * 12} class="link-label" text-anchor="middle">{label}</text>
      {/each}
      {#if vlan}
        <text x={mp.x} y={mp.y - 8 + labels.length * 12} class="link-label" text-anchor="middle">
          {vlan}
        </text>
      {/if}
    {/if}
  {/if}
</g>
