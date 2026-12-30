export const PREVIEW_MAX_SIDE = 512;
export const ANIMATED_PREVIEW_MAX_SIDE = 384;
export const ANIMATED_TARGET_MAX_FRAMES = 180;
export const ANIMATED_TARGET_OUTPUT_PIXELS = 24 * 1024 * 1024;
export const ANIMATED_MAX_INTERMEDIATE_PIXELS = 24 * 1024 * 1024;
export const QR_DECODE_MAX_SIDE = 2560;

export interface AnimatedPreviewOptions {
  maxPixels: number;
  maxFramePixels: number;
  maxSide: number;
  maxFrames: number;
  maxOutputPixels: number;
  maxIntermediatePixels: number;
  quality?: number;
  effort?: number;
}

export interface BgraSlice {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface PngTile {
  png: Uint8Array;
  rows: number;
}

export type ImageRequest =
  | { operation: 'metadata'; input: Uint8Array | string; maxPixels: number }
  | { operation: 'flashCover'; input: Uint8Array; maxPixels: number }
  | { operation: 'preview'; input: Uint8Array; maxPixels: number; preserveAnimation: boolean }
  | ({ operation: 'animatedPreview'; input: Uint8Array } & AnimatedPreviewOptions)
  | { operation: 'rgba'; input: Uint8Array; maxPixels: number; maxSide?: number }
  | { operation: 'rgb'; input: Uint8Array | string; maxPixels: number }
  | {
      operation: 'resizeFormat';
      input: Uint8Array;
      maxPixels: number;
      maxLongEdge: number;
      format: 'png' | 'jpeg' | 'gif' | 'webp';
      animated?: boolean;
    }
  | {
      operation: 'videoCover';
      input: Uint8Array;
      maxPixels: number;
      maxEdge: number;
      quality?: number;
    }
  | {
      operation: 'stitchBgraToPng';
      slices: BgraSlice[];
      maxPixels: number;
      premultiplied?: boolean;
    }
  | {
      operation: 'stitchPngTiles';
      tiles: PngTile[];
      width: number;
      height: number;
      maxPixels: number;
    }
  | {
      operation: 'squareIconPng';
      input: Uint8Array;
      maxPixels: number;
      maxSize: number;
    };

export interface ImageMetadata {
  width?: number;
  height?: number;
  pageHeight?: number;
  pages?: number;
  format?: string;
  delay?: number[];
  loop?: number;
  orientation?: number;
}

export interface ImageRgba {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface ImageRgb {
  width: number;
  height: number;
  data: Uint8Array;
}

export type ImageResult = Buffer | ImageMetadata | ImageRgba | ImageRgb;
export type ImageReply = { id: number } & ({ result: ImageResult } | { error: string });
