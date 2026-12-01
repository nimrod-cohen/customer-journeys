// "Reset text styling": strip everything a text block's HTML says about its own
// look (sizes, fonts, colours, spacing) so it takes the block's settings, and where
// those are unset the template's. Emphasis and structure stay: bold, italic,
// underline, links, lists, paragraphs and direction are content, not defaults.

/** Style properties that are emphasis rather than appearance. */
const KEEP_STYLE = ['font-weight', 'font-style', 'text-decoration', 'text-decoration-line'];
/** Presentational attributes that override the defaults the same way a style does. */
const DROP_ATTRS = ['class', 'align', 'bgcolor', 'color', 'face', 'size'];
/** Tags that carry a size of their own. */
const UNWRAP = new Set(['font', 'big', 'small']);

export function resetTextStyle(html: string, doc: Document): string {
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  for (const el of Array.from(tpl.content.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'img') continue; // an image's size is not text styling
    resetAttributes(el);
    if (UNWRAP.has(tag) || (tag === 'span' && el.attributes.length === 0)) el.replaceWith(...Array.from(el.childNodes));
    else if (/^h[1-6]$/.test(tag)) {
      const p = doc.createElement('p');
      for (const a of Array.from(el.attributes)) p.setAttribute(a.name, a.value);
      p.append(...Array.from(el.childNodes));
      el.replaceWith(p);
    }
  }
  return tpl.innerHTML;
}

function resetAttributes(el: Element): void {
  const style = (el.getAttribute('style') ?? '')
    .split(';')
    .map((d) => {
      const i = d.indexOf(':');
      return i < 0 ? null : { prop: d.slice(0, i).trim().toLowerCase(), value: d.slice(i + 1).trim() };
    })
    .filter((d) => d !== null && d.value !== '' && KEEP_STYLE.includes(d.prop))
    .map((d) => `${d!.prop}:${d!.value}`)
    .join(';');
  if (style) el.setAttribute('style', style);
  else el.removeAttribute('style');
  for (const a of DROP_ATTRS) el.removeAttribute(a);
}
