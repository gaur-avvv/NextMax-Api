export function srtToVtt(srt: string): string {
  const body = srt
    .replace(/\r/g, '')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .replace(/^\s*\d+\s*$/gm, '');
  return `WEBVTT\n\n${body}`;
}
