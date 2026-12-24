/**
 * Bounded workflow source readers for the offline v2 development CLI.
 *
 * A file or stdin is read at most `sourceCap + 1` bytes and rejected whole with `source_too_large`
 * when the cap is crossed; content is never truncated. Invalid UTF-8 is refused rather than
 * decoded lossily. The CLI never opens SQLite, a v2 home, a socket or any v1 state.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";

import { V2_LIMITS } from "@thaodangspace/argos-core/v2/contracts";
import { ArgosV2Error } from "@thaodangspace/argos-core/v2/errors";

export interface WorkflowSourceReadOptions {
  readonly input: string;
  readonly cwd?: string;
  readonly stdin?: AsyncIterable<Uint8Array | string>;
  readonly maxBytes?: number;
}

function decodeSource(bytes: Uint8Array): string {
  // Preserve an exact leading UTF-8 BOM and every other valid byte; malformed sequences fail
  // without replacement or normalization.
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ArgosV2Error("invalid_request", "workflow source is not valid UTF-8");
  }
}

function readFileBounded(path: string, maxBytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    throw new ArgosV2Error("invalid_request", `cannot read workflow source (${code})`);
  }
  try {
    let info: ReturnType<typeof fstatSync>;
    try {
      info = fstatSync(fd);
    } catch {
      throw new ArgosV2Error("invalid_request", "cannot inspect workflow source");
    }
    if (!info.isFile()) {
      throw new ArgosV2Error("invalid_request", "workflow source path is not a regular file");
    }
    const limit = maxBytes + 1;
    const buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(1, Number.isFinite(info.size) ? info.size + 1 : 64 * 1024)));
    const chunks: Buffer[] = [];
    let total = 0;
    let position = 0;
    for (;;) {
      const remaining = limit - position;
      if (remaining <= 0) break;
      const chunk = Buffer.allocUnsafe(Math.min(buffer.length, remaining));
      let bytesRead = 0;
      try {
        bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EINTR") continue;
        throw new ArgosV2Error("invalid_request", "cannot read workflow source");
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      position += bytesRead;
      if (total > maxBytes) {
        throw new ArgosV2Error(
          "source_too_large",
          `workflow source exceeds ${String(maxBytes)} bytes`,
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const joined = Buffer.concat(chunks, total);
    return decodeSource(joined);
  } finally {
    closeSync(fd);
  }
}

async function readStdinBounded(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += bytes.byteLength;
      if (total > maxBytes) {
        throw new ArgosV2Error(
          "source_too_large",
          `workflow source exceeds ${String(maxBytes)} bytes`,
        );
      }
      chunks.push(Buffer.from(bytes));
    }
  } catch (error) {
    if (error instanceof ArgosV2Error) throw error;
    throw new ArgosV2Error("invalid_request", "cannot read workflow source from stdin");
  }
  return decodeSource(Buffer.concat(chunks, total));
}

/**
 * Read workflow source from `-` (stdin) or a file path, bounded by the approved 256 KiB source cap.
 * Both paths return the exact source text (no trimming, BOM stripping or normalization).
 */
export async function readWorkflowSource(options: WorkflowSourceReadOptions): Promise<string> {
  const maxBytes = options.maxBytes ?? V2_LIMITS.maxSourceBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new ArgosV2Error("invalid_request", "source byte cap must be a positive safe integer");
  }
  if (typeof options.input !== "string" || options.input.length === 0) {
    throw new ArgosV2Error("invalid_request", "workflow source path is required");
  }
  if (options.input === "-") {
    const stream: AsyncIterable<Uint8Array | string> =
      options.stdin ?? (process.stdin as AsyncIterable<Buffer>);
    return await readStdinBounded(stream, maxBytes);
  }
  const absolute = resolve(options.cwd ?? process.cwd(), options.input);
  return readFileBounded(absolute, maxBytes);
}
