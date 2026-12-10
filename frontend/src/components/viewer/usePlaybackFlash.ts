import { useCallback, useEffect, useRef, useState } from "react";

// `n` counts the flashes: a new one remounts the icon, which restarts its animation on a quick
// second tap.
export type Flash = { kind: "play" | "pause"; n: number };
export const FLASH_MS = 800;

// A big play or pause icon that pops up in the middle and fades (PlaybackFlash), so a tap on the
// picture shows what it did: Video360's and the slideshow's.
export function usePlaybackFlash() {
  const [flash, setFlash] = useState<Flash | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback((kind: Flash["kind"]) => {
    clearTimeout(timer.current);
    setFlash((prev) => ({ kind, n: (prev?.n ?? 0) + 1 }));
    timer.current = setTimeout(() => setFlash(null), FLASH_MS);
  }, []);
  return [flash, show] as const;
}
