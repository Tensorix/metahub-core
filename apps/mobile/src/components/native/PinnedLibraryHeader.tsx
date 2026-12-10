import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useTheme } from "@/lib/theme";
import { DraggablePins } from "./DraggablePins";
import type { Row } from "@/lib/browse/library";
import type { ListProps } from "./LibraryList.types";

export function ListDisclosure({
  collapsed,
  toggleCollapsed,
  count,
  label,
}: Pick<ListProps, "collapsed" | "toggleCollapsed"> & { label: string; count?: number }) {
  const { tokens } = useTheme();
  const title = count === undefined ? label : `${label} ${count}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ expanded: !collapsed }}
      onPress={toggleCollapsed}
      style={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
      }}
    >
      <Text accessible={false} style={{ color: tokens.muted }}>
        {collapsed ? "▸" : "▾"}
      </Text>
      <Text style={{ fontSize: 13, color: tokens.fgSoft }}>{title}</Text>
    </Pressable>
  );
}

export function PinnedLibraryHeader({
  pinned,
  kind,
  collapsed,
  toggleCollapsed,
  all,
  renderItem, movePin, onDragging,
}: Pick<ListProps, "pinned" | "kind" | "collapsed" | "toggleCollapsed" | "all" | "movePin"> & {
  renderItem(item: Row): ReactNode;
  onDragging(active: boolean): void;
}) {
  if (!all) return null;
  return (
    <View>
      {!!pinned?.length && <>
        <View style={{ paddingHorizontal: 16 }}>
          <ListDisclosure label="已置顶" collapsed={collapsed} toggleCollapsed={toggleCollapsed} count={pinned.length} />
        </View>
        {!collapsed && <DraggablePins items={pinned} idOf={r => r.key} titleOf={r => r.title}
          renderItem={renderItem} move={movePin} onDragging={onDragging} />}
      </>}
      <View style={{ paddingHorizontal: 16 }}>
        <ListDisclosure label={kind === "documents" ? "全部文档" : "全部数据表"}
          collapsed={all.collapsed} toggleCollapsed={all.toggle} />
      </View>
    </View>
  );
}
