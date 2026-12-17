import type {AppConfig, Feed, Host, Incoming, Profile, Receipt, Scope, Status, Target, TextMessage} from './types.js'

const profile = {profile:'sample:reader',corpId:'sample',userId:'reader',name:'示例组织 · 演示账号'}
export function example(): AppConfig {
  return {
    profile, groups:[{id:'orchard',name:'春季发布会'},{id:'studio',name:'设计小组'}],
    scope:{directMessages:false, mentions:false, selectedGroupIds:['orchard','studio']},
    historyFor:['orchard','studio']
  }
}
export function forwardExample(): AppConfig {
  const c = example()
  return { ...c, scope:{ ...c.scope, directMessages:true }, historyFor:[] }
}

/** In-memory fixtures do not launch DWS, request permissions or use any model. */
export class DemoFeed implements Feed {
  private rows: TextMessage[] = []
  async profiles() { return [profile] }
  async search(_p:Profile, query:string) { return example().groups.filter(g => g.name.includes(query)) }
  async listen(p:Profile, scope:Scope, emit:(item:Incoming)=>void, status:(s:Status)=>void) {
    const time = Date.now() - 240_000
    const message = (conversationId:string, messageId:string, sender:string, text:string, minutes:number):TextMessage =>
      ({corpId:p.corpId,userId:p.userId,conversationId,messageId,sender,text,time:time + 60_000*minutes})
    this.rows = [
      message('orchard','earlier','林禾','演示暂定周四，地点还是一楼报告厅。',0),
      message('studio','brief','小周','新版海报的交稿时间是周三。',0),
      message('orchard','first','小夏','演示改到周五可以吗？',1),
      message('studio','second','小周','新配色已确认，能提前交稿吗？',2),
      {...message('orchard','third','林禾','那就上午十点 ✅',3),quoteId:'first'}
    ]
    if (scope.directMessages) {
      this.rows[4] = message('chat','third','林禾','我周五上午十点可以，到时见。',3)
      const start=Date.now()
      for (const i of [2,3,4]) this.rows[i].time=start+(i-2)*1000
      status({state:'ready'})
    }
    for (const groupId of scope.selectedGroupIds) status({state:'ready',groupId})
    for (const i of [2,3,4,2]) emit({...this.rows[i],rule:this.rows[i].conversationId==='chat'?'direct':'group'})
    return async () => {}
  }
  async read(_p:Profile, item:Incoming, history:boolean) {
    const current = this.rows.find(m => m.messageId===item.messageId)!
    return {current, history:history?this.rows.filter(m => m.time < current.time &&
      m.conversationId === item.conversationId):[], gaps:[], verified:true}
  }
}
export class DemoHost implements Host {
  readonly calls: { sessionId:string; prompt:string }[] = []
  private sessions=0
  async grant() { return true }
  async target(sessionId?:string):Promise<Target> {
    return {host:'demo',projectId:'demo',workspace:'演示工作区',...(sessionId ? {sessionId}: {})}
  }
  async prepare(_target:Target) {}
  async send(target:Target,prompt:string):Promise<Receipt> {
    const sessionId = target.sessionId ?? 'demo-' + ++this.sessions
    this.calls.push({sessionId,prompt})
    return {created:!target.sessionId, sessionId, projectId:'demo', admission:'accepted', delivery:'start_now',
      operation:{commandId:'demo-' + this.calls.length}}
  }
  async wait() { return 'completed' as const }
}
