import { execFileSync } from "node:child_process";

/**
 * Ends a test of the picture where there is no encoder. The gateway sends single images then, and not the video
 * that people get: another way for the picture to come, slower, which a test would take for that one.
 */
export function needsEncoder(): void {
  const ffmpeg = process.env.MIRROR_FFMPEG ?? "ffmpeg";
  try {
    execFileSync(ffmpeg, ["-version"], { stdio: "ignore" });
  } catch {
    throw new Error(`${ffmpeg} does not run here: this tests the picture as a video`);
  }
}
