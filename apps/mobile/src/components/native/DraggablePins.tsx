import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Animated, View, type LayoutRectangle } from "react-native";
import { GestureDetector, GestureHandlerRootView, usePanGesture } from "react-native-gesture-handler";
import { useTheme } from "@/lib/theme";
import type { MovePin } from "../../../../../src/shared/list-pins";

type Translation = { translationX: number; translationY: number };

function DragSurface({ enabled, start, track, finish, children }: {
  enabled: boolean;
  start(): void;
  track(event: Translation): void;
  finish(event?: Translation): void;
  children: ReactElement;
}) {
  const pan = usePanGesture({
    enabled, activateAfterLongPress: 300, maxPointers: 1, runOnJS: true,
    onActivate: start, onUpdate: track,
    onDeactivate: event => finish(event.canceled ? undefined : event),
  });
  return <GestureDetector gesture={pan}>{children}</GestureDetector>;
}

export function DraggablePins<T>({ items, idOf, titleOf, renderItem, move, grid, onDragging }: {
  items: readonly T[];
  idOf(item: T): string;
  titleOf(item: T): string;
  renderItem(item: T): ReactNode;
  move: MovePin;
  grid?: boolean;
  onDragging(active: boolean): void;
}) {
  const { tokens } = useTheme();
  const layouts = useRef(new Map<string, LayoutRectangle>());
  const origin = useRef<{ id: string; rect: LayoutRectangle } | null>(null);
  const [offset] = useState(() => new Animated.ValueXY());
  const [active, setActive] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  useEffect(() => () => { if (origin.current) onDragging(false); }, [onDragging]);

  function start(id: string) {
    const rect = layouts.current.get(id);
    if (!rect) return;
    origin.current = { id, rect };
    offset.setValue({ x: 0, y: 0 });
    setActive(id);
    onDragging(true);
  }
  function track(event: Translation) {
    const drag = origin.current;
    if (!drag) return;
    const x = grid ? event.translationX : 0;
    const y = event.translationY;
    offset.setValue({ x, y });
    const cx = drag.rect.x + drag.rect.width / 2 + x;
    const cy = drag.rect.y + drag.rect.height / 2 + y;
    const target = items.find(item => {
      const r = layouts.current.get(idOf(item));
      return r && cx >= r.x && cx <= r.x + r.width && cy >= r.y && cy <= r.y + r.height;
    });
    const id = target && idOf(target);
    setOver(id && id !== drag.id ? id : null);
    return id;
  }
  function finish(event?: Translation) {
    const source = origin.current?.id;
    const target = event && track(event);
    origin.current = null;
    setActive(null);
    setOver(null);
    onDragging(false);
    if (!source || !target || target === source) return;
    const ids = items.map(idOf);
    move(source, target, ids.indexOf(source) < ids.indexOf(target) ? "after" : "before");
  }

  return <GestureHandlerRootView style={grid ? { flexDirection: "row", flexWrap: "wrap", gap: 12 } : {}}>
    {items.map((item, index) => {
      const id = idOf(item);
      const dragging = active === id;
      return <View key={id} onLayout={e => layouts.current.set(id, e.nativeEvent.layout)}
        style={{ zIndex: dragging ? 1 : 0 }}>
        <DragSurface enabled={items.length > 1} start={() => start(id)} track={track} finish={finish}>
          <Animated.View collapsable={false} style={dragging && { opacity: 0.75, transform: offset.getTranslateTransform() }}>
            {renderItem(item)}
          </Animated.View>
        </DragSurface>
        {items.length > 1 && <View accessible accessibilityRole="adjustable"
          accessibilityLabel={`调整${titleOf(item)}的位置`}
          accessibilityValue={{ min: 1, max: items.length, now: index + 1 }}
          accessibilityActions={[{ name: "decrement", label: "前移" }, { name: "increment", label: "后移" }]}
          onAccessibilityAction={e => {
            const forward = e.nativeEvent.actionName === "increment";
            const other = items[index + (forward ? 1 : -1)];
            if (other) move(id, idOf(other), forward ? "after" : "before");
          }}
          style={{ position: "absolute", width: 1, height: 1 }} />}
        {id === over && <View pointerEvents="none" style={{
          position: "absolute", inset: 0, borderWidth: 1, borderColor: tokens.accent, borderRadius: 6,
        }} />}
      </View>;
    })}
  </GestureHandlerRootView>;
}
