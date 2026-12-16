import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { api } from "@/api/client";
import type { OrientationKeyframe, SlideshowItemDetails } from "@/types";
import type { ItemKeyframes } from "./pathStage";

// What the hook reads of an item. A host that has the item's keyframes already gives them with it,
// as a gallery's MediaItem does; the editor's items come without them.
type KeyframedItem = Pick<SlideshowItemDetails, "id" | "media_type"> & { keyframes?: OrientationKeyframe[] };

// Every item but a 360° video: one object on every render.
const NONE: ItemKeyframes = { status: "none" };

// A 360° video's own keyframes, for the item on the editor's stage (#104; docs/slideshow.md, Step
// 3): a 360° video entry without a path of its own follows them, the stage draws it along them, the
// panel lists them, and "Own path for this entry" copies those within the clip. They are the item's
// owner's, so the editor only ever reads them: the item's inline ones when it has them, else
// GET /api/media/{id}/keyframes.
//
// One request per item at a time, and an answer is kept while the editor is open, so an item shown
// again is ready at once. A failure is kept until retry(), which asks again; only the item asked
// about when it failed is said to have failed, so one the editor has left is asked for afresh when
// it comes back.
//
// Derived during render from the item it is given and never another item's list: the render that
// shows a new item gives that item's state, "loading" until its answer is in. A ready item's
// keyframes are one array on every render (the item's own, or the answer as it came), so a caller
// can compare them by identity, as useStageSlide does; the returned object stays the same too while
// the item's state does.
export function useItemKeyframes(item: KeyframedItem | null): ItemKeyframes {
  // The answers by media ID, successes only.
  const cache = useRef(new Map<string, readonly OrientationKeyframe[]>());
  // The items whose request failed, until their retry().
  const [failures, setFailures] = useState<ReadonlySet<string>>(() => new Set());
  // An answer for the item asked about was cached: a render, which reads it there.
  const [, answered] = useReducer((n: number) => n + 1, 0);
  // The items whose request is on its way.
  const pending = useRef(new Set<string>());
  // The item loading as the last committed render asked about it, null while none is.
  const asked = useRef<string | null>(null);

  const video = item?.media_type === "video_360" ? item : null;
  const id = video?.id ?? null;
  const keyframes = video ? (Array.isArray(video.keyframes) ? video.keyframes : (cache.current.get(video.id) ?? null)) : null;
  const failed = id !== null && keyframes === null && failures.has(id);
  const loading = id !== null && keyframes === null && !failed ? id : null;

  // Set as the render commits, not in the effect below: after a render that no click or key caused
  // (a save that dropped the entry on the stage, a reload), React runs that effect in a later task,
  // and an answer that comes in between is weighed against the item on screen, not the one before.
  useLayoutEffect(() => {
    asked.current = loading;
    return () => {
      asked.current = null;
    };
  }, [loading]);

  useEffect(() => {
    if (loading === null) return;
    // Answered after the render that showed the item again and before this effect: a render reads
    // the answer, and the item is not asked for twice.
    if (cache.current.has(loading)) {
      answered();
      return;
    }
    // Asked about again while its first request is still out (another entry shown in between, or
    // StrictMode's second run): that request's answer serves.
    if (pending.current.has(loading)) return;
    const mediaId = loading;
    pending.current.add(mediaId);
    api.getKeyframes(mediaId).then(
      (list) => {
        pending.current.delete(mediaId);
        // Kept though the editor may have moved on: it may come back to the item.
        cache.current.set(mediaId, Array.isArray(list) ? list : []);
        if (asked.current === mediaId) answered();
      },
      (e) => {
        pending.current.delete(mediaId);
        console.error("Failed to load the video's keyframes:", e);
        if (asked.current === mediaId) setFailures((prev) => new Set(prev).add(mediaId));
      },
    );
  }, [loading]);

  const retry = useCallback((mediaId: string) => {
    setFailures((prev) => {
      if (!prev.has(mediaId)) return prev;
      const next = new Set(prev);
      next.delete(mediaId);
      return next;
    });
  }, []);

  return useMemo<ItemKeyframes>(() => {
    if (id === null) return NONE;
    if (keyframes !== null) return { status: "ready", mediaId: id, keyframes };
    if (failed) return { status: "failed", mediaId: id, retry: () => retry(id) };
    return { status: "loading", mediaId: id };
  }, [id, keyframes, failed, retry]);
}
