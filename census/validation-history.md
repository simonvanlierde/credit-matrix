# Earlier census validation

These notes record the earlier parser and labelling checks. Run the commands from `census/`.
See the [census README](README.md#human-check) for the human check and the
[model card](MODEL_CARD.md#evaluation) for the shipped encoder.

## Validation

The tag agreement scores cover only publishers with 1,000 or more tagged articles that also print a
statement (MDPI, Frontiers, OUP, SAGE, The Royal Society, AAAS and Pensoft). `census label --set`
(seed 20261013) writes the hand-label set for the rest. `--sizes 700 150 150` draws a larger set
with that many `statement_text`, `contrib_text` and `none` rows; the default is 100, 30 and 30.
`--exclude <csv>...` leaves out articles earlier label files hold, so a second set with another
seed adds new ones; its weights then stand for the articles left:

- `data/labels/oa-2026-10-set.csv`, 160 articles for the labeller: `pmcid`, `overlap`, `authors`,
  `text` and `gold`, shuffled, blind like the `label` sample. Each article's stratum and weight are
  in `data/labels/oa-2026-10-set-key.csv`, which the labeller does not open: a stratum or weight
  would give away the style. Within each style, publishers get rows by the square root of their
  article count; publishers under 0.5% of a style share an "(other)" stratum.
  - 100 `statement_text` articles (about 707,000 in the pool). Springer Nature gets 27 rows over
    its BMC (11), Nature Publishing Group (11) and Springer (5) strata; Elsevier and articles with
    no publisher get 12 each, "(other)" 11, Wiley 10 and Wolters Kluwer 7, then 2 to 4 each for
    RSC, ACS, ASBMB, BMJ, KeAi, Taylor & Francis and the Company of Biologists.
  - 30 `contrib_text` articles (about 22,400 in the pool, two thirds of them eLife). eLife gets 7
    rows; 13 of the other 23 go to Brazilian society journals, one each.
  - 30 `none` articles from every publisher: a contributions text was found but no CRediT roles
    were read from it. A gold label other than `none` is a missed statement. Only 255,341 of the
    6.1 million `none` articles keep such a text; misses in the other 5.9 million are not measured.
  - A key file's `weight` is a stratum's article count over its rows. Square-root allocation draws
    small publishers more often than their size, so `score` counts each row by its weight; the
    article counts it prints are unweighted. `score` reads `<labels>-key.csv` beside the labels, or
    the file given with `--key`; without one, every row weighs 1 under the database's publisher.
  - 25 rows marked `overlap` for a second labeller. Copy the blank file before anyone labels it;
    the second labeller fills only the overlap rows of the copy, and
    `census score <first.csv> --second <copy.csv>` prints their agreement on those rows.
- `data/labels/oa-2026-10-set-disagreements.csv`: 20 MDPI articles where the parser and the tags
  disagree, with both shown, drawn with their own seed so the label set can change without changing
  them. Fill `wrong` with `tag`, `parser`, `both` or `neither`, and `notes`; `census score` on that
  file counts the answers. The tags were often the wrong ones, so tag agreement is not the parser's
  accuracy.

Two language-model runs labelled the set, and a third settled where they differed
(`oa-2026-10-set-opus-adj-defb.csv`; `oa-2026-10-set.csv` is the blank sheet, which scores as empty
tables). The rule parser on those labels
(`census score data/labels/oa-2026-10-set-opus-adj-defb.csv --key data/labels/oa-2026-10-set-key.csv`):

| Style | Articles | Precision | Recall | F1 | Exact (95% interval) |
| --- | --- | --- | --- | --- | --- |
| `statement_text` | 100 | 0.971 | 0.898 | 0.933 | 0.652 (0.547 to 0.745) |
| `contrib_text` | 30 | 0.998 | 0.995 | 0.997 | 0.938 (0.699 to 0.990) |
| `none` | 30 | - | 0.0 | 0.0 | 0.868 (0.686 to 0.952) |

For `none`, exact is the share of articles the labels also give no roles; the recall of 0.0 means the
parser found none of the roles in the rest. These are pooled, weighted figures per style. `score` also prints a table per style and publisher,
but with 1 to 12 rows per stratum it is for spotting failure patterns, not for accuracy per
publisher. A third table goes per style and role, counting for each role only the articles where it
was predicted or labelled. It shows which roles the parser or a model gets wrong: on `oa-2026-10`,
visualization and writing – review & editing. On the 25 overlap rows the two labelling runs agree
at F1 0.993, with 22 of 25 articles exactly the same (`--second`, run B against run A). On the 20
MDPI disagreements, a language model judged the tag wrong in 18 and both wrong in 2
(`oa-2026-10-set-disagreements-opus.csv`); it found the parser alone wrong in none.

### Checked labels

`gold500b` is 500 articles from `set2000`. Three runs of a large language model labelled them under definition B, with an
adjudication where they differed: 261 are `credit` (statements that mostly use CRediT role names)
and 239 `narrative`. To check the labels, 40 rows were drawn (20 per stratum, seed 20261117). An
agent read all 40 and passed 36 as clearly right. A person ruled on the other 4, all `narrative`
and all wrong as labelled by a few pairs each. So `credit` is 20 of 20 exact and `narrative` 16 of
20.

Pair-level scores, general view (any wording that names a role). The rule parser is the one the
census ran (parser hash `0246f5bf4117`, before the parser fixes in #357 and #358, which change about
1% of statements). The encoder is `ettin-68m-mixnarr7k`, seed 1:

| Label | Parser P | Parser R | Parser F1 | Encoder P | Encoder R | Encoder F1 |
| --- | --- | --- | --- | --- | --- | --- |
| `credit` | 0.988 | 0.832 | 0.903 | 0.953 | 0.984 | 0.968 |
| `narrative` | 0.866 | 0.036 | 0.069 | 0.879 | 0.958 | 0.917 |
| `credit`, strict view (CRediT terms only) | 0.964 | 0.934 | 0.949 | 0.836 | 0.993 | 0.908 |

Over five encoder seeds, `narrative` F1 is 0.917 to 0.923 and `credit` 0.968 to 0.972.

On this set, the rule parser missed about one in six pairs in CRediT-worded statements. That
result is for the rule parser, not the published census, which uses the encoder for article-wide
free-text statements.
