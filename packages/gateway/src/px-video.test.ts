import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  createFlvReader,
  createJpegReader,
  ffmpegArguments,
  ffmpegGrabArguments,
  multipartFrame,
} from "./px-video";

it.each([1, 17, 4096])("reads complete JPEG frames across %i-byte pipe chunks", (size) => {
  const onFrame = vi.fn();
  const read = createJpegReader(onFrame);
  const frames = [Buffer.from([255, 216, 1, 255, 217]), Buffer.from([255, 216, 2, 3, 255, 217])];
  const stream = Buffer.concat(frames.map(multipartFrame));
  for (let i = 0; i < stream.length; i += size) read(stream.subarray(i, i + size));
  expect(onFrame.mock.calls.map(([frame]) => frame)).toEqual(frames);
});

const tag = (type: number, body: Buffer) => {
  const header = Buffer.alloc(11);
  header[0] = type;
  header.writeUIntBE(body.length, 1, 3);
  return Buffer.concat([header, body, Buffer.alloc(4)]);
};
const video = (frameType: number, packetType: number, payload: number[]) =>
  tag(9, Buffer.from([(frameType << 4) | 7, packetType, 0, 0, 0, ...payload]));
const avcC = [1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, 0];

describe("FLV reader", () => {
  const read = () => {
    const events = { onConfig: vi.fn(), onChunk: vi.fn() };
    return { events, feed: createFlvReader(events) };
  };
  const stream = Buffer.concat([
    Buffer.from("FLV\x01\x01\0\0\0\x09\0\0\0\0", "latin1"),
    tag(18, Buffer.from("metadata")),
    video(1, 0, avcC),
    video(1, 1, [0, 0, 0, 1, 0x65]),
    video(2, 1, [0, 0, 0, 1, 0x41, 9]),
  ]);

  it("reports the codec and one chunk per frame, marking keyframes", () => {
    const { events, feed } = read();
    feed(stream);
    expect(events.onConfig).toHaveBeenCalledWith({
      codec: "avc1.64001f",
      description: Buffer.from(avcC),
    });
    expect(events.onChunk.mock.calls.map(([data, key]) => [data.length, key])).toEqual([
      [5, true],
      [6, false],
    ]);
  });

  it("emits a frame as soon as it is complete, without waiting for the next", () => {
    const { events, feed } = read();
    feed(stream.subarray(0, stream.length - 1));
    expect(events.onChunk).toHaveBeenCalledTimes(1);
    feed(stream.subarray(stream.length - 1));
    expect(events.onChunk).toHaveBeenCalledTimes(2);
  });

  it("waits for a tag that arrives in pieces", () => {
    const { events, feed } = read();
    for (let at = 0; at < stream.length; at += 5) feed(stream.subarray(at, at + 5));
    expect(events.onChunk).toHaveBeenCalledTimes(2);
  });

  it("rejects something else instead of waiting forever", () => {
    const { feed } = read();
    expect(() => feed(Buffer.alloc(16))).toThrow("FLV");
  });
});

describe("multipart frames", () => {
  it("state the length of the JPEG they carry", () => {
    expect(multipartFrame(Buffer.from("abc")).toString()).toBe(
      "--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: 3\r\n\r\nabc\r\n",
    );
  });
});

describe("ffmpeg arguments", () => {
  it("emit frames without reordering, at the requested quality", () => {
    const args = ffmpegArguments(18).join(" ");
    expect(args).toContain("-crf 18");
    expect(args).toContain("-f mpjpeg");
    expect(args).toContain("-f flv");
    expect(args).toContain("-bf 0");
  });
});

describe("ffmpegGrabArguments", () => {
  it("reads its strip of the display without the pointer, and skips unchanged pictures", () => {
    const args = ffmpegGrabArguments(16, { left: 1280, width: 2160, height: 1350 }, ":99").join(
      " ",
    );
    expect(args).toContain("-f x11grab -draw_mouse 0 -framerate 24");
    expect(args).toContain("-video_size 2160x1350 -i :99+1280,0");
    expect(args).toContain("mpdecimate=hi=0:lo=0:frac=0:max=0");
    expect(args).toContain("out_color_matrix=bt709");
    expect(args).toContain("-crf 16");
  });
});

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** The paper's colour as a decoder gives it, from what the encoder made of a page of nothing else. */
function paperShown(paper: readonly [number, number, number], fullColour: boolean): number[] {
  const side = 64;
  const [red, green, blue] = paper;
  const grab = ffmpegGrabArguments(16, { left: 0, width: side, height: side, fullColour }, ":0");
  const raw = ["-f", "rawvideo", "-video_size", `${side}x${side}`];
  const encoded = spawnSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      ...raw,
      "-pix_fmt",
      "bgr0",
      "-i",
      "-",
      ...grab.slice(grab.indexOf("-vf")),
    ],
    { input: Buffer.alloc(side * side * 4, Buffer.from([blue, green, red, 0])) },
  ).stdout;
  const planes = spawnSync(
    "ffmpeg",
    ["-loglevel", "error", "-i", "-", "-f", "rawvideo", "-pix_fmt", "yuv444p", "-"],
    { input: encoded },
  ).stdout;
  const at = (plane: number) => planes[plane * side * side + (side * side) / 2 + side / 2]!;
  const light = ((at(0) - 16) * 255) / 219;
  const [u, v] = [1, 2].map((plane) => ((at(plane) - 128) * 255) / 224) as [number, number];
  return [light + 1.5748 * v, light - 0.1873 * u - 0.4681 * v, light + 1.8556 * u].map(Math.round);
}

describe.skipIf(!ffmpeg)("a page's paper, encoded", () => {
  it.each([
    ["claude.ai's light", [250, 249, 245]],
    ["claude.ai's dark", [38, 38, 36]],
    ["white", [255, 255, 255]],
  ] as const)("%s one keeps its colour", (_, paper) => {
    for (const fullColour of [false, true]) {
      const shown = paperShown(paper, fullColour);
      // A cream whose red comes out below its green is a green one.
      if (paper[0] > paper[1]) expect(shown[0]).toBeGreaterThan(shown[1]!);
      for (const [i, value] of shown.entries())
        expect(Math.abs(value - paper[i]!)).toBeLessThanOrEqual(1);
    }
  });
});

describe.skipIf(!ffmpeg)("a colour for each pixel", () => {
  it("is the profile that the viewer tries before it asks for it", () => {
    const region = { left: 0, width: 64, height: 64, fullColour: true };
    const grab = ffmpegGrabArguments(16, region, ":0");
    const page = ["-f", "lavfi", "-i", "color=red:s=64x64:d=0.1"];
    const { stdout } = spawnSync("ffmpeg", [
      "-loglevel",
      "error",
      ...page,
      ...grab.slice(grab.indexOf("-vf")),
    ]);
    const onConfig = vi.fn();
    createFlvReader({ onConfig, onChunk() {} })(stdout);
    expect(onConfig.mock.calls[0]![0].codec).toMatch(/^avc1\.f4/);
  });
});

describe.skipIf(!ffmpeg)("a page that scrolls, encoded", () => {
  it("costs a small part of the page, however far it went between two pictures", () => {
    // Every pixel black or white by chance; each picture shows it 90 rows further down.
    const page = [
      "nullsrc=s=640x2560:r=1:d=1",
      "geq=lum='255*gt(random(1),0.5)':cb=128:cr=128",
      "loop=20:1:0,setpts=N/24/TB,crop=640:720:0:n*90,trim=end_frame=16",
    ].join(",");
    const options = ffmpegGrabArguments(16, { left: 0, width: 640, height: 720 }, ":0");
    const { stdout } = spawnSync(
      "ffmpeg",
      ["-loglevel", "error", "-f", "lavfi", "-i", page, ...options.slice(options.indexOf("-vf"))],
      { maxBuffer: 1 << 28 },
    );
    const sizes: { bytes: number; key: boolean }[] = [];
    createFlvReader({
      onConfig() {},
      onChunk: (data, key) => void sizes.push({ bytes: data.length, key }),
    })(stdout);
    expect(sizes.map(({ key }) => key)).toEqual([true, ...Array<boolean>(15).fill(false)]);
    const moved = sizes.slice(1).reduce((sum, { bytes }) => sum + bytes, 0) / 15;
    // An eighth of the page is new in each.
    expect(moved).toBeLessThan(sizes[0]!.bytes * 0.3);
  });
});
