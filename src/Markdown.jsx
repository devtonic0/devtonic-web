import React, { memo } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { safeExternalUrl } from './platform/web-model.js';

// Use a private purifier so the link policy doesn't affect other components.
// No remote images or automatic subresource requests from transcripts.
const purifier = DOMPurify(window);
purifier.addHook('afterSanitizeAttributes', node => {
  if (node.nodeName !== 'A') return;
  const href = safeExternalUrl(node.getAttribute('href'));
  if (!href) { node.removeAttribute('href'); return; }
  node.setAttribute('href', href);
  node.setAttribute('target', '_blank');
  node.setAttribute('rel', 'noopener noreferrer');
});

// Both project notes and chat responses can contain untrusted markup.
export default memo(function Markdown({ text, className }) {
  const html = purifier.sanitize(marked.parse(String(text ?? ''), { breaks: true }), {
    ALLOWED_TAGS: ['a', 'p', 'br', 'hr', 'em', 'strong', 'del', 's', 'b', 'i', 'code', 'pre',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'table', 'thead',
      'tbody', 'tr', 'th', 'td', 'details', 'summary', 'kbd', 'sup', 'sub'],
    ALLOWED_ATTR: ['href', 'title', 'start'],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:)/i,
  });
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
});
