import { assert, describe, it } from "@effect/vitest";

import { avatarFormatForExtension, parseStoredIcon, sniffAvatarImage } from "./IdentityIcon.ts";

const png = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
};

const jpeg = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(16);
  bytes.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0);
  new DataView(bytes.buffer).setUint16(7, height);
  new DataView(bytes.buffer).setUint16(9, width);
  return bytes;
};

const webp = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(32);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8);
  const setUint24LE = (offset: number, value: number) => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >> 8) & 0xff;
    bytes[offset + 2] = (value >> 16) & 0xff;
  };
  setUint24LE(24, width - 1);
  setUint24LE(27, height - 1);
  return bytes;
};

describe("sniffAvatarImage", () => {
  it("accepts PNG, JPEG, and WebP by magic bytes", () => {
    assert.deepEqual(sniffAvatarImage(png(256, 256)), {
      extension: "png",
      mimeType: "image/png",
    });
    assert.deepEqual(sniffAvatarImage(jpeg(128, 64)), {
      extension: "jpg",
      mimeType: "image/jpeg",
    });
    assert.deepEqual(sniffAvatarImage(webp(512, 512)), {
      extension: "webp",
      mimeType: "image/webp",
    });
  });

  it("rejects SVG and disguised text, whatever the client claims", () => {
    assert.isNull(
      sniffAvatarImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    );
    assert.isNull(sniffAvatarImage(new TextEncoder().encode("not an image at all")));
    assert.isNull(sniffAvatarImage(new Uint8Array(0)));
  });

  it("rejects corrupt headers and out-of-range dimensions", () => {
    assert.isNull(
      sniffAvatarImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])),
    );
    assert.isNull(sniffAvatarImage(png(4096, 32)));
    assert.isNull(sniffAvatarImage(webp(2049, 32)));
    assert.isNull(sniffAvatarImage(new Uint8Array(512 * 1024 + 1)));
  });
});

describe("stored icons", () => {
  it("decodes known icons and silently unset ones from the future or with damage", () => {
    assert.deepEqual(parseStoredIcon(null), null);
    assert.deepEqual(parseStoredIcon('{"kind":"emoji","emoji":"🦊"}'), {
      kind: "emoji",
      emoji: "🦊",
    });
    assert.equal(parseStoredIcon('{"kind":"from-the-future"}'), null);
    assert.equal(parseStoredIcon("{not json"), null);
  });
});

describe("avatarFormatForExtension", () => {
  it("maps only the whitelisted file types", () => {
    assert.equal(avatarFormatForExtension("png")?.mimeType, "image/png");
    assert.equal(avatarFormatForExtension(".jpg".slice(1))?.extension, "jpg");
    assert.equal(avatarFormatForExtension("webp")?.mimeType, "image/webp");
    assert.equal(avatarFormatForExtension("svg"), null);
    assert.equal(avatarFormatForExtension("gif"), null);
  });
});
