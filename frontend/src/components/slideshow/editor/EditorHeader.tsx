import { ArrowLeft, Play, Redo2, Settings2, Undo2 } from "lucide-react";
import { nameProblem } from "@/lib/slideshowEdit";
import type { SaveStatus } from "./useAutosave";
import { ToolButton, toolButton } from "./EditorToolbar";

interface EditorHeaderProps {
  name: string;
  onRename: (name: string) => void;
  status: SaveStatus;
  onRetry: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  canPlay: boolean;
  onPlay: () => void;
  settingsOpen: boolean;
  settingsId: string;
  onToggleSettings: () => void;
  onClose: () => void;
}

// What the save status line says.
function statusText(status: SaveStatus): string {
  switch (status.kind) {
    case "saved":
      return "Saved";
    case "pending":
    case "saving":
      return "Saving…";
    case "failed":
    case "gone":
      return status.message;
    case "conflict":
      return "Not saved";
  }
}

// The editor's top row: Close, the name, whether the changes are saved, Undo and Redo, Play and the
// slideshow's settings. On a phone held upright the save status takes a row of its own under it.
export function EditorHeader(props: EditorHeaderProps) {
  const { status } = props;
  const problem = nameProblem(props.name);
  const trouble = status.kind === "failed" || status.kind === "gone" || status.kind === "conflict";
  return (
    <header className="flex shrink-0 flex-wrap items-center gap-x-0.5 gap-y-0 border-b px-1 py-1 sm:gap-x-1 sm:px-2">
      <button type="button" onClick={props.onClose} aria-label="Close" title="Close (Escape)" className={toolButton}>
        <ArrowLeft className="h-5 w-5" aria-hidden="true" />
      </button>
      <input
        type="text"
        aria-label="Slideshow name"
        value={props.name}
        autoComplete="off"
        aria-invalid={problem !== null || undefined}
        onChange={(e) => props.onRename(e.target.value)}
        className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-base font-semibold outline-none hover:border-border focus-visible:border-border focus-visible:ring-2 focus-visible:ring-primary aria-[invalid=true]:border-destructive touch:min-h-11"
      />
      <div className="order-last flex w-full min-w-0 items-center gap-2 px-2 text-xs sm:order-none sm:w-auto sm:max-w-[40%]">
        <p
          role="status"
          data-save-status={status.kind}
          className={trouble ? "min-w-0 text-destructive" : "min-w-0 text-muted-foreground"}
        >
          {statusText(status)}
        </p>
        {status.kind === "failed" && (
          <button
            type="button"
            onClick={props.onRetry}
            className="shrink-0 rounded border px-2 py-0.5 font-medium hover:bg-muted touch:min-h-11"
          >
            Retry
          </button>
        )}
      </div>
      <ToolButton label="Undo" icon={Undo2} enabled={props.canUndo} onClick={props.onUndo} shortcut="Ctrl+Z" keyshortcuts="Control+Z" wide={false} />
      <ToolButton
        label="Redo"
        icon={Redo2}
        enabled={props.canRedo}
        onClick={props.onRedo}
        shortcut="Ctrl+Shift+Z"
        keyshortcuts="Control+Shift+Z Control+Y"
        wide={false}
      />
      <ToolButton label="Play slideshow" icon={Play} enabled={props.canPlay} onClick={props.onPlay} />
      <ToolButton
        label="Settings"
        icon={Settings2}
        enabled
        onClick={props.onToggleSettings}
        aria-expanded={props.settingsOpen}
        aria-controls={props.settingsOpen ? props.settingsId : undefined}
      />
    </header>
  );
}
