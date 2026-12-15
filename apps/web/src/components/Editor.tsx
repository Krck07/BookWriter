import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { uuidv7, type Doc, type DocBlock, type InlineContent } from '@bookwriter/shared';
import { markdownToDoc } from '@bookwriter/core';

function inlineToHtmlSafe(content: InlineContent[] | undefined, readOnly = false): string {
  if (!content) return '';
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let out = '';
  for (const c of content) {
    if (c.type === 'link') {
      const label = esc(c.content.map((t) => t.text).join('')).replace(/\n/g, '<br>');
      out += readOnly ? label : `<a href="${esc(c.href)}">${label}</a>`;
      continue;
    }
    let t = esc(c.text).replace(/\n/g, '<br>');
    const s = c.styles ?? {};
    if (s.code) t = `<code>${t}</code>`;
    if (s.bold) t = `<strong>${t}</strong>`;
    if (s.italic) t = `<em>${t}</em>`;
    if (s.strike) t = `<del>${t}</del>`;
    out += t;
  }
  return out;
}

/** Serializes a contentEditable DOM node into BlockNote-compatible inline content. */
function domToInline(root: HTMLElement): InlineContent[] {
  const out: InlineContent[] = [];
  const push = (text: string, styles: Record<string, boolean>) => {
    if (!text) return;
    const st: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(styles)) if (v) st[k] = true;
    const last = out[out.length - 1];
    if (last && last.type === 'text' && JSON.stringify(last.styles ?? {}) === JSON.stringify(st)) last.text += text;
    else out.push({ type: 'text', text, ...(Object.keys(st).length ? { styles: st } : {}) } as any);
  };
  const walk = (node: Node, styles: Record<string, boolean>) => {
    if (node.nodeType === Node.TEXT_NODE) {
      push(node.textContent ?? '', styles);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (tag === 'BR') {
      push('\n', styles);
      return;
    }
    if (tag === 'DIV' || tag === 'P') {
      if (out.length > 0) push('\n', styles);
      for (const child of Array.from(el.childNodes)) walk(child, styles);
      return;
    }
    const next = { ...styles };
    if (tag === 'STRONG' || tag === 'B') next.bold = true;
    if (tag === 'EM' || tag === 'I') next.italic = true;
    if (tag === 'CODE') next.code = true;
    if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') next.strike = true;
    for (const child of Array.from(el.childNodes)) walk(child, next);
  };
  for (const child of Array.from(root.childNodes)) walk(child, {});
  return out;
}

function blockText(block: DocBlock): string {
  return (block.content ?? [])
    .map((c: any) => (c.type === 'text' ? c.text : c.type === 'link' ? (c.content ?? []).map((t: any) => t.text).join('') : ''))
    .join('');
}

function inlinePlainText(content: InlineContent[] | undefined): string {
  return (content ?? [])
    .map((c: any) => (c.type === 'text' ? c.text : c.type === 'link' ? (c.content ?? []).map((t: any) => t.text).join('') : ''))
    .join('');
}

/** Splits inline content at a plain-text character offset, preserving inline styles on both sides. */
function splitInlineAt(content: InlineContent[], offset: number): { before: InlineContent[]; after: InlineContent[] } {
  const before: InlineContent[] = [];
  const after: InlineContent[] = [];
  let remaining = Math.max(0, offset);
  for (const c of content) {
    if (c.type === 'link') {
      const text = (c.content ?? []).map((t) => t.text).join('');
      if (remaining >= text.length) {
        before.push(c);
        remaining -= text.length;
      } else if (remaining <= 0) {
        after.push(c);
      } else {
        const styles = c.content?.[0]?.styles;
        const mk = (t: string) => ({ type: 'text' as const, text: t, ...(styles ? { styles } : {}) });
        before.push({ type: 'link', href: c.href, content: [mk(text.slice(0, remaining))] });
        after.push({ type: 'link', href: c.href, content: [mk(text.slice(remaining))] });
        remaining = 0;
      }
      continue;
    }
    const text = c.text;
    if (remaining >= text.length) {
      before.push(c);
      remaining -= text.length;
    } else if (remaining <= 0) {
      after.push(c);
    } else {
      const styles = c.styles;
      before.push({ type: 'text', text: text.slice(0, remaining), ...(styles ? { styles } : {}) });
      after.push({ type: 'text', text: text.slice(remaining), ...(styles ? { styles } : {}) });
      remaining = 0;
    }
  }
  return { before, after };
}

function EditableBlock({
  block,
  version,
  readOnly,
  onInput,
  onKeyDown,
  onPaste,
  onFocus,
  onMouseUp,
  registerRef,
}: {
  block: DocBlock;
  version: number;
  readOnly: boolean;
  onInput: (blockId: string, el: HTMLElement) => void;
  onKeyDown: (blockId: string, e: React.KeyboardEvent<HTMLDivElement>) => void;
  onPaste: (blockId: string, e: React.ClipboardEvent<HTMLDivElement>) => void;
  onFocus: (blockId: string) => void;
  onMouseUp: () => void;
  registerRef: (blockId: string, el: HTMLDivElement | null) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || el.dataset.bwVersion === String(version)) return;
    el.dataset.bwVersion = String(version);
    const html = inlineToHtmlSafe(block.content);
    if (el.innerHTML !== html) el.innerHTML = html;
  }, [version, block.id]);
  const cls = `block-content ${block.type === 'heading' ? `block-heading block-h${Math.min(3, Number(block.props?.level ?? 2))}` : ''} ${block.type === 'quote' ? 'block-quote' : ''} ${block.type === 'codeBlock' ? 'block-code' : ''}`;
  return (
    <div
      ref={(el) => {
        ref.current = el;
        registerRef(block.id, el);
      }}
      className={cls}
      contentEditable={!readOnly}
      suppressContentEditableWarning
      data-placeholder={block.type === 'paragraph' ? "Start writing, or paste Markdown…" : block.type === 'heading' ? 'Heading' : ''}
      onInput={(e) => onInput(block.id, e.currentTarget)}
      onKeyDown={(e) => onKeyDown(block.id, e)}
      onPaste={(e) => onPaste(block.id, e)}
      onFocus={() => onFocus(block.id)}
      onMouseUp={onMouseUp}
      onKeyUp={onMouseUp}
      spellCheck
    />
  );
}

const BLOCK_MENU: Array<{ id: string; label: string }> = [
  { id: 'paragraph', label: 'Paragraph' },
  { id: 'heading2', label: 'Heading 2' },
  { id: 'heading3', label: 'Heading 3' },
  { id: 'quote', label: 'Quote' },
  { id: 'bulletListItem', label: 'Bulleted list' },
  { id: 'numberedListItem', label: 'Numbered list' },
  { id: 'divider', label: 'Scene break' },
];

export interface EditorProps {
  doc: Doc;
  readOnly?: boolean;
  onChange: (doc: Doc) => void;
  selectedBlockIds: string[];
  onSelectedBlockIdsChange: (ids: string[]) => void;
  onActiveBlockChange?: (blockId: string | null) => void;
  onInsertImage?: (blockId: string | null) => void;
  renderAfterBlock?: (blockId: string) => React.ReactNode;
  onBlur?: () => void;
}

export function BlockEditor({ doc, readOnly = false, onChange, selectedBlockIds, onSelectedBlockIdsChange, onActiveBlockChange, onInsertImage, renderAfterBlock, onBlur }: EditorProps) {
  const [blocks, setBlocks] = useState<Doc>(doc);
  const [version, setVersion] = useState(0);
  const emittedRef = useRef<Doc | null>(null);
  const blocksRef = useRef<Doc>(doc);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const refsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeIdRef = useRef<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const pendingFocusRef = useRef<{ id: string; caret: 'start' | 'end' } | null>(null);

  useEffect(() => {
    if (doc !== emittedRef.current) {
      emittedRef.current = null;
      blocksRef.current = doc;
      setBlocks(doc);
      setVersion((v) => v + 1);
    }
  }, [doc]);

  useEffect(() => {
    if (pendingFocusRef.current) {
      const { id, caret } = pendingFocusRef.current;
      pendingFocusRef.current = null;
      const el = refsRef.current.get(id);
      if (el) {
        el.focus();
        placeCaret(el, caret);
      }
    }
  }, [blocks, version]);

  useEffect(() => {
    if (activeId) onActiveBlockChange?.(activeId);
  }, [activeId]);

  const commit = useCallback(
    (next: Doc) => {
      emittedRef.current = next;
      blocksRef.current = next;
      setBlocks(next);
      onChange(next);
    },
    [onChange],
  );

  const registerRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) refsRef.current.set(id, el);
    else refsRef.current.delete(id);
  }, []);

  const handleInput = useCallback(
    (blockId: string, el: HTMLElement) => {
      const prev = blocksRef.current;
      const next = prev.map((b) => (b.id === blockId ? { ...b, content: domToInline(el) } : b));
      emittedRef.current = next;
      blocksRef.current = next;
      setBlocks(next);
      onChange(next);
    },
    [onChange],
  );

  const setType = (type: string) => {
    const current = blocksRef.current;
    const id = activeIdRef.current ?? selectedBlockIds[selectedBlockIds.length - 1] ?? current[0]?.id;
    if (!id) return;
    let nextType: any = type;
    let props: Record<string, unknown> | undefined;
    if (type === 'heading2') {
      nextType = 'heading';
      props = { level: 2 };
    } else if (type === 'heading3') {
      nextType = 'heading';
      props = { level: 3 };
    }
    const updated = current.map((b) =>
      b.id === id
        ? {
            ...b,
            type: nextType,
            props: nextType === 'heading' ? props : nextType === 'divider' ? undefined : b.props && b.props.level ? undefined : b.props,
            // Keep content when converting to a divider (ignored while a divider; restored if converted back).
            content: nextType === 'divider' ? b.content : b.type === 'divider' ? [] : b.content,
          }
        : b,
    );
    if (nextType === 'divider') {
      // Insert a paragraph after a new divider for continued typing
      const idx = current.findIndex((b) => b.id === id);
      const para: DocBlock = { id: uuidv7(), type: 'paragraph', content: [] };
      const withPara = [...updated.slice(0, idx + 1), para, ...updated.slice(idx + 1)];
      pendingFocusRef.current = { id: para.id, caret: 'start' };
      setVersion((v) => v + 1);
      commit(withPara);
    } else {
      commit(updated);
    }
  };

  const addParagraphAfter = (afterId?: string | null) => {
    const id = afterId ?? activeIdRef.current ?? blocks[blocks.length - 1]?.id ?? null;
    const idx = id ? blocks.findIndex((b) => b.id === id) : blocks.length - 1;
    const para: DocBlock = { id: uuidv7(), type: 'paragraph', content: [] };
    const next = [...blocks.slice(0, idx + 1), para, ...blocks.slice(idx + 1)];
    pendingFocusRef.current = { id: para.id, caret: 'start' };
    setVersion((v) => v + 1);
    commit(next);
  };

  const deleteBlock = (id: string) => {
    if (blocks.length <= 1) {
      const only = blocks[0];
      if (only && (blockText(only) || only.type !== 'paragraph')) commit([{ ...only, type: 'paragraph', content: [], props: undefined }]);
      return;
    }
    const idx = blocks.findIndex((b) => b.id === id);
    const next = blocks.filter((b) => b.id !== id);
    onSelectedBlockIdsChange(selectedBlockIds.filter((x) => x !== id));
    const focusId = next[Math.max(0, idx - 1)]?.id;
    if (focusId) pendingFocusRef.current = { id: focusId, caret: 'end' };
    setVersion((v) => v + 1);
    commit(next);
  };

  const handleKeyDown = (blockId: string, e: React.KeyboardEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      document.execCommand('bold');
      handleInput(blockId, e.currentTarget);
      return;
    }
    if (mod && (e.key === 'i' || e.key === 'I')) {
      e.preventDefault();
      document.execCommand('italic');
      handleInput(blockId, e.currentTarget);
      return;
    }
    const block = blocks.find((b) => b.id === blockId);
    if (!block) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const sel = window.getSelection();
      let before = '';
      let after = '';
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const pre = range.cloneRange();
        pre.selectNodeContents(e.currentTarget);
        pre.setEnd(range.startContainer, range.startOffset);
        const post = range.cloneRange();
        post.selectNodeContents(e.currentTarget);
        post.setStart(range.endContainer, range.endOffset);
        before = pre.toString();
        after = post.toString();
      } else {
        before = e.currentTarget.innerText;
      }
      // Split the serialized inline content at the caret offset so bold/italic/code/strike survive the split.
      const fullContent = domToInline(e.currentTarget);
      const fullText = inlinePlainText(fullContent);
      const beforeLen = Math.min(before.length, fullText.length);
      const afterLen = Math.min(after.length, fullText.length - beforeLen);
      const split = splitInlineAt(fullContent, beforeLen);
      const beforeContent = split.before;
      let afterContent = after ? split.after : [];
      if (after && afterLen > 0) {
        // Drop any selected (replaced) range in the middle: keep only the trailing `after` text.
        const restLen = inlinePlainText(split.after).length;
        if (restLen > afterLen) afterContent = splitInlineAt(split.after, restLen - afterLen).after;
      }
      const idx = blocks.findIndex((b) => b.id === blockId);
      const newId = uuidv7();
      const nextParagraph: DocBlock = { id: newId, type: 'paragraph', content: afterContent };
      let next: Doc;
      if (block.type === 'divider') {
        next = [...blocks.slice(0, idx + 1), nextParagraph, ...blocks.slice(idx + 1)];
      } else if (block.type === 'bulletListItem' || block.type === 'numberedListItem') {
        if (!before && !after) {
          // Exit list into paragraph
          next = blocks.map((b) => (b.id === blockId ? { ...b, type: 'paragraph', props: undefined } : b));
          pendingFocusRef.current = { id: blockId, caret: 'start' };
        } else {
          const updated = { ...block, content: beforeContent };
          const newItem: DocBlock = { id: newId, type: block.type, content: afterContent };
          next = [...blocks.slice(0, idx), updated, newItem, ...blocks.slice(idx + 1)];
          pendingFocusRef.current = { id: newId, caret: 'start' };
        }
      } else {
        const updated = { ...block, content: beforeContent };
        next = [...blocks.slice(0, idx), updated, nextParagraph, ...blocks.slice(idx + 1)];
        pendingFocusRef.current = { id: newId, caret: 'start' };
      }
      setVersion((v) => v + 1);
      commit(next);
      return;
    }
    if (e.key === 'Backspace') {
      const sel = window.getSelection();
      const atStart = sel && sel.rangeCount > 0 && sel.isCollapsed && sel.getRangeAt(0).startOffset === 0 && (sel.getRangeAt(0).startContainer === e.currentTarget || (sel.getRangeAt(0).startContainer === e.currentTarget.firstChild && sel.getRangeAt(0).startOffset === 0));
      if (atStart && !blockText(block) && blocks.length > 1) {
        e.preventDefault();
        deleteBlock(blockId);
      }
    }
  };

  const handlePaste = (blockId: string, e: React.ClipboardEvent<HTMLDivElement>) => {
    if (readOnly) return;
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    if (/\n/.test(text) || /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|---)/m.test(text)) {
      // Markdown paste: convert and insert after the current block
      const imported = markdownToDoc(text);
      if (!imported.length) return;
      const idx = blocks.findIndex((b) => b.id === blockId);
      let next: Doc;
      if (idx >= 0 && !blockText(blocks[idx]) && blocks[idx].type === 'paragraph') {
        next = [...blocks.slice(0, idx), ...imported, ...blocks.slice(idx + 1)];
      } else {
        next = [...blocks.slice(0, idx + 1), ...imported, ...blocks.slice(idx + 1)];
      }
      setVersion((v) => v + 1);
      commit(next);
    } else {
      document.execCommand('insertText', false, text);
      handleInput(blockId, e.currentTarget);
    }
  };

  const onSelectionMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !sel.toString().trim()) return;
    const range = sel.getRangeAt(0);
    const ids: string[] = [];
    for (const b of blocks) {
      const el = refsRef.current.get(b.id);
      if (el && range.intersectsNode(el)) ids.push(b.id);
    }
    if (ids.length) onSelectedBlockIdsChange(ids);
  };

  const focusedBlock = activeId ? blocks.find((b) => b.id === activeId) : null;
  const rawToolbarType = focusedBlock?.type === 'heading' ? `heading${Math.min(3, Number(focusedBlock.props?.level ?? 2))}` : focusedBlock?.type ?? 'paragraph';
  const toolbarType = BLOCK_MENU.some((m) => m.id === rawToolbarType) ? rawToolbarType : 'paragraph';

  return (
    <div
      ref={containerRef}
      className="editor-surface"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) onBlur?.();
      }}
      onMouseUp={onSelectionMouseUp}
    >
      {!readOnly && (
        <div className="editor-toolbar">
          <select className="select select-sm" style={{ width: 128 }} value={toolbarType} onChange={(e) => setType(e.target.value)} title="Block type (applies to active block)">
            {BLOCK_MENU.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
          <button className="tool-btn" title="Bold (Ctrl+B)" onMouseDown={(e) => e.preventDefault()} onClick={() => { const el = activeIdRef.current ? refsRef.current.get(activeIdRef.current) : null; if (el) { el.focus(); document.execCommand('bold'); handleInput(activeIdRef.current!, el); } }}><strong>B</strong></button>
          <button className="tool-btn" title="Italic (Ctrl+I)" onMouseDown={(e) => e.preventDefault()} onClick={() => { const el = activeIdRef.current ? refsRef.current.get(activeIdRef.current) : null; if (el) { el.focus(); document.execCommand('italic'); handleInput(activeIdRef.current!, el); } }}><em>I</em></button>
          <span style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 3px' }} />
          <button className="tool-btn" onClick={() => addParagraphAfter()} title="Add paragraph">+ Block</button>
          <button className="tool-btn" onClick={() => activeId && deleteBlock(activeId)} title="Delete active block">Delete block</button>
          {onInsertImage && (
            <button className="tool-btn" onClick={() => onInsertImage(activeId ?? selectedBlockIds[0] ?? null)} title="Generate a scene image anchored after the active block">🖼 Insert image…</button>
          )}
          <span style={{ flex: 1 }} />
          <span className="tiny muted">{blocks.length} block{blocks.length === 1 ? '' : 's'}</span>
        </div>
      )}
      <div style={{ padding: '14px 8px 30px' }}>
        {blocks.map((b) => {
          const selected = selectedBlockIds.includes(b.id);
          if (b.type === 'divider') {
            return (
              <React.Fragment key={b.id}>
                <div className={`block-row ${selected ? 'selected' : ''}`} data-block-id={b.id} onClick={() => { activeIdRef.current = b.id; setActiveId(b.id); onActiveBlockChange?.(b.id); }}>
                  <div className="block-gutter">
                    {!readOnly && <button title="Select block for AI chat" onClick={(e) => { e.stopPropagation(); toggleSelect(b.id, selectedBlockIds, onSelectedBlockIdsChange); }}>{selected ? '☑' : '☐'}</button>}
                  </div>
                  <div className="block-divider" style={{ flex: 1 }}>✦ ✦ ✦</div>
                </div>
                {renderAfterBlock?.(b.id)}
              </React.Fragment>
            );
          }
          return (
            <React.Fragment key={`${b.id}-${version}`}>
              <div className={`block-row ${selected ? 'selected' : ''}`} data-block-id={b.id}>
                <div className="block-gutter">
                  {!readOnly && (
                    <button
                      title="Select block for AI chat"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSelect(b.id, selectedBlockIds, onSelectedBlockIdsChange);
                      }}
                    >
                      {selected ? '☑' : '☰'}
                    </button>
                  )}
                </div>
                <EditableBlock
                  block={b}
                  version={version}
                  readOnly={readOnly}
                  onInput={handleInput}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  onFocus={(id) => {
                    activeIdRef.current = id;
                    setActiveId(id);
                    onActiveBlockChange?.(id);
                  }}
                  onMouseUp={onSelectionMouseUp}
                  registerRef={registerRef}
                />
              </div>
              {renderAfterBlock?.(b.id)}
            </React.Fragment>
          );
        })}
        {!readOnly && (
          <div style={{ padding: '8px 12px' }}>
            <button className="btn btn-ghost btn-sm" onClick={() => addParagraphAfter(blocks[blocks.length - 1]?.id)}>+ Add block</button>
          </div>
        )}
      </div>
    </div>
  );
}

function toggleSelect(id: string, selected: string[], onChange: (ids: string[]) => void) {
  if (selected.includes(id)) onChange(selected.filter((x) => x !== id));
  else onChange([...selected, id]);
}

function placeCaret(el: HTMLElement, where: 'start' | 'end') {
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(where === 'start');
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch {
    /* ignore */
  }
}

export { blockText };
