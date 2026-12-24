// Types for dist/validators.js, which scripts/build-validators.js generates
// from the JSON Schemas in contracts/v1.
import type {
  CatalogRequest,
  CatalogResponse,
  CatalogSignal,
  ConfigResponse,
  ErrorResponse,
  IngestRequest,
  IngestResponse,
  Measurement,
  PairRequest,
  PairResponse,
  Position,
} from './contract';

type Validator<T> = (data: unknown) => data is T;

export const pairRequest: Validator<PairRequest>;
export const pairResponse: Validator<PairResponse>;
export const ingestRequest: Validator<IngestRequest>;
export const measurement: Validator<Measurement>;
export const position: Validator<Position>;
export const ingestResponse: Validator<IngestResponse>;
export const catalogRequest: Validator<CatalogRequest>;
export const catalogSignal: Validator<CatalogSignal>;
export const catalogResponse: Validator<CatalogResponse>;
export const configResponse: Validator<ConfigResponse>;
export const error: Validator<ErrorResponse>;
