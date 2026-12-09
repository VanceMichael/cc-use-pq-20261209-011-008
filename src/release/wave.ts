import { RATE } from '../capture/pulse.js';
import { DeskError, MAX_CLIP } from '../value.js';

const HEAD = 44;
export const MAX_WAVE_BYTES = HEAD + MAX_CLIP * 2;

export function toWave(samples: Int16Array): Buffer {
  if (samples.length < 1 || samples.length > MAX_CLIP) {
    throw new DeskError('budget', 'waveform is outside the clip size limit');
  }
  const payload = samples.length * 2;
  const output = Buffer.allocUnsafe(HEAD + payload);
  output.write('RIFF', 0, 4, 'ascii');
  output.writeUInt32LE(output.length - 8, 4);
  output.write('WAVEfmt ', 8, 8, 'ascii');
  output.writeUInt32LE(16, 16);
  output.writeUInt16LE(1, 20);
  output.writeUInt16LE(1, 22);
  output.writeUInt32LE(RATE, 24);
  output.writeUInt32LE(RATE * 2, 28);
  output.writeUInt16LE(2, 32);
  output.writeUInt16LE(16, 34);
  output.write('data', 36, 4, 'ascii');
  output.writeUInt32LE(payload, 40);
  for (let i = 0; i < samples.length; i++) output.writeInt16LE(samples[i]!, HEAD + i * 2);
  return output;
}

export function fromWave(bytes: Buffer): Int16Array {
  if (bytes.length > MAX_WAVE_BYTES) throw new DeskError('budget', 'waveform exceeds clip limit');
  if (bytes.length <= HEAD || bytes.toString('latin1', 0, 4) !== 'RIFF' ||
      bytes.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
      bytes.toString('latin1', 36, 40) !== 'data') {
    throw new DeskError('format', 'invalid stage waveform header');
  }
  if (bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 ||
      bytes.readUInt16LE(22) !== 1 || bytes.readUInt32LE(24) !== RATE ||
      bytes.readUInt32LE(28) !== RATE * 2 || bytes.readUInt16LE(32) !== 2 ||
      bytes.readUInt16LE(34) !== 16) {
    throw new DeskError('format', 'waveform must be mono PCM-16 at 8000 Hz');
  }
  const payload = bytes.readUInt32LE(40);
  if (payload !== bytes.length - HEAD || payload % 2 !== 0 ||
      bytes.readUInt32LE(4) !== bytes.length - 8) {
    throw new DeskError('format', 'waveform byte count mismatch');
  }
  const result = new Int16Array(payload / 2);
  for (let i = 0; i < result.length; i++) result[i] = bytes.readInt16LE(HEAD + i * 2);
  return result;
}
