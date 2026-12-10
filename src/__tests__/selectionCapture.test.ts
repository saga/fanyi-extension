import { describe, expect, it } from 'vitest';
import {
  isDuplicateSelection,
  isKeyboardSelectionKey,
  isSelectionInsideHighlight,
  isSelectionRangeUsable,
  normalizeSelectionText,
  selectionSignature,
  shouldCommitOnKeyUp,
  validateSelection,
  type SelectionLike,
} from '../entrypoints/content/selectionCapture';

function makeSelection(
  range: Range | null,
  text: string,
  collapsed = false,
): SelectionLike {
  return {
    isCollapsed: collapsed,
    rangeCount: range ? 1 : 0,
    getRangeAt: () => range as Range,
    toString: () => text,
  };
}

function selectText(paragraph: Element, start: number, end: number): Range {
  const range = document.createRange();
  range.setStart(paragraph.firstChild!, start);
  range.setEnd(paragraph.firstChild!, end);
  return range;
}

describe('web selection capture', () => {
  const exceptSelectors = ['button', 'input', '[contenteditable="true"]', '.fanyi-config-panel'];

  it('accepts a non-empty selection inside the page root', () => {
    document.body.innerHTML = '<p>hello world</p>';
    const paragraph = document.querySelector('p')!;
    const range = selectText(paragraph, 0, 5);
    const result = validateSelection(makeSelection(range, 'hello'), document, exceptSelectors);
    expect(result).not.toBeNull();
    expect(result?.text).toBe('hello');
  });

  it('rejects collapsed, empty and whitespace-only selections', () => {
    document.body.innerHTML = '<p>hello world</p>';
    const paragraph = document.querySelector('p')!;
    const range = selectText(paragraph, 0, 5);
    expect(validateSelection(null, document, exceptSelectors)).toBeNull();
    expect(validateSelection(makeSelection(range, '', true), document, exceptSelectors)).toBeNull();
    expect(validateSelection(makeSelection(range, '   '), document, exceptSelectors)).toBeNull();
    expect(validateSelection(makeSelection(range, '  '), document, exceptSelectors, { minLength: 3 })).toBeNull();
  });

  it('rejects selections starting in form controls or editable regions', () => {
    document.body.innerHTML = '<button>press me</button><div contenteditable="true">edit me</div>';
    const button = document.querySelector('button')!;
    const editable = document.querySelector('[contenteditable="true"]')!;
    expect(validateSelection(
      makeSelection(selectText(button, 0, 4), 'press'), document, exceptSelectors,
    )).toBeNull();
    expect(validateSelection(
      makeSelection(selectText(editable, 0, 4), 'edit'), document, exceptSelectors,
    )).toBeNull();
  });

  it('rejects selections outside the given root', () => {
    document.body.innerHTML = '<p>inside</p>';
    const other = document.createElement('div');
    other.innerHTML = '<span>outside</span>';
    const range = document.createRange();
    range.setStart(other.firstChild!.firstChild!, 0);
    range.setEnd(other.firstChild!.firstChild!, 4);
    expect(validateSelection(makeSelection(range, 'outside'), document, exceptSelectors)).toBeNull();
  });

  it('detects a selection fully inside an existing highlight wrapper', () => {
    document.body.innerHTML = '<p>aa <span class="hl">bb bb</span> cc</p>';
    const span = document.querySelector('.hl')!;
    const text = span.firstChild!;
    const inside = document.createRange();
    inside.setStart(text, 0);
    inside.setEnd(text, 5);
    expect(isSelectionInsideHighlight(inside, '.hl', document)).toBe(true);

    const outside = document.createRange();
    outside.setStart(span.parentNode!.firstChild!, 0);
    outside.setEnd(text, 2);
    expect(isSelectionInsideHighlight(outside, '.hl', document)).toBe(false);
  });

  it('detects wrapper-inclusive ranges restored after highlighting', () => {
    document.body.innerHTML = '<p>aa <span class="hl">bb bb</span> cc</p>';
    const span = document.querySelector('.hl')!;
    const wrapperInclusive = document.createRange();
    wrapperInclusive.setStartBefore(span);
    wrapperInclusive.setEndAfter(span);
    expect(isSelectionInsideHighlight(wrapperInclusive, '.hl', document)).toBe(true);
  });

  it('treats Shift+direction keys as selection extension, not completion', () => {
    expect(isKeyboardSelectionKey('ArrowRight')).toBe(true);
    expect(isKeyboardSelectionKey('Home')).toBe(true);
    expect(isKeyboardSelectionKey('PageDown')).toBe(true);
    expect(isKeyboardSelectionKey('Shift')).toBe(false);
    expect(isKeyboardSelectionKey('a')).toBe(false);
    expect(shouldCommitOnKeyUp({ key: 'ArrowRight', shiftKey: true })).toBe(false);
    expect(shouldCommitOnKeyUp({ key: 'a' })).toBe(false);
  });

  it('commits a keyboard selection only after Shift release or select-all', () => {
    expect(shouldCommitOnKeyUp({ key: 'Shift', shiftKey: false })).toBe(true);
    expect(shouldCommitOnKeyUp({ key: 'a', ctrlKey: true })).toBe(true);
    expect(shouldCommitOnKeyUp({ key: 'A', metaKey: true })).toBe(true);
  });

  it('keeps a cached right-click range only when it still matches the selected text', () => {
    document.body.innerHTML = '<p>hello wide world</p>';
    const paragraph = document.querySelector('p')!;
    const range = selectText(paragraph, 0, 16);
    expect(isSelectionRangeUsable(range, document, 'hello wide world')).toBe(true);
    expect(isSelectionRangeUsable(range, document, 'hello\nwide  world')).toBe(true);
    expect(isSelectionRangeUsable(range, document, 'other text')).toBe(false);
    expect(normalizeSelectionText(' hello\n wide ')).toBe('hello wide');

    const detached = document.createElement('div');
    detached.innerHTML = '<span>gone</span>';
    const stale = document.createRange();
    stale.setStart(detached.firstChild!.firstChild!, 0);
    stale.setEnd(detached.firstChild!.firstChild!, 4);
    expect(isSelectionRangeUsable(stale, document, 'gone')).toBe(false);
  });

  it('deduplicates repeated events for the same selection in a short window', () => {
    document.body.innerHTML = '<p>hello world</p>';
    const paragraph = document.querySelector('p')!;
    const range = selectText(paragraph, 0, 5);
    const signature = selectionSignature('hello', range);
    const seen = { signature, at: 1000 };
    expect(isDuplicateSelection(signature, seen, 1100)).toBe(true);
    expect(isDuplicateSelection(signature, seen, 1500)).toBe(false);
    expect(isDuplicateSelection('other', seen, 1100)).toBe(false);
    expect(isDuplicateSelection(signature, null, 1100)).toBe(false);
  });
});
