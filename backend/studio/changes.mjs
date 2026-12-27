import {randomUUID} from "node:crypto";
import {lstat,realpath} from "node:fs/promises";
import {isAbsolute,relative,parse} from "node:path";
import {isConnectedAgent} from "../../shared/agents.mjs";
import {isWorkflowEnabled} from "../../shared/workflow-status.mjs";
import {createWorkflow,validateWorkflow} from "../../shared/workflows.mjs";
import {scheduleCron} from "../../shared/schedule.mjs";
import {eventTrigger} from "../../shared/task-events.mjs";
import {digest,ref,label,limited,only,reject,plain,flowOf,stamp} from "./view.mjs";

const check=(ok,reason)=>{if(!ok)reject("invalid",reason);};
const text=(s,n)=>limited(s,n) && s===s.trim() && plain(s,n)===s.replace(/\s+/g," ");
const own=(obj,key)=>Object.hasOwn(obj,key);
const currentTask=(data,id)=>{
  const found=data.entries.filter(e=>e.task===id);
  if(found.length!==1)reject("not_found");
  return found[0];
};
const hasWork=e=>Object.values(e.info.current).some(Boolean) ||
  ["running","routing","waiting","retrying","unknown","queued","stopping"].includes(e.info.latest?.status);
const rulePreview=(data,e)=>[
  "任务　"+label(e.rule),
  "执行方式　"+(e.info.workflowName||e.info.agentName||"已配置的智能体"),
  "工作目录　"+e.rule.cwd,
  "工作区权限　"+({full:"完全权限",edit:"工作区可写",read:"只读"}[e.access]||"沿用现有配置"),
  "现有要求　"+(plain(e.rule.prompt,180) || "请在 AutoLoop 查看原任务"),
  "调度　"+(e.info.paused?"已暂停":e.info.schedule.mode==="manual"?"手动":e.info.schedule.mode==="event"?"事件触发":stamp(e.rule.when)+" · "+data.timezone)
];
const keyOf=(data,e)=>[data.config.revision,data.platform.revision,e?.task,e?.line?.paused,e?.info.current,
  e?.info.latest?.run,e?.info.latest?.status,e?.waiting.map(c=>[c.id,c.version])];
const controlLabel={run:"立即运行",rerun:"从头重新运行",pause:"暂停后续调度",resume:"恢复后续调度"};
function control(desk,data,input) {
  check(only(input,["action","task","run"]) && own(controlLabel,input.action));
  const e=currentTask(data,input.task);
  const {action}=input;
  const run=action==="run" || action==="rerun";
  if(!e.line)reject("unavailable","not_loaded");
  if(action==="rerun") {
    check(Number.isSafeInteger(input.run) && input.run>0);
    if(input.run!==e.info.latest?.run)reject("conflict","newer_run");
  } else check(!own(input,"run"));
  if(action==="pause" && e.line.paused || action==="resume" && !e.line.paused)reject("conflict","already_set");
  if(run && e.line.paused)reject("denied","paused");
  if(run && hasWork(e))reject("busy","active");
  if(run && e.info.workflow && e.info.workflow!=="auto" && !data.platform.workflows.some(
    w=>ref("w",w.id)===e.info.workflow && isWorkflowEnabled(w)))reject("denied","workflow_disabled");
  const info=rulePreview(data,e);
  if(run)info.push(...(action==="rerun"?["上一轮　#"+input.run]:[]),
    "按当前任务配置启动新一轮，不重放历史事件。可能运行命令、写入文件、使用网络或产生费用。");
  if(action==="pause")info.push("暂停后续派发，已经在运行的工作会继续。");
  if(action==="resume")info.push("已排队的工作可继续派发，暂停期间错过的定时任务不会补跑。");
  return {title:controlLabel[action],info,key:keyOf(data,e),async commit(){
    // The interactive Run button cancels prior attempts. The assistant
    // exclusively uses the non-cancelling scheduler endpoint.
    const result=await desk.request("/v1/rules/"+encodeURIComponent(e.rule.name)+"/"+(run?"run":action),{});
    if(run && Number.isSafeInteger(result?.run) && result.run>0)
      return {status:"accepted",action,task:e.task,run:result.run};
    if(!run && typeof result?.changed==="boolean")
      return {status:"ok",action,task:e.task,changed:result.changed,paused:action==="pause"};
    return {status:"uncertain"};
  }};
}

const scheduleKeys={
  manual:[],hourly:["minute"],daily:["time"],weekly:["time","weekday"],monthly:["time","monthday"]
};
function schedule(input) {
  const mode=input.schedule??"manual";
  check(own(scheduleKeys,mode));
  for(const k of ["time","weekday","monthday","minute"]) {
    check(scheduleKeys[mode].includes(k)===own(input,k));
    if(k!=="time" && own(input,k))check(Number.isInteger(input[k]));
  }
  if(own(input,"time"))check(typeof input.time==="string");
  try{return scheduleCron({...input,schedule:mode});}catch{reject("invalid","schedule");}
}
async function workspace(root) {
  if(!root || typeof root!=="string" || !isAbsolute(root) || /^[/\\]{2}/.test(root) ||
    root===parse(root).root || !limited(root,2000))reject("denied","directory");
  try {
    const stat=await lstat(root,{bigint:true});
    if(stat.isDirectory() && relative(await realpath(root),root)==="")return [stat.dev,stat.ino,stat.birthtimeNs].join(":");
  }catch{}
  reject("denied","directory");
}
function workflowChoice(platform,id) {
  const enabled=platform.workflows.filter(isWorkflowEnabled);
  if(id==="auto" && enabled.length)return {id,name:"自动选择"};
  const item=enabled.find(w=>ref("w",w.id)===id);
  if(!item)reject("invalid","workflow_disabled");
  return {id:item.id,name:item.published.name};
}

async function taskEdit(desk,data,input,root) {
  check(only(input,["task","name","project","workflow","prompt","schedule","time","minute","monthday","weekday"]));
  const e=own(input,"task")?currentTask(data,input.task):null;
  if(e && hasWork(e))reject("busy","active");
  const rule=e?.rule;
  const name=input.name??(rule && label(rule));
  check(text(name,80) && !/[<>{}/\\]/.test(name));
  if(data.config.rules.rules.some(r=>r!==rule && (label(r)===name || r.name===name)))reject("conflict","duplicate");
  if(!rule)check(own(input,"project") && text(input.project,40) && own(input,"workflow") && text(input.prompt,500));
  if(own(input,"project"))check(text(input.project,40) && !!root);
  if(own(input,"prompt"))check(text(input.prompt,500));
  const directory=input.project?root:rule?.cwd;
  const identity=await workspace(directory);
  const cron=schedule(input);
  const old=rule && flowOf(desk,data.config.rules,rule);
  const selected=own(input,"workflow")?workflowChoice(data.platform,input.workflow):undefined;
  const id=selected?.id||old;
  const rename=rule && label(rule)!==name;
  const updateTarget=!rule || (selected && id!==old) || (input.project && directory!==rule.cwd) ||
    (own(input,"prompt") && input.prompt!==rule.prompt);
  const reschedule=!rule || (input.schedule && (rule.when?.cron??null)!==cron);
  if(rule && eventTrigger(rule.when) && (updateTarget || input.schedule))reject("denied","event_task");
  if(!updateTarget && !rename && !reschedule)reject("conflict","unchanged");
  if(updateTarget && !id)reject("invalid","select_workflow");
  if(updateTarget && !selected)workflowChoice(data.platform,id==="auto"?"auto":ref("w",id));
  const info=rule?rulePreview(data,e):[];
  if(!rule || rename)info.push("新任务名　"+name);
  if(input.project)info.push("项目　"+input.project,"目标目录　"+directory);
  if(selected)info.push("工作流　"+selected.name);
  if(input.prompt)info.push("任务内容　"+input.prompt);
  if(reschedule) {
    const time={hourly:"每小时第 "+input.minute+" 分钟",daily:"每天 "+input.time,
      weekly:"每周"+"日一二三四五六"[input.weekday]+" "+input.time,monthly:"每月 "+input.monthday+" 日 "+input.time};
    info.push("新调度　"+(cron?time[input.schedule]+" · "+data.timezone:"仅手动"));
  }
  if(cron && reschedule)info.push("保存后按此周期自动执行，可能产生费用。");
  if(updateTarget)info.push(rule?"所选工作流按已配置的智能体和工作区权限执行。":"新任务允许写入项目工作区，按所选工作流中的智能体执行。");
  return {title:rule?"修改任务":"新建任务",info,key:[...keyOf(data,e),identity],async commit(){
    if(!updateTarget) {
      // Schedule-only changes must preserve agent configuration, reference
      // conversations, custom runner arguments, prompts and workspace.
      await desk.mutate(data.config.revision,rules=>{
        const entry=rules.rules.find(r=>r.name===rule.name);
        if(!entry)reject("conflict");
        if(rename) {
          if(name===entry.name)delete entry.displayName;
          else entry.displayName=name;
        }
        if(reschedule)entry.when=cron?{cron}:{source:"local",types:["desk."+randomUUID().slice(0,8)]};
        if(reschedule && !cron)rules.sources.local??={name:"本机"};
      });
    } else {
      // A new target goes through the same validation and bridge as the UI.
      const when=input.schedule || !rule?{schedule:input.schedule||"manual",time:input.time,minute:input.minute,
        weekday:input.weekday,monthday:input.monthday}:rule.when?.cron?{schedule:"cron",cron:rule.when.cron}:{schedule:"manual"};
      await desk.saveTask({...when,name,revision:data.config.revision,originalName:rule?.name,agent:rule?.to,
        workflowId:id,cwd:directory,prompt:input.prompt??rule.prompt,
        ...(!rule && {workspaceAccess:"edit"})});
    }
    const {rules}=await desk.configuration();
    const saved=rules.rules.find(r=>r.name===(rule?.name??name));
    if(!saved || label(saved)!==name || reschedule && (saved.when?.cron??null)!==cron ||
      updateTarget && (saved.prompt!==(input.prompt??rule.prompt) || saved.cwd!==directory ||
      flowOf(desk,rules,saved)!==id))return {status:"uncertain"};
    return {status:"saved",task:ref("t",saved.name),schedule:stamp(saved.when),timezone:data.timezone};
  }};
}

function agentChoice(data,id) {
  const agent=data.platform.agents.find(a=>ref("a",a.id)===id && isConnectedAgent(a));
  if(!agent)reject("invalid","agent");
  return agent;
}

function workflowEdit(desk,data,input) {
  check(only(input,["workflow","name","description","preset","step","agent","instruction","label","reviewAgent","reviewInstruction"]));
  const {platform}=data;
  const old=own(input,"workflow")?platform.workflows.find(e=>ref("w",e.id)===input.workflow):undefined;
  if(own(input,"workflow") && !old)reject("not_found");
  if(old && (!isWorkflowEnabled(old) || old.errors?.length || old.moduleSyncErrors?.length))reject("denied","draft");
  if(old && (!old.draft || Object.keys(old.draft).some(k=>!["positions","modules","publishedAt"].includes(k) &&
    digest(old.draft[k]??null)!==digest(old.published[k]??null))))reject("denied","draft");
  if(old && data.entries.some(e=>e.info.workflow===input.workflow && hasWork(e)))reject("busy","active");
  for(const [field,max] of Object.entries({name:80,label:60,description:240,instruction:500,reviewInstruction:400}))
    if(own(input,field))check(text(input[field],max));
  const name=input.name??old?.draft.name;
  check(text(name,80));
  if(platform.workflows.some(w=>w!==old && [w.draft?.name,w.published?.name].includes(name)))reject("conflict","duplicate");
  const info=[];
  let flow;
  if(!old) {
    const preset=input.preset??"single";
    check(["single","review","approval"].includes(preset) && !own(input,"step") && own(input,"instruction"));
    if(preset!=="review")check(!own(input,"reviewAgent") && !own(input,"reviewInstruction"));
    const agent=agentChoice(data,input.agent);
    flow=createWorkflow(agent.id,preset);
    const primary=flow.nodes[0];
    primary.name=input.label||primary.name;
    primary.prompt=input.instruction+"\n任务内容：{{input}}";
    info.push("新工作流　"+name,"处理步骤　"+primary.name,"智能体　"+agent.name,"要求　"+input.instruction);
    if(preset==="review") {
      const agent2=agentChoice(data,input.reviewAgent??input.agent);
      const review=flow.nodes[1];
      review.agentId=agent2.id;
      if(input.reviewInstruction)review.prompt=input.reviewInstruction+"\n原始任务：{{input}}\n处理结果：{{output}}";
      info.push("复核智能体　"+agent2.name,"复核要求　"+(input.reviewInstruction||"检查完成情况并给出改进意见"));
    }
    if(preset==="approval")info.push("处理后等待本人审核。");
  } else {
    check(!["preset","reviewAgent","reviewInstruction"].some(k=>own(input,k)));
    flow=structuredClone(old.draft);
    info.push("现有工作流　"+flow.name);
    if(name!==flow.name)info.push("改名为　"+name);
    if(["agent","instruction","label","step"].some(k=>own(input,k))) {
      const step=flow.nodes.find(n=>ref("s",n.id)===input.step);
      if(!step || step.type!=="agent")reject("invalid","step");
      info.push("修改步骤　"+step.name);
      if(input.label) {
        step.name=input.label;
        info.push("新步骤名　"+step.name);
      }
      if(input.agent) {
        const agent=agentChoice(data,input.agent);
        step.agentId=agent.id;
        info.push("改用智能体　"+agent.name);
      }
      if(input.instruction) {
        const fields=step.inputFields||[];
        if(fields.some(k=>!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)))reject("invalid","step");
        step.prompt=[input.instruction,...fields.map(k=>k+"　{{"+k+"}}")].join("\n");
        info.push("本步骤的要求将替换为",step.prompt);
      }
    }
    const linked=data.entries.filter(e=>e.info.workflow===input.workflow);
    info.push("已关联的普通任务　"+linked.length+" 个。引用此流程的模块也可能更新。");
  }
  flow.name=name;
  if(input.description) {
    flow.description=input.description;
    info.push("说明　"+input.description);
  }
  if(old && digest(old.draft)===digest(flow))reject("conflict","unchanged");
  if(!old && validateWorkflow(flow,platform.agents).length)reject("invalid","workflow");
  info.push("保存并发布，后续执行使用新版本。本次不会启动工作流。");
  return {title:old?"修改并发布工作流":"创建并发布工作流",info,key:keyOf(data),async commit(){
    await desk.saveWorkflow({workflow:flow,revision:platform.revision,publish:true});
    const saved=(await desk.platform.read()).workflows.find(w=>w.id===flow.id);
    if(!isWorkflowEnabled(saved) || saved.published.name!==name || saved.errors?.length)return {status:"uncertain"};
    return {status:"saved",workflow:ref("w",flow.id),published:true};
  }};
}

// Review and commit are separate calls. The approval covers only the
// exact change, current target, scheduler state and registered directory.
export async function prepare(desk,data,name,args,root) {
  if(!["autoloop_control","autoloop_task","autoloop_workflow"].includes(name) ||
     root!==undefined && (name!=="autoloop_task" || !args?.project))reject();
  const plan=name==="autoloop_control"?control(desk,data,args):
    name==="autoloop_task"?await taskEdit(desk,data,args,root):workflowEdit(desk,data,args);
  const detail=plan.info.join("\n");
  if(detail.length>2800 || /[\p{Cf}\u0000-\u0009\u000b-\u001f]/u.test(detail))reject("denied","preview");
  const stamp=digest([name,args,root,plan.key,plan.title,detail]);
  return {title:plan.title,detail,stamp,commit:plan.commit};
}
