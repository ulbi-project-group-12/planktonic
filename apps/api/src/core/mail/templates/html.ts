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
 * A plain, single-column letter: inline styles only (mail clients drop <style>), no images and
 * no tracking. `paragraphs` and `footer` are already-escaped HTML fragments.
 */
export function layout(options: {
  lang: string;
  title: string;
  paragraphs: string[];
  footer: string;
}): string {
  const { lang, title, paragraphs, footer } = options;
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(lang)}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width">',
    `<title>${escapeHtml(title)}</title></head>`,
    '<body style="margin:0;padding:24px;background:#f5f6f8;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2230">',
    '<div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">',
    ...paragraphs,
    `<p style="margin:24px 0 0;font-size:12px;line-height:18px;color:#6b7280">${footer}</p>`,
    '</div></body></html>',
  ].join('\n');
}
