import { useState, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollectionGridView } from "@/components/grid/CollectionGridView";
import type * as Grid from "@/components/grid/MediaGrid";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { BACK_DEPTH_KEY } from "@/lib/history";

type GridProps = ComponentProps<typeof Grid.MediaGrid>;

// The real grid needs layout (MediaGrid.test.tsx); this one has one focusable cell, as the real
// one's tab stop.
const grid = vi.hoisted(() => ({ props: null as GridProps | null }));
vi.mock("@/components/grid/MediaGrid", async () => {
  const { forwardRef } = await import("react");
  return {
    MediaGrid: forwardRef<Grid.MediaGridHandle, GridProps>(function MediaGrid(props, _ref) {
      grid.props = props;
      return (
        <div role="grid" aria-label={props.label}>
          <div role="row">
            <div role="gridcell" tabIndex={0} aria-label="Photo" />
          </div>
        </div>
      );
    }),
  };
});

const TRIP = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
const here = () => window.location.pathname + window.location.search;
const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;

async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const onClose = vi.fn();
const onOpen = vi.fn();

// A page with the button that opened the view, and a dialog that can open over it.
function Page({ covered = false, tab = "trips" as const }: { covered?: boolean; tab?: "trips" | "albums" }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open the trip</button>
      {open && (
        <CollectionGridView
          tab={tab}
          collectionId={TRIP}
          title="Iceland"
          subtitle={tab === "albums" ? "by Bob" : undefined}
          count={42}
          params={{ trip_id: TRIP }}
          covered={covered}
          onOpen={onOpen}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        />
      )}
      <button onClick={() => setDialog(true)}>Open a dialog</button>
      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent>
          <DialogTitle>A dialog</DialogTitle>
        </DialogContent>
      </Dialog>
    </>
  );
}

async function openView(props: ComponentProps<typeof Page> = {}) {
  const view = render(<Page {...props} />);
  const opener = screen.getByRole("button", { name: "Open the trip" });
  opener.focus();
  await userEvent.click(opener);
  await settleHistory();
  return { ...view, opener, dialog: screen.getByRole("dialog", { name: "Iceland" }) };
}

describe("CollectionGridView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, "", "/trips");
  });

  afterEach(async () => {
    cleanup();
    await settleHistory();
  });

  it("shows the trip's name and count over its grid, on an entry with the trip's URL", async () => {
    const { dialog } = await openView();
    expect(within(dialog).getByRole("heading", { name: "Iceland" })).toBeInTheDocument();
    expect(within(dialog).getByText("42 items")).toBeInTheDocument();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveClass("fixed", "inset-0", "z-[1000]");
    // Oldest first, as the gallery over it.
    expect(grid.props).toMatchObject({ params: { trip_id: TRIP, order: "asc" }, label: "Iceland", covered: false });
    expect(depth()).toBe(1);
    expect(here()).toBe(`/trips/${TRIP}`);
    grid.props!.onOpen({ id: "m1" } as never);
    expect(onOpen).toHaveBeenCalledWith({ id: "m1" });
  });

  it("says whose an album is beside its count", async () => {
    const { dialog } = await openView({ tab: "albums" });
    expect(within(dialog).getByText("by Bob · 42 items")).toBeInTheDocument();
    expect(here()).toBe(`/albums/${TRIP}`);
    expect(within(dialog).getByRole("button", { name: "Back to albums" })).toBeInTheDocument();
  });

  it("moves the focus in, and back to the opener when it closes by its back button", async () => {
    const { dialog, opener } = await openView();
    expect(document.activeElement).toBe(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Back to trips" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    await settleHistory();
    expect(here()).toBe("/trips");
    expect(depth()).toBe(0);
  });

  it("closes on back", async () => {
    await openView();
    await act(async () => {
      const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
      window.history.back();
      await popped;
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Iceland" })).not.toBeInTheDocument();
  });

  it("closes on Escape and keeps Tab inside", async () => {
    const { dialog } = await openView();
    const back = within(dialog).getByRole("button", { name: "Back to trips" });
    const cell = within(dialog).getByRole("gridcell");
    await userEvent.tab();
    expect(document.activeElement).toBe(back);
    await userEvent.tab();
    expect(document.activeElement).toBe(cell);
    // Not out to the page behind: round to the first control.
    await userEvent.tab();
    expect(document.activeElement).toBe(back);
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(cell);

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves every key to the gallery over it, which it is not modal to", async () => {
    const { rerender } = render(<Page covered />);
    await userEvent.click(screen.getByRole("button", { name: "Open the trip" }));
    const dialog = screen.getByRole("dialog", { name: "Iceland" });
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(grid.props!.covered).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    // Tab goes where the gallery's controls are.
    const tab = fireEvent.keyDown(window, { key: "Tab" });
    expect(tab).toBe(true);

    rerender(<Page covered={false} />);
    expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  it("leaves a dialog's keys to the dialog", async () => {
    await openView();
    act(() => screen.getByRole("button", { name: "Open a dialog", hidden: true }).click());
    expect(await screen.findByRole("dialog", { name: "A dialog" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "A dialog" })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Iceland" })).toBeInTheDocument();
  });

  it("names itself by its kind while its name is not known", async () => {
    render(
      <CollectionGridView
        tab="albums"
        collectionId={TRIP}
        title=""
        count={null}
        params={{ album_id: TRIP }}
        covered={false}
        onOpen={onOpen}
        onClose={onClose}
      />
    );
    expect(screen.getByRole("dialog", { name: "Album" })).toBeInTheDocument();
    expect(grid.props!.label).toBe("Album");
    expect(screen.queryByText(/items?$/)).not.toBeInTheDocument();
  });
});
