import { useRef, useState } from "react";
import { renderMarkdown } from "../engine/markdown";
import { IMAGE_EXTENSIONS, uploadBodyImage } from "../lib/repo/images";

interface Props {
  value: string;
  onChange: (value: string) => void;
  rows?: number;
}

/**
 * Markdown editor with a formatting toolbar and a live preview.
 *
 * A plain textarea over Markdown rather than a contentEditable WYSIWYG: the
 * stored value stays readable and diffable, it survives a copy-paste out of
 * Word without importing that document's markup, and the preview renders
 * through the same escaping path as the public page, so what an editor sees is
 * exactly what a visitor gets.
 *
 * Images are the one thing an editor cannot type by hand: the file is uploaded
 * to Appwrite first, and the resulting URL is written back into the body as an
 * ordinary `![alt](url)` line.
 */
/** Stands in until the editor types a caption; also the image's alt text. */
const ALT_PLACEHOLDER = "Describe this image";

export function RichTextEditor({ value, onChange, rows = 12 }: Props) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  /** Wrap or prefix the current selection, then restore focus and selection. */
  function apply(kind: "bold" | "italic" | "h2" | "h3" | "link" | "list" | "quote" | "code") {
    const el = ref.current;
    if (!el) return;

    const { selectionStart: start, selectionEnd: end } = el;
    const selected = value.slice(start, end);
    const before = value.slice(0, start);
    const after = value.slice(end);

    // Line-level marks apply from the start of the selected line.
    const linePrefix = (mark: string) => {
      const lineStart = before.lastIndexOf("\n") + 1;
      const head = value.slice(0, lineStart);
      const rest = value.slice(lineStart);
      const next = `${head}${mark}${rest}`;
      onChange(next);
      queueRestore(start + mark.length, end + mark.length);
    };

    const wrap = (mark: string, placeholder: string) => {
      const text = selected || placeholder;
      const next = `${before}${mark}${text}${mark}${after}`;
      onChange(next);
      queueRestore(start + mark.length, start + mark.length + text.length);
    };

    switch (kind) {
      case "bold":
        return wrap("**", "bold text");
      case "italic":
        return wrap("*", "italic text");
      case "code":
        return wrap("`", "code");
      case "h2":
        return linePrefix("## ");
      case "h3":
        return linePrefix("### ");
      case "list":
        return linePrefix("- ");
      case "quote":
        return linePrefix("> ");
      case "link": {
        const label = selected || "link text";
        const next = `${before}[${label}](https://)${after}`;
        onChange(next);
        // Select the URL so the editor can type straight over it.
        const urlStart = start + label.length + 3;
        return queueRestore(urlStart, urlStart + 8);
      }
    }
  }

  /** Insert Markdown at the caret on its own line, as a block would want. */
  function insertBlock(markdown: string) {
    const el = ref.current;
    const at = el ? el.selectionStart : value.length;
    const before = value.slice(0, at);
    const after = value.slice(at);
    const lead = before && !before.endsWith("\n") ? "\n\n" : "";
    const trail = after.startsWith("\n") ? "\n" : "\n\n";
    const next = `${before}${lead}${markdown}${trail}${after}`;
    onChange(next);
    // Select the alt text so the editor can type a caption straight over it.
    const altStart = before.length + lead.length + 2;
    queueRestore(altStart, altStart + ALT_PLACEHOLDER.length);
  }

  async function upload(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const url = await uploadBodyImage(file);
      // Alt text is also the caption, so it starts as a prompt to write one.
      insertBlock(`![${ALT_PLACEHOLDER}](${url})`);
      setPreview(false);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
      // Clear the input so re-picking the same file fires `change` again.
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function queueRestore(start: number, end: number) {
    // The value change re-renders the textarea, so restore after that commit.
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(start, end);
    });
  }

  return (
    <div className="richtext">
      <div className="richtext-toolbar">
        <button type="button" className="richtext-btn" onClick={() => apply("bold")} title="Bold">
          <strong>B</strong>
        </button>
        <button type="button" className="richtext-btn" onClick={() => apply("italic")} title="Italic">
          <em>I</em>
        </button>
        <span className="richtext-sep" />
        <button type="button" className="richtext-btn" onClick={() => apply("h2")} title="Heading">
          Heading
        </button>
        <button type="button" className="richtext-btn" onClick={() => apply("h3")} title="Subheading">
          Subheading
        </button>
        <span className="richtext-sep" />
        <button type="button" className="richtext-btn" onClick={() => apply("link")} title="Link">
          Link
        </button>
        <button type="button" className="richtext-btn" onClick={() => apply("list")} title="Bullet list">
          List
        </button>
        <button type="button" className="richtext-btn" onClick={() => apply("quote")} title="Quote">
          Quote
        </button>
        <button type="button" className="richtext-btn" onClick={() => apply("code")} title="Code">
          Code
        </button>
        <button
          type="button"
          className="richtext-btn"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title="Upload an image and insert it here"
        >
          {uploading ? "Uploading…" : "Image"}
        </button>
        <button
          type="button"
          className={`richtext-btn richtext-preview-toggle${preview ? " richtext-btn-on" : ""}`}
          onClick={() => setPreview((p) => !p)}
        >
          {preview ? "Edit" : "Preview"}
        </button>
      </div>

      <input
        ref={fileRef}
        type="file"
        className="richtext-file"
        accept={IMAGE_EXTENSIONS.map((e) => `.${e}`).join(",")}
        onChange={(e) => void upload(e.target.files?.[0])}
      />

      {uploadError && <p className="richtext-error">{uploadError}</p>}

      {preview ? (
        <div
          className="richtext-preview rec-body"
          // Safe: renderMarkdown escapes all input and emits a fixed tag set.
          dangerouslySetInnerHTML={{ __html: renderMarkdown(value) || "<p><em>Nothing to preview.</em></p>" }}
        />
      ) : (
        <textarea
          ref={ref}
          className="rec-form-textarea richtext-input"
          value={value}
          rows={rows}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Long-form guidance shown only on this recommendation's own page."
        />
      )}
    </div>
  );
}
