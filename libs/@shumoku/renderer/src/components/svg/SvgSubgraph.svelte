<script lang="ts">
  import type { Subgraph, SurfaceToken, Theme } from '@shumoku/core'
  import type { SubgraphOverlaySnippet } from '../../lib/overlays'
  import type { RenderColors } from '../../lib/render-colors'
  import { elementDrag } from '../../lib/use-drag'

  let {
    subgraph,
    colors,
    theme,
    selected = false,
    interactive = false,
    titleOnly = false,
    overlay,
    ondragstart,
    ondragmove,
    ondragend,
    onselect,
    oncontextmenu: onctx,
    preventContextMenuDefault = true,
  }: {
    subgraph: Subgraph
    colors: RenderColors
    theme?: Theme
    selected?: boolean
    interactive?: boolean
    titleOnly?: boolean
    overlay?: SubgraphOverlaySnippet
    ondragstart?: (sgId: string) => void
    ondragmove?: (sgId: string, x: number, y: number) => void
    ondragend?: (sgId: string) => void
    /** Click / right-click on this subgraph. Receives the original event so
     *  the renderer can read modifier keys for additive multi-selection. */
    onselect?: (sgId: string, e?: MouseEvent) => void
    oncontextmenu?: (id: string, e: MouseEvent) => void
    preventContextMenuDefault?: boolean
  } = $props()

  const style = $derived(subgraph.style ?? {})
  const surfaceTokens: readonly string[] = [
    'surface-1',
    'surface-2',
    'surface-3',
    'accent-blue',
    'accent-green',
    'accent-red',
    'accent-amber',
    'accent-purple',
  ]

  const resolved = $derived(() => {
    const fillValue = style.fill
    const strokeValue = style.stroke
    if (fillValue && surfaceTokens.includes(fillValue) && theme) {
      const sc = theme.colors.surfaces[fillValue as SurfaceToken]
      return { fill: sc.fill, stroke: strokeValue ?? sc.stroke, text: sc.text }
    }
    return {
      fill: fillValue ?? colors.subgraphFill,
      stroke: strokeValue ?? colors.subgraphStroke,
      text: colors.subgraphText,
    }
  })

  const strokeWidth = $derived(style.strokeWidth ?? 3)
  const strokeDasharray = $derived(style.strokeDasharray ?? '')
  const overlayContext = $derived({
    selected,
    interactive,
    bounds: {
      x: subgraph.bounds?.x ?? 0,
      y: subgraph.bounds?.y ?? 0,
      width: subgraph.bounds?.width ?? 0,
      height: subgraph.bounds?.height ?? 0,
    },
  })
  let dragTarget: { x: number; y: number } | null = null
  function startDrag() {
    dragTarget = { x: subgraph.bounds?.x ?? 0, y: subgraph.bounds?.y ?? 0 }
    ondragstart?.(subgraph.id)
  }
  function moveDrag(dx: number, dy: number) {
    if (!dragTarget) return
    dragTarget.x += dx
    dragTarget.y += dy
    ondragmove?.(subgraph.id, dragTarget.x, dragTarget.y)
  }
  function endDrag() {
    dragTarget = null
    ondragend?.(subgraph.id)
  }
</script>

{#if !titleOnly}
  <g class="subgraph" class:selected data-id={subgraph.id}>
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <rect
      class="subgraph-bg"
      x={subgraph.bounds?.x ?? 0}
      y={subgraph.bounds?.y ?? 0}
      width={subgraph.bounds?.width ?? 0}
      height={subgraph.bounds?.height ?? 0}
      rx="12"
      ry="12"
      fill={resolved().fill}
      stroke={selected ? '#3b82f6' : resolved().stroke}
      stroke-width={selected ? 3 : strokeWidth}
      stroke-dasharray={selected ? undefined : (strokeDasharray || undefined)}
      onclick={(e) => { e.stopPropagation(); onselect?.(subgraph.id, e) }}
      oncontextmenu={(e) => { if (preventContextMenuDefault) e.preventDefault(); onselect?.(subgraph.id, e); onctx?.(subgraph.id, e) }}
      use:elementDrag={() => ({
      filter: (e) => e.button === 0 && interactive,
      onStart: startDrag,
      onDrag: moveDrag,
      onEnd: endDrag,
    })}
    />
    {@render overlay?.(subgraph, overlayContext)}
    <!-- The title strip stays clickable even when child nodes cover the body. -->
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
    <rect
      class="subgraph-select-handle"
      x={subgraph.bounds?.x ?? 0}
      y={subgraph.bounds?.y ?? 0}
      width={subgraph.bounds?.width ?? 0}
      height={Math.min(32, subgraph.bounds?.height ?? 0)}
      fill="transparent"
      pointer-events="all"
      onclick={(e) => { e.stopPropagation(); onselect?.(subgraph.id, e) }}
      oncontextmenu={(e) => { if (preventContextMenuDefault) e.preventDefault(); onselect?.(subgraph.id, e); onctx?.(subgraph.id, e) }}
      use:elementDrag={() => ({
      filter: (e) => e.button === 0 && interactive,
      onStart: startDrag,
      onDrag: moveDrag,
      onEnd: endDrag,
    })}
    />
  </g>
{:else}
  <!-- Draw titles last, so a crossing edge cannot obscure the group name. -->
  <text
    x={(subgraph.bounds?.x ?? 0) + 10}
    y={(subgraph.bounds?.y ?? 0) + 20}
    class="subgraph-label"
    text-anchor="start"
    fill={resolved().text}
    stroke={resolved().fill}
    stroke-width="8"
    stroke-linejoin="round"
    paint-order="stroke fill"
    pointer-events="none"
  >
    {subgraph.label}
  </text>
{/if}
