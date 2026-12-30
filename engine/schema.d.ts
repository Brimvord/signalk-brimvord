// Types for schema.js, which scripts/build-validators.js generates from
// contracts/v1/computed.definition.schema.json.

export const computedDefinition: {
  (data: unknown): boolean;
  errors?: { keyword: string; instancePath: string; message?: string }[] | null;
};
