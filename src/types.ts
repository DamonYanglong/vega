// Shared boundary. All IDs are opaque strings. All instants are epoch milliseconds.
export interface Profile { profile: string; corpId: string; userId: string; name?: string }
export interface Group { id: string; name: string }
export interface Scope { directMessages: boolean; mentions: boolean; selectedGroupIds: string[] }
export interface Source { corpId: string; userId: string; conversationId: string }
export interface MessageKey extends Source { messageId: string }
export interface TextMessage extends MessageKey {
  sender: string
  time: number
  text: string
  quoteId?: string
}
export type Rule = 'direct' | 'mention' | 'group'
export interface Incoming extends TextMessage {
  rule: Rule
  peerId?: string
  // Optional adapter metadata, for in-memory verification only.
  meta?: unknown
}
export interface Reading {
  current: TextMessage
  verified: boolean
  history: TextMessage[]
  gaps: string[]
}
export interface Status { state: string; groupId?: string; code?: string }
export interface Feed {
  profiles(): Promise<Profile[]>
  search(profile: Profile, query: string): Promise<Group[]>
  listen(profile: Profile, scope: Scope, onEvent: (item: Incoming) => void, onStatus: (s: Status) => void): Promise<() => Promise<void>>
  read(profile: Profile, item: Incoming, history: boolean): Promise<Reading>
}
export interface Target {
  host: string
  projectId: string
  workspace: string
  sessionId?: string
}
export type Operation = Record<string, unknown> & { commandId: string }
export interface Receipt {
  admission: 'accepted' | 'rejected' | 'unknown'
  delivery: 'start_now' | 'queued' | 'none' | 'unknown'
  sessionId?: string
  requestId?: string
  operation?: Operation
  reason?: string
  created?: boolean
  projectId?: string
}
export type Outcome = 'completed' | 'failed' | 'unknown'
export interface Host {
  grant(): Promise<boolean>
  target(sessionId?: string): Promise<Target>
  prepare(target: Target): Promise<void>
  send(target: Target, prompt: string): Promise<Receipt>
  wait(target: Target, operation: Operation): Promise<Outcome>
}

export interface AppConfig {
  profile: Profile
  scope: Scope
  groups: Group[]
  historyFor: string[]
}
