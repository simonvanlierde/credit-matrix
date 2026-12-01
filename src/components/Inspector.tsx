import { ChevronDown, ChevronUp } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { NormsPanel } from "@/components/NormsPanel";
import { ReviewPanel } from "@/components/ReviewPanel";
import { StatementOutput } from "@/components/steps/StatementOutput";
import { TeamPanel } from "@/components/TeamPanel";
import { useTranslations } from "@/lib/translations";
import { type InspectorTab, useAskSummary, useContributionStore } from "@/store/contribution-store";

const TABS: InspectorTab[] = ["statement", "team", "review", "norms"];
/** Layers drawn over the page: Escape and focus inside them belong to them, not the sheet. */
const LAYERS = "dialog[open], [data-radix-popper-content-wrapper]";

/**
 * The workspace's right-hand pane: the statement, the team's ask status,
 * co-author answers, and published practice as context, as one tab list (WAI-ARIA
 * tabs pattern: one tab stop, arrow keys and Home/End move between tabs, which
 * select on focus).
 *
 * Inactive panels stay mounted and hidden, so statement options survive a
 * look at the Team tab.
 *
 * Below md it is a non-modal bottom sheet: the toggle or a tab opens it, and
 * Escape, the toggle or focus moving to the page closes it, since the open sheet
 * covers most of a phone screen and would hide what focus lands on.
 */
export function Inspector() {
  const t = useTranslations();
  const tab = useContributionStore((s) => s.inspectorTab);
  const setTab = useContributionStore((s) => s.setInspectorTab);
  const sheetOpen = useContributionStore((s) => s.inspectorOpen);
  const setSheetOpen = useContributionStore((s) => s.setInspectorOpen);
  const listRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const openCount = useAskSummary().open;
  // The APG tabs pattern makes a panel a tab stop only when nothing in it is
  // focusable; otherwise it is an extra stop before its own first control.
  // These mirror the empty states of TeamPanel and ReviewPanel.
  const teamEmpty = useContributionStore(
    (s) => s.claim !== null || !s.authors.some((author) => author.id !== s.selfId),
  );
  const reviewEmpty = useContributionStore(
    (s) => !s.authors.some((author) => author.id !== s.selfId && s.asks[author.id]?.reply),
  );
  const panelIsStop: Record<InspectorTab, boolean> = {
    statement: false,
    team: teamEmpty,
    review: reviewEmpty,
    // The table scrolls inside the panel, and the panel's one control, the field Select, cannot
    // scroll it, so the panel takes the stop that lets a keyboard scroll it.
    norms: true,
  };

  const labels: Record<InspectorTab, string> = {
    statement: t("stepStatement"),
    team: t("tabTeam"),
    review: t("tabReview"),
    norms: t("tabNorms"),
  };
  const panels: Record<InspectorTab, ReactNode> = {
    statement: <StatementOutput />,
    team: <TeamPanel />,
    review: <ReviewPanel />,
    norms: <NormsPanel />,
  };

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // Modified keys belong to the browser: Alt+Left is Back.
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const current = TABS.indexOf(tab);
    const target =
      event.key === "ArrowRight"
        ? (current + 1) % TABS.length
        : event.key === "ArrowLeft"
          ? (current + TABS.length - 1) % TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? TABS.length - 1
              : -1;
    const next = TABS[target];
    if (!next) return;
    event.preventDefault();
    setTab(next);
    const button = listRef.current?.querySelector<HTMLButtonElement>(`#inspector-tab-${next}`);
    button?.focus();
    // Focus alone does not scroll a tab list that overflows on a narrow screen.
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  useEffect(() => {
    if (!sheetOpen) return;
    const root = rootRef.current;
    const toggle = toggleRef.current;
    // The sheet exists only where its toggle shows; from md up the pane sits in the layout.
    const isSheet = () => toggle !== null && getComputedStyle(toggle).display !== "none";
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !isSheet() || document.querySelector(LAYERS)) return;
      const { target } = event;
      // A field on the page uses Escape to revert its edit, so that Escape is not the sheet's.
      if (
        target instanceof HTMLElement &&
        !root?.contains(target) &&
        (target.isContentEditable || target.matches("input, textarea, select"))
      ) {
        return;
      }
      // Hiding the panel that holds focus would drop focus to <body>; the toggle stays in view.
      if (root?.contains(document.activeElement)) toggle?.focus();
      setSheetOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const { target } = event;
      if (!(target instanceof Element) || root?.contains(target) || target.closest(LAYERS) || !isSheet()) return;
      setSheetOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [sheetOpen, setSheetOpen]);

  return (
    <div ref={rootRef} className="flex flex-col desk:h-full desk:min-h-0">
      <div className="flex shrink-0 items-center border-b border-outline-variant/40">
        <div
          ref={listRef}
          role="tablist"
          aria-label={t("a11yInspector")}
          onKeyDown={handleKeyDown}
          className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto px-3 pt-1 md:px-4 md:pt-2"
        >
          {TABS.map((id) => {
            const selected = id === tab;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`inspector-tab-${id}`}
                aria-selected={selected}
                aria-controls={`inspector-panel-${id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setTab(id)}
                className={`min-h-10 hyphens-auto border-b-2 px-2 text-[13px] leading-tight sm:px-3 font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary ${
                  selected
                    ? "border-accent text-accent"
                    : "border-transparent text-on-surface-variant hover:text-on-surface"
                }`}
              >
                {labels[id]}
                {id === "review" && openCount > 0 && (
                  <span className="ml-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-bold text-on-primary">
                    <span aria-hidden="true">{openCount}</span>
                    <span className="sr-only">{t("tabReviewOpen", { count: openCount })}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={sheetOpen}
          aria-controls={`inspector-panel-${tab}`}
          aria-label={t("a11yInspectorToggle")}
          // The guide's Copy step rings the toggle whenever Copy statement is not on screen.
          data-guide-target={sheetOpen && tab === "statement" ? undefined : "copy"}
          onClick={(event) => {
            // Safari does not focus a clicked button, so focus could stay in the panel this hides.
            event.currentTarget.focus();
            setSheetOpen(!sheetOpen);
          }}
          className="flex h-11 w-11 shrink-0 items-center justify-center text-on-surface-variant transition-colors hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary md:hidden"
        >
          {sheetOpen ? (
            <ChevronDown className="size-4" aria-hidden="true" />
          ) : (
            <ChevronUp className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>
      {TABS.map((id) => (
        <div
          key={id}
          role="tabpanel"
          id={`inspector-panel-${id}`}
          aria-labelledby={`inspector-tab-${id}`}
          hidden={id !== tab}
          tabIndex={panelIsStop[id] ? 0 : undefined}
          className={`p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary md:p-4 desk:min-h-0 desk:flex-1 desk:overflow-y-auto ${
            sheetOpen ? "max-md:max-h-[65dvh] max-md:overflow-y-auto max-md:landscape:max-h-[40dvh]" : "max-md:hidden"
          }`}
        >
          {panels[id]}
        </div>
      ))}
    </div>
  );
}
