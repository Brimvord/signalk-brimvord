// TypeScript view of the JSON Schemas in contracts/v1.

export type Value = number | boolean | string | object;

export interface PairRequest {
  code: string;
  agent: { name: string; version: string; signalk_version: string; platform: string };
}

export interface PairResponse {
  device_id: string;
  token: string;
  api_version: number;
}

export interface Measurement {
  path: string;
  source: string;
  ts: string;
  value: Value;
}

export interface Position {
  ts: string;
  lat: number;
  lon: number;
  sog?: number;
  cog?: number;
  heading?: number;
}

export interface Dropped {
  count: number;
  since: string;
}

export interface IngestRequest {
  v: 1;
  batch_id: string;
  sent_at: string;
  measurements: Measurement[];
  positions: Position[];
  dropped?: Dropped;
}

export interface IngestResponse {
  accepted: number;
  duplicates: number;
  rejected: { index: number; kind: 'measurement' | 'position'; reason: string }[];
}

export interface Zone {
  lower?: number;
  upper?: number;
  state: string;
  message?: string;
}

export interface CatalogSignal {
  path: string;
  source: string;
  units?: string;
  description?: string;
  displayName?: string;
  zones?: Zone[];
  value?: Value;
  ts?: string;
}

export interface CatalogRequest {
  v: 1;
  signals: CatalogSignal[];
}

export interface CatalogResponse {
  updated: number;
}

export interface ConfigSignal {
  path: string;
  source: string;
  level: 'off' | 'live' | 'history';
  interval_s?: number;
  deadband?: number;
}

export interface ConfigResponse {
  v: 1;
  config_version: number;
  interval_s: 10 | 20 | 60;
  signals: ConfigSignal[];
  preview: { active: boolean; until?: string };
  /** Not in the contract yet: a new API address. Ignored when missing. */
  api_url?: unknown;
}

export interface ErrorResponse {
  error: { code: string; message: string };
}
