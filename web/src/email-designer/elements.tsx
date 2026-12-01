// Canvas element renderers (port of nomentor's rows/*.jsx, narrowed to the email
// model). Each leaf renders an approximation of its compiled MJML output; the
// text element is contenteditable with a floating formatting toolbar (bold/
// italic/underline/lists/link/size) producing inline HTML that mj-text accepts.
import { cleanPastedHtml } from './paste-html.js';
import { useRef, useState, useCallback, useEffect, useLayoutEffect } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { JSX } from 'preact';
import {
  dragging,
  selectedId,
  selectNode,
  settings,
  updateElementProps,
  mutate,
  dropOnCell,
  viewportMode,
} from './state.js';
import {
  DEFAULT_CONTENT_PADDING,
  borderCss,
  fontSizeCss,
  headingSizeCss,
  paddingCss,
  radiusCss,
  type Style,
} from './canvas-styles.js';
import { askText } from '../ui/dialog.tsx';
import { showToast } from '../ui/toast.tsx';
import { textWasCleared } from './text-guard.js';
import { insertPasted, markEdgeParagraphs } from './paste-insert.js';
import { resetTextStyle } from './reset-text-style.js';
import { Baseline, Highlighter, RemoveFormatting } from './icons.tsx';
import type { DesignElement, GridElement, LeafElement } from './model.js';

// ── Text (contenteditable + floating toolbar) ────────────────────────────────

interface RteButton {
  readonly cmd?: string;
  readonly label: string;
  readonly css?: string;
  readonly sep?: boolean;
  readonly prompt?: boolean;
  readonly sizeDelta?: number;
}

const RTE_BUTTONS: readonly RteButton[] = [
  { cmd: 'bold', label: 'B', css: 'font-weight:bold' },
  { cmd: 'italic', label: 'I', css: 'font-style:italic' },
  { cmd: 'underline', label: 'U', css: 'text-decoration:underline' },
  { label: '', sep: true },
  { cmd: 'insertUnorderedList', label: '• list' },
  { cmd: 'insertOrderedList', label: '1. list' },
  { label: '', sep: true },
  { cmd: 'fontSize', label: 'A−', sizeDelta: -1 },
  { cmd: 'fontSize', label: 'A+', sizeDelta: 1 },
  { label: '', sep: true },
  { cmd: 'createLink', label: 'link', prompt: true },
  { cmd: 'unlink', label: 'unlink' },
];

const RTE_SIZES = [10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48];

/**
 * Insert cleaned HTML at the caret. Not execCommand('insertHTML'): Chrome re-adds
 * the surrounding computed styles (font-size, colour) to what it inserts, and
 * leaves a placeholder <br> when the paste replaces the whole block — the very
 * spacing the cleaning removed.
 */
function pasteCleanHtml(box: HTMLElement, html: string): void {
  const sel = window.getSelection();
  let range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
  if (range && !box.contains(range.commonAncestorContainer)) range = null;
  if (!range) {
    if (box.textContent?.trim()) return;
    range = document.createRange();
    range.selectNodeContents(box);
  }
  placeCaret(box, insertPasted(box, range, html));
}

function placeCaret(box: HTMLElement, after: ChildNode | null): void {
  const sel = window.getSelection();
  const r = document.createRange();
  // After a pasted paragraph or list, stay INSIDE its last line: beside it, the next
  // words typed would land between the blocks.
  let block = after && /^(P|UL|OL)$/.test(after.nodeName) ? (after as Element) : null;
  while (block && /^(UL|OL)$/.test(block.nodeName) && block.lastElementChild) block = block.lastElementChild;
  if (block) {
    r.selectNodeContents(block);
    r.collapse(false);
  } else if (after) r.setStartAfter(after);
  else {
    r.selectNodeContents(box);
    r.collapse(false);
  }
  r.collapse(true);
  sel?.removeAllRanges();
  sel?.addRange(r);
}

function TextEl({ element }: { element: LeafElement & { type: 'text' } }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  // True while the link-URL dialog is open: the editable BLURS into the dialog,
  // which must NOT hide the toolbar or save (a save re-renders the contenteditable
  // and detaches the saved selection — the link would apply to nothing).
  const linkDialogActive = useRef(false);
  const [showToolbar, setShowToolbar] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  // The selection captured when a color swatch is pressed — focus moves to the
  // native color input, so we restore this range before recoloring.
  const savedRange = useRef<Range | null>(null);
  const [textColor, setTextColor] = useState('#111827');
  const [hiliteColor, setHiliteColor] = useState('#fde047');

  const s: Style = { padding: paddingCss(element.props.padding, DEFAULT_CONTENT_PADDING) };
  if (element.props.color) s.color = element.props.color;
  if (element.props.textAlign) s.textAlign = element.props.textAlign;
  if (element.props.lineHeight) s.lineHeight = String(element.props.lineHeight);
  const fs = fontSizeCss(element.props.fontSize, settings.value);
  if (fs) s.fontSize = fs;

  // Set on the element, not in JSX: typing changes the edges without a render.
  useLayoutEffect(() => {
    if (ref.current) markEdgeParagraphs(ref.current);
  });

  const save = (): void => {
    const html = ref.current?.innerHTML ?? '';
    const before = element.props.html ?? '';
    if (html !== before) {
      mutate('Edit text', () => updateElementProps(element.id, { html }));
      // Saving an EMPTY block is legal (and undoable), but it is also how a whole
      // email body vanished unnoticed. Say so, and offer to put just this block's
      // text back — a targeted restore, so it is right even after further edits.
      if (textWasCleared(before, html)) {
        showToast('This text block is now empty.', {
          tone: 'info',
          ttl: 10000,
          action: {
            label: 'Undo',
            onClick: () => mutate('Restore cleared text', () => updateElementProps(element.id, { html: before })),
          },
        });
      }
    }
  };

  // The toolbar sits IMMEDIATELY ABOVE the text element, right-aligned with its
  // edge; when that spot scrolls out of view it sticks to the TOP OF THE CANVAS
  // (just below the designer's own toolbar) — never floating over the page header.
  const position = useCallback((): void => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const TOOLBAR_H = 38;
    const GAP = 6;
    const canvasTop = ref.current?.closest('.nm-canvas')?.getBoundingClientRect().top ?? 0;
    setPos({
      top: Math.max(canvasTop + GAP, rect.top - TOOLBAR_H - GAP),
      left: rect.right, // the toolbar right-aligns to this via translateX(-100%)
    });
    setShowToolbar(true);
  }, []);

  // While the toolbar is open, track scrolling/resizing so it follows the text
  // (capture phase — the canvas scrolls in an inner container).
  useEffect(() => {
    if (!showToolbar) return;
    const reposition = (): void => position();
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [showToolbar, position]);

  const exec = async (btn: RteButton): Promise<void> => {
    if (btn.sizeDelta) {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      if (range.collapsed) return;

      // Current size = the COMPUTED font-size of the element actually at the
      // selection start (a previously-sized span when stepping repeatedly), NOT
      // the anchorNode's container — which would always read the base size and
      // make A+/A− stall after one step.
      const startNode = range.startContainer;
      const startEl =
        (startNode.nodeType === 3 ? startNode.parentElement : (startNode as HTMLElement)) ?? ref.current;
      const current = startEl ? parseFloat(getComputedStyle(startEl).fontSize) || 16 : 16;
      const next =
        btn.sizeDelta > 0
          ? (RTE_SIZES.find((x) => x > current) ?? RTE_SIZES[RTE_SIZES.length - 1])
          : ([...RTE_SIZES].reverse().find((x) => x < current) ?? RTE_SIZES[0]);

      // Wrap the selection in a SINGLE sized span. Strip any font-size inside the
      // extracted fragment first so sizes don't nest/stack (which broke detection
      // and made repeated steps stop changing). Then re-select the span so the
      // highlight stays and the next click steps from the new size.
      const frag = range.extractContents();
      frag.querySelectorAll('font[size]').forEach((f) => f.removeAttribute('size'));
      frag.querySelectorAll<HTMLElement>('[style*="font-size"]').forEach((n) => {
        n.style.fontSize = '';
        if (!n.getAttribute('style')) n.removeAttribute('style');
      });
      const span = document.createElement('span');
      span.style.fontSize = `${next}px`;
      span.appendChild(frag);
      range.insertNode(span);

      sel.removeAllRanges();
      const r2 = document.createRange();
      r2.selectNodeContents(span);
      sel.addRange(r2);
    } else if (btn.prompt) {
      // Preserve the text selection across the styled dialog: block the blur
      // handler (no hide/save → the DOM stays intact), and after the dialog
      // closes re-FOCUS the editable, restore the range, then apply the command
      // (execCommand needs the editable focused to act on the selection).
      linkDialogActive.current = true;
      const sel = window.getSelection();
      const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
      // If the selection sits inside an existing link, pre-fill its URL (and
      // update that anchor on confirm) instead of opening an empty dialog.
      const anchor = (() => {
        let n: Node | null = sel?.anchorNode ?? null;
        while (n && n !== ref.current) {
          if (n.nodeType === 1 && (n as HTMLElement).tagName === 'A') return n as HTMLAnchorElement;
          n = n.parentNode;
        }
        return null;
      })();
      const existing = anchor?.getAttribute('href') ?? '';
      try {
        const url = await askText({
          title: existing ? 'Edit link' : 'Link URL',
          placeholder: 'https://…',
          initial: existing,
          confirmLabel: existing ? 'Update link' : 'Add link',
        });
        await new Promise((r) => setTimeout(r, 0)); // let the dialog unmount settle
        ref.current?.focus();
        if (range && sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (url === null) return; // cancelled
        if (anchor) {
          // Re-point the existing link (createLink won't reliably replace it).
          if (url) anchor.setAttribute('href', url);
          else document.execCommand('unlink', false);
        } else if (url && btn.cmd) {
          document.execCommand(btn.cmd, false, url);
        }
      } finally {
        linkDialogActive.current = false;
      }
    } else if (btn.cmd) {
      document.execCommand(btn.cmd, false);
    }
    ref.current?.focus();
  };

  // Pressing a color swatch moves focus to the native <input type=color>, so grab
  // the current selection first; applyColor restores it before recoloring.
  const captureRange = (): void => {
    const sel = window.getSelection();
    savedRange.current = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
  };

  // Color the CURRENT SELECTION (partial coloring) by wrapping it in a span —
  // same manual approach as the font-size stepper (no execCommand focus dance, so
  // it works after the picker stole focus). Clears the same property on nested
  // spans so the new color wins, then re-selects the recolored run.
  const applyColor = (prop: 'color' | 'backgroundColor', value: string): void => {
    const sel = window.getSelection();
    if (!sel) return;
    if (savedRange.current) {
      sel.removeAllRanges();
      sel.addRange(savedRange.current);
    }
    if (sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return; // need a non-empty selection to color
    const frag = range.extractContents();
    frag.querySelectorAll<HTMLElement>('*').forEach((n) => {
      n.style[prop] = '';
      if (!n.getAttribute('style')) n.removeAttribute('style');
    });
    const span = document.createElement('span');
    span.style[prop] = value;
    span.appendChild(frag);
    range.insertNode(span);
    sel.removeAllRanges();
    const r2 = document.createRange();
    r2.selectNodeContents(span);
    sel.addRange(r2);
    savedRange.current = r2.cloneRange();
    ref.current?.focus();
  };

  // Back to the block/template defaults. Typing not saved yet is saved first, so
  // undo returns to the styled text as it was just now.
  const resetStyle = (): void => {
    save();
    const html = resetTextStyle(ref.current?.innerHTML ?? '', document);
    mutate('Reset text styling', () => updateElementProps(element.id, { html }));
    ref.current?.focus();
  };

  // The toolbar is PORTALED to document.body: the app shell animates with a
  // transform, which would otherwise hijack position:fixed (a transformed
  // ancestor becomes the containing block) and strand the toolbar mid-page.
  const toolbar = showToolbar
    ? createPortal(
        <div
          ref={toolbarRef}
          data-testid="rte-toolbar"
          class="nm-rte-toolbar"
          style={{ top: `${pos.top}px`, left: `${pos.left}px`, transform: 'translateX(-100%)' }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {RTE_BUTTONS.map((btn, i) =>
            btn.sep ? (
              <span key={i} class="nm-rte-sep" />
            ) : (
              <button key={btn.label} type="button" class="nm-rte-btn" title={btn.label} onClick={() => void exec(btn)}>
                <span style={btn.css}>{btn.label}</span>
              </button>
            ),
          )}
          <span class="nm-rte-sep" />
          <label class="nm-rte-color-btn" title="Text color">
            <Baseline size={15} />
            <span class="nm-rte-color-bar" style={{ background: textColor }} />
            <input
              type="color"
              class="nm-rte-color-input"
              data-testid="rte-text-color"
              value={textColor}
              onMouseDown={(e) => {
                e.stopPropagation(); // let the native picker open (toolbar preventDefault would block it)
                captureRange();
              }}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setTextColor(v);
                applyColor('color', v);
              }}
            />
          </label>
          <label class="nm-rte-color-btn" title="Highlight color">
            <Highlighter size={15} />
            <span class="nm-rte-color-bar" style={{ background: hiliteColor }} />
            <input
              type="color"
              class="nm-rte-color-input"
              data-testid="rte-bg-color"
              value={hiliteColor}
              onMouseDown={(e) => {
                e.stopPropagation();
                captureRange();
              }}
              onInput={(e) => {
                const v = (e.target as HTMLInputElement).value;
                setHiliteColor(v);
                applyColor('backgroundColor', v);
              }}
            />
          </label>
          <span class="nm-rte-sep" />
          <button
            type="button"
            class="nm-rte-btn"
            data-testid="rte-reset-style"
            title="Reset styling to the block and template defaults"
            onClick={resetStyle}
          >
            <RemoveFormatting size={15} />
          </button>
        </div>,
        document.body,
      )
    : null;

  return (
    <div class="nm-text-wrap">
      {toolbar}

      <div
        ref={ref}
        data-testid="text-editable"
        class="nm-text-editable"
        contentEditable
        style={s}
        onFocus={position}
        onInput={(e) => markEdgeParagraphs(e.currentTarget as HTMLDivElement)}
        onPaste={(e: ClipboardEvent) => {
          // Pasted rich text carries its source's layout (margins, padding,
          // line-height) — keep the words and basic formatting only.
          const html = e.clipboardData?.getData('text/html');
          if (!html) return; // plain text pastes as plain text
          e.preventDefault();
          pasteCleanHtml(e.currentTarget as HTMLDivElement, cleanPastedHtml(html, document));
          markEdgeParagraphs(e.currentTarget as HTMLDivElement);
        }}
        onBlur={(e) => {
          if (linkDialogActive.current) return; // blurring INTO the link dialog
          if (toolbarRef.current?.contains(e.relatedTarget as Node)) return;
          setShowToolbar(false);
          save();
        }}
        dangerouslySetInnerHTML={{ __html: element.props.html }}
      />
    </div>
  );
}

// ── Other leaves ─────────────────────────────────────────────────────────────

function HeadingEl({ element }: { element: LeafElement & { type: 'heading' } }): JSX.Element {
  const p = element.props;
  const Tag = p.level;
  const s: Style = {
    margin: '0',
    padding: paddingCss(p.padding, DEFAULT_CONTENT_PADDING),
    fontSize: headingSizeCss(p.level, settings.value),
    fontWeight: '700',
  };
  if (p.color) s.color = p.color;
  if (p.textAlign) s.textAlign = p.textAlign;
  return <Tag style={s}>{p.text}</Tag>;
}

function ImageEl({ element }: { element: LeafElement & { type: 'image' } }): JSX.Element {
  const p = element.props;
  const wrap: Style = { padding: paddingCss(p.padding, DEFAULT_CONTENT_PADDING), textAlign: p.align ?? 'center' };
  if (!p.src) {
    return (
      <div class="nm-image-placeholder" style={wrap}>
        <span>Pick an image in the properties panel</span>
      </div>
    );
  }
  // WYSIWYG parity with MJML: a width-less image renders at the FULL column width
  // (width:100%) in email, NOT its natural size — so show it that way here too, or
  // the editor would understate a stretched image (the huge-image surprise).
  const img: Style = { maxWidth: '100%', display: 'inline-block', width: p.width ? `${p.width}px` : '100%' };
  const r = radiusCss(p.radius);
  if (r) img.borderRadius = r;
  return (
    <div style={wrap}>
      <img src={p.src} alt={p.alt ?? ''} style={img} />
    </div>
  );
}

function ButtonEl({ element }: { element: LeafElement & { type: 'button' } }): JSX.Element {
  const p = element.props;
  const wrap: Style = { padding: paddingCss(p.padding, DEFAULT_CONTENT_PADDING), textAlign: p.align ?? 'center' };
  const btn: Style = {
    display: 'inline-block',
    padding: '10px 25px',
    backgroundColor: p.bgColor ?? '#4a90d9',
    color: p.color ?? '#ffffff',
    borderRadius: `${p.borderRadius ?? 3}px`,
    textDecoration: 'none',
    fontWeight: '400',
  };
  const fs = fontSizeCss(p.fontSize, settings.value);
  if (fs) btn.fontSize = fs;
  return (
    <div style={wrap}>
      <a href={p.url || '#'} style={btn} onClick={(e) => e.preventDefault()}>
        {p.text || 'Button'}
      </a>
    </div>
  );
}

function ListEl({ element }: { element: LeafElement & { type: 'list' } }): JSX.Element {
  const p = element.props;
  const dir = settings.value.direction === 'rtl' ? 'rtl' : 'ltr';
  const wrap: Style = { padding: paddingCss(p.padding, DEFAULT_CONTENT_PADDING) };
  if (p.color) wrap.color = p.color;
  if (p.textAlign) wrap.textAlign = p.textAlign;
  const fs = fontSizeCss(p.fontSize, settings.value);
  if (fs) wrap.fontSize = fs;
  const listStyle: Style = { margin: '0', padding: dir === 'rtl' ? '0 24px 0 0' : '0 0 0 24px' };
  const Tag = p.listType === 'ol' ? 'ol' : 'ul';
  return (
    <div style={wrap}>
      <Tag style={listStyle}>
        {p.items.map((i) => (
          <li key={i.id}>{i.text}</li>
        ))}
      </Tag>
    </div>
  );
}

function SeparatorEl({ element }: { element: LeafElement & { type: 'separator' } }): JSX.Element {
  const p = element.props;
  const wrap: Style = { padding: paddingCss(p.padding, DEFAULT_CONTENT_PADDING) };
  const hr: Style = {
    border: 'none',
    borderTop: `${p.lineThickness ?? 1}px ${p.lineStyle ?? 'solid'} ${p.lineColor ?? '#dddddd'}`,
    margin: '0 auto',
    width: p.lineWidth ? `${p.lineWidth}%` : '100%',
  };
  return (
    <div style={wrap}>
      <hr style={hr} />
    </div>
  );
}

// ── Grid ─────────────────────────────────────────────────────────────────────

function GridEl({ element }: { element: GridElement }): JSX.Element {
  // Mobile preview stacks columns full-width — exactly what MJML's compiled
  // output does below its responsive breakpoint.
  const stacked = viewportMode.value === 'mobile';
  return (
    <div class="nm-grid" style={{ display: 'flex', width: '100%', flexDirection: stacked ? 'column' : 'row' }}>
      {element.children.map((cell) => {
        const p = cell.props ?? {};
        const s: Style = {
          flex: stacked ? '1 1 auto' : p.width ? `0 0 ${p.width}%` : '1 1 0',
          padding: paddingCss(p.padding, '0'),
        };
        if (p.bgColor) s.backgroundColor = p.bgColor;
        const b = borderCss(p.border);
        if (b) s.border = b;
        const r = radiusCss(p.radius);
        if (r) s.borderRadius = r;
        const isSel = selectedId.value === cell.id;
        return (
          <div
            key={cell.id}
            data-testid="grid-cell"
            data-node-id={cell.id}
            class={`nm-grid-cell ${isSel ? 'nm-selected' : ''}`}
            style={s}
            onClick={(e) => {
              e.stopPropagation();
              selectNode(cell.id);
            }}
            onDragOver={(e) => {
              if (dragging.value && dragging.value.type !== 'grid') {
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            onDrop={(e) => {
              if (!dragging.value || dragging.value.type === 'grid') return;
              e.preventDefault();
              e.stopPropagation();
              dropOnCell(dragging.value.type, cell.id);
              dragging.value = null;
            }}
          >
            {cell.elements.length === 0 ? <div class="nm-cell-empty">Drop here</div> : null}
            {cell.elements.map((el) => (
              <ElementRenderer key={el.id} element={el} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

// ── Dispatcher ───────────────────────────────────────────────────────────────

export function ElementRenderer({ element }: { element: DesignElement }): JSX.Element {
  const isSelected = selectedId.value === element.id;
  return (
    <div
      data-testid="canvas-element"
      data-node-id={element.id}
      data-el-type={element.type}
      class={`nm-element ${isSelected ? 'nm-selected' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        selectNode(element.id);
      }}
    >
      <div class="nm-element-label">{element.type}</div>
      {element.type === 'heading' ? (
        <HeadingEl element={element} />
      ) : element.type === 'text' ? (
        <TextEl element={element} />
      ) : element.type === 'image' ? (
        <ImageEl element={element} />
      ) : element.type === 'button' ? (
        <ButtonEl element={element} />
      ) : element.type === 'list' ? (
        <ListEl element={element} />
      ) : element.type === 'separator' ? (
        <SeparatorEl element={element} />
      ) : (
        <GridEl element={element} />
      )}
    </div>
  );
}
