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
  mediaDigest?: string
}
export type Rule = 'direct' | 'mention' | 'group'
export interface Incoming extends TextMessage {
  rule: Rule
  fromRecent?: boolean
  peerId?: string
  // Optional adapter metadata, for in-memory verification only.
  meta?: unknown
}
export interface Reading {
  quoteConflict?: boolean
  current: TextMessage
  verified: boolean
  history: TextMessage[]
  gaps: string[]
}
export interface Status { state: string; groupId?: string; code?: string }
export interface Outgoing {
  sessionId: string
  toolId: string
  reply?: boolean
  refMessageId?: string
  refSender?: string
  taskId: string
  kind: 'user' | 'open' | 'group'
  destination: string
  profile?: string
  startedAt: number
}
export interface Sent extends Source {
  peerUserId?: string
  outboundId: string
  sentAt: number
  peerId?: string
  selfId: string
  kind: 'direct' | 'group'
}
export interface Feed {
  context?(profile:Profile,item:Incoming):Promise<Reading>
  watchGroups?(ids:string[]):Promise<void>
  confirmSent?(profile: Profile, notice: Outgoing): Promise<Sent>
  profiles(): Promise<Profile[]>
  recent?(profile: Profile, group: string): Promise<Incoming[]>
  search(profile: Profile, query: string): Promise<Group[]>
  listen(profile: Profile, scope: Scope, onEvent: (item: Incoming) => void, onStatus: (s: Status) => void, peerId?: string): Promise<() => Promise<void>>
  recover?(profile: Profile, key: MessageKey, peerId: string, rule?: Rule): Promise<Incoming>
  read(profile: Profile, item: Incoming, history: boolean, reply?: boolean): Promise<Reading>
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
export interface Origin { workspace: string; projectId: string; sessionId: string }
export interface OriginHost {
  ready(): Promise<boolean>
  send(prompt: string, requestId: string, active: () => boolean): Promise<Receipt>
  wait(operation: Operation): Promise<Outcome>
}
export interface Host {
  origin?(pin: Origin,mode?:'build'|'yolo'): OriginHost
  grant(): Promise<boolean>
  authorized?(): boolean
  target(sessionId?: string): Promise<Target>
  prepare(target: Target): Promise<void>
  send(target: Target, prompt: string, active?: () => boolean): Promise<Receipt>
  matchesInput?(target: Target, prompt: string): Promise<boolean>
  wait(target: Target, operation: Operation): Promise<Outcome>
}

export interface AppConfig {
  silentReplies?: boolean
  continuous?: boolean
  temporaryGroups?: boolean
  readOriginal?: boolean
  profile: Profile
  scope: Scope
  groups: Group[]
  historyFor: string[]
}
