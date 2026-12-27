import { finished } from "node:stream/promises";
import type { Writable } from "node:stream";

export interface StreamResponseMetrics {
  bytesWritten: number;
  firstWriteAt?: number;
}

function prematureCloseError(): NodeJS.ErrnoException {
  const err = new Error("Premature close") as NodeJS.ErrnoException;
  err.code = "ERR_STREAM_PREMATURE_CLOSE";
  return err;
}

/**
 * Pipe without accumulating a response body, cancelling its reader immediately
 * on premature destination close (even while idle awaiting the next chunk) and
 * measuring bytes/first-write at the actual destination write boundary.
 */
export async function streamResponseBody(
  body: ReadableStream<Uint8Array> | null,
  destination: Writable,
  metrics: StreamResponseMetrics = { bytesWritten: 0 },
): Promise<StreamResponseMetrics> {
  if (!body) {
    const done = finished(destination, { cleanup: true });
    destination.end();
    await done;
    return metrics;
  }

  const reader = body.getReader();
  let finishedWriting = false;
  let completedNormally = false;
  let closedPrematurely = false;
  let streamError: unknown;
  let wakeDrain: (() => void) | undefined;

  const cancelReader = () => {
    void reader.cancel().catch(() => {});
  };
  void reader.closed.catch((err: unknown) => {
    if (streamError === undefined) streamError = err;
    closedPrematurely = true;
    wakeDrain?.();
  });
  const onError = (err: unknown) => {
    streamError = err;
    closedPrematurely = true;
    cancelReader();
    wakeDrain?.();
  };
  const onClose = () => {
    if (!finishedWriting) {
      closedPrematurely = true;
      cancelReader();
      wakeDrain?.();
    }
  };

  destination.once("error", onError);
  destination.once("close", onClose);
  try {
    for (;;) {
      if (closedPrematurely || destination.destroyed) {
        throw streamError ?? prematureCloseError();
      }
      const { done, value } = await reader.read();
      if (closedPrematurely || destination.destroyed) {
        throw streamError ?? prematureCloseError();
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (metrics.firstWriteAt === undefined) metrics.firstWriteAt = Date.now();
      metrics.bytesWritten += value.byteLength;
      const canContinue = destination.write(value);
      if (!canContinue) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            destination.off("drain", wake);
            wakeDrain = undefined;
            resolve();
          };
          wakeDrain = wake;
          destination.once("drain", wake);
        });
      }
    }
    const done = finished(destination, { cleanup: true });
    finishedWriting = true;
    destination.end();
    await done;
    completedNormally = true;
    return metrics;
  } finally {
    destination.off("error", onError);
    destination.off("close", onClose);
    if (!completedNormally && !destination.destroyed && !destination.writableEnded) {
      destination.destroy();
    }
    if (!finishedWriting) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
