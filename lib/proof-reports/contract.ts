export const proofReportPath = "/proof-reports";
export const proofReportApi = "/api/v1/proof-reports";
export const reportHashPattern = /^[0-9a-f]{64}$/;
export const maxReportBytes = 128 * 1024;
export const proofReportGenerate = proofReportApi + "/generate";
export const proofReportVerify = proofReportApi + "/verify";
export const proofApiDocs = "/proof-reports/developers";
export const proofOpenApi = "/openapi/proof-reports-v1.json";
export const maxVerificationBytes = maxReportBytes + 128;
export const proofApiLimits = {
  generation: { requestsPerMinute: 20, concurrency: 2 },
  verification: { requestsPerMinute: 60, concurrency: 4 },
  retrieval: { requestsPerMinute: 120, concurrency: 8 },
  generationBytes: 2048,
  bodyTimeoutMs: 3_000,
} as const;
export const proofSampleWallet = "0x03a76CD88814C9fcF57d12D7C1c0E2969E613e31";
