// Put cleaned pasted HTML (paste-html.ts) at the caret WITHOUT nesting a paragraph in
// a paragraph. That is invalid HTML: it looks fine until the block is saved and
// reloaded, when the browser splits it and leaves an empty <p> — a gap with no control.

const BLOCK = new Set(['P', 'UL', 'OL']);

const isBlock = (n: Node): boolean => BLOCK.has(n.nodeName);

/** Holds nothing: no words, no line break, no image. (A blank line is `<p><br></p>`.) */
function isEmpty(el: Element): boolean {
  return !el.textContent && !el.querySelector('br,img');
}

function closestP(node: Node, box: Element): HTMLElement | null {
  for (let n: Node | null = node; n && n !== box; n = n.parentNode) if (n.nodeName === 'P') return n as HTMLElement;
  return null;
}

/** Insert `html` in place of `range`; returns the last inserted node, for the caret. */
export function insertPasted(box: HTMLElement, range: Range, html: string): ChildNode | null {
  const doc = box.ownerDocument;
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  let nodes = Array.from(tpl.content.childNodes);
  // One paragraph is just text; its <p> would only add space around it.
  const only = nodes.length === 1 ? nodes[0]! : null;
  const all = (box.textContent ?? '').trim();
  const replacesAll = !all || range.toString().trim() === all;
  if (only?.nodeName === 'P' && (!replacesAll || !(only as Element).hasAttribute('dir'))) nodes = Array.from(only.childNodes);

  if (replacesAll) {
    box.replaceChildren(...nodes);
    return nodes[nodes.length - 1] ?? null;
  }

  const startP = closestP(range.startContainer, box);
  const endP = closestP(range.endContainer, box);
  range.deleteContents();
  // A selection across paragraphs: join what is left of the two around the caret.
  if (startP && endP && startP !== endP) {
    const at = startP.childNodes.length;
    startP.append(...Array.from(endP.childNodes));
    endP.remove();
    range.setStart(startP, at);
    range.collapse(true);
  }

  const p = closestP(range.startContainer, box);
  if (p && nodes.some(isBlock)) {
    const tailRange = doc.createRange();
    tailRange.setStart(range.startContainer, range.startOffset);
    tailRange.setEnd(p, p.childNodes.length);
    const tail = p.cloneNode(false) as HTMLElement;
    tail.append(tailRange.extractContents());
    nodes = wrapLoose(nodes, doc);
    p.after(...nodes, tail);
    if (isEmpty(p)) p.remove();
    if (isEmpty(tail)) tail.remove();
  } else {
    const frag = doc.createDocumentFragment();
    frag.append(...nodes);
    range.insertNode(frag);
  }
  return nodes[nodes.length - 1] ?? null;
}

/** Runs of inline nodes beside blocks become paragraphs. */
function wrapLoose(nodes: ChildNode[], doc: Document): ChildNode[] {
  const out: ChildNode[] = [];
  let run: HTMLElement | null = null;
  for (const n of nodes) {
    if (isBlock(n)) {
      run = null;
      out.push(n);
    } else if (run) run.append(n);
    else if ((n.textContent ?? '').trim() || n.nodeName === 'BR') {
      run = doc.createElement('p');
      run.append(n);
      out.push(run);
    }
  }
  return out;
}

/** Does the block start (or end) with a paragraph? Mirrors the serializer's edge rule. */
export function hasEdgeParagraph(box: Element, edge: 'first' | 'last'): boolean {
  const kids = Array.from(box.childNodes).filter((n) =>
    n.nodeType === 1 ? !(n.nodeName === 'P' && isEmpty(n as Element)) : n.nodeType === 3 && (n.textContent ?? '').trim() !== '',
  );
  return (edge === 'first' ? kids[0] : kids[kids.length - 1])?.nodeName === 'P';
}

/** Tell the stylesheet which edge paragraphs lose their outer gap. */
export function markEdgeParagraphs(box: HTMLElement): void {
  box.toggleAttribute('data-p-first', hasEdgeParagraph(box, 'first'));
  box.toggleAttribute('data-p-last', hasEdgeParagraph(box, 'last'));
}
