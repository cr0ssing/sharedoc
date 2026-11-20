/** Types for text-match.js (plain ES5 so it can be inlined into the bridge). */
export interface TextIndex {
  text: string;
  nodes: Node[];
  nodeStart: number[];
  mapNode: number[];
  mapOff: number[];
  /** Text node → position in `nodes`; the bridge adds it (lets `approxText` skip a full walk). */
  nodeIdx?: Map<Node, number>;
}
export interface TextMatch {
  count: number;
  start: number;
  end: number;
  unique: boolean;
}
export function isWs(c: number): boolean;
export function buildIndex(root: Node | null, skip?: (el: Element) => boolean): TextIndex;
export function elementRange(idx: TextIndex, el: Node): [number, number] | null;
export function matchText(
  text: string,
  exact: string,
  prefix: string,
  suffix: string,
  selectorRange: [number, number] | null,
): TextMatch;
export function normalize(s: string): string;
export function resolveText(
  idx: TextIndex,
  anchor: { exact: string; prefix?: string; suffix?: string },
  selectorEl: Node | null,
): [number, number] | null;
export function approxText(
  idx: TextIndex,
  anchor: { exact: string; prefix?: string; suffix?: string },
  selectorEl: Node | null,
): [number, number] | null;
export function elementText(el: Node, skip?: (el: Element) => boolean): string;
