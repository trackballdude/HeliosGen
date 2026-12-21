/**
 * POST /api/trim-video
 * Body: { videoUrl: string, startTime: number, endTime: number }
 * Downloads the video, trims it with ffmpeg, uploads result to R2.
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

export const maxDuration = 120;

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
    const { videoUrl, startTime, endTime } = await req.json();

    if (!videoUrl || startTime === undefined || endTime === undefined) {
      return NextResponse.json({ error: "videoUrl, startTime and endTime are required" }, { status: 400 });
    }
    if (endTime <= startTime) {
      return NextResponse.json({ error: "endTime must be greater than startTime" }, { status: 400 });
    }

    // Download the video
    const videoBuffer = await downloadVideo(videoUrl);

    // Write to temp files
    const tmpDir  = await mkdtemp(join(tmpdir(), "trim-"));
    inputPath  = join(tmpDir, "input.mp4");
    outputPath = join(tmpDir, "output.mp4");
    await writeFile(inputPath, videoBuffer);

    // Trim with ffmpeg: -ss before -i = fast seek; -t = duration; -c copy = no re-encode
    await execFileAsync("ffmpeg", [
      "-protocol_whitelist", "file",
      "-ss", String(startTime),
      "-i",  inputPath,
      "-t",  String(endTime - startTime),
      "-c",  "copy",
      "-avoid_negative_ts", "1",
      "-y",
      outputPath,
    ]);

    const outputBuffer = await readFile(outputPath);
    const cdnUrl = await uploadBuffer(outputBuffer, "video/mp4", "references");

    return NextResponse.json({ cdnUrl });
  } catch (e: unknown) {
    return failure(e, "trim-video");
  } finally {
    // Cleanup temp files
    await Promise.all([
      inputPath  ? unlink(inputPath).catch(() => {})  : Promise.resolve(),
      outputPath ? unlink(outputPath).catch(() => {}) : Promise.resolve(),
    ]);
  }
}
