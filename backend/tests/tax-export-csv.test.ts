import { describe, it, expect } from 'vitest';
import { toCsv } from '../src/services/tax-export/csv.js';

describe('toCsv', () => {
  it('joins columns and rows with CRLF', () => {
    const out = toCsv(['A', 'B'], [['1', '2'], ['3', '4']]);
    expect(out).toBe('A,B\r\n1,2\r\n3,4');
  });

  it('escapes commas, quotes and newlines (RFC 4180)', () => {
    const out = toCsv(['X'], [['a,b'], ['he said "hi"'], ['line1\nline2']]);
    expect(out).toBe('X\r\n"a,b"\r\n"he said ""hi"""\r\n"line1\nline2"');
  });

  it('does not prepend a BOM', () => {
    const out = toCsv(['X'], []);
    expect(out.charCodeAt(0)).not.toBe(0xfeff);
    expect(out).toBe('X');
  });
});

describe('toCsv formula-injection guard', () => {
  it('prefixes formula-triggering cells with an apostrophe', () => {
    expect(toCsv(['X'], [['=1+1']])).toBe("X\r\n'=1+1");
    expect(toCsv(['X'], [['+1+1']])).toBe("X\r\n'+1+1");
    expect(toCsv(['X'], [['@SUM(A1)']])).toBe("X\r\n'@SUM(A1)");
    expect(toCsv(['X'], [['-cmd']])).toBe("X\r\n'-cmd");
  });

  it('neutralises the classic command payload', () => {
    expect(toCsv(['X'], [["=cmd|'/C calc'!A1"]])).toBe("X\r\n'=cmd|'/C calc'!A1");
  });

  it('neutralises a leading tab', () => {
    expect(toCsv(['X'], [['\tfoo']])).toBe("X\r\n'\tfoo");
  });

  it('leaves genuine numbers (including negatives) untouched', () => {
    expect(toCsv(['X'], [['-5.5']])).toBe('X\r\n-5.5');
    expect(toCsv(['X'], [['1.5']])).toBe('X\r\n1.5');
    expect(toCsv(['X'], [['225']])).toBe('X\r\n225');
  });

  it('still wraps a sanitized cell that also needs quoting', () => {
    // starts with '=' (gets apostrophe) and contains a comma (gets wrapped)
    expect(toCsv(['X'], [['=a,b']])).toBe('X\r\n"\'=a,b"');
  });
});
