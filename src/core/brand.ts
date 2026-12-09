/**
 * Signet's mark as a favicon, shared by every page Signet serves (owner page, wallet approval, evidence pages,
 * merchant console). Inline as a data: URL, so it needs no extra route and fits each page's CSP (img-src data:).
 * A white disc behind the rings keeps it readable on dark browser tabs too.
 */
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
  '<circle cx="16" cy="16" r="15.5" fill="#fff"/>' +
  '<circle cx="16" cy="16" r="12" fill="none" stroke="#0F1A33" stroke-width="3"/>' +
  '<circle cx="16" cy="16" r="6.5" fill="none" stroke="#2747E0" stroke-width="3"/>' +
  '<circle cx="16" cy="16" r="2.4" fill="#2747E0"/></svg>';

export const FAVICON_LINK = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(FAVICON_SVG)}">`;
