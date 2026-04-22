/**
 * Image utility — fetch URL to base64 using native fetch (no axios dependency).
 */

export async function fetchImageAsBase64(
  url: string,
): Promise<{ data: string; mimeType: string }> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Could not fetch image from URL: ${url}. Status: ${response.status}`,
    );
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const mimeType = response.headers.get("content-type") ?? "image/jpeg";

  return {
    data: buffer.toString("base64"),
    mimeType,
  };
}
