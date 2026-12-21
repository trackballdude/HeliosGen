/**
 * POST /api/extract-frame
 * Body: { videoUrl: string, timeSeconds?: number, lastFrame?: boolean }
 * Extracts a single JPEG frame from a video using ffmpeg and uploads to R2.
 * Returns: { cdnUrl: string }
 */
import { NextRequest, NextResponse } from "next/server";
import { uploadBuffer } from "@/lib/r2";
import { requireUser } from "@/lib/requireUser";
import { NotMediaError, requireMedia } from "@/lib/mediaSniff";
import { UnsafeUrlError, safeFetchBuffer } from "@/lib/net/safeFetch";
import { writeFile, readFile, unlink, mkdtemp } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export const maxDuration = 60;

/**
 * Download the video to work on. Private network addresses are refused, and
 * the bytes must really be a video, so ffmpeg never sees a playlist or other
 * file that could make it open further URLs or local files.
 */
async function downloadVideo(videoUrl: unknown): Promise<Buffer> {
  if (typeof videoUrl !== "string") throw new UnsafeUrlError("videoUrl must be a string");
  const { buf } = await safeFetchBuffer(videoUrl, { maxBytes: 200 * 1024 * 1024, timeoutMs: 60_000 });
  if (requireMedia(buf).kind !== "video") throw new NotMediaError("That link isn't a video");
  return buf;
}

function failure(e: unknown, route: string) {
  if (e instanceof NotMediaError) return NextResponse.json({ error: e.message }, { status: 415 });
  if (e instanceof UnsafeUrlError) return NextResponse.json({ error: e.message }, { status: 400 });
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[${route}] error:`, msg);
  return NextResponse.json({ error: msg }, { status: 500 });
}

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (auth instanceof NextResponse) return auth;

  let inputPath: string | null  = null;
  let outputPath: string | null = null;

  try {
    const { videoUrl, timeSeconds = 0, lastFrame = false } = await req.json();

    if (!videoUrl) {
      return NextResponse.json({ error: "videoUrl is required" }, { status: 400 });
    }

    const videoBuffer = await downloadVideo(videoUrl);

    const tmpDir  = await mkdtemp(join(tmpdir(), "frame-"));
    inputPath  = join(tmpDir, "input.mp4");
    outputPath = join(tmpDir, "frame.jpg");
    await writeFile(inputPath, videoBuffer);

    const { stdout: probeOut } = await execFileAsync("ffprobe", [
      "-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "csv=p=0", inputPath,
    ]);
    const dur = parseFloat(probeOut.trim());
    const safeDur = isNaN(dur) ? undefined : dur;

    let ffmpegArgs: string[];
    if (lastFrame) {
      const seekTime = safeDur !== undefined ? Math.max(0, safeDur - 0.1) : 0;
      ffmpegArgs = ["-protocol_whitelist", "file", "-ss", String(seekTime), "-i", inputPath, "-frames:v", "1", "-q:v", "2", "-y", outputPath];
    } else {
      // Clamp to 0.1s before the video end so ffmpeg always finds a frame to encode.
      const clampedTime = safeDur !== undefined
        ? Math.min(Math.max(0, timeSeconds), Math.max(0, safeDur - 0.1))
        : Math.max(0, timeSeconds);
      ffmpegArgs = ["-protocol_whitelist", "file", "-ss", String(clampedTime), "-i", inputPath, "-frames:v", "1", "-q:v", "2", "-y", outputPath];
    }

    await execFileAsync("ffmpeg", ffmpegArgs);

    const frameBuffer = await readFile(outputPath);
    const cdnUrl = await uploadBuffer(frameBuffer, "image/jpeg", "references");

    return NextResponse.json({ cdnUrl });
  } catch (e: unknown) {
    return failure(e, "extract-frame");
  } finally {
    await Promise.all([
      inputPath  ? unlink(inputPath).catch(() => {})  : Promise.resolve(),
      outputPath ? unlink(outputPath).catch(() => {}) : Promise.resolve(),
    ]);
  }
}
