import { AppException } from '../common/exceptions/app.exception';
import { sniffImageType, toMessageImages } from './receipt-images';

describe('sniffImageType', () => {
  it('knows the formats by their bytes, not by name', () => {
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      'image/jpeg',
    );
    expect(
      sniffImageType(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
      ),
    ).toBe('image/png');
    expect(sniffImageType(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe(
      'image/webp',
    );
    // HEIC, PDF, text: no.
    expect(sniffImageType(Buffer.from('\0\0\0\x18ftypheic'))).toBeNull();
    expect(sniffImageType(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(sniffImageType(Buffer.from(''))).toBeNull();
  });

  it('refuses a file that is not an image', () => {
    let error: unknown;
    try {
      toMessageImages([{ buffer: Buffer.from('hello'), size: 5 }]);
    } catch (e) {
      error = e;
    }
    expect((error as AppException).getResponse()).toMatchObject({
      code: 'AI_IMAGE_UNSUPPORTED',
    });
    expect(toMessageImages(undefined)).toEqual([]);
  });
});
