import { Rpc } from "@opencode/plugin"

export type GhostGenerateInput = {
  prompt: string
  model: { providerID: string; id: string; variant?: string }
  directory: string
  requestID?: string
}

export type GhostCancelInput = { requestID: string; directory: string }
export type GhostResolvePathsInput = { paths: string[]; directory?: string }
export type GhostResolvePathsOutput = { paths: string[]; invalid: string[]; directory?: string; disabled?: boolean }
export type GhostOptionsOutput = { options: Record<string, unknown> }

export const GhostGenerateInputSchema = {
  type: "object",
  properties: {
    prompt: { type: "string" },
    model: {
      type: "object",
      properties: {
        providerID: { type: "string" },
        id: { type: "string" },
        variant: { type: "string" },
      },
      required: ["providerID", "id"],
      additionalProperties: false,
    },
    directory: { type: "string" },
    requestID: { type: "string" },
  },
  required: ["prompt", "model", "directory"],
  additionalProperties: false,
} as const

export const GhostRpc = Rpc.define({
  id: "ghost",
  methods: {
    generate: {
      input: GhostGenerateInputSchema,
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      errors: {
        generation_failed: {
          type: "object",
          properties: {
            message: { type: "string" },
            tag: { type: "string" },
            name: { type: "string" },
            code: { type: "string" },
            type: { type: "string" },
            reason: { type: "string" },
            status: { type: "number" },
            statusCode: { type: "number" },
            retryAfterMs: { type: "number" },
            retryAfter: { type: "string" },
          },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    cancel: {
      input: {
        type: "object",
        properties: {
          requestID: { type: "string" },
          directory: { type: "string" },
        },
        required: ["requestID", "directory"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { cancelled: { type: "boolean" } },
        required: ["cancelled"],
        additionalProperties: false,
      },
    },
    resolvePaths: {
      input: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          directory: { type: "string" },
        },
        required: ["paths"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          invalid: { type: "array", items: { type: "string" } },
          directory: { type: "string" },
          disabled: { type: "boolean" },
        },
        required: ["paths", "invalid"],
        additionalProperties: false,
      },
    },
    options: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          options: { type: "object", additionalProperties: true },
        },
        required: ["options"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export function isGhostCancelInput(value: unknown): value is GhostCancelInput {
  if (!value || typeof value !== "object") return false
  const input = value as Record<string, unknown>
  return typeof input.requestID === "string" && typeof input.directory === "string"
}

export function isGhostResolvePathsInput(value: unknown): value is GhostResolvePathsInput {
  if (!value || typeof value !== "object") return false
  const input = value as Record<string, unknown>
  const paths = input.paths
  return Array.isArray(paths) && paths.every((path) => typeof path === "string") &&
    (input.directory === undefined || typeof input.directory === "string")
}

export function isGhostGenerateInput(value: unknown): value is GhostGenerateInput {
  if (!value || typeof value !== "object") return false
  const input = value as Record<string, unknown>
  if (typeof input.prompt !== "string") return false
  if (typeof input.directory !== "string") return false
  const model = input.model
  if (!model || typeof model !== "object") return false
  const modelRecord = model as Record<string, unknown>
  return (
    typeof modelRecord.providerID === "string" &&
    typeof modelRecord.id === "string" &&
    (modelRecord.variant === undefined || typeof modelRecord.variant === "string") &&
    (input.requestID === undefined || typeof input.requestID === "string")
  )
}
