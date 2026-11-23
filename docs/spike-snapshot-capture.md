# Spike: capturing a picture of the commented area

Phase 0 of [concept-snapshot-previews.md](concept-snapshot-previews.md). Status: the prototype passes the gate in Blink, Gecko and WebKit on Linux. **The measurement on a real iPad is still open**; it is the one the gate asks for.

## What was built

- `apps/web/src/bridge/capture.js`: the capture ("S1"). The bridge carries it only when the app asks (`BridgeConfig.capture`).
- `/spike/capture`: a page that runs a fixed corpus of 22 documents, each with an outcome written down in advance (store or refuse) and a checklist of what must stay recognisable. It measures every capture in the page itself and can upload the result as a document.
- `?debug=capture` on a document: while the composer is open on a region or a sketch, the picture of that area is shown with the app's ink on top.
- `apps/web/scripts/spike-capture.ts`: runs the corpus in the three engines and gives the page a real screenshot of every captured area to compare with.

Nothing is stored and no product path uses the code.

## How the capture works

Every box and every line of text is written as an absolutely positioned element at the place the live page reports (`getBoundingClientRect`, `Range.getClientRects`), with its paint properties inlined. The result is a string, wrapped in SVG `<foreignObject>`, loaded as a `data:` image, drawn to a canvas and exported as JPEG. Nothing is laid out a second time.

## Results (Linux, 10 captures per document)

| | Chromium 159 | Firefox 159 | WebKit 27.2 (GTK) |
|---|---|---|---|
| Outcome as expected, picture not blank | 22/22 | 22/22 | 22/22 |
| Stored of the 18 expected to be stored | 18 | 18 | 18 |
| Reference points within 3 CSS px (16 documents have them) | 16/16, worst 2.3 | 16/16, worst 2.3 | 16/16, worst 2.1 |
| Slowest first capture | 122 ms | 118 ms | 231 ms |
| Warm captures, p95 | 106 ms | 87 ms | 111 ms |
| Largest file | 72 KB | 76 KB | 63 KB |
| Longest slice of the walk | 12 ms | 13 ms | 24 ms |
| Longest single draw of the picture | 8 ms | 17 ms | 12 ms |

Gate: outcome ≥ 95 %, alignment within 3 px ≥ 95 %, p95 ≤ 800 ms, file ≤ 300 KB, no slice over 50 ms. All met on these three.

Fidelity (criterion a2) was judged by comparing capture and screenshot side by side for each document. All 18 stored documents show what their checklist names. The comparison was done by the model that wrote the prototype, not by a second reviewer.

## What the spike found

1. **Export works from the sandboxed frame in all three engines, but only from a `data:` URL.** An SVG loaded from a `blob:` URL taints the canvas in Chromium and WebKit when the frame has an opaque origin.
2. **WebKit does not apply an SVG `viewBox` to foreign content.** The picture is scaled inside the foreign object instead.
3. **WebKit paints blurred shadows wrongly under a transform** (a solid band, or nothing). Under CSS `zoom` they are right, so WebKit scales by zoom; the other engines keep the transform, which reproduces text widths more exactly. A shadow on an element that is itself scaled is left out in WebKit.
4. **WebKit decodes images inside the SVG lazily.** The first draw of a document with a large embedded image came out without it. The capture now draws again until two draws give the same pixels (2 to 3 draws, about 50 to 100 ms more), only when the picture embeds images or fonts.
5. **Fallback fonts move the end of a line, not its start.** With a remote web font the line ended 24 px off. Each such line is now fitted to the width the page measured, by letter spacing; the error dropped to 2 px. The bridge reports the fallback.
6. **Cost is dominated by reading styles.** Boxes of elements outside the crop are built only if something inside them shows. A page with 6000 elements takes 110 to 160 ms.
7. **The refusals work.** Rotated content under the mark, an image without CORS under the mark, a declarative closed shadow root and a clone of a clonable closed shadow host are all refused before a picture exists. A closed root made with `attachShadow` is reproduced.
8. **Typed values stay out.** Text inputs, password fields and textareas are drawn empty; the selected option and checked state are kept.

## Known limits of the prototype

- Paint order is approximated: every clone is positioned, positioned originals are lifted one layer.
- Pseudo-elements have no measurable box; theirs is derived from computed style. `counter()` content is not resolved (flagged).
- Rotated and skewed elements become placeholders; under the mark they cause a refusal.
- Text of an element that lies outside the crop is skipped even if it overflows into it.
- Not drawn: scrollbars, the ellipsis of clipped text, hyphens added by automatic hyphenation, `::first-letter`, `::marker` styling (markers are approximated), `backdrop-filter`, masks.
- Remote background images are dropped and counted as not reproduced.
- Controls the page did not restyle are drawn by putting an empty control of the same kind into the picture.

## Open: the iPad

WebKit on Linux is the same engine as Safari but not the same build, text stack or graphics path. Still to be measured on the device: whether the export works at all, the lazy image decoding (finding 4), shadows under zoom and transform (finding 3; four documents are captured both ways for this), and the times.

To run it: open `https://sharedoc-annotate.lamberti.io/spike/capture` on the iPad, tap "Run the corpus", then "Upload the results". The link that appears holds the figures and all pictures.
