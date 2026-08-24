// Builds the downloadable report: one summary page of the user's answers,
// then one recommendation per page, in the order they are shown on screen.
//
// jsPDF is imported dynamically by the caller so the ~350KB library is fetched
// only when someone actually asks for the report, not on first paint.

import type { jsPDF } from "jspdf";
import type { Answers, MatchedRecommendation, Question } from "../types";
import { answerLabels, formatAnswer } from "./formatAnswer";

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

  rule() {
    if (this.y + 12 > BOTTOM) this.newPage();
    this.doc.setDrawColor(226, 232, 240);
    this.doc.setLineWidth(0.8);
    this.doc.line(MARGIN, this.y, PAGE.width - MARGIN, this.y);
    this.y += 14;
  }
}

const MUTED: [number, number, number] = [107, 114, 128];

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

function recommendationPage(cursor: Cursor, { row, matchedOn }: MatchedRecommendation, rank: number) {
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

  cursor.text(`Because you selected: ${matchedOn}`, { size: 10, style: "italic", color: MUTED });
}

/** Renders the report and hands it to the browser as a download. */
export async function downloadReport(
  questions: Question[],
  answers: Answers,
  matched: MatchedRecommendation[],
) {
  const { jsPDF: JsPDF } = await import("jspdf");
  const doc = new JsPDF({ unit: "pt", format: "a4" });
  const cursor = new Cursor(doc);

  summaryPage(cursor, questions, answers);
  matched.forEach((m, i) => recommendationPage(cursor, m, i + 1));

  if (matched.length === 0) {
    cursor.breakPage();
    cursor.text("No recommendations matched your answers.", { color: MUTED });
  }

  doc.save("deliberation-process-design.pdf");
}
