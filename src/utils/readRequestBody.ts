export async function readRequestBody(
  request: Request,
  maxBody: number,
  deadlineMs: number,
  timeoutError: () => Error,
): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > maxBody)
    throw new RangeError();
  if (!request.body) throw new SyntaxError();
  request.signal.throwIfAborted();
  const reader = request.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  request.signal.addEventListener("abort", cancel, { once: true });
  const parts: Uint8Array[] = [];
  let length = 0,
    expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, deadlineMs);
  try {
    while (true) {
      const part = await reader.read();
      request.signal.throwIfAborted();
      if (expired) throw timeoutError();
      if (part.done) break;
      length += part.value.length;
      if (length > maxBody) {
        void reader.cancel().catch(() => {});
        throw new RangeError();
      }
      parts.push(part.value);
    }
    return Buffer.concat(parts, length);
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
