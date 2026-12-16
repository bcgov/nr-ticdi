import * as JSZip from 'jszip';
import { formatNumber, parseRefInstruction, updateCrossReferences } from './cross-reference';

// numId 1: level 0 "(a)", level 1 "(i)". numId 2: a separate list using decimal "%1."
const NUMBERING = `<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="(%1)"/></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="(%2)"/></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="3"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>
</w:numbering>`;

const STYLES = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="ListLetter"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
</w:styles>`;

const item = (text: string, numId: string, ilvl = 0, bookmark?: string) =>
  `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>` +
  (bookmark ? `<w:bookmarkStart w:id="0" w:name="${bookmark}"/>` : '') +
  `<w:r><w:t>${text}</w:t></w:r>` +
  (bookmark ? `<w:bookmarkEnd w:id="0"/>` : '') +
  `</w:p>`;

// A cross-reference as Word writes it: begin / instrText / separate / cached result / end
const ref = (instr: string, cached: string) =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r>` +
  `<w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>` +
  `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
  `<w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>${cached}</w:t></w:r>` +
  `<w:r><w:fldChar w:fldCharType="end"/></w:r>`;

const para = (body: string) => `<w:p>${body}</w:p>`;

async function buildDocx(body: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  );
  zip.file('word/numbering.xml', NUMBERING);
  zip.file('word/styles.xml', STYLES);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function bodyText(docx: Buffer): Promise<string[]> {
  const xml = await (await JSZip.loadAsync(docx)).file('word/document.xml').async('string');
  // Join each paragraph's <w:t> text (field instructions live in <w:instrText>, so they're excluded)
  return xml
    .split('</w:p>')
    .map((p) => [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join(''))
    .filter((p) => p.length);
}

describe('formatNumber', () => {
  it('formats letters the way Word does after z', () => {
    expect(formatNumber(1, 'lowerLetter')).toBe('a');
    expect(formatNumber(17, 'lowerLetter')).toBe('q');
    expect(formatNumber(26, 'lowerLetter')).toBe('z');
    expect(formatNumber(27, 'lowerLetter')).toBe('aa');
    expect(formatNumber(28, 'upperLetter')).toBe('BB');
  });

  it('formats roman numerals and decimals', () => {
    expect(formatNumber(4, 'lowerRoman')).toBe('iv');
    expect(formatNumber(14, 'upperRoman')).toBe('XIV');
    expect(formatNumber(7, 'decimal')).toBe('7');
    expect(formatNumber(7, 'decimalZero')).toBe('07');
  });
});

describe('parseRefInstruction', () => {
  it('reads paragraph-number REF fields', () => {
    expect(parseRefInstruction('REF _Ref235092199 \\r \\h')).toEqual({
      bookmark: '_Ref235092199',
      mode: 'r',
      position: false,
    });
    expect(parseRefInstruction(' REF _Ref1 \\w \\h  \\* MERGEFORMAT ')?.mode).toBe('w');
    expect(parseRefInstruction('REF _Ref1 \\n \\p')).toEqual({ bookmark: '_Ref1', mode: 'n', position: true });
  });

  it('ignores fields that are not paragraph-number references', () => {
    expect(parseRefInstruction('REF _Ref1 \\h')).toBeUndefined(); // inserts bookmark text, not a number
    expect(parseRefInstruction('PAGEREF _Ref1 \\h')).toBeUndefined();
    expect(parseRefInstruction('MERGEFIELD COMMENCEMENT_DATE')).toBeUndefined();
    expect(parseRefInstruction('DOCVARIABLE  CR_1.1  \\* MERGEFORMAT')).toBeUndefined();
  });

  it('accepts a bare bookmark name, as Word does', () => {
    expect(parseRefInstruction('_Ref1 \\r')).toEqual({ bookmark: '_Ref1', mode: 'r', position: false });
    expect(parseRefInstruction('Ref1 \\r')).toBeUndefined();
  });

  it('handles long malformed instructions quickly', () => {
    const start = Date.now();
    expect(parseRefInstruction('a ' + ' \\'.repeat(50000) + '!')).toBeUndefined();
    expect(parseRefInstruction('REF _Ref1' + ' \\'.repeat(50000) + ' \\r')?.mode).toBe('r');
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('updateCrossReferences', () => {
  it('updates a stale letter after optional provisions shift the list', async () => {
    // Template was saved with the target at (z); in this document it is the 17th item, (q)
    const items = Array.from({ length: 16 }, (_, i) => item(`provision ${i + 1}`, '1')).join('');
    const docx = await buildDocx(
      items +
        item('indemnify us', '1', 0, '_Ref1') +
        para(`<w:r><w:t>without limiting subsection 4.1</w:t></w:r>${ref('REF _Ref1 \\r \\h', '(z)')}`)
    );

    const result = await updateCrossReferences(docx);

    expect(result.updated).toBe(1);
    expect(result.warnings).toEqual([]);
    expect((await bodyText(result.buffer)).pop()).toBe('without limiting subsection 4.1(q)');
  });

  it('keeps the field so Word can still update it later', async () => {
    const docx = await buildDocx(item('target', '1', 0, '_Ref1') + para(ref('REF _Ref1 \\r \\h', '(z)')));
    const xml = await (await JSZip.loadAsync((await updateCrossReferences(docx)).buffer))
      .file('word/document.xml')
      .async('string');
    expect(xml).toContain('REF _Ref1 \\r \\h');
    expect(xml).toContain('w:fldCharType="begin"');
    expect(xml).toContain('<w:highlight w:val="yellow"/>'); // result run formatting is preserved
  });

  it('restarts sub-levels under each parent and uses full context for \\w', async () => {
    const docx = await buildDocx(
      item('a', '1') +
        item('a-i', '1', 1) +
        item('b', '1') +
        item('b-i', '1', 1) +
        item('b-ii', '1', 1, '_Ref2') +
        para(ref('REF _Ref2 \\w', 'x')) +
        para(ref('REF _Ref2 \\n', 'x'))
    );
    const text = await bodyText((await updateCrossReferences(docx)).buffer);
    expect(text.slice(-2)).toEqual(['(b)(ii)', '(ii)']);
  });

  it('uses relative context: own number inside the same parent, full number elsewhere', async () => {
    const docx = await buildDocx(
      item('a', '1') +
        item('a-i', '1', 1, '_Ref3') +
        item(`a-ii refers to `, '1', 1).replace('</w:p>', `${ref('REF _Ref3 \\r', 'x')}</w:p>`) +
        para(ref('REF _Ref3 \\r', 'x'))
    );
    const text = await bodyText((await updateCrossReferences(docx)).buffer);
    expect(text.slice(-2)).toEqual(['a-ii refers to (i)', '(a)(i)']);
  });

  it('numbers paragraphs through their style and keeps separate lists independent', async () => {
    const styled = (text: string, bookmark?: string) =>
      `<w:p><w:pPr><w:pStyle w:val="ListLetter"/></w:pPr>` +
      (bookmark ? `<w:bookmarkStart w:id="1" w:name="${bookmark}"/>` : '') +
      `<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const docx = await buildDocx(
      styled('one') + item('1.', '2') + item('2.', '2') + styled('two', '_Ref4') + para(ref('REF _Ref4 \\r', 'x'))
    );
    expect((await bodyText((await updateCrossReferences(docx)).buffer)).pop()).toBe('(b)');
  });

  it('restarts a list that uses startOverride', async () => {
    const docx = await buildDocx(
      item('a', '1') +
        item('b', '1') +
        item('restarted', '3') +
        item('second', '3', 0, '_Ref5') +
        para(ref('REF _Ref5 \\r', 'x'))
    );
    expect((await bodyText((await updateCrossReferences(docx)).buffer)).pop()).toBe('(b)');
  });

  it('leaves the field alone and warns when the referenced provision is missing', async () => {
    const docx = await buildDocx(item('a', '1') + para(ref('REF _RefMissing \\r \\h', '(q)')));
    const result = await updateCrossReferences(docx);
    expect(result.updated).toBe(0);
    expect(result.warnings).toEqual(['Cross-reference bookmark _RefMissing was not found in the generated document']);
    expect((await bodyText(result.buffer)).pop()).toBe('(q)');
  });

  it('updates simple fields', async () => {
    const docx = await buildDocx(
      item('a', '1') +
        item('b', '1', 0, '_Ref6') +
        para(`<w:fldSimple w:instr=" REF _Ref6 \\r \\h "><w:r><w:t>(z)</w:t></w:r></w:fldSimple>`)
    );
    expect((await bodyText((await updateCrossReferences(docx)).buffer)).pop()).toBe('(b)');
  });
});
