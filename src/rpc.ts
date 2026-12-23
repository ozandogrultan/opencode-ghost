import { Rpc } from "@opencode/plugin"

export type GhostGenerateInput = {
  prompt: string
  model: { providerID: string; id: string; variant?: string }
}

export type GhostResolvePathsInput = { paths: string[] }
export type GhostResolvePathsOutput = { paths: string[]; invalid: string[] }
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
  },
  required: ["prompt", "model"],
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
    },
    resolvePaths: {
      input: {
        type: "object",
        properties: { paths: { type: "array", items: { type: "string" } } },
        required: ["paths"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          invalid: { type: "array", items: { type: "string" } },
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

export function isGhostResolvePathsInput(value: unknown): value is GhostResolvePathsInput {
  if (!value || typeof value !== "object") return false
  const paths = (value as Record<string, unknown>).paths
  return Array.isArray(paths) && paths.every((path) => typeof path === "string")
}

export function isGhostGenerateInput(value: unknown): value is GhostGenerateInput {
  if (!value || typeof value !== "object") return false
  const input = value as Record<string, unknown>
  if (typeof input.prompt !== "string") return false
  const model = input.model
  if (!model || typeof model !== "object") return false
  const modelRecord = model as Record<string, unknown>
  return (
    typeof modelRecord.providerID === "string" &&
    typeof modelRecord.id === "string" &&
    (modelRecord.variant === undefined || typeof modelRecord.variant === "string")
  )
}
