import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CommitField } from "./CommitField";

function renderField(props: { value?: string; mixed?: boolean; resetKey?: number; onCommit?: (text: string) => string | null } = {}) {
  const onCommit = vi.fn(props.onCommit ?? (() => null));
  const view = render(
    <CommitField label="Duration" value={props.value ?? ""} mixed={props.mixed} resetKey={props.resetKey} onCommit={onCommit} />,
  );
  const field = screen.getByRole("textbox", { name: "Duration" });
  const rerender = (value: string, mixed?: boolean, resetKey?: number) =>
    view.rerender(<CommitField label="Duration" value={value} mixed={mixed} resetKey={resetKey} onCommit={onCommit} />);
  return { field, onCommit, rerender };
}

describe("CommitField", () => {
  it("commits a changed text on Enter and on blur, and nothing for the stored one", () => {
    const { field, onCommit } = renderField({ value: "5" });
    field.focus();
    fireEvent.blur(field);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "7" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onCommit).toHaveBeenLastCalledWith("7");
    fireEvent.change(field, { target: { value: "8" } });
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenLastCalledWith("8");
  });

  it("leaves an empty field alone on Enter when the value it shows is empty", () => {
    const { field, onCommit } = renderField({ value: "" });
    fireEvent.change(field, { target: { value: "4" } });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.blur(field);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("commits an empty mixed field once typed in, or on Enter, but not when tabbed through", () => {
    const { field, onCommit, rerender } = renderField({ value: "", mixed: true });
    field.focus();
    fireEvent.blur(field);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "4" } });
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith("");

    // Still mixed (the host stored nothing): tabbing through again changes nothing, Enter commits.
    field.focus();
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith("");

    // Stored: the entries share the default now, and an empty field is that value.
    rerender("", false);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledTimes(2);
  });

  it("starts afresh when the field becomes mixed, its stored value reading the same", () => {
    const { field, onCommit, rerender } = renderField({ value: "", onCommit: () => "A photo stays 0.5 to 600 seconds." });
    fireEvent.change(field, { target: { value: "700" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveAttribute("aria-invalid", "true");
    rerender("", true);
    expect(field).toHaveValue("");
    expect(field).not.toHaveAttribute("aria-invalid");
    // Tabbing through it now commits nothing: what was typed was for the value before.
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("starts afresh on a new resetKey, keeping the focus, and keeps what is typed on the same one", () => {
    const { field, onCommit, rerender } = renderField({ value: "5", resetKey: 0, onCommit: () => "A photo stays 0.5 to 600 seconds." });
    field.focus();
    fireEvent.change(field, { target: { value: "700" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveAttribute("aria-invalid", "true");
    // The host renders again for something else: the text and its refusal stay.
    rerender("5", false, 0);
    expect(field).toHaveValue("700");
    expect(field).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(field, { target: { value: "800" } });
    rerender("5", false, 1);
    expect(screen.getByRole("textbox", { name: "Duration" })).toBe(field);
    expect(field).toHaveFocus();
    expect(field).toHaveValue("5");
    expect(field).not.toHaveAttribute("aria-invalid");
    // Nothing typed since: leaving the field commits nothing.
    fireEvent.blur(field);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("puts the stored value back on Escape, also after typing back to it on a mixed field", () => {
    const { field, onCommit } = renderField({ value: "", mixed: true });
    fireEvent.change(field, { target: { value: "4" } });
    fireEvent.change(field, { target: { value: "" } });
    const escape = fireEvent.keyDown(field, { key: "Escape" });
    expect(escape).toBe(false);
    fireEvent.blur(field);
    expect(onCommit).not.toHaveBeenCalled();
    // With nothing typed, Escape is left to whoever listens after the field.
    expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(true);
  });

  it("keeps a refused text and says why", () => {
    const { field } = renderField({ value: "5", onCommit: () => "A photo stays 0.5 to 600 seconds." });
    fireEvent.change(field, { target: { value: "700" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("700");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("A photo stays 0.5 to 600 seconds.");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field).toHaveValue("5");
    expect(field).not.toHaveAttribute("aria-invalid");
  });
});
