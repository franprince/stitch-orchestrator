// The signed storage URL is a credential. Never cache or log it and
// never forward GitHub's Authorization header to the storage service.
export async function jobLog(response: Response, request: typeof fetch) {
  if (response.status !== 302) throw Error("Missing job log redirect");
  const url = new URL(response.headers.get("location") ?? "");
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !/^productionresults[a-z0-9]+\.blob\.core\.windows\.net$/.test(url.hostname)
  )
    throw Error("Unknown job log host");
  const log = await request(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(15000),
  });
  const max = 8 * 1024 * 1024;
  if (log.status !== 200 || !log.body || Number(log.headers.get("content-length")) > max)
    throw Error("Unavailable job log");
  const decoder = new TextDecoder();
  let size = 0,
    text = "";
  for await (const chunk of log.body) {
    size += chunk.byteLength;
    if (size > max) throw Error("Oversize job log");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
