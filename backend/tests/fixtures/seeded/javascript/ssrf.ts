// Planted: SSRF (CWE-918). NOT covered by the deterministic rules; left for the workers.
export async function fetchUrl(url: string): Promise<string> {
  const res = await fetch(url); // BUG: fetches any URL the caller gives, including internal ones
  return res.text();
}
