export type GuiSignal<T extends unknown[] = unknown[]> = {
  Connect(callback: (...args: T) => void): unknown
}

export type GuiSessionStatus = "idle" | "busy" | "waiting-permission" | "waiting-question" | "error"

export type GuiSession = {
  id: string
  serverId: string
  directory: string
  parentId?: string
  agent?: string
  variant?: string
  busy: boolean
  version: number
  messagesVersion: number
  status?: GuiSessionStatus
  providerId?: string
  modelId?: string
  revert?: unknown
}

export type GuiServerResponse<T = unknown> = {
  ok: boolean
  status: number
  json?: T
  text: string
  error?: string
}

export type GuiServerEvent<T = unknown> = {
  type: string
  data: T
  serverId: string
}

export type GuiRequestOptions = {
  server?: string
  directory?: string
  timeout?: number
}

export type GuiSessionsService = {
  Routed(): GuiSession | null
  Get?(sessionId: string, server?: string): GuiSession | null
  readonly Changed: GuiSignal<[GuiSession]>
  readonly RoutedChanged: GuiSignal<[GuiSession | undefined]>
}

export type GuiComposerService = {
  Active(): boolean
  Text(): string
  InsertText(text: string): void
  Focus(): void
  Focused(): boolean
  Composing(): boolean
  SetGhostText(text?: string, opts?: { kind?: "suggestion" }): void
  ClearGhostText(): void
  Picker?(): string | null | undefined
  readonly PickerChanged?: GuiSignal<[string | null | undefined]>
  readonly TextChanged: GuiSignal<[string]>
  readonly FocusChanged: GuiSignal<[boolean]>
}

export type GuiServerService = {
  RequestAsync<T = unknown>(method: "GET", path: string, body?: unknown, options?: GuiRequestOptions): Promise<GuiServerResponse<T>>
  RpcAsync<T = unknown, TInput = unknown>(rpcId: string, method: string, input?: TInput, options?: GuiRequestOptions): Promise<GuiServerResponse<T>>
  OnEvent<T = unknown>(prefix: string, options?: { server?: string }): GuiSignal<[GuiServerEvent<T>]>
  EncodeUri(text: string): string
}

export type GuiCommandsService = {
  Keybind(commandId: string): string | null
}

export type GuiToastService = {
  Show(spec: {
    title: string
    description: string
    variant?: "default" | "success" | "error" | "loading"
    duration?: number
  }): unknown
}

export type GuiStoreValue<T> = {
  Get(): T
  Set(value: T): void
  readonly Changed?: GuiSignal<[T]>
}

export type GuiStoreService = {
  Value<T>(name: string, defaultValue: T): GuiStoreValue<T>
}

export type GuiDialogService = {
  AlertAsync?(spec: { title: string; body?: string }): Promise<void>
  IsOpen?(id: string): boolean
  AnyOpen?(): boolean
}

export type GuiCommandContribution = {
  Withdraw?(): void
}

export type GuiCommandSpec = {
  id: string
  title: string
  description?: string
  section?: string
  bind?: string
  editable?: boolean
  slash?: { name: string; arguments?: boolean }
  hidden?: boolean
  enabled?: boolean | (() => boolean)
  run: (input?: string) => unknown
}

export type GuiContext = {
  readonly options: Readonly<Record<string, unknown>>
  AddCommand(spec: GuiCommandSpec): GuiCommandContribution | unknown
  GetService(name: "Sessions"): GuiSessionsService
  GetService(name: "Server"): GuiServerService
  GetService(name: "Composer"): GuiComposerService
  GetService(name: "Commands"): GuiCommandsService
  GetService(name: "Toast"): GuiToastService
  GetService(name: "Store"): GuiStoreService
  GetService(name: "Dialog"): GuiDialogService
  readonly Disposing?: GuiSignal<[string]>
}
