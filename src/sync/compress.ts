/**
 * Saved plans hold the whole calculated result and travel compressed: gzip, as base64 text. The
 * browser does the work (Chrome 80, Firefox 113, Safari 16.4). On an older one sync is not offered.
 */
export function canCompress(): boolean {
  return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
}

/** The most a pulled plan may unpack to. The largest plan measured was 1.96 MB. */
export const MAX_UNPACKED_BYTES = 8_000_000;
const CHUNK = 0x8000;

export async function pack(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += CHUNK) binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK));
  return btoa(binary);
}

/** The text again, or undefined when it is not what `pack` makes or is larger than the limit. */
export async function unpack(packed: string, limit = MAX_UNPACKED_BYTES): Promise<string | undefined> {
  try {
    const bytes = Uint8Array.from(atob(packed), (character) => character.charCodeAt(0));
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      // Stops here: a small body can unpack to far more than the device can hold.
      if (size > limit) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  }
}
