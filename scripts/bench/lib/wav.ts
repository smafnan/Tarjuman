import { readFile } from 'node:fs/promises';

import { UTTERANCE_SAMPLE_RATE } from '../../../src/shared/protocol';

/**
 * Read a WAV file that is already in the format the app sends to the recognizers: 16 kHz,
 * mono, 16-bit PCM. Anything else is rejected rather than converted, because a silent
 * conversion here would change what a benchmark measures.
 */
export function parseWav(bytes: Uint8Array, name = 'WAV file'): Int16Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error(`${name} is not a RIFF/WAVE file`);
  }

  let format: { code: number; channels: number; rate: number; bits: number } | undefined;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (tag(offset) === 'fmt ') {
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (tag(offset) === 'data') {
      if (!format) throw new Error(`${name} has its data before its format description`);
      if (
        format.code !== 1 ||
        format.bits !== 16 ||
        format.channels !== 1 ||
        format.rate !== UTTERANCE_SAMPLE_RATE
      ) {
        throw new Error(
          `${name} must be 16 kHz mono 16-bit PCM, but is ${format.rate} Hz, ${format.channels} channel(s), ` +
            `${format.bits}-bit, format ${format.code}. Convert it, for example with ffmpeg -ar 16000 -ac 1 -c:a pcm_s16le.`,
        );
      }
      const length = Math.min(size, bytes.length - body) >> 1;
      const pcm = new Int16Array(length);
      for (let i = 0; i < length; i++) pcm[i] = view.getInt16(body + i * 2, true);
      return pcm;
    }
    offset = body + size + (size % 2);
  }
  throw new Error(`${name} has no ${format ? 'data' : 'format'} chunk`);
}

export async function readWav(file: string): Promise<Int16Array> {
  return parseWav(new Uint8Array(await readFile(file)), file);
}
