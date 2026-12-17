import {
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Captions,
  CaptionsOff,
  Info,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { counterLabel, isPlaying, SEGMENT_GAPS_MAX, segmentAt, type ShowState } from "@/lib/slideshow";
import { cn } from "@/lib/utils";

export interface SlideshowBarProps {
  state: ShowState;
  // Faded out. The bar stays in the tab order and the accessibility tree, so Tab reaches Pause.
  hidden: boolean;
  infoShown: boolean;
  // null: this browser has no full screen here, so there is no button.
  fullscreen: boolean | null;
  // The captions button: null while no entry shown so far had subtitles. From then on it stays,
  // disabled on an entry without, so the buttons beside it do not move from slide to slide.
  subtitles: { label: string; on: boolean; available: boolean } | null;
  // The slider's aria-valuetext.
  valueText: string;
  // The progress fill. The player writes its transform (scaleX) on every frame, without a render.
  fillRef: RefObject<HTMLDivElement>;
  onTogglePause(): void;
  onStep(delta: 1 | -1): void;
  onJump(index: number): void;
  onToggleMute(): void;
  onCycleSubtitles(): void;
  onToggleInfo(): void;
  onToggleFullscreen(): void;
  onClose(): void;
  // A mouse resting on the bar keeps it.
  onHover(inside: boolean): void;
}

const BUTTON =
  "flex h-9 w-9 shrink-0 items-center justify-center rounded hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-pressed:bg-white/20 touch:h-11 touch:w-11";

// Not the hidden attribute and not inert: a hidden bar is only see-through and lets pointers
// through to the picture. Focus inside it from the keyboard shows it again; :focus-visible and
// not :focus-within, which would also keep the bar up after every click on one of its buttons.
const HIDDEN =
  "pointer-events-none opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100";

// A dark line one pixel wide where each entry's share of the track ends.
function separators(count: number): string {
  const share = `calc(100% / ${count})`;
  const line = `calc(100% / ${count} - 1px)`;
  return `repeating-linear-gradient(to right, transparent 0 ${line}, rgb(0 0 0 / 0.7) ${line} ${share})`;
}

function BarButton({
  label,
  onClick,
  disabled = false,
  pressed,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cn(BUTTON, className)}
      aria-label={label}
      title={label}
      // Never the disabled attribute: a button that turns disabled under the focus drops the
      // focus to <body>, and the next Tab would start from the page behind the show.
      aria-disabled={disabled || undefined}
      aria-pressed={pressed}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {children}
    </button>
  );
}

// The slideshow's controls, along the bottom of the player: play and pause, the steps, where the
// show is, and what the viewer can turn on and off. Everything it shows comes from its props.
export function SlideshowBar({
  state,
  hidden,
  infoShown,
  fullscreen,
  subtitles,
  valueText,
  fillRef,
  onTogglePause,
  onStep,
  onJump,
  onToggleMute,
  onCycleSubtitles,
  onToggleInfo,
  onToggleFullscreen,
  onClose,
  onHover,
}: SlideshowBarProps) {
  const { index, count } = state;
  const ended = state.phase === "ended";
  const playing = isPlaying(state);
  // Where the fill starts: the share of the show before the entry it opened on. Kept from the
  // first render, so React writes it once and never again. From then on the transform is the
  // player's, which moves it on every frame.
  const [startShare] = useState(() => (count > 0 ? index / count : 0));

  function jumpToClick(e: MouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    onJump(segmentAt(e.clientX - rect.left, rect.width, count));
  }

  // Only Home and End. The arrow keys are left to the show's own listener, which steps with them
  // wherever the focus is.
  function onSliderKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Home") {
      e.preventDefault();
      onJump(0);
    } else if (e.key === "End") {
      e.preventDefault();
      onJump(Math.max(count - 1, 0));
    }
  }

  // A finger cannot rest on the bar: its pointer leaves when it lifts.
  function hover(e: PointerEvent, inside: boolean) {
    if (e.pointerType === "mouse") onHover(inside);
  }

  return (
    <div
      role="group"
      aria-label="Slideshow controls"
      className={cn(
        // No gap and little padding on a phone: seven 44 px buttons are 308 px of a 320 px screen,
        // and eight, with the captions button, 352 px of a 360 px one.
        "absolute inset-x-0 bottom-0 z-[900] flex flex-wrap items-center px-1 pb-1 pt-2 text-white transition-opacity duration-300 motion-reduce:transition-none sm:gap-x-1 sm:px-2 short:gap-x-1 short:px-2",
        hidden && HIDDEN,
      )}
      onPointerEnter={(e) => hover(e, true)}
      onPointerLeave={(e) => hover(e, false)}
    >
      {/* The dark behind the controls, fading out above them. Taller than the bar itself, which
          stays as low as its controls so that it takes no taps meant for the picture. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 -top-10 bottom-0 -z-10 bg-gradient-to-t from-black/80 via-black/60 to-transparent"
      />

      <BarButton label={ended ? "Play again" : playing ? "Pause" : "Play"} onClick={onTogglePause}>
        {ended ? (
          <RotateCcw className="h-5 w-5" aria-hidden="true" />
        ) : playing ? (
          <Pause className="h-5 w-5" fill="currentColor" aria-hidden="true" />
        ) : (
          <Play className="h-5 w-5" fill="currentColor" aria-hidden="true" />
        )}
      </BarButton>
      <BarButton label="Previous slide" disabled={index <= 0} onClick={() => onStep(-1)}>
        <SkipBack className="h-5 w-5" fill="currentColor" aria-hidden="true" />
      </BarButton>
      <BarButton label="Next slide" disabled={index >= count - 1} onClick={() => onStep(1)}>
        <SkipForward className="h-5 w-5" fill="currentColor" aria-hidden="true" />
      </BarButton>

      {/* On a phone the counter and the progress are a row of their own above the buttons; from sm
          on, and on a phone held sideways, everything is one row. The tab order stays the DOM's:
          Pause first. */}
      <div className="order-first flex w-full min-w-0 items-center gap-3 px-3 sm:order-none sm:w-auto sm:flex-1 sm:px-2 short:order-none short:w-auto short:flex-1 short:px-2">
        <span className="shrink-0 text-xs tabular-nums">{counterLabel(index, count)}</span>
        {/* A tall box: a click or tap anywhere near the thin track lands on it. */}
        <div
          role="slider"
          tabIndex={0}
          aria-label="Slide"
          aria-valuemin={1}
          aria-valuemax={Math.max(count, 1)}
          aria-valuenow={index + 1}
          aria-valuetext={valueText}
          className="flex h-4 min-w-0 flex-1 cursor-pointer items-center rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 touch:h-11"
          onClick={jumpToClick}
          onKeyDown={onSliderKey}
        >
          <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/30">
            <div
              ref={fillRef}
              className="absolute inset-0 origin-left bg-white"
              style={{ transform: `scaleX(${startShare})` }}
            />
            {/* One element however many entries: a show of thousands gets no element per entry,
                and past SEGMENT_GAPS_MAX the lines would be the whole track. */}
            {count > 1 && count <= SEGMENT_GAPS_MAX && (
              <div
                data-testid="slide-separators"
                className="absolute inset-0"
                style={{ backgroundImage: separators(count) }}
              />
            )}
          </div>
        </div>
      </div>

      <BarButton
        label={infoShown ? "Hide info" : "Show info"}
        pressed={infoShown}
        onClick={onToggleInfo}
        // Pushes the buttons that follow to the right end of the phone's row of buttons.
        className="ml-auto"
      >
        <Info className="h-5 w-5" aria-hidden="true" />
      </BarButton>
      <BarButton label={state.muted ? "Unmute" : "Mute"} onClick={onToggleMute}>
        {state.muted ? (
          <VolumeX className="h-5 w-5" aria-hidden="true" />
        ) : (
          <Volume2 className="h-5 w-5" aria-hidden="true" />
        )}
      </BarButton>
      {subtitles && (
        <BarButton label={subtitles.label} disabled={!subtitles.available} onClick={onCycleSubtitles}>
          {subtitles.on ? (
            <Captions className="h-5 w-5" aria-hidden="true" />
          ) : (
            <CaptionsOff className="h-5 w-5" aria-hidden="true" />
          )}
        </BarButton>
      )}
      {fullscreen !== null && (
        <BarButton label={fullscreen ? "Exit full screen" : "Full screen"} onClick={onToggleFullscreen}>
          {fullscreen ? (
            <Minimize className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Maximize className="h-5 w-5" aria-hidden="true" />
          )}
        </BarButton>
      )}
      <BarButton label="Close slideshow" onClick={onClose}>
        <X className="h-5 w-5" aria-hidden="true" />
      </BarButton>
    </div>
  );
}
