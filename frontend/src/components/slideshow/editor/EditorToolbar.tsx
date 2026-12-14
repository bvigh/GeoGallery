import type { ReactNode } from "react";
import { ArrowDownWideNarrow, ChevronLeft, ChevronRight, Copy, PlayCircle, Plus, Trash2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

// A button that is off is aria-disabled, never disabled: a disabled button would drop the keyboard
// focus to <body>, and a click on it does nothing.
export const toolButton =
  "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent touch:min-h-11 touch:min-w-11";

export function ToolButton({
  label,
  icon: Icon,
  enabled,
  onClick,
  shortcut,
  keyshortcuts,
  wide = true,
  children,
  className,
  ...rest
}: {
  label: string;
  icon: LucideIcon;
  enabled: boolean;
  onClick: () => void;
  // Said in the tooltip: "Undo (Ctrl+Z)".
  shortcut?: string;
  keyshortcuts?: string;
  // The label shows beside the icon from sm on; below, the icon alone and the label for assistive
  // technology.
  wide?: boolean;
  children?: ReactNode;
  className?: string;
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
}) {
  return (
    <button
      type="button"
      title={shortcut ? `${label} (${shortcut})` : label}
      aria-keyshortcuts={keyshortcuts}
      aria-disabled={!enabled || undefined}
      onClick={() => enabled && onClick()}
      className={cn(toolButton, className)}
      {...rest}
    >
      <Icon className="h-4 w-4" aria-hidden="true" />
      <span className={wide ? "sr-only sm:not-sr-only" : "sr-only"}>{label}</span>
      {children}
    </button>
  );
}

interface EditorToolbarProps {
  summary: string;
  canAdd: boolean;
  canDuplicate: boolean;
  canRemove: boolean;
  canMoveEarlier: boolean;
  canMoveLater: boolean;
  canSort: boolean;
  canPlayHere: boolean;
  onAdd: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onMove: (delta: -1 | 1) => void;
  onSort: () => void;
  onPlayHere: () => void;
}

// The row above the strip: what can be done to the show and its selection, and how long it is.
export function EditorToolbar(props: EditorToolbarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-1 border-t px-1 py-1 sm:px-2">
      <div role="toolbar" aria-label="Entries" className="flex flex-wrap items-center gap-0.5">
        <ToolButton label="Add items…" icon={Plus} enabled={props.canAdd} onClick={props.onAdd} />
        <ToolButton label="Duplicate" icon={Copy} enabled={props.canDuplicate} onClick={props.onDuplicate} />
        <ToolButton
          label="Remove"
          icon={Trash2}
          enabled={props.canRemove}
          onClick={props.onRemove}
          shortcut="Delete"
          keyshortcuts="Delete"
        />
        <ToolButton
          label="Move earlier"
          icon={ChevronLeft}
          enabled={props.canMoveEarlier}
          onClick={() => props.onMove(-1)}
          shortcut="Alt+←"
          keyshortcuts="Alt+ArrowLeft"
        />
        <ToolButton
          label="Move later"
          icon={ChevronRight}
          enabled={props.canMoveLater}
          onClick={() => props.onMove(1)}
          shortcut="Alt+→"
          keyshortcuts="Alt+ArrowRight"
        />
        <ToolButton label="Sort by time" icon={ArrowDownWideNarrow} enabled={props.canSort} onClick={props.onSort} />
        <ToolButton label="Play from here" icon={PlayCircle} enabled={props.canPlayHere} onClick={props.onPlayHere} />
      </div>
      <p className="ml-auto px-1 text-xs text-muted-foreground tabular-nums" data-show-summary="">
        {props.summary}
      </p>
    </div>
  );
}
