'use strict';
// Mount inside agents router AFTER its gates: router.use(houseOnly); router.use(requireRole('admin')); then router.use('/automation',require('./automationStepA'));
// Defense in depth: this router re-checks house tenant itself, so a non-house admin gets 403 even if mounted wrong.
const express=require('express');const{db}=require('../db');const A=require('../lib/agents/automationStepA');const S=require('../lib/agents/scribeFrontDoor');const HOUSE=1;
const r=express.Router();r.use(A.houseOnly(HOUSE));
r.get('/',(req,res)=>res.json({ok:true,...A.list(db,HOUSE)}));
r.post('/instructions',(req,res)=>{try{res.status(201).json({ok:true,instruction:A.addInstruction(db,HOUSE,(req.body||{}).words)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.patch('/instructions/:id',(req,res)=>{try{const x=A.setInstruction(db,HOUSE,+req.params.id,(req.body||{}).status,(req.body||{}).words);if(!x)return res.status(404).json({ok:false,error:'not_found'});res.json({ok:true,instruction:x});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/pool/:id/:action',(req,res)=>{const x=A.decidePool(db,HOUSE,+req.params.id,req.params.action==='approve'?'kept':'discarded');res.status(x.ok?200:409).json(x);});
r.post('/scribe/job',(req,res)=>{try{res.status(201).json({ok:true,...S.propose(db,HOUSE,(req.body||{}).words)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/scribe/job/:id/confirm',(req,res)=>{const x=S.confirm(db,HOUSE,+req.params.id,(req.body||{}).yes===true);if(!x)return res.status(404).json({ok:false,error:'not_found'});if(x.error)return res.status(400).json({ok:false,...x});res.json({ok:true,...x});});
r.get('/scribe/preferences',(req,res)=>res.json({ok:true,preferences:S.getPreferences(db,HOUSE)}));
r.put('/scribe/preferences',(req,res)=>res.json({ok:true,preferences:S.savePreferences(db,HOUSE,req.body||{})}));
module.exports=r;
