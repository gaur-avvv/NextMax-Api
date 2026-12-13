const BASE = 'https://except-reasoning-languages-accepting.trycloudflare.com';

const play = await (await fetch(`${BASE}/v1/play?title=Inception&year=2010&type=movie`)).json();
console.log('play:', JSON.stringify(play).slice(0, 200));
const streamUrl = play.sources?.[0]?.url;
if (!streamUrl) process.exit(1);

const master = await (await fetch(streamUrl)).text();
console.log('--- master head ---\n' + master.split('\n').slice(0, 15).join('\n'));

const subUri = master.match(/URI="([^"]+)"/g)?.map((s) => s.slice(5, -1)).find((u) => u.includes('/sub/'));
console.log('\nsub playlist URI:', subUri);
if (subUri) {
  const sp = await fetch(subUri);
  const body = await sp.text();
  console.log('sub playlist status:', sp.status, 'ct:', sp.headers.get('content-type'));
  console.log(body);
  const seg = body.match(/^(https?:\/\/\S+)$/m)?.[1];
  if (seg) {
    const sr = await fetch(seg);
    const srt = await sr.text();
    console.log('\nsegment status:', sr.status, 'ct:', sr.headers.get('content-type'), 'acao:', sr.headers.get('access-control-allow-origin'));
    console.log(srt.slice(0, 300));
  }
}
