import { Pause, Play } from "lucide-react";
import type { Flash } from "./usePlaybackFlash";

// The icon of usePlaybackFlash, over the middle of its positioned parent. Pointers pass through.
export function PlaybackFlash({ flash }: { flash: Flash | null }) {
  if (!flash) return null;
  return (
    <div
      key={flash.n}
      aria-hidden="true"
      data-testid="playback-flash"
      data-kind={flash.kind}
      className="pointer-events-none absolute inset-0 flex items-center justify-center"
    >
      <div className="rounded-full bg-black/50 p-4 text-white motion-safe:animate-[ping_0.8s_cubic-bezier(0,0,0.2,1)_forwards]">
        {flash.kind === "play" ? (
          <Play className="h-8 w-8" fill="currentColor" />
        ) : (
          <Pause className="h-8 w-8" fill="currentColor" />
        )}
      </div>
    </div>
  );
}
