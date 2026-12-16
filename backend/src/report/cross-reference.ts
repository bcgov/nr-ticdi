import * as JSZip from 'jszip';

/**
 * Updates Word cross-reference fields (REF fields pointing at numbered paragraphs) in a generated docx.
 *
 * Templates use Word cross-references such as "subsection 4.1(q)", where "(q)" is a REF field pointing at a
 * bookmarked list paragraph. Word stores the field's last displayed value and only recalculates it when the
 * user runs "Update Field". Because TICDI adds and removes optional provisions from numbered lists, the stored
 * value is usually wrong in the generated document.
 *
 * This module replays Word's list numbering over the final document to work out each bookmarked paragraph's
 * number, then writes that number into the REF field's displayed result. The field itself is left in place, so
 * Word's "Update Field" still works if the document is edited afterwards.
 */

const W_LEVELS = 9;

interface LevelDef {
  start: number;
  numFmt: string;
  lvlText: string;
  restart?: number; // w:lvlRestart, 1-based level that triggers a restart (0 = never restart)
  pStyle?: string;
}

interface NumDef {
  abstractId: string;
  startOverrides: Map<number, number>;
  levelOverrides: Map<number, LevelDef>;
}

interface StyleDef {
  numId?: string;
  ilvl?: number;
  basedOn?: string;
}

interface Numbering {
  abstracts: Map<string, LevelDef[]>;
  abstractStyleLinks: Map<string, string>; // abstractId -> numStyleLink style id
  nums: Map<string, NumDef>;
}

interface ParagraphNumber {
  abstractId: string;
  ilvl: number;
  counters: number[];
  levels: LevelDef[];
}

interface ParagraphInfo {
  start: number;
  end: number;
  number?: ParagraphNumber;
}

export interface CrossReferenceResult {
  buffer: Buffer;
  updated: number;
  warnings: string[];
}

const attr = (tag: string, name: string): string | undefined => {
  const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : undefined;
};

const decodeXml = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parseLevel(lvlXml: string): LevelDef {
  const start = lvlXml.match(/<w:start\b[^>]*>/);
  const numFmt = lvlXml.match(/<w:numFmt\b[^>]*>/);
  const lvlText = lvlXml.match(/<w:lvlText\b[^>]*>/);
  const restart = lvlXml.match(/<w:lvlRestart\b[^>]*>/);
  const pStyle = lvlXml.match(/<w:pStyle\b[^>]*>/);
  return {
    start: start ? parseInt(attr(start[0], 'w:val') ?? '1', 10) : 1,
    numFmt: numFmt ? (attr(numFmt[0], 'w:val') ?? 'decimal') : 'decimal',
    lvlText: lvlText ? decodeXml(attr(lvlText[0], 'w:val') ?? '') : '',
    restart: restart ? parseInt(attr(restart[0], 'w:val') ?? '', 10) : undefined,
    pStyle: pStyle ? attr(pStyle[0], 'w:val') : undefined,
  };
}

function parseLevels(xml: string): Map<number, LevelDef> {
  const levels = new Map<number, LevelDef>();
  for (const m of xml.matchAll(/<w:lvl\b[^>]*>[\s\S]*?<\/w:lvl>/g)) {
    const ilvl = parseInt(attr(m[0].slice(0, m[0].indexOf('>') + 1), 'w:ilvl') ?? '0', 10);
    levels.set(ilvl, parseLevel(m[0]));
  }
  return levels;
}

export function parseNumbering(xml: string): Numbering {
  const abstracts = new Map<string, LevelDef[]>();
  const abstractStyleLinks = new Map<string, string>();
  const nums = new Map<string, NumDef>();
  if (!xml) return { abstracts, abstractStyleLinks, nums };

  for (const m of xml.matchAll(/<w:abstractNum\b[^>]*>[\s\S]*?<\/w:abstractNum>/g)) {
    const id = attr(m[0].slice(0, m[0].indexOf('>') + 1), 'w:abstractNumId');
    if (id === undefined) continue;
    const parsed = parseLevels(m[0]);
    const levels: LevelDef[] = [];
    for (let i = 0; i < W_LEVELS; i++) {
      levels.push(parsed.get(i) ?? { start: 1, numFmt: 'decimal', lvlText: `%${i + 1}.` });
    }
    abstracts.set(id, levels);
    const link = m[0].match(/<w:numStyleLink\b[^>]*>/);
    if (link) abstractStyleLinks.set(id, attr(link[0], 'w:val') ?? '');
  }

  for (const m of xml.matchAll(/<w:num\b[^>]*>[\s\S]*?<\/w:num>/g)) {
    const numId = attr(m[0].slice(0, m[0].indexOf('>') + 1), 'w:numId');
    const abs = m[0].match(/<w:abstractNumId\b[^>]*>/);
    if (numId === undefined || !abs) continue;
    const startOverrides = new Map<number, number>();
    const levelOverrides = new Map<number, LevelDef>();
    for (const o of m[0].matchAll(/<w:lvlOverride\b[^>]*>[\s\S]*?<\/w:lvlOverride>/g)) {
      const ilvl = parseInt(attr(o[0].slice(0, o[0].indexOf('>') + 1), 'w:ilvl') ?? '0', 10);
      const so = o[0].match(/<w:startOverride\b[^>]*>/);
      if (so) startOverrides.set(ilvl, parseInt(attr(so[0], 'w:val') ?? '1', 10));
      const lvl = o[0].match(/<w:lvl\b[^>]*>[\s\S]*?<\/w:lvl>/);
      if (lvl) levelOverrides.set(ilvl, parseLevel(lvl[0]));
    }
    nums.set(numId, { abstractId: attr(abs[0], 'w:val') ?? '', startOverrides, levelOverrides });
  }
  return { abstracts, abstractStyleLinks, nums };
}

function readNumPr(xml: string): { numId?: string; ilvl?: number } {
  const numPr = xml.match(/<w:numPr>([\s\S]*?)<\/w:numPr>/);
  if (!numPr) return {};
  const numId = numPr[1].match(/<w:numId\b[^>]*>/);
  const ilvl = numPr[1].match(/<w:ilvl\b[^>]*>/);
  return {
    numId: numId ? attr(numId[0], 'w:val') : undefined,
    ilvl: ilvl ? parseInt(attr(ilvl[0], 'w:val') ?? '0', 10) : undefined,
  };
}

export function parseStyles(xml: string): Map<string, StyleDef> {
  const styles = new Map<string, StyleDef>();
  if (!xml) return styles;
  for (const m of xml.matchAll(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g)) {
    const id = attr(m[0].slice(0, m[0].indexOf('>') + 1), 'w:styleId');
    if (!id) continue;
    const pPr = m[0].match(/<w:pPr>[\s\S]*?<\/w:pPr>/);
    const basedOn = m[0].match(/<w:basedOn\b[^>]*>/);
    styles.set(id, { ...(pPr ? readNumPr(pPr[0]) : {}), basedOn: basedOn ? attr(basedOn[0], 'w:val') : undefined });
  }
  return styles;
}

/** Resolves a style's numbering by walking up the basedOn chain. */
function styleNumbering(styles: Map<string, StyleDef>, styleId: string | undefined): { numId?: string; ilvl?: number } {
  const seen = new Set<string>();
  let numId: string | undefined;
  let ilvl: number | undefined;
  let current = styleId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const style = styles.get(current);
    if (!style) break;
    if (numId === undefined && style.numId !== undefined) numId = style.numId;
    if (ilvl === undefined && style.ilvl !== undefined) ilvl = style.ilvl;
    current = style.basedOn;
  }
  return { numId, ilvl };
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

function toRoman(n: number): string {
  if (n <= 0 || n >= 4000) return String(n);
  const table: [number, string][] = [
    [1000, 'm'],
    [900, 'cm'],
    [500, 'd'],
    [400, 'cd'],
    [100, 'c'],
    [90, 'xc'],
    [50, 'l'],
    [40, 'xl'],
    [10, 'x'],
    [9, 'ix'],
    [5, 'v'],
    [4, 'iv'],
    [1, 'i'],
  ];
  let out = '';
  for (const [value, numeral] of table) {
    while (n >= value) {
      out += numeral;
      n -= value;
    }
  }
  return out;
}

/** Formats a counter value the way Word does for the given w:numFmt. */
export function formatNumber(n: number, numFmt: string): string {
  switch (numFmt) {
    case 'lowerLetter':
    case 'upperLetter': {
      // Word repeats the letter after z: 27 -> aa, 28 -> bb
      if (n <= 0) return String(n);
      const letter = LETTERS[(n - 1) % 26].repeat(Math.ceil(n / 26));
      return numFmt === 'upperLetter' ? letter.toUpperCase() : letter;
    }
    case 'lowerRoman':
      return toRoman(n);
    case 'upperRoman':
      return toRoman(n).toUpperCase();
    case 'decimalZero':
      return n < 10 ? `0${n}` : String(n);
    case 'none':
      return '';
    default:
      return String(n);
  }
}

function formatLevelText(level: number, levels: LevelDef[], counters: number[]): string {
  const def = levels[level];
  if (def.numFmt === 'bullet') return def.lvlText;
  return def.lvlText.replace(/%([1-9])/g, (_, k) => {
    const i = parseInt(k, 10) - 1;
    return formatNumber(counters[i] ?? levels[i].start, levels[i].numFmt);
  });
}

/** Finds the start/end offsets of every <w:p> element, in document order (handles nested text box paragraphs). */
function findParagraphs(xml: string): ParagraphInfo[] {
  const paragraphs: ParagraphInfo[] = [];
  const stack: ParagraphInfo[] = [];
  for (const m of xml.matchAll(/<w:p(?=[\s>/])[^>]*?(\/)?>|<\/w:p>/g)) {
    if (m[0] === '</w:p>') {
      const p = stack.pop();
      if (p) p.end = m.index + m[0].length;
    } else if (m[1]) {
      paragraphs.push({ start: m.index, end: m.index + m[0].length });
    } else {
      const p: ParagraphInfo = { start: m.index, end: -1 };
      paragraphs.push(p);
      stack.push(p);
    }
  }
  return paragraphs.filter((p) => p.end > p.start);
}

/** Replays Word list numbering over the document body and records each numbered paragraph's counters. */
function numberParagraphs(
  xml: string,
  paragraphs: ParagraphInfo[],
  numbering: Numbering,
  styles: Map<string, StyleDef>
): void {
  const counters = new Map<string, (number | undefined)[]>();
  const startedNums = new Set<string>();

  const resolveAbstract = (numDef: NumDef): string => {
    // An abstractNum with numStyleLink takes its definition from the num referenced by that numbering style
    const link = numbering.abstractStyleLinks.get(numDef.abstractId);
    if (link) {
      const linked = styleNumbering(styles, link).numId;
      const linkedNum = linked ? numbering.nums.get(linked) : undefined;
      if (linkedNum && !numbering.abstractStyleLinks.has(linkedNum.abstractId)) return linkedNum.abstractId;
    }
    return numDef.abstractId;
  };

  for (const p of paragraphs) {
    const openEnd = xml.indexOf('>', p.start) + 1;
    const pPrMatch = xml.slice(openEnd, p.end).match(/^\s*<w:pPr>[\s\S]*?<\/w:pPr>/);
    if (!pPrMatch) {
      // No paragraph properties: only numbered if the default paragraph style is, which TICDI templates don't use
      continue;
    }
    const pPr = pPrMatch[0];
    const pStyle = pPr.match(/<w:pStyle\b[^>]*>/);
    const styleId = pStyle ? attr(pStyle[0], 'w:val') : undefined;
    const direct = readNumPr(pPr);
    const fromStyle = styleNumbering(styles, styleId);
    const numId = direct.numId ?? fromStyle.numId;
    if (!numId || numId === '0') continue;
    const numDef = numbering.nums.get(numId);
    if (!numDef) continue;
    const abstractId = resolveAbstract(numDef);
    const abstractLevels = numbering.abstracts.get(abstractId);
    if (!abstractLevels) continue;
    const levels = abstractLevels.map((l, i) => numDef.levelOverrides.get(i) ?? l);

    let ilvl = direct.ilvl ?? fromStyle.ilvl;
    if (ilvl === undefined) {
      const linkedLevel = styleId ? levels.findIndex((l) => l.pStyle === styleId) : -1;
      ilvl = linkedLevel >= 0 ? linkedLevel : 0;
    }
    ilvl = Math.min(Math.max(ilvl, 0), W_LEVELS - 1);

    let state = counters.get(abstractId);
    if (!state) {
      state = new Array(W_LEVELS).fill(undefined);
      counters.set(abstractId, state);
    }
    // A w:num with startOverride restarts the list the first time it is used
    if (!startedNums.has(numId)) {
      startedNums.add(numId);
      numDef.startOverrides.forEach((value, level) => {
        state[level] = value - 1;
        for (let j = level + 1; j < W_LEVELS; j++) state[j] = undefined;
      });
    }

    state[ilvl] = state[ilvl] === undefined ? levels[ilvl].start : state[ilvl] + 1;
    for (let j = ilvl + 1; j < W_LEVELS; j++) {
      const restart = levels[j].restart;
      // lvlRestart="0" means never restart; otherwise restart when a level at or above (restart - 1) is used
      if (restart === 0) continue;
      if (restart === undefined || ilvl <= restart - 1) state[j] = undefined;
    }

    p.number = {
      abstractId,
      ilvl,
      counters: state.map((c, i) => c ?? levels[i].start),
      levels,
    };
  }
}

/** Formats a paragraph number for a REF field according to its switches (\r, \n, \w). */
function referenceText(target: ParagraphNumber, mode: 'r' | 'n' | 'w', context?: ParagraphNumber): string {
  const own = formatLevelText(target.ilvl, target.levels, target.counters);
  if (mode === 'n' || target.ilvl === 0) return own;

  // Full context: if the level text already includes its parent levels (e.g. "%1.%2") it is complete on its own
  const ownDef = target.levels[target.ilvl].lvlText;
  const full = /%1/.test(ownDef)
    ? own
    : Array.from({ length: target.ilvl + 1 }, (_, i) => formatLevelText(i, target.levels, target.counters))
        .filter((s, i) => !(i < target.ilvl && target.levels[i].numFmt === 'bullet'))
        .join('');
  if (mode === 'w') return full;

  // Relative context: omit the parent levels the reference already sits under
  if (context && context.abstractId === target.abstractId && context.ilvl >= target.ilvl) {
    const sameParents = target.counters.slice(0, target.ilvl).every((c, i) => context.counters[i] === c);
    if (sameParents) return own;
  }
  return full;
}

interface RefInstruction {
  bookmark: string;
  mode: 'r' | 'n' | 'w';
  position: boolean; // \p
}

export function parseRefInstruction(instr: string): RefInstruction | undefined {
  // Split into tokens rather than using one regex, so malformed instructions can't cause catastrophic backtracking
  const tokens = instr.trim().split(/\s+/);
  if (tokens[0]?.toUpperCase() === 'REF') {
    tokens.shift();
  } else if (!tokens[0]?.startsWith('_')) {
    // Word also accepts a bare bookmark name (e.g. "_Ref123 \r"); anything else is a different field type
    return undefined;
  }
  const bookmark = tokens.shift();
  if (!bookmark || !/^_?[A-Za-z]\w*$/.test(bookmark)) return undefined;
  const switches = tokens.filter((t) => t.startsWith('\\')).map((t) => t.slice(1).toLowerCase());
  const mode = switches.includes('w') ? 'w' : switches.includes('r') ? 'r' : switches.includes('n') ? 'n' : undefined;
  if (!mode) return undefined; // without a numbering switch, REF inserts the bookmark's text, which we leave alone
  return { bookmark, mode, position: switches.includes('p') };
}

interface FieldEdit {
  from: number;
  to: number;
  text: string;
}

/** Replaces the displayed text inside a field result region with the new value. */
function resultEdit(xml: string, from: number, to: number, value: string, insertAt: number): FieldEdit {
  const region = xml.slice(from, to);
  const texts = [...region.matchAll(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>|<w:t(?:\s[^>]*)?\/>/g)];
  const t = `<w:t xml:space="preserve">${escapeXml(value)}</w:t>`;
  if (texts.length === 0) {
    return { from: insertAt, to: insertAt, text: `<w:r>${t}</w:r>` };
  }
  let out = '';
  let last = 0;
  texts.forEach((m, i) => {
    out += region.slice(last, m.index) + (i === 0 ? t : '<w:t xml:space="preserve"></w:t>');
    last = m.index + m[0].length;
  });
  out += region.slice(last);
  return { from, to, text: out };
}

function fieldValue(
  instr: string,
  fieldPos: number,
  bookmarks: Map<string, ParagraphInfo>,
  context: ParagraphNumber | undefined,
  inBody: boolean,
  warnings: string[]
): string | undefined {
  const ref = parseRefInstruction(instr);
  if (!ref) return undefined;
  const target = bookmarks.get(ref.bookmark);
  if (!target) {
    warnings.push(`Cross-reference bookmark ${ref.bookmark} was not found in the generated document`);
    return undefined;
  }
  if (!target.number) {
    warnings.push(`Cross-reference bookmark ${ref.bookmark} is not on a numbered paragraph`);
    return undefined;
  }
  let value = referenceText(target.number, ref.mode, inBody ? context : undefined);
  if (ref.position && inBody) value += fieldPos < target.start ? ' below' : ' above';
  return value;
}

function updateFieldsInPart(
  xml: string,
  bookmarks: Map<string, ParagraphInfo>,
  paragraphs: ParagraphInfo[] | undefined,
  warnings: string[]
): { xml: string; updated: number } {
  const edits: FieldEdit[] = [];
  const contextAt = (pos: number): ParagraphNumber | undefined => {
    if (!paragraphs) return undefined;
    let found: ParagraphInfo | undefined;
    for (const p of paragraphs) {
      if (p.start > pos) break;
      if (p.end > pos) found = p; // keep the innermost paragraph containing pos
    }
    return found?.number;
  };

  // Complex fields: <w:fldChar begin/> <w:instrText>...</w:instrText> <w:fldChar separate/> result <w:fldChar end/>
  interface OpenField {
    begin: number;
    instr: string;
    separateEnd?: number;
    nested: boolean;
  }
  const stack: OpenField[] = [];
  const tokens =
    /<w:fldChar\b[^>]*?w:fldCharType="(begin|separate|end)"[^>]*>|<w:instrText\b[^>]*>([^<]*)<\/w:instrText>/g;
  for (const m of xml.matchAll(tokens)) {
    const type = m[1];
    if (type === 'begin') {
      if (stack.length) stack[stack.length - 1].nested = true;
      stack.push({ begin: m.index, instr: '', nested: false });
    } else if (type === 'separate') {
      const f = stack[stack.length - 1];
      if (f) f.separateEnd = xml.indexOf('</w:r>', m.index) + '</w:r>'.length;
    } else if (type === 'end') {
      const f = stack.pop();
      if (!f || f.separateEnd === undefined || f.nested) continue;
      const endRunStart = Math.max(xml.lastIndexOf('<w:r>', m.index), xml.lastIndexOf('<w:r ', m.index));
      if (endRunStart < f.separateEnd) continue;
      const value = fieldValue(decodeXml(f.instr), f.begin, bookmarks, contextAt(f.begin), !!paragraphs, warnings);
      if (value !== undefined) edits.push(resultEdit(xml, f.separateEnd, endRunStart, value, endRunStart));
    } else if (m[2] !== undefined && stack.length) {
      stack[stack.length - 1].instr += m[2];
    }
  }

  // Simple fields: <w:fldSimple w:instr="REF ..."> result </w:fldSimple>
  for (const m of xml.matchAll(/<w:fldSimple\b([^>]*?)(\/)?>/g)) {
    const instr = attr(m[1], 'w:instr');
    if (!instr || m[2]) continue;
    const close = xml.indexOf('</w:fldSimple>', m.index);
    if (close < 0) continue;
    const contentStart = m.index + m[0].length;
    const value = fieldValue(decodeXml(instr), m.index, bookmarks, contextAt(m.index), !!paragraphs, warnings);
    if (value !== undefined) edits.push(resultEdit(xml, contentStart, close, value, close));
  }

  edits.sort((a, b) => b.from - a.from);
  let out = xml;
  for (const e of edits) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return { xml: out, updated: edits.length };
}

/** Maps each bookmark name to the paragraph it starts in (or the next paragraph if it sits between paragraphs). */
function findBookmarks(xml: string, paragraphs: ParagraphInfo[], warnings: string[]): Map<string, ParagraphInfo> {
  const bookmarks = new Map<string, ParagraphInfo>();
  for (const m of xml.matchAll(/<w:bookmarkStart\b[^>]*>/g)) {
    const name = attr(m[0], 'w:name');
    if (!name) continue;
    if (bookmarks.has(name)) {
      warnings.push(`Bookmark ${name} appears more than once; using the first occurrence`);
      continue;
    }
    let found: ParagraphInfo | undefined;
    for (const p of paragraphs) {
      if (p.start > m.index) {
        found = found ?? p;
        break;
      }
      if (p.end > m.index) found = p;
    }
    if (found) bookmarks.set(name, found);
  }
  return bookmarks;
}

export async function updateCrossReferences(docx: Buffer | ArrayBuffer | Uint8Array): Promise<CrossReferenceResult> {
  const zip = await JSZip.loadAsync(docx);
  const warnings: string[] = [];
  const docFile = zip.file('word/document.xml');
  if (!docFile) return { buffer: Buffer.from(docx as ArrayBuffer), updated: 0, warnings };

  const documentXml = await docFile.async('string');

  const numbering = parseNumbering((await zip.file('word/numbering.xml')?.async('string')) ?? '');
  const styles = parseStyles((await zip.file('word/styles.xml')?.async('string')) ?? '');
  const paragraphs = findParagraphs(documentXml);
  numberParagraphs(documentXml, paragraphs, numbering, styles);
  const bookmarks = findBookmarks(documentXml, paragraphs, warnings);

  let updated = 0;
  const body = updateFieldsInPart(documentXml, bookmarks, paragraphs, warnings);
  if (body.updated) zip.file('word/document.xml', body.xml);
  updated += body.updated;

  const otherParts = Object.keys(zip.files).filter((f) =>
    /^word\/(header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(f)
  );
  for (const name of otherParts) {
    const xml = await zip.file(name).async('string');
    if (!/REF\s/.test(xml)) continue;
    const part = updateFieldsInPart(xml, bookmarks, undefined, warnings);
    if (part.updated) zip.file(name, part.xml);
    updated += part.updated;
  }

  if (!updated) return { buffer: Buffer.from(docx as ArrayBuffer), updated, warnings };
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer, updated, warnings };
}
