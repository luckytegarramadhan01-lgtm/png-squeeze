// PNG squeeze entry: one program, Node 22, built-ins only.
// Reads MAKEFUN_INPUT_DIR (default /input) with i001..i008/image.png (1280x720
// RGBA screenshots) and writes the same images losslessly, as small as possible,
// to MAKEFUN_OUTPUT_DIR (default /output). Deterministic: no clock, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { encode } from './compress.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const out = encode(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out.bytes);
}
