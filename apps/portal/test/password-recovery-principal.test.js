import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setBusinessApiPrincipal} from "../src/api.js";
import {requestBusinessPasswordReset,requestMemberPasswordReset} from "../src/password-recovery.js";
import {connectAutomaticTerminal,disconnectLocalTerminal,terminalCanRequest,terminalStatus} from "../src/terminal-client.js";

test("password requests use the human transport before and after an enrolled tablet reconnects",async t=>{
  const terminalId=randomUUID(), restaurantId=randomUUID(), userId=randomUUID();
  const context={principalKind:"terminal",terminalId,businessId:randomUUID(),restaurantId,user:{id:randomUUID(),name:"Tablet",role:"restaurant"},products:{"cal-eats":{active:true}},expiresAt:new Date(Date.now()+3600000).toISOString(),windowProof:"w".repeat(43)};
  const reply=data=>Response.json({data});
  const publicPosts=[];
  let releaseRequest;
  const awaitingRequest=new Promise(resolve=>{releaseRequest=resolve;});
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    if(url.endsWith("/v1/bootstrap"))return reply({product:"calai-business-terminal",paired:true,terminalId,csrfToken:"c".repeat(43)});
    if(url.endsWith("/v1/automatic-session"))return reply(context);
    assert.ok(url.startsWith("/api/"),"password recovery must never call the tablet broker");
    assert.equal(options.credentials,"include");
    assert.equal(options.method,"POST");
    assert.deepEqual([...options.headers.keys()],["content-type"]);
    publicPosts.push(url);
    if(publicPosts.length===1)await awaitingRequest;
    return reply({delivery:"email"});
  });
  try{
    await connectAutomaticTerminal({userInitiated:true});
    setBusinessApiPrincipal("terminal");
    assert.equal(terminalCanRequest("/api/auth/me"),true);
    const pending=requestBusinessPasswordReset("owner@example.org");
    disconnectLocalTerminal();
    assert.equal(terminalCanRequest("/api/auth/me"),false);
    await connectAutomaticTerminal({userInitiated:true});
    releaseRequest();
    assert.equal((await pending).delivery,"email");
    assert.equal((await requestMemberPasswordReset(restaurantId,userId)).delivery,"email");
    assert.deepEqual(publicPosts,["/api/auth/password/forgot",`/api/admin/restaurants/${restaurantId}/workspace/access-members/${userId}/password-reset`]);
    assert.equal(terminalStatus().context.terminalId,terminalId);
  }finally{releaseRequest();disconnectLocalTerminal();setBusinessApiPrincipal("human");}
});
