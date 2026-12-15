import { encode } from "jpeg-js";

export const EXIF_MARK = "GPS 52.09 5.12";

export function jpeg(width: number, height: number, { exif = false, quality = 90 } = {}): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 255) / width;
      data[i + 1] = (y * 255) / height;
      data[i + 2] = ((x ^ y) & 0xff);
      data[i + 3] = 255;
    }
  }
  const made = encode({ width, height, data }, quality).data;
  if (!exif) return made;
  const body = Buffer.from(`Exif\0\0${EXIF_MARK}`);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  return Buffer.concat([made.subarray(0, 2), app1, made.subarray(2)]);
}
