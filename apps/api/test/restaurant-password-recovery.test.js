import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import test from "node:test";
import {journeyFixture} from "./helpers.js";
import {runAccountAccessEmails} from "../src/account-access-email.js";

const origin="https://eats.example.test";
const ownerEmail="owner@arndale.example.org";
const adminEmail="admin@platform.example.org";

test("an administrator can deliver a single-use reset to an existing restaurant account and its owner can sign back in",async()=>{
  const f=await journeyFixture({runMode:"hosted-preview",nodeEnv:"production",origin,rateLimit:{attempts:100,windowMs:60000},
    messageEncryptionKey:Buffer.alloc(32,37).toString("base64"),orderAlertEmail:{mode:"smtp",enabled:true,host:"smtp.ionos.co.uk",port:465,
    user:"mailer@platform.example.org",from:"mailer@platform.example.org",password:"fixture-only"}});
  try{
    const {db}=f;
    db.prepare("UPDATE users SET email=? WHERE email='admin@calai.local'").run(adminEmail);
    db.prepare("UPDATE users SET email=? WHERE email='restaurant@calai.local'").run(ownerEmail);
    const owner=db.prepare("SELECT u.id,m.restaurant_id FROM users u JOIN restaurant_memberships m ON m.user_id=u.id WHERE u.email=?").get(ownerEmail);
    const others=db.prepare("SELECT id FROM users WHERE role='customer' OR email='restaurant2@calai.local' OR role='admin'").all();
    const request=(path,cookie,body)=>f.json(path,{cookie,headers:{origin},...(body?{method:"POST",body}:{})});
    const login=async(email,password)=>{
      const response=await request("/api/auth/login",null,{email,password});
      assert.equal(response.status,200,response.text);
      return response.headers.get("set-cookie").split(";")[0];
    };
    const a=await login(adminEmail,"LocalAdmin!4310"),o=await login(ownerEmail,"LocalRestaurant!4310");
    const nativeOwner=await request("/api/native/business/auth/login",null,{email:ownerEmail,password:"LocalRestaurant!4310"});
    assert.equal(nativeOwner.status,200,nativeOwner.text);
    const list=`/api/admin/restaurants/${owner.restaurant_id}/workspace/access-members`;
    const send=id=>`${list}/${id}/password-reset`;
    assert.equal((await request(list,a)).body.data.find(m=>m.id===owner.id).recoveryAvailable,true);
    for(const [cookie,status] of [[null,401],[o,403]])assert.equal((await request(send(owner.id),cookie,{})).status,status);
    for(const row of others)assert.equal((await request(send(row.id),a,{})).status,404);
    assert.equal((await request(send(owner.id),a,{email:"someone-else@example.org"})).status,400);
    const reset=await request(send(owner.id),a,{});
    assert.equal(reset.status,202,reset.text);
    assert.equal(reset.body.data.delivery,"email");
    const latest=(await request(list,a)).body.data.find(m=>m.id===owner.id);
    assert.equal(latest.lastResetRequestedAt,reset.body.data.requestedAt);
    assert.equal((await request(send(owner.id),a,{})).status,429);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM account_access_email_outbox").get().n,1);
    assert.equal((await request("/api/auth/me",o)).status,200);
    const messages=[];
    await runAccountAccessEmails(db,f.config,{adapter:async(message,{beforeSend})=>{assert.equal(beforeSend(),true);messages.push(message);return {status:"sent"};}});
    assert.equal(messages.length,1);
    assert.equal(messages[0].to,ownerEmail);
    const token=messages[0].text.match(/#reset-password=([A-Za-z0-9_-]+)/)[1];
    assert.ok(!reset.text.includes(token));
    const audit=db.prepare("SELECT actor_user_id,entity_id,details FROM audit_events WHERE action='restaurant_member_password_reset_requested'").get();
    assert.equal(audit.entity_id,owner.restaurant_id);assert.deepEqual(JSON.parse(audit.details),{userId:owner.id});
    assert.equal(audit.actor_user_id,db.prepare("SELECT id FROM users WHERE email=?").get(adminEmail).id);
    const changed=await request("/api/auth/password/reset",null,{token,password:"NewOwnerPassword2026!"});
    assert.equal(changed.status,200);assert.equal(changed.body.data.signInPath,"/business/login");
    assert.equal((await request("/api/auth/me",o)).status,401);
    assert.ok(db.prepare("SELECT revoked_at FROM native_business_sessions WHERE user_id=?").get(owner.id).revoked_at);
    assert.equal((await request("/api/auth/password/reset",null,{token,password:"AnotherOwnerPassword!"})).status,400);
    assert.equal((await request("/api/auth/login",null,{email:ownerEmail,password:"LocalRestaurant!4310"})).status,401);
    await login(ownerEmail,"NewOwnerPassword2026!");
    assert.equal((await request("/api/auth/me",a)).status,200);
  }finally{await f.close();}
});

test("machine identities, external-only accounts and disabled accounts stay outside password recovery",async()=>{
  const f=await journeyFixture({rateLimit:{attempts:100,windowMs:60000}});
  try{
    const admin=await f.login("admin@calai.local","LocalAdmin!4310");
    const rid=f.db.prepare("SELECT restaurant_id FROM restaurant_memberships LIMIT 1").get().restaurant_id;
    const list=`/api/admin/restaurants/${rid}/workspace/access-members`;
    for(const [kind,hash,enabled] of [["terminal","!device-only:fixture",1],["human","!calai-external-only:fixture",1],["human","disabled",0]]){
      const id=randomUUID(),email=id+"@example.org",date="2026-01-01T01:00:00Z";
      f.db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at,principal_kind,account_enabled) VALUES(?,?,?,?,'restaurant',?,?,?)").run(id,"Fixture",email,hash,date,kind,enabled);
      f.db.prepare("INSERT INTO restaurant_memberships(restaurant_id,user_id,created_at,permission) VALUES(?,?,?,'staff')").run(rid,id,date);
      const request=await f.json("/api/auth/password/forgot",{method:"POST",body:{email}});
      assert.equal(request.status,202);
      assert.equal((await f.json(`${list}/${id}/password-reset`,{method:"POST",cookie:admin,body:{}})).status,404);
      const member=(await f.json(list,{cookie:admin})).body.data.find(row=>row.id===id);
      if(kind==="terminal")assert.equal(member,undefined);else assert.equal(member.recoveryAvailable,false);
      assert.equal(f.db.prepare("SELECT COUNT(*) n FROM account_access_tokens WHERE user_id=?").get(id).n,0);
    }
  }finally{await f.close();}
});

test("restaurant staff receive their own reset and a platform administrator reset invalidates the mobile admin session",async()=>{
  const f=await journeyFixture({rateLimit:{attempts:100,windowMs:60000}});
  try{
    const admin=await f.login("admin@calai.local","LocalAdmin!4310");
    const source=f.db.prepare("SELECT u.id,u.password_hash,m.restaurant_id FROM users u JOIN restaurant_memberships m ON m.user_id=u.id WHERE u.email='restaurant@calai.local'").get();
    const staff=randomUUID(),email="staff@restaurant.example.org",stamp=f.config.now().toISOString();
    f.db.prepare("INSERT INTO users(id,name,email,password_hash,role,created_at) VALUES(?,?,?,?,'restaurant',?)").run(staff,"Staff",email,source.password_hash,stamp);
    f.db.prepare("INSERT INTO restaurant_memberships(restaurant_id,user_id,created_at,permission) VALUES(?,?,?,'staff')").run(source.restaurant_id,staff,stamp);
    assert.equal((await f.json(`/api/admin/restaurants/${source.restaurant_id}/workspace/access-members/${staff}/password-reset`,{method:"POST",cookie:admin,body:{}})).status,202);
    assert.equal(f.db.prepare("SELECT recipient FROM local_mail_sink WHERE user_id=? AND kind='password_reset'").get(staff).recipient,email);
    const native=await f.json("/api/native/platform-admin/auth/login",{method:"POST",body:{email:"admin@calai.local",password:"LocalAdmin!4310"}});
    assert.equal(native.status,200,native.text);
    assert.equal((await f.json("/api/auth/password/forgot",{method:"POST",body:{email:"admin@calai.local"}})).status,202);
    const token=f.db.prepare("SELECT body FROM local_mail_sink WHERE recipient='admin@calai.local' ORDER BY rowid DESC LIMIT 1").get().body.match(/#reset-password=([A-Za-z0-9_-]+)/)[1];
    const complete=await f.json("/api/auth/password/reset",{method:"POST",body:{token,password:"UpdatedAdminPassword2026!"}});
    assert.equal(complete.body.data.signInPath,"/business/admin/login");
    assert.ok(f.db.prepare("SELECT revoked_at FROM native_platform_sessions WHERE user_id=(SELECT id FROM users WHERE email='admin@calai.local')").get().revoked_at);
  }finally{await f.close();}
});
