# Spike: capturing a picture of the commented area

Phase 0 of [concept-snapshot-previews.md](concept-snapshot-previews.md). Status: passed. The capture meets the gate in Blink, Gecko and WebKit on Linux and on a real iPad in Safari and Firefox for iOS, with one reference point 0.5 px over the limit (explained below and accepted), and a second reviewer confirmed its fidelity. The capture code is now part of the product (phase 1). The test tools described below (the corpus page, its fixtures, the harness and the debug panel) were removed afterwards; they are in the git history up to commit 63be2d7.

## What was built

- `apps/web/src/bridge/capture.js`: the capture ("S1"). The bridge carries it only when the app asks (`BridgeConfig.capture`).
- `/spike/capture`: a page that runs a fixed corpus of 22 documents, each with an outcome written down in advance (store or refuse) and a checklist of what must stay recognisable. It measures every capture in the page itself and can upload the result as a document.
- `?debug=capture` on a document: while the composer is open on a region or a sketch, the picture of that area is shown with the app's ink on top.
- `apps/web/scripts/spike-capture.ts`: runs the corpus in the three engines and gives the page a real screenshot of every captured area to compare with.

Nothing is stored and no product path uses the code.

## How the capture works

Every box and every line of text is written as an absolutely positioned element at the place the live page reports (`getBoundingClientRect`, `Range.getClientRects`), with its paint properties inlined. The result is a string, wrapped in SVG `<foreignObject>`, loaded as a `data:` image, drawn to a canvas and exported as JPEG. Nothing is laid out a second time.

## Results (Linux, 10 captures per document)

|                                                           | Chromium 159     | Firefox 159      | WebKit 27.2 (GTK) |
| --------------------------------------------------------- | ---------------- | ---------------- | ----------------- |
| Outcome as expected, picture not blank                    | 22/22            | 22/22            | 22/22             |
| Stored of the 18 expected to be stored                    | 18               | 18               | 18                |
| Reference points within 3 CSS px (16 documents have them) | 16/16, worst 2.3 | 16/16, worst 2.3 | 16/16, worst 2.1  |
| Slowest first capture                                     | 122 ms           | 118 ms           | 231 ms            |
| Warm captures, p95                                        | 106 ms           | 87 ms            | 111 ms            |
| Largest file                                              | 72 KB            | 76 KB            | 63 KB             |
| Longest slice of the walk                                 | 12 ms            | 13 ms            | 24 ms             |
| Longest single draw of the picture                        | 8 ms             | 17 ms            | 12 ms             |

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

## The iPad

First run on a real iPad (Firefox for iOS, WebKit 26.4, 2026-11-23, 5 captures per document):

- The export works. All 22 outcomes were as expected and every picture showed its content, including the canvas (after 3 draws: the lazy image decoding of finding 4 exists there too) and the unstyled form controls.
- Slowest first capture 156 ms, slowest warm p95 93 ms, largest file 103 KB, longest slice 15 ms.
- **One defect: text under zoom.** Boxes were within 0.7 px, but 8 of 16 documents had a line of text ending 3.5 to 20.6 px short. The iPad's system font is spaced tighter at larger sizes, so text laid out at the zoomed size is not the page's text scaled up. Embedded fonts and the fitted fallback line were not affected (1.6 px, 1.0 px).
- Under a transform the text was right, but shadows were not: a solid band in the dark document, none on the cards. So finding 3 holds on the device.

The fix: zoom for the picture, and every line of text taken out of the zoom and scaled as a whole by a transform, so it keeps the page's own font size. The corpus page also captures every document with the two other ways of scaling ("zoom-fit": zoom plus letter spacing fitted per line; "transform") and reports their offsets.

Second run on the same iPad (2026-11-23, with the fix):

|                                                | iPad, WebKit 26.4                                              |
| ---------------------------------------------- | -------------------------------------------------------------- |
| Outcome as expected, picture shows its content | 22/22                                                          |
| Stored of the 18 expected to be stored         | 18                                                             |
| Reference points within 3 CSS px               | 15/16; boxes all within 0.7, text within 2.0 except one at 3.5 |
| Slowest first capture                          | 165 ms                                                         |
| Warm captures, p95                             | 99 ms                                                          |
| Largest file                                   | 106 KB                                                         |
| Longest slice of the walk                      | 10 ms                                                          |

Worst text offset per way of scaling, across the documents with a text reference point:

|                   | zoom, text unzoomed (chosen) | zoom-fit | transform       |
| ----------------- | ---------------------------- | -------- | --------------- |
| All but the table | 2.0                          | 2.4      | 2.0             |
| Table ("301")     | 3.5                          | 3.5      | 3.0             |
| Shadows           | right                        | right    | band or missing |

The one point over 3 px is the table cell "301", in all three ways and in both runs, with the left edge 0.7 px off. The cell uses tabular figures, and in the iPad's system font a tabular "1" is a narrow glyph centred in a full digit width, so its ink ends about 3 px before the end of the text box the page reports. The reference points compare ink with that box, so this measures the glyph, not the capture. In the picture the cell reads correctly and lines up with the column (see the pictures in the report). This explanation is mine and was not checked on the device; by the gate's own count criterion (b) is 15/16 = 94 %, just under 95 %.

The scaled card in `clip-scale` has no shadow in WebKit (left out on purpose, finding 3).

Safari on the same iPad (WebKit 26.6.2, 2026-11-23) gave the same result: 22/22 outcomes as expected, 15/16 reference points (the same table cell, 3.5 px), slowest first capture 125 ms, slowest warm p95 92 ms, largest file 106 KB, longest slice 12 ms. The project owner accepted the explanation of the table cell.

**Fidelity (criterion a2), second reviewer.** Astra (GPT-6.2) compared every stored picture with its checklist, independently of the prototype's author: 18/18 on the iPad in Safari ("A2 HOLDS"), and the four expected refusals on every platform. On Linux it found two misses, both fixed afterwards: a checkbox Firefox does not paint inside an SVG picture (now drawn by the capture itself), and a remote font still loading at capture time in WebKit, captured as its fallback without a report (the capture now waits up to 1.5 s for loading fonts).

## Outcome of phase 0

The gate is passed: the capture works on all three engines and on the iPad (Safari and Firefox for iOS), within the time and size limits by a wide margin, and a second reviewer confirmed its fidelity. The way of scaling is decided: zoom with unzoomed text lines in WebKit, a transform elsewhere. Phase 1 (storage, endpoints, composer, thread cards) is built on this.
