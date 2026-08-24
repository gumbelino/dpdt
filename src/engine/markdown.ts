// A deliberately small Markdown subset for recommendation bodies.
//
// Why not a Markdown library: every general parser passes raw HTML through by
// design, which would need a sanitizer alongside it. Here the input is escaped
// *first* and only the tags below are ever emitted, so no authored content can
// inject markup — including a `<script>` typed into the admin editor.
//
// Supported: # ## ### headings, **bold**, *italic*, `code`, [links](url),
// ![images](url), - bullet lists, 1. numbered lists, > quotes, --- rules, and
// paragraphs.

const CODE_MARKER = "\u0000";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Only http(s), mailto and site-relative links survive — blocks `javascript:`. */
function safeHref(url: string): string | null {
  const trimmed = url.trim();
  return /^(https?:\/\/|mailto:|\/)/i.test(trimmed) ? trimmed : null;
}

/**
 * Image sources are stricter than links: no `mailto:`, and no `data:` either —
 * an inlined SVG would be markup smuggled past the escaping above.
 */
function safeSrc(url: string): string | null {
  const trimmed = url.trim();
  return /^(https?:\/\/|\/)/i.test(trimmed) ? trimmed : null;
}

/** `![alt](src)` on its own line, i.e. a block-level figure. */
const IMAGE_LINE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;
const IMAGE_INLINE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

/**
 * An image tag, or the alt text alone when the URL is not one we will load.
 * `alt` doubles as the caption, so authors write it once.
 */
function imageTag(alt: string, url: string): string {
  const src = safeSrc(url);
  return src ? `<img src="${src}" alt="${alt}" loading="lazy" />` : alt;
}

/** Escape a block's text, then apply inline formatting to it. */
function fmt(text: string): string {
  let out = escapeHtml(text);

  // Code spans are extracted first so their contents are not re-processed for
  // other markers. The placeholder uses NUL, which escaped text can never
  // contain, so it cannot collide with prose such as "step 0 of 3".
  const codes: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, code: string) => {
    codes.push(code);
    return `${CODE_MARKER}${codes.length - 1}${CODE_MARKER}`;
  });

  // Images first: `![alt](url)` contains a link pattern, so the link rule
  // below would otherwise consume it and leave a stray "!".
  out = out.replace(IMAGE_INLINE, (_m, alt: string, url: string) => imageTag(alt, url));

  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const href = safeHref(url);
    if (!href) return label;
    const external = /^https?:\/\//i.test(href);
    const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<a href="${href}"${attrs}>${label}</a>`;
  });

  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  return out.replace(
    new RegExp(`${CODE_MARKER}(\\d+)${CODE_MARKER}`, "g"),
    (_m, i: string) => `<code>${codes[Number(i)]}</code>`,
  );
}

/** One parsed block of a body. Shared by the HTML renderer and the PDF one. */
export type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "quote"; text: string }
  | { type: "image"; alt: string; src: string }
  | { type: "rule" };

/**
 * Parse the Markdown subset into blocks, leaving inline markers untouched —
 * HTML and PDF format those differently, but must agree on the block structure.
 */
export function parseBlocks(source: string): Block[] {
  if (!source?.trim()) return [];

  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push({ type: "list", ordered: list.ordered, items: list.items });
    list = null;
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    // An image alone on a line is a block of its own — centred and captioned
    // on the page, given a whole row in the PDF — rather than a one-image
    // paragraph.
    const image = IMAGE_LINE.exec(trimmed);
    if (image) {
      flushAll();
      blocks.push({ type: "image", alt: image[1], src: image[2] });
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushAll();
      // The page already renders the recommendation name as h1.
      blocks.push({ type: "heading", level: heading[1].length + 1, text: heading[2] });
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushAll();
      blocks.push({ type: "rule" });
      continue;
    }

    const quote = /^>\s?(.*)$/.exec(trimmed);
    if (quote) {
      flushAll();
      blocks.push({ type: "quote", text: quote[1] });
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
    const numbered = /^\d+\.\s+(.*)$/.exec(trimmed);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = Boolean(numbered);
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }

    flushList();
    paragraph.push(trimmed);
  }

  flushAll();
  return blocks;
}

/**
 * Inline markers removed, for renderers with no formatting of their own (the
 * PDF report). Links and images keep their human-readable text.
 */
export function stripInline(text: string): string {
  return text
    .replace(IMAGE_INLINE, (_m, alt: string) => alt)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1");
}

/**
 * Render the Markdown subset to an HTML string safe for dangerouslySetInnerHTML.
 * Returns "" for empty input so callers can test truthiness.
 */
export function renderMarkdown(source: string): string {
  const html = parseBlocks(source).map((block) => {
    switch (block.type) {
      case "heading":
        return `<h${block.level}>${fmt(block.text)}</h${block.level}>`;
      case "paragraph":
        return `<p>${fmt(block.text)}</p>`;
      case "quote":
        return `<blockquote>${fmt(block.text)}</blockquote>`;
      case "rule":
        return "<hr />";
      case "list": {
        const tag = block.ordered ? "ol" : "ul";
        const items = block.items.map((i) => `<li>${fmt(i)}</li>`).join("");
        return `<${tag}>${items}</${tag}>`;
      }
      case "image": {
        const alt = escapeHtml(block.alt);
        const caption = block.alt ? `<figcaption>${fmt(block.alt)}</figcaption>` : "";
        return `<figure class="rec-figure">${imageTag(alt, block.src)}${caption}</figure>`;
      }
    }
  });

  return html.join("\n");
}
