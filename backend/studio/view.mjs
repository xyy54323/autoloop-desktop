// Projection for a trusted local desktop. Only registered, ordinary tasks
// participate. Do not call the UI snapshot here: it reconciles cancelled runs
// on disk, while status requests and notification subscriptions are read-only.
import {createHash} from "node:crypto";
import {lstat,readdir,readFile} from "node:fs/promises";
import {join} from "node:path";
import {isConnectedAgent} from "../../shared/agents.mjs";
import {feishuSource,feishuWorkspace} from "../../shared/feishu.mjs";
import {followupRule} from "../../shared/task-identity.mjs";
import {scheduleOf} from "../../shared/schedule.mjs";
import {historyKey,nativeFinished,workflowFinished} from "../../shared/history.mjs";
import {isWorkflowEnabled} from "../../shared/workflow-status.mjs";
import {historyRun} from "../../shared/run-visuals.mjs";
import {waitingSession,matchesWaitingCard} from "../workflow-approval.mjs";

export const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const ref=(kind,id)=>kind+"_"+digest(id).slice(0,16);
export const label=rule=>rule.displayName||rule.name;
export const active=status=>["running","routing","waiting","queued","retrying","unknown","stopping"].includes(status);
export const object=x=>x!==null && typeof x==="object" && !Array.isArray(x);
export const limited=(v,n)=>typeof v==="string" && v.trim() && v.length<=n && !/[\p{Cc}\p{Cf}]/u.test(v);
export const reject=(status="invalid",reason)=>{throw Object.assign(Error(status),{status,reason});};
export const only=(obj,keys)=>object(obj) && Object.keys(obj).every(k=>keys.includes(k));
const privateValue=/(?:[a-z]:[\\/]|\\\\|https?:\/\/|\/(?:Users|home|root|var|tmp|etc)\/|(?:secret|credential|password|api[_ -]?key|bearer|token|authorization|cookie|凭据|口令|令牌|密码|密钥|验证码|私钥)|sk-[a-zA-Z0-9_-]{8}|gh[pousr]_|[A-Za-z0-9_-]{32}|[\p{Cf}\u0000-\u0008\u000b-\u001f]|[<>{}\x60])/iu;
export function plain(text,max=90) {
  if(typeof text!=="string" || !text.trim() || text.length>12000 || privateValue.test(text))return;
  const line=text.replace(/\s+/g," ").trim();
  return line.length>max?Array.from(line).slice(0,max-1).join("")+"…":line;
}
const instant=text=>typeof text==="string" && Number.isFinite(Date.parse(text))?new Date(text).toISOString():undefined;
const count=v=>Number.isSafeInteger(v) && v>0?v:0;
export const stamp=when=>when?.cron?String(when.cron):scheduleOf({when}).mode;
function publicSchedule(rule) {
  const {mode,time,minute,monthday,weekday,cron}=scheduleOf(rule);
  if(mode==="manual" || mode==="event")return {mode};
  if(mode==="cron")return {mode,cron:/^[0-9*, /-]+$/.test(cron)?cron:undefined};
  return {mode,...(mode==="hourly"?{minute:Number(minute)}:{time}),
    ...(mode==="weekly" && {weekday:Number(weekday)}),...(mode==="monthly" && {monthday:Number(monthday)})};
}
export function taskRules(desk,rules) {
  return rules.rules.filter(r=>!desk.platform.isTestRule(r,rules.agents) && !followupRule(r) &&
    !feishuWorkspace(r) && r.when?.source!==feishuSource);
}
export function flowOf(desk,rules,rule) {
  return desk.platform.workflowOf(rule,rules.agents);
}
const nodeType=t=>["agent","approval","module","condition","set","python"].includes(t)?t:"other";
export function workflowInfo(entry,steps=false) {
  const flow=entry.draft??entry.published;
  return {workflow:ref("w",entry.id),name:plain(flow?.name)||"工作流",enabled:isWorkflowEnabled(entry),
    ...(steps && {steps:(flow?.nodes||[]).map(n=>({step:ref("s",n.id),type:nodeType(n.type),
      label:plain(n.name)||"步骤",...(n.type==="agent" && {agent:ref("a",n.agentId)})})).slice(0,64)})};
}

const chainFields=["id","autoloopRun","originAutoloopRun","workflowId","createdAt","updatedAt","status","testId","summary","error","node"];
// Cache just the small projection, never prompts, conversation turns,
// checkpoint state, files, event text, commands or agent traces.
export function flowReader(directory) {
  const cache=new Map();
  return async(state,history)=>{
    const rows=new Map(),hidden=new Set(history.workflow);
    const ids=await readdir(directory,{withFileTypes:true}).catch(e=>e.code==="ENOENT"?[]:Promise.reject(e));
    const present=new Set();
    for(const item of ids) {
      if(!item.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(item.name))continue;
      const id=item.name,path=join(directory,id,"run.json");
      present.add(id);
      let row;
      try {
        const stat=await lstat(path,{bigint:true});
        if(!stat.isFile() || stat.size>32n*1024n*1024n)continue;
        const tag=[stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
        const cached=cache.get(id);
        if(cached?.tag===tag)row=cached.row;
        else {
          const run=JSON.parse(await readFile(path,"utf8"));
          if(run.id!==id || run.testId)continue;
          row=Object.fromEntries(chainFields.map(k=>[k,run[k]]));
          row.incomplete=run.state?.workflow_outcome==="incomplete";
          row.summary=plain(run.summary || run.finalText,360);
          row.error=plain(run.error,360);
          row.stage=plain(run.workflow?.nodes?.find(n=>n.id===run.node)?.name);
          row.closed=run.status==="waiting" && (state.recentCards??[]).some(c=>
            c.state==="closed" && !c.decidedAt && waitingSession(c)===id && matchesWaitingCard(run,id,c));
          if(run.status!=="waiting")cache.set(id,{tag,row});
        }
      }catch{continue;}
      if(hidden.has(historyKey(row)) && workflowFinished({state:row.status}))continue;
      const runId=row.autoloopRun;
      if(!Number.isSafeInteger(runId))continue;
      if(!rows.has(runId) || String(rows.get(runId).updatedAt)<String(row.updatedAt))
        rows.set(runId,row);
    }
    for(const id of cache.keys())if(!present.has(id))cache.delete(id);
    return rows;
  };
}

export function runInfo(run,flow,line) {
  const adjusted=historyRun(run,flow);
  let status=adjusted.state;
  if(run.stopping && run.state==="claimed")status="stopping";
  else if(run.state==="claimed")status=flow?.status==="routing"?"routing":"running";
  else if(run.state==="queued")status=run.attempts>0 || run.error?"retrying":"queued";
  else if(run.state==="cancelled" && run.error && run.attempts>0)status="failed";
  else if(run.state==="nothing")status="done";
  else if(run.state==="done" && flow?.closed)status="cancelled";
  else if(run.state==="done" && ["running","routing"].includes(flow?.status))status=flow.status;
  if(!["done","incomplete","failed","cancelled"].includes(status) && !active(status))status="unknown";
  const reason=["failed","retrying","incomplete"].includes(status)?plain(adjusted.error||flow?.error||run.error,320):undefined;
  const summary=plain(flow?.summary||adjusted.summary,360);
  return {run:run.id,status,created:instant(run.createdAt),updated:instant(flow?.updatedAt||run.finishedAt||run.claimedAt||run.createdAt),
    ...(line?.paused && {schedulePaused:true}),...(flow?.stage && {stage:flow.stage}),
    ...(reason && {reason}),...(summary && {summary})};
}

export async function snapshot(desk,{before,flows=flowReader(join(desk.platform.directory,"runs"))}={}) {
  const [config,platform,state,history]=await Promise.all([desk.configuration(),desk.platform.read(),
    desk.request("/v1/state"+(before?"?before="+before:"")),desk.history.read()]);
  const {rules}=config;
  if(!Array.isArray(state?.runs) || !Array.isArray(state?.lines) || !Number.isSafeInteger(state.seq))reject("offline");
  const rows=await flows(state,history),hidden=new Set(history.native);
  const entries=taskRules(desk,rules).map(rule=>{
    const line=state.lines.find(l=>l.name===rule.name);
    const workflow=flowOf(desk,rules,rule);
    const task=ref("t",rule.name);
    const runs=state.runs.filter(r=>r.rule===rule.name && (!hidden.has(historyKey(r)) || !nativeFinished(r)))
      .map(r=>runInfo(r,rows.get(r.id),line)).sort((a,b)=>b.run-a.run);
    const waiting=(state.cards??[]).filter(c=>c.kind==="ask" && c.rule===rule.name && c.state!=="closed" && !c.closedAt && !c.decidedAt);
    const totals=line?.totals;
    // AutoLoop's queued total already includes runs in retry backoff.
    const retrying=count(totals?.retrying);
    const current={running:count(totals?.running),queued:Math.max(0,count(totals?.queued)-retrying),retrying,
      waiting:Math.max(waiting.length,Number(runs[0]?.status==="waiting")),unknown:count(totals?.unknown)};
    const info={task,name:plain(label(rule))||"任务",loaded:!!line,paused:!!line?.paused,
      schedule:publicSchedule(rule),current,next:instant(line?.next),
      ...(workflow?{workflow:workflow==="auto"?"auto":ref("w",workflow),
        workflowName:workflow==="auto"?"自动选择":plain(platform.workflows.find(w=>w.id===workflow)?.published?.name)}:
        {agentName:plain(rules.agents[rule.to]?.name)}),latest:runs[0]};
    const access=desk.platform.workspaceAccessOf(rule,rules.agents) || (!workflow && rules.agents[rule.to]?.access);
    return {task,rule,line,info,runs,waiting,access};
  });
  return {config,platform,state,entries,timezone:rules.timezone||state.timezone||"Asia/Shanghai"};
}

export function query(data,args) {
  const {view="current",task,workflow}=args;
  if(!only(args,["view","task","before","workflow"]) || !["current","tasks","history","options","workflow"].includes(view))
    reject();
  const {entries,platform,state,timezone}=data;
  const selected=task?entries.filter(e=>e.task===task):entries;
  if(task && selected.length!==1)reject("not_found");
  const at=instant(state.now)??new Date().toISOString();
  if(view==="options")return {status:"ok",at,timezone,
    agents:platform.agents.filter(isConnectedAgent).map(a=>({agent:ref("a",a.id),name:plain(a.name)||"智能体"})),
    workflows:platform.workflows.map(w=>workflowInfo(w))};
  if(view==="workflow") {
    const item=platform.workflows.find(w=>ref("w",w.id)===workflow);
    if(!item)reject("not_found");
    return {status:"ok",at,...workflowInfo(item,true)};
  }
  if(view==="history") {
    const items=selected.flatMap(e=>e.runs.map(r=>({task:e.task,name:e.info.name,...r}))).sort((a,b)=>b.run-a.run);
    return {status:"ok",at,timezone,items,
      ...(state.hasMore && Number.isSafeInteger(state.nextBefore) && {nextBefore:state.nextBefore})};
  }
  const counts={running:0,queued:0,retrying:0,waiting:0,unknown:0};
  for(const e of selected)for(const field in counts)counts[field]+=e.info.current[field];
  const matches=view==="tasks"?selected:selected.filter(e=>Object.values(e.info.current).some(Boolean));
  return {status:"ok",at,timezone,counts,total:selected.length,items:matches.map(e=>e.info)};
}
