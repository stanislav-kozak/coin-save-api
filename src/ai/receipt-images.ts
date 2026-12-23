import { HttpStatus } from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import { ERROR_CODES } from '../common/constants/error-codes';

/** Photos one assistant message may carry (receipts, screenshots). */
export const MAX_IMAGES = 3;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * multer options for the assistant's message endpoints: kept in memory
 * (never written to disk or stored; they only go to the model), at most
 * MAX_IMAGES files of MAX_IMAGE_BYTES (larger: 413).
 */
export const IMAGE_UPLOAD_OPTIONS = {
  limits: { files: MAX_IMAGES, fileSize: MAX_IMAGE_BYTES, fields: 10 },
};

/** The part of a multer file used here. */
export interface UploadedImage {
  buffer: Buffer;
  size: number;
}

export interface MessageImage {
  data: Uint8Array;
  mediaType: string;
}

/**
 * Checks each upload by its bytes (the declared type is the client's
 * word) and keeps the formats every provider reads: JPEG, PNG, WebP, GIF.
 * HEIC (iPhone) has to be converted to JPEG by the client.
 */
export function toMessageImages(
  files: UploadedImage[] | undefined,
): MessageImage[] {
  return (files ?? []).map((file) => {
    const mediaType = sniffImageType(file.buffer);
    if (!mediaType) {
      throw new AppException(
        ERROR_CODES.AI_IMAGE_UNSUPPORTED,
        HttpStatus.BAD_REQUEST,
        'Images must be JPEG, PNG, WebP or GIF',
      );
    }
    return { data: new Uint8Array(file.buffer), mediaType };
  });
}

export function sniffImageType(bytes: Uint8Array): string | null {
  const starts = (sig: number[], at = 0) =>
    bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  if (starts([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  // RIFF....WEBP
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  return null;
}
