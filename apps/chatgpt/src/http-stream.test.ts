import { Writable } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { streamResponseBody } from "./http-stream.ts";

describe("streamResponseBody", () => {
  it("pauses response consumption until a slow client drains", async () => {
    let produced = 0;
    let release: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++produced > 100) controller.close();
        else controller.enqueue(new Uint8Array(16 * 1024));
      },
    });
    const destination = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        release = () => {
          destination._write = (_next, _enc, done) => done();
          callback();
        };
      },
    });
    const streaming = streamResponseBody(body, destination);
    await new Promise((resolve) => setImmediate(resolve));
    expect(produced).toBeLessThanOrEqual(4);
    expect(destination.writableLength).toBe(16 * 1024);
    release!();
    await streaming;
    expect(produced).toBe(101);
    expect(destination.writableFinished).toBe(true);
  });

  it("cancels the upstream response when a client disconnects while blocked and measures actual writes", async () => {
    let cancelled = false;
    let produced = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const destination = new Writable({ highWaterMark: 1, write() {} });
    const metrics = { bytesWritten: 0 };
    const streaming = streamResponseBody(body, destination, metrics);
    const rejected = expect(streaming).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    // Only the single chunk actually handed to destination.write() is counted,
    // never unread chunks sitting in upstream WebStream queues.
    expect(metrics.bytesWritten).toBe(1024);
    expect(produced).toBeLessThanOrEqual(2);
    destination.destroy(new Error("client disconnected"));
    await rejected;
    expect(cancelled).toBe(true);
  });

  it("cancels an idle upstream reader immediately when the destination closes prematurely", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start() {
        // Deliberately never enqueues a chunk — simulates an idle SSE stream.
      },
      cancel() {
        cancelled = true;
      },
    });
    const destination = new Writable({ write(_chunk, _enc, cb) { cb(); } });
    const streaming = streamResponseBody(body, destination);
    await new Promise((resolve) => setImmediate(resolve));
    destination.destroy();
    await expect(streaming).rejects.toMatchObject({ code: "ERR_STREAM_PREMATURE_CLOSE" });
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("propagates destination finalization errors when body is null", async () => {
    const destination = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
      final(cb) {
        cb(new Error("finalization failed"));
      },
    });
    await expect(streamResponseBody(null, destination)).rejects.toThrow("finalization failed");
  });

  it("destroys an unfinished destination when the upstream stream errors mid-response", async () => {
    let emitted = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!emitted) {
          emitted = true;
          controller.enqueue(new Uint8Array(64));
        } else {
          controller.error(new Error("upstream boom"));
        }
      },
    });
    const destination = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    await expect(streamResponseBody(body, destination)).rejects.toThrow("upstream boom");
    expect(destination.destroyed).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("wakes a blocked drain wait and destroys the destination when the upstream stream errors", async () => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(new Uint8Array(64));
      },
    });
    const destination = new Writable({
      highWaterMark: 1,
      write() {
        // Deliberately never invokes callback -> destination never drains.
      },
    });
    const streaming = streamResponseBody(body, destination);
    await new Promise((resolve) => setImmediate(resolve));
    streamController!.error(new Error("upstream boom while blocked"));
    await expect(streaming).rejects.toThrow("upstream boom while blocked");
    expect(destination.destroyed).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("cleans up destination listeners after both streamed and null-body completions", async () => {
    const destNull = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    await streamResponseBody(null, destNull);
    expect(destNull.listenerCount("close")).toBe(0);
    expect(destNull.listenerCount("error")).toBe(0);
    expect(destNull.listenerCount("finish")).toBe(0);

    const destStream = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32));
        controller.close();
      },
    });
    await streamResponseBody(body, destStream);
    expect(destStream.listenerCount("close")).toBe(0);
    expect(destStream.listenerCount("error")).toBe(0);
    expect(destStream.listenerCount("finish")).toBe(0);
  });
});
