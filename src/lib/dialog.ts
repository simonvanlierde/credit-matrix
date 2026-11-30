import { type MouseEvent, useEffect } from "react";

/**
 * Drive a native modal `<dialog>` from a boolean. `showModal()` supplies the
 * focus trap, Escape handling, backdrop and inert background; the caller keeps
 * `open` in sync from the dialog's own `onClose`.
 */
export function useModalDialog(dialog: HTMLDialogElement | null, open: boolean) {
  useEffect(() => {
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // showModal() focuses the first control; a dialog can name its primary action instead.
      // preventScroll keeps the dialog at its heading on short screens instead of jumping past it.
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus({ preventScroll: true });
      dialog.scrollTop = 0;
      // On a short screen that control can sit below the fold, a hidden focus (WCAG 2.4.11); the
      // dialog's title takes focus instead, as the APG dialog pattern does for long content.
      const focused = document.activeElement;
      const title = document.getElementById(dialog.getAttribute("aria-labelledby") ?? "");
      if (focused && title && focused.getBoundingClientRect().bottom > dialog.getBoundingClientRect().bottom) {
        title.tabIndex = -1;
        title.focus({ preventScroll: true });
      }
    } else if (!open && dialog.open) dialog.close();
  }, [dialog, open]);
}

// Only one modal is open at a time, so one flag serves them all.
let pressedOnBackdrop = false;

/**
 * Handlers for a modal `<dialog>`: it closes on a click whose press and release
 * both landed on the backdrop (the element itself, outside its content). Closing
 * on the press would lose typed text to a stray touch, and a drag that starts
 * inside and ends outside must not count.
 */
export const closeOnBackdrop = {
  onMouseDown(event: MouseEvent<HTMLDialogElement>) {
    pressedOnBackdrop = event.target === event.currentTarget;
  },
  // A press on the backdrop released on the content still clicks the dialog, the element both share.
  onMouseUp(event: MouseEvent<HTMLDialogElement>) {
    pressedOnBackdrop &&= event.target === event.currentTarget;
  },
  onClick(event: MouseEvent<HTMLDialogElement>) {
    if (pressedOnBackdrop && event.target === event.currentTarget) event.currentTarget.close();
    pressedOnBackdrop = false;
  },
};
