import { writeFile, readFile, unlink, mkdtemp } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import sharp from "sharp";

const execFileAsync = promisify(execFile);
let warnedMissingFfmpeg = false;

/** Strip EXIF/IPTC/XMP (images) or metadata tags (video) from a buffer before storage. */
export async function stripMetadata(buffer: Buffer, contentType: string): Promise<Buffer> {
  if (contentType.startsWith("image/")) {
    return sharp(buffer).toBuffer();
  }
  if (contentType.startsWith("video/")) {
    const extension = contentType.includes("webm") ? "webm" : "mp4";
    const tmpDir = await mkdtemp(join(tmpdir(), "strip-meta-"));
    const inputPath  = join(tmpDir, `input.${extension}`);
    const outputPath = join(tmpDir, `output.${extension}`);
    try {
      await writeFile(inputPath, buffer);
      await execFileAsync("ffmpeg", [
        "-i", inputPath,
        "-map_metadata", "-1",
        "-c", "copy",
        "-y", outputPath,
      ]);
      return await readFile(outputPath);
    } catch (err) {
      // ffmpeg isn't installed on this host (e.g. the desktop app doesn't bundle it).
      // Don't block the upload over metadata stripping — store the original bytes.
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT" && e.syscall === "spawn ffmpeg") {
        if (!warnedMissingFfmpeg) {
          warnedMissingFfmpeg = true;
          console.warn("[mediaMetadata] ffmpeg not found on PATH — video metadata will not be stripped");
        }
        return buffer;
      }
      throw err;
    } finally {
      await Promise.all([
        unlink(inputPath).catch(() => {}),
        unlink(outputPath).catch(() => {}),
      ]);
    }
  }
  return buffer;
}
