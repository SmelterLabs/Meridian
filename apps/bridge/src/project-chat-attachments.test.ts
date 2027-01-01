import { describe, expect, it } from "vitest";
import { imageTypeOf } from "../../../shared/image-type.js";
import { parseChatAttachments } from "./project-chat.js";

const HEADS: Record<string, Buffer[]> = {
  "image/png": [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  "image/jpeg": [Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
  "image/gif": [Buffer.from("GIF87a"), Buffer.from("GIF89a")],
  "image/webp": [Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")])],
};
const file = (mediaType: string, bytes: Buffer, name = "shot.png") => ({ name, mediaType, base64: bytes.toString("base64") });
const refusal = (attachment: object) => {
  try { parseChatAttachments([attachment]); } catch (error) { return error; }
  return undefined;
};

describe("the contents of a picture sent to a chat", () => {
  it.each(Object.entries(HEADS))("takes a real %s, and refuses its bytes under any other image type", (type, heads) => {
    for (const head of heads) {
      const bytes = Buffer.concat([head, Buffer.alloc(40, 7)]);
      expect(imageTypeOf(bytes)).toBe(type);
      expect(parseChatAttachments([file(type, bytes)])).toEqual([file(type, bytes)]);
      for (const other of Object.keys(HEADS).filter((name) => name !== type)) {
        expect(refusal(file(other, bytes)), `${type} as ${other}`).toMatchObject({ status: 400, message: expect.stringContaining(`"shot.png" was sent as ${other}`) });
      }
    }
  });

  it.each([
    ["a web page", Buffer.from("<!doctype html><script>alert(1)</script>")],
    ["plain text", Buffer.from("just some words, no picture")],
    ["an SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ["a PNG that is cut off in its first bytes", HEADS["image/png"]![0]!.subarray(0, 7)],
    ["a PNG with something in front of it", Buffer.concat([Buffer.from(" "), HEADS["image/png"]![0]!])],
  ])("refuses %s sent as any image type", (_what, bytes) => {
    for (const type of Object.keys(HEADS)) expect(refusal(file(type, bytes)), type).toMatchObject({ status: 400 });
  });

  it("refuses a RIFF file that is not a WebP", () => {
    expect(refusal(file("image/webp", Buffer.from("RIFF\x24\0\0\0WAVEfmt ")))).toMatchObject({ status: 400 });
  });

  it("does not look into files that are not sent as images", () => {
    const page = file("text/html", Buffer.from("<!doctype html>"), "page.html");
    expect(parseChatAttachments([page])).toEqual([page]);
  });
});
