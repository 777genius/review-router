/** Markup primitives shared by the reviewer summary renderer and its sections. */

export function neutralizeDetailsMarkup(value: string): string {
  return value.replace(/<\/?(?:details|summary)\b[^>]*>/gi, (tag) =>
    tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  );
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function escapeMarkdownText(value: string): string {
  return neutralizeDetailsMarkup(escapeHtml(value)).replace(
    /[\\`*_{}[\]()|]/g,
    '\\$&'
  );
}

/** Russian/Ukrainian plural form: [one, few, many]. */
export function slavicPlural(
  count: number,
  forms: readonly [string, string, string]
): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return forms[2];
  if (mod10 === 1) return forms[0];
  if (mod10 >= 2 && mod10 <= 4) return forms[1];
  return forms[2];
}
