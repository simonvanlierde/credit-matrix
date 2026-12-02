// biome-ignore-all lint/correctness/noNodejsModules: Node build script, not client code.
// What the Quarto and Typst translation builders share: one translator pair per locale, and the UI keys each reads.

/** Every key either integration reads; each builder takes its own subset. */
const UI_KEYS = {
  acknowledgements: "typst",
  lead: "both",
  equal: "both",
  supporting: "both",
  none: "typst",
  contributed: "both",
  heatmapTitle: "typst",
  equalContributionNote: "typst",
  correspondenceNote: "typst",
  labelSeparator: "both",
  nameListSeparator: "both",
  segmentSeparator: "both",
  levelAnnotation: "both",
};

/** The keys for one integration, in the order the generated files list them. */
export const uiKeysFor = (target) =>
  Object.keys(UI_KEYS).filter((key) => UI_KEYS[key] === "both" || UI_KEYS[key] === target);

/** Calls `build(code, role, ui)` for each locale, with that locale's role and UI translators, and returns the results. */
export async function forEachLocale(i18n, build) {
  const results = [];
  for (const { code } of i18n.AVAILABLE_LOCALES) {
    const role = i18n.makeRoleTranslator(await i18n.loadRoleCatalog(code));
    const ui = i18n.makeUiTranslator(await i18n.loadUiCatalog(code));
    results.push(await build(code, role, ui));
  }
  return results;
}
