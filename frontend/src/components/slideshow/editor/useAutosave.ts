import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, SLIDESHOW_ITEMS_CHANGED, SLIDESHOW_STALE, api } from "@/api/client";
import { docOfShow, droppedMediaIds, nameProblem, sameContent, toSaveInput, withoutMedia } from "@/lib/slideshowEdit";
import type { EditorDoc } from "@/lib/slideshowEdit";
import type { SavedSlideshow, SlideshowSaveResult } from "@/types";

// The editor's autosave (#103; docs/slideshow.md, Step 2, "Saving"): the whole doc goes to
// PUT /api/slideshows/{id} a second after the author's last change, one save at a time, and the
// hook says how that went. Nothing is kept in the browser: a save that failed waits on screen
// for the next change or Retry.

// What the editor's status line says.
// saved: the doc on screen is stored. pending: a change waits for its delay, or for the save in
// flight to answer. saving: a PUT is in flight. failed: it was refused or got no answer; the
// change is kept and sent again with the next change or retry(). conflict: the slideshow was
// saved from elsewhere since it was loaded; nothing more is sent until reset(). gone: the
// slideshow was deleted, or the caller may no longer change it; nothing more is sent.
export type SaveStatus =
  | { kind: "saved" }
  | { kind: "pending" }
  | { kind: "saving" }
  | { kind: "failed"; message: string }
  | { kind: "conflict" }
  | { kind: "gone"; message: string };

export const SAVE_FAILED = "Could not save. Your changes are kept, and are sent again with your next change.";
export const SAVE_GONE = "This slideshow was deleted, or you are no longer in its album.";
export const SAVE_FORBIDDEN = "Only its author can change this slideshow.";
// The wait after the last change before it is sent.
export const AUTOSAVE_DELAY_MS = 1000;
// A save that met an item leaving the album (a 409 items_changed) is sent again by itself this
// many times in a row; the next such answer is a failure.
export const ITEMS_CHANGED_RETRIES = 2;

export interface AutosaveOptions {
  slideshowId: string;
  // The version the slideshow was loaded at. Read when the hook mounts; it then follows each save
  // and reset().
  version: number;
  // The doc being edited. A new object is a change; one that saves as the last stored doc
  // (sameContent: an undo back to it, say) sends nothing.
  doc: EditorDoc;
  // After every stored save: the slideshow as stored, and the doc that was sent. When
  // result.dropped is above 0, the editor dispatches dropMedia with droppedMediaIds(sent, result):
  // the doc without those entries is what is stored, so it sends nothing more. Never called once
  // the hook has unmounted.
  onSaved?: (result: SlideshowSaveResult, sent: EditorDoc) => void;
  delayMs?: number;
}

export interface Autosave {
  status: SaveStatus;
  // The doc differs from the last one stored; a save in flight still counts. Close asks while it
  // is true and the status is failed, conflict or gone.
  dirty: boolean;
  // The slideshow's version as last stored: the one the next save names.
  version: number;
  // Sends the doc now (a failed save's Retry). Nothing in conflict or gone, or while a save is in
  // flight (the change is sent once it answers).
  retry: () => void;
  // Sends the doc now if it is not stored, also during the delay, and resolves once it is stored
  // (true) or could not be (false: failed, conflict, gone, or the hook unmounted). Close with a
  // pending save calls it first.
  flush: () => Promise<boolean>;
  // After the editor loaded the slideshow again (the conflict's Reload) and dispatched reset with
  // it: the hook takes that slideshow as stored, follows its version and saves again.
  reset: (show: SavedSlideshow) => void;
}

// What the hook is doing, apart from whether the doc is stored: idle shows as saved or pending.
type Phase =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "failed"; message: string }
  | { kind: "conflict" }
  | { kind: "gone"; message: string };

const IDLE: Phase = { kind: "idle" };

function stopped(phase: Phase): boolean {
  return phase.kind === "conflict" || phase.kind === "gone";
}

// What a refused or unanswered save becomes.
function refusal(err: unknown): Phase | "items-changed" {
  if (!(err instanceof ApiError)) return { kind: "failed", message: SAVE_FAILED };
  if (err.status === 409 && err.reason === SLIDESHOW_STALE) return { kind: "conflict" };
  if (err.status === 409 && err.reason === SLIDESHOW_ITEMS_CHANGED) return "items-changed";
  if (err.status === 404) return { kind: "gone", message: SAVE_GONE };
  if (err.status === 403) return { kind: "gone", message: SAVE_FORBIDDEN };
  if (err.status === 400) return { kind: "failed", message: err.reason ?? SAVE_FAILED };
  return { kind: "failed", message: SAVE_FAILED };
}

export function useAutosave({
  slideshowId,
  version: initialVersion,
  doc,
  onSaved,
  delayMs = AUTOSAVE_DELAY_MS,
}: AutosaveOptions): Autosave {
  // Each of these is kept twice: in a ref, which the timers and the save read and write, and in
  // state, which renders the status.
  const [stored, setStored] = useState(doc);
  const [phase, setPhase] = useState<Phase>(IDLE);
  const [version, setVersion] = useState(initialVersion);
  const storedRef = useRef(doc);
  const phaseRef = useRef<Phase>(IDLE);
  const versionRef = useRef(initialVersion);

  const docRef = useRef(doc);
  const idRef = useRef(slideshowId);
  const onSavedRef = useRef(onSaved);
  const delayRef = useRef(delayMs);
  idRef.current = slideshowId;
  onSavedRef.current = onSaved;
  delayRef.current = delayMs;

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A save was asked for (its delay ran out, retry, flush) and has not started: one was in flight.
  const wantRef = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const itemsChangedRef = useRef(0);
  const mountedRef = useRef(false);
  // Raised by reset(), so the answer to a save sent before it changes nothing.
  const generationRef = useRef(0);

  const putPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const isDirty = useCallback(() => !sameContent(docRef.current, storedRef.current), []);

  // The timer calls kick through kickRef: kick is made after schedule, which it calls itself.
  const kickRef = useRef<() => void>(() => {});
  const schedule = useCallback(
    (ms: number) => {
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        wantRef.current = true;
        kickRef.current();
      }, ms);
    },
    [clearTimer],
  );

  // Starts the save that was asked for, when none is in flight and saving has not stopped.
  const kick = useCallback(() => {
    if (!mountedRef.current || inFlightRef.current || !wantRef.current) return;
    wantRef.current = false;
    if (stopped(phaseRef.current)) return;
    if (!isDirty()) {
      if (phaseRef.current.kind === "failed") putPhase(IDLE);
      return;
    }
    const sent = docRef.current;
    const problem = nameProblem(sent.name);
    if (problem !== null) {
      // The server would refuse it: say why without asking. Typing a name sends it.
      putPhase({ kind: "failed", message: problem });
      return;
    }
    const generation = generationRef.current;
    putPhase({ kind: "saving" });
    const save = api.saveSlideshow(idRef.current, toSaveInput(sent, versionRef.current)).then(
      (result) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        itemsChangedRef.current = 0;
        // The entries of items that left the album were not stored: the doc without them is.
        // The editor drops them from its doc too (onSaved), and until it has, the hook already
        // reads its doc without them, so they cause no second save.
        const dropped = droppedMediaIds(sent, result);
        storedRef.current = withoutMedia(sent, dropped);
        docRef.current = withoutMedia(docRef.current, dropped);
        versionRef.current = result.version;
        setStored(storedRef.current);
        setVersion(result.version);
        putPhase(IDLE);
        onSavedRef.current?.(result, sent);
      },
      (err: unknown) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        const next = refusal(err);
        if (next === "items-changed") {
          itemsChangedRef.current++;
          if (itemsChangedRef.current <= ITEMS_CHANGED_RETRIES) {
            // An item left the album while the save ran: the next one drops its entries.
            putPhase(IDLE);
            schedule(delayRef.current);
            return;
          }
          itemsChangedRef.current = 0;
          putPhase({ kind: "failed", message: SAVE_FAILED });
          return;
        }
        itemsChangedRef.current = 0;
        if (next.kind === "failed") console.error("slideshow: save failed", err);
        else {
          clearTimer();
          wantRef.current = false;
        }
        putPhase(next);
      },
    );
    const settled = save
      .catch((err: unknown) => console.error("slideshow: after a save", err))
      .then(() => {
        if (inFlightRef.current === settled) inFlightRef.current = null;
        // A change whose delay ran out during the save goes now.
        kickRef.current();
      });
    inFlightRef.current = settled;
  }, [clearTimer, isDirty, putPhase, schedule]);
  kickRef.current = kick;

  // Every change of the doc (a new object) starts the delay again. One that saves as the stored
  // doc (an undo back to it) waits for nothing, unless a save is in flight: that may store
  // something else.
  useEffect(() => {
    docRef.current = doc;
    if (stopped(phaseRef.current)) return;
    if (phaseRef.current.kind === "failed") putPhase(IDLE);
    if (!inFlightRef.current && sameContent(doc, storedRef.current)) clearTimer();
    else schedule(delayRef.current);
  }, [doc, clearTimer, putPhase, schedule]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // A save in flight still answers, and nothing follows it.
      mountedRef.current = false;
      clearTimer();
      wantRef.current = false;
    };
  }, [clearTimer]);

  const dirty = useMemo(() => !sameContent(doc, stored), [doc, stored]);

  // Leaving the page with a change not stored asks first.
  useEffect(() => {
    if (!dirty) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older browsers ask only when returnValue is set.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty]);

  const retry = useCallback(() => {
    if (!mountedRef.current || stopped(phaseRef.current)) return;
    clearTimer();
    wantRef.current = true;
    kick();
  }, [clearTimer, kick]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (!mountedRef.current) return false;
    if (stopped(phaseRef.current)) return !isDirty();
    clearTimer();
    wantRef.current = true;
    kick();
    // Wait for the save in flight and whatever follows it: a change made meanwhile, and the
    // resends after an item left the album, which go at once instead of after their delay.
    for (;;) {
      const inFlight = inFlightRef.current;
      if (inFlight) {
        await inFlight;
        continue;
      }
      if (!mountedRef.current) return false;
      if (timerRef.current !== null && !stopped(phaseRef.current) && phaseRef.current.kind !== "failed") {
        clearTimer();
        wantRef.current = true;
        kick();
        if (inFlightRef.current) continue;
      }
      return !isDirty();
    }
  }, [clearTimer, isDirty, kick]);

  const reset = useCallback(
    (show: SavedSlideshow) => {
      // A save still in flight answers into nothing, and the next one waits for it.
      generationRef.current++;
      clearTimer();
      wantRef.current = false;
      itemsChangedRef.current = 0;
      const loaded = docOfShow(show);
      storedRef.current = loaded;
      versionRef.current = show.version;
      setStored(loaded);
      setVersion(show.version);
      putPhase(IDLE);
    },
    [clearTimer, putPhase],
  );

  let status: SaveStatus;
  if (phase.kind === "idle") status = dirty ? { kind: "pending" } : { kind: "saved" };
  else status = phase;

  return { status, dirty, version, retry, flush, reset };
}
