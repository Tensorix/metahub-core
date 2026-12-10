import type { DocumentActions } from "@/lib/browse/use-document-actions";
import type { LibraryKind, Row } from "../../lib/browse/library";
import type { MovePin } from "../../../../../src/shared/list-pins";
export interface ListProps {
  actions: DocumentActions;
  kind: LibraryKind;
  changeKind(kind: LibraryKind): void;
  rows: Row[];
  pinned?: Row[];
  movePin: MovePin;
  all?: { collapsed: boolean; toggle(): void };
  collapsed: boolean;
  toggleCollapsed(): void;
  open(row: Row): void;
  toggle(row: Row): void;
  more(row: Row): void;
  refresh(): Promise<void>;
  refreshing: boolean;
  error: string;
}
