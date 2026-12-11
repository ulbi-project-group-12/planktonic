const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * A plain, single-column letter: inline styles only (mail clients drop <style>), no tracking.
 * The one image is the brand logo of the header: a remote asset many clients refuse to load
 * until asked, so its alt carries the product name and no letter depends on being seen with it.
 * `paragraphs` and `footer` are already-escaped HTML fragments.
 */
export function layout(options: {
  lang: string;
  title: string;
  paragraphs: string[];
  footer: string;
  /** The brand header: the logo lockup served from the web origin; `alt` is the product name. */
  logo?: { url: string; alt: string };
}): string {
  const { lang, title, paragraphs, footer, logo } = options;
  // 160x48 of the 640x191 source: sharp on retina, inside the brand pack's minimum of 120 px.
  const header = logo
    ? `<p style="margin:0 0 24px"><img src="${escapeHtml(logo.url)}" alt="${escapeHtml(logo.alt)}" width="160" height="48" style="display:block;border:0;outline:none;text-decoration:none"></p>`
    : null;
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(lang)}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width">',
    `<title>${escapeHtml(title)}</title></head>`,
    '<body style="margin:0;padding:24px;background:#f5f6f8;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2230">',
    '<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">',
    ...(header ? [header] : []),
    ...paragraphs,
    `<p style="margin:24px 0 0;font-size:12px;line-height:18px;color:#6b7280">${footer}</p>`,
    '</div></body></html>',
  ].join('\n');
}
