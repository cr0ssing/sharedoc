import { LIMITS } from "@sharedoc/shared";

/** Larger files are not even opened (a phone photo is a few MB; this is far beyond). */
const MAX_INPUT_BYTES = 50 * 1024 * 1024;

/**
 * An image of the user's own, made ready to upload: decoded (anything that does not decode is not an
 * image), scaled to at most `maxSide` px, flattened onto white and encoded as a JPEG of at most
 * `LIMITS.maxImageUploadBytes`. Null when it cannot be used.
 */
export async function prepareImage(
  file: Blob,
  maxSide: number = LIMITS.maxImageSide,
): Promise<{ blob: Blob; width: number; height: number } | null> {
  if (file.size === 0 || file.size > MAX_INPUT_BYTES) return null;
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return null;
  }
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * k));
  canvas.height = Math.max(1, Math.round(bmp.height * k));
  const g = canvas.getContext("2d");
  if (!g) {
    bmp.close();
    return null;
  }
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  for (const q of [0.85, 0.72, 0.6, 0.45]) {
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", q));
    if (blob && blob.type === "image/jpeg" && blob.size <= LIMITS.maxImageUploadBytes)
      return { blob, width: canvas.width, height: canvas.height };
  }
  return null;
}

/** The image files in a paste or a drop. */
export function imageFiles(data: DataTransfer | null): File[] {
  return data ? Array.from(data.files).filter((f) => f.type.startsWith("image/")) : [];
}
