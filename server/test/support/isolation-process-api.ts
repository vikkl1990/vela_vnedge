globalThis.fetch = async () =>
  new Response(JSON.stringify({ success: true, result: [] }), {
    headers: { 'Content-Type': 'application/json' },
  });
// Deliberate CPU saturation is available only to this private, owned test harness.
process.on('message', (m: any) => {
  if (m.command === 'block') {
    process.send?.({ blocked: true });
    const end = Date.now() + m.ms;
    while (Date.now() < end) {
      Math.sqrt(Math.random());
    }
    process.send?.({ unblocked: true });
  }
});
await import('../../src/isolation/apiIndex.ts');
process.send?.({ ready: true });
