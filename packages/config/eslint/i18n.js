// @ts-check
// The `i18n` plugin (UL-457): one rule, `i18n/no-jsx-text`, that keeps UI text in the
// dictionaries. next() turns it on for application JSX; tests and stories stay free.
// What it reports and how to fix a hit: docs/i18n.md "Guards".

/**
 * Attributes a person reads or hears. Everything else (className, href, id, lang, type, data-*,
 * test ids) is code, not copy.
 */
const TEXT_ATTRIBUTES = new Set([
  'alt',
  'title',
  'placeholder',
  'label',
  'aria-label',
  'aria-description',
  'aria-placeholder',
  'aria-roledescription',
  'aria-valuetext',
]);

// Text with a letter in any script is copy. Digits, punctuation, symbols, arrows, emoji and
// whitespace are not: `·`, `—`, `/`, `%`, `→`, `2` stay inline.
const LETTER = /\p{L}/u;

const MESSAGE =
  'UI text {{text}} in JSX: add it to apps/web/messages/<locale>/*.json (en and ru) and render it with t(). See docs/i18n.md.';

/**
 * @typedef {{ type: string, parent?: Node | null, [key: string]: unknown }} Node
 */

/** @param {Node | null | undefined} node */
function isAriaHidden(node) {
  if (node?.type !== 'JSXElement') return false;
  const opening = /** @type {{ attributes: Node[] }} */ (node.openingElement);
  return opening.attributes.some((attribute) => {
    if (attribute.type !== 'JSXAttribute') return false;
    const name = /** @type {{ name: unknown }} */ (attribute.name).name;
    if (name !== 'aria-hidden') return false;
    const value = /** @type {Node | null} */ (attribute.value);
    // `aria-hidden` alone, `aria-hidden="true"`, `aria-hidden={true}` or `aria-hidden={'true'}`.
    if (value === null) return true;
    if (value.type === 'Literal') return value.value === 'true';
    const expression = /** @type {Node} */ (value.expression);
    if (expression.type === 'Literal' && expression.value === true) return true;
    return staticText(expression) === 'true';
  });
}

/**
 * Text inside an `aria-hidden` element is decoration (a glyph, an initial), never read out.
 *
 * @param {Node} node
 */
function insideAriaHidden(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (isAriaHidden(current)) return true;
  }
  return false;
}

/**
 * The static text of a string literal or a template literal without expressions.
 *
 * @param {Node | null | undefined} node
 * @returns {string | undefined}
 */
function staticText(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral') {
    const literal =
      /** @type {{ expressions: unknown[], quasis: { value: { cooked: string | null } }[] }} */ (
        /** @type {unknown} */ (node)
      );
    if (literal.expressions.length === 0) return literal.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/** @type {import('eslint').Rule.RuleModule} */
const noJsxText = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow UI text in JSX outside the i18n dictionaries' },
    schema: [
      {
        type: 'object',
        properties: { allow: { type: 'array', items: { type: 'string' }, uniqueItems: true } },
        additionalProperties: false,
      },
    ],
    messages: { text: MESSAGE },
  },
  create(context) {
    const options = /** @type {{ allow?: string[] } | undefined} */ (context.options[0]);
    const allow = new Set(options?.allow ?? []);

    /**
     * @param {Node} node
     * @param {string} raw
     */
    function check(node, raw) {
      const text = raw.replace(/\s+/g, ' ').trim();
      if (!LETTER.test(text) || allow.has(text) || insideAriaHidden(node)) return;
      const shown = text.length > 40 ? `${text.slice(0, 40)}…` : text;
      context.report({
        node: /** @type {import('eslint').Rule.Node} */ (/** @type {unknown} */ (node)),
        messageId: 'text',
        data: { text: JSON.stringify(shown) },
      });
    }

    /**
     * @param {Node} attribute
     * @param {string} text
     */
    function checkAttribute(attribute, text) {
      const name = /** @type {{ name: unknown }} */ (attribute.name).name;
      if (typeof name === 'string' && TEXT_ATTRIBUTES.has(name)) check(attribute, text);
    }

    /** @param {Node | null | undefined} parent */
    const isChildOfJsx = (parent) =>
      parent?.type === 'JSXElement' || parent?.type === 'JSXFragment';

    // JSX nodes are not in ESLint's ESTree listener types: the listener is cast once here.
    /** @type {Record<string, (node: Node) => void>} */
    const listener = {
      /** @param {Node} node */
      JSXText(node) {
        check(node, String(node.value));
      },
      /** @param {Node} node */
      JSXExpressionContainer(node) {
        const text = staticText(/** @type {Node} */ (node.expression));
        if (text === undefined) return;
        if (isChildOfJsx(node.parent)) check(node, text);
        else if (node.parent?.type === 'JSXAttribute') checkAttribute(node.parent, text);
      },
      /** @param {Node} node */
      JSXAttribute(node) {
        const value = /** @type {Node | null} */ (node.value);
        if (value?.type === 'Literal' && typeof value.value === 'string') {
          checkAttribute(node, value.value);
        }
      },
    };
    return /** @type {import('eslint').Rule.RuleListener} */ (/** @type {unknown} */ (listener));
  },
};

export const i18nPlugin = {
  meta: { name: 'i18n' },
  rules: { 'no-jsx-text': noJsxText },
};
