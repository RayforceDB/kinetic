// Request helpers shared by the coordinator's public handlers.

export function mediaType(req: Request) {
  return req.headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase();
}

// Reads at most `limit` bytes of UTF-8 without buffering an oversized body.
// Returns null when the body is missing, too large or not UTF-8.
export async function readText(req: Request, limit: number): Promise<string | null> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = req.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
