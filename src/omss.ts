import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { mintToken } from './token.js';
import type { Platform, Session } from './types.js';

export interface SourceResponse {
  id: string;
  expiresAt: string;
  sources: {
    id: string;
    url: string;
    type: 'hls';
    streamable: boolean;
    quality: string;
    provider: { id: string; name: string };
    headers?: Record<string, string>;
  }[];
  diagnostics: { key: string; value: string }[];
}

export function mapSource(
  session: Session, episodeId: string, quality: string,
  platform: Platform, providerAlias: string,
): SourceResponse {
  // .m3u8 suffix: strict players (mux-player, AVPlayer, VLC) sniff the
  // container by extension; hls.js doesn't care either way.
  const streamUrl = `${config.publicBase}/v1/stream/${mintToken(session.id)}/${episodeId}.m3u8`;
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  return {
    id: randomUUID(),
    expiresAt,
    sources: [
      {
        id: randomUUID(),
        url: streamUrl,
        type: 'hls',
        streamable: true,
        quality: quality === 'HD' ? 'FHD' : 'SD',
        provider: { id: providerAlias, name: 'NetMirror' },
        ...(platform === 'native'
          ? {
              headers: {
                'Referer': `${session.origin}/`,
                'User-Agent': session.userAgent,
                'Cookie': session.cookieJar,
              },
            }
          : {}),
      },
    ],
    diagnostics: [
      { key: 'episode_id', value: episodeId },
      { key: 'gateway', value: session.gateway },
      { key: 'proxied', value: String(platform === 'web') },
    ],
  };
}
