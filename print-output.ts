import { write } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const chunkSize = 64 * 1024;

export async function writeFd(fd: number, text: string): Promise<void> {
  const buffer = Buffer.from(text);
  for (let offset = 0; offset < buffer.length;) {
    try {
      const size = Math.min(chunkSize, buffer.length - offset);
      const written = await new Promise<number>((resolve, reject) => {
        write(fd, buffer, offset, size, null, (error, bytes) => error ? reject(error) : resolve(bytes));
      });
      if (!written) throw new Error(`No progress writing to fd ${fd}`);
      offset += written;
    } catch (error) {
      // Pi leaves stdout nonblocking in print mode. A full pipe is backpressure,
      // not lost output; retain the same byte offset until the reader makes room.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EAGAIN' && code !== 'EWOULDBLOCK' && code !== 'ENOBUFS') throw error;
      await delay(10);
    }
  }
}
