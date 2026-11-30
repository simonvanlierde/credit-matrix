import { useEffect } from "react";
import { create } from "zustand";
import type { EmbeddingRestriction } from "@/core/font-search";

export interface CustomFigureFont {
  bytes: Uint8Array;
  family: string;
  file: string;
  /** The OS/2 embedding restriction, stored as a code so the warning follows the UI language. */
  restriction?: EmbeddingRestriction;
}

export type CustomFigureFontError = "load" | "save" | "font" | "size" | "variable-axis";

/** A stored entry from an older build or another tool is dropped rather than breaking every load. */
function storedFont(value: unknown): CustomFigureFont | null {
  const font = value as Partial<CustomFigureFont> | null;
  const { bytes, family, file, restriction } = font ?? {};
  // Not instanceof: a structured clone can come from another realm.
  if (Object.prototype.toString.call(bytes) !== "[object Uint8Array]") return null;
  return typeof family === "string" && typeof file === "string"
    ? { bytes: bytes as Uint8Array, family, file, restriction }
    : null;
}

/** Font bytes stay outside drafts, share links and exported JSON. */
function storage(mode: IDBTransactionMode, font?: CustomFigureFont | null): Promise<CustomFigureFont | null> {
  return new Promise((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open("credit-matrix-figure-font", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("fonts");
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Font storage is blocked by another tab."));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      const transaction = db.transaction("fonts", mode);
      const store = transaction.objectStore("fonts");
      const operation =
        mode === "readonly" ? store.get("custom") : font ? store.put(font, "custom") : store.delete("custom");
      transaction.oncomplete = () => {
        db.close();
        resolve(mode === "readonly" ? (operation.result ?? null) : (font ?? null));
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error ?? new Error("Font storage failed."));
      };
    };
  });
}

const useFontStore = create<{
  font: CustomFigureFont | null;
  busy: boolean;
  ready: boolean;
  error: CustomFigureFontError | null;
}>(() => ({ font: null, busy: false, ready: false, error: null }));
let hydrated: Promise<void> | undefined;

export function useCustomFigureFont() {
  const state = useFontStore();
  useEffect(() => {
    hydrated ??= storage("readonly")
      .then(async (stored) => {
        const font = storedFont(stored);
        if (stored && !font) await storage("readwrite", null);
        useFontStore.setState({ font, ready: true });
      })
      .catch(() => useFontStore.setState({ error: "load", ready: true }));
  }, []);
  return state;
}

/** Check, store and use a font file, or remove the stored one; the stored font once the change is saved. */
export async function selectFigureFont(file: File | null): Promise<{ font: CustomFigureFont | null } | undefined> {
  if (useFontStore.getState().busy) return undefined;
  useFontStore.setState({ busy: true, error: null });
  try {
    await hydrated;
    let font: CustomFigureFont | null = null;
    if (file) {
      if (file.size > 32 * 1024 * 1024) {
        useFontStore.setState({ error: "size" });
        return undefined;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { inspectFigureFont } = await import("@/core/font-search");
      const found = await inspectFigureFont(bytes, file.name);
      font = { bytes, family: found.family, file: file.name, restriction: found.restriction };
    }
    try {
      await storage("readwrite", font);
    } catch {
      useFontStore.setState({ error: "save" });
      return undefined;
    }
    useFontStore.setState({ font });
    return { font };
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    useFontStore.setState({ error: code === "variable-axis" ? "variable-axis" : "font" });
    return undefined;
  } finally {
    useFontStore.setState({ busy: false });
  }
}
