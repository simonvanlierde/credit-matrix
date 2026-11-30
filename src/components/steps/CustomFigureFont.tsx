import { useId, useRef } from "react";
import { announce } from "@/lib/announce";
import { type CustomFigureFontError, selectFigureFont, useCustomFigureFont } from "@/lib/custom-figure-font";
import { useTranslations } from "@/lib/translations";
import type { MessageKey } from "@/locales/keys";
import { TOOL_BUTTON } from "./grid-shared";

const ERROR_KEYS: Record<CustomFigureFontError, MessageKey> = {
  load: "heatmapCustomFontStorageError",
  save: "heatmapCustomFontStorageError",
  font: "heatmapCustomFontInvalid",
  size: "heatmapCustomFontTooLarge",
  "variable-axis": "heatmapCustomFontAxis",
};

export function CustomFigureFont() {
  const t = useTranslations();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const { font, busy, ready, error } = useCustomFigureFont();
  // Disabled controls drop focus to the page; aria-disabled keeps it while a font is checked or saved.
  const unavailable = busy || !ready;
  const choose = async (file: File) => {
    announce(t("heatmapCustomFontLoading"));
    const chosen = (await selectFigureFont(file))?.font;
    if (chosen)
      announce(
        [
          t("heatmapCustomFontActive", { family: chosen.family }),
          chosen.restriction && t("heatmapCustomFontRestricted"),
        ]
          .filter(Boolean)
          .join(" "),
      );
  };
  return (
    <div className="grid min-w-0 gap-2">
      <label htmlFor={id} className="text-on-surface-variant">
        {t("heatmapCustomFont")}
      </label>
      <input
        ref={input}
        id={id}
        type="file"
        accept=".ttf,.otf,.woff,.woff2"
        aria-disabled={unavailable || undefined}
        aria-describedby={`${id}-hint`}
        onClick={(event) => {
          if (unavailable) event.preventDefault();
        }}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file && !unavailable) void choose(file);
          event.currentTarget.value = "";
        }}
        className="min-h-9 w-full min-w-0 text-xs file:mr-2 file:min-h-9 file:rounded file:border-0 file:bg-surface-container file:px-2 file:text-on-surface hover:file:bg-surface-container-high focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
      />
      <p id={`${id}-hint`} className="text-on-surface-variant">
        {t("heatmapCustomFontHint")}
      </p>
      {font && (
        <>
          <p className="break-words text-on-surface-variant">{t("heatmapCustomFontActive", { family: font.family })}</p>
          <button
            type="button"
            className={`${TOOL_BUTTON} w-fit aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
            aria-disabled={unavailable || undefined}
            onClick={async () => {
              if (unavailable) return;
              // The button goes with the font: move focus to the file input rather than the page.
              if (await selectFigureFont(null)) input.current?.focus();
            }}
          >
            {t("heatmapCustomFontRemove")}
          </button>
          {font.restriction && <p className="text-on-surface-variant">{t("heatmapCustomFontRestricted")}</p>}
        </>
      )}
      {busy && <p className="text-on-surface-variant">{t("heatmapCustomFontLoading")}</p>}
      {error && (
        <p role="alert" className="text-error">
          {t(ERROR_KEYS[error])}
        </p>
      )}
    </div>
  );
}
