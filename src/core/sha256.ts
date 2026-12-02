/** Lower-case hex SHA-256 of `bytes`; throws where Web Crypto is missing (it exists only on HTTPS and localhost pages). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle)
    throw new Error("Checking a download needs Web Crypto, which this page only has over HTTPS.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
