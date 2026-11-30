import { showStatus } from "@/components/StatusBanner";
import { type Ask, type Contributor, type Imported, importAnswers, importAny, type Toolchain } from "@/core";
import { recheckSignIns } from "@/core/ask";
import { keepKnownIds, newContributors } from "@/core/merge-row";
import { fetchOrcidKeys } from "@/core/orcid-proof";
import { announce } from "@/lib/announce";
import { convertCitation } from "@/lib/citation-import";
import type { MessageKey } from "@/locales/keys";
import { useContributionStore } from "@/store/contribution-store";

export type Translate = (key: MessageKey, values?: Record<string, string | number | Date>) => string;

/** `add` keeps the draft and appends the contributors it lacks; `replace` swaps the roster. */
export type ImportMode = "add" | "replace";

/** What an import writes into the open draft. */
export interface ImportWrite {
  authors: Contributor[];
  /** Set only by the DOI path; the other importers give no title. */
  title?: string;
  /** Co-author asks and answers, from a JSON export that has them. */
  asks?: Record<string, Ask>;
  /** The contributor who made a JSON export, under the file's own id. */
  selfId?: string;
  toolchain?: Toolchain;
}

/**
 * Read import text as every entry path must: CFF and Zenodo files go through the citation converter,
 * and a file's ORCID sign-ins are only claims until checked against ORCID's keys. Throws what
 * `importAny` and the converter throw; `signal` cancels a conversion.
 */
export async function readImport(text: string, signal?: AbortSignal): Promise<Imported> {
  const parsed = await importAny(text, {
    convertCitation: (input, kind) => convertCitation(input, kind, signal),
  });
  if (parsed.asks) parsed.asks = await recheckSignIns(parsed.asks, () => fetchOrcidKeys());
  return parsed;
}

/**
 * Write an import into the open draft, then confirm it with Undo, and return how many contributors
 * it added (add) or now holds (replace). Undo restores the draft only while the roster, its asks, the
 * "you" mark and the title are still the ones this wrote: an ask sent or a title edited since would
 * be thrown away with it. Throws when the store cannot rebuild a contributor.
 */
export function applyImport(
  { authors: importedAuthors, title: importedTitle, asks, selfId, toolchain }: ImportWrite,
  mode: ImportMode,
  t: Translate,
): number {
  const before = useContributionStore.getState();
  const { authors: current, asks: held, loadAuthors, setTitle, setSelfId } = before;
  let count: number;
  if (mode === "add") {
    // Rows already here stay as they are, with their asks; only the contributors the draft lacks join,
    // with the file's answers for them, checked as a replace checks them.
    const added = newContributors(current, importedAuthors);
    const answers = asks ? importAnswers([], added, added, {}, { asks }).asks : undefined;
    loadAuthors([...current, ...added], answers ? { ...held, ...answers } : undefined);
    count = added.length;
  } else {
    // Re-imported contributors keep their ids, so their open asks still match.
    const mapped = keepKnownIds(current, importedAuthors);
    const answers = importAnswers(current, importedAuthors, mapped, held, { asks, selfId });
    loadAuthors(mapped, answers.asks, answers.selfId);
    if (toolchain !== undefined) useContributionStore.setState({ toolchain });
    // Only the DOI path brings a title. Guard on it rather than on emptiness,
    // so a record with no title still clears a stale one from the last import.
    if (importedTitle !== undefined) setTitle(importedTitle);
    count = useContributionStore.getState().authors.length;
  }
  const applied = useContributionStore.getState();
  // Only an import that set the toolchain owns it: a tool picked after a plain import must not block Undo.
  const setsToolchain = mode === "replace" && toolchain !== undefined;
  const unchanged = () => {
    const now = useContributionStore.getState();
    return (
      now.authors === applied.authors &&
      now.asks === applied.asks &&
      now.selfId === applied.selfId &&
      now.title === applied.title &&
      (!setsToolchain || now.toolchain === applied.toolchain)
    );
  };
  showStatus({
    kind: "success",
    message: t(mode === "add" ? "importAddedContributors" : "importedContributors", { count }),
    actions: [
      {
        label: t("undo"),
        onAct: () => {
          if (!unchanged()) {
            showStatus({ kind: "error", message: t("importUndoStale") });
            return;
          }
          loadAuthors(before.authors, before.asks);
          setSelfId(before.selfId);
          setTitle(before.title);
          if (setsToolchain) useContributionStore.setState({ toolchain: before.toolchain });
          announce(t("annImportUndone"));
        },
      },
    ],
  });
  return count;
}
