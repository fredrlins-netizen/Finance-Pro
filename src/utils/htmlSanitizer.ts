import { FORBIDDEN_OBJECT_KEYS } from './validation.js';

const STRIP_WITH_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'meta',
  'link',
  'base',
  'noscript',
  'template',
]);

const ALLOWED_TAGS = new Set([
  'p',
  'div',
  'span',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'strike',
  'del',
  'sub',
  'sup',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'colgroup',
  'col',
  'a',
  'img',
  'font',
  'small',
  'mark',
  'center',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col']);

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

function decodeBasicEntities(val: string): string {
  return val
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16) || 0))
    .replace(/&#(\d+);?/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10) || 0))
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '')
    .replace(/&newline;/gi, '');
}

function escapeAttrValue(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isSafeLinkHref(rawHref: string): boolean {
  const decoded = decodeBasicEntities(rawHref).replace(/[\u0000-\u0020]+/g, '').trim().toLowerCase();
  if (!decoded) return false;
  if (decoded.startsWith('#') || (decoded.startsWith('/') && !decoded.startsWith('//'))) return true;
  return (
    decoded.startsWith('https://') ||
    decoded.startsWith('http://') ||
    decoded.startsWith('mailto:') ||
    decoded.startsWith('tel:')
  );
}

function isSafeImgSrc(rawSrc: string): boolean {
  const decoded = decodeBasicEntities(rawSrc).replace(/[\u0000-\u0020]+/g, '').trim();
  const lower = decoded.toLowerCase();
  if (!lower) return false;
  if (lower.startsWith('/') && !lower.startsWith('//')) return true;
  if (lower.startsWith('https://') || lower.startsWith('http://')) return true;
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(decoded);
}

function sanitizeInlineStyle(rawStyle: string): string {
  const decoded = decodeBasicEntities(rawStyle);
  const parts = decoded.split(';');
  const safeParts: string[] = [];

  for (const part of parts) {
    const colonIdx = part.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = part.slice(0, colonIdx).trim().toLowerCase();
    const val = part.slice(colonIdx + 1).trim();
    if (!prop || !val) continue;
    if (!/^[a-z-]+$/.test(prop)) continue;
    // Block CSS expression / url() / javascript / binding vectors
    const valNorm = val.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').toLowerCase();
    if (
      valNorm.includes('expression(') ||
      valNorm.includes('javascript:') ||
      valNorm.includes('vbscript:') ||
      valNorm.includes('url(') ||
      valNorm.includes('-moz-binding') ||
      valNorm.includes('behavior')
    ) {
      continue;
    }
    safeParts.push(`${prop}: ${val.replace(/[<>"']/g, '')}`);
  }

  return safeParts.join('; ');
}

function sanitizeTagAttributes(tagName: string, rawAttrs: string): string {
  const attrs: string[] = [];
  const attrRegex = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  let hasTargetBlank = false;
  let hasRel = false;

  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const attrName = match[1].toLowerCase();
    const attrVal = match[2] ?? match[3] ?? match[4] ?? '';

    if (attrName.startsWith('on') || attrName === 'srcdoc' || attrName === 'formaction') {
      continue;
    }

    if (tagName === 'a' && attrName === 'href') {
      if (isSafeLinkHref(attrVal)) {
        attrs.push(`href="${escapeAttrValue(attrVal.trim())}"`);
      }
      continue;
    }

    if (tagName === 'img' && attrName === 'src') {
      if (isSafeImgSrc(attrVal)) {
        attrs.push(`src="${escapeAttrValue(attrVal.trim())}"`);
      }
      continue;
    }

    if (!ALLOWED_ATTRS.has(attrName)) {
      continue;
    }

    if (attrName === 'style') {
      const safeStyle = sanitizeInlineStyle(attrVal);
      if (safeStyle) {
        attrs.push(`style="${escapeAttrValue(safeStyle)}"`);
      }
      continue;
    }

    if (attrName === 'target') {
      const targetVal = attrVal.trim().toLowerCase();
      if (targetVal === '_blank' || targetVal === '_self') {
        attrs.push(`target="${targetVal}"`);
        if (targetVal === '_blank') hasTargetBlank = true;
      }
      continue;
    }

    if (attrName === 'rel') {
      hasRel = true;
      attrs.push('rel="noopener noreferrer"');
      continue;
    }

    attrs.push(attrVal ? `${attrName}="${escapeAttrValue(attrVal)}"` : attrName);
  }

  if (tagName === 'a' && hasTargetBlank && !hasRel) {
    attrs.push('rel="noopener noreferrer"');
  }

  return attrs.length > 0 ? ' ' + attrs.join(' ') : '';
}

export function sanitizeHtmlServer(rawHtml: string): string {
  const input = String(rawHtml || '');
  if (!input.trim()) return '';

  // Remove HTML comments completely to avoid comment-smuggling
  const withoutComments = input.replace(/<!--[\s\S]*?-->/g, '');

  const out: string[] = [];
  let idx = 0;
  let blockedTagDepth = 0;
  let currentBlockedTag = '';

  while (idx < withoutComments.length) {
    const ltIdx = withoutComments.indexOf('<', idx);
    if (ltIdx === -1) {
      if (blockedTagDepth === 0) {
        out.push(withoutComments.slice(idx));
      }
      break;
    }

    if (ltIdx > idx && blockedTagDepth === 0) {
      out.push(withoutComments.slice(idx, ltIdx));
    }

    const gtIdx = withoutComments.indexOf('>', ltIdx + 1);
    if (gtIdx === -1) {
      // Unclosed tag: escape remainder safely
      if (blockedTagDepth === 0) {
        out.push(withoutComments.slice(ltIdx).replace(/</g, '&lt;'));
      }
      break;
    }

    const rawTagBody = withoutComments.slice(ltIdx + 1, gtIdx).trim();
    idx = gtIdx + 1;

    if (!rawTagBody || rawTagBody.startsWith('!') || rawTagBody.startsWith('?')) {
      continue;
    }

    const isClosing = rawTagBody.startsWith('/');
    const bodyWithoutSlash = isClosing ? rawTagBody.slice(1).trim() : rawTagBody;
    const tagMatch = /^([a-zA-Z0-9]+)([\s\S]*)$/.exec(bodyWithoutSlash);
    if (!tagMatch) {
      continue;
    }

    const tagName = tagMatch[1].toLowerCase();
    const rawRest = tagMatch[2] || '';

    if (blockedTagDepth > 0) {
      if (tagName === currentBlockedTag) {
        if (isClosing) {
          blockedTagDepth--;
          if (blockedTagDepth === 0) currentBlockedTag = '';
        } else if (!rawRest.trim().endsWith('/')) {
          blockedTagDepth++;
        }
      }
      continue;
    }

    if (STRIP_WITH_CONTENT_TAGS.has(tagName)) {
      if (!isClosing && !rawRest.trim().endsWith('/') && tagName !== 'meta' && tagName !== 'link' && tagName !== 'base' && tagName !== 'input') {
        blockedTagDepth = 1;
        currentBlockedTag = tagName;
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(tagName)) {
      continue;
    }

    if (isClosing) {
      if (!VOID_TAGS.has(tagName)) {
        out.push(`</${tagName}>`);
      }
      continue;
    }

    const isSelfClosing = rawRest.trim().endsWith('/') || VOID_TAGS.has(tagName);
    const cleanedAttrSource = rawRest.replace(/\/\s*$/, '');
    const safeAttrs = sanitizeTagAttributes(tagName, cleanedAttrSource);
    out.push(isSelfClosing && VOID_TAGS.has(tagName) ? `<${tagName}${safeAttrs}/>` : `<${tagName}${safeAttrs}>`);
  }

  return out.join('');
}

export function sanitizeCssColor(color: string | null | undefined, fallback = '#2563eb'): string {
  const val = String(color || '').trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(val)) {
    return val;
  }
  return fallback;
}

export function stripDangerousObjectKeys<T>(value: T, depth = 0): T {
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousObjectKeys(item, depth + 1)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    clean[k] = stripDangerousObjectKeys(v, depth + 1);
  }
  return clean as T;
}
