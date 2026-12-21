/**
 * What may be stored on the public CDN: images, videos and audio, recognised
 * from the file's own bytes. The name, the declared Content-Type and the
 * uploader's claims are ignored, so an HTML page or SVG (which a browser would
 * run as a page on our domain) can't be stored by calling it "image/png".
 */
export type MediaKind = "image" | "video" | "audio";

export interface SniffedMedia {
  kind: MediaKind;
  mimeType: string;
}

export class NotMediaError extends Error {
  constructor(message = "Only image, video and audio files can be stored") {
    super(message);
    this.name = "NotMediaError";
  }
}

export function sniffMedia(buf: Uint8Array): SniffedMedia | null {
  if (buf.length < 12) return null;
  const at = (i: number, bytes: number[]) => bytes.every((b, j) => buf[i + j] === b);
  const ascii = (i: number, s: string) => at(i, [...s].map((c) => c.charCodeAt(0)));

  // Images
  if (at(0, [0xff, 0xd8, 0xff])) return { kind: "image", mimeType: "image/jpeg" };
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mimeType: "image/png" };
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return { kind: "image", mimeType: "image/gif" };
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return { kind: "image", mimeType: "image/webp" };
  if (ascii(0, "BM") && buf.length > 26) return { kind: "image", mimeType: "image/bmp" };
  if (at(0, [0x49, 0x49, 0x2a, 0x00]) || at(0, [0x4d, 0x4d, 0x00, 0x2a])) return { kind: "image", mimeType: "image/tiff" };

  // ISO media (MP4, MOV, M4A, AVIF, HEIC): "ftyp" box, brand decides.
  if (ascii(4, "ftyp")) {
    const brand = String.fromCharCode(...buf.slice(8, 12));
    if (/^(avif|avis)$/.test(brand)) return { kind: "image", mimeType: "image/avif" };
    if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return { kind: "image", mimeType: "image/heic" };
    if (/^(M4A |M4B |F4A )$/.test(brand)) return { kind: "audio", mimeType: "audio/mp4" };
    if (brand === "qt  ") return { kind: "video", mimeType: "video/quicktime" };
    return { kind: "video", mimeType: "video/mp4" };
  }

  // Video
  if (at(0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const head = String.fromCharCode(...buf.slice(0, Math.min(buf.length, 64)));
    return head.includes("webm") ? { kind: "video", mimeType: "video/webm" } : { kind: "video", mimeType: "video/x-matroska" };
  }
  if (ascii(0, "RIFF") && ascii(8, "AVI ")) return { kind: "video", mimeType: "video/x-msvideo" };

  // Audio
  if (ascii(0, "RIFF") && ascii(8, "WAVE")) return { kind: "audio", mimeType: "audio/wav" };
  if (ascii(0, "ID3")) return { kind: "audio", mimeType: "audio/mpeg" };
  if (ascii(0, "OggS")) return { kind: "audio", mimeType: "audio/ogg" };
  if (ascii(0, "fLaC")) return { kind: "audio", mimeType: "audio/flac" };
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return { kind: "audio", mimeType: "audio/aac" }; // ADTS
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return { kind: "audio", mimeType: "audio/mpeg" }; // MPEG frame

  return null;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
  "image/tiff": "tiff", "image/avif": "avif", "image/heic": "heic",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/x-msvideo": "avi",
  "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/flac": "flac", "audio/aac": "aac",
};

/** File extension for a type returned by sniffMedia. */
export function extensionFor(mimeType: string): string {
  return EXTENSIONS[mimeType] ?? "bin";
}

/** Storage folders the server writes to; anything else is stored under "uploads". */
const FOLDERS = new Set(["uploads", "references", "frames", "generations", "generated", "images", "videos"]);

export function storageFolder(folder: string | undefined): string {
  return folder && FOLDERS.has(folder) ? folder : "uploads";
}

/** Check a buffer is media before storing it; returns its real type. */
export function requireMedia(buffer: Uint8Array): SniffedMedia {
  const media = sniffMedia(buffer.subarray(0, 64));
  if (!media) throw new NotMediaError();
  return media;
}
