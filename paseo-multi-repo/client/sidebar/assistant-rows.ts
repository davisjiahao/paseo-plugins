import type { AssistantSessionSummary } from "./personal-assistant-model";
import { toHostScopedKey, type AgentLike } from "./sidebar-model";

export type RowPreferences = Record<string,{name?:string;pin?:boolean;archived?:boolean}>;
export function assistantRows<A extends AgentLike>(owned:readonly AssistantSessionSummary<A>[],current:string|null,prefs:RowPreferences){
  // 上游先判归属。这里只认宿主和会话标识，不用会话名或工作区名。
  const rows=new Map<string,AssistantSessionSummary<A>>();
  for(const item of owned){
    const k=toHostScopedKey(item.agent.hostId,item.agent.id);
    if(!rows.has(k)||item.isPrimary)rows.set(k,{...item,key:k});
  }
  const rank=(i:AssistantSessionSummary<A>)=>i.isPrimary?0:i.key===current?1:prefs[i.key]?.pin?2:3;
  const ts=(i:AssistantSessionSummary<A>)=>Date.parse(i.agent.lastActivityAt||i.agent.createdAt||"")||0;
  const sorted=[...rows.values()].sort((a,b)=>rank(a)-rank(b)||ts(b)-ts(a)||a.key.localeCompare(b.key));
  const hidden=(i:AssistantSessionSummary<A>)=>!i.isPrimary&&prefs[i.key]?.archived;
  const live=sorted.filter(i=>!hidden(i));
  return {top:live.slice(0,4),live,archived:sorted.filter(hidden)};
}

interface PreferenceStorage {getItem(key:string):string|null;setItem(key:string,value:string):void}
export function preferences(host:string|null, provided?:PreferenceStorage){
  const key="paseo.personal-assistant.v3."+encodeURIComponent(host??"");
  const storage=()=> provided ?? (globalThis as {localStorage?:PreferenceStorage}).localStorage;
  return {
    read(){
      try{
        const value=JSON.parse(storage()?.getItem(key)||"{}");
        return {expanded:value?.explicitExpansion===true ? value.expanded!==false : true,rows:(value?.rows && typeof value.rows==="object"?value.rows:{}) as RowPreferences};
      }catch{return {expanded:true,rows:{} as RowPreferences};}
    },
    save(expanded:boolean,rows:RowPreferences){
      try{
        if(!host||!storage())return false;
        storage()!.setItem(key,JSON.stringify({expanded,rows,explicitExpansion:true}));
        return true;
      }catch{return false;}
    },
  };
}

// 仅已确定的主会话可以决定默认折叠对象。搜索临时展开，不写偏好。
export function assistantGroup(
  group: {hostId:string; entries:readonly {workspace:{hostId:string;id:string}}[]},
  primary: {hostId:string; workspaceId?:string|null}|null,
  searching:boolean, preference:boolean|undefined,
) {
  if (!primary?.workspaceId || primary.hostId!==group.hostId || !group.entries.some(
    ({workspace:w})=>w.id===primary.workspaceId && w.hostId===primary.hostId
  )) return null;
  return searching ? false : preference ?? true;
}

export function assistantFolderPreference(key:string, write?:boolean) {
  try {
    const storage=(globalThis as {localStorage?:PreferenceStorage}).localStorage;
    const name="paseo.personal-assistant.folder.v1."+key;
    if(write!==undefined) storage?.setItem(name, String(write));
    const raw=storage?.getItem(name);
    return raw==="true"?true:raw==="false"?false:undefined;
  } catch {return undefined;}
}
