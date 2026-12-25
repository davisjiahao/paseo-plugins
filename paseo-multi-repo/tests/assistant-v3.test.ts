import test from "node:test";
import assert from "node:assert/strict";
import { assistantRows } from "../client/sidebar/assistant-rows";
test("主、当前、置顶、最近按主机去重，归档可恢复",()=>{
 const rows=Array.from({length:38},(_,i)=>({agent:{hostId:"a",id:String(i),title:"测试"+i,lastActivityAt:new Date(i).toISOString()},isPrimary:i===1,key:"a:"+i})) as any[];
 rows.push(rows[1],{...rows[37],key:"b:37",agent:{...rows[37].agent,hostId:"b"}});
 const model=assistantRows(rows,"a:4",{"a:8":{pin:true},"a:37":{archived:true}});
 assert.deepEqual(model.top.map(i=>i.key),["a:1","a:4","a:8","b:37"]);
 assert.equal(model.live.length,38);
 assert.equal(model.archived.length,1);
 assert.equal(assistantRows(rows,"a:4",{}).archived.length,0);
});

import { preferences, assistantGroup } from "../client/sidebar/assistant-rows";
test("Rev1 首次展开，迁移旧 false，独立记住明确偏好",()=>{
 const map=new Map<string,string>();
 const storage={getItem:(k:string)=>map.get(k)??null,setItem:(k:string,v:string)=>map.set(k,v)};
 const host=preferences("a",storage);
 assert.equal(host.read().expanded,true);
 map.set("paseo.personal-assistant.v3.a",JSON.stringify({expanded:false,rows:{"a:1":{pin:true}}}));
 assert.equal(host.read().expanded,true);
 assert.ok(host.read().rows["a:1"].pin);
 host.save(false,host.read().rows);
 assert.equal(preferences("a",storage).read().expanded,false);
 assert.equal(preferences("b",storage).read().expanded,true);
});
test("Rev1 只折叠绑定分组，过滤豁免，主动展开保留",()=>{
 const group={groupKey:"a:g",hostId:"a",entries:[{workspace:{id:"w",hostId:"a"}}]};
 const primary={hostId:"a",workspaceId:"w"};
 assert.equal(assistantGroup(group,primary,false,undefined),true);
 assert.equal(assistantGroup(group,primary,true,undefined),false);
 assert.equal(assistantGroup(group,primary,false,false),false);
 assert.equal(assistantGroup(group,{...primary,hostId:"b"},false,undefined),null);
 assert.equal(assistantGroup(group,{...primary,workspaceId:"other"},false,undefined),null);
 assert.equal(assistantGroup(group,null,false,undefined),null);
});

import { resolvePersonalAssistantState } from "../client/sidebar/personal-assistant-model";
test("子任务独立归属、去重、非首屏、待确认优先与终态",()=>{
 const roots=Array.from({length:8},(_,i)=>({hostId:"h",id:"r"+i,workspaceId:"w",provider:"hermes",status:i===0?"running":"idle",metadata:{"paseo.assistantOwner":"personal-assistant","paseo.assistantRole":i?"branch":"primary"}}));
 const child={id:"child",hostId:"h",parentAgentId:"r1",workspaceId:"other",provider:"codex",title:"同名"};
 for(const [status,pending] of [["running",false],["running",true],["running",false],["idle",false]] as const){
 const c={...child,status,requiresAttention:pending,attentionReason:pending?"permission":null};
 const state=resolvePersonalAssistantState({currentHostId:"h",workspaces:[],agents:[...roots,c,c,{...c,hostId:"x",id:"else"},
 {...child,id:"closed",status:"closed"},{...child,id:"archived",archivedAt:"today",status:"running"},
 {...child,id:"grand",parentAgentId:"child",status},{...child,id:"last",parentAgentId:"r7",status},
 {...child,id:"unrelated",parentAgentId:"not-assistant",status}] as any});
 const q=state.allAssistantSessions.find(r=>r.agent.id==="r1")!;
 assert.equal(state.allAssistantSessions.find(r=>r.agent.id==="r0")!.childActivity?.length,0);
 assert.equal(q.isRunning,false);assert.equal(q.childActivity?.length,status==="idle"?0:2);
 assert.equal(state.childActivity?.filter(x=>x.pending).length,pending?1:0);
 assert.equal(state.childActivity?.filter(x=>!x.pending).length,status==="idle"?0:pending?2:3);
 }
});
