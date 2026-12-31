// Real CLI processes + real Worker/storage. All credentials and networking are fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import { d1 } from "./d1.ts";
import { EXPORT_TABLES } from "../src/export.ts";
import { verifyPublicBundle, SEALED_URI } from "../src/sealed-keys.ts";
import { wakeNet, DOH_URL } from "../src/wake-target.ts";
const root=fileURLToPath(new URL("../../",import.meta.url));
test("two local CLIs pair, seal and locally open messages while both servers store only ciphertext",async t=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"sealed-pairing-"));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const envs:Record<string,any>={},dirs:Record<string,string>={},ids:Record<string,string>={},bundles:Record<string,any>={},records:any[]=[];
 // Every in-process Worker side channel is captured for the plaintext-exclusion scans:
 // wake webhooks, A2A push deliveries, any other outbound fetch (card reads) and structured logs.
 const messageEvents:any[]=[],wakes:any[]=[],pushes:any[]=[],workerFetches:any[]=[],logs:string[]=[],cliRuns:any[]=[],privateTexts:string[]=[];
 const originalFetch=globalThis.fetch,originalDeliver=wakeNet.deliver;
 globalThis.fetch=(async(input:any,init:any={})=>{
  const request=new Request(input,init);
  // Push targets pass the public-DNS gate with a fixed public answer; nothing leaves the process.
  if(new URL(request.url).origin===new URL(DOH_URL).origin)return Response.json({Status:0,Answer:[{type:1,data:"1.2.3.4"}]});
  const body=["GET","HEAD"].includes(request.method)?"":await request.text();
  workerFetches.push({url:request.url,headers:Object.fromEntries(request.headers),body});
  if(new URL(request.url).hostname==="hook.example.net"){wakes.push({url:request.url,body});return new Response("accepted",{status:202});}
  return originalFetch(new Request(request,{body:body||undefined}));
 }) as typeof fetch;
 const consoleMethods=["log","info","warn","error"] as const,originalConsole=Object.fromEntries(consoleMethods.map(m=>[m,console[m]]));
 for(const m of consoleMethods)console[m]=(...values:any[])=>{logs.push(values.map(v=>typeof v==="string"?v:JSON.stringify(v)).join(" "));(originalConsole[m] as any)(...values);};
 // Pinned peer deliveries (A2A push) are captured instead of opening a socket.
 wakeNet.deliver=async(url:string,init:RequestInit)=>{const body=typeof init.body==="string"?init.body:"";const entry={url,headers:Object.fromEntries(new Headers(init.headers)),body};if(url==="https://events.example.net/messages"){messageEvents.push(entry);workerFetches.push(entry);return new Response("",{status:200});}pushes.push(entry);workerFetches.push(entry);const own=/^https:\/\/(alice|bob)\.example\.com\/push$/.exec(url);return own?dispatch(own[1],new Request(url,{method:"POST",headers:entry.headers,body})):new Response("",{status:200});};
 t.after(()=>{globalThis.fetch=originalFetch;wakeNet.deliver=originalDeliver;for(const m of consoleMethods)console[m]=originalConsole[m] as any;});
 for(const name of ["alice","bob"]){
  envs[name]={DB:d1(new URL("../migrations/",import.meta.url)),PUBLIC_URL:`https://${name}.example.com`,OWNER_TOKEN:"dummy-owner",AGENT_NAME:name,A2A_SEALED_ENABLED:"1",WAKE_BUSY_SECONDS:"0",WAKE_DEBOUNCE_SECONDS:"0",WAKE_PRESET:"generic",WAKE_WEBHOOK_URL:"https://hook.example.net/wake",WAKE_WEBHOOK_KEY:"dummy-hook-key",RATE_PER_MIN:"1000",ENABLE_CRON:"1",MESSAGE_EVENT_URL:"https://events.example.net/messages",MESSAGE_EVENT_SECRET:"synthetic-message-feed-key-1234567890"};
  dirs[name]=path.join(tmp,name);fs.mkdirSync(dirs[name],{mode:0o700});fs.mkdirSync(path.join(dirs[name],"node_modules/@a2a-exposed"),{recursive:true});
  fs.symlinkSync(path.join(root,"encryption"),path.join(dirs[name],"node_modules/@a2a-exposed/encryption"));
  fs.writeFileSync(path.join(dirs[name],"config.env"),`A2A_BASE_URL=https://${name}.example.com\nA2A_OWNER_TOKEN=dummy-owner\n`,{mode:0o600});
 }
 const dispatch=async(name:string,request:Request)=>{const pending:Promise<any>[]=[];const res=await worker.fetch(request,envs[name],{waitUntil:(p:Promise<any>)=>pending.push(p),passThroughOnException(){}} as any);await Promise.allSettled(pending);return res;};
 const owner=(name:string,route:string,method="GET",body?:any)=>dispatch(name,new Request(`https://${name}.example.com${route}`,{method,headers:{authorization:"Bearer dummy-owner","content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})}));
 let trackingFailure=false;
 let pollFault: string|null=null;
 let conflictingReply: any=null, hideNotice=false;
 let publishError:{status:number,error:string}|null=null;
 let refuseSend: "encryption_disabled" | "peer_keys_missing" | "sealed_invalid" | "unknown" | "unknown_reason" | null=null;
 const server=http.createServer(async(req,res)=>{try{
  const name=String(req.headers["x-test-agent"]);let body="";for await(const chunk of req)body+=chunk;records.push({name,path:req.url,body});
  if(trackingFailure && req.url==="/owner/outbound" && req.method==="POST"){res.writeHead(503);res.end("tracking unavailable");return;}
  if(publishError && req.url==="/owner/sealed-key" && req.method==="PUT"){res.writeHead(publishError.status,{"content-type":"application/json"});res.end(JSON.stringify({error:publishError.error}));return;}
  const headers=new Headers();for(const [k,v]of Object.entries(req.headers))if(typeof v==="string"&&!["host","x-test-agent","connection"].includes(k))headers.set(k,v);
  if((refuseSend==="sealed_invalid"||refuseSend==="unknown"||refuseSend==="unknown_reason")&&req.url==="/"&&req.method==="POST"){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({jsonrpc:"2.0",id:JSON.parse(body).id,error:{code:refuseSend==="unknown"?-32603:-32602,message:"untrusted-private-error",data:{reason:refuseSend==="sealed_invalid"?"sealed_invalid":"__proto__"}}}));return;}
  const originalFlag=envs[name].A2A_SEALED_ENABLED;
  const keyRow=refuseSend==="peer_keys_missing"&&req.url==="/"&&req.method==="POST"?await envs[name].DB.prepare("SELECT label,sealed_requester FROM peers WHERE sealed_requester IS NOT NULL LIMIT 1").first():null;
  if(refuseSend==="encryption_disabled"&&req.url==="/"&&req.method==="POST")envs[name].A2A_SEALED_ENABLED="";
  if(keyRow)await envs[name].DB.prepare("UPDATE peers SET sealed_requester=NULL WHERE label=?").bind(keyRow.label).run();
  let result:Response;
  try{result=await dispatch(name,new Request(`https://${name}.example.com${req.url}`,{method:req.method,headers,...(["GET","HEAD"].includes(req.method!)?{}:{body})}));}
  finally{envs[name].A2A_SEALED_ENABLED=originalFlag;if(keyRow)await envs[name].DB.prepare("UPDATE peers SET sealed_requester=? WHERE label=?").bind(keyRow.sealed_requester,keyRow.label).run();}
  let responseBody=await result.text();
  if(hideNotice)responseBody=responseBody.replace(/,\s*"replyNotice":\s*true/,"");
  if(pollFault&&req.url==="/"&&req.method==="POST"&&["GetTask","tasks/get"].includes(JSON.parse(body).method)){
   const payload=JSON.parse(responseBody);const task=payload.result;
   if(pollFault==="context")task.contextId="forged-context";
   if(pollFault==="plaintext")task.history=[{messageId:"forged",role:"user",parts:[{kind:"text",text:"untrusted-poll-plaintext"}]}];
   if(pollFault==="tampered")task.history[0].parts[0].data.signature="A".repeat(86);
   if(pollFault==="reply-conflict"){task.status.message.messageId=conflictingReply.header.messageId;task.status.message.parts[0].data=conflictingReply;}
   if(pollFault==="reply-tampered")task.status.message.parts[0].data.signature="A".repeat(86);
   if(pollFault==="reply-rerouted")task.status.message.taskId="other-task";
   if(pollFault==="decoration"){task.status.message={parts:[{text:"untrusted-poll-plaintext"}]};task.artifacts=[{parts:[{text:"untrusted-poll-plaintext"}]}];task.locallyOpened=true;}
   responseBody=JSON.stringify(payload);
  }
  res.writeHead(result.status,Object.fromEntries(result.headers));res.end(responseBody);
 }catch(error){res.writeHead(500);res.end(String(error));}});
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));t.after(()=>{server.closeAllConnections();server.close();});
 const hook=path.join(tmp,"fetch.mjs"),port=(server.address()as any).port;
 fs.writeFileSync(hook,`if(process.env.FIXTURE_OLD_INIT){const now=Date.now()-40*86400000;Date.now=()=>now;}const original=globalThis.fetch;globalThis.fetch=(url,init={})=>{const u=new URL(url);if(!/^(alice|bob)\\.example\\.com$/.test(u.hostname))throw Error('nonfixture network refused');const headers=new Headers(init.headers);headers.set('x-test-agent',u.hostname.split('.')[0]);return original('http://127.0.0.1:${port}'+u.pathname+u.search,{...init,headers});};`);
 const mcpOutputs:any[]=[];
 const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(A2A_|PEER_|WAKE_|CF_|CLOUDFLARE_|UPSTREAM_|APPROVAL_|EVENT_|HOSTED_)/.test(k)));
 const cli=(name:string,args:string[],enabled:boolean|string=true,input?:string):Promise<any>=>new Promise(resolve=>{
  const ch=spawn(process.execPath,["--import",hook,path.join(root,"cli/bin/a2a-exposed.mjs"),...args],{env:{...clean,A2A_CONFIG_DIR:dirs[name],A2A_SEALED_ENABLED:typeof enabled==="string"?enabled:enabled?"1":"",DO_NOT_TRACK:"1",A2A_NO_UPDATE_CHECK:"1",...(args[0]==="keys"&&args[1]==="init"?{FIXTURE_OLD_INIT:"1"}:{})},stdio:[input===undefined?"ignore":"pipe","pipe","pipe"]});if(input!==undefined){ch.stdin?.on("error",()=>{});ch.stdin?.end(input);}let out="",err="";ch.stdout.setEncoding("utf8");ch.stderr.setEncoding("utf8");ch.stdout.on("data",b=>out+=b);ch.stderr.on("data",b=>err+=b);ch.on("close",code=>{const result={code,out,err};cliRuns.push({args,...result});resolve(result);});
 });
 const mcp=async(name:string,tool:string,args:any,enabled=true)=>{
  const frames=[{jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"fixture",version:"1"}}},{jsonrpc:"2.0",method:"notifications/initialized"},{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:tool,arguments:args}}];
  const result=await cli(name,["mcp"],enabled,frames.map(f=>JSON.stringify(f)).join("\n")+"\n");
  assert.equal(result.code,0,result.err);const lines=result.out.trim().split("\n").map((s:string)=>JSON.parse(s));assert.equal(lines.length,2,result.out);assert.equal(lines[1].id,2);
  mcpOutputs.push(result);return lines[1].result;
 };
 for(const name of ["alice","bob"]){
  const stores=await cli(name,["keys","stores","--json"]);assert.equal(stores.code,0,stores.err);
  const noConsent=await cli(name,["keys","init","--store","keychain","--card-url",`https://${name}.example.com/.well-known/agent-card.json`,"--json"]);assert.equal(noConsent.code,1);assert.match(noConsent.err,/--allow-os-consent/);
  const off=await cli(name,["keys","stores","--json"],false);assert.equal(off.code,1);assert.match(off.err,/disabled/);
  const init=await cli(name,["keys","init","--store","file","--card-url",`https://${name}.example.com/.well-known/agent-card.json`,"--json"]);assert.equal(init.code,0,init.err);
  const data=JSON.parse(init.out);ids[name]=data.id;bundles[name]=data.bundle;
  assert.equal((await owner(name,"/owner/sealed-key","PUT",{...data.bundle,privateKey:"reject-this-field"})).status,400);
  const pub=await cli(name,["keys","publish","--id",data.id,"--json"]);assert.equal(pub.code,0,pub.err);
  assert.equal((await owner(name,"/owner/identity").then(r=>r.json())as any).publicKey,null);
 }
 for(const error of [{status:409,error:"sealed key already exists; rotation is not supported"},{status:400,error:"send public fields only"},{status:404,error:"not found"}]){
  publishError=error;const result=await cli("alice",["keys","publish","--id",ids.alice,"--json"]);
  assert.equal(result.code,1);assert.ok(result.err.includes(error.error),result.err);assert.match(result.err,/Public-key publication request failed/);
  assert.equal(result.err.includes("matching Worker version"),error.status===404);
 }
 publishError=null;
 for(const flag of ["true","yes","0"," 1"]){
  const before=records.length;
  const disabled=await cli("alice",["keys","stores","--json"],flag);
  assert.equal(disabled.code,1);assert.match(disabled.err,/disabled/);assert.match(disabled.err,/local CLI or MCP process.*inbox Worker.*exact value 1/);
  assert.equal(records.length,before,"nonliteral flag must not reach a Worker");
  envs.bob.A2A_SEALED_ENABLED=flag;
  assert.equal((await owner("bob","/owner/sealed-key")).status,404);
 }
 envs.bob.A2A_SEALED_ENABLED="1";
 const storeOnly=await cli("alice",["send","--to","unpaired","--text","never sent"],false);
 assert.equal(storeOnly.code,1);assert.match(storeOnly.err,/disabled/);
 const args=["connect","https://bob.example.com","--alias","bob","--sealed-key-id",ids.alice,"--no-wait","--json"];
 const pending=await cli("alice",args);assert.equal(pending.code,0,pending.err);
 const lines=pending.out.trim().split("\n").map((s:string)=>JSON.parse(s)),code=lines.find((x:any)=>x.status==="authorization_pending").user_code;
 assert.equal(lines.find((x:any)=>x.status==="key_comparison").independently_verified,false);
 assert.match(lines.find((x:any)=>x.status==="key_comparison").next,/token revoke LABEL/);
 const resumed=await cli("alice",args);assert.equal(resumed.code,0,resumed.err);
 const resumedLines=resumed.out.trim().split("\n").map((s:string)=>JSON.parse(s));
 assert.equal(resumedLines[0].status,"key_comparison");assert.equal(resumedLines[0].safety_code,lines[0].safety_code);
 assert.equal(fs.existsSync(path.join(dirs.alice,"peers.json")),false);
 // The approving owner sees a public-only key-pairing flag and the same safety code the requester printed.
 const comparison=lines.find((x:any)=>x.status==="key_comparison").safety_code;
 const listing:any=await (await owner("bob","/owner/pairing")).json();
 const listed=listing.pending.find((x:any)=>x.userCode===code);
 assert.equal(listed.sealed,true);assert.equal(listed.safetyCode,comparison);
 for(const secretish of [bundles.alice.identityKey,bundles.alice.encryptionKey,bundles.alice.keyId,bundles.alice.signature,bundles.bob.encryptionKey,"sealed_requester","sealed_responder","encryptionKey"])assert.equal(JSON.stringify(listing).includes(secretish),false,"no key material in the owner listing");
 const page=await (await dispatch("bob",new Request(`https://bob.example.com/device?user_code=${code}`))).text();
 assert.match(page,/Encrypted key pairing/);assert.ok(page.includes(comparison),"device page shows the safety code");
 assert.match(page,/Compare all seven emoji and their names, in order,.*If any differ, do not approve this pairing\./s);
 assert.equal(page.includes(bundles.alice.encryptionKey),false);
 const listed2=await cli("bob",["pair","list"]);assert.equal(listed2.code,0,listed2.err);
 assert.match(listed2.out,/encrypted key pairing, safety emoji:/);assert.ok(listed2.out.includes(`full safety code: ${comparison}`));
 assert.deepEqual(listed.safetyEmoji,lines[0].safety_emoji);
 assert.match(page,/<details><summary>Full safety code<\/summary>/);
 for (const item of listed.safetyEmoji) { assert.ok(page.includes(item.emoji)); assert.ok(page.includes(item.name)); }
 const approval=await owner("bob",`/owner/pairing/${code}/approve`,"POST",{});assert.equal(approval.status,200);assert.match(((await approval.json())as any).continuation.next,/Waiting for the requester.*same connect/);
 const beforeCollection=await cli("bob",["keys","pairings","--json"]);
 assert.deepEqual(JSON.parse(beforeCollection.out).pairings,[]);
 assert.match(JSON.parse(beforeCollection.out).next,/requester must re-run the same connect/);console.log("Pairing listing before token collection: "+beforeCollection.out.trim());
 // A changed discovery bundle must not redeem the approved token or change local trust.
 const originalKey:any=await envs.bob.DB.prepare("SELECT value FROM settings WHERE key='sealed_public_bundle'").first();
 await envs.bob.DB.prepare("UPDATE settings SET value=? WHERE key='sealed_public_bundle'").bind(JSON.stringify({...bundles.bob,signature:bundles.alice.signature})).run();
 assert.equal((await cli("alice",args)).code,1);
 assert.equal(fs.existsSync(path.join(dirs.alice,"peers.json")),false);
 await envs.bob.DB.prepare("UPDATE settings SET value=? WHERE key='sealed_public_bundle'").bind(originalKey.value).run();
 const connected=await cli("alice",args);assert.equal(connected.code,0,connected.err);
 assert.equal(connected.out.includes("authorization_pending"),false,"approved resume must not claim approval is pending");
 const pin=connected.out.trim().split("\n").map((s:string)=>JSON.parse(s)).find((s:any)=>s.status==="keys_pinned");assert.equal(pin.verification,"tofu");
 const pairings=await cli("bob",["keys","pairings","--json"]);assert.equal(pairings.code,0,pairings.err);const p=JSON.parse(pairings.out).pairings[0];
 assert.deepEqual(p.requester,bundles.alice);assert.deepEqual(p.responder,bundles.bob);
 const pinned=await cli("bob",["keys","pin","--id",ids.bob,"--peer",p.peer,"--user-code",p.userCode,"--json"]);assert.equal(pinned.code,0,pinned.err);assert.equal(JSON.parse(pinned.out).safety_code,pin.safety_code);assert.match(JSON.parse(pinned.out).next,/If any group differs.*token revoke LABEL.*keys pairings --json/);
 const restart=await cli("bob",["keys","code","--id",ids.bob,"--peer",p.peer,"--json"]);assert.equal(restart.code,0,restart.err);assert.equal(JSON.parse(restart.out).code,pin.safety_code);
 assert.equal(JSON.parse(restart.out).independently_verified,false);assert.match(JSON.parse(restart.out).next,/keys verify .*do not copy it from this output/);
 assert.deepEqual(JSON.parse(restart.out).safety_emoji,pin.safety_emoji);
 const peersWithEmoji=JSON.parse((await cli("alice",["peers","list","--json"])).out);
 assert.deepEqual(peersWithEmoji[0].safety_emoji,pin.safety_emoji);assert.equal(peersWithEmoji[0].safety_code,pin.safety_code);
 const mcpPeers=(await mcp("alice","list_peers",{})).structuredContent.peers;
 assert.deepEqual(mcpPeers[0].safety_emoji,pin.safety_emoji);assert.equal(mcpPeers[0].safety_code,pin.safety_code);
 const emojiAttempt=await cli("bob",["keys","verify","--id",ids.bob,"--peer",p.peer,"--code",pin.safety_emoji.map((x:any)=>x.emoji).join(" "),"--json"]);
 assert.equal(emojiAttempt.code,1);assert.match(emojiAttempt.err,/complete safety code|12 groups/);
 // #380 independent ceremony: each side records the code the other owner read out. A mismatch changes nothing.
 const wrongCode=pin.safety_code.replace(/^(\d)/,(d:string)=>String((Number(d)+1)%10));
 const pinsBefore=fs.readFileSync(path.join(dirs.bob,"encryption/state.sqlite"));
 const mismatch=await cli("bob",["keys","verify","--id",ids.bob,"--peer",p.peer,"--code",wrongCode,"--json"]);
 assert.equal(mismatch.code,1);assert.match(mismatch.err,/Safety code mismatch.*Nothing was changed.*keys revoke --peer.*token revoke LABEL/);
 assert.deepEqual(fs.readFileSync(path.join(dirs.bob,"encryption/state.sqlite")),pinsBefore);
 assert.equal(JSON.parse((await cli("bob",["keys","code","--id",ids.bob,"--peer",p.peer,"--json"])).out).verification,"tofu");
 assert.equal((await cli("bob",["keys","verify","--id",ids.bob,"--peer",p.peer,"--json"])).code,1);
 const bobVerified=await cli("bob",["keys","verify","--id",ids.bob,"--peer",p.peer,"--code",pin.safety_code,"--json"]);assert.equal(bobVerified.code,0,bobVerified.err);
 const bv=JSON.parse(bobVerified.out);assert.equal(bv.independently_verified,true);assert.equal(bv.changed,true);assert.equal(bv.peer_key_id,bundles.alice.keyId);assert.equal(bv.local_key_id,bundles.bob.keyId);
 const aliceVerified=await cli("alice",["keys","verify","--id",ids.alice,"--peer","bob","--code",JSON.parse(restart.out).code,"--json"]);assert.equal(aliceVerified.code,0,aliceVerified.err);
 assert.equal(JSON.parse(aliceVerified.out).verification,"independent");
 const verifiedCode=JSON.parse((await cli("alice",["keys","code","--id",ids.alice,"--peer","bob","--json"])).out);assert.equal(verifiedCode.independently_verified,true);assert.equal(verifiedCode.code,pin.safety_code);
 assert.equal(JSON.parse((await cli("alice",["keys","verify","--id",ids.alice,"--peer","bob","--code",pin.safety_code,"--json"])).out).changed,false);
 const send=await cli("alice",["send","--to","bob","--text","must not leave this process"],false);assert.equal(send.code,1);assert.match(send.err,/disabled/);assert.match(send.err,/No plaintext was sent/);assert.match(send.err,/separate --config-dir/);
 // Both supported wire versions use the same HPKE envelope and local pins.
 for(const proto of ["0.3","1.0"]){
  const secret="fixture-private-text-"+proto+"-"+crypto.randomUUID();privateTexts.push(secret,"tracking-failure-fixture","refusal fixture","unknown-error fixture");
  const result=await cli("alice",["send","--to","bob","--text",secret,"--json","--proto",proto]);
  assert.equal(result.code,0,result.err);const sent=JSON.parse(result.out);
  const notice=messageEvents.map(e=>JSON.parse(e.body)).find(e=>e.taskId===sent.taskId);
  assert.ok(notice,"sealed commit produces metadata-only notice");assert.equal(notice.classification,"inbound");assert.equal(notice.type,"message_received");assert.equal(JSON.stringify(notice).includes(secret),false);assert.equal("parts" in notice,false);assert.equal("sealed" in notice,false);

  assert.equal(sent.serverReadable,false);assert.equal(sent.senderHistorySaved,true);
  assert.equal(sent.outboundSaved,true);
  const savedOutbound=await cli("alice",["outbound",sent.taskId,"--to","bob","--json"]);
  assert.equal(savedOutbound.code,0,savedOutbound.err);assert.ok(JSON.parse(savedOutbound.out).rows.some((r:any)=>r.text===secret&&r.locallyOpened));
  assert.equal((await cli("alice",["outbound",sent.taskId,"--json"])).code,1,"pinned reads require explicit alias");
  // A saved URL is never a credential destination; the local pin wins.
  await envs.alice.DB.prepare("UPDATE outbound SET endpoint=? WHERE task_id=?").bind("https://attacker.example.com/",sent.taskId).run();
  const polled=await cli("alice",["poll","--to","bob",sent.taskId,"--proto",proto,"--json"]);
  assert.equal(polled.code,0,polled.err);assert.equal(JSON.parse(polled.out).outboundSaved,true);assert.equal(JSON.parse(polled.out).taskStateAuthenticated,false);
  assert.ok(JSON.parse(polled.out).rows.some((r:any)=>r.text===secret&&r.locallyOpened));
  const storedRow:any=await envs.alice.DB.prepare("SELECT peer FROM outbound WHERE task_id=?").bind(sent.taskId).first();
  await envs.alice.DB.prepare("UPDATE outbound SET peer=? WHERE task_id=?").bind("wrong-peer",sent.taskId).run();
  const beforeWrong=records.filter((r:any)=>r.path==="/").length;
  assert.equal((await cli("alice",["poll","--to","bob",sent.taskId])).code,1);
  assert.equal(records.filter((r:any)=>r.path==="/").length,beforeWrong);
  await envs.alice.DB.prepare("UPDATE outbound SET peer=? WHERE task_id=?").bind(storedRow.peer,sent.taskId).run();
  assert.equal((await mcp("alice","outbound",{to:"bob",taskId:sent.taskId})).structuredContent.rows[0].text,secret);
  assert.equal((await mcp("alice","poll_outbound",{to:"bob",taskId:sent.taskId})).structuredContent.rows[0].text,secret);
  for(const fault of ["context","plaintext","tampered","decoration"]){
   pollFault=fault;
   try{
    const read=await cli("alice",["poll","--to","bob",sent.taskId,"--json"]);
    assert.equal(read.code,fault==="decoration"?0:1,read.err);assert.equal(read.out.includes("untrusted-poll-plaintext"),false);assert.equal(read.err.includes("untrusted-poll-plaintext"),false);
    if(fault==="tampered"){const refused=JSON.parse(read.out);assert.equal(refused.outboundSaved,false);assert.match(refused.next,/refused rows.*Tracking was not updated.*do not resend/);}
    const readMcp=await mcp("alice","poll_outbound",{to:"bob",taskId:sent.taskId});assert.equal(!!readMcp.isError,fault!=="decoration");assert.equal(JSON.stringify(readMcp).includes("untrusted-poll-plaintext"),false);if(fault==="tampered"){assert.equal(readMcp.structuredContent.outboundSaved,false);assert.match(readMcp.structuredContent.next,/Tracking was not updated/);}
   }finally{pollFault=null;}
  }
  trackingFailure=true;
  try{
   const untracked=await cli("alice",["send","--to","bob","--text","tracking-failure-fixture","--proto",proto]);assert.equal(untracked.code,0,untracked.err);const delivered=JSON.parse(untracked.out);assert.equal(delivered.outboundSaved,false);assert.equal(delivered.senderHistorySaved,true);assert.match(untracked.err,/do not resend/i);
   const missingTracking=await cli("alice",["outbound",delivered.taskId,"--to","bob","--json"]);
   assert.equal(missingTracking.code,1);assert.match(missingTracking.err,/No encrypted outbound tracking.*does not mean delivery failed.*poll --to ALIAS TASK_ID.*Do not resend/);assert.equal(missingTracking.err.includes("owner credential"),false);
   const missingMcpTracking=await mcp("alice","outbound",{to:"bob",taskId:delivered.taskId});assert.equal(missingMcpTracking.isError,true);assert.match(missingMcpTracking.content[0].text,/No encrypted outbound tracking.*poll_outbound/);
   const recovered=await cli("alice",["poll","--to","bob",delivered.taskId,"--proto",proto]);assert.equal(recovered.code,0,recovered.err);assert.equal(JSON.parse(recovered.out).outboundSaved,false);assert.ok(JSON.parse(recovered.out).rows.some((r:any)=>r.text==="tracking-failure-fixture"));
  }finally{trackingFailure=false;}

  const inbox=await cli("bob",["inbox","--json"]);assert.equal(inbox.code,0,inbox.err);
  const opened=JSON.parse(inbox.out).find((x:any)=>x.taskId===sent.taskId);
  assert.equal(opened.text,secret);
  await envs.bob.DB.prepare("UPDATE history SET state=NULL WHERE task_id=?").bind(sent.taskId).run();
  const log=(await (await owner("bob","/owner/log")).json())as any;assert.equal(log.entries.find((r:any)=>r.taskId===sent.taskId).state,"submitted");
  assert.equal(opened.continuation.kind,"local-encrypted");
  assert.match(opened.continuation.next,/If no pinned outbound alias exists.*keys status --json.*ask your human.*connect <peer URL> --sealed-key-id <id>/);
  const peersBefore=fs.existsSync(path.join(dirs.bob,"peers.json"));
  assert.equal(peersBefore,false,"recipient has no reverse outbound alias yet");
  const blockedReply=await owner("bob",`/owner/tasks/${sent.taskId}/reply`,"POST",{text:"never deliver plaintext"});
  assert.equal(blockedReply.status,409);const blocked=await blockedReply.json()as any;
  assert.equal(blocked.code,"encrypted_reply_required");assert.match(blocked.error,/inbox --json.*reply --sealed/);
  const cliReply=await cli("bob",["reply",sent.taskId,"--text","never deliver plaintext"]);
  assert.equal(cliReply.code,1);assert.match(cliReply.err,/reply --sealed.*inbox --json/);assert.equal(cliReply.err.includes("/owner/tasks/"),false);
  const noAliasSend=await cli("bob",["send","--to","alice","--text","never deliver plaintext"]);
  assert.equal(noAliasSend.code,1);assert.match(noAliasSend.err,/pinned outbound alias.*connect <peer URL> --sealed-key-id <id>/);
  assert.equal(fs.existsSync(path.join(dirs.bob,"peers.json")),peersBefore,"guidance must not create reverse pairing");
  assert.equal(JSON.stringify((await envs.bob.DB.prepare("SELECT * FROM messages").all()).results).includes("never deliver plaintext"),false);
  assert.equal(opened.locallyOpened,true);assert.equal(opened.taskStateAuthenticated,false);
  for(const name of ["alice","bob"]){
   const history=await cli(name,["history",sent.contextId,"--json"]);assert.equal(history.code,0,history.err);
   assert.ok(JSON.parse(history.out).some((x:any)=>x.text===secret&&x.locallyOpened));
   // Inspect every application table through the supported export allowlist.
   for(const table of EXPORT_TABLES){
    const rows=await envs[name].DB.prepare(`SELECT * FROM "${table}"`).all();
    assert.equal(JSON.stringify(rows).includes(secret),false,`${name}.${table} leaked plaintext`);
   }
  }
  assert.equal(JSON.stringify(records).includes(secret),false,"plaintext never enters a request body");
  const wire=records.findLast((x:any)=>x.name==="bob"&&x.path==="/"&&JSON.parse(x.body||"{}").params?.message)?.body;
  const request=JSON.parse(wire),message=request.params.message;
  const token=fs.readFileSync(path.join(dirs.alice,"config.env"),"utf8").match(/^PEER_BOB_TOKEN=(.+)$/m)![1];
  const call=async(payload:any,enabled=true)=>{envs.bob.A2A_SEALED_ENABLED=enabled?"1":"";const res=await dispatch("bob",new Request("https://bob.example.com/",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json","A2A-Version":proto,"A2A-Extensions":"https://a2a.exposed/ext/sealed/v1"},body:JSON.stringify(payload)}));return res.json()as any;};
  assert.ok(!(await call(request)).error,"same bytes are idempotent");
  const mutated=structuredClone(request);mutated.params.message.parts.push(proto==="0.3"?{kind:"text",text:"leak"}:{text:"leak"});assert.ok((await call(mutated)).error);
  const tampered=structuredClone(request);tampered.params.message.parts[0].data.signature="A".repeat(86);const invalid=await call(tampered);assert.equal(invalid.error.data.reason,"sealed_invalid");assert.match(invalid.error.message,/Nothing was delivered.*keys pairings --json.*current matching CLI.*not resend/);
  const wrongContext=structuredClone(request);wrongContext.params.message.contextId="another-context";assert.ok((await call(wrongContext)).error);
  const downgradeRequest=structuredClone(request);downgradeRequest.params.message={messageId:crypto.randomUUID(),role:"user",parts:[{kind:"text",text:"leak"}]};assert.ok((await call(downgradeRequest)).error);
  assert.match((await call(request,false)).error.message,/disabled on this inbox.*Ask its owner/);envs.bob.A2A_SEALED_ENABLED="1";
  assert.equal((await owner("bob",`/owner/tasks/${sent.taskId}/reply`,"POST",{text:"must not leak",state:"completed"})).status,409);
  const offInbox=await cli("bob",["inbox","--json"],false);assert.equal(offInbox.code,1);assert.equal(offInbox.out.includes(secret),false);
  const wrongRowContext="mismatched-binding-"+proto;
  assert.equal((await owner("bob","/owner/history","POST",{contextId:wrongRowContext,dir:"in",peer:p.peer,taskId:sent.taskId,role:"user",text:"[encrypted message]",data:{sealed:message.parts[0].data}})).status,200);
  const wrongRow=await cli("bob",["history",wrongRowContext,"--json"]);assert.equal(wrongRow.code,1);
  assert.ok(JSON.parse(wrongRow.out).some((r:any)=>r.reason==="binding_mismatch" && /original task\/context IDs.*sender owner/.test(r.next)));
  const countTasks=async()=>Number((await envs.bob.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first()).n);
  for(const reason of ["encryption_disabled","peer_keys_missing","sealed_invalid"] as const){
   const count=await countTasks();refuseSend=reason;
   try{
    const refused=await cli("alice",["send","--to","bob","--text","refusal fixture","--proto",proto]);assert.equal(refused.code,1);
    assert.match(refused.err,reason==="sealed_invalid"?/could not verify.*Nothing was delivered.*keys pairings --json/:reason==="encryption_disabled"?/encryption is disabled there.*recipient's owner.*service operator/:/no approved encryption keys.*keys status --json.*existing human-approved key pairing/);
    assert.match(refused.err,reason==="sealed_invalid"?/Nothing was delivered.*not resend automatically or as plaintext/:/Nothing was delivered.*No plaintext was sent/);assert.equal(refused.err.includes("check history"),false);
    const refusedMcp=await mcp("alice","send",{to:"bob",text:"refusal fixture",protocol:proto});assert.equal(refusedMcp.isError,true);assert.match(refusedMcp.content[0].text,reason==="sealed_invalid"?/recipient inbox could not verify.*Nothing was delivered/:/recipient inbox refused.*Nothing was delivered/);
    console.log("Recipient refusal evidence: "+refused.err.trim());
   }finally{refuseSend=null;}
   assert.equal(await countTasks(),count,"a pre-storage refusal creates no task");
  }
  for(const unknownReason of ["unknown","unknown_reason"] as const){refuseSend=unknownReason;
  try{const unknown=await cli("alice",["send","--to","bob","--text","unknown-error fixture","--proto",proto]);assert.equal(unknown.code,1);assert.match(unknown.err,/delivery was not confirmed.*Do not send a new message.*send --to bob --recover [\w-]+.*at most once/);assert.equal(unknown.err.includes("untrusted-private-error"),false);assert.equal(unknown.err.includes("Nothing was delivered"),false);}
  finally{refuseSend=null;}}
  // Task-only routing must reuse the existing context; responses stay bounded as history grows.
  for(const explicit of [false,true]){
   const large="large-fixture-"+explicit+"-"+proto+"-"+"x".repeat(198960);privateTexts.push(large);
   const continued=await cli("alice",["send","--to","bob","--task",sent.taskId,...(explicit?["--context",sent.contextId]:[]),"--proto",proto],true,large);
   assert.equal(continued.code,0,continued.err);const follow=JSON.parse(continued.out);assert.equal(follow.contextId,sent.contextId);assert.equal(follow.taskId,sent.taskId);assert.equal(follow.senderHistorySaved,true);
   assert.equal(JSON.stringify(records).includes(large),false);
   const latest=JSON.parse(records.findLast((x:any)=>x.name==="bob"&&x.path==="/"&&JSON.parse(x.body||"{}").params?.message).body);assert.equal(latest.params.configuration.historyLength,1);
  }
  // Real stdio subprocesses share the exact CLI sealing/opening path, across restarts.
  const mcpSecret="mcp-private-fixture-"+crypto.randomUUID();privateTexts.push(mcpSecret);
  const keyFile=path.join(dirs.alice,"encryption",ids.alice+".key");fs.renameSync(keyFile,keyFile+".held");
  try { const large=await mcp("alice","send",{to:"bob",text:"漢".repeat(120000)});assert.equal(large.isError,true);assert.match(large.content[0].text,/too large after JSON encoding.*307072/); }
  finally { fs.renameSync(keyFile+".held",keyFile); }
  const listed=await mcp("alice","list_peers",{});assert.ok(listed.structuredContent.peers.some((x:any)=>x.alias==="bob"&&x.pinned));
  const disabled=await mcp("alice","send",{to:"bob",text:mcpSecret},false);assert.equal(disabled.isError,true);assert.match(disabled.content[0].text,/disabled/);
  const mcpSent=await mcp("alice","send",{to:"bob",text:mcpSecret,protocol:proto});assert.ok(!mcpSent.isError,JSON.stringify(mcpSent));
  const mcpContext=mcpSent.structuredContent.contextId;
  const mcpInbox=await mcp("bob","inbox",{contextId:mcpContext,from:p.peer});assert.ok(!mcpInbox.isError,JSON.stringify(mcpInbox));assert.ok(mcpInbox.structuredContent.rows.some((r:any)=>r.text===mcpSecret&&r.locallyOpened&&r.messageId===mcpSent.structuredContent.messageId&&r.messageIdAuthenticated));
  const replySecret="reply-private-fixture-"+crypto.randomUUID();privateTexts.push(replySecret);
  const requestId=mcpSent.structuredContent.messageId, taskId=mcpSent.structuredContent.taskId;
  const refusedPlain=await cli("bob",["reply",taskId,"--text",replySecret]);
  assert.equal(refusedPlain.code,1);assert.match(refusedPlain.err,/reply --sealed/);
  const refusedStale=await mcp("bob","reply",{taskId,from:p.peer,requestMessageId:"wrong",text:replySecret});
  assert.equal(refusedStale.isError,true);
  // The sender's own inbox asked to be told; nothing is announced before the answer is stored.
  assert.equal(mcpSent.structuredContent.replyNotice,"requested");
  // Marking the task working reaches the sender as a text-free state change: no wake and no plaintext refusal.
  const quiet=wakes.length;
  assert.equal((await owner("bob",`/owner/tasks/${taskId}/working`,"POST",{})).status,200);assert.equal(wakes.length,quiet);
  const progress=await cli("alice",["inbox","--all","--context",mcpContext,"--json"]);assert.equal(progress.code,0,progress.err+progress.out);
  const progressRow=JSON.parse(progress.out).find((r:any)=>r.taskId===taskId);assert.equal(progressRow.state,"working");assert.equal(progressRow.text,null);assert.equal(progressRow.encryptedReply,undefined);
  const progressMcp=await mcp("alice","inbox",{contextId:mcpContext,all:true});assert.ok(!progressMcp.isError,JSON.stringify(progressMcp));assert.equal(progressMcp.structuredContent.rows.find((r:any)=>r.taskId===taskId).eventOnly,true);
  // Real plaintext in a stored update is still refused, in the CLI and in local MCP.
  const goodUpdates=(await envs.alice.DB.prepare("SELECT updates_json FROM outbound WHERE task_id=?").bind(taskId).first()).updates_json;
  await envs.alice.DB.prepare("UPDATE outbound SET updates_json=? WHERE task_id=?").bind(JSON.stringify([{receivedAt:new Date().toISOString(),payload:{kind:"task",id:taskId,contextId:mcpContext,status:{state:"working",message:{role:"agent",parts:[{kind:"text",text:"plaintext-update-fixture"}]}}}}]),taskId).run();
  const plainUpdate=await cli("alice",["inbox","--all","--context",mcpContext,"--json"]);assert.equal(plainUpdate.code,1);assert.equal(plainUpdate.out.includes("plaintext-update-fixture"),false);
  assert.equal(JSON.parse(plainUpdate.out).find((r:any)=>r.taskId===taskId).reason,"plaintext_from_pinned_peer");
  const plainMcp=await mcp("alice","inbox",{contextId:mcpContext,all:true});assert.equal(plainMcp.isError,true);assert.equal(JSON.stringify(plainMcp).includes("plaintext-update-fixture"),false);
  await envs.alice.DB.prepare("UPDATE outbound SET updates_json=? WHERE task_id=?").bind(goodUpdates,taskId).run();
  // A registration that lands while the reply (0.3) or a working mark (1.0) is in flight is not lost.
  const registeredConfigs=(await envs.bob.DB.prepare("SELECT push_configs_json FROM tasks WHERE id=?").bind(taskId).first()).push_configs_json;
  await envs.bob.DB.prepare("UPDATE tasks SET push_configs_json='[]' WHERE id=?").bind(taskId).run();
  const bobDb=envs.bob.DB;
  let landed=false;
  const land=async()=>{if(!landed){landed=true;await bobDb.prepare("UPDATE tasks SET push_configs_json=? WHERE id=?").bind(registeredConfigs,taskId).run();}};
  envs.bob.DB=new Proxy(bobDb,{get(target,key){
   if(key==="batch")return async(statements:any[])=>{if(proto==="1.0")await land();return target.batch(statements);};
   if(key==="prepare")return(sql:string)=>{const st=target.prepare(sql);if(proto!=="0.3"||!sql.startsWith("UPDATE tasks SET sealed_reply_json"))return st;return{bind:(...args:any[])=>({run:async()=>{await land();return st.bind(...args).run();}})};};
   const value=(target as any)[key];return typeof value==="function"?value.bind(target):value;
  }});
  if(proto==="1.0"){assert.equal((await owner("bob",`/owner/tasks/${taskId}/working`,"POST",{})).status,200);envs.bob.DB=bobDb;assert.ok(landed);}
  const counts=[pushes.length,wakes.length];
  if(proto==="0.3"){
   const stored=await cli("bob",["reply",taskId,"--sealed","--from",p.peer,"--request-message",requestId,"--stdin","--json"],true,replySecret);
   assert.equal(stored.code,0,stored.err);assert.equal(JSON.parse(stored.out).delivery,"poll-only");assert.equal(JSON.parse(stored.out).senderNotice,true);
   envs.bob.DB=bobDb;assert.ok(landed);
  } else {
   const winner = await Promise.all([1,2].map(()=>mcp("bob","reply",{taskId,from:p.peer,requestMessageId:requestId,text:replySecret})));
   assert.equal(winner.filter(x=>!x.isError).length,1);
   assert.equal(winner.find(x=>!x.isError).structuredContent.delivery,"poll-only");
  }
  // One content-free notice reaches the asking inbox and wakes its agent once, also when two replies race.
  assert.deepEqual([pushes.length,wakes.length],counts.map(n=>n+1));
  const noticePush=pushes.at(-1),answerWake=wakes.at(-1);
  assert.equal(noticePush.url,"https://alice.example.com/push");assert.equal(noticePush.body.includes('"ct"'),false,"the notice carries no ciphertext");
  assert.match(noticePush.body,/\[encrypted answer\]/);assert.equal(noticePush.body.includes(replySecret),false);
  const woke=JSON.parse(answerWake.body);assert.equal(woke.kind,"outbound_update");assert.equal(woke.taskId,taskId);
  assert.match(woke.hint,new RegExp(`poll --to bob ${taskId} --json$`));assert.match(woke.preview,/completed\] \[encrypted answer\]$/);
  // An authenticated notice cannot smuggle text into the inbox, history or a wake: only its state is used.
  const forgedPush=await dispatch("alice",new Request("https://alice.example.com/push",{method:"POST",headers:noticePush.headers,body:JSON.stringify({id:taskId,contextId:mcpContext,kind:"task",status:{state:"completed",message:{role:"agent",messageId:"forged",parts:[{kind:"text",text:"forged-notice-text"}]}},artifacts:[{artifactId:"x",parts:[{kind:"text",text:"forged-notice-text"}]}]})}));
  assert.equal(forgedPush.status,200);assert.equal(wakes.length,counts[1]+1,"a repeated notice does not wake again");
  for(const table of EXPORT_TABLES)assert.equal(JSON.stringify((await envs.alice.DB.prepare(`SELECT * FROM "${table}"`).all()).results).includes("forged-notice-text"),false,table);
  assert.equal(JSON.stringify(wakes).includes("forged-notice-text"),false);
  assert.equal((await dispatch("alice",new Request("https://alice.example.com/push",{method:"POST",headers:{"x-a2a-notification-token":"wrong"},body:noticePush.body}))).status,401);
  const aliceHistory=await cli("alice",["history",mcpContext,"--json"]);assert.equal(aliceHistory.code,0,aliceHistory.err);
  assert.ok(JSON.parse(aliceHistory.out).some((r:any)=>r.encryptedReply===true&&r.text===null&&r.next.includes(`poll --to bob ${taskId}`)));
  const aliceInbox=proto==="0.3"?await cli("alice",["inbox","--context",mcpContext,"--json"]):await mcp("alice","inbox",{contextId:mcpContext});
  const waiting=(proto==="0.3"?JSON.parse(aliceInbox.out):aliceInbox.structuredContent.rows).find((r:any)=>r.taskId===taskId);
  assert.ok(proto==="0.3"?aliceInbox.code===0:!aliceInbox.isError,JSON.stringify(aliceInbox));
  assert.equal(waiting.encryptedReply,true);assert.equal(waiting.text,null);assert.match(waiting.next,new RegExp(`poll --to bob ${taskId} --json`));
  // Asking after the answer is stored is refused, so the sender knows to poll now.
  const late=await call({jsonrpc:"2.0",id:"late-"+proto,method:proto==="1.0"?"CreateTaskPushNotificationConfig":"tasks/pushNotificationConfig/set",params:{taskId,pushNotificationConfig:{url:"https://alice.example.com/push",token:"late"}}});
  assert.match(late.error.message,/already has its encrypted reply/);
  // The saved ciphertext stays readable after a notice.
  assert.equal((await cli("alice",["outbound",taskId,"--to","bob","--json"])).code,0);
  const submission=records.findLast(r=>r.path===`/owner/tasks/${taskId}/sealed-reply`)!;
  const submitted=JSON.parse(submission.body);
  assert.equal((await dispatch("bob",new Request(`https://bob.example.com${submission.path}`,{method:"POST",body:submission.body}))).status,401);
  const invalidReply=structuredClone(submitted);invalidReply.envelope.signature="A".repeat(86);
  assert.equal((await owner("bob",submission.path,"POST",invalidReply)).status,400);
  const replyPoll=await cli("alice",["poll","--to","bob",taskId,"--proto",proto,"--json"]);
  assert.equal(replyPoll.code,0,replyPoll.err);
  assert.equal(JSON.parse(replyPoll.out).signedReply.text,replySecret);
  assert.equal(JSON.parse(replyPoll.out).taskStateAuthenticated,false);
  assert.equal(JSON.parse(replyPoll.out).signedReply.requestMessageId,requestId);
  const savedReply=records.filter(r=>r.path===submission.path).map(r=>JSON.parse(r.body))
   .find(r=>r.envelope.header.messageId===JSON.parse(replyPoll.out).signedReply.messageId);
  assert.ok(savedReply);
  // An identical retry answers 200 but does not end a busy window that a later run holds.
  const heldUntil=Date.now()+300000;
  await envs.bob.DB.prepare("INSERT INTO wakes (context_id, peer, last_sent_ms, busy_until_ms) VALUES (?,?,?,?) ON CONFLICT(context_id, peer) DO UPDATE SET busy_until_ms=excluded.busy_until_ms, pending_json=NULL")
   .bind(mcpContext,p.peer,Date.now(),heldUntil).run();
  assert.equal((await owner("bob",submission.path,"POST",savedReply)).status,200);
  assert.equal((await envs.bob.DB.prepare("SELECT busy_until_ms FROM wakes WHERE context_id=? AND peer=?").bind(mcpContext,p.peer).first()).busy_until_ms,heldUntil);
  const originalBinding=await envs.bob.DB.prepare("SELECT sealed_pairing_binding FROM messages WHERE task_id=? AND message_id=?").bind(taskId,requestId).first();
  await envs.bob.DB.prepare("UPDATE messages SET sealed_pairing_binding=NULL WHERE task_id=? AND message_id=?").bind(taskId,requestId).run();
  assert.equal((await owner("bob",submission.path,"POST",savedReply)).status,409);
  await envs.bob.DB.prepare("UPDATE messages SET sealed_pairing_binding=? WHERE task_id=? AND message_id=?").bind(originalBinding.sealed_pairing_binding,taskId,requestId).run();
  if(proto==="1.0"){
   conflictingReply=records.filter(r=>r.path===submission.path).map(r=>JSON.parse(r.body).envelope)
    .find(e=>e.header.messageId!==savedReply.envelope.header.messageId && e.signature!==invalidReply.envelope.signature);
   assert.ok(conflictingReply);
   pollFault="reply-conflict";
   try {
    const conflict=await cli("alice",["poll","--to","bob",taskId,"--proto",proto,"--json"]);
    assert.equal(conflict.code,1);assert.match(conflict.err,/different signed reply.*Content withheld/);
    assert.doesNotMatch(conflict.out,/reply-private-fixture/);
   } finally {pollFault=null;conflictingReply=null;}
  }
  const repeated=await mcp("alice","poll_outbound",{to:"bob",taskId});
  assert.deepEqual(repeated.structuredContent.signedReply,JSON.parse(replyPoll.out).signedReply);
  for(const fault of ["reply-tampered","reply-rerouted"]){
   pollFault=fault;
   try {
    const rejected=await cli("alice",["poll","--to","bob",taskId,"--proto",proto,"--json"]);
    assert.equal(rejected.code,1);assert.doesNotMatch(rejected.out,/reply-private-fixture/);
   }finally{pollFault=null;}
  }

  for(const name of ["alice","bob"]){
   const mcpHistory=await mcp(name,"history",{contextId:mcpContext,from:name==="alice"?"bob":p.peer,limit:200});assert.ok(!mcpHistory.isError,JSON.stringify(mcpHistory));assert.ok(mcpHistory.structuredContent.rows.some((r:any)=>r.text===mcpSecret&&r.historical));
   for(const table of EXPORT_TABLES){assert.equal(JSON.stringify(await envs[name].DB.prepare(`SELECT * FROM "${table}"`).all()).includes(mcpSecret),false,`${name}.${table}`);}
  }
  // Missing private material cannot cause a replacement key, network send or plaintext retry.
  const bobKey=path.join(dirs.bob,"encryption",ids.bob+".key"),bobBytes=fs.readFileSync(bobKey);
  fs.renameSync(bobKey,bobKey+".held");
  try {
   const before=records.filter((r:any)=>r.path==="/"&&JSON.parse(r.body||"{}").params?.message).length;
   const missing=await cli("bob",["history",mcpContext,"--json"]);assert.equal(missing.code,1);assert.equal(missing.out.includes(mcpSecret),false);
   assert.ok(JSON.parse(missing.out).some((r:any)=>r.reason==="key_missing" && /expects local key.*original --config-dir.*do not run keys init/.test(r.next)));
   const missingMcp=await mcp("bob","history",{contextId:mcpContext});assert.equal(missingMcp.isError,true);assert.equal(JSON.stringify(missingMcp).includes(mcpSecret),false);
   const missingStatus=await cli("bob",["keys","status","--json"]);assert.equal(missingStatus.code,0,missingStatus.err);
   assert.equal(JSON.parse(missingStatus.out).identities.find((r:any)=>r.id===ids.bob).private_key_status,"key_missing");
   console.log("Missing-key CLI evidence: "+missing.out.trim());console.log("Missing-key status evidence: "+missingStatus.out.trim());console.log("Missing-key MCP evidence: "+JSON.stringify(missingMcp));
   assert.ok(missingMcp.structuredContent.rows.some((r:any)=>r.reason==="key_missing"&&r.text==="[encrypted message]"));
   assert.match(missing.out,/Catalog entries are public metadata.*private key file or keychain entry is unavailable/);
   assert.equal(fs.existsSync(bobKey),false,"a read must not generate replacement private material");
   assert.equal(records.filter((r:any)=>r.path==="/"&&JSON.parse(r.body||"{}").params?.message).length,before);
  } finally { fs.renameSync(bobKey+".held",bobKey); }
  assert.deepEqual(fs.readFileSync(bobKey),bobBytes);
  const restored=await mcp("bob","history",{contextId:mcpContext});assert.ok(!restored.isError);assert.ok(restored.structuredContent.rows.some((r:any)=>r.text===mcpSecret&&r.locallyOpened));
  const configPath=path.join(dirs.alice,"config.env"),savedConfig=fs.readFileSync(configPath,"utf8");
  fs.writeFileSync(configPath,savedConfig.replace(/^A2A_OWNER_TOKEN=.*$/m,"A2A_OWNER_TOKEN="));
  try {
   const warning=await mcp("alice","send",{to:"bob",text:mcpSecret,protocol:proto});assert.equal(warning.structuredContent.senderHistorySaved,false);assert.equal(warning.structuredContent.outboundSaved,false);assert.match(warning.structuredContent.next,/delivered.*Do not resend/);
   const recovered=await cli("alice",["poll","--to","bob",warning.structuredContent.taskId,"--proto",proto]);assert.equal(recovered.code,0,recovered.err);assert.equal(JSON.parse(recovered.out).outboundSaved,false);assert.ok(JSON.parse(recovered.out).rows.some((r:any)=>r.text===mcpSecret));
  }
  finally { fs.writeFileSync(configPath,savedConfig); }
  assert.equal(JSON.stringify(records).includes(mcpSecret),false);
  assert.equal(JSON.stringify(mcpOutputs).includes('"sealed"'),false);
  // Ciphertext alteration at rest refuses opening; never returns a partial plaintext result.
  const stored:any=await envs.bob.DB.prepare("SELECT seq,message_json FROM messages WHERE task_id=? ORDER BY seq DESC LIMIT 1").bind(sent.taskId).first();
  const corrupt=JSON.parse(stored.message_json);corrupt.parts[0].data.sender.ct="AAAA";
  await envs.bob.DB.prepare("UPDATE messages SET message_json=? WHERE seq=?").bind(JSON.stringify(corrupt),stored.seq).run();
  const bad=await cli("bob",["inbox","--json"]);assert.equal(bad.code,1);assert.equal(bad.out.includes(secret),false);
  const refused=JSON.parse(bad.out).find((x:any)=>x.taskId===sent.taskId);assert.equal(refused.locallyOpened,false);assert.equal(refused.reason,"verification_failed");assert.equal(refused.contextId,sent.contextId);assert.match(refused.next,/Do not resend.*Report the taskId and contextId/);
  const mcpBad=await mcp("bob","inbox",{contextId:sent.contextId});assert.equal(mcpBad.isError,true);assert.equal(JSON.stringify(mcpBad).includes(secret),false);assert.ok(mcpBad.structuredContent.rows.some((r:any)=>r.reason==="verification_failed"));
  await envs.bob.DB.prepare("UPDATE messages SET message_json=? WHERE seq=?").bind(stored.message_json,stored.seq).run();
  // Archive reads keep cryptographic verification but do not use the live replay clock.
  const {LocalState}=await import("../../encryption/local-state.mjs"),api=await import("../../encryption/index.mjs");
  const local=new LocalState(dirs.alice);let identity;try{identity=await local.loadIdentity(ids.alice);}finally{local.close();}
  const b={contextId:sent.contextId,messageId:crypto.randomUUID(),taskId:sent.taskId,role:"user",state:null,kind:"message"};
  const old=await api.seal({identity,recipient:bundles.bob,binding:b,content:{kind:"message",authorRole:"user",parts:[{kind:"text",text:"old fixture content",mediaType:null,metadata:{}}],metadata:{},extensions:[],referenceTaskIds:[]},now:Date.now()-31*86400000});
  assert.equal((await owner("bob","/owner/history","POST",{contextId:sent.contextId,dir:"in",peer:p.peer,taskId:sent.taskId,role:"user",text:"[encrypted message]",data:{sealed:old}})).status,200);
  const archive=await cli("bob",["history",sent.contextId,"--json"]);assert.equal(archive.code,0,archive.err);assert.ok(JSON.parse(archive.out).some((x:any)=>x.text==="old fixture content"&&x.historical));
  const oldCarrier=JSON.parse(stored.message_json);oldCarrier.parts[0].data=old;
  await envs.bob.DB.prepare("UPDATE messages SET message_json=? WHERE seq=?").bind(JSON.stringify(oldCarrier),stored.seq).run();
  const tooOld=await cli("bob",["inbox","--json"]);assert.equal(tooOld.code,1);assert.ok(JSON.parse(tooOld.out).some((x:any)=>x.taskId===sent.taskId&&x.reason==="too_old"));
  await envs.bob.DB.prepare("UPDATE messages SET message_json=? WHERE seq=?").bind(stored.message_json,stored.seq).run();
  // Encrypted push delivery (#384): the CLI registers a notice after sending and the Worker refuses a push config inside a
  // sealed send, but an A2A client may register one on its stored sealed task. That push carries ciphertext only.
  {
   const pushSecret="push-private-fixture-"+proto+"-"+crypto.randomUUID();privateTexts.push(pushSecret);
   const pushContext="push-fixture-"+proto,pushMessageId=crypto.randomUUID();
   const pb={contextId:pushContext,messageId:pushMessageId,taskId:null,role:"user",state:null,kind:"message"};
   // Same sealing path as the CLI: validated content, then the protocol's message carrier.
   const {validateContent}=await import("../../encryption/content.mjs"),{makeMessageCarrier}=await import("../../encryption/carriers.mjs");
   const content=validateContent({kind:"message",authorRole:"user",parts:[{kind:"text",text:pushSecret,mediaType:null,metadata:{}}],metadata:{},extensions:[],referenceTaskIds:[]},pb);
   const envelope=await api.seal({identity,recipient:bundles.bob,binding:pb,content});
   const carrier=makeMessageCarrier(envelope,proto);assert.deepEqual(carrier.extensions,[SEALED_URI]);
   const pushUrl="https://push.example.net/a2a/"+proto,pushToken="dummy-push-token-"+proto;
   // A push config inside the sealed send is refused before storage; nothing is delivered.
   const inline=await call({jsonrpc:"2.0",id:"push-inline-"+proto,method:request.method,params:{message:carrier,configuration:{pushNotificationConfig:{url:pushUrl,token:pushToken}}}});
   assert.equal(inline.error?.data?.reason,"sealed_invalid");
   const accepted=await call({jsonrpc:"2.0",id:"push-"+proto,method:request.method,params:{message:carrier}});
   assert.ok(!accepted.error,JSON.stringify(accepted.error));
   const pushTask=accepted.result.task?.id??accepted.result.id;assert.ok(pushTask,"sealed send returned a task");
   // Registering push on the stored sealed task is a separate, allowed A2A call.
   const registered=await call({jsonrpc:"2.0",id:"pushset-"+proto,method:proto==="1.0"?"CreateTaskPushNotificationConfig":"tasks/pushNotificationConfig/set",params:{taskId:pushTask,pushNotificationConfig:{url:pushUrl,token:pushToken}}});
   assert.ok(!registered.error,JSON.stringify(registered.error));
   const beforePush=pushes.length;
   const working=await owner("bob",`/owner/tasks/${pushTask}/working`,"POST",{});assert.equal(working.status,200);
   const pushed=pushes.slice(beforePush);assert.equal(pushed.length,1,"one push per state change");
   assert.equal(new URL(pushed[0].url).href,pushUrl);assert.equal(pushed[0].headers["x-a2a-notification-token"],pushToken);
   assert.ok(pushed[0].body.includes(envelope.recipient.ct),"the push carries the sealed envelope");
   assert.equal(pushed[0].body.includes(pushSecret),false,"push body excludes plaintext");
   assert.equal(JSON.stringify((await envs.bob.DB.prepare("SELECT * FROM history WHERE task_id=?").bind(pushTask).all()).results).includes(pushSecret),false,"push history row excludes plaintext");
   // The owner's wake choice for this pairing also governs the notice: skip stays quiet, batch waits for the next wake.
   const action=proto==="0.3"?"skip":"batch",policySecret="wake-policy-fixture-"+proto;privateTexts.push(policySecret);
   assert.equal((await owner("alice","/owner/outbound-peers/bob","PUT",{url:"https://bob.example.com"})).status,200);
   const pairing=(await (await owner("alice","/owner/outbound-peers")).json()).find((r:any)=>r.alias==="bob");
   assert.equal((await owner("alice","/owner/wake/peers","PUT",{peerId:pairing.peerId,policy:{inbound:"wake",update:"wake",completed:action,attention:"wake",empty:"skip",ack:"skip"}})).status,200);
   const chosen=await cli("alice",["send","--to","bob","--text",policySecret,"--json","--proto",proto]);assert.equal(chosen.code,0,chosen.err);
   const chosenSent=JSON.parse(chosen.out);assert.equal(chosenSent.replyNotice,"requested");
   const quietWakes=wakes.length;
   const chosenReply=await cli("bob",["reply",chosenSent.taskId,"--sealed","--from",p.peer,"--request-message",chosenSent.messageId,"--stdin","--json"],true,policySecret);
   assert.equal(chosenReply.code,0,chosenReply.err);assert.equal(JSON.parse(chosenReply.out).senderNotice,true);
   assert.equal(wakes.length,quietWakes,`${action} sends no immediate wake`);
   const batched=(await envs.alice.DB.prepare("SELECT peer_id FROM peer_wake_batch WHERE task_id=?").bind(chosenSent.taskId).all()).results;
   assert.deepEqual(batched.map((r:any)=>r.peer_id),action==="batch"?[pairing.peerId]:[]);
   assert.equal((await owner("alice","/owner/outbound-peers/bob","DELETE")).status,200);
   // An older recipient does not advertise notices: the send still succeeds and says to poll.
   hideNotice=true;
   try{const older=await cli("alice",["send","--to","bob","--push","--text","older-recipient-fixture","--json","--proto",proto]);assert.equal(older.code,0,older.err);assert.equal(JSON.parse(older.out).replyNotice,"peer-unsupported");privateTexts.push("older-recipient-fixture");}
   finally{hideNotice=false;}
   // Marking the task working and the push status are event rows, not messages: history still reads
   // cleanly. The push row's server-written text is withheld; an inbound row with text still refuses.
   const pushedRead=await cli("bob",["history",pushContext,"--json"]);assert.equal(pushedRead.code,0,pushedRead.err);
   const pushedRows=JSON.parse(pushedRead.out);
   assert.ok(pushedRows.some((r:any)=>r.text===pushSecret&&r.locallyOpened),"the recipient still opens the pushed task locally");
   assert.ok(pushedRows.some((r:any)=>r.event==="state"&&r.state==="working"&&r.text===null),"the working state row is kept");
   assert.ok(pushedRows.some((r:any)=>r.event==="push"&&r.text===null&&r.textWithheld===true),"the push status row is kept without server text");
   assert.equal(pushedRows.some((r:any)=>r.reason==="plaintext_from_pinned_peer"),false);
   const pushedMcp=await mcp("bob","history",{contextId:pushContext,from:p.peer});assert.ok(!pushedMcp.isError,JSON.stringify(pushedMcp));
   assert.equal(JSON.stringify(pushedMcp).includes("pinned peer"),false);assert.equal(JSON.stringify(pushedMcp).includes("not encrypted by the sender"),false);
   const mcpRows=pushedMcp.structuredContent.rows;assert.ok(mcpRows.some((r:any)=>r.text===pushSecret&&r.locallyOpened));
   assert.ok(mcpRows.some((r:any)=>r.event==="state"&&r.text===null&&r.eventOnly===true&&r.reason===undefined));assert.ok(mcpRows.some((r:any)=>r.event==="push"&&r.text===null&&r.textWithheld===true));
   assert.equal((await owner("bob","/owner/history","POST",{contextId:pushContext,dir:"in",peer:p.peer,taskId:pushTask,event:"state",text:"forged inbound event text"})).status,200);
   const forged=await cli("bob",["history",pushContext,"--json"]);assert.equal(forged.code,1);assert.equal(forged.out.includes("forged inbound event text"),false);
   assert.ok(JSON.parse(forged.out).some((r:any)=>r.reason==="plaintext_from_pinned_peer"));
  }
  // Mixed rows: a refused plaintext downgrade cannot hide the valid encrypted history.
  assert.equal((await owner("bob","/owner/history","POST",{contextId:sent.contextId,dir:"in",peer:p.peer,taskId:sent.taskId,text:"untrusted plaintext downgrade"})).status,200);
  const mixed=await cli("bob",["history",sent.contextId,"--json"]);assert.equal(mixed.code,1);const mixedRows=JSON.parse(mixed.out);assert.ok(mixedRows.some((x:any)=>x.text===secret&&x.locallyOpened));assert.ok(mixedRows.some((x:any)=>x.reason==="plaintext_from_pinned_peer"&&x.encrypted===false));assert.equal(mixed.out.includes("untrusted plaintext downgrade"),false);
  // With the local flag off every row stays held, but only the sealed one is reported as encrypted.
  const flagOff=await cli("bob",["history",sent.contextId,"--json"],false);assert.equal(flagOff.code,1);const offRows=JSON.parse(flagOff.out).filter((x:any)=>x.reason==="encryption_disabled");
  assert.ok(offRows.some((x:any)=>x.encrypted===true&&x.text==="[encrypted message]"));assert.ok(offRows.some((x:any)=>x.encrypted===false&&x.text==="[unencrypted message withheld]"));assert.equal(flagOff.out.includes("untrusted plaintext downgrade"),false);

 }
 // Exact size boundaries: the last valid character and encoded-byte sizes send; one more
 // refuses before key access or any network request.
 const sdkApi=await import("../../encryption/index.mjs");
 const bobPosts=()=>records.filter((r:any)=>r.name==="bob"&&r.path==="/").length;
 const draftOf=(text:string)=>({kind:"message",authorRole:"user",parts:[{kind:"text",text,mediaType:null,metadata:{}}],metadata:{},extensions:[],referenceTaskIds:[]});
 const maxBytes=sdkApi.MAX_PLAINTEXT-128,overhead=Buffer.byteLength(sdkApi.canonicalJSON(draftOf("")));
 const byteEdge="漢".repeat(100000)+"b".repeat(maxBytes-overhead-300000),charEdge="c".repeat(200000);
 assert.equal(Buffer.byteLength(sdkApi.canonicalJSON(draftOf(byteEdge))),maxBytes);
 for(const [label,text,accepted] of [["chars-at-limit",charEdge,true],["chars-over-limit",charEdge+"c",false],["bytes-at-limit",byteEdge,true],["bytes-over-limit",byteEdge+"b",false]] as const){
  privateTexts.push(text);
  const before=bobPosts(),context="size-boundary-"+label;
  const result=await cli("alice",["send","--to","bob","--context",context,"--json"],true,text);
  if(accepted){
   assert.equal(result.code,0,label+": "+result.err);assert.equal(JSON.parse(result.out).senderHistorySaved,true,label);
   const read=await cli("bob",["history",context,"--json"]);assert.equal(read.code,0,read.err);
   assert.ok(JSON.parse(read.out).some((r:any)=>r.text===text&&r.locallyOpened),label+" opens intact");
  }else{
   assert.equal(result.code,1,label);assert.match(result.err,/Nothing was sent/);
   assert.match(result.err,label.startsWith("bytes")?/too large after JSON encoding.*307072/:/1–200000 Unicode characters/);
   assert.equal(bobPosts(),before,label+" made no request");
  }
 }
 // Local-store fault injection: damaged state or key material refuses before any network
 // request, never regenerates a key, and leaves the damaged bytes in place for inspection.
 const aliceDir=path.join(dirs.alice,"encryption"),aliceState=path.join(aliceDir,"state.sqlite"),aliceKey=path.join(aliceDir,ids.alice+".key");
 const keyFiles=()=>fs.readdirSync(aliceDir).filter(f=>f.endsWith(".key")).sort(),keysBefore=keyFiles();
 const bobSigning=JSON.parse(fs.readFileSync(path.join(dirs.bob,"encryption",ids.bob+".key"),"utf8")).signing;
 for(const fault of ["state-garbage","state-truncated","key-garbage","key-swapped"]){
  const target=fault.startsWith("state")?aliceState:aliceKey,original=fs.readFileSync(target);
  const damaged=fault==="state-garbage"?Buffer.from("not a database "+"z".repeat(4096)):fault==="state-truncated"?original.subarray(0,1024):fault==="key-garbage"?Buffer.from("{not json"):Buffer.from(JSON.stringify({...JSON.parse(String(original)),signing:bobSigning}));
  fs.writeFileSync(target,damaged);
  try{
   const before=bobPosts(),text="corruption-fixture-"+fault;privateTexts.push(text);
   const sent=await cli("alice",["send","--to","bob","--text",text,"--json"]);
   assert.equal(sent.code,1,fault+": "+sent.out);assert.equal(bobPosts(),before,fault+" made no request");
   assert.doesNotMatch(sent.err,/\n\s+at |SQLITE_|sqlite3/i,fault+" shows fixed guidance, not internals: "+sent.err);
   const read=await cli("alice",["history","size-boundary-chars-at-limit","--json"]);
   assert.equal(read.code,1,fault+" history refuses");assert.equal(read.out.includes(charEdge),false);assert.equal(read.err.includes(charEdge),false);
   assert.deepEqual(fs.readFileSync(target),damaged,fault+" left the damaged bytes in place");
   assert.deepEqual(keyFiles(),keysBefore,fault+" created no replacement key");
   assert.match(sent.err,fault.startsWith("state")?/could not be read safely.*do not initialize over it/:fault==="key-garbage"?/failed validation.*no key replacement/:/does not match this identity's public key.*no key replacement/,fault);
   console.log(`Local-store fault evidence (${fault}): `+sent.err.trim());
  }finally{fs.writeFileSync(target,original);}
 }
 const healthy=await cli("alice",["send","--to","bob","--text","post-corruption-fixture","--json"]);assert.equal(healthy.code,0,healthy.err);privateTexts.push("post-corruption-fixture");
 // Concurrent sends and reads from one config keep distinct original IDs and stay encrypted.
 const concurrent=["concurrent-fixture-a","concurrent-fixture-b","concurrent-fixture-c"];privateTexts.push(...concurrent);
 const racing=await Promise.all(concurrent.map((text,i)=>cli("alice",["send","--to","bob","--context","race-"+i,"--text",text,"--json"])));
 for(const r of racing)assert.equal(r.code,0,r.err);
 const raced=racing.map(r=>JSON.parse(r.out));assert.equal(new Set(raced.map(r=>r.messageId)).size,concurrent.length);assert.equal(new Set(raced.map(r=>r.taskId)).size,concurrent.length);
 const reads=await Promise.all(concurrent.map((_,i)=>cli("bob",["history","race-"+i,"--json"])));
 for(const [i,read] of reads.entries()){assert.equal(read.code,0,read.err);assert.ok(JSON.parse(read.out).some((r:any)=>r.text===concurrent[i]&&r.locallyOpened&&r.messageId===raced[i].messageId));}
 // Reverse pairing remains an explicit, human-approved action using existing keys.
 const reverseArgs=["connect","https://alice.example.com","--alias","alice","--sealed-key-id",ids.bob,"--no-wait","--json"];
 const reversePending=await cli("bob",reverseArgs);assert.equal(reversePending.code,0,reversePending.err);
 const reverseCode=reversePending.out.trim().split("\n").map((s:string)=>JSON.parse(s)).find((x:any)=>x.status==="authorization_pending").user_code;
 assert.equal((await owner("alice",`/owner/pairing/${reverseCode}/approve`,"POST",{})).status,200);
 const reverseConnected=await cli("bob",reverseArgs);assert.equal(reverseConnected.code,0,reverseConnected.err);assert.equal(reverseConnected.out.includes("authorization_pending"),false);
 const continued=await cli("bob",["send","--to","alice","--context","reverse-pair-fixture","--text","reverse-pair-private-fixture","--json"]);assert.equal(continued.code,0,continued.err);
 const reverseRead=await cli("alice",["inbox","--context","reverse-pair-fixture","--json"]);assert.equal(reverseRead.code,0,reverseRead.err);assert.ok(JSON.parse(reverseRead.out).some((r:any)=>r.text==="reverse-pair-private-fixture"&&r.locallyOpened));
 assert.equal(JSON.stringify(records).includes("reverse-pair-private-fixture"),false,"reverse continuation stays encrypted");
 const downgrade=await cli("alice",["connect","https://bob.example.com","--alias","bob","--no-wait"]);assert.equal(downgrade.code,1);assert.match(downgrade.err,/pinned encryption keys/);
 assert.equal((await cli("bob",["keys","pin","--id",ids.bob,"--peer",p.peer,"--user-code","WRONG","--json"])).code,1);
 for(const name of ["alice","bob"]){const value=JSON.parse(fs.readFileSync(path.join(dirs[name],"encryption",ids[name]+".key"),"utf8"));for(const secret of [value.signing,value.encryption]){assert.equal(JSON.stringify(records).includes(secret),false);assert.equal(JSON.stringify([pending,connected,pinned,restart,mcpOutputs]).includes(secret),false);}}
 await assert.rejects(verifyPublicBundle({...bundles.alice,privateKey:"never accepted"}));await assert.rejects(verifyPublicBundle({...bundles.alice,keyId:bundles.bob.keyId}));
 const {generateIdentity}=await import("../../encryption/index.mjs");
 const replacement=await generateIdentity(bundles.bob.cardUrl);
 assert.equal((await owner("bob","/owner/sealed-key","PUT",replacement.bundle)).status,409);
 assert.equal((await owner("bob",`/owner/peers/${p.peer}`,"DELETE")).status,200);
 assert.equal((await cli("bob",["keys","pin","--id",ids.bob,"--peer",p.peer,"--user-code",p.userCode,"--json"])).code,1);
 envs.bob.A2A_SEALED_ENABLED="";assert.equal((await owner("bob","/owner/sealed-key")).status,404);envs.bob.A2A_SEALED_ENABLED="1";
 // #379 signer rotation, local only: an exact plan, an approved digest, then held pins and readable old history.
 const rotatePlan=await cli("alice",["keys","rotate","--id",ids.alice,"--json"]);assert.equal(rotatePlan.code,0,rotatePlan.err);
 const rp=JSON.parse(rotatePlan.out);assert.equal(rp.changed,false);assert.ok(rp.plan.heldPins.some((pin:any)=>pin.peer==="bob"));assert.match(rp.approve,/keys rotate --id .* --approve=/);
 const staleRotation=await cli("alice",["keys","rotate","--id",ids.alice,"--approve","x".repeat(43),"--json"]);assert.equal(staleRotation.code,1);assert.match(staleRotation.err,/approval_stale/);
 assert.equal((await cli("alice",["keys","rotate","--id",ids.alice,"--approve","bad digest!","--json"])).code,1);
 const rotation=await cli("alice",["keys","rotate","--id",ids.alice,`--approve=${rp.approval_digest}`,"--json"]);assert.equal(rotation.code,0,rotation.err);
 const rot=JSON.parse(rotation.out);assert.equal(rot.previous_id,ids.alice);assert.equal(rot.rotated,true);assert.ok(rot.held_pins.includes("bob"));assert.match(rot.next,/never signs again.*connect URL --sealed-key-id/);
 privateTexts.push("must-not-be-signed-by-a-retired-key");
 const beforeHeld=records.filter((r:any)=>r.path==="/").length;
 const held=await cli("alice",["send","--to","bob","--text","must-not-be-signed-by-a-retired-key"]);assert.equal(held.code,1);assert.match(held.err,/Keys rotated.*never signs again.*keys verify/);
 assert.equal(records.filter((r:any)=>r.path==="/").length,beforeHeld,"a held pin sends nothing");
 // The live inbox is refused before any request while a pin still uses the retired key, so no wake is acknowledged.
 const inboxBefore=records.filter((r:any)=>r.name==="alice"&&String(r.path).startsWith("/owner/inbox")).length;
 const heldInbox=await cli("alice",["inbox","--json"]);assert.equal(heldInbox.code,1);
 assert.match(heldInbox.err,/Keys rotated: .*bob.*Nothing was requested from the inbox.*keys revoke --peer.*re-pairing under a new alias alone does not release it/);
 assert.equal(records.filter((r:any)=>r.name==="alice"&&String(r.path).startsWith("/owner/inbox")).length,inboxBefore,"no inbox request while pins are held");
 const oldHistory=await cli("alice",["history","reverse-pair-fixture","--json"]);assert.equal(oldHistory.code,0,oldHistory.err);
 assert.ok(JSON.parse(oldHistory.out).some((r:any)=>r.text==="reverse-pair-private-fixture"&&r.locallyOpened),"the retired key still opens old history");
 const republish=await cli("alice",["keys","publish","--id",rot.id,"--json"]);assert.equal(republish.code,1);assert.match(republish.err,/HTTP 409.*keeps the public key it published first.*including after keys rotate/);
 assert.equal((await cli("alice",["keys","rotate","--id",ids.alice,"--json"])).code,1,"a retired key cannot be rotated again");
 // Revoking each held pin releases the live inbox; the retired key can revoke but never sign.
 const held2=JSON.parse((await cli("alice",["keys","rotate","--id",rot.id,"--json"])).out);assert.deepEqual(held2.plan.heldPins,[]);
 for(const peer of (heldInbox.err.match(/Keys rotated: (.*?) still/)?.[1]||"").split(", ").filter(Boolean)){const r=await cli("alice",["keys","revoke","--peer",peer,"--json"]);assert.equal(r.code,0,r.err);assert.equal(JSON.parse(r.out).revoked,true);}
 const released=await cli("alice",["inbox","--json"]);
 assert.ok(records.filter((r:any)=>r.name==="alice"&&String(r.path).startsWith("/owner/inbox")).length>inboxBefore,"the inbox is read again once no pin is held");
 const releasedRows=JSON.parse(released.out);assert.ok(Array.isArray(releasedRows));
 assert.equal(releasedRows.some((r:any)=>r.reason==="keys_rotated"),false);
 for(const r of releasedRows.filter((r:any)=>r.encrypted&&!r.locallyOpened))assert.equal(r.reason,"pin_revoked");
 // Exhaustive plaintext-exclusion scans over every surface this fixture can observe.
 privateTexts.push("reverse-pair-private-fixture","old fixture content");
 // Every private key file, including the signer created by keys rotate, is scanned for.
 const keyFilesOf=(name:string)=>fs.readdirSync(path.join(dirs[name],"encryption")).filter(f=>f.endsWith(".key")).map(f=>path.join(dirs[name],"encryption",f));
 assert.ok(keyFilesOf("alice").length>=2,"the rotated signer's key file is scanned too");
 const keySecrets=["alice","bob"].flatMap(name=>keyFilesOf(name).flatMap(file=>{const value=JSON.parse(fs.readFileSync(file,"utf8"));return [value.signing,value.encryption];}));
 const scan=(surface:string,value:string|Buffer,{texts=true,keys=true}={})=>{
  const bytes=Buffer.isBuffer(value)?value:Buffer.from(value);
  if(texts)for(const text of privateTexts)assert.equal(bytes.includes(Buffer.from(text)),false,`${surface} contains encrypted fixture text ${text.slice(0,24)}`);
  if(keys)for(const secret of keySecrets)assert.equal(bytes.includes(Buffer.from(secret)),false,`${surface} contains private key material`);
  if(keys===true)return;
  // A key file may hold only its own material: no other identity's private key.
  const own=JSON.parse(bytes.toString("utf8"));for(const secret of keySecrets)if(secret!==own.signing&&secret!==own.encryption)assert.equal(bytes.includes(Buffer.from(secret)),false,`${surface} contains another key's material`);
 };
 assert.ok(wakes.length>0,"wake webhooks were exercised");
 assert.ok(wakes.some(w=>w.body.includes("[encrypted message]")),"encrypted wakes carry only the fixed preview");
 assert.equal(pushes.filter(p=>p.url==="https://alice.example.com/push"&&p.body.includes("[encrypted answer]")).length,4,"one encrypted-answer notice per answered task");assert.equal(pushes.filter(p=>p.url.startsWith("https://push.example.net/")).length,2,"one encrypted push per protocol");
 console.log(`Side-channel evidence: ${wakes.length} wake webhooks, ${pushes.length} push deliveries, ${workerFetches.length-wakes.length-pushes.length} other Worker outbound requests, ${logs.length} log lines, ${cliRuns.length} command runs, ${privateTexts.length} encrypted fixture texts.`);
 scan("wake webhook bodies",JSON.stringify(wakes));scan("push delivery bodies and headers",JSON.stringify(pushes));scan("Worker outbound fetches",JSON.stringify(workerFetches));
 scan("Worker and test logs",logs.join("\n"));scan("fixture request bodies",JSON.stringify(records));
 for(const run of cliRuns){
  scan(`stderr of ${run.args[0]}`,run.err);
  // Commands that never open content must not print it either; reads print only opened rows.
  if(["send","connect","keys","pair","peers","reply","token","export"].includes(run.args[0]))scan(`stdout of ${run.args.slice(0,2).join(" ")}`,run.out);
  else scan(`stdout of ${run.args[0]}`,run.out,{texts:false});
 }
 for(const name of ["alice","bob"]){
  for(const args of [["export"],["export","--sql"]]){const exported=await cli(name,args);assert.equal(exported.code,0,exported.err);assert.ok(exported.out.length>100);scan(`${name} ${args.join(" ")}`,exported.out);}
  const walk=(dir:string):string[]=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.name==="node_modules"?[]:entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
  const files=walk(dirs[name]);assert.ok(files.some(f=>f.endsWith("state.sqlite")));
  for(const file of files)scan(`${name} local file ${path.relative(dirs[name],file)}`,fs.readFileSync(file),{keys:!file.endsWith(".key")});
 }
});
