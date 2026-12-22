'use strict';
const test=require('node:test');const assert=require('node:assert');
const fs=require('fs');const path=require('path');
const {DatabaseSync}=require('node:sqlite');
const root=path.join(__dirname,'..');
function db(){const d=new DatabaseSync(':memory:');
 for(const m of ['053_automation_step_a.sql','054_scribe_front_door.sql','055_collector_step3.sql','060_open_all_customers_step7.sql','062_collect_labeling_retry.sql'])
  d.exec(fs.readFileSync(path.join(root,'migrations',m),'utf8'));
 d.exec("CREATE TABLE email_dead_list(email TEXT)");d.exec("CREATE TABLE influencers(id INTEGER PRIMARY KEY,tenant_id INTEGER,email TEXT)");
 d.exec("CREATE TABLE tenants(id INTEGER PRIMARY KEY,plan TEXT)");d.exec("INSERT INTO tenants VALUES(1,'heavy30'),(2,'heavy30')");
 return d;}
const ON={MANNA_AUTOMATION:'1',MANNA_AUTO_COLLECT:'1'};
const MON=new Date('2026-12-21T12:00:00Z');
function ready(d){const S=require('../src/lib/agents/scribeFrontDoor');const C=require('../src/lib/agents/collectorStep3');
 const p=S.propose(d,1,'collect faith-based influencers, public email, youtube');S.confirm(d,1,p.instruction.id,true);
 C.updateSettings(d,1,{ai_spend_cap_cents:100});C.firstRunOk(d,1,'michael');return{C,id:p.instruction.id};}
test('zero run: no pool item, retries later, nonzero ends day',async()=>{
 const d=db();const{C}=ready(d);let calls=0;
 const src=async()=>{calls++;return{emails:calls<3?[]:['new@x.com']};};
 await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n,0,'empty run pools nothing');
 await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 const r=await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 assert.equal(calls,3);assert.equal(r.found,1);
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n,1);
 await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 assert.equal(calls,3,'nonzero ends day, no fourth call');
 const st=C.status(d,1,ON,MON);
 assert.equal(st.runs_today,3);assert.ok(st.last_run_at);
 assert.deepEqual(st.job_contact_types,['public_email']);
 assert.equal(st.settings.contact_type,undefined,'dead field not read');
});
test('zero retry bound: max 3 attempts per job per day',async()=>{
 const d=db();const{C}=ready(d);let calls=0;
 const src=async()=>{calls++;return{emails:[]};};
 for(let i=0;i<5;i++)await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 assert.equal(calls,3);assert.equal(C.MAX_ATTEMPTS,3);
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n,0);
 assert.equal(d.prepare("SELECT COUNT(*) n FROM automation_collect_runs WHERE outcome='zero'").get().n,3);
});
test('error runs count toward bound, no pool item',async()=>{
 const d=db();const{C}=ready(d);let calls=0;
 const src=async()=>{calls++;throw new Error('down');};
 for(let i=0;i<5;i++)await C.runDaily(d,1,{env:ON,now:MON,sourceFn:src});
 assert.equal(calls,3);
 assert.equal(d.prepare("SELECT COUNT(*) n FROM automation_collect_runs WHERE outcome='error'").get().n,3);
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n,0);
});
test('migration keeps existing empty pool row and run row',()=>{
 const d=new DatabaseSync(':memory:');
 for(const m of ['053_automation_step_a.sql','054_scribe_front_door.sql','055_collector_step3.sql'])
  d.exec(fs.readFileSync(path.join(root,'migrations',m),'utf8'));
 d.exec("INSERT INTO automation_instructions(id,tenant_id,words,status) VALUES(1,1,'x','active')");
 d.exec("INSERT INTO automation_pool_items(tenant_id,instruction_id,found,vetted) VALUES(1,1,0,0)");
 d.exec("INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,found) VALUES(1,1,'2026-12-22',0)");
 d.exec(fs.readFileSync(path.join(root,'migrations','062_collect_labeling_retry.sql'),'utf8'));
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_pool_items').get().n,1,'empty row stays for Discard');
 const r=d.prepare('SELECT outcome FROM automation_collect_runs').get();assert.equal(r.outcome,'zero');
 d.exec("INSERT INTO automation_collect_runs(tenant_id,instruction_id,run_day,found,outcome) VALUES(1,1,'2026-12-22',0,'zero')");
 assert.equal(d.prepare('SELECT COUNT(*) n FROM automation_collect_runs').get().n,2,'same day second attempt allowed');
});
test('screen shows runs/last/contact type, no dead none line',()=>{
 const s=fs.readFileSync(path.join(root,'public/js/decisions-screen.js'),'utf8');
 assert.ok(s.includes('runs today'));assert.ok(s.includes('last run'));assert.ok(s.includes('job_contact_types'));
 assert.ok(!s.includes('settings.contact_type'));assert.ok(!s.includes('none = nobody contacted'));
});
