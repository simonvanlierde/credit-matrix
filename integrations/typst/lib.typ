// CRediT authorship statements, tables and heatmaps.
// The wording follows the credit-matrix package (src/core/generate-statement.ts); the role
// names and UI strings come from translations.json, which scripts/build-typst-translations.mjs
// writes from the core's catalogs.

#let _data = json("translations.json")
#let _slugs = _data.roles.map(r => r.slug)
#let _slug-by-name = _data.roles.map(r => (r.name, r.slug)).to-dict()
#let _levels = ("lead", "equal", "supporting")

// The heatmap colours of the app (src/core/contributor-color.ts).
#let _none-fill = rgb("#ececea")
#let _ink = rgb("#16181c")
#let _ink-dim = rgb("#595c63")
#let _fractions = (lead: 1, equal: 0.7, supporting: 0.4)

// Same bands as scoreToLevel in src/core/author.ts.
#let _score-level(score) = if score == 0 { "none" } else if score <= 33 { "supporting" } else if score <= 66 {
  "equal"
} else { "lead" }

#let _level(value, role, name) = {
  let bad = () => panic(
    "credit-matrix: " + name + " has " + repr(value) + " for " + role
      + "; use \"lead\", \"equal\", \"supporting\", true, false or a whole score from 0 to 100",
  )
  if value == true { "lead" } else if value == false or value == none or value == "none" { "none" } else if (
    type(value) == int or type(value) == float
  ) {
    if value < 0 or value > 100 or value != calc.round(value) { bad() }
    _score-level(value)
  } else if type(value) == str and value in _levels { value } else { bad() }
}

#let _unknown-role(role, name) = panic(
  "credit-matrix: unknown CRediT role \"" + role + "\" for " + name + ". Use one of: " + _slugs.join(", "),
)

// Initials as the app makes them: parseNameParts, buildInitials and deduplicateAuthorInitials in
// src/core/parse-authors.ts. credit-matrix.test.ts runs both over the same names.
#let _orcid = regex("^(https?://orcid\.org/)?[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{3}[0-9X]$")
// JavaScript's \s, which also matches U+FEFF; Typst's does not.
#let _ws = regex("[\s\x{FEFF}]+")
#let _words(text) = text.split(_ws).filter(w => w != "")
#let _has-letter(text) = text.match(regex("\p{L}")) != none
#let _is-particle(word) = lower(word).replace(regex("[’ʼ]"), "'") in _data.particles
// Without accents and in lower case, as the core compares suffixes and given-name ends.
#let _fold(word) = lower(word.normalize(form: "nfd").replace(regex("\p{M}"), ""))
#let _is-suffix(word) = _fold(word).replace(regex("\.$"), "") in _data.suffixes
// Keeps core's set: the Unicode hyphens (U+2010, U+2011) in "Culshaw‐Maurer" too.
#let _clean(text) = text.replace(regex("[^\p{L}\p{M}'’ʼ\-\x{2010}\x{2011}\s・·\x{200C}\x{200D}]"), "").trim()
// core's nameWords: run-together initials apart ("F.R." is "F", "R").
#let _name-words(text) = {
  let dotted-initials = regex("^(?:\p{L}\p{M}*\.-?)+\p{L}\p{M}*\.?,?$")
  let split = text.replace(regex("\S+"), m => {
    let word = m.text
    if word.match(dotted-initials) == none { word } else { word.replace(regex("\.(\p{L})"), dot => ". " + dot.captures.at(0)) }
  })
  _words(_clean(split))
}
#let _surname-core(surname) = {
  let words = _words(surname)
  let start = words.position(w => not _is-particle(w))
  if start == none { surname } else { words.slice(start).join(" ") }
}

// "King Jr., Martin" and "King, Martin, Jr." lose the suffix; any other name comes back whole.
#let _drop-comma-suffix(name) = {
  let parts = name.split(",").map(p => p.trim())
  if parts.len() < 2 or parts.len() > 3 or parts.at(1) == "" { return name }
  if parts.len() == 3 { return if _is-suffix(parts.at(2)) { parts.at(0) + ", " + parts.at(1) } else { name } }
  let words = parts.at(0).split(_ws)
  let suffix = words.pop()
  if words.len() > 0 and _is-suffix(suffix) { words.join(" ") + ", " + parts.at(1) } else { name }
}

#let _is-surname-part(text) = {
  if text.match(_orcid) != none { return false }
  let words = _words(text)
  if words.len() > 1 and _is-suffix(words.last()) { words = words.slice(0, -1) }
  words.len() > 0 and _has-letter(words.last()) and words.slice(0, -1).all(_is-particle)
}

#let _is-given-part(text) = {
  if text.match(_orcid) != none { return false }
  let words = _words(text)
  words.len() > 0 and words.len() <= 3 and words.all(w => w.match(regex("^(?:\p{L}[\p{L}\p{M}'’ʼ-]*\.?|\p{L}\.(?:-?\p{L}\.?)*)$")) != none)
}

// core's isCredential: dotted ("M.D."), a capital inside ("PhD"), or in capitals after a comma; never "Ma".
#let _is-credential(word, after-comma) = {
  let bare = word.replace(".", "")
  if lower(bare) not in _data.credentials { return false }
  word.contains(".") or (bare.slice(1).match(regex("\p{Lu}")) != none and (after-comma or upper(bare) != bare))
}

// core's isTitle: "Dr." and "Dr", but not "DR", which may be initials.
#let _is-title(word) = word.match(regex("(?i)^(?:" + _data.titles.join("|") + ")\\.?$")) != none and (word.ends-with(".") or upper(word) != word)

// core's CREDENTIAL_END_RE and TITLE_START_RE: a name with neither comes back as written.
#let _credential-end = regex("(?i)(?:" + _data.credentials.map(c => c.clusters().join("\\.*")).join("|") + ")\\.*,?[\\s\\x{FEFF}]*$")
#let _title-start = regex("(?i)^[\\s\\x{FEFF}]*(?:" + _data.titles.join("|") + ")(?:[\\s.]|$)")

// core's withoutTitles: "Dr. Ada Lovelace, M.D., Ph.D." is "Ada Lovelace"; more than a bare surname stays,
// and in an inverted name a credential needs its own comma ("Curie, Marie M.S." ends in initials).
#let _drop-titles(name) = {
  if name.match(_credential-end) == none and name.match(_title-start) == none { return name }
  let words = _words(name)
  let listed = false
  while words.len() > 1 {
    let before = words.at(-2)
    let after-comma = before.ends-with(",")
    let inverted = not (after-comma or listed) and words.any(w => w.ends-with(","))
    if inverted or not _is-credential(words.last(), after-comma or listed) or _is-surname-part(words.slice(0, -1).join(" ")) { break }
    listed = after-comma
    words = words.slice(0, -2) + (if after-comma { before.slice(0, -1) } else { before },)
  }
  while words.len() > 1 and _is-title(words.first()) and not _is-surname-part(words.slice(1).join(" ")) {
    words = words.slice(1)
  }
  words.join(" ", default: "")
}

#let _name-parts(name) = {
  let name = _drop-titles(name)
  let halves = _drop-comma-suffix(name).split(",").map(p => p.trim()).filter(p => p != "")
  if halves.len() == 2 and _is-surname-part(halves.at(0)) and _is-given-part(halves.at(1)) {
    let given = _name-words(halves.at(1))
    return (first: given.at(0, default: ""), middle: given.at(1, default: ""), surname: _clean(halves.at(0)))
  }
  // The last word keeps its dots together: a credential ("M.D.", "Ph.D.") is one word, not initials.
  let words = _words(name)
  let parts = if words.len() == 0 { () } else {
    _name-words(words.slice(0, -1).join(" ", default: "")) + _words(_clean(words.last()))
  }
  if parts.len() < 2 { return (first: parts.at(0, default: ""), middle: "", surname: "") }
  let end = if parts.len() > 2 and _is-suffix(parts.last()) { parts.len() - 1 } else { parts.len() }
  let start = end - 1
  // "Ana de Sousa Santos": a particle two words before the end starts a compound surname.
  let lead = end - 3
  if (
    lead >= 1
      and _is-particle(parts.at(lead))
      // "Li Da Wei Zhang": a capitalised particle may be a given name, unless the whole name is in capitals.
      and (lower(parts.at(lead)) == parts.at(lead) or upper(parts.join(" ")) == parts.join(" "))
      and _fold(parts.at(lead + 1)) not in _data.given_name_ends
      and parts.slice(lead + 1, end).all(p => p.match(regex("^\p{L}\p{M}*$")) == none)
  ) { start = lead }
  while start > 1 and _is-particle(parts.at(start - 1)) { start -= 1 }
  (first: parts.at(0), middle: if start > 1 { parts.at(1) } else { "" }, surname: parts.slice(start, end).join(" "))
}

#let _initials(name, parts) = {
  if name.match(_orcid) != none { return name.replace(regex("^https?://orcid\.org/"), "") }
  // Script extensions, as in core: "ー" and "・" belong to katakana names.
  let unspaced = regex("^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]+$")
  if parts.middle == "" and parts.surname == "" and parts.first.match(unspaced) != none { return parts.first }
  let letters = (parts.first, parts.middle, _surname-core(parts.surname)).filter(_has-letter)
  if letters.len() == 0 { return name }
  letters.map(p => {
    let first = p.codepoints().first()
    // Keep a letter whose upper case is two ("ß" → "SS").
    if upper(first).codepoints().len() == 1 { upper(first) } else { first }
  }).join()
}

// Chip text for a group: its alias, else the first letter of each word of the name, skipping a leading "The".
// A name of one word stays whole, as groupInitials keeps it.
#let _group-initials(name, alias) = {
  if alias != none and alias.trim() != "" { return alias.trim() }
  let words = name.split(regex("\s+")).filter(_has-letter)
  let kept = if words.len() > 1 and lower(words.first()) == "the" { words.slice(1) } else { words }
  if kept.len() == 1 { return kept.first() }
  let letters = kept.map(w => {
    let first = w.codepoints().find(c => c.match(regex("\p{L}")) != none)
    if upper(first).codepoints().len() == 1 { upper(first) } else { first }
  }).join()
  if letters == none { name } else { letters }
}

// Later people who repeat taken initials gain the next letters of their surname, then a number.
// Initials a document sets itself stay as written and count as taken, unless an earlier person set
// the same ones.
#let _dedupe-initials(people) = {
  let taken = ()
  let marked = ()
  for p in people {
    let own = p.own-initials and p.initials not in taken
    if own { taken.push(p.initials) }
    marked.push(p + (own-initials: own))
  }
  for p in marked {
    if p.own-initials { (p,); continue }
    let extra = _surname-core(p.surname).codepoints().filter(c => c.match(regex("\\p{L}")) != none)
    let attempt = p.initials
    let i = 1
    while attempt in taken {
      attempt = p.initials + if i < extra.len() { lower(extra.at(i)) } else { str(i) }
      i += 1
    }
    taken.push(attempt)
    (p + (initials: attempt),)
  }
}

// The export's stored parts, when they still fit the name: core's consistentNameParts.
#let _stored-fit(name, first, middle, last) = {
  if _drop-comma-suffix(name) != name { return false }
  // Parts stored before run-together initials were split ("JRR" for "J.R.R. Tolkien") still fit.
  let parts-fit(w) = {
    let (named, f, m, l) = (w(name), w(first), w(middle), w(last))
    let opens(whole, part) = part.len() <= whole.len() and whole.slice(0, part.len()) == part
    let suffixed = named.len() > 2 and _is-suffix(named.last()) and l.at(-1, default: none) != named.last()
    let all = if suffixed { named.slice(0, -1) } else { named }
    let between = all.slice(calc.min(f.len(), all.len()), calc.max(calc.min(f.len(), all.len()), all.len() - l.len()))
    let fits = (
      f.len() > 0
        and f.len() + l.len() <= all.len()
        and opens(all, f)
        and opens(all.rev(), l.rev())
        and opens(between, m)
        and (l.len() > 0 or between.len() == m.len())
    )
    fits or (f.len() > 0 and l.len() > 0 and named.join("") == (l + f + m).join(""))
  }
  parts-fit(text => _words(_clean(text))) or parts-fit(_name-words)
}

// One person as (name, initials, ack, levels: (slug: level), equal, corresponding), from an inline dict
// or an author of the app's JSON export.
#let _person(entry) = {
  if type(entry) != dictionary or type(entry.at("name", default: none)) != str {
    panic("credit-matrix: each contributor needs a name, got " + repr(entry))
  }
  // Composed (NFC), with control characters as spaces, as core's cleanText reads a name.
  let name = entry.name.normalize(form: "nfc").replace(regex("[\s\p{Cc}\x{FEFF}]+"), " ").trim()
  let scores = (:)
  if "contributions" in entry {
    // JSON export: canonical English role names with 0-100 scores; a repeated role keeps its top score.
    for c in entry.contributions {
      let slug = _slug-by-name.at(c.role, default: none)
      if slug == none { _unknown-role(c.role, name) }
      scores.insert(slug, calc.max(scores.at(slug, default: 0), c.score))
    }
    scores = scores.pairs().map(((slug, score)) => (slug, _level(score, slug, name))).to-dict()
  } else {
    let roles = entry.at("roles", default: (:))
    if type(roles) == array { roles = roles.map(r => (r, true)).to-dict() }
    for (role, value) in roles {
      if role not in _slugs { _unknown-role(role, name) }
      scores.insert(role, _level(value, role, name))
    }
  }
  if not _has-letter(name) and name.match(_orcid) == none {
    panic("credit-matrix: a contributor's name needs a letter or an ORCID iD, got " + repr(entry.name))
  }
  // The JSON export stores the name parts the app used; take them while they still fit the name.
  let stored = ("firstName", "middleName", "surname").map(k => entry.at(k, default: none))
  let parts = if stored.all(v => type(v) == str) and _stored-fit(name, ..stored) {
    (first: _clean(stored.at(0)), middle: _clean(stored.at(1)), surname: _clean(stored.at(2)))
  } else { _name-parts(name) }
  let given = entry.at("initials", default: none)
  let group = entry.at("kind", default: "person") == "group"
  let alias = entry.at("alias", default: none)
  let own = group or (type(given) == str and given.trim() != "")
  (
    name: name,
    // What the heatmap's name mode shows: a group's alias, else the name.
    label: if group and type(alias) == str and alias.trim() != "" { alias.trim() } else { name },
    initials: if group { _group-initials(name, alias) } else if own { given.trim() } else { _initials(name, parts) },
    own-initials: own,
    surname: parts.surname,
    ack: entry.at("contributorType", default: none) == "non-author" or entry.at("non-author", default: false),
    levels: _slugs.filter(s => scores.at(s, default: "none") != "none").map(s => (s, scores.at(s))).to-dict(),
    equal: entry.at("equalContribution", default: entry.at("equal-contribution", default: false)),
    corresponding: entry.at("corresponding", default: false),
  )
}

#let _people(contributors) = {
  let list = if type(contributors) == dictionary and "authors" in contributors { contributors.authors } else {
    contributors
  }
  if type(list) == dictionary { list = (list,) }
  _dedupe-initials(list.map(_person))
}

// The catalog for `lang`: auto takes the document's text.lang and falls back to English.
// Typst keeps the region apart (text.region), so auto sees TW, HK and MO there: Traditional Chinese has no
// catalog and must not get Simplified.
#let _locale(lang) = {
  let wanted = if lang == auto { text.lang } else { lang }
  let base = wanted.split("-").first()
  let subtags = wanted.split("-").slice(1).map(lower)
  let traditional = base == "zh" and not subtags.contains("hans") and (
    subtags.any(part => part in ("hant", "tw", "hk", "mo"))
      or (lang == auto and text.region != none and upper(text.region) in ("TW", "HK", "MO"))
  )
  let code = if traditional { "en" } else if wanted in _data.locales { wanted } else if base == "pt" {
    "pt-PT"
  } else if base == "zh" { "zh-Hans" } else if base in _data.locales { base } else if lang == auto { "en" } else {
    panic("credit-matrix: no translations for lang \"" + lang + "\". Use one of: " + _data.locales.keys().join(", "))
  }
  _data.locales.at(code)
}

#let _fill(template, vars) = template.replace(regex("\{(\w+)\}"), m => vars.at(
  m.captures.first(),
  default: m.text,
))

// Spanish "y" becomes "e" before an i sound, as in ICU: "Ana e Isabel", but "Ana y Hierro".
#let _sep(sep, next) = if sep.trim() == "y" and next.contains(regex("^(?i)h?i")) and not next.contains(
  regex("^(?i)hi[aeiou]"),
) { sep.replace("y", "e") } else { sep }

#let _join-names(names, list) = if names.len() <= 2 { names.join(_sep(list.pair, names.last())) } else {
  names.first() + list.start + names.slice(1, -1).join(list.middle) + _sep(list.end, names.last()) + names.last()
}

#let _with-level(label, level, loc, levels) = if levels and level != "lead" {
  _fill(loc.ui.levelAnnotation, (label: label, level: loc.ui.at(level)))
} else { label }

// The statement as lines of (label, rest) segments, each line led by its prefix, plus the notes.
#let _statement-lines(people, format, levels, loc) = {
  let ui = loc.ui
  let body(group) = if format == "by-role" {
    _slugs
      .filter(s => group.any(p => s in p.levels))
      .map(s => (
        loc.roles.at(s),
        group.filter(p => s in p.levels).map(p => _with-level(p.name, p.levels.at(s), loc, levels)).join(ui.nameListSeparator),
      ))
  } else {
    group
      .filter(p => p.levels.len() > 0)
      .map(p => (
        p.name,
        p.levels.pairs().map(((s, l)) => _with-level(loc.roles.at(s), l, loc, levels)).join(ui.nameListSeparator),
      ))
  }
  let lines = ()
  let credit = body(people.filter(p => not p.ack))
  if credit.len() > 0 { lines.push(("CRediT:", credit)) }
  let ack = body(people.filter(p => p.ack))
  if ack.len() > 0 { lines.push((ui.acknowledgements + ui.labelSeparator.trim(at: end), ack)) }
  if lines.len() == 0 { return ((), ()) }
  let notes = ()
  let equal = people.filter(p => p.equal).map(p => p.name)
  if equal.len() > 1 { notes.push(_fill(ui.equalContributionNote, (names: _join-names(equal, loc.list)))) }
  let corr = people.filter(p => p.corresponding).map(p => p.name)
  if corr.len() > 0 { notes.push(_fill(ui.correspondenceNote, (names: _join-names(corr, loc.list)))) }
  (lines, notes)
}

#let _check-format(format) = if format not in ("by-role", "by-author") {
  panic("credit-matrix: format must be \"by-role\" or \"by-author\", got " + repr(format))
}

/// The statement as plain text, the same as the app's: "CRediT: Marie Skłodowska-Curie: Conceptualization; ...".
/// Needs context when `lang` is auto.
#let credit-statement-text(contributors, format: "by-author", levels: false, lang: auto) = {
  _check-format(format)
  let loc = _locale(lang)
  let (lines, notes) = _statement-lines(_people(contributors), format, levels, loc)
  (
    lines.map(((prefix, segs)) => prefix + " " + segs.map(((l, r)) => l + loc.ui.labelSeparator + r).join(loc.ui.segmentSeparator))
      + notes
  ).join("\n\n", default: "")
}

/// A CRediT statement, one paragraph per line, labels in bold. Contributors are an array of
/// `(name: .., roles: (slug: level))` dicts or the app's JSON export.
#let credit-statement(contributors, format: "by-author", levels: false, lang: auto) = context {
  _check-format(format)
  let loc = _locale(lang)
  let (lines, notes) = _statement-lines(_people(contributors), format, levels, loc)
  for (prefix, segs) in lines {
    par[#strong(prefix) #segs.map(((l, r)) => [#strong(l)#(loc.ui.labelSeparator)#r]).join(loc.ui.segmentSeparator)]
  }
  for note in notes { par(note) }
  [#metadata(credit-statement-text(contributors, format: format, levels: levels, lang: lang)) <credit-statement>]
}

/// A role-by-contributor table. A cell shows the level word (or `marks`), or a check mark
/// when `levels` is false. Only roles someone holds are listed.
#let credit-table(contributors, levels: true, lang: auto, marks: auto) = context {
  let loc = _locale(lang)
  let people = _people(contributors)
  let mark(level) = if marks != auto { marks.at(level) } else if levels { loc.ui.at(level) } else { sym.checkmark }
  let roles = _slugs.filter(s => people.any(p => s in p.levels))
  table(
    columns: (auto,) + (auto,) * people.len(),
    align: (x, _) => if x == 0 { left } else { center },
    table.header([], ..people.map(p => strong(p.name))),
    ..roles
      .map(s => (
        [#loc.roles.at(s)],
        ..people.map(p => if s in p.levels { mark(p.levels.at(s)) } else { [] }),
      ))
      .flatten(),
  )
}

/// A role-by-contributor heatmap in the app's colours, as a figure whose alt text is the
/// by-author statement. `caption` and the other named arguments go to `figure`.
#let credit-heatmap(
  contributors,
  levels: true,
  lang: auto,
  color: auto,
  palette: "blue",
  shape: "square",
  size: auto,
  font: "sans",
  font-size: 7.5pt,
  legend: true,
  legend-position: "auto",
  marks: false,
  labels: "full",
  horizontal: false,
  initials: false,
  skipempty: true,
  cell: 14pt,
  gap: 1.5pt,
  ..figure-args,
) = context {
  let palettes = (blue: rgb("#1f4e79"), green: rgb("#00724c"), gray: rgb("#404040"))
  assert(palette in palettes, message: "credit-matrix: unknown palette")
  assert(shape in ("square", "rounded", "circle"), message: "credit-matrix: unknown shape")
  assert(labels in ("full", "short"), message: "credit-matrix: labels must be full or short")
  assert(type(marks) == bool, message: "credit-matrix: marks must be true or false")
  assert(legend-position in ("auto", "right", "bottom"), message: "credit-matrix: legend-position must be auto, right or bottom")
  assert(
    type(font) == array or type(font) == str,
    message: "credit-matrix: font must be sans, serif, a family name or an array of family names",
  )
  assert(font-size >= 4.5pt and font-size <= 24pt, message: "credit-matrix: font-size must be between 4.5pt and 24pt")
  let sans-stack = ("IBM Plex Sans", "DejaVu Sans", "Arial", "DejaVu Sans Mono")
  // A family name goes first; the sans stack still draws what the family lacks.
  set text(font: if font == "serif" { ("Libertinus Serif", "Times New Roman") } else if font == "sans" { sans-stack } else {
    (..if type(font) == array { font } else { (font,) }, ..sans-stack)
  })
  let font-ratio = font-size / 7.5pt
  let hue = if color == auto { palettes.at(palette) } else { color }
  let cell = if size == auto { cell } else { size }
  assert(cell > 0pt and cell <= 192pt, message: "credit-matrix: size must be between 0 and 192pt")
  let radius(side) = if shape == "circle" { side / 2 } else if shape == "rounded" { 2pt } else { 0pt }
  let loc = _locale(lang)
  let people = _people(contributors)
  let roles = _slugs.filter(s => not skipempty or people.any(p => s in p.levels))
  let role-label(s) = {
    let label = loc.roles.at(s)
    if labels == "short" {
      // clusters, not bytes: str.len/slice count UTF-8 bytes and would cut inside a character
      let c = label.clusters()
      str(_slugs.position(x => x == s) + 1) + " " + c.slice(0, calc.min(12, c.len())).join() + if c.len() > 12 { "…" }
    } else { label }
  }
  let fill(level) = if level == "none" { _none-fill } else {
    let f = if levels { _fractions.at(level) } else { 1 }
    std.color.mix((rgb("#ffffff"), (1 - f) * 100%), (hue, f * 100%), space: rgb)
  }
  let luminance(c) = {
    let v = rgb(c).components().slice(0, 3).map(v => {
      let s = v / 100%
      if s <= 0.03928 { s / 12.92 } else { calc.pow((s + 0.055) / 1.055, 2.4) }
    })
    0.2126 * v.at(0) + 0.7152 * v.at(1) + 0.0722 * v.at(2)
  }
  let swatch(level, side: cell) = {
    let background = fill(level)
    let l = luminance(background)
    let ink = if (l + 0.05) / (luminance(_ink) + 0.05) >= 1.05 / (l + 0.05) { _ink } else { rgb("#ffffff") }
    box(width: side, height: side)[
      #place(top + left, rect(width: side, height: side, radius: radius(side), fill: background, stroke: 0.35pt + rgb("#c9c9c5")))
      #if marks and level != "none" {
        if levels {
          let dots = (supporting: 1, equal: 2, lead: 3).at(level)
          for i in range(dots) {
            place(top + left, dx: side / 2 + (i - (dots - 1) / 2) * side * 0.22 - side * 0.085,
              dy: side / 2 - side * 0.085, circle(radius: side * 0.085, fill: ink))
          }
        } else {
          place(center + horizon, text(size: side * 0.7, fill: ink, sym.checkmark))
        }
      }
    ]
  }
  let author-label(p) = if initials { p.initials } else { p.label }
  let top-labels = if horizontal { roles.map(role-label) } else { people.map(author-label) }
  let left-labels = if horizontal { people.map(author-label) } else { roles.map(role-label) }
  let top = top-labels.map(label => text(size: 8pt * font-ratio, fill: _ink, label))
  let top-height = calc.max(8pt * font-ratio * 1.2, ..top.map(t => measure(t).height))
  let column-gap = calc.max(gap, top-height * calc.sqrt(2) - cell)
  let row-gap = calc.max(gap, font-size * 1.2 - cell)
  let climb = (calc.max(0pt, ..top.map(t => measure(t).width)) + top-height) * calc.sqrt(0.5)
  let overhang = calc.max(0pt, ..range(top.len()).map(i =>
    (measure(top.at(i)).width + top-height) * calc.sqrt(0.5) - cell / 2
      - (top.len() - 1 - i) * (cell + column-gap)
  ))
  let cols = top.len()
  let rows = left-labels.len()
  let drawing = if roles.len() == 0 or people.len() == 0 { text(size: 8pt * font-ratio, fill: _ink-dim, loc.ui.emptyState) } else {
    let grid-figure = pad(right: overhang, grid(
      columns: (auto,) + (cell,) * cols,
      column-gutter: (6pt,) + (column-gap,) * cols,
      row-gutter: (6pt,) + (row-gap,) * rows,
      align: (x, _) => if x == 0 { right + horizon } else { center + horizon },
      [], ..top.map(t => box(width: cell, height: climb, place(
        bottom + left,
        dx: cell / 2,
        rotate(-45deg, origin: bottom + left, box(width: measure(t).width, t)),
      ))),
      ..range(rows).map(row => (
        text(size: font-size, fill: _ink-dim, left-labels.at(row)),
        ..range(cols).map(col => {
          let p = people.at(if horizontal { row } else { col })
          let s = roles.at(if horizontal { col } else { row })
          swatch(p.levels.at(s, default: "none"))
        }),
      )).flatten(),
    ))
    if legend {
      let keys = if levels { ("lead", "equal", "supporting", "none") } else { ("contributed", "none") }
      let key = keys.map(k => box[#box(baseline: 25%, swatch(if k == "contributed" { "lead" } else { k }, side: 10pt)) #text(
        size: font-size, fill: _ink-dim, loc.ui.at(k),
      )])
      let right-key = stack(spacing: 6pt, ..key)
      let bottom = stack(spacing: 10pt, grid-figure, align(center, key.join(h(10pt))))
      let right = stack(dir: ltr, spacing: 12pt, grid-figure, pad(top: climb + 6pt, right-key))
      let bottom-bounds = measure(bottom)
      let right-bounds = measure(right)
      let grid-width = cols * (cell + column-gap) - column-gap
      let grid-height = measure(grid-figure).height - climb - 6pt
      let use-right = legend-position == "right" or (
        legend-position == "auto" and grid-height >= grid-width * 1.5
          and right-bounds.width <= bottom-bounds.width * 1.35
          and right-bounds.width <= font-size * 48
          and right-bounds.height <= bottom-bounds.height
      )
      if use-right { right } else { bottom }
    } else { grid-figure }
  }
  figure(
    drawing,
    kind: image,
    alt: loc.ui.heatmapTitle + ". " + credit-statement-text(contributors, levels: levels, lang: lang),
    ..figure-args,
  )
}
