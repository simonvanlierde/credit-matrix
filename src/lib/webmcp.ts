import { showStatus } from "@/components/StatusBanner";
import {
  type Contributor,
  CREDIT_ROLES,
  detectFormat,
  generateStatement,
  MAX_AUTHORS,
  STATEMENT_FORMATS,
  toJson,
} from "@/core";
import { type ContributionLevel, LEVEL_SCORE } from "@/core/author";
import { roleNamed, rolesPayload } from "@/core/credit-roles";
import { loadRoleCatalog, loadUiCatalog, makeRoleTranslator, makeUiTranslator } from "@/core/i18n";
import { nameKey, newContributors } from "@/core/merge-row";
import { announce } from "@/lib/announce";
import { applyImport, type ImportMode, readImport, type Translate } from "@/lib/apply-import";
import { ensureHydrated, useContributionStore } from "@/store/contribution-store";

interface ModelContextToolAnnotations {
  readOnlyHint?: boolean;
  consequentialHint?: boolean;
  untrustedContentHint?: boolean;
}

export interface ModelContextTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ModelContextToolAnnotations;
  execute: (input?: Record<string, unknown>, context?: { signal?: AbortSignal }) => Promise<unknown>;
}

export interface ModelContext {
  registerTool: (tool: ModelContextTool, options?: { signal?: AbortSignal }) => Promise<void> | void;
}

declare global {
  interface Document {
    modelContext?: ModelContext;
  }
  interface Navigator {
    modelContext?: ModelContext;
  }
}

/** The page's model context: `document.modelContext` as the WebMCP draft names it, else Chrome's origin-trial `navigator.modelContext`. */
function findModelContext(): ModelContext | undefined {
  const mc = document.modelContext ?? navigator.modelContext;
  return mc?.registerTool ? mc : undefined;
}

const LEVELS = Object.keys(LEVEL_SCORE) as ContributionLevel[];
const ROLE_NAMES = CREDIT_ROLES.map((r) => r.name);
const LOCKED = "This draft is locked to a co-author request and cannot be imported into.";

interface Schema {
  properties: Record<string, { type?: string } & Record<string, unknown>>;
  required?: string[];
}

/** The browser does not check `inputSchema`, so every tool refuses unknown keys, missing keys and wrong types itself. */
function checkInput(input: unknown, { properties, required = [] }: Schema): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Input must be an object.");
  const known = Object.keys(properties);
  for (const [key, value] of Object.entries(input)) {
    if (!known.includes(key)) {
      throw new Error(`Unknown input "${key}". This tool takes ${known.length ? known.join(", ") : "no input"}.`);
    }
    const type = properties[key]?.type;
    if (type && typeof value !== type) throw new Error(`${key} must be a ${type}.`);
  }
  for (const key of required) if (!(key in input)) throw new Error(`${key} is required.`);
  return input as Record<string, unknown>;
}

function findAuthor(authors: Contributor[], wanted: string): Contributor {
  const byId = authors.find((a) => a.id === wanted);
  if (byId) return byId;
  const key = nameKey(wanted.normalize("NFC"));
  const byName = authors.filter((a) => nameKey(a.name.normalize("NFC")) === key);
  if (byName.length === 1 && byName[0]) return byName[0];
  if (byName.length > 1) {
    throw new Error(`Multiple contributors are named "${wanted}". Pass the contributor id from get_matrix.`);
  }
  throw new Error(`No contributor matching "${wanted}". Call get_matrix for current contributors.`);
}

/** Refuse what the page itself would refuse or confirm first; checked again after the parse, which can take a while. */
function checkWritable(mode: ImportMode): void {
  const { claim, authors } = useContributionStore.getState();
  if (claim !== null) throw new Error(LOCKED);
  if (mode === "replace" && authors.length > 0) {
    throw new Error(
      'The open draft already has contributors, and "replace" would discard them. Use mode "add", or ask the user to replace the roster through the page\'s Import dialog, which asks them to confirm.',
    );
  }
}

/** The statement's role names and labels in the draft's output language, English when its catalog does not load, as on the page. */
async function outputTranslators(locale: string) {
  try {
    const [roles, ui] = await Promise.all([loadRoleCatalog(locale), loadUiCatalog(locale)]);
    return { translateRole: makeRoleTranslator(roles), translateUi: makeUiTranslator(ui), locale };
  } catch {
    return { translateRole: makeRoleTranslator(null), translateUi: makeUiTranslator(null), locale: "en" };
  }
}

interface ToolSpec extends Omit<ModelContextTool, "execute" | "inputSchema"> {
  inputSchema: Schema & Record<string, unknown>;
  run: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

/** Build the WebMCP tools over the live contribution store and `src/core`. docs/interface.md lists them. */
export function buildWebMcpTools(t: Translate): ModelContextTool[] {
  const specs: ToolSpec[] = [
    {
      name: "list_roles",
      title: "List CRediT roles and levels",
      description:
        "Return the 14 NISO CRediT roles with definitions, IDs and URLs, plus the four contribution levels and their scores. Same roles payload as the CLI's `roles --json`.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      run: async () => ({
        ...rolesPayload(),
        levels: LEVELS.map((name) => ({ name, score: LEVEL_SCORE[name] })),
      }),
    },
    {
      name: "get_matrix",
      title: "Get the current contribution matrix",
      description:
        "Return the open draft's contributors and CRediT roles as the app's JSON export (version 2, contributors.schema.json), without co-author answers.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      run: async (_input, signal) => {
        await ensureHydrated();
        signal?.throwIfAborted();
        const { authors, selfId, toolchain } = useContributionStore.getState();
        return JSON.parse(toJson(authors, { includeAnswers: false, selfId, toolchain }));
      },
    },
    {
      name: "import_contributors",
      title: "Import contributors into the matrix",
      description: `Import contributors from text in any format CRediT Matrix reads: a name list, CSV, the app's JSON export, Crossref XML, Tenzing, JATS XML, CodeMeta, CITATION.cff or .zenodo.json. Not a share link (open it in the address bar) and not a CRediT statement. Input up to 2 MB; the draft holds at most ${MAX_AUTHORS} contributors. Mode "add" (default) appends the contributors the draft lacks. Mode "replace" swaps the roster, title and writing tool, and only works on an empty draft. Refused while the draft is locked to a co-author request. Shows an Undo toast so the user can revert in one step. Returns the detected format (names, csv, json, crossref, tenzing, xml, codemeta, cff or zenodo), the mode, how many contributors were added (add) or now held (replace), the total, and any warnings.`,
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Contributor data in any supported import format, at most 2 MB." },
          mode: {
            type: "string",
            enum: ["add", "replace"],
            default: "add",
            description:
              '"add" appends contributors not already in the draft; "replace" swaps the roster, title and writing tool of an empty draft.',
          },
        },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: { consequentialHint: true, untrustedContentHint: true },
      run: async (input, signal) => {
        const text = input.text as string;
        const { mode = "add" } = input;
        if (mode !== "add" && mode !== "replace") throw new Error('mode must be "add" or "replace".');
        // A link carries a claim or a reply that only the page's link router handles.
        if (detectFormat(text.trim()) === "link") {
          throw new Error("This is a share link. Ask the user to open it in the address bar.");
        }
        await ensureHydrated();
        signal?.throwIfAborted();
        checkWritable(mode);
        const { activeDraftId } = useContributionStore.getState();
        const parsed = await readImport(text, signal);
        signal?.throwIfAborted();
        if (useContributionStore.getState().activeDraftId !== activeDraftId) {
          throw new Error("The open draft changed during import.");
        }
        if (parsed.authors.length === 0) throw new Error("No contributors found in the input.");
        if (parsed.authors.length > MAX_AUTHORS) throw new Error(`Too many contributors (limit ${MAX_AUTHORS}).`);
        checkWritable(mode);
        const { authors } = useContributionStore.getState();
        if (mode === "add" && authors.length + newContributors(authors, parsed.authors).length > MAX_AUTHORS) {
          throw new Error(`Too many contributors (limit ${MAX_AUTHORS}).`);
        }
        const count = applyImport(parsed, mode, t);
        return {
          format: parsed.format,
          mode,
          count,
          total: useContributionStore.getState().authors.length,
          ...(parsed.warnings ? { warnings: parsed.warnings } : {}),
        };
      },
    },
    {
      name: "set_role",
      title: "Set a contributor's CRediT role level",
      description:
        "Set one contributor's contribution level (none, supporting, equal, or lead) for one CRediT role. While the draft is locked to a co-author request, only that co-author's roles can change. Shows an Undo toast so the user can revert in one step.",
      inputSchema: {
        type: "object",
        properties: {
          author: { type: "string", description: "Contributor id or name from get_matrix." },
          role: { type: "string", enum: ROLE_NAMES, description: "CRediT role name from list_roles." },
          level: { type: "string", enum: LEVELS, description: "Contribution level: none, supporting, equal, or lead." },
        },
        required: ["author", "role", "level"],
        additionalProperties: false,
      },
      annotations: { consequentialHint: true },
      run: async (input, signal) => {
        const wantedAuthor = input.author as string;
        const wantedRole = input.role as string;
        const level = input.level as string;
        if (!wantedAuthor.trim()) throw new Error("author must be a non-empty contributor id or name.");
        const canonicalRole = roleNamed(wantedRole);
        if (!canonicalRole) {
          throw new Error(`Unknown CRediT role: "${wantedRole}". Call list_roles for valid names.`);
        }
        if (!Object.hasOwn(LEVEL_SCORE, level)) {
          throw new Error(`Unknown level: "${level}". Use one of ${LEVELS.join(", ")}.`);
        }

        await ensureHydrated();
        signal?.throwIfAborted();
        const state = useContributionStore.getState();
        const contributor = findAuthor(state.authors, wantedAuthor);
        if (state.claim !== null && contributor.id !== state.claim.contributorId) {
          throw new Error("This draft is locked to one co-author's request; only that contributor's roles can change.");
        }
        const roleIndex = CREDIT_ROLES.findIndex((r) => r.name === canonicalRole);
        const score = LEVEL_SCORE[level as ContributionLevel];
        const previousScore = contributor.contributions[roleIndex]?.score ?? 0;
        const draftId = state.activeDraftId;

        state.setAuthorScore(contributor.id, roleIndex, score);
        const appliedAuthors = useContributionStore.getState().authors;

        showStatus({
          kind: "success",
          message: `${contributor.name}: ${canonicalRole} (${level})`,
          actions: [
            {
              label: t("undo"),
              onAct: () => {
                const now = useContributionStore.getState();
                if (now.activeDraftId !== draftId || now.authors !== appliedAuthors) {
                  showStatus({ kind: "error", message: t("statementUndoStale") });
                  return;
                }
                now.setAuthorScore(contributor.id, roleIndex, previousScore);
                announce(t("annBulkUndone"));
              },
            },
          ],
        });

        return { authorId: contributor.id, role: canonicalRole, level, score };
      },
    },
    {
      name: "get_statement",
      title: "Generate the CRediT author statement",
      description: `Generate the CRediT statement from the open draft in the draft's output language and the page's default grouping. Formats: ${STATEMENT_FORMATS.join(", ")}; the default is by-author, or by-author-short when the draft uses initials. showLevels and separateAcknowledgements default to the draft's settings. Returns the format, the language code and the statement.`,
      inputSchema: {
        type: "object",
        properties: {
          format: {
            type: "string",
            enum: [...STATEMENT_FORMATS],
            description: `Statement format: ${STATEMENT_FORMATS.join(", ")}. Defaults to by-author, or by-author-short when the draft uses initials.`,
          },
          showLevels: {
            type: "boolean",
            description: "Append Equal or Supporting after non-lead contributions (defaults to the draft's setting).",
          },
          separateAcknowledgements: {
            type: "boolean",
            description:
              "List non-author contributors on a separate Acknowledgements line (defaults to the draft's setting).",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      run: async (input, signal) => {
        if (input.format !== undefined && !(STATEMENT_FORMATS as readonly unknown[]).includes(input.format)) {
          throw new Error(
            `Unknown statement format: "${String(input.format)}". Use one of ${STATEMENT_FORMATS.join(", ")}.`,
          );
        }
        await ensureHydrated();
        signal?.throwIfAborted();
        const { authors, statementOptions, outputLocale } = useContributionStore.getState();
        const format =
          (input.format as (typeof STATEMENT_FORMATS)[number] | undefined) ??
          (statementOptions.initials ? "by-author-short" : "by-author");
        const { locale, ...translators } = await outputTranslators(outputLocale);
        signal?.throwIfAborted();
        const statement = generateStatement(authors, {
          format,
          showLevels: (input.showLevels as boolean | undefined) ?? statementOptions.showLevels,
          separateAcknowledgements:
            (input.separateAcknowledgements as boolean | undefined) ?? statementOptions.separateAck,
          locale,
          ...translators,
        });
        return { format, locale, statement };
      },
    },
  ];
  return specs.map(({ run, ...spec }) => ({
    ...spec,
    execute: async (input = {}, context) => {
      context?.signal?.throwIfAborted();
      return await run(checkInput(input, spec.inputSchema), context?.signal);
    },
  }));
}

/** Register the workspace's WebMCP tools on the page's model context, tearing down when `signal` aborts. */
export function registerWebMcpTools({ signal, t }: { signal: AbortSignal; t: Translate }): void {
  const mc = findModelContext();
  if (!mc || signal.aborted) return;
  for (const tool of buildWebMcpTools(t)) {
    try {
      Promise.resolve(mc.registerTool(tool, { signal })).catch(() => undefined);
    } catch {
      // A refused tool (a duplicate name, a page not allowed the feature) must not stop the others.
    }
  }
}
