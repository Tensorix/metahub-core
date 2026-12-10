import { Stack } from "expo-router";
import { useState } from "react";
import { FlatList, Pressable, Text, View, Platform } from "react-native";
import { useTheme } from "@/lib/theme";
import { useSites } from "@/lib/navigation/use-sites";
import { DraggablePins } from "@/components/native/DraggablePins";
import { ListDisclosure } from "@/components/native/PinnedLibraryHeader";
import { NativeMenu } from "@/components/native/NativeMenu";
import { BrowseIcon } from "@/components/BrowseIcon";
import { useListPins } from "@/lib/browse/use-list-pins";
import type { MobileSite } from "@/lib/navigation/sites";
import { SiteShortcut } from "@/components/SiteShortcut";
import { SiteIcon } from "@/components/SiteIcon";
import { EmptyState } from "@/components/EmptyState";
import { ErrorBanner } from "@/components/ErrorBanner";
export default function SitesScreen() {
  const { tokens } = useTheme();
  const sites = useSites();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [draggingPin, setDraggingPin] = useState(false);
  const pins = useListPins("sites");
  const items = (sites.data ?? []).filter((site) =>
    site.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const hideAll = !query.trim() && items.length > 0 && pins.all.collapsed;
  const byId = new Map(items.map((site) => [site.id, site]));
  const pinned = pins.ids.flatMap((id) => byId.get(id) ?? []);
  const open = (item: MobileSite) => {
    setError(null);
    void sites.open(item).catch(() => setError("站点暂时无法打开，请稍后重试"));
  };
  const siteMenu = (item: MobileSite) => (
    <NativeMenu
      label={item.title + "，更多操作"}
      iconOnly
      items={[
        {
          id: "pin",
          title: pins.ids.includes(item.id) ? "取消置顶" : "置顶",
          onPress: () => {
            try {
              pins.toggle(item.id);
            } catch {
              setError("未能保存置顶设置，请重试");
            }
          },
        },
        ...(item.url
          ? [
              {
                id: "published",
                title: "打开发布版",
                onPress: () =>
                  void sites
                    .published(item)
                    ?.catch(() => setError("发布版暂时无法打开")),
              },
            ]
          : []),
      ]}
    />
  );
  return (
    <>
      <Stack.Screen
        options={{
          title: "Sites",
          headerTintColor: tokens.fg,
          ...(Platform.OS === "ios"
            ? {
                headerTransparent: true,
                headerShadowVisible: false,
                headerLargeTitleShadowVisible: false,
                headerLargeStyle: { backgroundColor: "transparent" },
                headerBlurEffect: "none",
                headerSearchBarOptions: {
                  placeholder: "查找站点",
                  hideWhenScrolling: true,
                  placement: "stacked",
                  onChangeText: (e) => setQuery(e.nativeEvent.text),
                  onCancelButtonPress: () => setQuery(""),
                },
              }
            : { headerStyle: { backgroundColor: tokens.bg } }),
        }}
      />
      <FlatList
        style={{ flex: 1, backgroundColor: tokens.bg }}
        scrollEnabled={!draggingPin}
        data={hideAll ? [] : items}
        keyExtractor={(s) => s.id}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 20, paddingBottom: 48 }}
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 12 }}>
            <Text
              style={{ color: tokens.fgSoft, fontSize: 15, lineHeight: 22 }}
            >
              你的站点与小工具。打开后会出现在首页。
            </Text>
            {sites.error ? (
              <ErrorBanner message="站点列表加载失败" onRetry={sites.refetch} />
            ) : null}
            {error ? <ErrorBanner message={error} /> : null}
            {!!pinned.length && (
              <>
                <ListDisclosure label="已置顶"
                  collapsed={pins.collapsed}
                  toggleCollapsed={pins.toggleCollapsed}
                  count={pinned.length}
                />
                {!pins.collapsed && (
                  <DraggablePins grid items={pinned} idOf={s => s.id} titleOf={s => s.title}
                    move={pins.move} onDragging={setDraggingPin} renderItem={site => (
                      <View
                        key={site.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "flex-start",
                        }}
                      >
                        <SiteShortcut
                          title={site.title}
                          iconUris={sites.iconUris(site)}
                          onPress={() => open(site)}
                        />
                        {siteMenu(site)}
                      </View>
                    )} />
                )}
              </>
            )}
            {!query.trim() && items.length > 0 && <ListDisclosure label="全部站点"
              collapsed={pins.all.collapsed} toggleCollapsed={pins.all.toggle} />}
          </View>
        }
        renderItem={({ item }) => (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              borderTopWidth: 1,
              borderColor: tokens.line,
            }}
          >
            <Pressable
              accessibilityRole="button"
              onPress={() => open(item)}
              style={{
                flex: 1,
                minHeight: 64,
                flexDirection: "row",
                gap: 12,
                alignItems: "center",
              }}
            >
              <SiteIcon uris={sites.iconUris(item)} size={22} fallback={<BrowseIcon kind="site" />} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  numberOfLines={2}
                  style={{ color: tokens.fg, fontSize: 16, fontWeight: "500" }}
                >
                  {item.title}
                </Text>
                <Text style={{ color: tokens.fgSoft, fontSize: 13 }}>
                  {!item.hasEntry
                    ? "入口文件尚未同步"
                    : sites.missing(item.id).length
                      ? "正在准备资源"
                      : "可离线使用"}
                </Text>
              </View>
            </Pressable>
            {siteMenu(item)}
          </View>
        )}
        ListEmptyComponent={
          hideAll ? undefined : sites.loading ? (
            <EmptyState title="正在读取站点…" />
          ) : !sites.error ? (
            <EmptyState
              title={query ? "没有匹配的站点" : "还没有 Sites"}
              hint="在桌面端创建并同步站点后，这里会自动出现"
            />
          ) : undefined
        }
      />
    </>
  );
}
