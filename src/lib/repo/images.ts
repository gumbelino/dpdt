// Images embedded in recommendation bodies.
//
// Editors upload a file rather than pasting a URL: a link to someone's Drive or
// a conference site rots, and the PDF report has to be able to fetch the bytes
// back. Uploads land in a public-read Appwrite bucket, and the editor gets a
// plain `![alt](url)` line to place wherever they want in the body — so the
// stored value stays the same readable Markdown as everything else.

import { storage, BUCKETS, ID, Query, isAppwriteConfigured } from "../appwrite";

/** What the bucket accepts, mirrored from scripts/setup-appwrite.mjs. */
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg"];

/** Appwrite Cloud's own per-file ceiling on the free plan. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function extensionOf(file: File): string {
  return file.name.split(".").pop()?.toLowerCase() ?? "";
}

/**
 * Upload one image and return the URL to embed. Throws with a message meant for
 * an editor to read, since this runs behind a button in the body editor.
 */
export async function uploadBodyImage(file: File): Promise<string> {
  if (!isAppwriteConfigured) {
    throw new Error("Appwrite is not configured, so images cannot be uploaded.");
  }
  if (!IMAGE_EXTENSIONS.includes(extensionOf(file))) {
    throw new Error(`“${file.name}” is not an image (${IMAGE_EXTENSIONS.join(", ")}).`);
  }
  if (file.size > MAX_IMAGE_BYTES) {
    const mb = (file.size / 1024 / 1024).toFixed(1);
    throw new Error(`“${file.name}” is ${mb} MB — the limit is 5 MB. Resize it and retry.`);
  }

  const uploaded = await storage.createFile({
    bucketId: BUCKETS.recImages,
    fileId: ID.unique(),
    file,
  });

  // A view URL, not a download one: browsers render it inline, and the PDF
  // builder can fetch it without a Content-Disposition attachment header.
  return storage.getFileView({ bucketId: BUCKETS.recImages, fileId: uploaded.$id });
}

/* ---- Usage --------------------------------------------------------------- */

/**
 * How much room the plan allows. Appwrite exposes no per-bucket quota and no
 * client API for the plan's own limit, so it is configured rather than read —
 * the default is Appwrite Cloud's free-plan allowance. Raise it here (or in
 * `.env.local`) when the plan changes.
 */
const STORAGE_QUOTA_BYTES =
  Number(import.meta.env.VITE_APPWRITE_STORAGE_QUOTA_MB ?? 2048) * 1024 * 1024;

/** Stop after this many pages — a usage figure is not worth a long crawl. */
const MAX_PAGES = 20;
const PAGE_SIZE = 100;

export interface BucketUsage {
  /** Bytes held by the files listed. */
  used: number;
  quota: number;
  files: number;
  /** True when the crawl hit MAX_PAGES, so `used` is a floor, not a total. */
  partial: boolean;
}

/**
 * Total the sizes of everything in the image bucket.
 *
 * Listing is the only way to get this from a browser: Appwrite's usage APIs are
 * server-side. Bucket read is public, so this works for any editor, and the
 * paging keeps one very large bucket from turning into an unbounded crawl.
 */
export async function bucketUsage(): Promise<BucketUsage> {
  let used = 0;
  let files = 0;
  let cursor: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const queries = [Query.limit(PAGE_SIZE), ...(cursor ? [Query.cursorAfter(cursor)] : [])];
    const { files: batch } = await storage.listFiles({
      bucketId: BUCKETS.recImages,
      queries,
    });

    for (const file of batch) used += file.sizeOriginal;
    files += batch.length;

    if (batch.length < PAGE_SIZE) {
      return { used, quota: STORAGE_QUOTA_BYTES, files, partial: false };
    }
    cursor = batch[batch.length - 1].$id;
  }

  return { used, quota: STORAGE_QUOTA_BYTES, files, partial: true };
}

/** "820 KB", "4.2 MB", "2 GB" — short enough to sit inline in a toolbar. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  // One decimal only where it says something: 4.2 MB, but 820 KB and 2 GB.
  const rounded = value >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1);
  return `${rounded} ${units[unit]}`;
}
