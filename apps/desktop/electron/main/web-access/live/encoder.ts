import { nativeImage } from "electron";
import type {
  LiveFrameEncoder,
  LiveFrameEncoderOptions,
  LiveFrameEncoderResult,
} from "./service";

/**
 * Encode a helper PNG screenshot as JPEG using Electron's bundled nativeImage.
 * Width is reduced to respect maxWidth while preserving aspect ratio.
 */
export function encodeLiveJpeg(
  pngBase64: string,
  options: LiveFrameEncoderOptions,
): LiveFrameEncoderResult | null {
  const input = Buffer.from(pngBase64, "base64");
  if (input.byteLength === 0) return null;
  let image = nativeImage.createFromBuffer(input);
  if (image.isEmpty()) return null;
  const original = image.getSize();
  if (original.width <= 0 || original.height <= 0) return null;
  if (original.width > options.maxWidth) {
    const height = Math.max(
      1,
      Math.round((original.height * options.maxWidth) / original.width),
    );
    image = image.resize({
      width: options.maxWidth,
      height,
      quality: "best",
    });
  }
  const size = image.getSize();
  const jpeg = image.toJPEG(options.quality);
  if (!jpeg || jpeg.byteLength === 0) return null;
  return {
    data: jpeg.toString("base64"),
    width: size.width,
    height: size.height,
  };
}

export function createNativeImageLiveEncoder(): LiveFrameEncoder {
  return encodeLiveJpeg;
}
