# Interfaces

CRediT Matrix can be driven without the page's own controls in four ways:

- the [CLI](cli.md), for scripts and pipelines
- the [`credit-matrix` package](../src/core/README.md), for Node and the browser
- the [`<credit-matrix>` element](element.md), to show a statement on another web page
- WebMCP tools, for an agent in the user's own browser (below)

## WebMCP

In a browser with WebMCP (`document.modelContext`, or `navigator.modelContext` in Chrome's origin
trial), the workspace page registers five tools for an agent in that browser. Other routes register
none, and a browser without WebMCP never loads the tool code. Code: `src/lib/webmcp.ts`.

Every write goes through the same code as the page's own controls and shows the same Undo toast, so
the user sees each change and can take it back in one step.

| Tool | Hints | Input | Result |
| --- | --- | --- | --- |
| `list_roles` | read-only | none | the 14 CRediT roles as `roles --json` prints them ([roles](cli.md#roles)), plus the four levels and their scores |
| `get_matrix` | read-only, untrusted content | none | the open draft as the app's JSON export, version 2, without co-author answers |
| `import_contributors` | consequential, untrusted content | `text` (any import format, at most 2 MB), `mode` (`add`, the default, or `replace`) | the detected format, the mode, how many contributors were added (add) or are now held (replace), the total, and any warnings |
| `set_role` | consequential | `author` (id or name), `role` (CRediT role name), `level` (`none`, `supporting`, `equal`, `lead`) | the contributor id, the role, the level and its score |
| `get_statement` | read-only, untrusted content | `format`, `showLevels`, `separateAcknowledgements`, all optional | the statement in the page's default grouping (a grouping picked on the page is not seen): the format (by default `by-author`, or `by-author-short` when the draft uses initials), the output language and the text |

The tools refuse what the page would refuse or confirm first:

- `import_contributors` reads the same formats as the Import dialog, except share links (open those
  in the address bar) and CRediT statements. It checks a file's ORCID sign-ins against ORCID's keys,
  as the dialog does. If a different draft is open when the file is ready, the tool cancels the import.
- `replace` works only on an empty draft. On a draft with contributors the page asks the user to
  confirm a replace, so the tool leaves that to the Import dialog.
- A draft holds at most 420 contributors (`MAX_AUTHORS`).
- While a draft is locked to a co-author's request, `import_contributors` is refused and `set_role`
  changes only that co-author's roles.
- Unknown input keys and values of the wrong type are errors; the browser does not check
  `inputSchema` itself.

An agent that aborts a call gets an `AbortError`, and the draft stays as it was.
`e2e/webmcp.spec.ts` drives the tools through a stand-in `document.modelContext` and shows the calls
an agent makes.
