/**
 * Perceptual hashing (dHash) for visual duplicate detection.
 *
 * dHash works by resizing the image to a tiny grayscale grid, then comparing
 * adjacent pixel intensities. The result is a 64-bit hash that captures the
 * image's structural gradient pattern. Visually similar images produce hashes
 * with a low Hamming distance.
 *
 * Reference: http://www.hackerfactor.com/blog/?/archives/529-Kind-of-Like-That.html
 */
import sharp from 'sharp';

/**
 * Maximum Hamming distance (out of 64 bits) to consider two images
 * visually "the same". 10 allows for minor rendering differences
 * (anti-aliasing, compression artifacts) while catching true duplicates.
 */
export const SIMILARITY_THRESHOLD = 10;

/**
 * Compute a difference hash (dHash) for an image buffer.
 *
 * 1. Resize to 9×8 grayscale (9 cols × 8 rows = 72 pixels)
 * 2. For each row, compare adjacent pixels left-to-right (8 comparisons per row)
 * 3. Each comparison yields 1 bit → 8 rows × 8 bits = 64-bit hash
 *
 * @param buffer - Raw image data (JPEG, PNG, WebP, etc.)
 * @returns 64-bit perceptual hash as a bigint
 */
export async function computeDHash(buffer: Buffer): Promise<bigint> {
  const { data } = await sharp(buffer)
    .resize(9, 8, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let hash = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const left = data[row * 9 + col]!;
      const right = data[row * 9 + col + 1]!;
      if (left > right) {
        hash |= 1n << BigInt(row * 8 + col);
      }
    }
  }

  return hash;
}

/**
 * Count the number of differing bits between two 64-bit hashes.
 * Lower distance = more visually similar. 0 = identical structure.
 */
export function hammingDistance(a: bigint, b: bigint): number {
  let xor = a ^ b;
  let count = 0;
  while (xor > 0n) {
    count += Number(xor & 1n);
    xor >>= 1n;
  }
  return count;
}
