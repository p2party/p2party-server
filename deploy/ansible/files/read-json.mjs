// Prints the JSON body of the HTTP 200 answer to GET <url>; anything else fails.
//
// Run it with the pinned Bun. Bun's TLS offers the post-quantum hybrid key
// exchange (X25519MLKEM768) that the public sites require, while the Python
// and curl of Ubuntu 24.04 are built on OpenSSL 3.0, which cannot, so
// Ansible's `uri` cannot read those sites (deploy/README.md, "Public TLS").
// deploy.yml sends this file on standard input (`bun run - <url>`).
// A redirect is an error: the answer has to come from the URL asked.
const [url] = process.argv.slice(2);
if (!url) {
  console.error("usage: bun --no-env-file run - <url> < read-json.mjs");
  process.exit(2);
}
const response = await fetch(url, {
  redirect: "error",
  signal: AbortSignal.timeout(8000),
});
if (response.status !== 200)
  throw new Error(`${url} answered ${response.status}`);
console.log(JSON.stringify(await response.json()));
