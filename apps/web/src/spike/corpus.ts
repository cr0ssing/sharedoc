/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): the fixed corpus of the capture gate.
 *
 * Every fixture marks the element `#mark` (a region anchor over its whole box) and says in advance
 * what the capture has to do with it: store a picture or refuse, what must stay recognisable under
 * the mark, and which substitutions are acceptable.
 */
const files = import.meta.glob("./fixtures/*.html", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export interface Fixture {
  name: string;
  /** The class of document the result counts for. */
  klass: string;
  expect: "store" | "refuse";
  /** What must stay recognisable under the mark. */
  must: string;
  /** Substitutions that are acceptable. */
  accept: string;
  html: string;
}

function fixture(
  name: string,
  klass: string,
  expect: Fixture["expect"],
  must: string,
  accept: string,
): Fixture {
  const html = files[`./fixtures/${name}.html`];
  if (!html) throw new Error(`fixture ${name} is missing`);
  return { name, klass, expect, must, accept, html };
}

export const CORPUS: Fixture[] = [
  fixture(
    "text",
    "plain text",
    "store",
    "The marked paragraph: bold date, link, the violet sentence, italic word, inline code with its grey background; same line breaks as the page.",
    "Slightly different glyph rendering.",
  ),
  fixture(
    "table",
    "tables",
    "store",
    "The marked cell '301' in violet, right-aligned, in the West row; grid lines and the header background around it.",
    "Border lines up to 1 px thinner or thicker.",
  ),
  fixture(
    "scroll",
    "nested scrollers",
    "store",
    "The dark log pane scrolled to the 10:21 line (highlighted, orange bar); lines above and below it cut at the pane's edge.",
    "No scrollbars.",
  ),
  fixture(
    "clip-scale",
    "clipped and scaled elements",
    "store",
    "The scaled card: gradient band clipped by the rounded corners, title, the violet line, the mirrored word.",
    "A placeholder for the rotated note outside the mark.",
  ),
  fixture(
    "rotated",
    "rotated elements",
    "refuse",
    "Nothing: rotated text cannot be placed line by line, the capture must refuse.",
    "—",
  ),
  fixture(
    "pseudo",
    "pseudo-elements",
    "store",
    "The quote card: the large opening quote mark at its left, the red dot at its top right corner, the violet words.",
    "Quote mark and dot up to 3 px off.",
  ),
  fixture(
    "sticky",
    "sticky headers",
    "store",
    "The marked paragraph (Section 9) with the dark sticky header above it, covering what scrolled under it.",
    "—",
  ),
  fixture(
    "canvas",
    "canvas",
    "store",
    "The bar chart: ten bars, the eighth in magenta, the orange line, the label 'Peak: 230 rpm'.",
    "—",
  ),
  fixture(
    "data-assets",
    "embedded data: assets",
    "store",
    "The three images: the logo (rounded), the blue banner with sun and mountains, the same banner as a background.",
    "—",
  ),
  fixture(
    "data-font",
    "embedded data: fonts",
    "store",
    "The violet line in the embedded (proportional) font, not in monospace.",
    "—",
  ),
  fixture(
    "remote-font",
    "remote web fonts",
    "store",
    "The violet line, readable, at the same place and line breaks.",
    "A fallback face (serif) instead of the script font, with adjusted letter spacing; the bridge must report the fallback.",
  ),
  fixture(
    "remote-img-cors",
    "remote images with CORS",
    "store",
    "The rocket image next to the violet sentence.",
    "—",
  ),
  fixture(
    "remote-img-nocors",
    "remote images without CORS (under the mark)",
    "refuse",
    "Nothing: the image under the mark cannot be reproduced, the capture must refuse.",
    "—",
  ),
  fixture(
    "remote-img-outside",
    "remote images without CORS (outside the mark)",
    "store",
    "The marked paragraph with the violet sentence.",
    "A neutral placeholder of the same size for the logo above the mark.",
  ),
  fixture(
    "dark",
    "dark scheme",
    "store",
    "The dark card on the dark page: amber '3 alerts', the violet sentence, the light blue link.",
    "—",
  ),
  fixture(
    "rtl",
    "right-to-left and mixed text",
    "store",
    "The Arabic paragraph, right-aligned, with 'English' and '2024' inside the line in the same order as on the page.",
    "Slightly different shaping.",
  ),
  fixture(
    "shadow-scripted",
    "closed shadow root made with attachShadow",
    "store",
    "The green box with 'Total due: 1,284.50 €' (it exists only inside a closed shadow root).",
    "—",
  ),
  fixture(
    "shadow-declarative",
    "declarative closed shadow root",
    "refuse",
    "Nothing: the bridge cannot find this root, the capture must refuse.",
    "—",
  ),
  fixture(
    "shadow-clone",
    "clone of a clonable closed shadow host",
    "refuse",
    "Nothing: the bridge cannot find the copied root, the capture must refuse.",
    "—",
  ),
  fixture(
    "inline-svg",
    "inline SVG",
    "store",
    "The pie chart with three segments (indigo, magenta, amber) on the gradient, and the three labels.",
    "—",
  ),
  fixture(
    "form",
    "forms",
    "store",
    "The form: labels, empty boxes for the fields, 'Team' in the select, a checked checkbox, the button. The typed values (SECRET-TYPED-NAME, the password, SECRET NOTES) must NOT appear.",
    "Controls drawn as plain boxes; no select arrow.",
  ),
  fixture("large", "large documents", "store", "The marked cell SKU-1009 and its neighbours.", "—"),
];
