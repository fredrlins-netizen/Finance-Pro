const ALLOWED_TAGS = new Set([
  'P',
  'DIV',
  'SPAN',
  'BR',
  'HR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'STRONG',
  'B',
  'EM',
  'I',
  'U',
  'S',
  'STRIKE',
  'DEL',
  'SUB',
  'SUP',
  'BLOCKQUOTE',
  'PRE',
  'CODE',
  'UL',
  'OL',
  'LI',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'CAPTION',
  'COLGROUP',
  'COL',
  'A',
  'IMG',
  'FONT',
  'SMALL',
  'MARK',
  'CENTER',
]);

const STRIP_ENTIRE_NODE_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'FRAME',
  'FRAMESET',
  'OBJECT',
  'EMBED',
  'APPLET',
  'SVG',
  'MATH',
  'FORM',
  'INPUT',
  'BUTTON',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'META',
  'LINK',
  'BASE',
  'NOSCRIPT',
  'TEMPLATE',
]);

const ALLOWED_ATTRS = new Set([
  'class',
  'style',
  'align',
  'valign',
  'colspan',
  'rowspan',
  'border',
  'cellpadding',
  'cellspacing',
  'width',
  'height',
  'title',
  'alt',
  'target',
  'rel',
  'color',
  'face',
  'size',
  'data-pagebreak',
]);

export function sanitizeSafeLinkUrl(rawUrl: string): string | null {
  const cleaned = String(rawUrl || '').trim();
  if (!cleaned) return null;
  const compact = cleaned.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (compact.startsWith('#') || (compact.startsWith('/') && !compact.startsWith('//'))) {
    return cleaned;
  }
  if (
    compact.startsWith('https://') ||
    compact.startsWith('http://') ||
    compact.startsWith('mailto:') ||
    compact.startsWith('tel:')
  ) {
    return cleaned;
  }
  return null;
}

export function isSafeImgSrc(rawSrc: string): boolean {
  const cleaned = String(rawSrc || '').trim();
  const compact = cleaned.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (!compact) return false;
  if (compact.startsWith('/') && !compact.startsWith('//')) return true;
  if (compact.startsWith('https://') || compact.startsWith('http://')) return true;
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(cleaned.trim());
}

export function sanitizeCssColor(color: string | null | undefined, fallback = '#2563eb'): string {
  const val = String(color || '').trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(val)) {
    return val;
  }
  return fallback;
}

function sanitizeInlineCss(styleText: string): string {
  const declarations = styleText.split(';');
  const safe: string[] = [];
  for (const decl of declarations) {
    const colon = decl.indexOf(':');
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();
    if (!prop || !val || !/^[a-z-]+$/.test(prop)) continue;
    const norm = val.replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase();
    if (
      norm.includes('expression(') ||
      norm.includes('javascript:') ||
      norm.includes('vbscript:') ||
      norm.includes('url(') ||
      norm.includes('-moz-binding') ||
      norm.includes('behavior')
    ) {
      continue;
    }
    safe.push(`${prop}: ${val}`);
  }
  return safe.join('; ');
}

function cleanElementTree(root: HTMLElement): void {
  const walkChildren = (parent: Node) => {
    const children = Array.from(parent.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.COMMENT_NODE) {
        parent.removeChild(child);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue;
      }

      const el = child as HTMLElement;
      const tag = el.tagName.toUpperCase();

      if (STRIP_ENTIRE_NODE_TAGS.has(tag)) {
        parent.removeChild(el);
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        walkChildren(el);
        while (el.firstChild) {
          parent.insertBefore(el.firstChild, el);
        }
        parent.removeChild(el);
        continue;
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value;

        if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
          el.removeAttribute(attr.name);
          continue;
        }

        if (tag === 'A' && name === 'href') {
          const safeHref = sanitizeSafeLinkUrl(val);
          if (!safeHref) el.removeAttribute(attr.name);
          else el.setAttribute('href', safeHref);
          continue;
        }

        if (tag === 'IMG' && name === 'src') {
          if (!isSafeImgSrc(val)) el.removeAttribute(attr.name);
          continue;
        }

        if (!ALLOWED_ATTRS.has(name)) {
          el.removeAttribute(attr.name);
          continue;
        }

        if (name === 'style') {
          const safeCss = sanitizeCssStyleSafe(val);
          if (!safeCss) el.removeAttribute('style');
          else el.setAttribute('style', safeCss);
          continue;
        }

        if (name === 'target') {
          const t = val.trim().toLowerCase();
          if (t !== '_blank' && t !== '_self') el.removeAttribute('target');
          else if (t === '_blank') el.setAttribute('rel', 'noopener noreferrer');
        }
      }

      if (tag === 'A' && el.getAttribute('target') === '_blank') {
        el.setAttribute('rel', 'noopener noreferrer');
      }

      walkChildren(el);
    }
  };

  walkChildren(root);
}

function sanitizeCssStyleSafe(val: string): string {
  return sanitizeInlineCss(val);
}

export function sanitizeHtmlDom(rawHtml: string): string {
  const input = String(rawHtml || '');
  if (!input.trim()) return '';

  if (typeof DOMParser === 'undefined') {
    return input
      .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
      .replace(/<iframe[\s\S]*?>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<(object|embed|svg|math|form|meta|link|base)[\s\S]*?>/gi, '');
  }

  const doc = new DOMParser().parseFromString(input, 'text/html');
  cleanElementTree(doc.body);
  return doc.body.innerHTML;
}
