// Minimal live probe: does sandbox.files.write actually persist a string
// in real E2B with this SDK version? Compare write forms + read-back paths.
const KEY = process.env.E2B_API_KEY ?? "";
const { Sandbox } = await import("@e2b/code-interpreter");

const sb = await Sandbox.create({ apiKey: KEY, timeoutMs: 5 * 60_000 });
console.log("node:", process.version, "sandbox:", sb.sandboxId);

try {
  // Form 1: plain string
  await sb.files.write("/home/user/p1.txt", "hello-form-1");
  // Form 2: Uint8Array
  await sb.files.write("/home/user/p2.txt", new TextEncoder().encode("hello-form-2"));
  // Form 3: string + explicit opts
  await sb.files.write("/home/user/p3.txt", "hello-form-3", { format: "text" });

  await new Promise((r) => setTimeout(r, 2000));

  for (const p of ["p1", "p2", "p3"]) {
    const viaRead = await sb.files.read(`/home/user/${p}.txt`, { format: "text" }).catch((e) => `read-err: ${e.message}`);
    const viaCat = await sb.commands.run(`wc -c < /home/user/${p}.txt`).then((r) => (r.stdout ?? "").trim()).catch(() => "cat-err");
    console.log(`${p}: read=${JSON.stringify(viaRead)} catBytes=${viaCat}`);
  }
} finally {
  await sb.kill().catch(() => {});
}
