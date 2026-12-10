# compact-json — tabular data in one JSON document, streamable by line

compact-json is a way to carry **tabular data in one JSON object with a header and a footer**: the rows are
positional arrays named once by a `columns` array, and the line breaks of the document follow a fixed
convention. The whole body is read with `JSON.parse`; while it streams, it is read line by line with nothing
more than a line splitter and `JSON.parse` per line. data-fair's `/lines` is its producer today (last
section); this document is the contract any consumer can rely on.

## 1. What it is and why

```
{"total":3,"columns":
["commune","population","actif"],"rows":[
["Nantes",323204,true],
["Brest",139926,false],
["Vannes",54420,true]
],"next":"https://…/lines?format=compact-json&after=…"}
```

- **One valid JSON document.** Any JSON tool reads a complete body; no library is ever required.
- **Positional rows, named once.** The keys are written once in `columns`, like a CSV header, instead of in
  every row: about half the bytes of the same rows as objects, and a faster parse.
- **Dense like CSV, typed like JSON.** Numbers, booleans, `null`, nested arrays and objects keep their JSON
  types; strings escape their own line breaks and quotes.
- **Native parsing.** One `JSON.parse` for a page, or one per row line while streaming: the work stays in the
  runtime's native parser.
- **Trivially streamable.** The envelope keys known before the rows are on the header lines, the keys known
  only at the end are on the last line, and each row is a line of its own: a consumer handles rows as they
  arrive and a producer sends them as it produces them.

The in-memory shapes a consumer can hold the rows in, with their measured memory and time, are in the
[lib's README](https://github.com/data-fair/lib/blob/main/packages/utils/compact-json/README.md).

## 2. The contract

A consumer can rely strictly on these rules; `checkCompactJson` checks their substance (section 7).

1. **Line 1** opens the envelope: `{`, then the header keys other than `columns`, each followed by `,`,
   then exactly `"columns":`. With no such key, line 1 is `{"columns":`.
2. **Line 2** is `columns`, a JSON array of strings (the keys of the row positions), followed by exactly
   `,"rows":[`. A column is always a plain string.
3. **Each row** is on its own line: a JSON array with exactly `columns.length` values, in the order of
   `columns`, `null` for a missing value, followed by `,` except for the last row. With no row, line 2 is
   directly followed by the last line.
4. **The last line** starts with `]` (closing the rows), carries the keys known only at the end, each
   preceded by `,`, and ends with `}`.
5. **`\n` is the only line separator.** No `\r` anywhere, no blank line, no line break after the last line.
   No other `\n` exists in the body: string values escape theirs.
6. **The envelope is the union** of the keys of the header lines and of the last line, and every key
   appears once: never on both, never twice on a line. `columns` is only at the end of line 1 and `rows`
   only at the end of line 2. A key that changes the meaning of the rows (reserved: `dicts`) is always on
   the header lines.
7. **A complete body is one valid JSON document**, whose `rows` are exactly the row lines.
8. **The error line.** A producer that fails after its first byte writes, on a line of its own after the
   header lines, `{"error":{"status":<number>,"message":<string>}}` followed by `\n`, not preceded by a
   comma (the last row line before it has none). It is the last line of the body, which is then cut: the
   document is not valid JSON, so a naive consumer fails instead of taking a partial page for a complete
   one.

## 3. What is not contractual

Consumers must not rely on:

- the page size, or the number of rows of a page;
- the order of the envelope keys beyond the rules above, nor which keys are present: consumers accept
  unknown keys, and which keys are present is the producer's (section 8);
- which keys are on the header lines and which on the last line, `columns` aside: a key may move between
  them across versions, so a consumer reads the envelope as the union of both (rule 6), never a key from a
  given line;
- chunk and network boundaries: a chunk may end anywhere, inside a line or a multi-byte character;
- whitespace inside a line;
- the formatting of numbers (`1.0` or `1`, exponents);
- the order of keys inside nested values (objects inside a row or inside an envelope key).

## 4. Evolution and compatibility

- New envelope keys may appear; a key never changes meaning without a new `format` value. Readers ignore
  unknown envelope keys.
- A change to the meaning of the rows comes only through a key reserved today (`dicts`: per-column
  dictionaries, where an integer would be an index rather than a value), on the header lines (rule 6), which
  a v1 reader must reject (the lib's reader refuses it instead of returning indices as data); otherwise
  through a new `format` value.
- `columns` stays an array of strings forever: a later per-column description goes in a sibling envelope key
  indexed by column name, never as an object inside `columns`.
- The rules of section 2 never change without a new `format` value.

## 5. Errors

- **Before the first byte**: an ordinary HTTP error (status, body, nothing partial).
- **After the first byte**: the error line (rule 8), then the connection is cut without completing the
  response (in HTTP/1.1, no final chunk: a cache does not keep the broken body).
- **What a browser delivers**: the cut rejects the read of the body (`TypeError: network error`). A streaming
  reader that keeps the text received before the rejection still holds the error line and reports its status
  and message; `res.text()` rejects and loses the whole body, so the text path only knows the body was cut.

## 6. Reading it

- **Whole**: `JSON.parse(text)` (or `res.json()`, `$fetch`), then `doc.columns` and `doc.rows`, no helper. A
  body cut by a failure mid-stream makes the read reject in a browser, the text and the server's message lost.
- **Streamed**: `const page = await readCompactJson(res.body)` (`stream.js`) resolves once the header is read, `for await
  (const row of page.rows)` gives the rows as they arrive, and the keys of the last line are on `page` after
  the loop; a `CompactJsonError` with the server's status and message from its error line, kept even when the
  connection is cut right after it, or truncated: the only reader that tells why a response failed.
- **Whole text, rows iterated**: `iterateCompactJson(text)` (`iterate.js`) returns the header and iterates the rows,
  each parsed when reached, never all held; it expects the text of a successful, complete response.
- **Shapes in memory**: row arrays read by index (`columnIndex`), row arrays behind an accessor class
  (`withAccessors`, `rowClass`: the recommended pattern for code written as `row.key`); columnar
  shapes and string interning were measured, not provided. See the
  [lib's README](https://github.com/data-fair/lib/blob/main/packages/utils/compact-json/README.md), not
  repeated here.

## 7. How the contract is enforced

- `checkCompactJson(text)` (`@data-fair/lib-utils/compact-json/check.js`) checks a whole body against the
  rules of section 2: it returns `{}` for a complete document, `{ error }` for a body whose lines are valid up
  to an error line, and throws `compact-json line <n>: …` on the first line that breaks a rule.
- The producer's api tests run it on every compact-json response they fetch, over a matrix of request shapes
  (`tests/features/datasets/compact-json.api.spec.ts`), and on every body of the send path's unit tests,
  error lines included (`compact-json-stream.unit.spec.ts`).
- The lib's tests run it on a corpus of valid bodies and of invalid ones, each breaking one rule, and on the
  bodies its reader's tests read.

## 8. The `/lines` producer

`GET /datasets/{id}/lines?format=compact-json` (and `own/{owner}/lines`):

- **Columns**: the selected fields in order, then the keys the request adds: `_score` only when ES ranks the
  rows (a `q`, or a sort by `_score`), `_id`, `_highlight`, `_thumbnail`, `_geo_distance`. The values are
  those of `format=json` for the same request (same transform: `truncate`, `html`, `arrays`, attachment
  URLs, highlights), placed by column.
- **Envelope keys**: `total` on line 1 when ES counted exactly; on the last line `next` (the URL of the next
  page, same `after` cursor as `format=json`), `totalCollapse`, `meta`, and, in the approximate-count mode,
  the estimated `total` with `meta.totalMarginPct` (computed by a second request the first byte does not
  wait for).
- **Pagination**: same `size` limit and `after` cursor as `format=json`; the next page is given by `next`
  only.
- **HTTP**: `Content-Type: application/json; charset=utf-8`, chunked, no `Content-Length`, no `Link`
  header, no content-derived ETag: the body is sent as it is produced, and not promising those headers keeps
  the producer's memory free to become independent of the page size
  ([read-lines-efficiency.md](read-lines-efficiency.md#compact-json)). The pre-query `finalizedAt` 304 and
  the `?finalizedAt=` caching apply. `agent_text=true` is refused (400).
- **Errors**: in an error line, the message of a 5xx error is the HTTP status text unless the error is
  explicitly exposable: a server error's own text is never sent.
