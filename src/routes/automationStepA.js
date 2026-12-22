'use strict';
// Step 7: mounted inside agents router BEFORE its houseOnly gate, behind
// requireRole('admin') only. Every handler serves req.tenant (the caller's
// own tenant) and nothing else; house-only surfaces (morning read, wallet
// alarm) live outside this router and stay house-only.
const express=require('express');const{db}=require('../db');const A=require('../lib/agents/automationStepA');const S=require('../lib/agents/scribeFrontDoor');const C=require('../lib/agents/collectorStep3');const E=require('../lib/agents/enrichmentStep4');const D=require('../lib/agents/socialDraftsStep5');const L=require('../lib/agents/approvalListStep6');const T=require('../lib/agents/tenantAgentsStep7');
const r=express.Router();
r.use((req,res,next)=>{if(!req.tenant||!Number.isInteger(req.tenant.id))return res.status(403).json({ok:false,error:'no_tenant'});req.tid=req.tenant.id;req.planOpts=req.tenant.plan?{plan:req.tenant.plan}:{};return next();});
r.get('/',(req,res)=>res.json({ok:true,...A.list(db,req.tid),tenant:T.status(db,req.tid,req.planOpts)}));
r.get('/tenant/status',(req,res)=>res.json({ok:true,...T.status(db,req.tid,req.planOpts)}));
r.put('/tenant/enabled',(req,res)=>res.json({ok:true,...T.setEnabled(db,req.tid,(req.body||{}).enabled===true,(req.body||{}).by,req.planOpts)}));
r.post('/instructions',(req,res)=>{try{res.status(201).json({ok:true,instruction:A.addInstruction(db,req.tid,(req.body||{}).words)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.patch('/instructions/:id',(req,res)=>{try{const x=A.setInstruction(db,req.tid,+req.params.id,(req.body||{}).status,(req.body||{}).words);if(!x)return res.status(404).json({ok:false,error:'not_found'});res.json({ok:true,instruction:x});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/pool/:id/:action',(req,res)=>{const x=A.decidePool(db,req.tid,+req.params.id,req.params.action==='approve'?'kept':'discarded');res.status(x.ok?200:409).json(x);});
r.post('/scribe/job',(req,res)=>{try{res.status(201).json({ok:true,...S.propose(db,req.tid,(req.body||{}).words)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/scribe/job/:id/confirm',(req,res)=>{const x=S.confirm(db,req.tid,+req.params.id,(req.body||{}).yes===true);if(!x)return res.status(404).json({ok:false,error:'not_found'});if(x.error)return res.status(400).json({ok:false,...x});res.json({ok:true,...x});});
r.get('/scribe/preferences',(req,res)=>res.json({ok:true,preferences:S.getPreferences(db,req.tid)}));
r.put('/scribe/preferences',(req,res)=>res.json({ok:true,preferences:S.savePreferences(db,req.tid,req.body||{})}));
r.get('/collect/status',(req,res)=>res.json({ok:true,...C.status(db,req.tid,process.env,new Date())}));
r.put('/collect/settings',(req,res)=>{try{res.json({ok:true,settings:C.updateSettings(db,req.tid,req.body||{})});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/collect/first-run-ok',(req,res)=>res.json({ok:true,settings:C.firstRunOk(db,req.tid,(req.body||{}).by)}));
r.get('/enrich/status',(req,res)=>res.json({ok:true,...E.status(db,req.tid)}));
r.post('/enrich/first-run-ok',(req,res)=>res.json({ok:true,settings:E.firstRunOk(db,req.tid,(req.body||{}).by)}));
r.post('/enrich/run',async(req,res)=>{try{const x=await E.runEnrichment(db,req.tid,req.planOpts);res.status(x.ran?200:409).json({ok:x.ran,...x});}catch(e){res.status(500).json({ok:false,error:'enrich_failed'});}});
r.get('/social/status',(req,res)=>res.json({ok:true,...D.status(db,req.tid,process.env,new Date(),req.planOpts)}));
r.put('/social/program',(req,res)=>{try{res.json({ok:true,preferences:D.saveProgram(db,req.tid,(req.body||{}).program)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/social/first-run-ok',(req,res)=>res.json({ok:true,settings:D.firstRunOk(db,req.tid,(req.body||{}).by)}));
r.post('/social/run',async(req,res)=>{try{const x=await D.runSocial(db,req.tid,req.planOpts);res.status(x.ran?200:409).json({ok:x.ran,...x});}catch(e){res.status(500).json({ok:false,error:'social_failed'});}});
r.get('/social/drafts',(req,res)=>res.json({ok:true,drafts:D.listDrafts(db,req.tid,req.query.status)}));
r.get('/approval/list',(req,res)=>res.json({ok:true,...L.list(db,req.tid,new Date(),{viewer:req.user?{role:req.user.role,tenant_id:req.user.tenant_id}:null})}));
r.post('/approval/:kind/:id/:action',(req,res)=>{const x=L.decide(db,req.tid,req.params.kind,+req.params.id,req.params.action,{source:(req.body||{}).source,by:(req.body||{}).by});res.status(x.ok?200:(x.error==='not_found'?404:409)).json(x);});
r.put('/approval/:kind/:id',(req,res)=>{const b=req.body||{};const x=L.edit(db,req.tid,req.params.kind,+req.params.id,{body:b.body,title:b.title},{source:b.source});res.status(x.ok?200:(x.error==='not_found'?404:409)).json(x);});
try{T.startAllTimers(db,{collect:(d,t,o)=>C.runDaily(d,t,o),enrich:(d,t,o)=>E.runEnrichment(d,t,o),social:(d,t,o)=>D.runSocial(d,t,o)});}catch(e){}
module.exports=r;
