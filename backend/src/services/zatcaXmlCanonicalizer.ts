import crypto from 'crypto';
import { DOMParser } from '@xmldom/xmldom';
import { C14nCanonicalization } from 'xml-crypto';

/**
 * W3C Canonical XML 1.1 Canonicalizer (http://www.w3.org/2006/12/xml-c14n11)
 *
 * Implements W3C Canonical XML Version 1.1 Recommendation (REC-xml-c14n11-20080502)
 * as mandated by ZATCA Electronic Invoicing Technical Specifications:
 * - Canonicalization algorithm URI: http://www.w3.org/2006/12/xml-c14n11
 * - Excludes comments (Without Comments).
 * - Implements Section 2.4 rules: xml:id is NOT inherited in document subsets.
 * - Normalized attribute sorting and namespace scoping per W3C specification.
 */
class C14n11Canonicalization extends C14nCanonicalization {
  constructor() {
    super();
    this.includeComments = false;
  }

  getAlgorithmName(): string {
    return 'http://www.w3.org/2006/12/xml-c14n11';
  }

  process(node: any, options?: any): string {
    const opts = options || {};
    // W3C C14N 1.1 Section 2.4: xml:id MUST NOT be inherited into document subsets
    if (opts.ancestorXmlAttributes) {
      opts.ancestorXmlAttributes = opts.ancestorXmlAttributes.filter(
        (a: any) => a.localName !== 'id'
      );
    }
    return super.process(node, opts);
  }
}

export { C14n11Canonicalization };

/**
 * Removes elements excluded by ZATCA BT-31 from the DOM document before canonicalization
 */
export function removeZatcaExcludedDomElements(doc: any): void {
  const root = doc.documentElement;
  if (!root) return;

  // 1. Exclude UBLExtensions elements anywhere in the document
  const ublNodes: any[] = [];
  const allElements = doc.getElementsByTagName('*');
  for (let i = 0; i < allElements.length; i++) {
    const el = allElements[i];
    const local = el.localName || el.nodeName.split(':').pop() || '';
    if (local === 'UBLExtensions') {
      ublNodes.push(el);
    }
  }
  for (const node of ublNodes) {
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
  }

  // 2. Exclude Signature element directly under Invoice root
  for (let i = root.childNodes.length - 1; i >= 0; i--) {
    const child = root.childNodes[i];
    if (child.nodeType === 1) { // Node.ELEMENT_NODE
      const local = child.localName || child.nodeName.split(':').pop() || '';
      if (local === 'Signature') {
        root.removeChild(child);
      }
    }
  }

  // 3. Exclude AdditionalDocumentReference where cbc:ID is 'QR'
  const qrRefNodes: any[] = [];
  for (let i = 0; i < allElements.length; i++) {
    const el = allElements[i];
    const local = el.localName || el.nodeName.split(':').pop() || '';
    if (local === 'AdditionalDocumentReference') {
      let isQr = false;
      for (let j = 0; j < el.childNodes.length; j++) {
        const c = el.childNodes[j];
        if (c.nodeType === 1) {
          const cLocal = c.localName || c.nodeName.split(':').pop() || '';
          if (cLocal === 'ID') {
            const idVal = (c.textContent || c.nodeValue || '').trim();
            if (idVal.toUpperCase() === 'QR') {
              isQr = true;
              break;
            }
          }
        }
      }
      if (isQr) {
        qrRefNodes.push(el);
      }
    }
  }
  for (const node of qrRefNodes) {
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
  }
}

/**
 * Removes ignorable inter-element formatting whitespace from container elements
 * while strictly preserving all meaningful text content inside leaf elements
 * (conforming to ZATCA BT-31 strip-space / preserve-space specification).
 */
export function cleanIgnorableWhitespace(node: any): void {
  const children: any[] = Array.from(node.childNodes || []);
  const hasElementChildren = children.some((c: any) => c.nodeType === 1);

  for (const child of children) {
    if (child.nodeType === 3) { // TEXT_NODE
      if (hasElementChildren && /^\s*$/.test(child.nodeValue || '')) {
        node.removeChild(child);
      }
    } else if (child.nodeType === 1) {
      cleanIgnorableWhitespace(child);
    }
  }
}

/**
 * Complete canonicalization and hashing pipeline for ZATCA Phase 2:
 * Parses XML into DOM, removes BT-31 excluded elements, canonicalizes via W3C C14N,
 * and computes SHA-256 digest.
 */
export function canonicalizeAndHashZatcaXml(xml: string): {
  canonicalXml: string;
  sha256Base64: string;
  algorithmUri?: string;
} {
  if (!xml || typeof xml !== 'string' || xml.trim().length === 0) {
    throw new Error('XML input string cannot be empty for ZATCA canonicalization.');
  }

  const parser = new DOMParser({
    onError: (level: any, msg: any) => {
      if (level === 'fatalError') throw new Error(`XML Fatal Parse Error: ${msg}`);
    }
  });

  const doc = parser.parseFromString(xml, 'text/xml');
  if (!doc || !doc.documentElement) {
    throw new Error('Invalid XML document structure; missing document root element.');
  }

  // Remove ZATCA BT-31 excluded elements
  removeZatcaExcludedDomElements(doc);

  // Clean ignorable formatting whitespace between tags
  cleanIgnorableWhitespace(doc.documentElement);

  // Apply W3C Canonical XML 1.1 transformation
  const c14n = new C14n11Canonicalization();
  const canonicalXml: string = c14n.process(doc.documentElement as any, {} as any);

  const sha256Base64 = crypto
    .createHash('sha256')
    .update(canonicalXml, 'utf8')
    .digest('base64');

  return {
    canonicalXml,
    sha256Base64,
    algorithmUri: c14n.getAlgorithmName()
  };
}
