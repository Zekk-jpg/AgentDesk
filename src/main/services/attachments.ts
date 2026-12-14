import type { ImageMime } from '../../shared/domain';
import { UserError } from './errors';

export const MAX_IMAGES_PER_MESSAGE = 4;
/** What the major vision APIs accept per image. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;

export interface ImageInput {
  name: string;
  data: Uint8Array;
}

/** The image type, read from the file's first bytes (the name or a claimed type can be wrong). */
export function sniffImage(data: Uint8Array): ImageMime | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  const ascii = (from: number, to: number) => String.fromCharCode(...data.subarray(from, to));
  if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Checks the images a person attached; returns them with their real types. */
export function checkImages(images: ImageInput[]): { name: string; mime: ImageMime; data: Uint8Array }[] {
  if (images.length > MAX_IMAGES_PER_MESSAGE) throw new UserError(`Attach at most ${MAX_IMAGES_PER_MESSAGE} images to a message.`);
  return images.map((image) => {
    const name = image.name.replace(/[\\/\r\n\t]/g, ' ').trim().slice(0, MAX_NAME_LENGTH) || 'image';
    if (image.data.byteLength > MAX_IMAGE_BYTES) {
      throw new UserError(`${name} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Use a smaller image.`);
    }
    const mime = sniffImage(image.data);
    if (!mime) throw new UserError(`${name} is not a PNG, JPEG, GIF or WebP image.`);
    return { name, mime, data: image.data };
  });
}
