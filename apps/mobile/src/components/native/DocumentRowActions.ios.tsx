import type { ComponentProps, ReactNode } from "react";
import {
  Button,
  ContextMenu,
  Divider,
  SwipeActions,
  Menu,
  HStack,
  Image,
} from "@expo/ui/swift-ui";
import {
  disabled,
  onAppear,
  tint,
  buttonStyle,
  accessibilityLabel,
  frame,
  foregroundStyle,
} from "@expo/ui/swift-ui/modifiers";
import type { DocumentActions } from "@/lib/browse/use-document-actions";
import { useTheme } from "@/lib/theme";
import { useDocumentMenu } from "./use-document-menu";

export function DocumentRowActions({
  id,
  recent,
  actions,
  children,
  modifiers,
  showActions,
  reorderable,
}: {
  id: string;
  recent?: boolean;
  showActions?: boolean;
  reorderable?: boolean;
  actions: DocumentActions;
  children: ReactNode;
  modifiers?: ComponentProps<typeof SwipeActions>["modifiers"];
}) {
  const { tokens } = useTheme();
  const menu = useDocumentMenu(id, actions);
  const items = menu.items.flatMap((item, index) => [
    ...(item.destructive ? [<Divider key="separator" />] : []),
    <Button
      key={item.id}
      label={item.title}
      systemImage={item.symbol}
      role={item.destructive ? "destructive" : "default"}
      modifiers={[
        disabled(!menu.available),
        ...(index === 0 ? [onAppear(menu.refresh)] : []),
      ]}
      onPress={() => actions.perform(id, item.id)}
    />,
  ]);
  const context = reorderable ? children : (
    <ContextMenu>
      <ContextMenu.Trigger>{children}</ContextMenu.Trigger>
      <ContextMenu.Items>{items}</ContextMenu.Items>
    </ContextMenu>
  );
  return (
    <SwipeActions modifiers={modifiers}>
      {showActions ? (
        <HStack spacing={0}>
          {context}
          <Button
            onPress={() => actions.add(id)}
            modifiers={[
              buttonStyle("plain"),
              accessibilityLabel(
                actions.kind === "documents" ? "新建子页" : "新建记录",
              ),
            ]}
          >
            <Image
              systemName="plus"
              size={16}
              modifiers={[
                frame({ width: 44, height: 44 }),
                foregroundStyle(tokens.fgSoft),
              ]}
            />
          </Button>
          <Menu
            label={
              <Image
                systemName="ellipsis"
                size={18}
                modifiers={[
                  frame({ width: 44, height: 44 }),
                  foregroundStyle(tokens.fgSoft),
                ]}
              />
            }
            modifiers={[accessibilityLabel("更多操作")]}
          >
            {items}
          </Menu>
        </HStack>
      ) : (
        context
      )}
      <SwipeActions.Actions edge="trailing" allowsFullSwipe>
        <Button
          label={recent ? "移出最近" : "删除"}
          systemImage={recent ? "clock.badge.xmark" : "trash"}
          // Let the successful mutation remove the row; failed writes remain visible.
          modifiers={[tint(recent ? tokens.muted : tokens.danger)]}
          onPress={() =>
            recent ? actions.removeRecent(id) : actions.deleteDirect(id)
          }
        />
      </SwipeActions.Actions>
    </SwipeActions>
  );
}
