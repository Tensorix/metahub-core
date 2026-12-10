import { useState, useRef, useLayoutEffect, useCallback } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { BrowseIcon } from "../BrowseIcon";
import { LibrarySwitch } from "./LibrarySwitch";
import { PinnedLibraryHeader } from "./PinnedLibraryHeader";
import type { ListProps } from "./LibraryList.types";
import { replacementAnchor, type Row } from "../../lib/browse/library";
import {
  DocumentSwipeList,
  DocumentSwipeRow,
  useCloseDocumentSwipe,
} from "./DocumentSwipeRow";
import type { PressableProps } from "react-native";
import { useTheme } from "../../lib/theme";
export function LibraryList(p: ListProps) {
  return (
    <DocumentSwipeList>
      <LibraryRows {...p} />
    </DocumentSwipeList>
  );
}
function LibraryRows(p: ListProps) {
  const closeSwipe = useCloseDocumentSwipe();
  const { tokens } = useTheme();
  const [draggingPin, setDraggingPin] = useState(false);
  const list = useRef<FlatList<Row>>(null);
  const first = useRef<string | null>(null);
  const previous = useRef(p.rows);
  useLayoutEffect(() => {
    const target = replacementAnchor(first.current, previous.current, p.rows);
    if (target)
      list.current?.scrollToIndex({
        index: p.rows.findIndex((row) => row.key === target),
        animated: false,
      });
    previous.current = p.rows;
  }, [p.rows]);
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  }, [p]);
  const visible = useCallback(
    ({ viewableItems }: { viewableItems: { item: Row }[] }) => {
      first.current =
        viewableItems.find(({ item }) => !item.more)?.item.key ?? null;
      for (const { item } of viewableItems)
        if (item.more && !item.error) latest.current.more(item);
    },
    [],
  );
  const row = (item: Row) => {
    const renderRow = (
      pressableProps: Pick<
        PressableProps,
        "onLongPress" | "accessibilityActions" | "onAccessibilityAction"
      > = {},
    ) => (
      <View
        style={{
          minHeight: 52,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 4 + Math.min(item.depth, 6) * 16,
        }}
      >
        {item.children ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              (item.expanded ? "折叠" : "展开") + item.title
            }
            onPress={() => p.toggle(item)}
            style={{
              width: 44,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: tokens.fg }}>
              {item.expanded ? "⌄" : "›"}
            </Text>
          </Pressable>
        ) : (
          <View style={{ width: 44 }} />
        )}
        <Pressable
          {...pressableProps}
          style={{
            flex: 1,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingRight: 16,
          }}
          accessibilityRole="button"
          onPress={() => (item.more ? p.more(item) : p.open(item))}
        >
          {!item.more && (
            <View style={{ width: 28, alignItems: "center" }}>
              <BrowseIcon
                kind={p.kind === "documents" ? "document" : "database"}
              />
            </View>
          )}
          <View style={{ flex: 1 }}>
            <Text style={{ color: tokens.fg, fontSize: 17 }}>
              {item.title}
            </Text>
            {!!item.path && (
              <Text style={{ color: tokens.fgSoft }}>{item.path}</Text>
            )}
          </View>
        </Pressable>
        {!item.more && <>
          <Pressable accessibilityRole="button" accessibilityLabel={p.kind === "documents" ? "新建子页" : "新建记录"}
            onPress={() => p.actions.add(item.key)} style={{ padding: 12 }}>
            <Text style={{ color: tokens.fgSoft, fontSize: 20 }}>+</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="更多操作" onPress={pressableProps.onLongPress}
            style={{ padding: 12 }}><Text style={{ color: tokens.fgSoft }}>⋯</Text></Pressable>
        </>}
      </View>
    );
    return !item.more ? (
      <DocumentSwipeRow id={item.key} actions={p.actions}>
        {renderRow}
      </DocumentSwipeRow>
    ) : (
      renderRow()
    );
  };
  return (
    <FlatList
      ref={list}
      scrollEnabled={!draggingPin}
      onScrollBeginDrag={closeSwipe}
      onScrollToIndexFailed={({ index, averageItemLength }) =>
        list.current?.scrollToOffset({
          offset: index * averageItemLength,
          animated: false,
        })
      }
      data={p.rows}
      keyExtractor={(r) => r.key}
      onViewableItemsChanged={visible}
      maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
      refreshControl={
        <RefreshControl refreshing={p.refreshing} onRefresh={p.refresh} />
      }
      ListHeaderComponent={
        <View>
          <LibrarySwitch value={p.kind} onChange={p.changeKind} />
          <PinnedLibraryHeader {...p} renderItem={row} onDragging={setDraggingPin} />
          {!!p.error && <Text onPress={p.refresh}>{p.error} · 重试</Text>}
        </View>
      }
      ListEmptyComponent={p.all?.collapsed ? undefined :
        <Text style={{ color: tokens.fgSoft }}>暂无匹配资料</Text>
      }
      renderItem={({ item }) => row(item)}
    />
  );
}
