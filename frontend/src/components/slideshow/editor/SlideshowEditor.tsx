import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { X } from "lucide-react";
import { api, ApiError } from "@/api/client";
import { SlideshowPlayer } from "@/components/slideshow/SlideshowPlayer";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { keepTabInside } from "@/lib/focusTrap";
import { useCloseOnBack } from "@/lib/history";
import { entryPathOf } from "@/lib/pathEdit";
import {
  activeEntry,
  activeIndex,
  canAdd,
  canDuplicate,
  canMove,
  canRedo,
  canUndo,
  droppedMediaIds,
  editorReducer,
  initialEditor,
  isInTimeOrder,
  mediaCounts,
  MAX_ENTRIES,
  selectedEntries,
  toPlayerEntries,
  type AddPlacement,
  type EditorDoc,
} from "@/lib/slideshowEdit";
import { browserTimeZone } from "@/lib/time";
import { listenVideoKeys } from "@/lib/videoKeys";
import type {
  CameraPath,
  MediaTile,
  SavedSlideshow,
  SlideshowEntry,
  SlideshowItemDetails,
  SlideshowSaveResult,
  SlideshowSettings,
} from "@/types";
import { AddItemsDialog } from "./AddItemsDialog";
import type { Clip } from "./clip";
import { EditorHeader } from "./EditorHeader";
import { EditorStage, type UrlCache, type VideoControls } from "./EditorStage";
import { EditorToolbar } from "./EditorToolbar";
import {
  CONFLICT,
  CONFLICT_DETAIL,
  droppedNotice,
  NO_ENTRIES,
  pathSummary,
  pathUndone,
  RELOAD_FAILED,
  showSummary,
  UNSAVED_CONFIRM,
} from "./editorText";
import { EntryPanel, SettingsSection } from "./EntryPanel";
import { EntryStrip } from "./EntryStrip";
import type { PathStage } from "./pathStage";
import { PREVIEW_COLUMN } from "./stage";
import { TILE_URL_FRESH_MS } from "./strip";
import { SAVE_GONE, useAutosave } from "./useAutosave";
import { useItemKeyframes } from "./useItemKeyframes";

// The editor of a saved slideshow (#103; docs/slideshow.md, Step 2, "The editor"): a fullscreen
// view at z-[1000] over its host. The props are the contract its hosts (SlideshowView) build
// against.
export interface SlideshowEditorProps {
  // The slideshow as GET /api/slideshows/{id}?include=tile gave it. Its author is the caller.
  // Read when the editor mounts; another slideshow is another editor (a new key).
  initial: SavedSlideshow;
  // The editor's URL (routes.ts' slideshowRoute(albumId, id, true)), or null to keep the URL of
  // what is under it (opened from the Trips page).
  url: string | null;
  currentUserId: string;
  // Closed by its button, Escape or the back gesture, once nothing is left unsaved (or the user
  // agreed to lose it).
  onClose: () => void;
  // After every stored save, with the slideshow as stored: a host's list follows its name and length.
  onSaved?: (show: SavedSlideshow) => void;
}

// The player over the editor (Play, Play from here): the show as it was when it opened, and the
// entries' keys then, to find the entry it closed on.
interface OpenPlayer {
  id: number;
  title: string;
  entries: SlideshowEntry[];
  settings: SlideshowSettings;
  keys: string[];
  startIndex: number;
}

type Reload = { status: "idle" } | { status: "loading" } | { status: "failed"; message: string };

// Text goes to a field where a key types; a checkbox or a radio button takes no text, so Ctrl+Z
// after ticking one still undoes.
function typesText(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) {
    return !["checkbox", "radio", "range", "button", "submit", "reset", "color", "file"].includes(target.type);
  }
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
}

// Where Space is not the video's: the strip, where it ticks an entry, and the controls a keyboard
// user presses with it.
function spaceBelongsTo(target: Element | null): boolean {
  return !!target?.closest('[role="listbox"], button, a[href], [role="option"], [role="slider"]');
}

// The editor: the active entry on a stage at the top, the selected entries' settings beside it
// (below it on a phone held upright), the toolbar, and the entries as a strip of tiles at the
// bottom. Every change goes through editorReducer, and useAutosave sends the slideshow a second
// after the last one. Its keys and focus are those of the other fullscreen views: the focus comes
// in as it opens and goes back as it closes, Tab stays inside, and Escape and back close it once
// nothing is left unsaved.
export function SlideshowEditor({ initial, url, currentUserId, onClose, onSaved }: SlideshowEditorProps) {
  const [state, dispatch] = useReducer(editorReducer, initial, initialEditor);
  const [zone] = useState(browserTimeZone);
  const settingsId = useId();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [player, setPlayer] = useState<OpenPlayer | null>(null);
  const [dropped, setDropped] = useState(0);
  const [reload, setReload] = useState<Reload>({ status: "idle" });
  // The back gesture took the view's history entry, and the close it asked for is still deciding
  // (a save to wait for, a question to answer). Kept open, the editor gets a new entry.
  const [entryTaken, setEntryTaken] = useState(false);
  // What the screen reader hears of what the editor did by itself (a save that dropped entries), and
  // of what a camera path change, its undo or its redo did.
  const [announcement, setAnnouncement] = useState("");
  const [failedTiles, setFailedTiles] = useState<ReadonlySet<string>>(new Set());

  const rootRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<VideoControls | null>(null);
  const urlCache = useRef<UrlCache>(new Map()).current;
  // When each item's tile URL came, by media ID, for the tiles that fail on old data.
  const tileAges = useRef(new Map<string, number>());
  const tileRefresh = useRef<AbortController | null>(null);
  const reloadRef = useRef<AbortController | null>(null);
  const opened = useRef(0);
  const closing = useRef(false);
  // False once the editor has unmounted: a close still waiting for its save then has nothing left
  // to ask about or to close.
  const alive = useRef(true);

  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleSaved = useCallback((result: SlideshowSaveResult, sent: EditorDoc) => {
    const gone = droppedMediaIds(sent, result);
    if (gone.length > 0) dispatch({ type: "dropMedia", mediaIds: gone });
    if (result.dropped > 0) {
      setDropped(result.dropped);
      setAnnouncement(droppedNotice(result.dropped));
    }
    onSavedRef.current?.(result);
  }, []);

  const autosave = useAutosave({ slideshowId: initial.id, version: initial.version, doc: state.doc, onSaved: handleSaved });
  const autosaveRef = useRef(autosave);
  autosaveRef.current = autosave;

  const doc = state.doc;
  const entries = doc.entries;
  const active = activeEntry(state);
  const selected = useMemo(() => selectedEntries(state), [state]);
  const playerOpen = player !== null;
  // The item on the stage's own keyframes, which a 360° video entry without a path of its own
  // follows: the stage draws it along them, and the Keyframes section lists them.
  const itemKeyframes = useItemKeyframes(active?.item ?? null);
  // The stage of the entry on show, for the Keyframes section's Go to and Update; null while there
  // is none (no entry, the player open over the editor).
  const [pathStage, setPathStage] = useState<PathStage | null>(null);

  // A sentence for the status line. The same one twice in a row is read again: a no-break space
  // makes it another text, where a plain one would be collapsed away and the line would not change.
  const announce = useCallback((text: string) => setAnnouncement((prev) => (prev === text ? `${text}\u00a0` : text)), []);

  // The very array a camera path control gives: the Keyframes section finds where its focus goes
  // after an action by identity.
  const onMotion = useCallback((key: string, motion: CameraPath | null) => dispatch({ type: "setMotion", key, motion }), []);

  // The latest state and keyframes, for undo and redo, which ask the reducer where they lead.
  const stateRef = useRef(state);
  stateRef.current = state;
  const itemKeyframesRef = useRef(itemKeyframes);
  itemKeyframesRef.current = itemKeyframes;

  // Undo and redo, by the header's buttons and by the keys. A step that changes the camera path of
  // the entry on the stage says so, with the path it leaves: a path is changed through buttons
  // whose result a screen reader user hears, and an undo of one would otherwise change the stage
  // and the keyframe list without a word. Other steps stay silent.
  const undoRedo = useCallback(
    (redo: boolean) => {
      const action = { type: redo ? "redo" : "undo" } as const;
      const before = stateRef.current;
      const after = editorReducer(before, action);
      if (after === before) return;
      dispatch(action);
      const was = activeEntry(before);
      const now = activeEntry(after);
      if (!was || !now || was.key !== now.key || was.motion === now.motion) return;
      const length = entryPathOf(now.item.media_type, now.motion)?.length ?? null;
      announce(pathUndone(redo, pathSummary(now, length, after.doc.settings, itemKeyframesRef.current)));
    },
    [announce],
  );

  // ── Opening and closing ────────────────────────────────────────────────────

  // Before anything inside takes it: the focus comes into the editor, and goes back to what opened
  // it when it closes (the host gives it back too when that is gone).
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus();
    const now = Date.now();
    for (const e of initial.entries) tileAges.current.set(e.media_id, now);
    return () => {
      if (opener && opener !== document.body && opener.isConnected) opener.focus();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, as the editor opens

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      tileRefresh.current?.abort();
      reloadRef.current?.abort();
    };
  }, []);

  // Closes once nothing is left unsaved: a save waiting for its delay or in flight is sent and
  // waited for; one that failed is tried once more. Changes that still cannot be stored (a failure,
  // a conflict, a slideshow that is gone) are lost only when the author agrees. Resolves whether it
  // closed. One that the editor's unmounting overtakes (a second back left the page under it while
  // the save was waited for) neither asks nor closes: flush says false once the editor is gone,
  // even for a save that was stored.
  const requestClose = useCallback(async (): Promise<boolean> => {
    if (closing.current) return false;
    closing.current = true;
    try {
      let stored = !autosaveRef.current.dirty;
      if (!stored) stored = await autosaveRef.current.flush();
      if (!alive.current) return false;
      if (!stored && !window.confirm(UNSAVED_CONFIRM)) return false;
      onCloseRef.current();
      return true;
    } finally {
      closing.current = false;
    }
  }, []);

  // Back has already left the view's entry when this runs. A close the author called off gets a new
  // one, so back still closes the editor.
  const closeOnBack = useCallback(() => {
    setEntryTaken(true);
    void requestClose().then((closed) => {
      if (!closed) setEntryTaken(false);
    });
  }, [requestClose]);
  useCloseOnBack(closeOnBack, !entryTaken, url);

  // ── Keys ───────────────────────────────────────────────────────────────────

  const latest = useRef({ playerOpen, requestClose });
  latest.current = { playerOpen, requestClose };

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (keyBelongsToDialog(e)) return;
      // The player over the editor takes every key itself.
      if (latest.current.playerOpen) return;
      if (e.key === "Tab") {
        keepTabInside(e, rootRef.current);
        return;
      }
      if (typesText(e.target)) return;
      const ctrl = e.ctrlKey || e.metaKey;
      const letter = e.key.toLowerCase();
      if (ctrl && !e.altKey && letter === "z") {
        e.preventDefault();
        undoRedo(e.shiftKey);
        return;
      }
      if (ctrl && !e.altKey && !e.shiftKey && letter === "y") {
        e.preventDefault();
        undoRedo(true);
        return;
      }
      if (ctrl || e.altKey) return;
      if (e.key === "Escape") {
        void latest.current.requestClose();
        return;
      }
      if (e.repeat || e.shiftKey) return;
      if (letter === "i") controlsRef.current?.setStartHere();
      else if (letter === "o") controlsRef.current?.setEndHere();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undoRedo]);

  // The key listenVideoKeys asks about, which it does not pass: noted by a capture listener added
  // before its own, so it runs first.
  const videoKey = useRef<string | null>(null);
  useEffect(() => {
    const note = (e: KeyboardEvent) => {
      videoKey.current = e.code;
    };
    window.addEventListener("keydown", note, true);
    return () => window.removeEventListener("keydown", note, true);
  }, []);

  // Space and M play and mute the stage's video, through the one listener every player uses. Space
  // is not the video's in the strip, where it ticks an entry, nor on a button, which it presses; M
  // is the video's there too.
  useEffect(
    () =>
      listenVideoKeys(() => {
        if (latest.current.playerOpen) return null;
        const controls = controlsRef.current;
        if (!controls) return null;
        if (videoKey.current === "Space" && spaceBelongsTo(document.activeElement)) return null;
        return { togglePlayback: controls.togglePlayback, toggleMute: controls.toggleMute };
      }),
    [],
  );

  // ── The player ─────────────────────────────────────────────────────────────

  function openPlayer(startIndex: number) {
    if (entries.length === 0) return;
    opened.current += 1;
    const show: OpenPlayer = {
      id: opened.current,
      title: doc.name.trim(),
      entries: toPlayerEntries(doc),
      settings: doc.settings,
      keys: entries.map((e) => e.key),
      startIndex: Math.min(Math.max(startIndex, 0), entries.length - 1),
    };
    // flushSync: the player mounts inside this click, where its video elements may be given sound.
    flushSync(() => setPlayer(show));
  }

  // The entry the show was on becomes the one on the stage.
  function closePlayer(index: number) {
    const key = player?.keys[index];
    setPlayer(null);
    if (key !== undefined && state.doc.entries.some((e) => e.key === key)) dispatch({ type: "select", key, mode: "only" });
  }

  // ── Saving ─────────────────────────────────────────────────────────────────

  // The conflict's Reload: the slideshow as stored now replaces what is on screen, and saving
  // starts again from its version.
  async function reloadShow() {
    if (reload.status === "loading") return;
    reloadRef.current?.abort();
    const controller = new AbortController();
    reloadRef.current = controller;
    setReload({ status: "loading" });
    try {
      const show = await api.getSlideshow(initial.id, { includeTiles: true, signal: controller.signal });
      if (controller.signal.aborted) return;
      dispatch({ type: "reset", show });
      autosaveRef.current.reset(show);
      const now = Date.now();
      for (const e of show.entries) tileAges.current.set(e.media_id, now);
      setDropped(0);
      setReload({ status: "idle" });
    } catch (e) {
      if (controller.signal.aborted) return;
      console.error("Failed to load the slideshow again:", e);
      setReload({ status: "failed", message: e instanceof ApiError && e.status === 404 ? SAVE_GONE : RELOAD_FAILED });
    }
  }

  // ── Tiles ──────────────────────────────────────────────────────────────────

  // A tile that fails on old data most likely has a URL that ran out: the slideshow is asked for
  // again, one request at a time, and every entry of the items it names takes the new tile.
  const onTileFailed = useCallback(
    (tileUrl: string, mediaId: string) => {
      setFailedTiles((prev) => (prev.has(tileUrl) ? prev : new Set(prev).add(tileUrl)));
      const at = tileAges.current.get(mediaId) ?? 0;
      if (Date.now() - at < TILE_URL_FRESH_MS || tileRefresh.current) return;
      const controller = new AbortController();
      tileRefresh.current = controller;
      api
        .getSlideshow(initial.id, { includeTiles: true, signal: controller.signal })
        .then((show) => {
          if (controller.signal.aborted) return;
          const tiles: Record<string, MediaTile | null> = {};
          const now = Date.now();
          for (const e of show.entries) {
            tiles[e.media_id] = e.item.tile ?? null;
            tileAges.current.set(e.media_id, now);
          }
          dispatch({ type: "setTiles", tiles });
        })
        .catch((e) => {
          if (!controller.signal.aborted) console.error("Failed to load the strip's tiles again:", e);
        })
        .finally(() => {
          if (tileRefresh.current === controller) tileRefresh.current = null;
        });
    },
    [initial.id],
  );

  // ── Actions ────────────────────────────────────────────────────────────────

  function addItems(items: SlideshowItemDetails[], placement: AddPlacement) {
    const now = Date.now();
    for (const item of items) tileAges.current.set(item.id, now);
    dispatch({ type: "add", items, placement });
  }

  const onClip = useCallback((key: string, clip: Clip, coalesce?: string) => {
    dispatch({ type: "setClip", key, start: clip.start, end: clip.end, coalesce });
  }, []);

  // Each reads every entry: worked out again only when the entries change, not on every letter
  // of the name.
  const counts = useMemo(() => (addOpen ? mediaCounts(doc) : new Map<string, number>()), [addOpen, doc]);
  const inTimeOrder = useMemo(() => isInTimeOrder(doc), [doc.entries]); // eslint-disable-line react-hooks/exhaustive-deps -- the order is the entries'
  const summary = useMemo(() => showSummary(doc), [doc.entries, doc.settings.photo_s]); // eslint-disable-line react-hooks/exhaustive-deps -- the length is the entries' and the default photo time's
  const status = autosave.status;
  const index = activeIndex(state);

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Edit slideshow: ${doc.name}`}
      tabIndex={-1}
      className="fixed inset-0 z-[1000] flex flex-col bg-background text-foreground outline-none"
    >
      <EditorHeader
        name={doc.name}
        onRename={(name) => dispatch({ type: "rename", name, coalesce: "name" })}
        status={status}
        onRetry={autosave.retry}
        canUndo={canUndo(state)}
        canRedo={canRedo(state)}
        onUndo={() => undoRedo(false)}
        onRedo={() => undoRedo(true)}
        canPlay={entries.length > 0}
        onPlay={() => openPlayer(0)}
        settingsOpen={settingsOpen}
        settingsId={settingsId}
        onToggleSettings={() => setSettingsOpen((open) => !open)}
        onClose={() => void requestClose()}
      />

      {status.kind === "conflict" && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-destructive/10 px-3 py-2 text-sm">
          <p>
            <span className="font-medium">{CONFLICT}</span> {CONFLICT_DETAIL}
          </p>
          <button
            type="button"
            aria-disabled={reload.status === "loading" || undefined}
            onClick={() => void reloadShow()}
            className="rounded border px-3 py-1 font-medium hover:bg-muted aria-disabled:opacity-50 touch:min-h-11"
          >
            {reload.status === "loading" ? "Reloading…" : "Reload"}
          </button>
          {reload.status === "failed" && <p className="text-destructive">{reload.message}</p>}
        </div>
      )}
      {dropped > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b bg-muted/60 px-3 py-1.5 text-sm">
          <p className="min-w-0 flex-1">{droppedNotice(dropped)}</p>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setDropped(0)}
            className="flex items-center justify-center rounded p-1 hover:bg-muted touch:min-h-11 touch:min-w-11"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* One scrolling column on a phone (held either way); the stage beside the panel from sm on. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto sm:flex-row sm:overflow-clip-safe short:flex-col short:overflow-y-auto">
        <section aria-label="Preview" className={PREVIEW_COLUMN}>
          <EditorStage
            entry={active}
            hidden={playerOpen}
            urlCache={urlCache}
            controlsRef={controlsRef}
            onClip={onClip}
            timeZone={zone}
            emptyText={NO_ENTRIES}
            settings={doc.settings}
            itemKeyframes={itemKeyframes}
            onPathStage={setPathStage}
            onMotion={onMotion}
            announce={announce}
          />
        </section>
        <aside
          aria-label="Entry settings"
          className="shrink-0 space-y-4 p-3 sm:w-80 sm:overflow-y-auto sm:border-l short:w-auto short:overflow-visible short:border-l-0"
        >
          {settingsOpen && <SettingsSection id={settingsId} name={doc.name} settings={doc.settings} dispatch={dispatch} />}
          <EntryPanel
            selected={selected}
            settings={doc.settings}
            dispatch={dispatch}
            timeZone={zone}
            active={active}
            activePosition={index + 1}
            // Only the active entry's: a stage of the entry before it, not yet gone, is none.
            pathStage={pathStage?.entryKey === active?.key ? pathStage : null}
            itemKeyframes={itemKeyframes}
            announce={announce}
          />
        </aside>
      </div>

      <EditorToolbar
        summary={summary}
        canAdd={canAdd(state, 1)}
        canDuplicate={canDuplicate(state)}
        canRemove={state.selected.length > 0}
        canMoveEarlier={canMove(state, -1)}
        canMoveLater={canMove(state, 1)}
        canSort={!inTimeOrder}
        canPlayHere={index >= 0}
        onAdd={() => setAddOpen(true)}
        onDuplicate={() => dispatch({ type: "duplicate" })}
        onRemove={() => dispatch({ type: "remove" })}
        onMove={(delta) => dispatch({ type: "move", delta })}
        onSort={() => dispatch({ type: "sortByTime" })}
        onPlayHere={() => openPlayer(index)}
      />
      <EntryStrip
        state={state}
        settings={doc.settings}
        viewerId={currentUserId}
        timeZone={zone}
        dispatch={dispatch}
        failedTiles={failedTiles}
        onTileFailed={onTileFailed}
        emptyText={NO_ENTRIES}
      />

      <AddItemsDialog
        open={addOpen}
        albumId={initial.album_id}
        counts={counts}
        room={MAX_ENTRIES - entries.length}
        hasSelection={state.selected.length > 0}
        inTimeOrder={inTimeOrder}
        viewerId={currentUserId}
        timeZone={zone}
        onAdd={addItems}
        onClose={() => setAddOpen(false)}
      />

      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {/* Last, so it covers the editor. It reads the show as it was when it opened. */}
      {player && (
        <SlideshowPlayer
          key={player.id}
          title={player.title}
          entries={player.entries}
          settings={player.settings}
          startIndex={player.startIndex}
          currentUserId={currentUserId}
          onClose={closePlayer}
        />
      )}
    </div>
  );
}
