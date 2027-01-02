/**
 * The Home Screen app: its manifest and icons, drawn here as PNGs (no image
 * files to keep in step, no library). Installing it opens the board in its
 * own window; there is no service worker, so nothing is cached offline and
 * every page is still fetched fresh behind the sign-in.
 */
import { deflateSync } from "node:zlib";

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** The mark: the studio's red disc with a white specular highlight, on the board's dark background. Full-bleed, so it also works masked. */
export function iconPng(size: number): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = size / 2, cy = size / 2, r = size * 0.34;
  const hx = cx - r * 0.35, hy = cy - r * 0.35, hr = r * 0.28;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const dh = Math.hypot(x + 0.5 - hx, y + 0.5 - hy);
      // Dark background, red disc (soft 1px edge), white highlight.
      let [R, G, B] = [0x0b, 0x0b, 0x0d];
      const disc = Math.max(0, Math.min(1, r - d + 0.5));
      R = R + (0xd2 - R) * disc; G = G + (0x1b - G) * disc; B = B + (0x20 - B) * disc;
      const hi = Math.max(0, Math.min(1, hr - dh + 0.5));
      R = R + (0xff - R) * hi; G = G + (0xff - G) * hi; B = B + (0xff - B) * hi;
      raw[o] = Math.round(R); raw[o + 1] = Math.round(G); raw[o + 2] = Math.round(B); raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export const MANIFEST = {
  name: "Specular HQ",
  short_name: "Specular",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#0B0B0D",
  theme_color: "#0B0B0D",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
};

const cache = new Map<number, Buffer>();
export const icon = (size: 180 | 192 | 512): Buffer => cache.get(size) ?? (cache.set(size, iconPng(size)), cache.get(size)!);
