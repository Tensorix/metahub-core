import { useTheme } from "@/lib/theme";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import { View } from "react-native";
import {
  useNativeState,
  Button,
  Image,
  HStack,
  List,
  ZStack,
  Text,
  VStack,
  Spacer,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  accessibilityHidden,
  buttonStyle,
  listStyle,
  scrollContentBackground,
  onAppear,
  onGeometryChange,
  scrollPosition,
  scrollTargetLayout,
  id,
  frame,
  padding,
  alignmentGuide,
  listRowInsets,
  listRowBackground,
  listRowSeparator,
  contentShape,
  shapes,
  foregroundStyle,
  font,
  refreshable,
} from "@expo/ui/swift-ui/modifiers";
import { DocumentRowActions } from "./DocumentRowActions.ios";
import { NativeHost } from "./NativeHost";
import { LibraryKindPicker } from "./LibraryKindPicker.ios";
import type { ListProps } from "./LibraryList.types";
import { replacementAnchor, type Row } from "../../lib/browse/library";
export function LibraryList({
  actions,
  pinned,
  movePin,
  all,
  collapsed,
  toggleCollapsed,
  rows,
  kind,
  changeKind,
  more,
  refresh,
  error,
  toggle,
  open,
}: ListProps) {
  const { tokens } = useTheme();
  const root = useRef<ComponentRef<typeof View>>(null);
  const [rootY, setRootY] = useState(0);
  const [pickerY, setPickerY] = useState<number | null>(null);
  const anchor = useNativeState<string | null>(null);
  const previous = useRef(rows);
  useLayoutEffect(() => {
    const target = replacementAnchor(anchor.value, previous.current, rows);
    if (target) anchor.set(target);
    previous.current = rows;
  }, [anchor, rows]);
  const render = useCallback(
    ({ item, pinnedRow = false }: { item: Row; pinnedRow?: boolean }) => {
      if (item.more)
        return item.error ? (
          <Button
            label={item.title}
            onPress={() => more(item)}
            modifiers={[listRowBackground(tokens.bg)]}
          />
        ) : (
          <Text
            modifiers={[
              listRowBackground(tokens.bg),
              onAppear(() => more(item)),
            ]}
          >
            {item.title}
          </Text>
        );
      const indent = Math.min(item.depth, 6) * 16;
      const symbol =
        kind === "databases"
          ? "tablecells"
          : item.children
            ? "doc.on.doc"
            : "doc.text";
      const rowModifiers = [
        id(pinnedRow ? "pin:" + item.key : item.key),
        listRowBackground(tokens.bg),
        listRowInsets({ top: 4, bottom: 4, leading: 4, trailing: 16 }),
        alignmentGuide("listRowSeparatorLeading", indent + 44 + 28 + 8),
      ];
      const content = (
        <HStack
          spacing={0}
          modifiers={[padding({ leading: indent })]}
        >
          {item.children ? (
            <Button
              onPress={() => toggle(item)}
              modifiers={[
                buttonStyle("plain"),
                accessibilityLabel(
                  (item.expanded ? "折叠" : "展开") + item.title,
                ),
              ]}
            >
              <Image
                systemName={item.expanded ? "chevron.down" : "chevron.right"}
                size={14}
                modifiers={[
                  foregroundStyle({ type: "hierarchical", style: "secondary" }),
                  frame({ width: 44, height: 44 }),
                  contentShape(shapes.rectangle()),
                ]}
              />
            </Button>
          ) : (
            <Spacer modifiers={[frame({ width: 44 })]} />
          )}
          <Button
            onPress={() => open(item)}
            modifiers={[
              buttonStyle("plain"),
              accessibilityLabel(
                item.path ? item.title + "，" + item.path : item.title,
              ),
            ]}
          >
            <HStack
              spacing={8}
              modifiers={[
                frame({ minHeight: 44 }),
                contentShape(shapes.rectangle()),
              ]}
            >
              <Image
                systemName={symbol}
                size={20}
                modifiers={[
                  frame({ width: 28 }),
                  foregroundStyle({ type: "hierarchical", style: "secondary" }),
                ]}
              />
              <VStack alignment="leading">
                <Text>{item.title}</Text>
                {!!item.path && <Text>{item.path}</Text>}
              </VStack>
              <Spacer minLength={0} />
            </HStack>
          </Button>
        </HStack>
      );
      return (
        <DocumentRowActions
          key={item.key}
          showActions
          reorderable={pinnedRow && (pinned?.length ?? 0) > 1}
          id={item.key}
          actions={actions}
          modifiers={rowModifiers}
        >
          {content}
        </DocumentRowActions>
      );
    },
    [actions, kind, more, toggle, open, tokens.bg, pinned?.length],
  );
  const disclosure = (title: string, collapsed: boolean, toggle: () => void) => (
    <Button onPress={toggle} modifiers={[buttonStyle("plain"), listRowBackground(tokens.bg),
      accessibilityLabel((collapsed ? "展开" : "收起") + title)]}>
      <HStack spacing={6} modifiers={[frame({ minHeight: 44 })]}>
        <Image systemName={collapsed ? "chevron.right" : "chevron.down"} size={12} />
        <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(tokens.fgSoft)]}>{title}</Text>
        <Spacer />
      </HStack>
    </Button>
  );
  return (
    <View
      ref={root}
      style={{ flex: 1 }}
      onLayout={() => root.current?.measureInWindow((_, y) => setRootY(y))}
    >
      <NativeHost style={{ flex: 1 }}>
        <ZStack alignment="top">
          <List
            modifiers={[
              listStyle("plain"),
              scrollContentBackground("hidden"),
              refreshable(refresh),
              scrollPosition(anchor, { anchor: "top" }),
            ]}
          >
            {/* Scroll this clearance away so content can pass behind the glass. */}
            <Text
              modifiers={[
                frame({ height: 40 }),
                listRowInsets({ top: 0, bottom: 0 }),
                listRowSeparator("hidden"),
                listRowBackground("clear"),
                accessibilityHidden(true),
              ]}
            >
              {" "}
            </Text>
            {!!error && (
              <Button
                label={error + " · 重试"}
                onPress={() => void refresh()}
                modifiers={[listRowBackground(tokens.bg)]}
              />
            )}
            {!!pinned?.length && <>
              {disclosure("已置顶 " + pinned.length, collapsed, toggleCollapsed)}
              {!collapsed && <List.ForEach data={pinned} keyExtractor={item => "pin:" + item.key}
                onMove={pinned.length > 1 ? ([from], to) => {
                  if (from === undefined) return;
                  const source = pinned[from];
                  const target = pinned[to > from ? to - 1 : to];
                  if (source && target) movePin(source.key, target.key, to > from ? "after" : "before");
                } : undefined}>
                {({ item }) => render({ item, pinnedRow: true })}
              </List.ForEach>}
            </>}
            {all && disclosure(kind === "documents" ? "全部文档" : "全部数据表", all.collapsed, all.toggle)}
            {!all?.collapsed && !rows.length && (
              <Text modifiers={[listRowBackground(tokens.bg)]}>
                暂无匹配资料
              </Text>
            )}
            <List.ForEach
              estimatedItemSize={44}
              modifiers={[scrollTargetLayout()]}
              data={rows}
              keyExtractor={(row) => row.key}
            >
              {render}
            </List.ForEach>
          </List>
          {/* Follow the list host's safe area as the title/search bar collapses. */}
          <Text
            modifiers={[
              frame({ width: 168, height: 44 }),
              onGeometryChange(({ y }) => setPickerY(y)),
              accessibilityHidden(true),
            ]}
          >
            {" "}
          </Text>
        </ZStack>
      </NativeHost>
      {pickerY !== null && (
        <LibraryKindPicker
          top={pickerY - rootY + 4}
          kind={kind}
          changeKind={changeKind}
        />
      )}
    </View>
  );
}
