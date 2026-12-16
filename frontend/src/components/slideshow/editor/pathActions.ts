// The camera path's actions in the slideshow editor (#104; docs/slideshow.md, Step 3): the stores
// of the row under the stage (Set start view, Add or Replace keyframe, Set end view), and the
// Keyframes section's Go to, Update, Delete, Clear path and Own path for this entry. Both
// components act through these, so a keyframe is stored, moved to and announced one way. No
// React: each reads the entry, the show's settings, the stage and the item's keyframes it is
// given, and acts through the callbacks.
//
// A change of the entry's path is one setMotion (onMotion), so one undo step, and the reducer
// stores the very array sent. The stage then shows the new path at once (PathStage.goTo with it,
// before the render that brings it there), which also ends a look, and the editor's status line
// says what changed (announce). The stores, Go to and Update read the stage's view or move its
// playhead to show a keyframe, so they need a stage that is ready. Delete, Clear path and the copy
// need neither: they act without one, and a stage drawn later follows the entry's path as it is
// then (EditorStage hands the slide the entry's path on every render).

import {
  basePath,
  entryPathOf,
  fullProblem,
  pathFromItemKeyframes,
  pathSpan,
  storeKeyframe,
  storeTime,
  withKeyframeView,
  withoutKeyframe,
  wouldReplace,
  type StoreAt,
  type StoreContext,
} from "@/lib/pathEdit";
import { isVideo, photoMs, slideKind, type ClipWindow } from "@/lib/slideshow";
import { MAX_KEYFRAMES, type EditorEntry } from "@/lib/slideshowEdit";
import type { CameraPath, OrientationKeyframe, SlideshowSettings, SphereKeyframe } from "@/types";
import {
  keyframeAdded,
  keyframeDeleted,
  keyframeReplaced,
  keyframeTimes,
  keyframeUpdated,
  OWN_NONE,
  ownCopied,
  ownTooMany,
  pathCleared,
  storeRefusal,
} from "./editorText";
import type { ItemKeyframes, PathStage } from "./pathStage";

export interface PathActionContext {
  // The entry on the stage: the editor's active entry.
  entry: EditorEntry;
  settings: SlideshowSettings;
  // The stage showing the entry, null while there is none. A stage of another entry counts as none
  // (PathStage.entryKey).
  stage: PathStage | null;
  // The entry's item's own keyframes (useItemKeyframes). Another item's count as still loading.
  itemKeyframes: ItemKeyframes;
  // One setMotion of the entry (null: the default motion).
  onMotion: (key: string, motion: CameraPath | null) => void;
  // A sentence for the editor's polite status line.
  announce: (text: string) => void;
}

// What the refusals and the components' words read: the context without its callbacks.
export type PathActionState = Omit<PathActionContext, "onMotion" | "announce">;

type WithStage = Pick<PathActionState, "entry" | "stage">;

// The stage, when it shows this entry.
function stageOf(ctx: WithStage): PathStage | null {
  return ctx.stage !== null && ctx.stage.entryKey === ctx.entry.key ? ctx.stage : null;
}

// The stage, when its view can be read and its playhead moved.
function readyStage(ctx: WithStage): PathStage | null {
  const stage = stageOf(ctx);
  return stage?.ready ? stage : null;
}

// The entry's item's keyframes. Another item's read as still loading, as an item not asked about
// yet does: a 360° video's store never starts from keyframes that are not its own.
export function itemKeyframesOf(ctx: Pick<PathActionState, "entry" | "itemKeyframes">): ItemKeyframes {
  const item = ctx.itemKeyframes;
  if (item.status === "none" || item.mediaId === ctx.entry.media_id) return item;
  return { status: "loading", mediaId: ctx.entry.media_id };
}

// How long the entry's photo stays, in seconds: what a photo's path time is a fraction of, in the
// keyframe list, the announcements and a store's tolerance alike.
export function photoSecondsOf(entry: EditorEntry, settings: SlideshowSettings): number {
  return photoMs(entry, settings) / 1000;
}

// The times the entry's path runs over (pathSpan), with the video's length as the stage knows it.
export function spanOf(ctx: WithStage): ClipWindow {
  return pathSpan(ctx.entry, stageOf(ctx)?.videoLength ?? null);
}

// A keyframe's time as an announcement says it: alone, so in the plain form.
function spoken(ctx: Pick<PathActionState, "entry" | "settings">, t: number): string {
  return keyframeTimes([t], isVideo(ctx.entry.item.media_type), photoSecondsOf(ctx.entry, ctx.settings))[0];
}

// What a store reads of the entry and the stage (pathEdit's StoreContext), with the playhead at
// `playhead`.
export function storeContext(ctx: PathActionState, playhead: number): StoreContext {
  const { entry } = ctx;
  return {
    mediaType: entry.item.media_type,
    motion: entry.motion,
    clip: { clip_start_s: entry.clip_start_s, clip_end_s: entry.clip_end_s },
    videoLength: stageOf(ctx)?.videoLength ?? null,
    photoSeconds: photoSecondsOf(entry, ctx.settings),
    playhead,
    itemKeyframes: itemKeyframesOf(ctx),
  };
}

// Why Go to and Update cannot act now: the stage's block (no stage yet: still loading). null while
// the stage is ready.
export function stageRefusal(ctx: WithStage): string | null {
  const stage = stageOf(ctx);
  return stage?.ready ? null : storeRefusal(stage?.blocked ?? "loading");
}

// Why a store at `at` cannot be made now, as the line under the store buttons says it, or null. The
// stage's block and the 360° video's keyframes it would start from refuse all three stores alike,
// so the one line is true of each. No 360° view, or a picture that could not be loaded, comes
// first: nothing stored could be seen here, whatever the keyframes do. The video's keyframes come
// before the picture still loading: a 360° video's stage draws nothing until they are in or have
// failed (EditorStage), so while they load they are why its picture is not ready. A video's end
// not known yet refuses Set end view alone, and a full path only a store that would not replace a
// keyframe (said apart when the path is the video's own keyframes, not yet the entry's). `playhead`: the render's, which the middle button's name follows too.
export function storeRefusalFor(at: StoreAt, ctx: PathActionState, playhead: number): string | null {
  const stage = stageOf(ctx);
  if (stage !== null && !stage.ready && (stage.blocked === "no-view" || stage.blocked === "failed")) {
    return storeRefusal(stage.blocked);
  }
  const store = storeContext(ctx, playhead);
  const base = basePath(store);
  if ("problem" in base) return storeRefusal(base.problem);
  const blocked = stageRefusal(ctx);
  if (blocked !== null) return blocked;
  if ("problem" in storeTime(at, store)) return storeRefusal("end-unknown");
  const full = (base.path?.length ?? 0) >= MAX_KEYFRAMES && !wouldReplace(at, store);
  return full ? storeRefusal(fullProblem(base.seeded)) : null;
}

// A store: the stage's view as a keyframe at `at`, in one setMotion. The playhead goes to the
// keyframe's time (a replaced keyframe's own), and the status line says what was stored. The time
// and the view are the stage's at the press, not a render's: a video plays on between renders.
// A store refused at the press stores nothing and returns false, and the status line says why, in
// the words of the line under the buttons. PathControls presses only a button its render did not
// refuse, so this is a press that the render allowed and the stage no longer does: a video that
// played off the keyframe a full path's Replace was named for, a picture lost since.
export function storeView(at: StoreAt, ctx: PathActionContext): boolean {
  const refuse = (why: string): false => {
    ctx.announce(why);
    return false;
  };
  const stage = readyStage(ctx);
  if (!stage) return refuse(stageRefusal(ctx) ?? storeRefusal("loading"));
  const playhead = stage.time();
  const view = stage.view();
  // No slide to read (gone since the render): the next render's line says why, loading or no view.
  if (!view) return refuse(storeRefusal("loading"));
  const result = storeKeyframe(at, view, storeContext(ctx, playhead));
  if ("problem" in result) return refuse(storeRefusal(result.problem));
  ctx.onMotion(ctx.entry.key, result.path);
  stage.goTo(result.t, result.path);
  const time = spoken(ctx, result.t);
  const count = result.path.length;
  ctx.announce(result.replaced ? keyframeReplaced(time, count, result.seeded) : keyframeAdded(time, count, result.seeded));
  return true;
}

// Go to: the playhead to t, a keyframe's time, with the view on the path there and the stage in
// sight (in a phone's column, the list is below it). False while the stage is not ready.
export function goToKeyframe(t: number, ctx: WithStage): boolean {
  const stage = readyStage(ctx);
  if (!stage) return false;
  stage.goTo(t);
  stage.reveal();
  return true;
}

// Update: the keyframe at `index` takes the stage's view and keeps its time; the stage goes to it.
// False while the stage is not ready, and for an index outside the entry's path.
export function updateKeyframe(index: number, ctx: PathActionContext): boolean {
  const stage = readyStage(ctx);
  const path = entryPathOf(ctx.entry.item.media_type, ctx.entry.motion);
  if (!stage || !path) return false;
  const view = stage.view();
  const next = view && withKeyframeView(path, index, view);
  if (!next) return false;
  const t = path[index].t;
  ctx.onMotion(ctx.entry.key, next);
  stage.goTo(t, next);
  stage.reveal();
  ctx.announce(keyframeUpdated(spoken(ctx, t)));
  return true;
}

// Delete: the path without the keyframe at `index`; with none left, the entry plays the default
// motion again. The playhead stays where it is, and a ready stage follows the new path there at
// once. False for an index outside the entry's path.
export function deleteKeyframe(index: number, ctx: PathActionContext): boolean {
  const path = entryPathOf(ctx.entry.item.media_type, ctx.entry.motion);
  if (!path || !Number.isInteger(index) || index < 0 || index >= path.length) return false;
  const t = path[index].t;
  const next = withoutKeyframe(path, index);
  ctx.onMotion(ctx.entry.key, next);
  const stage = readyStage(ctx);
  stage?.goTo(stage.time(), next);
  ctx.announce(keyframeDeleted(spoken(ctx, t), next?.length ?? 0));
  return true;
}

// Clear path: the entry plays the default motion again (a 360° video follows its video's keyframes
// again). False when it has no path of its own.
export function clearPath(ctx: PathActionContext): boolean {
  if (entryPathOf(ctx.entry.item.media_type, ctx.entry.motion) === null) return false;
  ctx.onMotion(ctx.entry.key, null);
  const stage = readyStage(ctx);
  stage?.goTo(stage.time(), null);
  ctx.announce(pathCleared());
  return true;
}

// The video's keyframes that a 360° video entry without a path of its own follows, in time order,
// for the section's read-only list: null for any other entry, and while they are not in or there
// are none.
export function videoKeyframesOf(
  ctx: Pick<PathActionState, "entry" | "itemKeyframes">,
): readonly OrientationKeyframe[] | null {
  const type = ctx.entry.item.media_type;
  if (!(slideKind(type) === "sphere" && isVideo(type)) || entryPathOf(type, ctx.entry.motion) !== null) return null;
  const item = itemKeyframesOf(ctx);
  if (item.status !== "ready" || item.keyframes.length === 0) return null;
  // A copy, as the item's array is the cache's. Sorted, though the server sends it in time order:
  // the list never depends on where the keyframes came from.
  return [...item.keyframes].sort((a, b) => a.time - b.time);
}

// What Own path for this entry would copy: the video's keyframes within the clip as the entry's
// path (pathFromItemKeyframes, for the span as the stage knows it), or why it cannot (none of them
// usable, or more than a path holds). null where the button is not offered (videoKeyframesOf).
export function ownCopy(ctx: PathActionState): { path: SphereKeyframe[] } | { refusal: string } | null {
  const item = itemKeyframesOf(ctx);
  if (videoKeyframesOf(ctx) === null || item.status !== "ready") return null;
  const copied = pathFromItemKeyframes(item.keyframes, spanOf(ctx));
  if ("path" in copied) return { path: copied.path };
  return { refusal: copied.problem === "too-many" ? ownTooMany(copied.count) : OWN_NONE };
}

// Own path for this entry: the copy as the entry's path, to change there. A ready stage goes to the
// clip's start on it. The item's own keyframes are only read. False while the copy is refused.
export function copyOwnKeyframes(ctx: PathActionContext): boolean {
  const copy = ownCopy(ctx);
  if (copy === null || !("path" in copy)) return false;
  ctx.onMotion(ctx.entry.key, copy.path);
  const stage = readyStage(ctx);
  stage?.goTo(spanOf(ctx).start, copy.path);
  ctx.announce(ownCopied(copy.path.length));
  return true;
}
