export type ContentType = 'movie' | 'tv';
export type Platform = 'web' | 'native';
export type ResourceKind = 'manifest' | 'segment' | 'key';

export interface Session {
  id: string;
  origin: string;
  gateway: string;
  cookieJar: string;
  userAgent: string;
  tHash: string;
  tHashP: string;
  epoch: string;
  probeId: string;
  mintedAt: number;
}

export interface Resolved {
  internalId: string;
  type: 'm' | 't';
  episodeId?: string;
}

export interface PlayMeta {
  status: string;
  type: 'm' | 't';
  title: string;
  year: string;
  hdsd: string;
  genre?: string;
  lang?: { l: string; s: string }[];
  season?: { s: string; id: string }[];
  episodes?: { id: string; t: string; s: string; ep: string }[];
  suggest?: { id: string }[];
}
