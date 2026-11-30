import { renderHook } from "@testing-library/react";
import type { MouseEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import { closeOnBackdrop, useModalDialog } from "./dialog";

/** jsdom has no showModal(), so stand in for the two calls the hook makes on a real element. */
function fakeDialog() {
  const dialog = Object.assign(document.createElement("div"), { open: false, showModal: vi.fn(), close: vi.fn() });
  dialog.showModal.mockImplementation(() => {
    dialog.open = true;
  });
  dialog.close.mockImplementation(() => {
    dialog.open = false;
  });
  return dialog;
}

describe("useModalDialog", () => {
  it("opens and closes the dialog to follow the flag", () => {
    const dialog = fakeDialog();
    const { rerender } = renderHook(({ open }) => useModalDialog(dialog as unknown as HTMLDialogElement, open), {
      initialProps: { open: false },
    });
    expect(dialog.showModal).not.toHaveBeenCalled();

    rerender({ open: true });
    expect(dialog.showModal).toHaveBeenCalledTimes(1);
    // Already open: a re-render must not call showModal() again, which throws.
    rerender({ open: true });
    expect(dialog.showModal).toHaveBeenCalledTimes(1);

    rerender({ open: false });
    expect(dialog.close).toHaveBeenCalledTimes(1);
  });

  it("focuses the control marked data-autofocus without scrolling past the top", () => {
    const dialog = fakeDialog();
    dialog.innerHTML = '<button type="button">Close</button><button type="button" data-autofocus>Start</button>';
    dialog.scrollTop = 40;
    const target = dialog.querySelector<HTMLElement>("[data-autofocus]");
    if (!target) throw new Error("Expected autofocus control");
    const focusSpy = vi.spyOn(target, "focus");
    document.body.append(dialog);
    renderHook(() => useModalDialog(dialog as unknown as HTMLDialogElement, true));
    expect(document.activeElement?.textContent).toBe("Start");
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(dialog.scrollTop).toBe(0);
    dialog.remove();
  });

  it("focuses the title instead when the marked control sits below the fold", () => {
    const dialog = fakeDialog();
    dialog.setAttribute("aria-labelledby", "fold-title");
    dialog.innerHTML = '<h2 id="fold-title">Welcome</h2><button type="button" data-autofocus>Start</button>';
    const target = dialog.querySelector<HTMLElement>("[data-autofocus]");
    if (!target) throw new Error("Expected autofocus control");
    vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ height: 500 }));
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ y: 520, height: 40 }));
    document.body.append(dialog);
    renderHook(() => useModalDialog(dialog as unknown as HTMLDialogElement, true));
    expect(document.activeElement?.id).toBe("fold-title");
    dialog.remove();
  });

  it("does nothing before the dialog element exists", () => {
    expect(() => renderHook(() => useModalDialog(null, true))).not.toThrow();
  });
});

describe("closeOnBackdrop", () => {
  const event = (target: unknown, dialog: unknown) =>
    ({ target, currentTarget: dialog }) as unknown as MouseEvent<HTMLDialogElement>;

  it("closes on a click whose press and release were both on the dialog itself", () => {
    const dialog = fakeDialog();
    closeOnBackdrop.onMouseDown(event(dialog, dialog));
    closeOnBackdrop.onClick(event(dialog, dialog));
    expect(dialog.close).toHaveBeenCalledTimes(1);
  });

  it("ignores a press on the content, and a drag from the content to the backdrop", () => {
    const dialog = fakeDialog();
    closeOnBackdrop.onMouseDown(event({}, dialog));
    closeOnBackdrop.onClick(event(dialog, dialog));
    expect(dialog.close).not.toHaveBeenCalled();
  });

  it("ignores a drag from the backdrop that is released on the content", () => {
    const dialog = fakeDialog();
    closeOnBackdrop.onMouseDown(event(dialog, dialog));
    // The click then targets the dialog, the nearest element both ends share.
    closeOnBackdrop.onMouseUp(event({}, dialog));
    closeOnBackdrop.onClick(event(dialog, dialog));
    expect(dialog.close).not.toHaveBeenCalled();
  });

  it("does not close on the press alone", () => {
    const dialog = fakeDialog();
    closeOnBackdrop.onMouseDown(event(dialog, dialog));
    expect(dialog.close).not.toHaveBeenCalled();
  });
});
