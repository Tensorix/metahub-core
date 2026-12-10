import { Button, Image, Menu } from "@expo/ui/swift-ui";
import { accessibilityLabel, disabled, frame } from "@expo/ui/swift-ui/modifiers";

import { NativeHost } from "./NativeHost";
import type { NativeMenuProps } from "./NativeMenu.types";

export type { NativeMenuItem, NativeMenuProps } from "./NativeMenu.types";

export function NativeMenu({ label, items, iconOnly, testID }: NativeMenuProps) {
  return (
    <NativeHost matchContents>
      <Menu label={iconOnly ? <Image systemName="ellipsis" size={18} modifiers={[frame({ width: 44, height: 44 })]} /> : label} modifiers={[accessibilityLabel(label)]} testID={testID}>
        {items.map((item) => (
          <Button
            key={item.id}
            label={item.title}
            role={item.destructive ? "destructive" : "default"}
            modifiers={[disabled(!!item.disabled)]}
            onPress={item.onPress}
          />
        ))}
      </Menu>
    </NativeHost>
  );
}
