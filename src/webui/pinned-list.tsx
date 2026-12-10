/** @jsxImportSource preact */
import type { VNode } from "preact";
import { startGhostDrag } from "./pointer-drag.ts";
import { useMemo, useRef } from "preact/hooks";
import type { Site } from "./api.ts";
import { SiteFavicon } from "./site-favicon.tsx";
import type { ListKind, useSidebarPins } from "./sidebar-pins.ts";
import { Icon } from "./icons.tsx";
import { t } from "./i18n/t.ts";
import { tip } from "./shortcuts.ts";

export function PinnedList<T extends { id: string }>({ kind, source, pins, renderItem }: {
  kind: ListKind;
  source: readonly T[];
  pins: ReturnType<typeof useSidebarPins>;
  renderItem(item: T): VNode;
}) {
  const enabled = pins.ids.length > 0;
  const byId = useMemo(() => new Map(enabled ? source.map(item => [item.id, item] as const) : []), [source, enabled]);
  const items = pins.ids.flatMap(id => byId.get(id) ?? []);
  const suppressClick = useRef(false);
  const touchDrag = useRef<{ readyAt: number; scrolling: boolean } | null>(null);
  function startDrag(e: PointerEvent, element: HTMLElement, id: string) {
    if (!e.isPrimary || e.button !== 0 || items.length < 2) return;
    const hit = e.target as HTMLElement;
    if (hit.closest(".acts,.tw,.sb-shortcut-actions,.navchildren")) return;
    // A quick swipe scrolls the sidebar. Holding the item reserves the swipe for reordering.
    const touch = e.pointerType === "touch" ? { readyAt: performance.now() + 300, scrolling: false } : null;
    touchDrag.current = touch;
    const group = element.parentElement;
    suppressClick.current = false;
    startGhostDrag(e, {
      source: element, axis: kind === "sites" ? "x" : "y",
      ghostCls: "pin-preview", ghostElement: element.querySelector(".navitem,.sb-shortcut-open"),
      targetSelector: "[data-pin-id]", isSelf: target => target === element || target.parentElement !== group,
      canActivate: touch ? () => {
        if (performance.now() < touch.readyAt) touch.scrolling = true;
        return !touch.scrolling;
      } : undefined,
      onDrop: (target, where) => {
        if (element.isConnected && target.isConnected) pins.move(id, target.dataset.pinId!, where);
      },
      onFinish: active => {
        touchDrag.current = null;
        suppressClick.current = active;
        window.setTimeout(() => { suppressClick.current = false; }, 0);
      },
    });
  }
  if (!source.length) return null;
  return <>
    {items.length > 0 && <section class="sb-pins" aria-label={t("已置顶")}>
      <h2 class="sb-list-heading">
        <button class="sb-pins-fold" aria-expanded={!pins.collapsed} onClick={pins.toggleCollapsed}>
          <Icon name={pins.collapsed ? "chevron" : "chevronDown"} cls="ico sm" />
          {t("已置顶")}<span>{items.length}</span>
        </button>
      </h2>
      {!pins.collapsed && <div class={kind === "sites" ? "sb-pins-sites" : ""}
        onTouchMove={e => {
          const touch = touchDrag.current;
          if (touch && !touch.scrolling && performance.now() >= touch.readyAt && e.cancelable) e.preventDefault();
        }}
        onContextMenuCapture={e => {
          if (touchDrag.current) { e.preventDefault(); e.stopPropagation(); }
        }}
        onDragStartCapture={e => { e.preventDefault(); e.stopPropagation(); }}
        onDragOverCapture={e => e.stopPropagation()}
        onDropCapture={e => { e.preventDefault(); e.stopPropagation(); }}
        onClickCapture={e => { if (suppressClick.current) { e.preventDefault(); e.stopPropagation(); } }}>
        {items.map((item, index) => <div key={item.id} class="pin-slot" data-pin-id={item.id}
          data-reorderable={items.length > 1 || undefined}
          onPointerDown={e => startDrag(e, e.currentTarget, item.id)}
          onKeyDown={e => {
            if (!(e.target as HTMLElement).matches(".label,.sb-shortcut-open") ||
                (e.target as HTMLElement).closest(".navchildren")) return;
            const backward = e.key === "ArrowUp" || e.key === "ArrowLeft";
            if (!backward && e.key !== "ArrowDown" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const other = items[index + (backward ? -1 : 1)];
            if (other) pins.move(item.id, other.id, backward ? "before" : "after");
          }}>
          {renderItem(item)}
        </div>)}
      </div>}
    </section>}
    <h2 class="sb-list-heading">
      <button class="sb-pins-fold" aria-expanded={!pins.all.collapsed} onClick={pins.all.toggle}>
        <Icon name={pins.all.collapsed ? "chevron" : "chevronDown"} cls="ico sm" />
        {kind === "docs" ? t("全部文档") : kind === "db" ? t("全部数据表") : t("全部站点")}
      </button>
    </h2>
  </>;
}

export function PinnedSite({ site, active, onOpen, onMenu }: {
  site: Site;
  active?: boolean;
  onOpen(): void;
  onMenu(event: MouseEvent, site: Site): void;
}) {
  const label = site.title || site.name;
  return <div class="sb-shortcut" onContextMenu={e => { e.preventDefault(); onMenu(e, site); }}>
    <button class="sb-shortcut-open" aria-current={active ? "page" : undefined} title={label} onClick={onOpen}>
      <span class="sb-site-circle" aria-hidden="true">
        <SiteFavicon site={site} fallback={Array.from(label.trim())[0]?.toLocaleUpperCase() || "S"} />
      </span>
      <span class="sb-shortcut-name">{label}</span>
    </button>
    <span class="sb-shortcut-actions">
      <button {...tip(t("更多"))} aria-haspopup="menu" onClick={e => onMenu(e, site)}><Icon name="dots" cls="ico sm" /></button>
    </span>
  </div>;
}
