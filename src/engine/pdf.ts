// Builds the downloadable report: one summary page of the user's answers,
// then one recommendation per page, in the order they are shown on screen.
//
// jsPDF is imported dynamically by the caller so the ~350KB library is fetched
// only when someone actually asks for the report, not on first paint.

import type { jsPDF } from "jspdf";
import type { Answers, MatchedRecommendation, Question } from "../types";
import { answerLabels, formatAnswer } from "./formatAnswer";
import { parseBlocks, stripInline } from "./markdown";

const PAGE = { width: 595.28, height: 841.89 }; // A4 portrait, points
const MARGIN = 56;
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;
const BOTTOM = PAGE.height - MARGIN;

interface TextOpts {
  size?: number;
  style?: "normal" | "bold" | "italic";
  color?: [number, number, number];
  /** Extra space left below the block. */
  after?: number;
  indent?: number;
}

/**
 * A cursor that writes wrapped text down the page and starts a new one when it
 * runs out of room, so no block is ever clipped or overlapped.
 */
class Cursor {
  y = MARGIN;

  constructor(private doc: jsPDF) {}

  newPage() {
    this.doc.addPage();
    this.y = MARGIN;
  }

  /** Start a new page unless nothing has been written to this one yet. */
  breakPage() {
    if (this.y > MARGIN) this.newPage();
  }

  text(content: string, opts: TextOpts = {}) {
    const { size = 11, style = "normal", color = [31, 41, 55], after = 10, indent = 0 } = opts;
    const lineHeight = size * 1.45;

    this.doc.setFont("helvetica", style);
    this.doc.setFontSize(size);
    this.doc.setTextColor(...color);

    const lines: string[] = this.doc.splitTextToSize(content, CONTENT_WIDTH - indent);
    for (const line of lines) {
      if (this.y + lineHeight > BOTTOM) this.newPage();
      this.doc.text(line, MARGIN + indent, this.y + size);
      this.y += lineHeight;
    }
    this.y += after;
  }

  /**
   * Draw an image at its natural size, scaled down to the column width and to
   * whatever height is left on a fresh page, so a tall screenshot is never
   * clipped. Starts a new page when it does not fit below the current block.
   */
  image(img: LoadedImage, opts: { after?: number } = {}) {
    const maxHeight = BOTTOM - MARGIN;
    const scale = Math.min(CONTENT_WIDTH / img.width, maxHeight / img.height, 1);
    const width = img.width * scale;
    const height = img.height * scale;

    if (this.y + height > BOTTOM) this.newPage();
    // Centred, matching the figure layout on the recommendation's own page.
    this.doc.addImage(img.data, img.format, MARGIN + (CONTENT_WIDTH - width) / 2, this.y, width, height);
    this.y += height + (opts.after ?? 8);
  }

  rule() {
    if (this.y + 12 > BOTTOM) this.newPage();
    this.doc.setDrawColor(226, 232, 240);
    this.doc.setLineWidth(0.8);
    this.doc.line(MARGIN, this.y, PAGE.width - MARGIN, this.y);
    this.y += 14;
  }
}

const MUTED: [number, number, number] = [107, 114, 128];

/* ---- Images -------------------------------------------------------------- */

interface LoadedImage {
  /** data: URL, the only form jsPDF accepts without a second network trip. */
  data: string;
  format: "PNG" | "JPEG";
  /** Natural size in points (CSS pixels are 0.75pt at the PDF's 72dpi). */
  width: number;
  height: number;
}

/** Beyond this the re-encode below is wasted detail on a 595pt-wide page. */
const MAX_IMAGE_PX = 1600;

/**
 * Fetch one body image and re-encode it through a canvas.
 *
 * Everything goes through the canvas rather than being embedded as-is: it
 * normalises the formats an editor may upload (WebP, SVG, a CMYK JPEG) down to
 * the two jsPDF handles, and caps the pixel size so a 4000px screenshot does
 * not land whole in the file. Returns null on any failure — a missing image
 * must not cost the reader their whole report.
 */
async function loadImage(src: string): Promise<LoadedImage | null> {
  try {
    const response = await fetch(src, { mode: "cors" });
    if (!response.ok) return null;
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);

    try {
      const el = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error(`Could not decode ${src}`));
        image.src = objectUrl;
      });

      // An SVG with no intrinsic size reports 0 — give it a sensible one.
      const naturalWidth = el.naturalWidth || 1200;
      const naturalHeight = el.naturalHeight || 800;
      const scale = Math.min(MAX_IMAGE_PX / naturalWidth, MAX_IMAGE_PX / naturalHeight, 1);

      const canvas = document.createElement("canvas");
      canvas.width = Math.round(naturalWidth * scale);
      canvas.height = Math.round(naturalHeight * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      // Photos keep their alpha nowhere, but PNG screenshots do — paint white
      // behind them so transparency does not come out black in the PDF.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);

      const jpeg = blob.type === "image/jpeg";
      return {
        data: canvas.toDataURL(jpeg ? "image/jpeg" : "image/png", 0.85),
        format: jpeg ? "JPEG" : "PNG",
        width: naturalWidth * 0.75,
        height: naturalHeight * 0.75,
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
}

/**
 * Fetch every image in every body up front, in parallel, so the page-writing
 * pass below stays synchronous. One entry per URL — the same diagram reused in
 * two recommendations is downloaded once.
 */
async function loadBodyImages(matched: MatchedRecommendation[]): Promise<Map<string, LoadedImage>> {
  const sources = new Set<string>();
  for (const { row } of matched) {
    for (const block of parseBlocks(row.body ?? "")) {
      if (block.type === "image") sources.add(block.src);
    }
  }

  const loaded = new Map<string, LoadedImage>();
  await Promise.all(
    [...sources].map(async (src) => {
      const image = await loadImage(src);
      if (image) loaded.set(src, image);
    }),
  );
  return loaded;
}

/**
 * Write a recommendation's long-form body. The PDF has no rich text of its own,
 * so inline markers are stripped and block structure is carried by size,
 * weight and indentation instead.
 */
function body(cursor: Cursor, source: string, images: Map<string, LoadedImage>) {
  for (const block of parseBlocks(source)) {
    switch (block.type) {
      case "heading":
        cursor.text(stripInline(block.text), {
          size: block.level <= 2 ? 13 : 11.5,
          style: "bold",
          after: 4,
        });
        break;
      case "paragraph":
        cursor.text(stripInline(block.text), { after: 10 });
        break;
      case "quote":
        cursor.text(stripInline(block.text), { style: "italic", color: MUTED, indent: 12 });
        break;
      case "list":
        block.items.forEach((item, i) => {
          const marker = block.ordered ? `${i + 1}.` : "•";
          cursor.text(`${marker} ${stripInline(item)}`, { indent: 12, after: 2 });
        });
        cursor.y += 8;
        break;
      case "rule":
        cursor.rule();
        break;
      case "image": {
        const image = images.get(block.src);
        if (image) {
          cursor.image(image, { after: block.alt ? 4 : 12 });
          // The alt text is the caption on the page; keep it that way here.
          if (block.alt) {
            cursor.text(stripInline(block.alt), { size: 9.5, style: "italic", color: MUTED, after: 12 });
          }
        } else if (block.alt) {
          // The image could not be fetched; its description still carries.
          cursor.text(`[Image: ${stripInline(block.alt)}]`, {
            size: 10,
            style: "italic",
            color: MUTED,
          });
        }
        break;
      }
    }
  }
}

/** e.g. "24. August, 2026" */
function longDate(date: Date): string {
  const month = date.toLocaleDateString("en-US", { month: "long" });
  return `${date.getDate()}. ${month}, ${date.getFullYear()}`;
}

function summaryPage(cursor: Cursor, questions: Question[], answers: Answers) {
  cursor.text("Your process design", { size: 22, style: "bold", after: 4 });
  cursor.text(`produced by delibero on ${longDate(new Date())}`, {
    size: 10,
    color: MUTED,
    after: 18,
  });
  cursor.text("Your answers", { size: 14, style: "bold", after: 8 });
  cursor.rule();

  // `info` questions collect no answer, so they have nothing to summarise.
  for (const question of questions.filter((q) => q.type !== "info")) {
    const given = answers[question.id];
    cursor.text(question.title, { size: 11, style: "bold", after: 2 });

    if (given === undefined) {
      cursor.text("Not answered", { size: 11, color: MUTED, after: 12 });
      continue;
    }

    // A ranked answer is an ordering, so the positions carry meaning — list
    // them numbered rather than running them together on one line.
    const ranked = question.type === "rank" ? answerLabels(question, given) : [];
    if (ranked.length > 0) {
      ranked.forEach((label, i) => {
        cursor.text(`${i + 1}. ${label}`, { size: 11, indent: 12, after: 0 });
      });
      cursor.y += 12;
    } else {
      cursor.text(formatAnswer(question, given), { size: 11, after: 12 });
    }
  }
}

function recommendationPage(
  cursor: Cursor,
  { row, matchedOn }: MatchedRecommendation,
  rank: number,
  images: Map<string, LoadedImage>,
) {
  cursor.breakPage();

  cursor.text(`Recommendation ${rank}`, { size: 10, style: "bold", color: MUTED, after: 4 });
  cursor.text(row.name, { size: 18, style: "bold", after: 10 });
  cursor.rule();
  cursor.text(row.description, { after: 14 });

  if (row.pros) {
    cursor.text("Pros", { size: 12, style: "bold", after: 4 });
    cursor.text(row.pros, { after: 12 });
  }
  if (row.cons) {
    cursor.text("Cons", { size: 12, style: "bold", after: 4 });
    cursor.text(row.cons, { after: 12 });
  }

  if (row.body?.trim()) body(cursor, row.body, images);

  cursor.text(`Because you selected: ${matchedOn}`, { size: 10, style: "italic", color: MUTED });
}

/** Renders the report and hands it to the browser as a download. */
export async function downloadReport(
  questions: Question[],
  answers: Answers,
  matched: MatchedRecommendation[],
) {
  // Both are network work; start them together rather than in sequence.
  const [{ jsPDF: JsPDF }, images] = await Promise.all([
    import("jspdf"),
    loadBodyImages(matched),
  ]);
  const doc = new JsPDF({ unit: "pt", format: "a4" });
  const cursor = new Cursor(doc);

  summaryPage(cursor, questions, answers);
  matched.forEach((m, i) => recommendationPage(cursor, m, i + 1, images));

  if (matched.length === 0) {
    cursor.breakPage();
    cursor.text("No recommendations matched your answers.", { color: MUTED });
  }

  doc.save("deliberation-process-design.pdf");
}
